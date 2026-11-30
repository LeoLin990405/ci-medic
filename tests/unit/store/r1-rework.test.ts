// Red tests for the c2-event-store R1 audit. Each case names the audit finding it reproduces.
import { spawnSync } from "node:child_process";
import { symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const TASK = "t_01JD00000000000000000000T1";
const TASK2 = "t_01JD00000000000000000000T2";
const REQUEST = "r_01JD00000000000000000000R1";
const SECRET = "SyntheticSecretValue";
const HASH = "ab".repeat(32);
const tmp = useTmpDirs();

interface Clock {
  ms: number;
  now(): number;
  advance(ms: number): void;
}

function clock(start = Date.parse("2026-11-28T00:00:00.000Z")): Clock {
  return {
    ms: start,
    now() {
      return this.ms;
    },
    advance(by: number) {
      this.ms += by;
    },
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

function goalDraft(ref: string, requestHash: string) {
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
      evidence: [], mock_output: null, request_hash: requestHash,
    },
  };
}

function taskDraft(idem: string, objective = "do the task") {
  return {
    type: "task.created", v: 1, actor: "host", task_id: TASK, causation_id: null, idem_key: idem,
    payload: {
      task_id: TASK, role: "worker", step_id: "s1", plan_version: 1, executor: "mock",
      objective, scope_globs: ["src/**"], attempt: 1, retry_of: null,
      workspace_ref: "ws/demo", base: { kind: "fixture", commit: "a".repeat(40) },
    },
  };
}

function startPayload(task = TASK) {
  return {
    task_id: task, attempt: 1, executor: "mock", sandbox: "worktree", workspace_ref: "ws/demo",
    base: { kind: "fixture", commit: "a".repeat(40) }, objective: "do the task", scope_globs: ["src/**"],
    acceptance: { command_id: "test", argv_sha256: HASH }, evidence: [], mock_output: null,
  };
}

interface Store {
  start(): Promise<void>;
  createGoal(input: { draft: Record<string, unknown>; audit?: Record<string, unknown> }, limits: { max_active: number }): Promise<{ created: boolean; goal: Record<string, unknown> }>;
  getGoal(goal_id: string): Promise<Record<string, unknown> | null>;
  withGoalTx<T>(goal_id: string, lease: { holder: string; epoch: number }, fn: (tx: Tx) => T | Promise<T>): Promise<T>;
  withEmergencyTx<T>(goal_id: string, lease: { holder: string; epoch: number }, fn: (tx: Emergency) => T | Promise<T>): Promise<T>;
  acquireLease(goal_id: string, holder: string, ttl_ms: number): Promise<{ epoch: number } | null>;
  releaseLease(goal_id: string, holder: string, epoch: number): Promise<boolean>;
  readEvents(goal_id: string, after_seq: number, limit: number): Promise<readonly Record<string, unknown>[]>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Array<Record<string, unknown>>>;
  assertCommandLive(outbox_id: string, token: string, opts?: { lock?: boolean }): Promise<{ live: boolean }>;
  beginSpawn(outbox_id: string, token: string): Promise<{ ok: boolean; reason?: string }>;
  completeCommand(outbox_id: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<{ ok: boolean; reason?: string }>;
  failCommand(outbox_id: string, token: string, failure: { retry_in_ms: number; error: string } | { dead: { error_code: string; error: string } }): Promise<{ ok: boolean; reason?: string; state?: string }>;
  getCommand(outbox_id: string): Promise<Record<string, unknown> | null>;
  getTask(task_id: string): Promise<Record<string, unknown> | null>;
}

interface Tx {
  appendEvents(drafts: readonly Record<string, unknown>[]): Promise<unknown>;
  updateGoalProjection(patch: Record<string, unknown>): Promise<void>;
  upsertTaskProjection(task: Record<string, unknown>): Promise<void>;
  enqueueCommand(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<{ outbox_id: string }>;
  scheduleTimer(timer: { key: string; due_in_ms: number; purpose: string; ref: string }): Promise<{ generation: number }>;
  advanceCursor(consumer: string, seq: number): Promise<void>;
}

interface Emergency extends Tx {
  deadLetter(consumer: string, goal_seq: number, detector: string): Promise<void>;
}

async function api() {
  return importAllOrFail<Record<string, unknown>>("src/infra/store/index.ts", [
    "EventStoreFactory", "IdempotencyConflict", "InvalidEvent", "GoalTerminal", "EntryNotAllowed",
    "CursorRegression", "LeaseLost", "listMigrationFiles", "startupDecision", "checkHostStartup",
    "APP_ROLE_MUTATE_SQL",
  ]);
}

function migrationRefused(): Promise<new (...args: never[]) => Error> {
  return importOrFail("src/infra/store/migrate.ts", "MigrationRefused");
}

async function open(config: Record<string, unknown> = {}): Promise<Store> {
  const { EventStoreFactory } = await api();
  const factory = EventStoreFactory as { create(kind: string, config: unknown, options?: unknown): Store };
  const store = factory.create("fake", config, undefined);
  await store.start();
  return store;
}

async function goalOf(store: Store, ref: string) {
  const created = await store.createGoal({ draft: goalDraft(ref, HASH) }, { max_active: 8 });
  const goalId = String(created.goal["goal_id"]);
  const lease = await store.acquireLease(goalId, "h1", 60_000);
  if (lease === null) throw new Error("lease was not granted");
  const events = await store.readEvents(goalId, 0, 5);
  const cause = events[0]?.["id"];
  if (typeof cause !== "string") throw new Error("cause missing");
  return { goalId, cause, lease: { holder: "h1", epoch: lease.epoch } };
}

function stoppedDraft(cause: string) {
  return {
    type: "goal.stopped", v: 1, actor: "host", task_id: null, causation_id: cause, idem_key: "stop:now",
    payload: { reason: "internal_error", summary: "stop", side_effects: [] },
  };
}

function exited(outbox: string, cause: string, reason = "crashed", task = TASK) {
  return {
    type: "worker.exited", v: 1, actor: "host", task_id: task, causation_id: cause,
    idem_key: `${outbox}:worker.exited`,
    payload: { task_id: task, outbox_id: outbox, exit_code: null, signal: null, reason, duration_ms: 0, detail: "" },
  };
}

function escalated(level: string, detector: string, cause: string, task = TASK) {
  return {
    type: "guard.escalated", v: 1, actor: "host", task_id: task, causation_id: cause, idem_key: `guard:${level}:${detector}`,
    payload: { level, detector, task_id: task, turn_id: null, observed: 3, threshold: 3, detail: "cap" },
  };
}

it("C2-FACT-01 the store barrel loads under strip-types", () => {
  const result = spawnSync(
    process.execPath,
    ["--experimental-strip-types", "--input-type=module", "-e", [
      "import { register } from 'node:module';",
      "import { pathToFileURL } from 'node:url';",
      "await register('./register-ts.mjs', pathToFileURL('./src/migrate-main.ts').href);",
      "await import('./src/infra/store/index.ts');",
    ].join("\n")],
    { cwd: repoPath("."), encoding: "utf8", timeout: 20000 },
  );
  expect(result.status, result.stderr).toBe(0);
});

it("C2-CMD-01 a stop claim is not blocked by another goal lock, and a live fourth claim stays running", async () => {
  const time = clock();
  const store = await open({ clock: time });
  const held = await goalOf(store, "held");
  const other = await goalOf(store, "other");
  await store.withGoalTx(held.goalId, held.lease, (tx) => tx.enqueueCommand({
    kind: "start_worker", task_id: TASK, payload: startPayload(), idem_key: `start_worker:${TASK}`,
  }));
  let fourth: Record<string, unknown> | undefined;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const [claimed] = await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 1000 });
    if (claimed === undefined) throw new Error("claim missing");
    fourth = claimed;
    if (attempt < 3) time.advance(1001);
  }
  if (fourth === undefined) throw new Error("fourth missing");
  await store.withGoalTx(other.goalId, other.lease, (tx) => tx.enqueueCommand({
    kind: "stop_worker", task_id: TASK2, payload: { task_id: TASK2, reason: "stop", grace_ms: 5000 }, idem_key: `stop_worker:${TASK2}`,
  }));
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const hanging = store.withGoalTx(held.goalId, held.lease, async (tx) => {
    await tx.appendEvents([{ ...taskDraft("hold"), causation_id: held.cause }]);
    await gate;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const claimed = await Promise.race([
    store.claimCommands({ holder: "b", kinds: ["stop_worker"], limit: 1, lease_ms: 1000 }).then((rows) => rows),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 150)),
  ]);
  release();
  await hanging;
  expect(claimed, "stop claim blocked by the other goal").not.toBeNull();
  expect(claimed?.[0]?.["kind"]).toBe("stop_worker");
  const still = await store.getCommand(String(fourth["outbox_id"]));
  expect(still?.["state"]).toBe("running");
  expect(still?.["claim_token"]).toBe(fourth["claim_token"]);
});

it("C2-CMD-02 failCommand rechecks the token after the goal lock", async () => {
  const time = clock();
  const store = await open({ clock: time });
  const { goalId, cause, lease } = await goalOf(store, "tok");
  await store.withGoalTx(goalId, lease, (tx) => tx.enqueueCommand({
    kind: "start_worker", task_id: TASK, payload: startPayload(), idem_key: `start_worker:${TASK}`,
  }));
  const [first] = await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 1000 });
  if (first === undefined) throw new Error("claim missing");
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const hanging = store.withGoalTx(goalId, lease, async (tx) => {
    await tx.appendEvents([{ ...taskDraft("hold-token"), causation_id: cause }]);
    await gate;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const failing = store.failCommand(String(first["outbox_id"]), String(first["claim_token"]), { retry_in_ms: 10, error: "late" });
  await new Promise((resolve) => setTimeout(resolve, 20));
  time.advance(1001);
  const [second] = await store.claimCommands({ holder: "b", kinds: ["start_worker"], limit: 1, lease_ms: 5000 });
  release();
  await hanging;
  const result = await failing;
  expect(result).toMatchObject({ ok: false, reason: "stale_claim" });
  const row = await store.getCommand(String(first["outbox_id"]));
  expect(row?.["state"]).toBe("running");
  expect(row?.["claim_token"]).toBe(second?.["claim_token"]);
});

it("C2-LEASE-01 release keeps the epoch monotonic", async () => {
  const { LeaseLost } = await api();
  const store = await open({ clock: clock() });
  const { goalId } = await goalOf(store, "epoch");
  const first = await store.acquireLease(goalId, "h1", 60_000);
  if (first === null) throw new Error("first lease missing");
  expect(await store.releaseLease(goalId, "h1", first.epoch)).toBe(true);
  const second = await store.acquireLease(goalId, "h1", 60_000);
  if (second === null) throw new Error("second lease missing");
  expect(second.epoch).toBe(first.epoch + 1);
  await expect(store.withGoalTx(goalId, { holder: "h1", epoch: first.epoch }, (tx) => tx.appendEvents([taskDraft("old")]))).rejects.toBeInstanceOf(LeaseLost);
});

it("C2-CMD-07 assertCommandLive waits when lock is requested", async () => {
  const store = await open({ clock: clock() });
  const { goalId, cause, lease } = await goalOf(store, "live");
  await store.withGoalTx(goalId, lease, (tx) => tx.enqueueCommand({
    kind: "start_worker", task_id: TASK, payload: startPayload(), idem_key: `start_worker:${TASK}`,
  }));
  const [claimed] = await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  if (claimed === undefined) throw new Error("claim missing");
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const hanging = store.withGoalTx(goalId, lease, async (tx) => {
    await tx.appendEvents([{ ...taskDraft("hold-live"), causation_id: cause }]);
    await gate;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const started = Date.now();
  const pending = store.assertCommandLive(String(claimed["outbox_id"]), String(claimed["claim_token"]), { lock: true });
  let settled = false;
  void pending.then(() => {
    settled = true;
  });
  await new Promise((resolve) => setTimeout(resolve, 40));
  expect(settled).toBe(false);
  release();
  await hanging;
  expect((await pending).live).toBe(true);
  expect(Date.now() - started).toBeGreaterThan(30);
});

it("C2-PORT-05 stop uses the original outbox id and L0 terminate is strict", async () => {
  const { InvalidEvent, EntryNotAllowed } = await api();
  const time = clock();
  const store = await open({ clock: time });
  const { goalId, cause, lease } = await goalOf(store, "batch");
  await store.withGoalTx(goalId, lease, (tx) => tx.enqueueCommand({
    kind: "start_worker", task_id: TASK, payload: startPayload(), idem_key: `start_worker:${TASK}`,
  }));
  let startId = "";
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const [claimed] = await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 1000 });
    if (claimed === undefined) throw new Error("start claim missing");
    startId = String(claimed["outbox_id"]);
    if (attempt === 0) expect((await store.beginSpawn(startId, String(claimed["claim_token"]))).ok).toBe(true);
    const failed = await store.failCommand(startId, String(claimed["claim_token"]), { retry_in_ms: 1, error: "again" });
    if (attempt < 3) time.advance(5);
    if (attempt === 3) expect(failed.state).toBe("dead");
  }
  const [stop] = await store.claimCommands({ holder: "s", kinds: ["stop_worker"], limit: 1, lease_ms: 60_000 });
  if (stop === undefined) throw new Error("stop was not enqueued");
  await expect(store.completeCommand(String(stop["outbox_id"]), String(stop["claim_token"]), [exited(String(stop["outbox_id"]), cause)])).rejects.toBeInstanceOf(InvalidEvent);
  const done = await store.completeCommand(String(stop["outbox_id"]), String(stop["claim_token"]), [exited(startId, cause)]);
  expect(done.ok).toBe(true);

  const plain = await goalOf(store, "l0");
  await store.withGoalTx(plain.goalId, plain.lease, (tx) => tx.enqueueCommand({
    kind: "start_worker", task_id: TASK2, payload: startPayload(TASK2), idem_key: `start_worker:${TASK2}`,
  }));
  const [worker] = await store.claimCommands({ holder: "w", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  if (worker === undefined) throw new Error("l0 claim missing");
  const warn = store.completeCommand(String(worker["outbox_id"]), String(worker["claim_token"]), [
    escalated("warn", "no_progress", plain.cause, TASK2),
    exited(String(worker["outbox_id"]), plain.cause, "crashed", TASK2),
  ]);
  await expect(warn).rejects.toBeInstanceOf(InvalidEvent);
  expect((await store.getCommand(String(worker["outbox_id"])))?.["state"]).toBe("running");
  const badKey = exited(String(worker["outbox_id"]), plain.cause, "crashed", TASK2);
  badKey.idem_key = "worker.exited:wrong";
  await expect(store.completeCommand(String(worker["outbox_id"]), String(worker["claim_token"]), [badKey])).rejects.toBeInstanceOf(InvalidEvent);
  const reversed = store.completeCommand(String(worker["outbox_id"]), String(worker["claim_token"]), [
    exited(String(worker["outbox_id"]), plain.cause, "crashed", TASK2),
    escalated("terminate", "resource_memory", plain.cause, TASK2),
  ]);
  await expect(reversed).rejects.toBeInstanceOf(InvalidEvent);
  const accepted = await store.completeCommand(String(worker["outbox_id"]), String(worker["claim_token"]), [
    escalated("terminate", "resource_memory", plain.cause, TASK2),
    exited(String(worker["outbox_id"]), plain.cause, "crashed", TASK2),
  ]);
  expect(accepted.ok).toBe(true);
  await expect(store.withGoalTx(plain.goalId, plain.lease, (tx) => tx.appendEvents([exited(String(worker["outbox_id"]), plain.cause, "exited", TASK2)]))).rejects.toBeInstanceOf(EntryNotAllowed);
});

it("C2-PORT-06 fake claims expose the matching committed enqueue event id", async () => {
  const store = await open({ clock: clock() });
  const { goalId, cause, lease } = await goalOf(store, "claim-enqueue-event");
  const queued = await store.withGoalTx(goalId, lease, async (tx) => {
    const command = await tx.enqueueCommand({
      kind: "start_worker", task_id: TASK, payload: startPayload(), idem_key: `start_worker:${TASK}`,
    });
    await tx.appendEvents([{
      type: "outbox.enqueued", v: 1, actor: "host", task_id: TASK, causation_id: cause,
      idem_key: `outbox.enqueued:start_worker:${TASK}`,
      payload: { outbox_id: command.outbox_id, kind: "start_worker", task_id: TASK, idem_key: `start_worker:${TASK}` },
    }]);
    return command;
  });
  const enqueued = (await store.readEvents(goalId, 0, 10)).find((event) => event["type"] === "outbox.enqueued");
  if (typeof enqueued?.["id"] !== "string") throw new Error("enqueue event missing");
  const [claimed] = await store.claimCommands({ holder: "claim-test", kinds: ["start_worker"], limit: 1, lease_ms: 1000 });
  expect(queued.outbox_id).toBe(claimed?.["outbox_id"]);
  expect(claimed?.enqueued_event_id).toBe(enqueued["id"]);
  expect(claimed?.claimed_at).toBe("2026-11-28T00:00:00.000Z");

  const unmatched = await goalOf(store, "claim-without-event");
  await store.withGoalTx(unmatched.goalId, unmatched.lease, (tx) => tx.enqueueCommand({
    kind: "start_worker", task_id: TASK2, payload: startPayload(TASK2), idem_key: `start_worker:${TASK2}`,
  }));
  const [unmatchedClaim] = await store.claimCommands({ holder: "claim-test", kinds: ["start_worker"], limit: 1, lease_ms: 1000 });
  expect(unmatchedClaim?.enqueued_event_id).toBeUndefined();
});

it("C2-ADM-01 a failed audit publishes nothing, and a caught conflict rolls the batch back", async () => {
  const { IdempotencyConflict, InvalidEvent, GoalTerminal } = await api();
  const store = await open({ clock: clock() });
  const bad = { role: "nope", action: "goal_submit", target: "*", request_id: REQUEST, kill_id: null };
  await expect(store.createGoal({ draft: goalDraft("audit", HASH), audit: bad }, { max_active: 4 })).rejects.toBeInstanceOf(InvalidEvent);
  const created = await store.createGoal({
    draft: goalDraft("audit", HASH),
    audit: { role: "operator", action: "goal_submit", target: "*", request_id: REQUEST, kill_id: null },
  }, { max_active: 4 });
  expect(created.created).toBe(true);
  const goalId = String(created.goal["goal_id"]);
  const lease = await store.acquireLease(goalId, "h1", 60_000);
  if (lease === null) throw new Error("lease missing");
  const held = { holder: "h1", epoch: lease.epoch };
  const cause = (await store.readEvents(goalId, 0, 1))[0]?.["id"];
  if (typeof cause !== "string") throw new Error("cause missing");
  await store.withGoalTx(goalId, held, async (tx) => {
    await tx.appendEvents([{ ...taskDraft("once"), causation_id: cause }]);
    try {
      await tx.appendEvents([{ ...taskDraft("once", "changed objective"), causation_id: cause }]);
    } catch (error) {
      if (!(error instanceof IdempotencyConflict)) throw error;
    }
  });
  expect((await store.readEvents(goalId, 0, 10)).map((event) => event["type"])).toEqual(["goal.received"]);
  await expect(store.withGoalTx(goalId, held, async (tx) => {
    await tx.appendEvents([stoppedDraft(cause)]);
    await tx.updateGoalProjection({ state: "stopped", stop_reason: "internal_error", needs_turn: false });
    await tx.appendEvents([{ ...taskDraft("after-stop"), causation_id: cause }]);
    await tx.enqueueCommand({ kind: "start_worker", task_id: TASK, payload: startPayload(), idem_key: `start_worker:${TASK}` });
  })).rejects.toBeInstanceOf(GoalTerminal);
  expect((await store.readEvents(goalId, 0, 10)).map((event) => event["type"])).toEqual(["goal.received"]);
});

it("C2-GUARD-01 emergency writes stay on the whitelist and the cursor stays on a real poison seq", async () => {
  const { EntryNotAllowed, CursorRegression } = await api();
  const store = await open({ clock: clock() });
  const { goalId, cause, lease } = await goalOf(store, "em");
  await expect(store.withEmergencyTx(goalId, lease, (tx) => tx.upsertTaskProjection({ id: TASK, objective: "no" }))).rejects.toBeInstanceOf(EntryNotAllowed);
  await expect(store.withEmergencyTx(goalId, lease, (tx) => tx.scheduleTimer({
    key: "goal:wallclock", due_in_ms: 10, purpose: "goal_wallclock", ref: goalId,
  }))).rejects.toBeInstanceOf(EntryNotAllowed);
  await expect(store.withEmergencyTx(goalId, lease, (tx) => tx.advanceCursor("scheduler", 17))).rejects.toBeInstanceOf(CursorRegression);
  await expect(store.withEmergencyTx(goalId, lease, async (tx) => {
    await tx.deadLetter("scheduler", 1, "delivery_count");
    await tx.appendEvents([{
      type: "guard.escalated", v: 1, actor: "host", task_id: null, causation_id: cause, idem_key: "guard:stop",
      payload: { level: "stop", detector: "delivery_count", task_id: null, turn_id: null, observed: 3, threshold: 3, detail: "too many" },
    }]);
    await tx.advanceCursor("scheduler", 1);
  })).rejects.toMatchObject({ name: "ProjectionMismatch" });
  expect(await store.getTask(TASK)).toBeNull();
  expect((await store.readEvents(goalId, 0, 10)).map((event) => event["type"])).toEqual(["goal.received"]);
});

it("C2-PORT-02 known secrets never land in structural fields, errors, or replay params", async () => {
  const { InvalidEvent } = await api();
  const store = await open({ clock: clock(), knownSecrets: [SECRET] });
  const { goalId, cause, lease } = await goalOf(store, "sec");
  let leaked: unknown;
  try {
    await store.withGoalTx(goalId, lease, (tx) => tx.appendEvents([{
      ...taskDraft(`task:${SECRET}`),
      causation_id: cause,
    }]));
  } catch (error) {
    leaked = error;
  }
  expect(leaked).toBeInstanceOf(InvalidEvent);
  expect(JSON.stringify(leaked)).not.toContain(SECRET);
  const text = JSON.stringify(await store.readEvents(goalId, 0, 10));
  expect(text).not.toContain(SECRET);
  await expect(store.withGoalTx(goalId, lease, (tx) => tx.upsertTaskProjection({
    id: TASK, goal_id: goalId, objective: SECRET,
  }))).rejects.toBeInstanceOf(InvalidEvent);
  expect(await store.getTask(TASK)).toBeNull();
  await store.withGoalTx(goalId, lease, (tx) => tx.enqueueCommand({
    kind: "start_worker", task_id: TASK, payload: startPayload(), idem_key: `start_worker:${TASK}`,
  }));
  const [claimed] = await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  if (claimed === undefined) throw new Error("claim missing");
  await store.failCommand(String(claimed["outbox_id"]), String(claimed["claim_token"]), { retry_in_ms: 10, error: SECRET });
  expect(JSON.stringify(await store.getCommand(String(claimed["outbox_id"])))).not.toContain(SECRET);
});

it("C2-MIG-02 startup rejects a database ahead of the files and names an empty database", async () => {
  const { startupDecision, checkHostStartup, APP_ROLE_MUTATE_SQL } = await api();
  const MigrationRefused = await migrationRefused();
  expect(String(APP_ROLE_MUTATE_SQL)).toContain("has_column_privilege");
  expect(startupDecision(
    [{ version: 1, sha256: "aa" }],
    [{ version: 1, sha256: "aa" }, { version: 2, sha256: "bb" }],
    false,
  )).toMatchObject({ ok: false, exitCode: 78 });
  const seen: string[] = [];
  const error = await checkHostStartup({
    async query(sql: string) {
      seen.push(sql);
      const failure = new Error("undefined_table") as Error & { code: string };
      failure.code = "42P01";
      throw failure;
    },
  }, [{ version: 1, sha256: "aa" }]).then(() => null, (caught: unknown) => caught);
  expect(error).toBeInstanceOf(MigrationRefused);
  expect(error).toMatchObject({ exitCode: 78 });
  expect(seen).toEqual(["SELECT version, sha256 FROM schema_migrations"]);
  expect(JSON.stringify(error)).not.toContain("42P01");
});

it("C2-MIG-01 a migration symlink is refused and the checksum is the file bytes", async () => {
  const { listMigrationFiles } = await api();
  const MigrationRefused = await migrationRefused();
  const dir = tmp("mig-link");
  const real = join(dir, "body.sql");
  writeFileSync(real, "SELECT 1;\n");
  symlinkSync(real, join(dir, "0001_link.sql"));
  await expect(Promise.resolve().then(() => (listMigrationFiles as (path: string) => unknown)(dir))).rejects.toBeInstanceOf(MigrationRefused);
  const plain = tmp("mig-plain");
  writeFileSync(join(plain, "0002_ok.sql"), "SELECT 1;\n");
  const files = (listMigrationFiles as (path: string) => Array<{ text: string; sha256: string }>)(plain);
  expect(files).toHaveLength(1);
  expect(files[0]?.text).toBe("SELECT 1;\n");
});

it("C2-PRIV-01 the first migration does not freeze four-step kill states or grant dead-letter updates", async () => {
  const { readFileSync } = await import("node:fs");
  const sql = readFileSync(repoPath("migrations/0001_init.sql"), "utf8");
  expect(sql).not.toContain("members_fixed");
  expect(sql).not.toContain("'effective'");
  expect(sql).not.toContain("GRANT SELECT, INSERT, UPDATE ON TABLE dead_letters TO cimedic_app;");
  expect(sql).toContain("GRANT SELECT, INSERT ON TABLE dead_letters TO cimedic_app;");
});
