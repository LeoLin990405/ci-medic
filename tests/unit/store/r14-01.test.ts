// R14-01: an uncertain stop claim keeps every candidate token until COMMIT is
// confirmed, and handover only rotates unexpired, non-exhausted (attempts <= 4)
// running rows, skipping rows locked elsewhere. A stop claim whose ack is lost
// twice — once committed, once rolled back — is still handed over on the third
// call, and an expired 4th claim is never handed out a 5th time.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const TASK2 = "t_01JD00000000000000000000T2";
const OUTBOX = "o_01JD00000000000000000000B1";
const OUTBOX2 = "o_01JD00000000000000000000B2";
const tmp = useTmpDirs();

type Rows = Record<string, unknown>[];
type Kind = "general" | "bypass" | "stop" | "cancel";

interface Held {
  client: Session;
  release(reason?: unknown): void;
}

interface Row {
  id: string;
  goal_id: string;
  kind: string;
  task_id: string;
  attempts: number;
  slot_held: boolean;
  payload: Record<string, unknown>;
  idem_key: string;
  rearm_count: number;
  state: "pending" | "running";
  claim_token: string | null;
  holder: string | null;
  claim_expires_at: number;
  claimed_at?: string;
  spawn_intent_at: null;
  spawn_host: null;
  kill_requested: boolean;
}

function newRow(id: string, taskId: string): Row {
  return {
    id, goal_id: GOAL, kind: "stop_worker", task_id: taskId, attempts: 0,
    slot_held: false, payload: { task_id: taskId, reason: "stop", grace_ms: 5000 },
    idem_key: `stop_worker:${taskId}`, rearm_count: 0, state: "pending",
    claim_token: null, holder: null, claim_expires_at: 0,
    spawn_intent_at: null, spawn_host: null, kill_requested: false,
  };
}

function cloneRow(row: Row): Row {
  return { ...row, payload: { ...row.payload } };
}

function project(row: Row): Record<string, unknown> {
  return {
    id: row.id, goal_id: row.goal_id, kind: row.kind, task_id: row.task_id,
    attempts: row.attempts, slot_held: row.slot_held, payload: row.payload,
    idem_key: row.idem_key, rearm_count: row.rearm_count,
    spawn_intent_at: row.spawn_intent_at, spawn_host: row.spawn_host,
    claimed_at: row.claimed_at,
    kill_requested: row.kill_requested,
  };
}

class Ledger {
  readonly row = newRow(OUTBOX, TASK);
  readonly rows: Row[] = [this.row];
  add(id: string, taskId: string): Row {
    const row = newRow(id, taskId);
    this.rows.push(row);
    return row;
  }
}

class Session {
  readonly calls: Array<{ sql: string; params: readonly unknown[] }> = [];
  readonly connection = {
    stream: { destroy: (): void => { this.destroyed += 1; } },
    socket: { destroy: (): void => { this.destroyed += 1; } },
  };
  destroyed = 0;
  handovers = 0;
  tx = new Map<string, Row>();
  private readonly listeners = new Map<string, () => void>();

  constructor(
    readonly name: string,
    private readonly ledger: Ledger,
    private readonly land: boolean,
    private readonly hang: boolean,
  ) {}

  on(event: string, listener: () => void): void {
    this.listeners.set(event, listener);
  }

  end(): Promise<void> {
    this.listeners.get("end")?.();
    return Promise.resolve();
  }

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    if (sql === "BEGIN") {
      this.tx = new Map(this.ledger.rows.map((r) => [r.id, cloneRow(r)]));
      return { rows: [] };
    }
    if (sql === "ROLLBACK") {
      this.tx = new Map();
      return { rows: [] };
    }
    if (sql === "COMMIT") {
      if (this.land) {
        for (const [id, committed] of this.tx) {
          const live = this.ledger.rows.find((r) => r.id === id);
          if (live !== undefined) Object.assign(live, cloneRow(committed));
        }
      }
      this.tx = new Map();
      if (this.hang) return { rows: new Promise<Rows>(() => undefined) };
      return { rows: [] };
    }
    if (sql.includes("pg_backend_pid")) return { rows: [{ pid: 7 }] };
    if (sql.includes("attempts = attempts + 1")) {
      const token = params[0];
      const holder = params[1];
      const lease = params[2];
      const id = params[4];
      const row = this.tx.get(String(id));
      if (row !== undefined && typeof token === "string" && typeof holder === "string") {
        row.state = "running";
        row.attempts += 1;
        row.claim_token = token;
        row.holder = holder;
        row.claimed_at = "2026-11-28T00:00:00.123456Z";
        row.claim_expires_at = Date.now() + (typeof lease === "number" ? lease : 0);
        return { rows: [{ claimed_at: row.claimed_at }] };
      }
      return { rows: [] };
    }
    if (sql.includes("UPDATE outbox") && !sql.includes("attempts = attempts + 1")) {
      // SQL_HANDOVER_STOP (old scalar form, and the fixed ANY($6) form).
      this.handovers += 1;
      const next = params[0];
      const lease = params[1];
      const id = String(params[2] ?? "");
      const holder = params[4];
      const raw = params[5];
      const candidates = Array.isArray(raw) ? raw.map(String) : [String(raw)];
      const gatesExpiry = sql.includes("> clock_timestamp()");
      const row = this.tx.get(id);
      const matches = row !== undefined
        && row.kind === "stop_worker"
        && row.state === "running"
        && row.holder === holder
        && row.claim_token !== null
        && candidates.includes(row.claim_token)
        && (!gatesExpiry || row.claim_expires_at > Date.now())
        && typeof next === "string";
      if (!matches || row === undefined || typeof next !== "string") return { rows: [] };
      row.claim_token = next;
      row.claim_expires_at = Date.now() + (typeof lease === "number" ? lease : 0);
      row.claimed_at ??= "2026-11-28T00:00:00.123456Z";
      return { rows: [project(row)] };
    }
    if (sql.includes("SKIP LOCKED")) {
      const rows = [...this.tx.values()].filter((row) => {
        const expired = row.claim_expires_at <= Date.now();
        return row.attempts < 4 && (row.state === "pending" || (row.state === "running" && expired));
      });
      return { rows: rows.slice(0, Number(params[1] ?? 0)).map(project) };
    }
    return { rows: [] };
  }
}

async function take(pending: Promise<unknown>, ms: number): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const outcome = await Promise.race([
    pending.then((v: unknown) => v, (e: unknown) => e),
    new Promise<string>((resolve) => { timer = setTimeout(() => resolve("slow"), ms); }),
  ]);
  if (timer !== undefined) clearTimeout(timer);
  return outcome;
}

const STOP_QUERY = { holder: "host-a", kinds: ["stop_worker"] as const, limit: 1, lease_ms: 45_000 };

interface Claim {
  outbox_id: string;
  claim_token: string;
  attempts: number;
}

interface PgStore {
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Claim[]>;
}

async function open(plan: ReadonlyArray<{ land: boolean; hang: boolean }>): Promise<{ store: PgStore; ledger: Ledger; sessions: Session[] }> {
  const createLeasePool = await importOrFail<
    (clients: readonly Session[], options?: { spawn?: (dead: Session) => Promise<Session> }) => () => Promise<Held>
  >("src/infra/store/postgres.ts", "createLeasePool");
  const bindPostgres = await importOrFail<
    (store: PgStore, client: Session, config: unknown, hooks: undefined, listen: undefined,
     lane: { lease: (kind: Kind) => Promise<Held> }) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const ledger = new Ledger();
  const sessions: Session[] = [];
  let cursor = 0;
  const stop = (): Session => {
    const spec = plan[Math.min(cursor, plan.length - 1)] ?? { land: true, hang: false };
    cursor += 1;
    const session = new Session(`stop-${sessions.length}`, ledger, spec.land, spec.hang);
    sessions.push(session);
    return session;
  };
  const stopLease = createLeasePool([stop()], { spawn: async () => stop() });
  const generalLease = createLeasePool([new Session("general", ledger, true, false)]);
  const store = {} as PgStore;
  bindPostgres(store, new Session("main", ledger, true, false), {
    tenant_id: "default", data_dir: tmp("r14-01"), host_id: "host-a",
  }, undefined, undefined, {
    lease: (kind) => (kind === "stop" ? stopLease() : generalLease()),
  });
  return { store, ledger, sessions };
}

it("two lost acks (commit then rollback) still hand the stop over on the third call", async () => {
  const { store, ledger } = await open([
    { land: true, hang: true },
    { land: false, hang: true },
    { land: true, hang: false },
  ]);
  const first = await take(store.claimCommands(STOP_QUERY), 1600);
  expect(first).toMatchObject({ name: "StoreUnavailable" });
  expect(ledger.row.state).toBe("running");
  expect(ledger.row.attempts).toBe(1);
  const second = await take(store.claimCommands(STOP_QUERY), 1600);
  expect(second).toMatchObject({ name: "StoreUnavailable" });
  const third = await take(store.claimCommands(STOP_QUERY), 200);
  expect(third).not.toBe("slow");
  expect(Array.isArray(third)).toBe(true);
  const claimed = (third as Claim[])[0];
  expect(claimed?.outbox_id).toBe(OUTBOX);
  expect(claimed?.attempts).toBe(1);
  expect(ledger.row.state).toBe("running");
  expect(ledger.row.attempts).toBe(1);
});

it("an expired 4th claim is never handed out a 5th time and the ready stop is claimed", async () => {
  const { store, ledger } = await open([
    { land: true, hang: true },  // 4th claim's ack is lost -> uncertain
    { land: true, hang: false },
  ]);
  // Seed the post-3rd-claim state: running, exhausted to the brink, expired.
  ledger.row.state = "running";
  ledger.row.attempts = 3;
  ledger.row.claim_token = "a3";
  ledger.row.holder = "host-a";
  ledger.row.claim_expires_at = Date.now() - 1000;
  // The 4th claim bumps attempts to 4 and loses its ack.
  const fourth = await take(store.claimCommands(STOP_QUERY), 1600);
  expect(fourth).toMatchObject({ name: "StoreUnavailable" });
  expect(ledger.row.attempts).toBe(4);
  ledger.row.claim_expires_at = Date.now() - 1000;
  ledger.add(OUTBOX2, TASK2);
  const outcome = await take(store.claimCommands(STOP_QUERY), 200);
  expect(outcome).not.toBe("slow");
  expect(Array.isArray(outcome)).toBe(true);
  const claimed = (outcome as Claim[])[0];
  expect(claimed?.outbox_id).toBe(OUTBOX2);
  expect(ledger.row.attempts).toBe(4);
});
