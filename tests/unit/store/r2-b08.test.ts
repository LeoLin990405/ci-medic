// Same-transaction terminal projection, review start evidence, and the R40 result key.
import { expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const TASK = "t_01JD00000000000000000000T1";
const TASK2 = "t_01JD00000000000000000000T2";
const STOP = "o_01JD00000000000000000000B1";
const REVIEW = "o_01JD00000000000000000000B2";
const CAUSE = "e_01JD00000000000000000000E1";
const TOKEN = "tok";
const HASH = "ab".repeat(32);
const HEAD = "b".repeat(40);
const BASE = "a".repeat(40);
const LEASE = { holder: "h1", epoch: 1 };
const CHECKS = [
  "fresh_clone_tests", "scope", "tests_untouched", "no_new_deps", "no_ci_or_lockfile_change",
  "no_skip_only_or_deleted", "no_secrets_in_diff",
] as const;
const tmp = useTmpDirs();

interface Call {
  sql: string;
  params: readonly unknown[];
}

type Rows = Record<string, unknown>[];

class MockDb {
  readonly calls: Call[] = [];
  handler: (sql: string, params: readonly unknown[]) => Rows | undefined = () => undefined;

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    const custom = this.handler(sql, params);
    if (custom !== undefined) return { rows: custom };
    if (sql.includes("clock_timestamp() AS now")) return { rows: [{ now: "2026-11-28T00:00:00.000Z" }] };
    if (sql.includes("RETURNING")) return { rows: [{ epoch: 1 }] };
    return { rows: [] };
  }
}

interface GoalTx {
  appendEvents(drafts: readonly Record<string, unknown>[]): Promise<unknown>;
  updateGoalProjection(patch: Record<string, unknown>): Promise<void>;
  enqueueCommand(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<unknown>;
  deadLetter(consumer: string, goalSeq: number, detector: string): Promise<void>;
  advanceCursor(consumer: string, seq: number): Promise<void>;
}

interface PgStore {
  withGoalTx<T>(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: GoalTx) => Promise<T>): Promise<T>;
  withEmergencyTx<T>(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: GoalTx) => Promise<T>): Promise<T>;
  failCommand(
    outboxId: string,
    token: string,
    failure: { retry_in_ms: number; error: string } | { dead: { error_code: string; error: string } },
  ): Promise<{ ok: boolean; state?: string }>;
  completeCommand(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<{ ok: boolean }>;
}

interface FakeStore {
  start(): Promise<void>;
  createGoal(input: { draft: Record<string, unknown> }, limits: { max_active: number }): Promise<{ goal: Record<string, unknown>; events: Record<string, unknown>[] }>;
  acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null>;
  withGoalTx<T>(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: GoalTx) => Promise<T>): Promise<T>;
  withEmergencyTx<T>(goalId: string, lease: { holder: string; epoch: number }, fn: (tx: GoalTx) => Promise<T>): Promise<T>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Array<Record<string, unknown>>>;
  failCommand(
    outboxId: string,
    token: string,
    failure: { retry_in_ms: number; error: string } | { dead: { error_code: string; error: string } },
  ): Promise<{ ok: boolean; state?: string }>;
  appendCommandEvents(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<unknown>;
  completeCommand(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<{ ok: boolean }>;
  readEvents(goalId: string, after: number, limit: number): Promise<Record<string, unknown>[]>;
  findCommandByIdemKey(key: string): Promise<Record<string, unknown> | null>;
  getGoal(goalId: string): Promise<Record<string, unknown> | null>;
}

function goalRow(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: GOAL, tenant_id: "default", state: "classify", outcome: null, stop_reason: null,
    objective: "fix", last_seq: 1, last_hash: HASH, kill_requested: false,
    needs_turn: true, projection_source: "normal",
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    budget: { max_tokens: 100, max_agent_turns: 2, max_worker_runs: 2, max_wall_clock_s: 60 },
    ...extra,
  };
}

function commandRow(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: STOP, goal_id: GOAL, task_id: TASK, kind: "start_worker", state: "running",
    claim_token: TOKEN, attempts: 1, slot_held: true, spawn_intent_at: null, spawn_host: null,
    last_error: null, error_code: null, last_outcome: null, last_params_sha256: null,
    idem_key: "start", payload: { task_id: TASK }, fingerprint: "fp", rearm_count: 0, fresh: true,
    ...extra,
  };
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

function stoppedDraft(reason = "internal_error"): Record<string, unknown> {
  return {
    type: "goal.stopped", v: 1, actor: "host", task_id: null, causation_id: CAUSE, idem_key: `stop:${reason}`,
    payload: { reason, summary: "stop", side_effects: [] },
  };
}

function guardDraft(): Record<string, unknown> {
  return {
    type: "guard.escalated", v: 1, actor: "host", task_id: null, causation_id: CAUSE, idem_key: "guard:stop",
    payload: { level: "stop", detector: "delivery_count", task_id: null, turn_id: null, observed: 3, threshold: 3, detail: "too many" },
  };
}

function reviewPayload(task = TASK): Record<string, unknown> {
  return {
    task_id: task, mode: "step", target_task_ids: [TASK2], plan_version: 0,
    base: { kind: "fixture", commit: BASE }, head: HEAD, diff_artifacts: [`artifact:${HASH}`],
    scope_globs: ["src/**"], acceptance: { command_id: "test", argv_sha256: HASH },
  };
}

function reviewChecks(failed: boolean): Record<string, unknown>[] {
  return CHECKS.map((id) => ({
    id,
    ok: failed ? id !== "fresh_clone_tests" : true,
    detail: id === "fresh_clone_tests" && failed ? "interrupted; not rerun" : `check ${id} ok`,
  }));
}

function reviewRejected(outbox: string, cause: string, idem: string): Record<string, unknown> {
  return {
    type: "review.rejected", v: 1, actor: "reviewer", task_id: TASK, causation_id: cause, idem_key: idem,
    payload: {
      task_id: TASK, outbox_id: outbox, target_task_ids: [TASK2], mode: "step", plan_version: 0, head: HEAD,
      checks: reviewChecks(true), failed: ["fresh_clone_tests"], outcome: "checks_failed",
    },
  };
}

function reviewStarted(outbox: string, cause: string): Record<string, unknown> {
  return {
    type: "review.started", v: 1, actor: "reviewer", task_id: TASK, causation_id: cause,
    idem_key: `${outbox}:review.started`,
    payload: { task_id: TASK, outbox_id: outbox, target_task_ids: [TASK2], mode: "step", plan_version: 0, head: HEAD },
  };
}

function reviewPassed(outbox: string, cause: string): Record<string, unknown> {
  return {
    type: "review.passed", v: 1, actor: "reviewer", task_id: TASK, causation_id: cause,
    idem_key: `${outbox}:review.result`,
    payload: {
      task_id: TASK, outbox_id: outbox, target_task_ids: [TASK2], mode: "step", plan_version: 0, head: HEAD,
      checks: reviewChecks(false),
    },
  };
}

function eventTypes(db: MockDb): string[] {
  return db.calls.filter((call) => call.sql.includes("INSERT INTO events")).map((call) => String(call.params[7]));
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "";
}

async function bind(db: MockDb): Promise<PgStore> {
  const bindPostgres = await importOrFail<(store: PgStore, client: MockDb, config: unknown) => void>(
    "src/infra/store/postgres/engine.ts",
    "bindPostgres",
  );
  const store = {} as PgStore;
  bindPostgres(store, db, { tenant_id: "default", data_dir: tmp("b08"), host_id: "host-a" });
  return store;
}

function hold(db: MockDb, goal: Record<string, unknown> = goalRow()): void {
  const prior = db.handler;
  db.handler = (sql, params) => {
    if (sql.includes("FROM goals WHERE id = $1") && /FOR (?:NO KEY )?UPDATE/.test(sql)) return [goal];
    if (sql.includes("FROM goal_leases")) return [{ holder: "h1", epoch: 1, live: true }];
    if (sql.includes("ORDER BY goal_seq DESC")) return [{ id: CAUSE }];
    if (sql.includes("goal_seq = $2")) return [{ ok: 1 }];
    return prior(sql, params);
  };
}

async function openFake(max = 8): Promise<FakeStore> {
  const loaded = await importAllOrFail<Record<string, unknown>>("src/infra/store/index.ts", ["EventStoreFactory"]);
  const factory = loaded["EventStoreFactory"] as { create(kind: string, config: unknown): FakeStore };
  const store = factory.create("fake", {
    clock: { now: () => Date.parse("2026-11-28T00:00:00.000Z") },
    max_running_start_worker: max,
  });
  await store.start();
  return store;
}

function goalDraft(ref: string): Record<string, unknown> {
  return {
    type: "goal.received", v: 1, actor: "trigger", task_id: null, causation_id: null,
    idem_key: "root:goal.received",
    payload: {
      source: "api", external_ref: ref, trigger: "manual", objective: "fix the fixture",
      target: {
        kind: "local-fixture", origin: "fixture", fixture: "demo", scenario: null,
        base_commit: BASE, allowed_scope: ["src/**"], manifest_sha256: null,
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

async function seeded(ref: string, max = 8): Promise<{ store: FakeStore; goalId: string; cause: string; lease: { holder: string; epoch: number } }> {
  const store = await openFake(max);
  const created = await store.createGoal({ draft: goalDraft(ref) }, { max_active: 8 });
  const goalId = String(created.goal["goal_id"]);
  const cause = created.events[0]?.["id"];
  if (typeof cause !== "string") throw new Error("cause missing");
  const granted = await store.acquireLease(goalId, "h1", 60_000);
  if (granted === null) throw new Error("lease missing");
  return { store, goalId, cause, lease: { holder: "h1", epoch: granted.epoch } };
}

it("C2-PORT-04a a stop staged in this transaction accepts the matching projection", async () => {
  const db = new MockDb();
  hold(db);
  const store = await bind(db);
  const committed = await store.withEmergencyTx(GOAL, LEASE, async (tx) => {
    await tx.deadLetter("scheduler", 1, "delivery_count");
    await tx.appendEvents([guardDraft(), stoppedDraft()]);
    await tx.updateGoalProjection({
      state: "stopped", stop_reason: "internal_error", projection_source: "emergency",
    });
    await tx.enqueueCommand({
      kind: "stop_worker", task_id: TASK,
      payload: { task_id: TASK, reason: "stop", grace_ms: 5000 },
      idem_key: `stop_worker:${TASK}`,
    });
    await tx.advanceCursor("scheduler", 1);
    return "committed";
  });
  expect(committed).toBe("committed");
  expect(eventTypes(db)).toEqual(["guard.escalated", "goal.stopped"]);
  const projection = db.calls.find((call) => call.sql.includes("UPDATE goals SET state"));
  expect(projection?.params[1]).toBe("stopped");
  expect(projection?.params[3]).toBe("internal_error");
  expect(projection?.params[7]).toBe("emergency");
  const stop = db.calls.find((call) => call.sql.includes("INSERT INTO outbox"));
  expect(stop?.params[4]).toBe("stop_worker");
  expect(db.calls.some((call) => call.sql.includes("INSERT INTO dead_letters"))).toBe(true);
  expect(db.calls.some((call) => call.sql.includes("INSERT INTO cursors"))).toBe(true);
  const commit = db.calls.findIndex((call) => call.sql === "COMMIT");
  expect(commit).toBeGreaterThan(db.calls.findIndex((call) => call.sql.includes("INSERT INTO dead_letters")));
  expect(commit).toBeGreaterThan(db.calls.findIndex((call) => call.sql.includes("UPDATE goals SET state")));
  expect(db.calls.some((call) => call.sql === "ROLLBACK")).toBe(false);
});

it("C2-PORT-04a a staged stop with a different reason is ProjectionMismatch", async () => {
  const db = new MockDb();
  hold(db);
  const store = await bind(db);
  let name = "";
  try {
    await store.withGoalTx(GOAL, LEASE, async (tx) => {
      await tx.appendEvents([stoppedDraft("internal_error")]);
      await tx.updateGoalProjection({ state: "stopped", stop_reason: "kill_switch", needs_turn: false });
    });
  } catch (error) {
    name = errorName(error);
  }
  expect(name).toBe("ProjectionMismatch");
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(false);
  expect(db.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
});

it("C2-PORT-04a a goal that was already terminal rejects a new state", async () => {
  const db = new MockDb();
  hold(db, goalRow({ state: "stopped", stop_reason: "kill_switch" }));
  const store = await bind(db);
  let name = "";
  try {
    await store.withGoalTx(GOAL, LEASE, async (tx) => {
      await tx.updateGoalProjection({ state: "finished", outcome: "fixed" });
    });
  } catch (error) {
    name = errorName(error);
  }
  expect(name).toBe("GoalTerminal");
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(false);
});

it("R39a traceless worker_unconfirmed writes worker.exited and clears the slot", async () => {
  const codes = ["executor_failed", "sandbox_unavailable", "claims_exhausted", "worker_unconfirmed"];
  for (const code of codes) {
    const db = new MockDb();
    hold(db);
    db.handler = ((prior) => (sql: string, params: readonly unknown[]) => {
      if (sql.includes("SELECT goal_id FROM outbox WHERE id")) return [{ goal_id: GOAL }];
      if (sql.includes("FROM outbox WHERE id = $1") && sql.includes("FOR UPDATE")) return [commandRow({ slot_held: true })];
      return prior(sql, params);
    })(db.handler);
    const store = await bind(db);
    const failed = await store.failCommand(STOP, TOKEN, { dead: { error_code: code, error: "gone" } });
    expect(failed, code).toMatchObject({ ok: true, state: "dead" });
    expect(eventTypes(db), code).toEqual(["outbox.dead", "worker.exited"]);
    const marked = db.calls.find((call) => call.sql.includes("SET state = 'dead'"));
    expect(marked?.params[4], code).toBe(false);
    const exit = db.calls.find((call) => call.sql.includes("INSERT INTO events") && call.params[7] === "worker.exited");
    expect(exit?.params[12], code).toBe(`${STOP}:worker.exited`);
  }
});

it("R40 an exhausted review with only review.started enqueues stop", async () => {
  const db = new MockDb();
  hold(db);
  db.handler = ((prior) => (sql: string, params: readonly unknown[]) => {
    if (sql.includes("SELECT goal_id FROM outbox WHERE id")) return [{ goal_id: GOAL }];
    if (sql.includes("FROM outbox WHERE id = $1") && sql.includes("FOR UPDATE")) {
      return [commandRow({ id: REVIEW, kind: "run_review", attempts: 4, slot_held: false, idem_key: `run_review:${TASK}` })];
    }
    if (sql.includes("type = $2")) return params[1] === "review.started" ? [{ ok: 1 }] : [];
    return prior(sql, params);
  })(db.handler);
  const store = await bind(db);
  const dead = await store.failCommand(REVIEW, TOKEN, { retry_in_ms: 10, error: "tired" });
  expect(dead).toMatchObject({ ok: true, state: "dead" });
  const stop = db.calls.find((call) => call.sql.includes("INSERT INTO outbox"));
  expect(stop?.params[4]).toBe("stop_worker");
  const evidence = db.calls.find((call) => call.sql.includes("type = $2") && call.params[1] === "review.started");
  expect(evidence).toBeDefined();
  expect(eventTypes(db)).not.toContain("worker.exited");
});

it("R40 worker.started is not review start evidence", async () => {
  const db = new MockDb();
  hold(db);
  db.handler = ((prior) => (sql: string, params: readonly unknown[]) => {
    if (sql.includes("SELECT goal_id FROM outbox WHERE id")) return [{ goal_id: GOAL }];
    if (sql.includes("FROM outbox WHERE id = $1") && sql.includes("FOR UPDATE")) {
      return [commandRow({ id: REVIEW, kind: "run_review", attempts: 4, slot_held: false })];
    }
    if (sql.includes("type = $2")) return params[1] === "worker.started" ? [{ ok: 1 }] : [];
    return prior(sql, params);
  })(db.handler);
  const store = await bind(db);
  await store.failCommand(REVIEW, TOKEN, { retry_in_ms: 10, error: "tired" });
  expect(db.calls.find((call) => call.sql.includes("INSERT INTO outbox"))).toBeUndefined();
  const asked = db.calls.find((call) => call.sql.includes("type = $2") && call.params[1] === "review.started");
  expect(asked).toBeDefined();
});

function stopHandler(plantResult: boolean): (sql: string, params: readonly unknown[]) => Rows | undefined {
  return (sql, params) => {
    if (sql.includes("SELECT goal_id FROM outbox WHERE id")) return [{ goal_id: GOAL }];
    if (sql.includes("FROM outbox WHERE id = $1") && sql.includes("FOR UPDATE")) {
      return [commandRow({ id: STOP, kind: "stop_worker", slot_held: false, idem_key: `stop_worker:${TASK}` })];
    }
    if (sql.includes("kind = $3") && params[2] === "run_review") {
      return [{
        id: REVIEW, goal_id: GOAL, task_id: TASK, kind: "run_review", state: "dead",
        error_code: "claims_exhausted", spawn_intent_at: "2026-11-28T00:00:00.000Z", idem_key: `run_review:${TASK}`,
      }];
    }
    if (plantResult && sql.includes("idem_key = $2") && params[1] === `${REVIEW}:review.result`) {
      return [{
        fingerprint: "planted-result", tenant_id: "default", goal_id: GOAL, goal_seq: 2, id: CAUSE,
        ts: "2026-11-28T00:00:00.000Z", task_id: TASK, causation_id: CAUSE, type: "review.passed",
        v: 1, actor: "reviewer", payload: { task_id: TASK }, payload_sha256: HASH,
        idem_key: `${REVIEW}:review.result`, prev_hash: HASH, hash: HASH,
      }];
    }
    return undefined;
  };
}

it("R40a a stored review result refuses another rejected stop", async () => {
  const db = new MockDb();
  hold(db);
  db.handler = ((prior) => (sql: string, params: readonly unknown[]) => stopHandler(true)(sql, params) ?? prior(sql, params))(db.handler);
  const store = await bind(db);
  let name = "";
  try {
    await store.completeCommand(STOP, TOKEN, [reviewRejected(REVIEW, CAUSE, "review.rejected:other")]);
  } catch (error) {
    name = errorName(error);
  }
  expect(name).toBe("InvalidEvent");
  expect(eventTypes(db)).not.toContain("review.rejected");
  expect(db.calls.some((call) => call.sql === "COMMIT")).toBe(false);
});

it("R40a the review result key is the run_review idempotency key", async () => {
  const db = new MockDb();
  hold(db);
  db.handler = ((prior) => (sql: string, params: readonly unknown[]) => stopHandler(false)(sql, params) ?? prior(sql, params))(db.handler);
  const store = await bind(db);
  let name = "";
  try {
    await store.completeCommand(STOP, TOKEN, [reviewRejected(REVIEW, CAUSE, "review.rejected:other")]);
  } catch (error) {
    name = errorName(error);
  }
  expect(name).toBe("InvalidEvent");
  expect(eventTypes(db)).not.toContain("review.rejected");
});

it("R40a a matching review result key is accepted when no result is stored", async () => {
  const open = new MockDb();
  hold(open);
  open.handler = ((prior) => (sql: string, params: readonly unknown[]) => stopHandler(false)(sql, params) ?? prior(sql, params))(open.handler);
  const writer = await bind(open);
  const done = await writer.completeCommand(STOP, TOKEN, [reviewRejected(REVIEW, CAUSE, `${REVIEW}:review.result`)]);
  expect(done.ok).toBe(true);
  const inserted = open.calls.find((call) => call.sql.includes("INSERT INTO events") && call.params[7] === "review.rejected");
  expect(inserted?.params[12]).toBe(`${REVIEW}:review.result`);
});

it("R39a the fake store frees a traceless worker_unconfirmed slot", async () => {
  const codes = ["executor_failed", "sandbox_unavailable", "claims_exhausted", "worker_unconfirmed"];
  for (const code of codes) {
    const { store, goalId, lease } = await seeded(`dead-${code}`, 1);
    await store.withGoalTx(goalId, lease, async (tx) => {
      await tx.enqueueCommand({
        kind: "start_worker", task_id: TASK, payload: {
          task_id: TASK, attempt: 1, executor: "mock", sandbox: "worktree", workspace_ref: "ws/demo",
          base: { kind: "fixture", commit: BASE }, objective: "do the task", scope_globs: ["src/**"],
          acceptance: { command_id: "test", argv_sha256: HASH }, evidence: [], mock_output: null,
        }, idem_key: `start_worker:${TASK}`,
      });
      await tx.enqueueCommand({
        kind: "start_worker", task_id: TASK2, payload: {
          task_id: TASK2, attempt: 1, executor: "mock", sandbox: "worktree", workspace_ref: "ws/other",
          base: { kind: "fixture", commit: BASE }, objective: "do the other", scope_globs: ["src/**"],
          acceptance: { command_id: "test", argv_sha256: HASH }, evidence: [], mock_output: null,
        }, idem_key: `start_worker:${TASK2}`,
      });
    });
    const [claimed] = await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
    if (claimed === undefined) throw new Error(`${code} claim missing`);
    const dead = await store.failCommand(String(claimed["outbox_id"]), String(claimed["claim_token"]), {
      dead: { error_code: code, error: "gone" },
    });
    expect(dead, code).toMatchObject({ ok: true, state: "dead" });
    const events = await store.readEvents(goalId, 0, 20);
    expect(events.filter((event) => event["type"] === "worker.exited"), code).toHaveLength(1);
    const next = await store.claimCommands({ holder: "b", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
    expect(next, code).toHaveLength(1);
  }
});

it("R40 the fake store enqueues stop from review.started alone", async () => {
  const time = { ms: Date.parse("2026-11-28T00:00:00.000Z") };
  const loaded = await importAllOrFail<Record<string, unknown>>("src/infra/store/index.ts", ["EventStoreFactory"]);
  const factory = loaded["EventStoreFactory"] as { create(kind: string, config: unknown): FakeStore };
  const store = factory.create("fake", { clock: { now: () => time.ms } });
  await store.start();
  const created = await store.createGoal({ draft: goalDraft("review-trace") }, { max_active: 8 });
  const goalId = String(created.goal["goal_id"]);
  const cause = created.events[0]?.["id"];
  if (typeof cause !== "string") throw new Error("cause missing");
  const granted = await store.acquireLease(goalId, "h1", 60_000);
  if (granted === null) throw new Error("lease missing");
  const lease = { holder: "h1", epoch: granted.epoch };
  await store.withGoalTx(goalId, lease, (tx) => tx.enqueueCommand({
    kind: "run_review", task_id: TASK, payload: reviewPayload(), idem_key: `run_review:${TASK}`,
  }));
  let outbox = "";
  let token = "";
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const [claimed] = await store.claimCommands({ holder: "a", kinds: ["run_review"], limit: 1, lease_ms: 1000 });
    if (claimed === undefined) throw new Error(`review claim ${attempt} missing`);
    outbox = String(claimed["outbox_id"]);
    token = String(claimed["claim_token"]);
    if (attempt === 0) await store.appendCommandEvents(outbox, token, [reviewStarted(outbox, cause)]);
    const failed = await store.failCommand(outbox, token, { retry_in_ms: 10, error: "tired" });
    if (attempt < 3) {
      expect(failed.state).toBe("pending");
      time.ms += 10;
    } else {
      expect(failed).toMatchObject({ ok: true, state: "dead" });
    }
  }
  const stop = await store.findCommandByIdemKey(`stop_worker:${TASK}`);
  expect(stop?.["kind"]).toBe("stop_worker");
  const events = await store.readEvents(goalId, 0, 20);
  expect(events.some((event) => event["type"] === "review.started")).toBe(true);
  expect(events.some((event) => event["type"] === "worker.exited")).toBe(false);
});

it("R40a the fake store rejects a review stop that misses the result key or repeats a result", async () => {
  const { store, goalId, cause, lease } = await seeded("review-key");
  await store.withGoalTx(goalId, lease, (tx) => tx.enqueueCommand({
    kind: "run_review", task_id: TASK, payload: reviewPayload(), idem_key: `run_review:${TASK}`,
  }));
  const [first] = await store.claimCommands({ holder: "a", kinds: ["run_review"], limit: 1, lease_ms: 60_000 });
  if (first === undefined) throw new Error("review claim missing");
  const reviewId = String(first["outbox_id"]);
  await store.appendCommandEvents(reviewId, String(first["claim_token"]), [reviewPassed(reviewId, cause)]);
  await store.failCommand(reviewId, String(first["claim_token"]), { dead: { error_code: "claims_exhausted", error: "cap" } });
  await store.withGoalTx(goalId, lease, (tx) => tx.enqueueCommand({
    kind: "stop_worker", task_id: TASK,
    payload: { task_id: TASK, reason: "stop", grace_ms: 5000 },
    idem_key: `stop_worker:${TASK}`,
  }));
  const [stop] = await store.claimCommands({ holder: "s", kinds: ["stop_worker"], limit: 1, lease_ms: 60_000 });
  if (stop === undefined) throw new Error("stop claim missing");
  let name = "";
  try {
    await store.completeCommand(String(stop["outbox_id"]), String(stop["claim_token"]), [
      reviewRejected(reviewId, cause, "review.rejected:other"),
    ]);
  } catch (error) {
    name = errorName(error);
  }
  expect(name).toBe("InvalidEvent");
  const events = await store.readEvents(goalId, 0, 20);
  expect(events.filter((event) => event["type"] === "review.rejected")).toHaveLength(0);
});
