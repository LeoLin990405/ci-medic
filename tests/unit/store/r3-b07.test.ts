// Two tenants must share one database-wide start_worker slot. A per-tenant
// advisory key lets each tenant pass a max of 1 and hold two slots at once.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const START_T1 = "o_01JD00000000000000000000B1";
const START_T2 = "o_01JD00000000000000000000B2";
const tmp = useTmpDirs();

interface Call {
  sql: string;
  params: readonly unknown[];
}

type Rows = Record<string, unknown>[];

class MockDb {
  readonly calls: Call[] = [];
  handler: (sql: string, params: readonly unknown[]) => Rows | Promise<Rows | undefined> | undefined = () => undefined;

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    const custom = await this.handler(sql, params);
    if (custom !== undefined) return { rows: custom };
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: "2026-11-28T00:00:00.000Z" }] };
    if (sql.includes("RETURNING")) return { rows: [{ epoch: 1 }] };
    return { rows: [] };
  }
}

interface Store {
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<unknown[]>;
}

function claimRow(id: string): Record<string, unknown> {
  return {
    id, goal_id: GOAL, kind: "start_worker", task_id: TASK, attempts: 0, slot_held: false,
    payload: { task_id: TASK }, idem_key: `start_worker:${id}`, rearm_count: 0,
    spawn_intent_at: null, spawn_host: null, kill_requested: false,
  };
}

async function bind(store: Store, db: MockDb, tenant: string): Promise<void> {
  const bindPostgres = await importOrFail<
    (store: Store, client: MockDb, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  bindPostgres(store, db, {
    tenant_id: tenant,
    data_dir: tmp(`bulk-${tenant}`),
    host_id: "host-a",
    max_running_start_worker: 1,
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

it("R3-07 two tenants cannot both hold the only start_worker slot", async () => {
  let slots = 0;
  let holder: MockDb | undefined;
  const waiters: Array<() => void> = [];
  const acquire = (db: MockDb): Promise<void> => {
    if (holder === undefined) {
      holder = db;
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      waiters.push(() => {
        holder = db;
        resolve();
      });
    });
  };
  const release = (db: MockDb): void => {
    if (holder !== db) return;
    const next = waiters.shift();
    if (next === undefined) holder = undefined;
    else next();
  };
  const handler = (db: MockDb, id: string) => async (sql: string, params: readonly unknown[]): Promise<Rows | undefined> => {
    if (sql.includes("pg_advisory_xact_lock") && params[0] === "bulkhead:start_worker") {
      await acquire(db);
      return [];
    }
    if (sql.includes("count(*)") && sql.includes("slot_held")) {
      const seen = slots;
      await delay(40);
      return [{ n: seen }];
    }
    if (sql.includes("SKIP LOCKED")) return [claimRow(id)];
    if (sql.includes("slot_held = $4") && params[3] === true) {
      slots += 1;
      return [];
    }
    if (sql === "COMMIT" || sql === "ROLLBACK") {
      release(db);
      return [];
    }
    return undefined;
  };
  const leftDb = new MockDb();
  const rightDb = new MockDb();
  leftDb.handler = (sql, params) => handler(leftDb, START_T1)(sql, params);
  rightDb.handler = (sql, params) => handler(rightDb, START_T2)(sql, params);
  const left = {} as Store;
  const right = {} as Store;
  await bind(left, leftDb, "t1");
  await bind(right, rightDb, "t2");
  const claimed = (await Promise.all([
    left.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 1000 }),
    right.claimCommands({ holder: "b", kinds: ["start_worker"], limit: 1, lease_ms: 1000 }),
  ])).flat();
  expect(claimed).toHaveLength(1);
  const locks = [...leftDb.calls, ...rightDb.calls].filter((call) => call.sql.includes("pg_advisory_xact_lock"));
  expect(locks.every((call) => call.params[0] === "bulkhead:start_worker")).toBe(true);
  const claims = [...leftDb.calls, ...rightDb.calls].filter((call) => call.sql.includes("SKIP LOCKED"));
  expect(claims.map((call) => call.params[2])).toEqual(["t1", "t2"]);
});

it("R3-07 the slot count ignores tenant_id", async () => {
  const db = new MockDb();
  db.handler = (sql) => {
    if (sql.includes("SKIP LOCKED")) return [];
    if (sql.includes("count(*)") && sql.includes("slot_held")) return [{ n: 0 }];
    return undefined;
  };
  const store = {} as Store;
  await bind(store, db, "t1");
  await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 1000 });
  const claim = db.calls.find((call) => call.sql.includes("SKIP LOCKED"));
  expect(claim?.sql).toContain("o.tenant_id = $3");
  expect(claim?.params[2]).toBe("t1");
  const count = db.calls.find((call) => call.sql.includes("count(*)") && call.sql.includes("slot_held"));
  expect(count?.sql).not.toContain("tenant_id");
  expect(count?.params).toEqual([]);
  const lock = db.calls.find((call) => call.sql.includes("pg_advisory_xact_lock"));
  expect(lock?.params[0]).toBe("bulkhead:start_worker");
});
