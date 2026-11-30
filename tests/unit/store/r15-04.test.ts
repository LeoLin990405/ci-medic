// R15-04: uncertain stop maps must not FIFO-evict below a batch of 40; all tokens
// hand over after a lost COMMIT when the first row is on attempt 4.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const tmp = useTmpDirs();
const HOLDER = "host-a";

type Rows = Record<string, unknown>[];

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
  spawn_intent_at: null;
  spawn_host: null;
  kill_requested: boolean;
}

function newRow(index: number): Row {
  const taskId = `t_01JD0000000000000000000${String(index).padStart(2, "0")}`;
  const id = `o_01JD0000000000000000000${String(index).padStart(2, "0")}`;
  return {
    id, goal_id: GOAL, kind: "stop_worker", task_id: taskId, attempts: index === 1 ? 3 : 0,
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
    kill_requested: row.kill_requested,
  };
}

class Ledger {
  readonly rows: Row[] = Array.from({ length: 40 }, (_, i) => newRow(i + 1));
}

class Session {
  readonly calls: Array<{ sql: string; params: readonly unknown[] }> = [];
  tx = new Map<string, Row>();
  constructor(
    readonly name: string,
    private readonly ledger: Ledger,
    private readonly land: boolean,
    private readonly hang: boolean,
  ) {}

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    if (sql === "BEGIN") {
      this.tx = new Map(this.ledger.rows.map((r) => [r.id, cloneRow(r)]));
      return { rows: [] };
    }
    if (sql === "ROLLBACK") { this.tx = new Map(); return { rows: [] }; }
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
      const row = this.tx.get(String(params[4]));
      if (row !== undefined) {
        row.state = "running";
        row.attempts += 1;
        row.claim_token = String(params[0]);
        row.holder = String(params[1]);
        row.claim_expires_at = Date.now() + Number(params[2] ?? 0);
      }
      return { rows: [] };
    }
    if (sql.includes("UPDATE outbox") && !sql.includes("attempts = attempts + 1")) {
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
      return { rows: [project(row)] };
    }
    if (sql.includes("AS live") && sql.includes("claim_token")) {
      const id = String(params[0] ?? "");
      const row = this.tx.get(id);
      if (row === undefined) return { rows: [] };
      const live = row.claim_expires_at > Date.now();
      return {
        rows: [{
          state: row.state,
          holder: row.holder,
          claim_token: row.claim_token,
          live,
          attempts: row.attempts,
        }],
      };
    }
    if (sql.includes("SKIP LOCKED") && !sql.startsWith("WITH target")) {
      const rows = [...this.tx.values()].filter((row) => {
        const expired = row.claim_expires_at <= Date.now();
        return row.attempts < 4 && (row.state === "pending" || (row.state === "running" && expired));
      });
      const limit = Number(params[1] ?? 0);
      return { rows: rows.slice(0, limit).map((row) => ({ ...project(row), kill_requested: false })) };
    }
    return { rows: [] };
  }
}

async function take(pending: Promise<unknown>, ms: number): Promise<unknown> {
  const outcome = await Promise.race([
    pending.then((v: unknown) => v, (e: unknown) => e),
    new Promise<string>((resolve) => { setTimeout(() => resolve("slow"), ms); }),
  ]);
  return outcome;
}

interface PgStore {
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Array<{ outbox_id: string; attempts: number }>>;
}

async function open(): Promise<{ store: PgStore; ledger: Ledger }> {
  const createLeasePool = await importOrFail<
    (clients: readonly Session[], options?: { spawn?: (dead: Session) => Promise<Session> }) => () => Promise<{ client: Session; release(): void }>
  >("src/infra/store/postgres.ts", "createLeasePool");
  const bindPostgres = await importOrFail<
    (store: PgStore, client: Session, config: unknown, hooks: undefined, listen: undefined,
     lane: { lease: (k: string) => Promise<{ client: Session; release(): void }> }) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const ledger = new Ledger();
  const plan = [{ land: true, hang: true }, { land: true, hang: false }] as const;
  let cursor = 0;
  const stop = (): Session => {
    const spec = plan[Math.min(cursor, plan.length - 1)] ?? { land: true, hang: false };
    cursor += 1;
    return new Session(`stop-${cursor}`, ledger, spec.land, spec.hang);
  };
  const stopLease = createLeasePool([stop()], { spawn: async () => stop() });
  const generalLease = createLeasePool([new Session("general", ledger, true, false)]);
  const store = {} as PgStore;
  bindPostgres(store, new Session("main", ledger, true, false), {
    tenant_id: "default", data_dir: tmp("r15-04"), host_id: HOLDER,
  }, undefined, undefined, {
    lease: (kind) => (kind === "stop" ? stopLease() : generalLease()),
  });
  return { store, ledger };
}

const QUERY = { holder: HOLDER, kinds: ["stop_worker"] as const, limit: 40, lease_ms: 45_000 };

it("R15-04 a lost COMMIT on a batch of 40 stop claims hands every row over on the next call", async () => {
  const { store, ledger } = await open();
  const first = await take(store.claimCommands(QUERY), 6500);
  expect(first).toMatchObject({ name: "StoreUnavailable" });
  expect(ledger.rows.every((row) => row.state === "running")).toBe(true);
  expect(ledger.rows[0]?.attempts).toBe(4);
  const second = await take(store.claimCommands(QUERY), 400);
  expect(second).not.toBe("slow");
  expect(Array.isArray(second)).toBe(true);
  const claimed = second as Array<{ outbox_id: string; attempts: number }>;
  expect(claimed).toHaveLength(40);
  const lead = claimed.find((row) => row.outbox_id === "o_01JD000000000000000000001");
  expect(lead?.attempts).toBe(4);
});