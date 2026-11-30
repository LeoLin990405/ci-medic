// L3 emergency commit is one bundle: dead letter, matching cursor, an in-transaction
// guard.escalated, and goal.stopped(internal_error). A dead or done stop command
// does not cover a live worker until this transaction re-arms it.
import { expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const TASK = "t_01JD00000000000000000000T1";
const HASH = "ab".repeat(32);
const GOAL = "g_01JD00000000000000000000C2";
const CAUSE = "e_01JD00000000000000000000E1";
const OUTBOX = "o_01JD00000000000000000000C2";
const tmp = useTmpDirs();

interface Lease {
  holder: string;
  epoch: number;
}

interface Emergency {
  appendEvents(drafts: readonly Record<string, unknown>[]): Promise<unknown>;
  updateGoalProjection(patch: Record<string, unknown>): Promise<void>;
  deadLetter(consumer: string, seq: number, detector: string): Promise<void>;
  advanceCursor(consumer: string, seq: number): Promise<void>;
  enqueueCommand(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<{ outbox_id: string }>;
}

interface Store {
  start(): Promise<void>;
  createGoal(input: { draft: Record<string, unknown> }, limits: { max_active: number }): Promise<{ goal: Record<string, unknown>; events: Record<string, unknown>[] }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  withGoalTx<T>(goalId: string, lease: Lease, fn: (tx: Emergency) => Promise<T>): Promise<T>;
  withEmergencyTx<T>(goalId: string, lease: Lease, fn: (tx: Emergency) => Promise<T>): Promise<T>;
  readEvents(goalId: string, after: number, limit: number): Promise<readonly Record<string, unknown>[]>;
  getGoal(goalId: string): Promise<Record<string, unknown> | null>;
  getCommand(outboxId: string): Promise<Record<string, unknown> | null>;
  claimCommands(query: { holder: string; kinds: string[]; limit: number; lease_ms: number }): Promise<Record<string, unknown>[]>;
  failCommand(outboxId: string, token: string, failure: { dead: { error_code: string; error: string } }): Promise<{ ok: boolean; state?: string }>;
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
      budget: { max_tokens: 100, max_agent_turns: 2, max_worker_runs: 2, max_wall_clock_s: 60 },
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

function guard(cause: string, idem = "guard:stop"): Record<string, unknown> {
  return {
    type: "guard.escalated", v: 1, actor: "host", task_id: null, causation_id: cause, idem_key: idem,
    payload: { level: "stop", detector: "delivery_count", task_id: null, turn_id: null, observed: 3, threshold: 3, detail: "too many" },
  };
}

function stopped(cause: string, reason: string): Record<string, unknown> {
  return {
    type: "goal.stopped", v: 1, actor: "host", task_id: null, causation_id: cause, idem_key: `stop:${reason}`,
    payload: { reason, summary: "stop", side_effects: [] },
  };
}

function projection(reason = "internal_error"): Record<string, unknown> {
  return { state: "stopped", stop_reason: reason, projection_source: "emergency" };
}

async function openFake(): Promise<Store> {
  const loaded = await importAllOrFail<{
    EventStoreFactory: { create(kind: string, config: unknown): Store };
  }>("src/infra/store/index.ts", ["EventStoreFactory"]);
  const store = loaded.EventStoreFactory.create("fake", {
    clock: { now: () => Date.parse("2026-11-28T00:00:00.000Z") },
  });
  await store.start();
  return store;
}

async function leased(ref: string): Promise<{ store: Store; goalId: string; lease: Lease; cause: string }> {
  const store = await openFake();
  const created = await store.createGoal({ draft: goalDraft(ref) }, { max_active: 4 });
  const goalId = String(created.goal["goal_id"]);
  const cause = created.events[0]?.["id"];
  if (typeof cause !== "string") throw new Error("cause missing");
  const granted = await store.acquireLease(goalId, "h1", 60_000);
  if (granted === null) throw new Error("lease missing");
  return { store, goalId, lease: { holder: "h1", epoch: granted.epoch }, cause };
}

async function bundle(tx: Emergency, cause: string, reason = "internal_error", withGuard = true): Promise<void> {
  await tx.deadLetter("scheduler", 1, "delivery_count");
  await tx.appendEvents(withGuard ? [guard(cause), stopped(cause, reason)] : [stopped(cause, reason)]);
  await tx.updateGoalProjection(projection(reason));
  await tx.advanceCursor("scheduler", 1);
}

async function openPg(db: MockDb): Promise<Store> {
  const bindPostgres = await importOrFail<
    (store: Store, client: MockDb, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as Store;
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("r5-em"), host_id: "host-a" });
  return store;
}

function hold(db: MockDb, extra?: (sql: string, params: readonly unknown[]) => Record<string, unknown>[] | undefined): void {
  db.handler = (sql, params) => {
    const custom = extra?.(sql, params);
    if (custom !== undefined) return custom;
    if (sql.includes("FROM goals WHERE id = $1") && sql.includes("FOR UPDATE")) {
      return [{
        id: GOAL, state: "classify", outcome: null, stop_reason: null, last_seq: 1, last_hash: HASH,
        kill_requested: false, spent: {}, budget: {},
      }];
    }
    if (sql.includes("FROM goal_leases")) return [{ holder: "h1", epoch: 1, live: true }];
    if (sql.includes("goal_seq = $2")) return [{ ok: 1 }];
    return undefined;
  };
}

it("R5-07 runaway_detected does not commit an L3 stop", async () => {
  const { store, goalId, lease, cause } = await leased("runaway");
  await expect(store.withEmergencyTx(goalId, lease, (tx) => bundle(tx, cause, "runaway_detected"))).rejects.toMatchObject({
    name: "EntryNotAllowed",
  });
  expect((await store.getGoal(goalId))?.["state"]).toBe("classify");
  expect((await store.readEvents(goalId, 0, 10)).map((event) => event["type"])).toEqual(["goal.received"]);
});

it("R5-07 a stop without the dead letter and cursor does not commit", async () => {
  const { store, goalId, lease, cause } = await leased("pieces");
  await expect(store.withEmergencyTx(goalId, lease, async (tx) => {
    await tx.appendEvents([guard(cause), stopped(cause, "internal_error")]);
    await tx.updateGoalProjection(projection());
  })).rejects.toMatchObject({ name: "ProjectionMismatch" });
  expect((await store.getGoal(goalId))?.["state"]).toBe("classify");
});

it("R5-07 a dead letter without the cursor does not commit", async () => {
  const { store, goalId, lease, cause } = await leased("cursor");
  await expect(store.withEmergencyTx(goalId, lease, async (tx) => {
    await tx.deadLetter("scheduler", 1, "delivery_count");
    await tx.appendEvents([guard(cause), stopped(cause, "internal_error")]);
    await tx.updateGoalProjection(projection());
  })).rejects.toMatchObject({ name: "ProjectionMismatch" });
  expect((await store.getGoal(goalId))?.["state"]).toBe("classify");
});

it("R5-07 a historical guard does not replace guard.escalated in this transaction", async () => {
  const { store, goalId, lease, cause } = await leased("history");
  await store.withGoalTx(goalId, lease, (tx) => tx.appendEvents([guard(cause, "guard:earlier")]));
  await expect(store.withEmergencyTx(goalId, lease, (tx) => bundle(tx, cause, "internal_error", false))).rejects.toMatchObject({
    name: "ProjectionMismatch",
  });
  expect((await store.getGoal(goalId))?.["state"]).toBe("classify");
  expect((await store.readEvents(goalId, 0, 10)).map((event) => event["type"])).toEqual(["goal.received", "guard.escalated"]);
});

it("R5-07 a dead stop_worker is re-armed before the L3 stop commits", async () => {
  const { store, goalId, lease, cause } = await leased("rearm");
  let stop = "";
  await store.withGoalTx(goalId, lease, async (tx) => {
    await tx.enqueueCommand({
      kind: "start_worker", task_id: TASK, payload: startPayload(), idem_key: `start_worker:${TASK}`,
    });
    const queued = await tx.enqueueCommand({
      kind: "stop_worker", task_id: TASK,
      payload: { task_id: TASK, reason: "stop", grace_ms: 5000 },
      idem_key: `stop_worker:${TASK}`,
    });
    stop = queued.outbox_id;
  });
  const claimed = await store.claimCommands({ holder: "h1", kinds: ["stop_worker"], limit: 1, lease_ms: 60_000 });
  const token = claimed[0]?.["claim_token"];
  if (typeof token !== "string") throw new Error("stop claim missing");
  expect(await store.failCommand(stop, token, { dead: { error_code: "worker_unconfirmed", error: "lost" } })).toMatchObject({
    ok: true, state: "dead",
  });
  await store.withEmergencyTx(goalId, lease, (tx) => bundle(tx, cause));
  expect((await store.getGoal(goalId))?.["state"]).toBe("stopped");
  expect((await store.getCommand(stop))?.["state"]).toBe("pending");
});

it("R5-07 an already stopped Goal can replay a dead letter without a new stop", async () => {
  const { store, goalId, lease, cause } = await leased("replay");
  await store.withEmergencyTx(goalId, lease, (tx) => bundle(tx, cause));
  await store.withEmergencyTx(goalId, lease, (tx) => tx.deadLetter("scheduler", 1, "delivery_count"));
  expect((await store.getGoal(goalId))?.["stop_reason"]).toBe("internal_error");
  expect((await store.readEvents(goalId, 0, 10)).filter((event) => event["type"] === "goal.stopped")).toHaveLength(1);
});

it("R5-07 postgres does not commit runaway_detected or a stop that skips this transaction's guard", async () => {
  const runaway = new MockDb();
  hold(runaway);
  const runawayStore = await openPg(runaway);
  await expect(runawayStore.withEmergencyTx(GOAL, { holder: "h1", epoch: 1 }, (tx) => bundle(tx, CAUSE, "runaway_detected"))).rejects.toMatchObject({
    name: "EntryNotAllowed",
  });
  expect(runaway.calls.some((call) => call.sql === "COMMIT")).toBe(false);

  const history = new MockDb();
  hold(history, (sql) => (sql.includes("payload->>'detector'") ? [{ ok: 1 }] : undefined));
  const historyStore = await openPg(history);
  await expect(historyStore.withEmergencyTx(GOAL, { holder: "h1", epoch: 1 }, (tx) => bundle(tx, CAUSE, "internal_error", false))).rejects.toMatchObject({
    name: "ProjectionMismatch",
  });
  expect(history.calls.some((call) => call.sql === "COMMIT")).toBe(false);
  expect(history.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
});

it("R5-07 postgres re-arms a dead or done stop_worker in the L3 transaction", async () => {
  for (const state of ["dead", "done"]) {
    const db = new MockDb();
    hold(db, (sql) => {
      if (sql.includes("kind = 'start_worker'")) return [{ task_id: TASK }];
      if (sql.includes("kind = 'stop_worker'")) return [{ id: OUTBOX, task_id: TASK, state }];
      return undefined;
    });
    const store = await openPg(db);
    await store.withEmergencyTx(GOAL, { holder: "h1", epoch: 1 }, (tx) => bundle(tx, CAUSE));
    expect(db.calls.some((call) => call.sql.includes("rearm_count = rearm_count + 1") && call.params[0] === OUTBOX)).toBe(true);
    expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(true);
  }
});
