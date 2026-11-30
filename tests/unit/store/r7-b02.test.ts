// A full start_worker bulkhead must still reclaim an expired slot_held row,
// and a run_review behind an older pending start, when limit is 1. Reclaiming
// must not spend another slot. A batch that fills the last free slot must ask
// once more for rows that do not need a new slot.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const TASK2 = "t_01JD00000000000000000000T2";
const BLOCKER = "o_01JD00000000000000000000B1";
const RECLAIM = "o_01JD00000000000000000000B2";
const REVIEW = "o_01JD00000000000000000000B3";
const NEWER = "o_01JD00000000000000000000B4";
const tmp = useTmpDirs();

interface Call {
  sql: string;
  params: readonly unknown[];
}

interface Row {
  id: string;
  kind: string;
  task_id: string;
  slot_held: boolean;
  attempts: number;
}

class MockDb {
  readonly calls: Call[] = [];
  handler: (sql: string, params: readonly unknown[]) => Record<string, unknown>[] | undefined = () => undefined;

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ sql, params });
    const custom = this.handler(sql, params);
    if (custom !== undefined) return { rows: custom };
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: "2026-11-28T00:00:00.000Z" }] };
    return { rows: [] };
  }
}

interface Store {
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Array<Record<string, unknown>>>;
}

function view(row: Row): Record<string, unknown> {
  return {
    id: row.id,
    goal_id: GOAL,
    kind: row.kind,
    task_id: row.task_id,
    attempts: row.attempts,
    slot_held: row.slot_held,
    payload: { task_id: row.task_id },
    idem_key: `${row.kind}:${row.id}`,
    rearm_count: 0,
    spawn_intent_at: null,
    spawn_host: null,
    kill_requested: false,
  };
}

async function bind(store: Store, db: MockDb, maxRunning: number): Promise<void> {
  const bindPostgres = await importOrFail<
    (store: Store, client: MockDb, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  bindPostgres(store, db, {
    tenant_id: "default",
    data_dir: tmp(`r7-b02-${maxRunning}-${db.calls.length}`),
    host_id: "host-a",
    max_running_start_worker: maxRunning,
  });
}

function install(db: MockDb, rows: readonly Row[], counted: number): { taken: Set<string> } {
  const taken = new Set<string>();
  db.handler = (sql, params) => {
    if (sql.includes("count(*)") && sql.includes("slot_held")) return [{ n: counted }];
    if (!sql.includes("SKIP LOCKED")) return undefined;
    const limit = Number(params[1]);
    const gated = sql.includes("$4::boolean");
    const canNew = params[3] === true;
    const visible = rows.filter((row) => {
      if (taken.has(row.id)) return false;
      if (!gated) return true;
      if (row.kind !== "start_worker") return true;
      if (row.slot_held) return true;
      return canNew;
    });
    return visible.slice(0, limit).map(view);
  };
  return { taken };
}

function claimSql(db: MockDb): string {
  const call = db.calls.find((item) => item.sql.includes("SKIP LOCKED"));
  return call === undefined ? "" : call.sql;
}

it("R7 a full bulkhead still reclaims an expired start on every poll", async () => {
  const db = new MockDb();
  const gate = install(db, [
    { id: BLOCKER, kind: "start_worker", task_id: TASK, slot_held: false, attempts: 0 },
    { id: RECLAIM, kind: "start_worker", task_id: TASK2, slot_held: true, attempts: 2 },
  ], 1);
  const store = {} as Store;
  await bind(store, db, 1);
  const polls: string[][] = [];
  for (let n = 0; n < 3; n += 1) {
    const claimed = await store.claimCommands({ holder: "h1", kinds: ["start_worker"], limit: 1, lease_ms: 1000 });
    const ids = claimed.map((row) => String(row["outbox_id"]));
    for (const id of ids) gate.taken.add(id);
    polls.push(ids);
  }
  expect(polls).toEqual([[RECLAIM], [], []]);
  const claims = db.calls.filter((call) => call.sql.includes("SKIP LOCKED"));
  expect(claims.length).toBeGreaterThan(0);
  expect(claims.every((call) => call.params[3] === false)).toBe(true);
  const sql = claimSql(db);
  const predicate = sql.indexOf("OR o.slot_held OR $4::boolean");
  const order = sql.lastIndexOf("ORDER BY");
  expect(predicate).toBeGreaterThan(0);
  expect(order).toBeGreaterThan(predicate);
  const marked = db.calls.filter((call) => call.sql.includes("SET state = 'running'")).map((call) => call.params[4]);
  expect(marked).toEqual([RECLAIM]);
});

it("R7 a full bulkhead still claims a review behind a pending start", async () => {
  const db = new MockDb();
  install(db, [
    { id: BLOCKER, kind: "start_worker", task_id: TASK, slot_held: false, attempts: 0 },
    { id: REVIEW, kind: "run_review", task_id: TASK2, slot_held: false, attempts: 1 },
  ], 1);
  const store = {} as Store;
  await bind(store, db, 1);
  const claimed = await store.claimCommands({
    holder: "h1",
    kinds: ["start_worker", "run_review"],
    limit: 1,
    lease_ms: 1000,
  });
  expect(claimed.map((row) => row["outbox_id"])).toEqual([REVIEW]);
  const claim = db.calls.find((call) => call.sql.includes("SKIP LOCKED"));
  expect(claim?.params[3]).toBe(false);
  const marked = db.calls.filter((call) => call.sql.includes("SET state = 'running'"));
  expect(marked).toHaveLength(1);
  expect(marked[0]?.params[4]).toBe(REVIEW);
});

it("R7 reclaiming a held start does not spend another slot", async () => {
  const db = new MockDb();
  install(db, [
    { id: RECLAIM, kind: "start_worker", task_id: TASK, slot_held: true, attempts: 1 },
    { id: BLOCKER, kind: "start_worker", task_id: TASK2, slot_held: false, attempts: 0 },
    { id: NEWER, kind: "start_worker", task_id: TASK, slot_held: false, attempts: 0 },
  ], 1);
  const store = {} as Store;
  await bind(store, db, 2);
  const claimed = await store.claimCommands({ holder: "h1", kinds: ["start_worker"], limit: 2, lease_ms: 1000 });
  expect(claimed.map((row) => row["outbox_id"])).toEqual([RECLAIM, BLOCKER]);
  const marks = db.calls.filter((call) => call.sql.includes("SET state = 'running'"));
  expect(marks.map((call) => call.params[4])).toEqual([RECLAIM, BLOCKER]);
  expect(marks.every((call) => call.params[3] === true)).toBe(true);
});

it("R7 filling the last free slot still reaches a later reclaim", async () => {
  const db = new MockDb();
  install(db, [
    { id: BLOCKER, kind: "start_worker", task_id: TASK, slot_held: false, attempts: 0 },
    { id: NEWER, kind: "start_worker", task_id: TASK2, slot_held: false, attempts: 0 },
    { id: RECLAIM, kind: "start_worker", task_id: TASK, slot_held: true, attempts: 3 },
  ], 0);
  const store = {} as Store;
  await bind(store, db, 1);
  const claimed = await store.claimCommands({ holder: "h1", kinds: ["start_worker"], limit: 2, lease_ms: 1000 });
  expect(claimed.map((row) => row["outbox_id"])).toEqual([BLOCKER, RECLAIM]);
  const claims = db.calls.filter((call) => call.sql.includes("SKIP LOCKED"));
  expect(claims.map((call) => call.params[3])).toEqual([true, false]);
  expect(claims[1]?.params[1]).toBe(1);
});
