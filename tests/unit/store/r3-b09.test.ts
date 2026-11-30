// K1 must insert with ON CONFLICT DO NOTHING and read the row back.
// A duplicate key is not a store outage: the same target continues, a
// different target is an idempotency conflict. kill_requests is keyed by kill_id.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const GOAL_B = "g_01JD00000000000000000000C3";
const CAUSE = "e_01JD00000000000000000000E1";
const REQUEST = "r_01JD00000000000000000000R1";
const KILL = `kill-${"ab".repeat(16)}`;
const ACTOR = "operator:operator";
const HASH = "ab".repeat(32);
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
  requestKill(
    target: string,
    actor: string,
    killId: string,
    meta: { request_id: string; audit: Record<string, unknown> },
  ): Promise<{ goal_ids: string[] }>;
}

function goalRow(): Record<string, unknown> {
  return {
    id: GOAL, tenant_id: "default", state: "classify", outcome: null, stop_reason: null,
    objective: "fix", last_seq: 1, last_hash: HASH, kill_requested: false,
    needs_turn: false, projection_source: "normal",
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    budget: { max_tokens: 1, max_agent_turns: 1, max_worker_runs: 1, max_wall_clock_s: 1 },
  };
}

function killRow(target: string, actor = ACTOR): Record<string, unknown> {
  return { kill_id: KILL, scope: "goal", target, actor, state: "registered", request_id: REQUEST, request_role: "operator", request_action: "goal_kill" };
}

function meta(): { request_id: string; audit: Record<string, unknown> } {
  return {
    request_id: REQUEST,
    audit: { role: "operator", action: "goal_kill", target: GOAL, request_id: REQUEST, kill_id: KILL },
  };
}

function duplicate(): Error {
  const error = new Error("duplicate key") as Error & { code: string };
  error.code = "23505";
  return error;
}

async function bind(db: MockDb): Promise<Store> {
  const bindPostgres = await importOrFail<
    (store: Store, client: MockDb, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as Store;
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("k1"), host_id: "host-a" });
  return store;
}

function hold(db: MockDb): void {
  const prior = db.handler;
  db.handler = (sql, params) => {
    if (sql.includes("FROM goals WHERE id = $1") && sql.includes("FOR UPDATE")) return [goalRow()];
    if (sql.includes("ORDER BY goal_seq DESC")) return [{ id: CAUSE }];
    return prior(sql, params);
  };
}

it("R3-09 K1 uses on conflict do nothing for the kill_id primary key", async () => {
  const db = new MockDb();
  hold(db);
  db.handler = ((prior) => (sql: string, params: readonly unknown[]) => {
    if (sql.includes("FROM kill_requests")) return [];
    return prior(sql, params);
  })(db.handler);
  const store = await bind(db);
  await store.requestKill(GOAL, ACTOR, KILL, meta()).catch(() => undefined);
  const insert = db.calls.find((call) => call.sql.includes("INSERT INTO kill_requests"));
  expect(insert?.sql).toContain("ON CONFLICT (kill_id) DO NOTHING");
  expect(insert?.params[4]).toBe(ACTOR);
  expect(insert?.params[5]).toBe(REQUEST);
  expect(insert?.params[6]).toBe("operator");
  expect(insert?.params[7]).toBe("goal_kill");
});

it("R3-09 a duplicate insert of the same kill reads back and continues", async () => {
  const db = new MockDb();
  hold(db);
  let inserted = false;
  db.handler = ((prior) => (sql: string, params: readonly unknown[]) => {
    if (sql.includes("INSERT INTO kill_requests")) {
      if (!sql.includes("ON CONFLICT (kill_id) DO NOTHING")) throw duplicate();
      inserted = true;
      return [];
    }
    if (sql.includes("FROM kill_requests")) return inserted ? [killRow(GOAL)] : [];
    return prior(sql, params);
  })(db.handler);
  const store = await bind(db);
  await expect(store.requestKill(GOAL, ACTOR, KILL, meta())).resolves.toEqual({ goal_ids: [GOAL] });
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(true);
});

it("R3-09 a duplicate insert for another target is an idempotency conflict", async () => {
  const db = new MockDb();
  hold(db);
  let inserted = false;
  db.handler = ((prior) => (sql: string, params: readonly unknown[]) => {
    if (sql.includes("INSERT INTO kill_requests")) {
      if (!sql.includes("ON CONFLICT (kill_id) DO NOTHING")) throw duplicate();
      inserted = true;
      return [];
    }
    if (sql.includes("FROM kill_requests")) return inserted ? [killRow(GOAL_B)] : [];
    return prior(sql, params);
  })(db.handler);
  const store = await bind(db);
  await expect(store.requestKill(GOAL, ACTOR, KILL, meta())).rejects.toMatchObject({
    name: "IdempotencyConflict",
    kill_id: KILL,
  });
  expect(db.calls.some((call) => call.sql.includes("INSERT INTO events"))).toBe(false);
});

it("R3-09 a duplicate insert for another actor is an idempotency conflict", async () => {
  const db = new MockDb();
  hold(db);
  let inserted = false;
  db.handler = ((prior) => (sql: string, params: readonly unknown[]) => {
    if (sql.includes("INSERT INTO kill_requests")) {
      if (!sql.includes("ON CONFLICT (kill_id) DO NOTHING")) throw duplicate();
      inserted = true;
      return [];
    }
    if (sql.includes("FROM kill_requests")) {
      return inserted ? [killRow(GOAL, "operator:admin")] : [];
    }
    return prior(sql, params);
  })(db.handler);
  const store = await bind(db);
  await expect(store.requestKill(GOAL, ACTOR, KILL, meta())).rejects.toMatchObject({
    name: "IdempotencyConflict",
    kill_id: KILL,
  });
});
