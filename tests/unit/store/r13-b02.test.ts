// R13-02: a stop claim whose COMMIT ack is lost must be recoverable on the
// next claimCommands for the same holder, without a second attempts bump.
// Branch A: the first transaction landed. Branch B: it did not.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const OUTBOX = "o_01JD00000000000000000000B1";
const tmp = useTmpDirs();

type Rows = Record<string, unknown>[];
type Kind = "general" | "bypass" | "stop" | "cancel";

interface Held {
  client: Session;
  release(reason?: unknown): void;
}

interface Claimed {
  outbox_id: string;
  claim_token: string;
  attempts: number;
}

interface PgStore {
  claimCommands(query: {
    holder: string;
    kinds: readonly string[];
    limit: number;
    lease_ms: number;
  }): Promise<Claimed[]>;
}

interface Outbox {
  id: string;
  goal_id: string;
  kind: string;
  task_id: string;
  attempts: number;
  slot_held: boolean;
  payload: { task_id: string; reason: string; grace_ms: number };
  idem_key: string;
  rearm_count: number;
  state: "pending" | "running";
  claim_token: string | null;
  holder: string | null;
  claim_expires_at: number;
  spawn_intent_at: null;
  spawn_host: null;
  kill_requested: boolean;
}

function freshRow(): Outbox {
  return {
    id: OUTBOX,
    goal_id: GOAL,
    kind: "stop_worker",
    task_id: TASK,
    attempts: 0,
    slot_held: false,
    payload: { task_id: TASK, reason: "stop", grace_ms: 5000 },
    idem_key: `stop_worker:${TASK}`,
    rearm_count: 0,
    state: "pending",
    claim_token: null,
    holder: null,
    claim_expires_at: 0,
    spawn_intent_at: null,
    spawn_host: null,
    kill_requested: false,
  };
}

function cloneRow(row: Outbox): Outbox {
  return { ...row, payload: { ...row.payload } };
}

function project(row: Outbox): Record<string, unknown> {
  return {
    id: row.id,
    goal_id: row.goal_id,
    kind: row.kind,
    task_id: row.task_id,
    attempts: row.attempts,
    slot_held: row.slot_held,
    payload: row.payload,
    idem_key: row.idem_key,
    rearm_count: row.rearm_count,
    spawn_intent_at: row.spawn_intent_at,
    spawn_host: row.spawn_host,
    kill_requested: row.kill_requested,
  };
}

class Ledger {
  row = freshRow();
}

class Session {
  readonly calls: Array<{ sql: string; params: readonly unknown[] }> = [];
  readonly connection = {
    stream: { destroy: (): void => { this.destroyed += 1; } },
    socket: { destroy: (): void => { this.destroyed += 1; } },
  };
  destroyed = 0;
  handovers = 0;
  tx: Outbox | undefined;
  private readonly listeners = new Map<string, () => void>();
  private hang: Promise<Rows> | undefined;
  private failHang: (error: Error) => void = () => undefined;

  constructor(
    readonly name: string,
    private readonly ledger: Ledger,
    private readonly land: boolean,
    private hangNextCommit: boolean,
  ) {}

  on(event: string, listener: () => void): void {
    this.listeners.set(event, listener);
  }

  end(): Promise<void> {
    this.failHang(Object.assign(new Error("socket_closed"), { code: "ECONNRESET" }));
    this.listeners.get("end")?.();
    return Promise.resolve();
  }

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    if (sql === "BEGIN") {
      this.tx = cloneRow(this.ledger.row);
      return { rows: [] };
    }
    if (sql === "ROLLBACK") {
      this.tx = undefined;
      return { rows: [] };
    }
    if (sql === "COMMIT") {
      if (this.land && this.tx !== undefined) this.ledger.row = cloneRow(this.tx);
      this.tx = undefined;
      if (this.hangNextCommit) {
        this.hangNextCommit = false;
        let rejectHang: (error: Error) => void = () => undefined;
        this.hang = new Promise<Rows>((_resolve, reject) => {
          rejectHang = reject;
        });
        void this.hang.catch(() => undefined);
        this.failHang = rejectHang;
        return { rows: this.hang };
      }
      return { rows: [] };
    }
    if (sql.includes("pg_backend_pid")) return { rows: [{ pid: 7 }] };
    if (sql.includes("SKIP LOCKED") && !sql.startsWith("WITH target")) {
      const row = this.tx;
      if (row === undefined) return { rows: [] };
      const expired = row.claim_expires_at <= Date.now();
      const eligible = row.state === "pending" || (row.state === "running" && expired);
      return { rows: eligible ? [project(row)] : [] };
    }
    if (sql.includes("attempts = attempts + 1") && sql.includes("SET state = 'running'")) {
      const token = params[0];
      const holder = params[1];
      const lease = params[2];
      const id = params[4];
      const row = this.tx;
      if (row !== undefined && row.id === id && typeof token === "string" && typeof holder === "string") {
        row.state = "running";
        row.attempts += 1;
        row.claim_token = token;
        row.holder = holder;
        row.claim_expires_at = Date.now() + (typeof lease === "number" ? lease : 0);
      }
      return { rows: [] };
    }
    if ((sql.startsWith("UPDATE") || sql.startsWith("WITH target")) && (sql.includes("claim_token = ANY(") || sql.includes("claim_token = $6")) && sql.includes("state = 'running'") && !sql.includes("attempts = attempts + 1")) {
      this.handovers += 1;
      const next = params[0];
      const lease = params[1];
      const id = params[2];
      const holder = params[4];
      const raw = params[5];
      const candidates = Array.isArray(raw) ? raw.map(String) : [String(raw)];
      const row = this.tx;
      const matches = row !== undefined
        && row.id === id
        && row.kind === "stop_worker"
        && row.state === "running"
        && row.holder === holder
        && row.claim_token !== null
        && candidates.includes(row.claim_token)
        && typeof next === "string";
      if (!matches || row === undefined || typeof next !== "string") return { rows: [] };
      row.claim_token = next;
      row.claim_expires_at = Date.now() + (typeof lease === "number" ? lease : 0);
      return { rows: [project(row)] };
    }
    return { rows: [] };
  }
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

const STOP_QUERY = { holder: "host-a", kinds: ["stop_worker"] as const, limit: 1, lease_ms: 45_000 };

async function openPair(land: boolean): Promise<{ store: PgStore; ledger: Ledger; healthy: Session }> {
  const createLeasePool = await importOrFail<
    (clients: readonly Session[], options?: { spawn?: (dead: Session) => Promise<Session> }) => () => Promise<Held>
  >("src/infra/store/postgres.ts", "createLeasePool");
  const ledger = new Ledger();
  const hung = new Session("stop-hung", ledger, land, true);
  const healthy = new Session("stop-healthy", ledger, true, false);
  const stopLease = createLeasePool([hung], { spawn: async () => healthy });
  const generalLease = createLeasePool([new Session("general", ledger, true, false)]);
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
  bindPostgres(store, new Session("main", ledger, true, false), {
    tenant_id: "default",
    data_dir: tmp(land ? "r13-02-a" : "r13-02-b"),
    host_id: "host-a",
  }, undefined, undefined, {
    lease: (kind) => (kind === "stop" ? stopLease() : generalLease()),
  });
  return { store, ledger, healthy };
}

it("R13-02 branch A hands a committed unknown stop claim to the next caller without a second attempts bump", async () => {
  const { store, ledger, healthy } = await openPair(true);
  const first = await take(store.claimCommands(STOP_QUERY), 1600);
  expect(first).toMatchObject({ name: "StoreUnavailable", commit_unknown: true });
  expect(ledger.row.state).toBe("running");
  expect(ledger.row.attempts).toBe(1);
  const buried = ledger.row.claim_token;
  expect(typeof buried).toBe("string");
  const started = performance.now();
  const second = await take(store.claimCommands(STOP_QUERY), 200);
  const elapsed = performance.now() - started;
  expect(second).not.toBe("slow");
  expect(elapsed).toBeLessThan(100);
  expect(Array.isArray(second)).toBe(true);
  const claimed = (second as Claimed[])[0];
  expect(claimed?.outbox_id).toBe(OUTBOX);
  expect(claimed?.attempts).toBe(1);
  expect(claimed?.claim_token).not.toBe(buried);
  expect(ledger.row.claim_token).toBe(claimed?.claim_token);
  expect(ledger.row.attempts).toBe(1);
  expect(healthy.handovers).toBe(1);
});

it("R13-02 branch B drops the uncertain token when the first commit rolled back and claims the pending row once", async () => {
  const { store, ledger, healthy } = await openPair(false);
  const first = await take(store.claimCommands(STOP_QUERY), 1600);
  expect(first).toMatchObject({ name: "StoreUnavailable", commit_unknown: true });
  expect(ledger.row.state).toBe("pending");
  expect(ledger.row.attempts).toBe(0);
  expect(ledger.row.claim_token).toBeNull();
  const second = await take(store.claimCommands(STOP_QUERY), 200);
  expect(second).not.toBe("slow");
  expect(healthy.handovers).toBe(1);
  expect(Array.isArray(second)).toBe(true);
  const claimed = (second as Claimed[])[0];
  expect(claimed?.outbox_id).toBe(OUTBOX);
  expect(claimed?.attempts).toBe(1);
  expect(ledger.row.state).toBe("running");
  expect(ledger.row.attempts).toBe(1);
});
