// Goal B must not rewrite a task projection owned by Goal A.
// The stub applies INSERT only when the conflict predicate omits goal_id, or the
// bound goal is already the owner. A silent Postgres WHERE miss is not enough:
// the caller has to see an ownership mismatch, and Goal A's row has to stay put.
import { expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

const GOAL_A = "g_01JD00000000000000000000C2";
const GOAL_B = "g_01JD00000000000000000000C3";
const TASK = "t_01JD00000000000000000000T1";
const HASH = "ab".repeat(32);
const HASH2 = "cd".repeat(32);

interface Call {
  sql: string;
  params: readonly unknown[];
}

interface StoredTask {
  goal_id: string;
  state: string;
  objective: string;
}

class Client {
  readonly calls: Call[] = [];
  handler: (sql: string, params: readonly unknown[]) => Record<string, unknown>[] | undefined = () => undefined;

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ sql, params });
    const custom = this.handler(sql, params);
    return { rows: custom ?? [] };
  }
}

interface PgStore {
  withGoalTx(
    goalId: string,
    lease: { holder: string; epoch: number },
    fn: (tx: { upsertTaskProjection(task: Record<string, unknown>): Promise<void> }) => Promise<unknown>,
  ): Promise<unknown>;
}

function goalRow(id: string): Record<string, unknown> {
  return {
    id, state: "classify", last_hash: HASH, last_seq: 1, kill_requested: false, spent: {}, budget: {},
  };
}

function arm(db: Client, goalId: string, stored: StoredTask): void {
  db.handler = (sql, params) => {
    if (sql.includes("pg_backend_pid")) return [{ pid: 6 }];
    if (sql.includes("clock_timestamp() AS now")) return [{ now: "2026-11-28T00:00:00.000Z" }];
    if (sql.includes("FROM goals") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return [goalRow(goalId)];
    if (sql.includes("goal_leases")) return [{ holder: "h1", epoch: 1, live: true }];
    if (sql.includes("FROM tasks") && sql.includes("goal_id")) return [{ ...stored }];
    if (sql.includes("INSERT INTO tasks")) {
      const goal = params[2];
      const fenced = sql.includes("tasks.goal_id = EXCLUDED.goal_id") && sql.includes("tasks.tenant_id = EXCLUDED.tenant_id");
      if (!fenced || goal === stored.goal_id) {
        stored.goal_id = typeof goal === "string" ? goal : stored.goal_id;
        stored.state = typeof params[9] === "string" ? params[9] : stored.state;
        stored.objective = typeof params[7] === "string" ? params[7] : stored.objective;
        return [{ id: params[1] }];
      }
      return [];
    }
    return undefined;
  };
}

async function bind(db: Client): Promise<PgStore> {
  const bindPostgres = await importOrFail<
    (store: PgStore, client: Client, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as PgStore;
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("r5-task"), host_id: "host-a" });
  return store;
}

it("R5-06 the task upsert conflict predicate names tenant_id and goal_id", async () => {
  const sql = await importOrFail<string>("src/infra/store/postgres/sql.ts", "SQL_UPSERT_TASK");
  expect(sql).toContain("tasks.tenant_id = EXCLUDED.tenant_id");
  expect(sql).toContain("tasks.goal_id = EXCLUDED.goal_id");
});

it("R5-06 Goal B cannot rewrite a task owned by Goal A", async () => {
  const stored: StoredTask = { goal_id: GOAL_A, state: "pending", objective: "keep" };
  const db = new Client();
  arm(db, GOAL_B, stored);
  const store = await bind(db);
  await expect(store.withGoalTx(GOAL_B, { holder: "h1", epoch: 1 }, (tx) => tx.upsertTaskProjection({
    id: TASK, role: "worker", state: "running", objective: "taken",
  }))).rejects.toMatchObject({
    name: "ProjectionMismatch",
    goal_id: GOAL_B,
    errors: [{ path: "/goal_id", code: "ownership_mismatch" }],
  });
  expect(stored).toEqual({ goal_id: GOAL_A, state: "pending", objective: "keep" });
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(false);
});

it("R5-06 the same goal can still update its own task", async () => {
  const stored: StoredTask = { goal_id: GOAL_B, state: "pending", objective: "keep" };
  const db = new Client();
  arm(db, GOAL_B, stored);
  const store = await bind(db);
  await store.withGoalTx(GOAL_B, { holder: "h1", epoch: 1 }, (tx) => tx.upsertTaskProjection({
    id: TASK, role: "worker", state: "running", objective: "next",
  }));
  expect(stored).toEqual({ goal_id: GOAL_B, state: "running", objective: "next" });
});

function limits(): Record<string, number> {
  const keys = [
    "worker_timeout_ms", "review_timeout_ms", "turn_timeout_ms", "max_plan_steps",
    "max_rejections_per_phase", "max_turn_failures_per_phase", "max_retry_per_step",
    "max_replan", "max_aborts_per_phase", "turn_token_reserve", "guard_repeat_tool_n",
    "guard_phase_reentry_n", "guard_no_progress_turns", "guard_silent_s",
    "guard_causation_depth_max", "guard_events_per_minute_max", "guard_delivery_max",
    "guard_output_bytes_max",
  ];
  const out: Record<string, number> = {};
  for (const key of keys) out[key] = key === "guard_output_bytes_max" ? 1024 : 1;
  return out;
}

function received(ref: string, requestHash: string): Record<string, unknown> {
  return {
    source: "api", external_ref: ref, trigger: "manual", objective: "fix the fixture",
    target: {
      kind: "local-fixture", origin: "fixture", fixture: "demo", scenario: null,
      base_commit: "a".repeat(40), allowed_scope: ["src/**"], manifest_sha256: null,
    },
    acceptance: { command_id: "test", argv_sha256: HASH },
    budget: { max_tokens: 100, max_agent_turns: 2, max_worker_runs: 2, max_wall_clock_s: 60 },
    limits_snapshot: limits(), worker_kind: "mock", sandbox_kind: "worktree",
    flags_snapshot: {
      "worker.real": false, "sandbox.container": false, "review.llm": false,
      "trigger.github": false, "workflow.large": false, "telemetry.otlp": false,
    },
    evidence: [], mock_output: null, request_hash: requestHash,
  };
}

function goalDraft(ref: string, requestHash: string): Record<string, unknown> {
  return {
    type: "goal.received", v: 1, actor: "trigger", task_id: null, causation_id: null, idem_key: "root:goal.received",
    payload: received(ref, requestHash),
  };
}

interface FakeStore {
  start(): Promise<void>;
  dispose(): Promise<void>;
  createGoal(
    input: { draft: Record<string, unknown> },
    limits: { max_active: number },
  ): Promise<{ goal: Record<string, unknown> }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  getTask(taskId: string): Promise<Record<string, unknown> | null>;
  withGoalTx(
    goalId: string,
    lease: { holder: string; epoch: number },
    fn: (tx: { upsertTaskProjection(task: Record<string, unknown>): Promise<void> }) => Promise<unknown>,
  ): Promise<unknown>;
}

async function openFake(): Promise<FakeStore> {
  const { EventStoreFactory } = await importAllOrFail<Record<string, unknown>>("src/infra/store/index.ts", ["EventStoreFactory"]);
  const factory = EventStoreFactory as { create(kind: string, config: unknown): FakeStore };
  const store = factory.create("fake", {});
  await store.start();
  return store;
}

async function leaseOf(store: FakeStore, goalId: string): Promise<{ holder: string; epoch: number }> {
  const got = await store.acquireLease(goalId, "h1", 60_000);
  if (got === null) throw new Error("lease was not granted");
  return { holder: "h1", epoch: got.epoch };
}

it("R5-06 the in-memory store keeps Goal A's task when Goal B upserts the same id", async () => {
  const store = await openFake();
  try {
    const goalA = (await store.createGoal({ draft: goalDraft("a", HASH) }, { max_active: 2 })).goal["goal_id"];
    const goalB = (await store.createGoal({ draft: goalDraft("b", HASH2) }, { max_active: 2 })).goal["goal_id"];
    if (typeof goalA !== "string" || typeof goalB !== "string") throw new Error("goal id missing");
    const leaseA = await leaseOf(store, goalA);
    const leaseB = await leaseOf(store, goalB);
    await store.withGoalTx(goalA, leaseA, (tx) => tx.upsertTaskProjection({
      id: TASK, role: "worker", state: "pending", objective: "keep",
    }));
    await expect(store.withGoalTx(goalB, leaseB, (tx) => tx.upsertTaskProjection({
      id: TASK, role: "worker", state: "running", objective: "taken",
    }))).rejects.toMatchObject({
      name: "ProjectionMismatch",
      goal_id: goalB,
      errors: [{ path: "/goal_id", code: "ownership_mismatch" }],
    });
    expect(await store.getTask(TASK)).toMatchObject({ goal_id: goalA, state: "pending", objective: "keep" });
  } finally {
    await store.dispose();
  }
});
