// An empty worker bulkhead must not hand out two slots, and a stop that
// writes the exit must free the original start_worker slot in that transaction.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const STOP = "o_01JD00000000000000000000B1";
const START = "o_01JD00000000000000000000B2";
const CAUSE = "e_01JD00000000000000000000E1";
const TOKEN = "tok";
const HASH = "ab".repeat(32);
const TENANT = "t2";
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
  completeCommand(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<{ ok: boolean }>;
}

function goalRow(): Record<string, unknown> {
  return {
    id: GOAL, tenant_id: TENANT, state: "classify", outcome: null, stop_reason: null,
    objective: "fix", last_seq: 1, last_hash: HASH, kill_requested: false,
    needs_turn: false, projection_source: "normal",
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    budget: { max_tokens: 1, max_agent_turns: 1, max_worker_runs: 1, max_wall_clock_s: 1 },
  };
}

function claimRow(id: string): Record<string, unknown> {
  return {
    id, goal_id: GOAL, kind: "start_worker", task_id: TASK, attempts: 0, slot_held: false,
    payload: { task_id: TASK }, idem_key: `start_worker:${id}`, rearm_count: 0,
    spawn_intent_at: null, spawn_host: null, kill_requested: false,
  };
}

async function bind(store: Store, db: MockDb): Promise<void> {
  const bindPostgres = await importOrFail<
    (store: Store, client: MockDb, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  bindPostgres(store, db, {
    tenant_id: TENANT,
    data_dir: tmp("bulk"),
    host_id: "host-a",
    max_running_start_worker: 1,
  });
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

it("C2-CONC-02 two connections cannot both take the only empty slot", async () => {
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
  let issued = 0;
  const handler = (db: MockDb) => async (sql: string, params: readonly unknown[]): Promise<Rows | undefined> => {
    if (sql.includes("pg_advisory_xact_lock") && params[0] === "bulkhead:start_worker") {
      await acquire(db);
      return [];
    }
    if (sql.includes("count(*)") && sql.includes("slot_held")) {
      const seen = slots;
      await delay(40);
      return [{ n: seen }];
    }
    if (sql.includes("SKIP LOCKED")) {
      issued += 1;
      return [claimRow(issued === 1 ? START : STOP)];
    }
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
  leftDb.handler = (sql, params) => handler(leftDb)(sql, params);
  rightDb.handler = (sql, params) => handler(rightDb)(sql, params);
  const left = {} as Store;
  const right = {} as Store;
  await bind(left, leftDb);
  await bind(right, rightDb);
  const claimed = (await Promise.all([
    left.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 1000 }),
    right.claimCommands({ holder: "b", kinds: ["start_worker"], limit: 1, lease_ms: 1000 }),
  ])).flat();
  expect(claimed).toHaveLength(1);
  const locks = [...leftDb.calls, ...rightDb.calls].filter((call) => call.sql.includes("pg_advisory_xact_lock"));
  expect(locks.every((call) => call.params[0] === "bulkhead:start_worker")).toBe(true);
  expect(locks.length).toBeGreaterThan(0);
});

it("C2-CMD-04 the bulkhead lock wraps the count and the claim", async () => {
  const db = new MockDb();
  db.handler = (sql) => {
    if (sql.includes("SKIP LOCKED")) return [];
    if (sql.includes("count(*)") && sql.includes("slot_held")) return [{ n: 0 }];
    return undefined;
  };
  const store = {} as Store;
  await bind(store, db);
  await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 1000 });
  const lock = db.calls.find((call) => call.sql.includes("pg_advisory_xact_lock"));
  expect(lock?.params[0]).toBe("bulkhead:start_worker");
  expect(lock?.sql).toContain("hashtext");
  const lockAt = db.calls.indexOf(lock ?? { sql: "", params: [] });
  const countAt = db.calls.findIndex((call) => call.sql.includes("count(*)") && call.sql.includes("slot_held"));
  const claimAt = db.calls.findIndex((call) => call.sql.includes("SKIP LOCKED"));
  const beginAt = db.calls.findIndex((call) => call.sql === "BEGIN");
  const commitAt = db.calls.findIndex((call) => call.sql === "COMMIT");
  expect(lockAt).toBeGreaterThan(beginAt);
  expect(countAt).toBeGreaterThan(lockAt);
  expect(claimAt).toBeGreaterThan(countAt);
  expect(commitAt).toBeGreaterThan(claimAt);
});

it("R22 a stop that writes worker.exited frees the start_worker slot", async () => {
  const db = new MockDb();
  db.handler = (sql) => {
    if (sql.includes("SELECT goal_id FROM outbox")) return [{ goal_id: GOAL }];
    if (sql.includes("FROM goals") && sql.includes("FOR UPDATE")) return [goalRow()];
    if (sql.includes("FROM outbox") && sql.includes("FOR UPDATE")) {
      return [{
        id: STOP, goal_id: GOAL, task_id: TASK, kind: "stop_worker", state: "running",
        claim_token: TOKEN, attempts: 1, slot_held: false, spawn_intent_at: null, spawn_host: null,
        last_error: null, error_code: null, last_outcome: null, last_params_sha256: null,
        idem_key: `stop_worker:${TASK}`, payload: { task_id: TASK, reason: "stop", grace_ms: 5000 },
        fingerprint: "fp", rearm_count: 0, fresh: true,
      }];
    }
    if (sql.includes("kind = $3")) {
      return [{
        id: START, goal_id: GOAL, task_id: TASK, kind: "start_worker", state: "dead",
        error_code: "claims_exhausted", spawn_intent_at: "2026-11-28T00:00:00.000Z",
        idem_key: `start_worker:${TASK}`, slot_held: true,
      }];
    }
    return undefined;
  };
  const store = {} as Store;
  await bind(store, db);
  const done = await store.completeCommand(STOP, TOKEN, [{
    type: "worker.exited", v: 1, actor: "host", task_id: TASK, causation_id: CAUSE,
    idem_key: `${START}:worker.exited`,
    payload: {
      task_id: TASK, outbox_id: START, exit_code: null, signal: null,
      reason: "crashed", duration_ms: 0, detail: "",
    },
  }]);
  expect(done.ok).toBe(true);
  const release = db.calls.find((call) =>
    call.sql.includes("UPDATE") && call.sql.includes("slot_held") && call.params.includes(START));
  const exitAt = db.calls.findIndex((call) => call.sql.includes("INSERT INTO events") && call.params.includes("worker.exited"));
  const commitAt = db.calls.findIndex((call) => call.sql === "COMMIT");
  expect(release).toBeDefined();
  expect(db.calls.indexOf(release ?? { sql: "", params: [] })).toBeGreaterThan(exitAt);
  expect(commitAt).toBeGreaterThan(db.calls.indexOf(release ?? { sql: "", params: [] }));
});

it("C2-CMD-04 the host passes max_workers into the production store", () => {
  const source = readFileSync(repoPath("src/main.ts"), "utf8");
  expect(source).toContain("max_running_start_worker: loaded.config.max_workers");
});
