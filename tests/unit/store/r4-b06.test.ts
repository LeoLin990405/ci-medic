// Structural arguments must be rejected before a write when they hold a known secret.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";
const SECRET = "alphasecretvalue01";

interface Call {
  sql: string;
  params: readonly unknown[];
}

class Client {
  readonly calls: Call[] = [];

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ sql, params });
    if (sql.includes("pg_backend_pid")) return { rows: [{ pid: 4 }] };
    if (sql.includes("FROM goals")) {
      return { rows: [{ id: GOAL, state: "classify", last_hash: "ab".repeat(32), last_seq: 1, kill_requested: false, spent: {}, budget: {} }] };
    }
    if (sql.includes("goal_leases")) return { rows: [{ holder: "h1", epoch: 1, live: true }] };
    if (sql.includes("AS now")) return { rows: [{ now: "2026-11-28T00:00:00.000Z" }] };
    return { rows: [] };
  }
}

interface GoalTx {
  scheduleTimer(timer: { key: string; due_in_ms: number; purpose: string; ref: string }): Promise<unknown>;
  updateGoalProjection(patch: { spent?: Record<string, unknown> }): Promise<void>;
}

interface Store {
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<unknown>;
  recordHeartbeat(hostId: string): Promise<void>;
  withGoalTx(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: GoalTx) => Promise<unknown>): Promise<unknown>;
}

async function bind(store: Store, db: Client): Promise<void> {
  const bindPostgres = await importOrFail<
    (store: Store, client: Client, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  bindPostgres(store, db, {
    tenant_id: "default",
    data_dir: tmp("r4-secret"),
    host_id: "host-a",
    known_secrets: [SECRET],
  });
}

it("R4-06 a known secret in a command holder never reaches SQL or the error", async () => {
  const db = new Client();
  const store = {} as Store;
  await bind(store, db);
  const error = await store.claimCommands({
    holder: SECRET, kinds: ["stop_worker"], limit: 1, lease_ms: 1000,
  }).then(() => undefined, (caught: unknown) => caught);
  expect(error).toMatchObject({ name: "InvalidEvent" });
  expect(JSON.stringify(error)).not.toContain(SECRET);
  expect(JSON.stringify(db.calls)).not.toContain(SECRET);
});

it("R4-06 a known secret in a timer purpose or a projection spent is rejected", async () => {
  const db = new Client();
  const store = {} as Store;
  await bind(store, db);
  const timer = await store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async (tx) => {
    await tx.scheduleTimer({ key: "k", due_in_ms: 10, purpose: SECRET, ref: "r" });
  }).then(() => undefined, (caught: unknown) => caught);
  expect(timer).toMatchObject({ name: "InvalidEvent" });
  expect(JSON.stringify(timer)).not.toContain(SECRET);
  expect(JSON.stringify(db.calls)).not.toContain(SECRET);
  const spent = await store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async (tx) => {
    await tx.updateGoalProjection({
      spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0, extra: 1 },
    });
  }).then(() => undefined, (caught: unknown) => caught);
  expect(spent).toMatchObject({ name: "InvalidEvent" });
});

it("R4-06 the fake store rejects a secret holder and a secret host", async () => {
  const factory = await importOrFail<{
    create(kind: string, config: unknown): {
      start(): Promise<void>;
      dispose(): Promise<void>;
      claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<unknown>;
      recordHeartbeat(hostId: string): Promise<void>;
    };
  }>("src/infra/store/index.ts", "EventStoreFactory");
  const store = factory.create("fake", {
    knownSecrets: [SECRET],
    clock: { now: () => Date.parse("2026-11-28T00:00:00.000Z") },
  });
  await store.start();
  try {
    const claim = await store.claimCommands({
      holder: SECRET, kinds: ["stop_worker"], limit: 1, lease_ms: 1000,
    }).then(() => undefined, (caught: unknown) => caught);
    expect(claim).toMatchObject({ name: "InvalidEvent" });
    expect(JSON.stringify(claim)).not.toContain(SECRET);
    const beat = await store.recordHeartbeat(SECRET).then(() => undefined, (caught: unknown) => caught);
    expect(beat).toMatchObject({ name: "InvalidEvent" });
    expect(JSON.stringify(beat)).not.toContain(SECRET);
  } finally {
    await store.dispose();
  }
});

it("R4-06 a store error drops an alphanumeric known secret from its JSON", async () => {
  const IdempotencyConflict = await importOrFail<
    new (data?: { outbox_id?: string; knownSecrets?: readonly string[] }) => { outbox_id?: string; toJSON(): Record<string, unknown> }
  >("src/infra/store/errors.ts", "IdempotencyConflict");
  const error = new IdempotencyConflict({ outbox_id: SECRET, knownSecrets: [SECRET] });
  expect(error.outbox_id).toBeUndefined();
  expect(JSON.stringify(error.toJSON())).not.toContain(SECRET);
});
