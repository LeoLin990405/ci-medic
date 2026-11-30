// R12-01: COMMIT inside txOn() must carry the same client deadline as the
// statements before it. A half-open socket that drops the COMMIT answer on the
// dedicated stop connection evicts that session and reports commit_unknown;
// the next stop claim recovers on a fresh connection. Covers both the
// stop-claim path and the empty stop-completion path.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const OUTBOX = "o_01JD00000000000000000000B1";
const tmp = useTmpDirs();

type Rows = Record<string, unknown>[];
type Kind = "general" | "bypass" | "stop" | "cancel";
type Answer = (sql: string, params: readonly unknown[]) => Rows | Promise<Rows> | undefined;

interface Held {
  client: Session;
  release(reason?: unknown): void;
}

interface Claimed {
  outbox_id: string;
  claim_token: string;
  kind: string;
}

interface PgStore {
  claimCommands(
    query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number },
    opts?: { signal?: { readonly aborted: boolean } },
  ): Promise<Claimed[]>;
  completeCommand(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<{ ok: boolean; replayed?: boolean; reason?: string }>;
}

class Session {
  readonly calls: Array<{ sql: string; params: readonly unknown[] }> = [];
  readonly connection = {
    stream: { destroy: (): void => { this.destroyed += 1; } },
    socket: { destroy: (): void => { this.destroyed += 1; } },
  };
  handler: Answer = () => undefined;
  destroyed = 0;
  private readonly listeners = new Map<string, () => void>();

  constructor(readonly name: string) {}

  on(event: string, listener: () => void): void {
    this.listeners.set(event, listener);
  }

  end(): Promise<void> {
    this.listeners.get("end")?.();
    return Promise.resolve();
  }

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    const custom = await this.handler(sql, params);
    if (custom !== undefined) return { rows: custom };
    if (sql.includes("pg_backend_pid")) return { rows: [{ pid: 42 }] };
    if (sql.includes("FROM goals") && sql.includes("FOR UPDATE")) return { rows: [goalRow()] };
    if (sql.includes("RETURNING")) return { rows: [{ id: OUTBOX }] };
    return { rows: [] };
  }
}

function goalRow(): Record<string, unknown> {
  return {
    id: GOAL, tenant_id: "default", state: "classify", outcome: null, stop_reason: null,
    objective: "fix", last_seq: 1, last_hash: "ab".repeat(32), kill_requested: false,
    needs_turn: false, projection_source: "normal",
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    budget: { max_tokens: 1, max_agent_turns: 1, max_worker_runs: 1, max_wall_clock_s: 1 },
  };
}

function stopRow(): Record<string, unknown> {
  return {
    id: OUTBOX, goal_id: GOAL, kind: "stop_worker", task_id: TASK, attempts: 0, slot_held: false,
    payload: { task_id: TASK, reason: "stop", grace_ms: 5000 }, idem_key: `stop_worker:${TASK}`,
    rearm_count: 0, spawn_intent_at: null, spawn_host: null, kill_requested: false,
  };
}

function stopCommandRow(token: string): Record<string, unknown> {
  return {
    id: OUTBOX, goal_id: GOAL, task_id: TASK, kind: "stop_worker", state: "running",
    claim_token: token, attempts: 1, slot_held: false, spawn_intent_at: null, spawn_host: null,
    last_error: null, error_code: null, last_outcome: null, last_params_sha256: null,
    last_claim_token: null, idem_key: `stop_worker:${TASK}`, payload: { task_id: TASK, reason: "stop", grace_ms: 5000 },
    fingerprint: "fp", rearm_count: 0, fresh: true,
  };
}

/** A statement the server never answers. Only the test settles it. */
function unanswered(): { rows: Promise<Rows>; fail(error: Error): void } {
  let fail: (error: Error) => void = () => undefined;
  const rows = new Promise<Rows>((_resolve, reject) => {
    fail = reject;
  });
  void rows.catch(() => undefined);
  return { rows, fail };
}

function socketClosed(what: string): Error {
  return Object.assign(new Error(`${what}: connection terminated`), { code: "ECONNRESET" });
}

async function take(pending: Promise<unknown>, ms: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    pending.then((value: unknown) => value, (error: unknown) => error),
    new Promise<string>((resolve) => {
      timer = setTimeout(() => resolve("slow"), ms);
    }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  return outcome;
}

const CONFIG = { tenant_id: "default", data_dir: tmp("r12-01"), host_id: "host-a" };

async function bindWith(
  lease: (kind: Kind) => Promise<Held>,
): Promise<PgStore> {
  const bindPostgres = await importOrFail<
    (
      store: PgStore,
      client: Session,
      config: unknown,
      hooks: undefined,
      listen: undefined,
      lane: { lease: (kind: Kind) => Promise<Held> },
    ) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as PgStore;
  bindPostgres(store, new Session("main"), CONFIG, undefined, undefined, { lease });
  return store;
}

const STOP_QUERY = { holder: "a", kinds: ["stop_worker"], limit: 1, lease_ms: 60_000 };

it("R12-01 a stalled COMMIT on the dedicated stop claim evicts the session and reports commit_unknown", async () => {
  const createLeasePool = await importOrFail<
    (clients: readonly Session[], options?: { spawn?: (dead: Session) => Promise<Session> }) => () => Promise<Held>
  >("src/infra/store/postgres.ts", "createLeasePool");
  const hung = new Session("stop-hung");
  const healthy = new Session("stop-healthy");
  const commit = unanswered();
  hung.handler = (sql) => {
    if (sql.includes("SKIP LOCKED")) return [stopRow()];
    if (sql === "COMMIT") return commit.rows;
    return undefined;
  };
  healthy.handler = (sql) => (sql.includes("SKIP LOCKED") ? [stopRow()] : undefined);
  const stopLease = createLeasePool([hung], { spawn: async () => healthy });
  const generalLease = createLeasePool([new Session("general")]);
  const store = await bindWith((kind) => (kind === "stop" ? stopLease() : generalLease()));

  const started = performance.now();
  const first = await take(store.claimCommands(STOP_QUERY), 1600);
  expect(first).not.toBe("slow");
  expect(first).toMatchObject({ name: "StoreUnavailable", commit_unknown: true });
  expect(performance.now() - started).toBeLessThan(1500);
  expect(hung.destroyed).toBeGreaterThan(0);
  expect(hung.calls.some((call) => call.sql === "COMMIT")).toBe(true);

  const second = await take(store.claimCommands(STOP_QUERY), 1500);
  expect(Array.isArray(second)).toBe(true);
  expect((second as Claimed[]).map((row) => row.outbox_id)).toEqual([OUTBOX]);
  expect(healthy.calls.some((call) => call.sql.includes("SKIP LOCKED"))).toBe(true);
  commit.fail(socketClosed("COMMIT"));
});

it("R12-01 a stalled COMMIT on the empty stop completion evicts the session and the next claim recovers", async () => {
  const createLeasePool = await importOrFail<
    (clients: readonly Session[], options?: { spawn?: (dead: Session) => Promise<Session> }) => () => Promise<Held>
  >("src/infra/store/postgres.ts", "createLeasePool");
  const stop = new Session("stop");
  const healthy = new Session("stop-healthy");
  const commit = unanswered();
  let stallCommit = false;
  let token = "";
  stop.handler = (sql) => {
    if (sql.includes("SKIP LOCKED")) return [stopRow()];
    if (sql.includes("FROM outbox WHERE id = $1") && sql.includes("FOR UPDATE")) return [stopCommandRow(token)];
    if (sql === "COMMIT" && stallCommit) return commit.rows;
    return undefined;
  };
  healthy.handler = (sql) => (sql.includes("SKIP LOCKED") ? [stopRow()] : undefined);
  const stopLease = createLeasePool([stop], { spawn: async () => healthy });
  const generalLease = createLeasePool([new Session("general")]);
  const store = await bindWith((kind) => (kind === "stop" ? stopLease() : generalLease()));

  const claimed = await take(store.claimCommands(STOP_QUERY), 1500);
  expect(Array.isArray(claimed)).toBe(true);
  token = (claimed as Claimed[])[0]?.claim_token ?? "";
  expect(token.length).toBeGreaterThan(0);

  stallCommit = true;
  const started = performance.now();
  const outcome = await take(store.completeCommand(OUTBOX, token, []), 1600);
  expect(outcome).not.toBe("slow");
  expect(outcome).toMatchObject({ name: "StoreUnavailable", commit_unknown: true });
  expect(performance.now() - started).toBeLessThan(1500);
  expect(stop.destroyed).toBeGreaterThan(0);

  const again = await take(store.claimCommands(STOP_QUERY), 1500);
  expect(Array.isArray(again)).toBe(true);
  expect((again as Claimed[]).map((row) => row.outbox_id)).toEqual([OUTBOX]);
  expect(healthy.calls.some((call) => call.sql.includes("SKIP LOCKED"))).toBe(true);
  commit.fail(socketClosed("COMMIT"));
});
