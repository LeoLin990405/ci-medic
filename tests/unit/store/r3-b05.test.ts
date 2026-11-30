// Known secrets must be rejected before SQL and before any error is built.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const OUTBOX = "o_01JD00000000000000000000B1";
const CAUSE = "e_01JD00000000000000000000E1";
const REQUEST = "r_01JD00000000000000000000R1";
const KILL = `kill-${"ab".repeat(16)}`;
const SECRET = "alphasecretvalue01";
const HASH = "ab".repeat(32);
const TOKEN = "tok";
const LEASE = { holder: "h1", epoch: 1 };
const TREE = "a".repeat(40);
const tmp = useTmpDirs();

interface Call {
  sql: string;
  params: readonly unknown[];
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

interface Tx {
  appendEvents(drafts: readonly Record<string, unknown>[]): Promise<unknown>;
  updateGoalProjection(patch: {
    state?: string;
    outcome?: string;
    stop_reason?: string;
    projection_source?: string;
  }): Promise<void>;
}

interface Store {
  withGoalTx<T>(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: Tx) => Promise<T>): Promise<T>;
  appendCommandEvents(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<unknown>;
  requestKill(
    target: string,
    actor: string,
    killId: string,
    meta: { request_id: string; audit: Record<string, unknown> },
  ): Promise<unknown>;
}

function goalRow(): Record<string, unknown> {
  return {
    id: GOAL, tenant_id: "default", state: "classify", outcome: null, stop_reason: null,
    objective: "fix", last_seq: 4, last_hash: HASH, kill_requested: false,
    needs_turn: false, projection_source: "normal",
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    budget: { max_tokens: 1, max_agent_turns: 1, max_worker_runs: 1, max_wall_clock_s: 1 },
  };
}

async function open(db: MockDb, secrets: readonly string[]): Promise<Store> {
  const bindPostgres = await importOrFail<
    (store: Store, client: MockDb, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as Store;
  bindPostgres(store, db, {
    tenant_id: "default",
    data_dir: tmp("r3-secret"),
    host_id: "host-a",
    known_secrets: [...secrets],
  });
  return store;
}

function hold(db: MockDb): void {
  db.handler = (sql) => {
    if (sql.includes("FROM goals WHERE id = $1") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return [goalRow()];
    if (sql.includes("FROM goal_leases")) return [{ holder: "h1", epoch: 1, live: true }];
    if (sql.includes("ORDER BY goal_seq DESC")) return [{ id: CAUSE }];
    if (sql.includes("SELECT goal_id FROM outbox")) return [{ goal_id: GOAL }];
    if (sql.includes("FROM outbox") && sql.includes("FOR UPDATE")) {
      return [{
        id: OUTBOX, goal_id: GOAL, task_id: TASK, kind: "start_worker", state: "running",
        claim_token: TOKEN, attempts: 1, slot_held: true, spawn_intent_at: null,
        last_error: null, error_code: null, last_outcome: null, last_params_sha256: null,
        last_claim_token: null, idem_key: "start", payload: { task_id: TASK }, fingerprint: "fp",
        rearm_count: 0, fresh: true,
      }];
    }
    return undefined;
  };
}

it("R3-05 a projection secret never reaches SQL or the error", async () => {
  const db = new MockDb();
  hold(db);
  const store = await open(db, [SECRET]);
  let leaked = "";
  try {
    await store.withGoalTx(GOAL, LEASE, (tx) => tx.updateGoalProjection({
      state: SECRET,
      outcome: SECRET,
      stop_reason: SECRET,
      projection_source: SECRET,
    }));
  } catch (error) {
    leaked = JSON.stringify(error);
    expect(error).toMatchObject({
      name: "InvalidEvent",
      errors: [{ path: "/stop_reason", code: "secret_in_structural_field" }],
    });
  }
  expect(leaked).not.toContain(SECRET);
  expect(JSON.stringify(db.calls)).not.toContain(SECRET);
});

it("R3-05 an idempotency secret is rejected before the lookup", async () => {
  const db = new MockDb();
  hold(db);
  const store = await open(db, [SECRET]);
  let leaked = "";
  try {
    await store.withGoalTx(GOAL, LEASE, (tx) => tx.appendEvents([{
      type: "task.note", v: 1, actor: "planner", task_id: TASK, causation_id: CAUSE,
      idem_key: SECRET,
      payload: { trace_id: SECRET, task_id: TASK },
    }]));
  } catch (error) {
    leaked = JSON.stringify(error);
    expect(error).toMatchObject({
      name: "InvalidEvent",
      errors: [{ path: "/idem_key", code: "secret_in_structural_field" }],
    });
  }
  expect(leaked).not.toContain(SECRET);
  expect(JSON.stringify(db.calls)).not.toContain(SECRET);
});

it("R3-05 a progress key secret is not copied into the error", async () => {
  const db = new MockDb();
  hold(db);
  const store = await open(db, [SECRET]);
  let leaked = "";
  try {
    await store.appendCommandEvents(OUTBOX, TOKEN, [{
      type: "worker.progress", v: 1, actor: "host", task_id: TASK, causation_id: CAUSE,
      idem_key: SECRET,
      payload: { task_id: TASK, outbox_id: OUTBOX, sample_seq: 1, tree_hash: TREE, changed_files: 1 },
    }]);
  } catch (error) {
    leaked = JSON.stringify(error);
    expect(error).toMatchObject({
      name: "InvalidEvent",
      errors: [{ path: "/idem_key", code: "secret_in_structural_field" }],
    });
  }
  expect(leaked).not.toContain(SECRET);
  expect(JSON.stringify(db.calls)).not.toContain(SECRET);
});

it("R3-05 a kill id and target secret are rejected before K1", async () => {
  const db = new MockDb();
  const store = await open(db, [SECRET, KILL]);
  let leaked = "";
  try {
    await store.requestKill(SECRET, "operator:operator", KILL, {
      request_id: REQUEST,
      audit: { role: "operator", action: "kill", target: GOAL, request_id: REQUEST },
    });
  } catch (error) {
    leaked = JSON.stringify(error);
    expect(error).toMatchObject({
      name: "InvalidEvent",
      errors: [{ path: "/target", code: "secret_in_structural_field" }],
    });
  }
  expect(leaked).not.toContain(SECRET);
  expect(leaked).not.toContain(KILL);
  expect(JSON.stringify(db.calls)).not.toContain(SECRET);
  expect(JSON.stringify(db.calls)).not.toContain(KILL);
});

it("R3-05 a goal id secret is rejected before the goal lock", async () => {
  const db = new MockDb();
  hold(db);
  const store = await open(db, [GOAL]);
  let leaked = "";
  try {
    await store.withGoalTx(GOAL, LEASE, async () => undefined);
  } catch (error) {
    leaked = JSON.stringify(error);
    expect(error).toMatchObject({
      name: "InvalidEvent",
      errors: [{ path: "/goal_id", code: "secret_in_structural_field" }],
    });
  }
  expect(leaked).not.toContain(GOAL);
  expect(JSON.stringify(db.calls)).not.toContain(GOAL);
});
