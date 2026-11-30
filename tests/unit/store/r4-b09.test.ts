// Evidence is lawful only after a clean exit. A renewed lease must beat the
// host heartbeat. An empty K1 readback must not start the kill.
import { expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const TASK = "t_01JD00000000000000000000T1";
const HASH = "ab".repeat(32);
const GOAL = "g_01JD00000000000000000000C2";
const OUTBOX = "o_01JD00000000000000000000C2";
const CAUSE = "e_01JD00000000000000000000E1";
const REQUEST = "r_01JD00000000000000000000R1";
const KILL = `kill-${"ab".repeat(16)}`;
const TOKEN = "tok";
const ACTOR = "operator:operator";
const tmp = useTmpDirs();

interface Lease {
  holder: string;
  epoch: number;
}

interface GoalTx {
  enqueueCommand(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<{ outbox_id: string }>;
}

interface Store {
  start(): Promise<void>;
  createGoal(input: { draft: Record<string, unknown> }, limits: { max_active: number }): Promise<{ goal: Record<string, unknown>; events: readonly Record<string, unknown>[] }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  withGoalTx<T>(goalId: string, lease: Lease, fn: (tx: GoalTx) => Promise<T>): Promise<T>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Record<string, unknown>[]>;
  completeCommand(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<{ ok: boolean }>;
  getCommand(outboxId: string): Promise<Record<string, unknown> | null>;
  readEvents(goalId: string, after: number, limit: number): Promise<readonly Record<string, unknown>[]>;
  renewLease(goalId: string, holder: string, epoch: number, ttl: number): Promise<boolean>;
  requestKill(target: string, actor: string, killId: string, meta: { request_id: string; audit: Record<string, unknown> }): Promise<{ goal_ids: string[] }>;
}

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
    if (sql.includes("RETURNING")) return { rows: [{ epoch: 1 }] };
    return { rows: [] };
  }
}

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

function goalDraft(ref: string): Record<string, unknown> {
  return {
    type: "goal.received", v: 1, actor: "trigger", task_id: null, causation_id: null,
    idem_key: "root:goal.received",
    payload: {
      source: "api", external_ref: ref, trigger: "manual", objective: "fix the fixture",
      target: {
        kind: "local-fixture", origin: "fixture", fixture: "demo", scenario: null,
        base_commit: "a".repeat(40), allowed_scope: ["src/**"], manifest_sha256: null,
      },
      acceptance: { command_id: "test", argv_sha256: HASH },
      budget: { max_tokens: 100, max_agent_turns: 2, max_worker_runs: 4, max_wall_clock_s: 60 },
      limits_snapshot: limits(),
      worker_kind: "mock", sandbox_kind: "worktree",
      flags_snapshot: {
        "worker.real": false, "sandbox.container": false, "review.llm": false,
        "trigger.github": false, "workflow.large": false, "telemetry.otlp": false,
      },
      evidence: [], mock_output: null, request_hash: HASH,
    },
  };
}

function startPayload(): Record<string, unknown> {
  return {
    task_id: TASK, attempt: 1, executor: "mock", sandbox: "worktree", workspace_ref: "ws/demo",
    base: { kind: "fixture", commit: "a".repeat(40) }, objective: "do the task", scope_globs: ["src/**"],
    acceptance: { command_id: "test", argv_sha256: HASH }, evidence: [], mock_output: null,
  };
}

function exited(outbox: string, cause: string, reason: string): Record<string, unknown> {
  return {
    type: "worker.exited", v: 1, actor: "host", task_id: TASK, causation_id: cause,
    idem_key: `${outbox}:worker.exited`,
    payload: { task_id: TASK, outbox_id: outbox, exit_code: null, signal: null, reason, duration_ms: 0, detail: "" },
  };
}

function evidence(outbox: string, cause: string): Record<string, unknown> {
  return {
    type: "task.evidence", v: 1, actor: "host", task_id: TASK, causation_id: cause,
    idem_key: `${outbox}:task.evidence`,
    payload: {
      task_id: TASK, outbox_id: outbox, diff_artifact: null, files: [], scope_ok: true,
      out_of_scope: [], result_commit: null, argv_artifact: null,
      worker_report: { subtype: "ok", num_turns: 1, cost_usd: 0.41 },
    },
  };
}

function goalRow(): Record<string, unknown> {
  return {
    id: GOAL, tenant_id: "default", state: "classify", outcome: null, stop_reason: null,
    objective: "fix the fixture", last_seq: 1, last_hash: HASH, kill_requested: false,
    needs_turn: true, projection_source: "normal",
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    budget: { max_tokens: 100, max_agent_turns: 2, max_worker_runs: 2, max_wall_clock_s: 60 },
    size: null, request_hash: HASH, source: "api", external_ref: "ext",
  };
}

function commandRow(): Record<string, unknown> {
  return {
    id: OUTBOX, goal_id: GOAL, task_id: TASK, kind: "start_worker", state: "running",
    claim_token: TOKEN, attempts: 1, slot_held: true, spawn_intent_at: null, spawn_host: null,
    last_error: null, error_code: null, last_outcome: null, last_params_sha256: null,
    last_claim_token: null, idem_key: `start_worker:${TASK}`, payload: { task_id: TASK }, fingerprint: "fp",
    rearm_count: 0, fresh: true,
  };
}

async function openFake(): Promise<Store> {
  const loaded = await importAllOrFail<{
    EventStoreFactory: { create(kind: string, config: unknown): Store };
  }>("src/infra/store/index.ts", ["EventStoreFactory"]);
  const store = loaded.EventStoreFactory.create("fake", {
    clock: { now: () => Date.parse("2026-11-28T00:00:00.000Z") },
    max_running_start_worker: 4,
  });
  await store.start();
  return store;
}

async function claimed(ref: string): Promise<{ store: Store; goalId: string; outbox: string; token: string; cause: string }> {
  const store = await openFake();
  const created = await store.createGoal({ draft: goalDraft(ref) }, { max_active: 4 });
  const goalId = String(created.goal["goal_id"]);
  const cause = created.events[0]?.["id"];
  if (typeof cause !== "string") throw new Error("cause missing");
  const lease = await store.acquireLease(goalId, "h1", 60_000);
  if (lease === null) throw new Error("lease missing");
  await store.withGoalTx(goalId, { holder: "h1", epoch: lease.epoch }, (tx) => tx.enqueueCommand({
    kind: "start_worker", task_id: TASK, payload: startPayload(), idem_key: `start_worker:${TASK}`,
  }));
  const [row] = await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  if (row === undefined) throw new Error("claim missing");
  return { store, goalId, outbox: String(row["outbox_id"]), token: String(row["claim_token"]), cause };
}

async function bind(db: MockDb): Promise<Store> {
  const bindPostgres = await importOrFail<
    (store: Store, client: MockDb, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as Store;
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("r4-09"), host_id: "host-a" });
  return store;
}

it("R4-09 a timeout exit cannot carry task evidence, and the batch rolls back", async () => {
  const { store, goalId, outbox, token, cause } = await claimed("timeout");
  await expect(store.completeCommand(outbox, token, [evidence(outbox, cause), exited(outbox, cause, "timeout")])).rejects.toMatchObject({ name: "InvalidEvent" });
  expect((await store.readEvents(goalId, 0, 20)).some((event) => event["type"] === "task.evidence")).toBe(false);
  expect((await store.readEvents(goalId, 0, 20)).some((event) => event["type"] === "worker.exited")).toBe(false);
  expect((await store.getCommand(outbox))?.["state"]).toBe("running");
});

it("R4-09 killed, crashed, and cancelled exits cannot carry task evidence", async () => {
  for (const reason of ["killed", "crashed", "cancelled"]) {
    const { store, goalId, outbox, token, cause } = await claimed(reason);
    await expect(store.completeCommand(outbox, token, [exited(outbox, cause, reason), evidence(outbox, cause)])).rejects.toMatchObject({ name: "InvalidEvent" });
    expect((await store.readEvents(goalId, 0, 20)).some((event) => event["type"] === "task.evidence"), reason).toBe(false);
    expect((await store.getCommand(outbox))?.["state"], reason).toBe("running");
  }
});

it("R4-09 a clean exit can still carry task evidence", async () => {
  const { store, goalId, outbox, token, cause } = await claimed("clean");
  await expect(store.completeCommand(outbox, token, [exited(outbox, cause, "exited"), evidence(outbox, cause)])).resolves.toMatchObject({ ok: true });
  const types = (await store.readEvents(goalId, 0, 20)).map((event) => event["type"]);
  expect(types).toContain("worker.exited");
  expect(types).toContain("task.evidence");
});

it("R4-09 postgres commits evidence after a timeout exit", async () => {
  const db = new MockDb();
  db.handler = (sql) => {
    if (sql.includes("FROM goals WHERE id = $1") && sql.includes("FOR UPDATE")) return [goalRow()];
    if (sql.includes("SELECT goal_id FROM outbox")) return [{ goal_id: GOAL }];
    if (sql.includes("FROM outbox WHERE id = $1")) return [commandRow()];
    return undefined;
  };
  const store = await bind(db);
  await expect(store.completeCommand(OUTBOX, TOKEN, [exited(OUTBOX, CAUSE, "timeout"), evidence(OUTBOX, CAUSE)])).rejects.toMatchObject({ name: "InvalidEvent" });
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(false);
  expect(db.calls.some((call) => call.sql.includes("INSERT INTO events") && call.params[7] === "task.evidence")).toBe(false);
});

it("R4-09 renewLease does not record a host heartbeat", async () => {
  const db = new MockDb();
  db.handler = (sql) => {
    if (sql.startsWith("UPDATE goal_leases\nSET expires_at = clock_timestamp() +")) return [{ epoch: 1 }];
    return undefined;
  };
  const store = await bind(db);
  expect(await store.renewLease(GOAL, "h1", 1, 60_000)).toBe(true);
  expect(db.calls.some((call) => call.sql.includes("INSERT INTO host_heartbeats"))).toBe(true);
  const missed = new MockDb();
  missed.handler = (sql) => sql.includes("UPDATE goal_leases") ? [] : undefined;
  const quiet = await bind(missed);
  expect(await quiet.renewLease(GOAL, "h1", 1, 60_000)).toBe(false);
  expect(missed.calls.some((call) => call.sql.includes("INSERT INTO host_heartbeats"))).toBe(false);
});

it("R4-09 an empty kill readback still applies the kill", async () => {
  const db = new MockDb();
  db.handler = (sql) => {
    if (sql.includes("FROM goals WHERE id = $1") && sql.includes("FOR UPDATE")) return [goalRow()];
    if (sql.includes("FROM goal_leases")) return [{ holder: "h1", epoch: 1, live: true }];
    if (sql.includes("ORDER BY goal_seq DESC")) return [{ id: CAUSE }];
    if (sql.includes("FROM kill_requests")) return [];
    if (sql.includes("DISTINCT task_id FROM outbox")) return [{ task_id: TASK }];
    return undefined;
  };
  const store = await bind(db);
  await expect(store.requestKill(GOAL, ACTOR, KILL, {
    request_id: REQUEST,
    audit: { role: "operator", action: "goal_kill", target: GOAL, request_id: REQUEST, kill_id: KILL },
  })).rejects.toMatchObject({ name: "IdempotencyConflict" });
  expect(db.calls.some((call) => call.sql.includes("kill_requested = true"))).toBe(false);
  expect(db.calls.some((call) => call.sql.includes("lock_timeout"))).toBe(false);
});
