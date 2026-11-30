// A goal transaction object must die before commit and must not query afterwards.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";

interface Call {
  sql: string;
  params: readonly unknown[];
}

class Client {
  readonly calls: Call[] = [];

  constructor(readonly name: string) {}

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

interface LiveTx {
  now(): Promise<string>;
}

interface Store {
  withGoalTx(
    goalId: string,
    lease: { holder: string; epoch: number },
    fn: (tx: LiveTx) => Promise<unknown>,
  ): Promise<unknown>;
  withEmergencyTx(
    goalId: string,
    lease: { holder: string; epoch: number },
    fn: (tx: LiveTx) => Promise<unknown>,
  ): Promise<unknown>;
}

async function bind(store: Store, main: Client, lane: Client): Promise<void> {
  const bindPostgres = await importOrFail<
    (
      store: Store,
      client: Client,
      config: unknown,
      hooks: undefined,
      listen: undefined,
      lane: { lease: () => Promise<{ client: Client; release(): void }> },
    ) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  bindPostgres(store, main, {
    tenant_id: "default", data_dir: tmp("r4-tx"), host_id: "host-a",
  }, undefined, undefined, {
    lease: () => Promise.resolve({ client: lane, release() { return undefined; } }),
  });
}

function queries(client: Client): number {
  return client.calls.length;
}

it("R4-05 a committed goal tx does not query after it returns", async () => {
  const main = new Client("main");
  const lane = new Client("lane");
  const store = {} as Store;
  await bind(store, main, lane);
  let saved: LiveTx | undefined;
  await store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async (tx) => {
    const before = queries(lane);
    await tx.now();
    expect(queries(lane)).toBeGreaterThan(before);
    expect(main.calls.some((call) => call.sql.includes("AS now"))).toBe(false);
    saved = tx;
    return "ok";
  });
  const laneBefore = queries(lane);
  const mainBefore = queries(main);
  await expect(saved?.now()).rejects.toMatchObject({ name: "TransactionClosed" });
  expect(queries(lane)).toBe(laneBefore);
  expect(queries(main)).toBe(mainBefore);
});

it("R4-05 a rolled-back goal tx does not query after the rollback", async () => {
  const main = new Client("main");
  const lane = new Client("lane");
  const store = {} as Store;
  await bind(store, main, lane);
  let saved: LiveTx | undefined;
  await expect(store.withGoalTx(GOAL, { holder: "h1", epoch: 1 }, async (tx) => {
    saved = tx;
    throw new Error("boom");
  })).rejects.toThrow("boom");
  const laneBefore = queries(lane);
  const mainBefore = queries(main);
  await expect(saved?.now()).rejects.toMatchObject({ name: "TransactionClosed" });
  expect(queries(lane)).toBe(laneBefore);
  expect(queries(main)).toBe(mainBefore);
  expect(lane.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
  expect(lane.calls.some((call) => call.sql === "COMMIT")).toBe(false);
});

it("R4-05 a committed emergency tx is closed on the same connection", async () => {
  const main = new Client("main");
  const lane = new Client("lane");
  const store = {} as Store;
  await bind(store, main, lane);
  let saved: LiveTx | undefined;
  await store.withEmergencyTx(GOAL, { holder: "h1", epoch: 1 }, async (tx) => {
    await tx.now();
    saved = tx;
    return "ok";
  });
  expect(lane.calls.some((call) => call.sql.includes("AS now"))).toBe(true);
  expect(main.calls.some((call) => call.sql.includes("AS now"))).toBe(false);
  const laneBefore = queries(lane);
  const mainBefore = queries(main);
  await expect(saved?.now()).rejects.toMatchObject({ name: "TransactionClosed" });
  expect(queries(lane)).toBe(laneBefore);
  expect(queries(main)).toBe(mainBefore);
});
