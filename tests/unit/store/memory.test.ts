// Developer tests for the in-memory event store (portable D5).
// Postgres is not started here. The contract directory tests/contract/event-store is the tester's.
import { expect, it } from "vitest";
import { importAllOrFail } from "../../helpers/importOrFail.js";

const TASK = "t_01JD00000000000000000000T1";
const CAUSE = "e_01JD00000000000000000000C1";
const REQUEST = "r_01JD00000000000000000000R1";
const SECRET = "SyntheticSecretValue";
const HASH = "ab".repeat(32);
const HASH2 = "cd".repeat(32);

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
    "worker_timeout_ms",
    "review_timeout_ms",
    "turn_timeout_ms",
    "max_plan_steps",
    "max_rejections_per_phase",
    "max_turn_failures_per_phase",
    "max_retry_per_step",
    "max_replan",
    "max_aborts_per_phase",
    "turn_token_reserve",
    "guard_repeat_tool_n",
    "guard_phase_reentry_n",
    "guard_no_progress_turns",
    "guard_silent_s",
    "guard_causation_depth_max",
    "guard_events_per_minute_max",
    "guard_delivery_max",
    "guard_output_bytes_max",
  ];
  const out: Record<string, number> = {};
  for (const key of keys) out[key] = key === "guard_output_bytes_max" ? 1024 : 1;
  return out;
}

function received(ref: string, requestHash: string, objective = "fix the fixture"): Record<string, unknown> {
  return {
    source: "api",
    external_ref: ref,
    trigger: "manual",
    objective,
    target: {
      kind: "local-fixture",
      origin: "fixture",
      fixture: "demo",
      scenario: null,
      base_commit: "a".repeat(40),
      allowed_scope: ["src/**"],
      manifest_sha256: null,
    },
    acceptance: { command_id: "test", argv_sha256: HASH },
    budget: { max_tokens: 100, max_agent_turns: 2, max_worker_runs: 2, max_wall_clock_s: 60 },
    limits_snapshot: limits(),
    worker_kind: "mock",
    sandbox_kind: "worktree",
    flags_snapshot: {
      "worker.real": false,
      "sandbox.container": false,
      "review.llm": false,
      "trigger.github": false,
      "workflow.large": false,
      "telemetry.otlp": false,
    },
    evidence: [],
    mock_output: null,
    request_hash: requestHash,
  };
}

function goalDraft(ref: string, requestHash: string, idem = "root:goal.received", objective?: string) {
  return {
    type: "goal.received",
    v: 1,
    actor: "trigger",
    task_id: null,
    causation_id: null,
    idem_key: idem,
    payload: received(ref, requestHash, objective),
  };
}

function taskDraft(idem: string, objective = "do the task", actor = "host", causation: string | null = CAUSE) {
  return {
    type: "task.created",
    v: 1,
    actor,
    task_id: TASK,
    causation_id: causation,
    idem_key: idem,
    payload: {
      task_id: TASK,
      role: "worker",
      step_id: "s1",
      plan_version: 1,
      executor: "mock",
      objective,
      scope_globs: ["src/**"],
      attempt: 1,
      retry_of: null,
      workspace_ref: "ws/demo",
      base: { kind: "fixture", commit: "a".repeat(40) },
    },
  };
}

function stopPayload() {
  return { task_id: TASK, reason: "stop", grace_ms: 5000 };
}

const AUDIT = { role: "operator", action: "goal_submit", target: "*", request_id: REQUEST, kill_id: null };

async function api() {
  return importAllOrFail<Record<string, unknown>>("src/infra/store/index.ts", [
    "EventStoreFactory",
    "operatorAudits",
    "Aborted",
    "CursorRegression",
    "GoalTerminal",
    "IdempotencyConflict",
    "InvalidEvent",
    "ProjectionMismatch",
    "StoreUnavailable",
    "TooManyActiveGoals",
  ]);
}

async function open(config: Record<string, unknown> = {}, hooks?: Record<string, unknown>) {
  const { EventStoreFactory } = await api();
  const factory = EventStoreFactory as {
    create(kind: string, config: unknown, options?: unknown): Store;
  };
  const options = hooks === undefined ? undefined : { hooks };
  const store = factory.create("fake", config, options);
  await store.start();
  return store;
}

interface Store {
  start(): Promise<void>;
  dispose(): Promise<void>;
  createGoal(
    input: { draft: Record<string, unknown>; artifacts?: readonly { kind: "ci_log" | "worker_output"; sha256: string }[]; audit?: Record<string, unknown>; stopped_draft?: Record<string, unknown> },
    limits: { max_active: number },
    opts?: { signal?: { aborted: boolean } },
  ): Promise<{ created: boolean; goal: Record<string, unknown>; events: readonly Record<string, unknown>[] }>;
  getGoal(goal_id: string): Promise<Record<string, unknown> | null>;
  listGoalsToAdvance(holder: string, limit: number): Promise<string[]>;
  withGoalTx<T>(goal_id: string, lease: { holder: string; epoch: number }, fn: (tx: Tx) => T | Promise<T>, opts?: { signal?: AbortSignal }): Promise<T>;
  readEvents(goal_id: string, after_seq: number, limit: number): Promise<readonly Record<string, unknown>[]>;
  readSnapshot(goal_id: string): Promise<{ events: readonly Record<string, unknown>[]; head: { last_seq: number; last_hash: string } } | null>;
  subscribe(channel: "goal_events" | "commands_ready", onSignal: () => void): Promise<() => void>;
  getTask(task_id: string): Promise<Record<string, unknown> | null>;
  getCommand(outbox_id: string): Promise<Record<string, unknown> | null>;
  findCommandByIdemKey(idem_key: string): Promise<Record<string, unknown> | null>;
  acquireLease(goal_id: string, holder: string, ttl_ms: number): Promise<{ epoch: number } | null>;
  putBlob(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  getArtifact(goal_id: string, sha256: string): Promise<Uint8Array | null>;
}

interface Tx {
  appendEvents(drafts: readonly Record<string, unknown>[]): Promise<Array<Record<string, unknown> & { duplicate: boolean }>>;
  updateGoalProjection(patch: Record<string, unknown>): Promise<void>;
  upsertTaskProjection(task: Record<string, unknown>): Promise<void>;
  enqueueCommand(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<{ outbox_id: string; duplicate: boolean; rearmed: boolean }>;
  scheduleTimer(timer: { key: string; due_in_ms: number; purpose: string; ref: string }): Promise<{ generation: number }>;
  getCursor(consumer: string): Promise<number>;
  advanceCursor(consumer: string, seq: number): Promise<void>;
  dueTimers(): Promise<readonly Record<string, unknown>[]>;
}

function nameOf(error: unknown): string {
  return error instanceof Error ? error.name : "";
}

async function leaseOf(store: Store, goalId: string): Promise<{ holder: string; epoch: number }> {
  const got = await store.acquireLease(goalId, "h1", 60_000);
  if (got === null) throw new Error("lease was not granted");
  return { holder: "h1", epoch: got.epoch };
}

it("C2-ADM-01 create, replay, capacity, and the root idempotency key", async () => {
  const { operatorAudits, IdempotencyConflict, InvalidEvent, TooManyActiveGoals } = await api();
  const audits = operatorAudits as (store: object) => readonly { action: string }[];
  const time = clock();
  const store = await open({ clock: time });
  const created = await store.createGoal({ draft: goalDraft("k1", HASH), audit: AUDIT }, { max_active: 1 });
  expect(created.created).toBe(true);
  expect(created.events.map((event) => event["goal_seq"])).toEqual([1]);
  expect(created.events[0]?.["type"]).toBe("goal.received");
  expect(created.goal["last_seq"]).toBe(1);
  expect(audits(store).map((row) => row.action)).toEqual(["goal_submit"]);

  const replay = await store.createGoal({ draft: goalDraft("k1", HASH), audit: AUDIT }, { max_active: 1 });
  expect(replay.created).toBe(false);
  expect(replay.goal["goal_id"]).toBe(created.goal["goal_id"]);
  expect(audits(store).map((row) => row.action)).toEqual(["goal_submit", "goal_submit_replay"]);

  await expect(store.createGoal({ draft: goalDraft("k1", HASH2), audit: AUDIT }, { max_active: 1 })).rejects.toBeInstanceOf(IdempotencyConflict);
  expect(audits(store)).toHaveLength(2);

  await expect(store.createGoal({ draft: goalDraft("k2", HASH, "other"), audit: AUDIT }, { max_active: 1 })).rejects.toBeInstanceOf(InvalidEvent);
  expect(await store.listGoalsToAdvance("h1", 20)).toEqual([created.goal["goal_id"]]);

  await expect(store.createGoal({ draft: goalDraft("k2", HASH2), audit: AUDIT }, { max_active: 1 })).rejects.toBeInstanceOf(TooManyActiveGoals);
  expect(await store.listGoalsToAdvance("h1", 20)).toEqual([created.goal["goal_id"]]);
});

it("C2-ADM-01b one admission lock lets only the last slot succeed", async () => {
  const { TooManyActiveGoals } = await api();
  let entered = 0;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const store = await open({}, {
    afterAdmissionCount: async () => {
      entered += 1;
      if (entered === 1) await gate;
    },
  });
  const first = store.createGoal({ draft: goalDraft("k1", HASH), audit: AUDIT }, { max_active: 1 });
  const second = store.createGoal({ draft: goalDraft("k2", HASH2), audit: AUDIT }, { max_active: 1 });
  await new Promise((resolve) => setTimeout(resolve, 50));
  expect(entered).toBe(1);
  release();
  const results = await Promise.allSettled([first, second]);
  const ok = results.filter((result) => result.status === "fulfilled");
  const full = results.filter((result) => result.status === "rejected" && result.reason instanceof (TooManyActiveGoals as new () => Error));
  expect(ok).toHaveLength(1);
  expect(full).toHaveLength(1);
  expect(await store.listGoalsToAdvance("h1", 20)).toHaveLength(1);
});

it("C2-SEQ-01 sequences stay contiguous across rollback and another goal", async () => {
  const time = clock();
  const store = await open({ clock: time });
  const goalA = (await store.createGoal({ draft: goalDraft("a", HASH) }, { max_active: 5 })).goal["goal_id"] as string;
  const goalB = (await store.createGoal({ draft: goalDraft("b", HASH2) }, { max_active: 5 })).goal["goal_id"] as string;
  const leaseA = await leaseOf(store, goalA);
  const leaseB = await leaseOf(store, goalB);
  await expect(store.withGoalTx(goalA, leaseA, async (tx) => {
    await tx.appendEvents([taskDraft("one"), taskDraft("two")]);
    throw new Error("boom");
  })).rejects.toThrow("boom");
  await store.withGoalTx(goalA, leaseA, async (tx) => {
    await tx.appendEvents([taskDraft("three")]);
  });
  const events = await store.readEvents(goalA, 0, 20);
  expect(events.map((event) => event["goal_seq"])).toEqual([1, 2]);
  expect(events[1]?.["idem_key"]).toBe("three");

  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const hanging = store.withGoalTx(goalA, leaseA, async (tx) => {
    await tx.appendEvents([taskDraft("four")]);
    await gate;
  });
  const other = store.withGoalTx(goalB, leaseB, async (tx) => {
    await tx.appendEvents([taskDraft("on-b", "other goal")]);
  });
  await Promise.race([
    other,
    new Promise((_, reject) => setTimeout(() => reject(new Error("other goal blocked")), 300)),
  ]);
  release();
  await hanging;
  expect((await store.readEvents(goalB, 0, 20)).map((event) => event["goal_seq"])).toEqual([1, 2]);
});

it("C2-TX-01 six writes commit together and roll back together", async () => {
  const time = clock();
  const store = await open({ clock: time });
  const goalId = (await store.createGoal({ draft: goalDraft("k", HASH) }, { max_active: 2 })).goal["goal_id"] as string;
  const lease = await leaseOf(store, goalId);
  await store.withGoalTx(goalId, lease, async (tx) => {
    await tx.appendEvents([taskDraft("task")]);
    await tx.updateGoalProjection({ state: "working", needs_turn: true, size: "small" });
    await tx.upsertTaskProjection({ id: TASK, state: "pending", objective: "do the task" });
    await tx.enqueueCommand({ kind: "stop_worker", task_id: TASK, payload: stopPayload(), idem_key: `stop_worker:${TASK}` });
    await tx.scheduleTimer({ key: "goal:wallclock", due_in_ms: 1000, purpose: "goal_wallclock", ref: goalId });
    expect(await tx.getCursor("scheduler")).toBe(0);
    await tx.advanceCursor("scheduler", 2);
  });
  expect((await store.getGoal(goalId))?.["state"]).toBe("working");
  expect((await store.getGoal(goalId))?.["size"]).toBe("small");
  expect(await store.getTask(TASK)).not.toBeNull();
  expect((await store.findCommandByIdemKey(`stop_worker:${TASK}`))?.["state"]).toBe("pending");
  time.advance(1000);
  const due = await store.withGoalTx(goalId, lease, (tx) => tx.dueTimers());
  expect(due).toHaveLength(1);

  await expect(store.withGoalTx(goalId, lease, async (tx) => {
    await tx.appendEvents([taskDraft("nope", "nope")]);
    await tx.enqueueCommand({
      kind: "stop_worker", task_id: TASK,
      payload: { task_id: TASK, reason: "kill", grace_ms: 2000 },
      idem_key: `stop_worker:${TASK}:kill`,
    });
    throw new Error("rollback");
  })).rejects.toThrow("rollback");
  expect(await store.readEvents(goalId, 0, 20)).toHaveLength(2);
  expect(await store.findCommandByIdemKey(`stop_worker:${TASK}:kill`)).toBeNull();
});

it("C2-TX-01b abort while waiting for the goal lock writes nothing", async () => {
  const { Aborted } = await api();
  const store = await open({ clock: clock() });
  const goalId = (await store.createGoal({ draft: goalDraft("k", HASH) }, { max_active: 2 })).goal["goal_id"] as string;
  const lease = await leaseOf(store, goalId);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = store.withGoalTx(goalId, lease, async (tx) => {
    await tx.appendEvents([taskDraft("hold")]);
    await gate;
  });
  const controller = new AbortController();
  const second = store.withGoalTx(goalId, lease, async () => {
    throw new Error("must not run");
  }, { signal: controller.signal });
  await new Promise((resolve) => setTimeout(resolve, 20));
  controller.abort();
  await expect(second).rejects.toBeInstanceOf(Aborted);
  release();
  await first;
  expect(await store.readEvents(goalId, 0, 20)).toHaveLength(2);
});

it("C2-TX-02 cursor only moves forward inside the stream", async () => {
  const { CursorRegression } = await api();
  const store = await open({ clock: clock() });
  const goalId = (await store.createGoal({ draft: goalDraft("k", HASH) }, { max_active: 2 })).goal["goal_id"] as string;
  const lease = await leaseOf(store, goalId);
  await store.withGoalTx(goalId, lease, async (tx) => {
    expect(await tx.getCursor("scheduler")).toBe(0);
    await tx.advanceCursor("scheduler", 0);
    await tx.appendEvents([taskDraft("a"), taskDraft("b"), taskDraft("c"), taskDraft("d"), taskDraft("e"), taskDraft("f")]);
    await tx.advanceCursor("scheduler", 5);
  });
  await expect(store.withGoalTx(goalId, lease, (tx) => tx.advanceCursor("scheduler", 3))).rejects.toBeInstanceOf(CursorRegression);
  const goal = await store.getGoal(goalId);
  expect(goal?.["last_seq"]).toBe(7);
  await expect(store.withGoalTx(goalId, lease, (tx) => tx.advanceCursor("scheduler", 8))).rejects.toBeInstanceOf(CursorRegression);
  await store.withGoalTx(goalId, lease, (tx) => tx.advanceCursor("scheduler", 7));
  const head = await store.readSnapshot(goalId);
  expect(head?.head.last_seq).toBe(7);
  expect(head?.head.last_hash).toBe(head?.events[6]?.["hash"]);
});

it("C2-IDEM-01 replay is a no-op and a different fingerprint rolls the transaction back", async () => {
  const { IdempotencyConflict } = await api();
  const store = await open({ clock: clock() });
  const goalId = (await store.createGoal({ draft: goalDraft("k", HASH) }, { max_active: 2 })).goal["goal_id"] as string;
  const lease = await leaseOf(store, goalId);
  const draft = taskDraft("same");
  await store.withGoalTx(goalId, lease, async (tx) => {
    const first = await tx.appendEvents([draft, draft]);
    expect(first[0]?.duplicate).toBe(false);
    expect(first[1]?.duplicate).toBe(true);
    expect(first[1]?.["goal_seq"]).toBe(first[0]?.["goal_seq"]);
  });
  const again = await store.withGoalTx(goalId, lease, (tx) => tx.appendEvents([draft]));
  expect(again[0]?.duplicate).toBe(true);
  expect((await store.getGoal(goalId))?.["last_seq"]).toBe(2);

  await expect(store.withGoalTx(goalId, lease, async (tx) => {
    await tx.appendEvents([taskDraft("before")]);
    await tx.appendEvents([taskDraft("same", "changed objective")]);
  })).rejects.toBeInstanceOf(IdempotencyConflict);
  expect(await store.readEvents(goalId, 1, 20)).toHaveLength(1);

  await expect(store.withGoalTx(goalId, lease, (tx) => tx.appendEvents([
    taskDraft("same", "do the task", "host", "e_01JD00000000000000000000C2"),
  ]))).rejects.toBeInstanceOf(IdempotencyConflict);
});

it("C2-PORT-04 and C2-TERM-01 terminal events and projections agree", async () => {
  const { GoalTerminal, ProjectionMismatch } = await api();
  const store = await open({ clock: clock() });
  const created = await store.createGoal({ draft: goalDraft("k", HASH) }, { max_active: 2 });
  const goalId = created.goal["goal_id"] as string;
  const cause = created.events[0]?.["id"];
  if (typeof cause !== "string") throw new Error("goal.received id missing");
  const lease = await leaseOf(store, goalId);
  const stopped = {
    type: "goal.stopped",
    v: 1,
    actor: "host",
    task_id: null,
    causation_id: cause,
    idem_key: "stop:kill",
    payload: { reason: "kill_switch", summary: "stopped", side_effects: [] },
  };
  await expect(store.withGoalTx(goalId, lease, async (tx) => {
    await tx.updateGoalProjection({ state: "stopped", stop_reason: "kill_switch" });
  })).rejects.toBeInstanceOf(ProjectionMismatch);
  await expect(store.withGoalTx(goalId, lease, async (tx) => {
    await tx.appendEvents([stopped]);
  })).rejects.toBeInstanceOf(ProjectionMismatch);
  await expect(store.withGoalTx(goalId, lease, async (tx) => {
    await tx.appendEvents([stopped]);
    await tx.updateGoalProjection({ state: "stopped", stop_reason: "internal_error" });
  })).rejects.toBeInstanceOf(ProjectionMismatch);
  expect((await store.getGoal(goalId))?.["state"]).not.toBe("stopped");

  await store.withGoalTx(goalId, lease, async (tx) => {
    await tx.appendEvents([stopped]);
    await tx.updateGoalProjection({ state: "stopped", stop_reason: "kill_switch", needs_turn: false });
  });
  await expect(store.withGoalTx(goalId, lease, (tx) => tx.appendEvents([taskDraft("late")]))).rejects.toBeInstanceOf(GoalTerminal);
  await expect(store.withGoalTx(goalId, lease, (tx) => tx.appendEvents([{
    type: "goal.finished",
    v: 1,
    actor: "host",
    task_id: null,
    causation_id: cause,
    idem_key: "fin",
    payload: { outcome: "fixed", summary: "done", evidence: [] },
  }]))).rejects.toBeInstanceOf(GoalTerminal);
  await store.withGoalTx(goalId, lease, (tx) => tx.updateGoalProjection({ spent: { tokens: 1, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 } }));
  expect((await store.getGoal(goalId))?.["stop_reason"]).toBe("kill_switch");
  expect((await store.getGoal(goalId))?.["spent"]).toMatchObject({ tokens: 1 });
});

it("C2-ADM-02 blobs, evidence, reclaim, and submission-time stop", async () => {
  const { InvalidEvent, StoreUnavailable } = await api();
  const time = clock();
  const store = await open({ clock: time, knownSecrets: [SECRET], unreferenced_limit_bytes: 100 });
  const text = (value: string) => new TextEncoder().encode(value);
  await expect(store.putBlob(text("a".repeat(60)))).resolves.toMatchObject({ bytes: 60 });
  await expect(store.putBlob(text("b".repeat(60)))).rejects.toMatchObject({ name: "StoreUnavailable", unreferenced_full: true });
  time.advance(11 * 60 * 1000);
  const ref = await store.putBlob(text("evidence-body"));
  const old = await store.putBlob(text("o".repeat(40)));
  const created = await store.createGoal({
    draft: {
      ...goalDraft("ev", HASH),
      payload: { ...received("ev", HASH), evidence: [`artifact:${ref.sha256}`] },
    },
    artifacts: [{ kind: "ci_log", sha256: ref.sha256 }],
    audit: AUDIT,
  }, { max_active: 3 });
  const goalId = created.goal["goal_id"] as string;
  expect(await store.getArtifact(goalId, ref.sha256)).toEqual(text("evidence-body"));

  await expect(store.createGoal({
    draft: goalDraft("missing", HASH2),
    artifacts: [{ kind: "ci_log", sha256: "e".repeat(64) }],
  }, { max_active: 3 })).rejects.toBeInstanceOf(InvalidEvent);
  await expect(store.createGoal({
    draft: {
      ...goalDraft("bad", "ef".repeat(32)),
      payload: { ...received("bad", "ef".repeat(32)), evidence: [`artifact:${"f".repeat(64)}`] },
    },
    artifacts: [{ kind: "ci_log", sha256: ref.sha256 }],
  }, { max_active: 3 })).rejects.toBeInstanceOf(InvalidEvent);

  time.advance(11 * 60 * 1000);
  const kept = await store.putBlob(text("k".repeat(40)));
  const extra = await store.putBlob(text("e".repeat(40)));
  expect(extra.bytes).toBeGreaterThan(0);
  expect(await store.getArtifact(goalId, ref.sha256)).toEqual(text("evidence-body"));
  expect(kept.sha256).not.toBe(old.sha256);

  const secretGoal = await store.createGoal({
    draft: goalDraft("sec", "12".repeat(32), "root:goal.received", `see ${SECRET}`),
  }, { max_active: 5 });
  expect(JSON.stringify(secretGoal.events[0]?.["payload"])).toContain("[REDACTED:known_secret]");
  expect(JSON.stringify(secretGoal.events[0]?.["payload"])).not.toContain(SECRET);

  const stopped = await store.createGoal({
    draft: goalDraft("stop", "34".repeat(32)),
    stopped_draft: {},
  }, { max_active: 8 });
  expect(stopped.events.map((event) => event["type"])).toEqual(["goal.received", "goal.stopped"]);
  expect(stopped.events[1]?.["actor"]).toBe("host");
  expect(stopped.events[1]?.["causation_id"]).toBe(stopped.events[0]?.["id"]);
  expect(stopped.events[1]?.["payload"]).toMatchObject({
    reason: "sandbox_unavailable",
    summary: "container sandbox required for untrusted target",
    side_effects: [],
  });
  expect(stopped.goal["needs_turn"]).toBe(false);
  expect(await store.listGoalsToAdvance("h1", 20)).not.toContain(stopped.goal["goal_id"]);
  const replay = await store.createGoal({
    draft: goalDraft("stop", "34".repeat(32)),
    stopped_draft: {},
  }, { max_active: 8 });
  expect(replay.created).toBe(false);
  expect(replay.events).toHaveLength(2);
});

it("C2-PORT-01 readSnapshot stays stable and goal_events fires on the same store", async () => {
  const store = await open({ clock: clock() });
  let rings = 0;
  const unsubscribe = await store.subscribe("goal_events", () => {
    rings += 1;
  });
  const goalId = (await store.createGoal({ draft: goalDraft("k", HASH) }, { max_active: 2 })).goal["goal_id"] as string;
  expect(rings).toBe(1);
  const snap = await store.readSnapshot(goalId);
  const lease = await leaseOf(store, goalId);
  await store.withGoalTx(goalId, lease, (tx) => tx.appendEvents([taskDraft("later")]));
  expect(snap?.events).toHaveLength(1);
  expect((await store.readSnapshot(goalId))?.events).toHaveLength(2);
  unsubscribe();
  await store.dispose();
  await store.start();
  expect((await store.getGoal(goalId))?.["last_seq"]).toBe(2);
});
