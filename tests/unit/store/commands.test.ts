// Developer tests for leases, timers, claims, and emergency writes (portable D6).
// Postgres, requestKill, and takeOverForKill are not started here.
import { expect, it } from "vitest";
import { importAllOrFail } from "../../helpers/importOrFail.js";

const TASK = "t_01JD00000000000000000000T1";
const TASK2 = "t_01JD00000000000000000000T2";
const TASK3 = "t_01JD00000000000000000000T3";
const TASK4 = "t_01JD00000000000000000000T4";
const TASK5 = "t_01JD00000000000000000000T5";
const TASK6 = "t_01JD00000000000000000000T6";
const CAUSE = "e_01JD00000000000000000000C1";
const HASH = "ab".repeat(32);
const HASH2 = "cd".repeat(32);
const TREE_A = "a".repeat(40);
const TREE_B = "b".repeat(40);
const SECRET = "SyntheticSecretValue";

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

function received(ref: string, requestHash: string): Record<string, unknown> {
  return {
    source: "api",
    external_ref: ref,
    trigger: "manual",
    objective: "fix the fixture",
    target: {
      kind: "local-fixture", origin: "fixture", fixture: "demo", scenario: null,
      base_commit: "a".repeat(40), allowed_scope: ["src/**"], manifest_sha256: null,
    },
    acceptance: { command_id: "test", argv_sha256: HASH },
    budget: { max_tokens: 100, max_agent_turns: 2, max_worker_runs: 2, max_wall_clock_s: 60 },
    limits_snapshot: limits(),
    worker_kind: "mock",
    sandbox_kind: "worktree",
    flags_snapshot: {
      "worker.real": false, "sandbox.container": false, "review.llm": false,
      "trigger.github": false, "workflow.large": false, "telemetry.otlp": false,
    },
    evidence: [],
    mock_output: null,
    request_hash: requestHash,
  };
}

function goalDraft(ref: string, requestHash: string) {
  return {
    type: "goal.received", v: 1, actor: "trigger", task_id: null, causation_id: null,
    idem_key: "root:goal.received", payload: received(ref, requestHash),
  };
}

function taskDraft(idem: string, task = TASK) {
  return {
    type: "task.created", v: 1, actor: "host", task_id: task, causation_id: CAUSE, idem_key: idem,
    payload: {
      task_id: task, role: "worker", step_id: "s1", plan_version: 1, executor: "mock",
      objective: "do the task", scope_globs: ["src/**"], attempt: 1, retry_of: null,
      workspace_ref: "ws/demo", base: { kind: "fixture", commit: "a".repeat(40) },
    },
  };
}

function startPayload(task = TASK, objective = "do the task") {
  return {
    task_id: task, attempt: 1, executor: "mock", sandbox: "worktree", workspace_ref: "ws/demo",
    base: { kind: "fixture", commit: "a".repeat(40) }, objective, scope_globs: ["src/**"],
    acceptance: { command_id: "test", argv_sha256: HASH }, evidence: [], mock_output: null,
  };
}

function outputDraft(idem: string, cause: string, actor = "worker:mock") {
  return {
    type: "worker.output", v: 1, actor, task_id: TASK, causation_id: cause, idem_key: idem,
    payload: { task_id: TASK, line_no: 1, stream: "stdout", text: "editing src/cart.ts", truncated: false, tool_signature: null },
  };
}

function progressDraft(outbox: string, cause: string, sample: number, tree: string, changed: number) {
  return {
    type: "worker.progress", v: 1, actor: "host", task_id: TASK, causation_id: cause,
    idem_key: `worker.progress:${outbox}:${sample}`,
    payload: { task_id: TASK, outbox_id: outbox, sample_seq: sample, tree_hash: tree, changed_files: changed },
  };
}

function exitedDraft(outbox: string, cause: string, reason = "crashed") {
  return {
    type: "worker.exited", v: 1, actor: "host", task_id: TASK, causation_id: cause,
    idem_key: `${outbox}:worker.exited`,
    payload: { task_id: TASK, outbox_id: outbox, exit_code: null, signal: null, reason, duration_ms: 0, detail: "" },
  };
}

async function api() {
  return importAllOrFail<Record<string, unknown>>("src/infra/store/index.ts", [
    "EventStoreFactory", "LeaseLost", "IdempotencyConflict", "GoalTerminal", "EntryNotAllowed",
    "StaleClaim", "InvalidEvent", "StoreUnavailable", "CursorRegression",
  ]);
}

interface Claim {
  outbox_id: string;
  kind: string;
  task_id: string;
  claim_token: string;
  state: string;
  attempts: number;
  idem_key: string;
}

interface Store {
  start(): Promise<void>;
  createGoal(input: { draft: Record<string, unknown> }, limits: { max_active: number }): Promise<{ goal: Record<string, unknown>; events: readonly Record<string, unknown>[] }>;
  withGoalTx<T>(goal_id: string, lease: { holder: string; epoch: number }, fn: (tx: Tx) => T | Promise<T>): Promise<T>;
  withEmergencyTx<T>(goal_id: string, lease: { holder: string; epoch: number }, fn: (tx: Emergency) => T | Promise<T>): Promise<T>;
  acquireLease(goal_id: string, holder: string, ttl_ms: number): Promise<{ epoch: number } | null>;
  renewLease(goal_id: string, holder: string, epoch: number, ttl_ms: number): Promise<boolean>;
  releaseLease(goal_id: string, holder: string, epoch: number): Promise<boolean>;
  revokeLease(goal_id: string, holder: string, epoch: number): Promise<{ epoch: number }>;
  recordHeartbeat(host_id: string): Promise<void>;
  schedulerAlive(window_s: number): Promise<boolean>;
  readEvents(goal_id: string, after_seq: number, limit: number): Promise<readonly Record<string, unknown>[]>;
  listGoalsToAdvance(holder: string, limit: number): Promise<string[]>;
  claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }): Promise<Claim[]>;
  beginSpawn(outbox_id: string, token: string): Promise<{ ok: boolean; already?: boolean; reason?: string }>;
  appendCommandEvents(outbox_id: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<Array<Record<string, unknown> & { duplicate: boolean }>>;
  completeCommand(outbox_id: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<{ ok: boolean; replayed?: boolean; reason?: string }>;
  failCommand(outbox_id: string, token: string, failure: { retry_in_ms: number; error: string } | { dead: { error_code: string; error: string } }): Promise<{ ok: boolean; state?: string; replayed?: boolean; reason?: string }>;
  getCommand(outbox_id: string): Promise<Record<string, unknown> | null>;
  findCommandByIdemKey(idem_key: string): Promise<Record<string, unknown> | null>;
  noteDelivery(goal_id: string, lease: { holder: string; epoch: number }, consumer: string, goal_seq: number): Promise<{ count: number; consumed: boolean }>;
  countRecentEvents(goal_id: string, window_s: number, query: { exclude_types: readonly string[] }): Promise<{ count: number }>;
  getArtifact(goal_id: string, sha256: string): Promise<Uint8Array | null>;
  assertCommandLive(outbox_id: string, token: string): Promise<{ live: boolean; kill_requested: boolean; goal_terminal: boolean; stop_requested: boolean }>;
}

interface Tx {
  appendEvents(drafts: readonly Record<string, unknown>[]): Promise<unknown>;
  updateGoalProjection(patch: Record<string, unknown>): Promise<void>;
  enqueueCommand(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<{ outbox_id: string; duplicate: boolean; rearmed: boolean }>;
  scheduleTimer(timer: { key: string; due_in_ms: number; purpose: string; ref: string }): Promise<{ generation: number }>;
  cancelTimer(key: string): Promise<void>;
  dueTimers(): Promise<readonly Record<string, unknown>[]>;
  markTimerFired(key: string, generation: number): Promise<void>;
  advanceCursor(consumer: string, seq: number): Promise<void>;
  now(): Promise<string>;
}

interface Emergency extends Tx {
  deadLetter(consumer: string, goal_seq: number, detector: string): Promise<void>;
}

async function open(config: Record<string, unknown> = {}, hooks?: Record<string, unknown>) {
  const { EventStoreFactory } = await api();
  const factory = EventStoreFactory as { create(kind: string, config: unknown, options?: unknown): Store };
  const store = factory.create("fake", config, hooks === undefined ? undefined : { hooks });
  await store.start();
  return store;
}

async function goalOf(store: Store, ref: string, hash: string) {
  const created = await store.createGoal({ draft: goalDraft(ref, hash) }, { max_active: 8 });
  const goalId = created.goal["goal_id"] as string;
  const cause = created.events[0]?.["id"];
  if (typeof cause !== "string") throw new Error("goal.received id missing");
  const lease = await store.acquireLease(goalId, "h1", 60_000);
  if (lease === null) throw new Error("lease was not granted");
  return { goalId, cause, lease: { holder: "h1", epoch: lease.epoch } };
}

async function enqueue(store: Store, goalId: string, lease: { holder: string; epoch: number }, task: string, kind = "start_worker") {
  let outbox = "";
  await store.withGoalTx(goalId, lease, async (tx) => {
    const queued = await tx.enqueueCommand({
      kind,
      task_id: task,
      payload: kind === "stop_worker"
        ? { task_id: task, reason: "stop", grace_ms: 5000 }
        : startPayload(task),
      idem_key: `${kind}:${task}`,
    });
    outbox = queued.outbox_id;
  });
  return outbox;
}

it("C2-LEASE-02 a lease that expires inside the transaction is lost", async () => {
  const { LeaseLost } = await api();
  const time = clock();
  const store = await open({ clock: time }, { beforeFenceCheck: () => time.advance(200) });
  const { goalId } = await goalOf(store, "k", HASH);
  const short = await store.acquireLease(goalId, "h1", 100);
  if (short === null) throw new Error("lease was not granted");
  await expect(store.withGoalTx(goalId, { holder: "h1", epoch: short.epoch }, (tx) => tx.appendEvents([taskDraft("late")]))).rejects.toBeInstanceOf(LeaseLost);
  expect(await store.readEvents(goalId, 0, 20)).toHaveLength(1);
});

it("C2-LEASE-03 revoke returns without waiting, and a stale epoch does not move", async () => {
  const { LeaseLost } = await api();
  const store = await open({ clock: clock() });
  const { goalId, lease } = await goalOf(store, "k", HASH);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const running = store.withGoalTx(goalId, lease, async (tx) => {
    await tx.appendEvents([taskDraft("hold")]);
    await gate;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const started = Date.now();
  const revoked = await store.revokeLease(goalId, "h1", lease.epoch);
  expect(Date.now() - started).toBeLessThan(100);
  expect(revoked.epoch).toBe(lease.epoch + 1);
  await expect(store.revokeLease(goalId, "h1", lease.epoch)).rejects.toBeInstanceOf(LeaseLost);
  release();
  await expect(running).rejects.toBeInstanceOf(LeaseLost);
  expect(await store.readEvents(goalId, 0, 20)).toHaveLength(1);
  const next = await store.acquireLease(goalId, "h2", 60_000);
  expect(next?.epoch).toBe(lease.epoch + 2);
});

it("C2-LEASE-04 renew, release, and heartbeat use the injected clock", async () => {
  const time = clock();
  const store = await open({ clock: time });
  const { goalId, lease } = await goalOf(store, "k", HASH);
  expect(await store.renewLease(goalId, "h1", lease.epoch, 60_000)).toBe(true);
  expect(await store.schedulerAlive(30)).toBe(true);
  expect(await store.releaseLease(goalId, "h1", lease.epoch)).toBe(true);
  expect(await store.renewLease(goalId, "h1", lease.epoch, 60_000)).toBe(false);
  const taken = await store.acquireLease(goalId, "h2", 1000);
  expect(taken).not.toBeNull();
  expect(await store.releaseLease(goalId, "h1", lease.epoch)).toBe(false);
  await store.recordHeartbeat("h1");
  expect(await store.schedulerAlive(30)).toBe(true);
  time.advance(1500);
  expect(await store.schedulerAlive(1)).toBe(false);
});

it("C2-TIMER-01 cancel, fire, and re-arm stay on one generation", async () => {
  const time = clock();
  const store = await open({ clock: time });
  const { goalId, lease } = await goalOf(store, "k", HASH);
  const other = await goalOf(store, "b", HASH2);
  await store.withGoalTx(goalId, lease, async (tx) => {
    expect((await tx.scheduleTimer({ key: "goal:wallclock", due_in_ms: 10_000, purpose: "goal_wallclock", ref: goalId })).generation).toBe(1);
    await tx.scheduleTimer({ key: "goal:wallclock", due_in_ms: 100, purpose: "goal_wallclock", ref: goalId });
  });
  time.advance(150);
  const still = await store.withGoalTx(goalId, lease, (tx) => tx.dueTimers());
  expect(still).toHaveLength(0);
  await store.withGoalTx(goalId, lease, async (tx) => {
    await tx.scheduleTimer({ key: "soon", due_in_ms: 200, purpose: "goal_wallclock", ref: goalId });
    await tx.cancelTimer("soon");
  });
  time.advance(300);
  expect(await store.withGoalTx(goalId, lease, (tx) => tx.dueTimers())).toHaveLength(0);
  await store.withGoalTx(other.goalId, other.lease, (tx) => tx.scheduleTimer({ key: "goal:wallclock", due_in_ms: 100, purpose: "goal_wallclock", ref: other.goalId }));
  time.advance(100);
  const due = await store.withGoalTx(other.goalId, other.lease, async (tx) => {
    const rows = await tx.dueTimers();
    await tx.markTimerFired("goal:wallclock", 1);
    return rows;
  });
  expect(due.map((row) => row["generation"])).toEqual([1]);
  expect(await store.withGoalTx(other.goalId, other.lease, (tx) => tx.dueTimers())).toHaveLength(0);
  await store.withGoalTx(other.goalId, other.lease, async (tx) => {
    expect((await tx.scheduleTimer({ key: "goal:wallclock", due_in_ms: 100, purpose: "goal_wallclock", ref: other.goalId })).generation).toBe(2);
  });
  await store.withGoalTx(other.goalId, other.lease, (tx) => tx.markTimerFired("goal:wallclock", 1));
  time.advance(100);
  const again = await store.withGoalTx(other.goalId, other.lease, (tx) => tx.dueTimers());
  expect(again.map((row) => row["generation"])).toEqual([2]);
});

it("C2-CMD-01 stop is claimed first and a goal lock does not block the claim", async () => {
  const store = await open({ clock: clock() });
  const { goalId, lease } = await goalOf(store, "k", HASH);
  await store.withGoalTx(goalId, lease, async (tx) => {
    await tx.enqueueCommand({ kind: "start_worker", task_id: TASK, payload: startPayload(), idem_key: `start_worker:${TASK}` });
    await tx.enqueueCommand({ kind: "start_worker", task_id: TASK2, payload: startPayload(TASK2), idem_key: `start_worker:${TASK2}` });
    await tx.enqueueCommand({ kind: "stop_worker", task_id: TASK, payload: { task_id: TASK, reason: "stop", grace_ms: 5000 }, idem_key: `stop_worker:${TASK}` });
  });
  const first = await store.claimCommands({ holder: "h2", kinds: ["start_worker", "stop_worker"], limit: 1, lease_ms: 1000 });
  expect(first.map((row) => row.kind)).toEqual(["stop_worker"]);
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const hanging = store.withGoalTx(goalId, lease, async (tx) => {
    await tx.appendEvents([taskDraft("hold")]);
    await gate;
  });
  await new Promise((resolve) => setTimeout(resolve, 20));
  const started = Date.now();
  const live = await store.assertCommandLive(first[0]!.outbox_id, first[0]!.claim_token);
  expect(live.live).toBe(true);
  expect(Date.now() - started).toBeLessThan(100);
  release();
  await hanging;
  const time = clock();
  const later = await open({ clock: time });
  const seeded = await goalOf(later, "k2", HASH);
  await enqueue(later, seeded.goalId, seeded.lease, TASK);
  const claimed = await later.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 200 });
  time.advance(300);
  const reclaimed = await later.claimCommands({ holder: "b", kinds: ["start_worker"], limit: 1, lease_ms: 1000 });
  expect(reclaimed[0]?.attempts).toBe(2);
  expect(reclaimed[0]?.claim_token).not.toBe(claimed[0]?.claim_token);
  expect(reclaimed[0]?.outbox_id).toBe(claimed[0]?.outbox_id);
});

it("C2-CMD-04 one bulkhead slot is held until worker.exited", async () => {
  let entered = 0;
  let release: () => void = () => undefined;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const store = await open({ clock: clock(), max_running_start_worker: 1 }, {
    afterBulkheadCount: async () => {
      entered += 1;
      if (entered === 1) await gate;
    },
  });
  const { goalId, cause, lease } = await goalOf(store, "k", HASH);
  await enqueue(store, goalId, lease, TASK);
  await enqueue(store, goalId, lease, TASK2);
  const left = store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 5, lease_ms: 60_000 });
  const right = store.claimCommands({ holder: "b", kinds: ["start_worker"], limit: 5, lease_ms: 60_000 });
  await new Promise((resolve) => setTimeout(resolve, 30));
  expect(entered).toBe(1);
  release();
  const claimed = (await Promise.all([left, right])).flat();
  expect(claimed).toHaveLength(1);
  const held = claimed[0]!;
  await expect(store.completeCommand(held.outbox_id, held.claim_token, [])).rejects.toMatchObject({ name: "InvalidEvent", errors: [{ code: "exit_required" }] });
  expect((await store.getCommand(held.outbox_id))?.["state"]).toBe("running");
  const done = await store.completeCommand(held.outbox_id, held.claim_token, [exitedDraft(held.outbox_id, cause, "exited")]);
  expect(done.ok).toBe(true);
  const next = await store.claimCommands({ holder: "c", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  expect(next).toHaveLength(1);
  expect(next[0]?.outbox_id).not.toBe(held.outbox_id);
});

it("C2-CMD-05 traceless death and sandbox_unavailable both write worker.exited", async () => {
  const { InvalidEvent } = await api();
  const time = clock();
  const store = await open({ clock: time, max_running_start_worker: 1, knownSecrets: [SECRET] });
  const { goalId, lease } = await goalOf(store, "k", HASH);
  await enqueue(store, goalId, lease, TASK);
  let dead = false;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const [claimed] = await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 1000 });
    if (claimed === undefined) throw new Error("claim missing");
    const result = await store.failCommand(claimed.outbox_id, claimed.claim_token, { retry_in_ms: 10, error: `spawn failed: ${SECRET}` });
    if (attempt < 3) {
      expect(result).toMatchObject({ ok: true, state: "pending" });
      time.advance(10);
    } else {
      expect(result).toMatchObject({ ok: true, state: "dead" });
      dead = true;
    }
  }
  expect(dead).toBe(true);
  const events = await store.readEvents(goalId, 0, 20);
  expect(events.filter((event) => event["type"] === "outbox.dead")).toHaveLength(1);
  expect(events.filter((event) => event["type"] === "worker.exited")).toHaveLength(1);
  expect(JSON.stringify(events)).toContain("[REDACTED:known_secret]");
  expect(JSON.stringify(events)).not.toContain(SECRET);
  expect(await store.findCommandByIdemKey(`stop_worker:${TASK}`)).toBeNull();

  const sand = await goalOf(store, "s", HASH2);
  await enqueue(store, sand.goalId, sand.lease, TASK3);
  const [box] = await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 1000 });
  if (box === undefined) throw new Error("sandbox claim missing");
  await store.failCommand(box.outbox_id, box.claim_token, { dead: { error_code: "sandbox_unavailable", error: "x" } });
  const sandEvents = await store.readEvents(sand.goalId, 0, 20);
  const deadEvent = sandEvents.find((event) => event["type"] === "outbox.dead");
  const exitEvent = sandEvents.find((event) => event["type"] === "worker.exited");
  expect(sandEvents.filter((event) => event["type"] === "outbox.dead")).toHaveLength(1);
  expect(sandEvents.filter((event) => event["type"] === "worker.exited")).toHaveLength(1);
  expect(deadEvent?.["payload"]).toMatchObject({ error_code: "sandbox_unavailable", outbox_id: box.outbox_id });
  expect(exitEvent?.["idem_key"]).toBe(`${box.outbox_id}:worker.exited`);
  expect(exitEvent?.["payload"]).toMatchObject({ reason: "crashed", exit_code: null, outbox_id: box.outbox_id });
  expect(Number(deadEvent?.["goal_seq"])).toBeLessThan(Number(exitEvent?.["goal_seq"]));
  expect(await store.beginSpawn(box.outbox_id, box.claim_token)).toMatchObject({ ok: false, reason: "not_live" });
  await enqueue(store, sand.goalId, sand.lease, TASK2);
  const [released] = await store.claimCommands({ holder: "b", kinds: ["start_worker"], limit: 1, lease_ms: 1000 });
  expect(released?.task_id).toBe(TASK2);
  if (released === undefined) throw new Error("slot still held");
  await store.failCommand(released.outbox_id, released.claim_token, { dead: { error_code: "executor_failed", error: "x" } });

  const intent = await goalOf(store, "i", "ef".repeat(32));
  await enqueue(store, intent.goalId, intent.lease, TASK4);
  const [live] = await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  if (live === undefined) throw new Error("intent claim missing");
  expect(await store.beginSpawn(live.outbox_id, live.claim_token)).toMatchObject({ ok: true });
  await expect(store.failCommand(live.outbox_id, live.claim_token, { dead: { error_code: "executor_failed", error: "x" } })).rejects.toBeInstanceOf(InvalidEvent);
  expect((await store.getCommand(live.outbox_id))?.["state"]).toBe("running");
  expect(await store.failCommand(live.outbox_id, live.claim_token, { retry_in_ms: 5000, error: "cleanup unconfirmed" })).toMatchObject({ ok: true, state: "pending" });
});

it("C2-CMD-02 the same token and parameters replay, and an old token is stale", async () => {
  const time = clock();
  const store = await open({ clock: time });
  const { goalId, cause, lease } = await goalOf(store, "k", HASH);
  await enqueue(store, goalId, lease, TASK);
  const [claimed] = await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 200 });
  if (claimed === undefined) throw new Error("claim missing");
  time.advance(300);
  expect(await store.completeCommand(claimed.outbox_id, claimed.claim_token, [exitedDraft(claimed.outbox_id, cause)])).toMatchObject({ ok: false, reason: "stale_claim" });
  const [fresh] = await store.claimCommands({ holder: "b", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  if (fresh === undefined) throw new Error("reclaim missing");
  const draft = exitedDraft(fresh.outbox_id, cause, "exited");
  expect(await store.completeCommand(fresh.outbox_id, fresh.claim_token, [draft])).toMatchObject({ ok: true });
  expect(await store.completeCommand(fresh.outbox_id, fresh.claim_token, [draft])).toMatchObject({ ok: true, replayed: true });
  expect((await store.readEvents(goalId, 0, 20)).filter((event) => event["type"] === "worker.exited")).toHaveLength(1);
  expect(await store.failCommand(fresh.outbox_id, fresh.claim_token, { retry_in_ms: 10, error: "x" })).toMatchObject({ ok: false, reason: "stale_claim" });
});

it("C2-CMD-09 beginSpawn records intent once and refuses budget, stop, and terminal", async () => {
  const store = await open({ clock: clock() });
  const { goalId, lease } = await goalOf(store, "k", HASH);
  await enqueue(store, goalId, lease, TASK);
  const [claimed] = await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  if (claimed === undefined) throw new Error("claim missing");
  const spawned = await store.beginSpawn(claimed.outbox_id, claimed.claim_token);
  expect(spawned).toMatchObject({ ok: true });
  const again = await store.beginSpawn(claimed.outbox_id, claimed.claim_token);
  expect(again).toMatchObject({ ok: true, already: true });
  expect((await store.getCommand(claimed.outbox_id))?.["spawn_intent_at"]).toBeTruthy();

  const blocked = await goalOf(store, "b", HASH2);
  await store.withGoalTx(blocked.goalId, blocked.lease, async (tx) => {
    await tx.enqueueCommand({ kind: "start_worker", task_id: TASK3, payload: startPayload(TASK3), idem_key: `start_worker:${TASK3}` });
    await tx.updateGoalProjection({ spent: { tokens: 0, agent_turns: 0, worker_runs: 2, wall_clock_s: 0 } });
  });
  const [over] = await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  if (over === undefined) throw new Error("budget claim missing");
  expect(await store.beginSpawn(over.outbox_id, over.claim_token)).toMatchObject({ ok: false, reason: "budget_exhausted" });
  const stopped = await goalOf(store, "s2", "56".repeat(32));
  await store.withGoalTx(stopped.goalId, stopped.lease, async (tx) => {
    await tx.enqueueCommand({ kind: "start_worker", task_id: TASK4, payload: startPayload(TASK4), idem_key: `start_worker:${TASK4}` });
    await tx.enqueueCommand({ kind: "stop_worker", task_id: TASK4, payload: { task_id: TASK4, reason: "stop", grace_ms: 5000 }, idem_key: `stop_worker:${TASK4}` });
  });
  const [blockedStart] = await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  if (blockedStart === undefined) throw new Error("stopped-task claim missing");
  expect(await store.beginSpawn(blockedStart.outbox_id, blockedStart.claim_token)).toMatchObject({ ok: false, reason: "stop_requested" });
  const stopOnly = await goalOf(store, "c", "12".repeat(32));
  await enqueue(store, stopOnly.goalId, stopOnly.lease, TASK5, "stop_worker");
  const [stop] = await store.claimCommands({ holder: "a", kinds: ["stop_worker"], limit: 1, lease_ms: 60_000 });
  if (stop === undefined) throw new Error("stop claim missing");
  expect(await store.beginSpawn(stop.outbox_id, stop.claim_token)).toMatchObject({ ok: false, reason: "wrong_kind" });
  await store.completeCommand(stop.outbox_id, stop.claim_token, []);
  const terminal = await goalOf(store, "d", "34".repeat(32));
  await enqueue(store, terminal.goalId, terminal.lease, TASK6);
  const [term] = await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  if (term === undefined) throw new Error("terminal claim missing");
  await store.withGoalTx(terminal.goalId, terminal.lease, async (tx) => {
    await tx.appendEvents([{
      type: "goal.stopped", v: 1, actor: "host", task_id: null, causation_id: terminal.cause, idem_key: "stop:now",
      payload: { reason: "internal_error", summary: "stop", side_effects: [] },
    }]);
    await tx.updateGoalProjection({ state: "stopped", stop_reason: "internal_error", needs_turn: false });
  });
  expect(await store.beginSpawn(term.outbox_id, term.claim_token)).toMatchObject({ ok: false, reason: "goal_terminal" });
});

it("C2-CMD-10 worker.progress follows tree_hash and a changed actor conflicts", async () => {
  const { IdempotencyConflict, InvalidEvent, StaleClaim } = await api();
  const store = await open({ clock: clock() });
  const { goalId, cause, lease } = await goalOf(store, "k", HASH);
  await enqueue(store, goalId, lease, TASK);
  const [claimed] = await store.claimCommands({ holder: "a", kinds: ["start_worker"], limit: 1, lease_ms: 60_000 });
  if (claimed === undefined) throw new Error("claim missing");
  const first = await store.appendCommandEvents(claimed.outbox_id, claimed.claim_token, [progressDraft(claimed.outbox_id, cause, 2, TREE_A, 1)]);
  expect(first[0]?.duplicate).toBe(false);
  const same = await store.appendCommandEvents(claimed.outbox_id, claimed.claim_token, [progressDraft(claimed.outbox_id, cause, 2, TREE_A, 9)]);
  expect(same[0]?.duplicate).toBe(true);
  expect(same[0]?.["goal_seq"]).toBe(first[0]?.["goal_seq"]);
  await expect(store.appendCommandEvents(claimed.outbox_id, claimed.claim_token, [progressDraft(claimed.outbox_id, cause, 2, TREE_B, 9)])).rejects.toBeInstanceOf(IdempotencyConflict);
  const third = await store.appendCommandEvents(claimed.outbox_id, claimed.claim_token, [progressDraft(claimed.outbox_id, cause, 3, TREE_A, 1)]);
  expect(third[0]?.duplicate).toBe(false);
  await expect(store.appendCommandEvents(claimed.outbox_id, claimed.claim_token, [{
    ...progressDraft(claimed.outbox_id, cause, 4, TREE_A, 1),
    idem_key: `worker.progress:${claimed.outbox_id}:9`,
  }])).rejects.toBeInstanceOf(InvalidEvent);
  await store.appendCommandEvents(claimed.outbox_id, claimed.claim_token, [outputDraft("out:1", cause)]);
  await expect(store.appendCommandEvents(claimed.outbox_id, claimed.claim_token, [outputDraft("out:1", cause, "worker:claude-code")])).rejects.toBeInstanceOf(IdempotencyConflict);
  await expect(store.appendCommandEvents(claimed.outbox_id, claimed.claim_token, [{
    ...outputDraft("out:2", cause),
    task_id: TASK2,
    payload: { task_id: TASK2, line_no: 1, stream: "stdout", text: "nope", truncated: false, tool_signature: null },
  }])).rejects.toBeInstanceOf(StaleClaim);
});

it("C2-GUARD-01 counts deliveries on their own and emergency writes commit together", async () => {
  const { EntryNotAllowed, LeaseLost, CursorRegression } = await api();
  const store = await open({ clock: clock() });
  const { goalId, cause, lease } = await goalOf(store, "k", HASH);
  expect(await store.noteDelivery(goalId, lease, "scheduler", 17)).toEqual({ count: 1, consumed: false });
  expect(await store.noteDelivery(goalId, lease, "scheduler", 17)).toEqual({ count: 2, consumed: false });
  expect(await store.noteDelivery(goalId, lease, "audit", 17)).toEqual({ count: 1, consumed: false });
  await store.withGoalTx(goalId, lease, (tx) => tx.advanceCursor("scheduler", 1));
  expect(await store.noteDelivery(goalId, lease, "scheduler", 1)).toEqual({ count: 0, consumed: true });
  await store.revokeLease(goalId, "h1", lease.epoch);
  await expect(store.noteDelivery(goalId, lease, "scheduler", 17)).rejects.toBeInstanceOf(LeaseLost);
  expect(await store.countRecentEvents(goalId, 60, { exclude_types: ["task.created"] })).toEqual({ count: 1 });

  const next = await store.acquireLease(goalId, "h2", 60_000);
  if (next === null) throw new Error("lease was not granted");
  const held = { holder: "h2", epoch: next.epoch };
  await expect(store.withEmergencyTx(goalId, held, (tx) => tx.advanceCursor("scheduler", 17))).rejects.toBeInstanceOf(CursorRegression);
  await store.withEmergencyTx(goalId, held, async (tx) => {
    await tx.deadLetter("scheduler", 1, "delivery_count");
    await tx.appendEvents([
      {
        type: "guard.escalated", v: 1, actor: "host", task_id: null, causation_id: cause, idem_key: "guard:stop",
        payload: { level: "stop", detector: "delivery_count", task_id: null, turn_id: null, observed: 3, threshold: 3, detail: "too many deliveries" },
      },
      {
        type: "goal.stopped", v: 1, actor: "host", task_id: null, causation_id: cause, idem_key: "stop:internal",
        payload: { reason: "internal_error", summary: "delivery count", side_effects: [] },
      },
    ]);
    await tx.updateGoalProjection({ state: "stopped", stop_reason: "internal_error", projection_source: "emergency" });
    await tx.advanceCursor("scheduler", 1);
  });
  const events = await store.readEvents(goalId, 0, 20);
  expect(events.map((event) => event["type"])).toEqual(["goal.received", "guard.escalated", "goal.stopped"]);
  await expect(store.withEmergencyTx(goalId, held, (tx) => tx.appendEvents([taskDraft("no")]))).rejects.toBeInstanceOf(EntryNotAllowed);
  expect(await store.readEvents(goalId, 0, 20)).toHaveLength(3);
});

it("C2-ART-02 a malformed sha is rejected before a lookup", async () => {
  const { InvalidEvent } = await api();
  const store = await open({ clock: clock() });
  const { goalId } = await goalOf(store, "k", HASH);
  await expect(store.getArtifact(goalId, "../../etc/passwd")).rejects.toBeInstanceOf(InvalidEvent);
  await expect(store.getArtifact(goalId, "A".repeat(64))).rejects.toBeInstanceOf(InvalidEvent);
  expect(await store.getArtifact(goalId, "a".repeat(64))).toBeNull();
});
