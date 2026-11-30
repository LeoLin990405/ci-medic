// R16: dual-Codex REWORK regressions R16-01..R16-06.
import { afterEach, expect, it, vi } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { emitTaskCreatedDraft, flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { GOAL, KILL, OUTBOX, TASK } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event } from "./r7-store.js";

const DB_NOW_MS = Date.parse("2026-11-28T12:00:00.000Z");

const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => {
  unhandled.push(reason);
});

afterEach(async () => {
  vi.useRealTimers();
  await flushTicks(8);
  expect(unhandled, "no unhandled promise rejection").toEqual([]);
});

const event = (goalSeq: number, type: string, payload: Record<string, unknown> = {}): R7Event => ({
  goal_seq: goalSeq,
  type,
  id: r7EventId(goalSeq),
  causation_id: goalSeq === 1 ? null : r7EventId(goalSeq - 1),
  payload,
});

const RECEIVED = event(1, "goal.received", {
  objective: "fix the off-by-one",
  budget: { max_tokens: 100_000, max_agent_turns: 4, max_worker_runs: 2, max_wall_clock_s: 600 },
  limits_snapshot: { turn_timeout_ms: 5_000, turn_token_reserve: 60_000 },
});

function stoppedDomain(store: ReturnType<typeof r7Store>) {
  return {
    EventStoreFactory: { create: () => store },
    Goal: {
      rehydrate(seen: R7Event[]) {
        const killed = seen.some((row) => row.type === "operator.kill");
        return killed ? { phase: "stopped", terminal: true } : { phase: "working" };
      },
    },
    step(state: unknown, seen: R7Event) {
      if (seen.type === "operator.kill") {
        return { state: { phase: "stopped", terminal: true, stop_reason: "kill_switch" }, effects: [{ effect: "emit", type: "goal.stopped", draft: { reason: "kill_switch" } }] };
      }
      return { state, effects: [] };
    },
    projection(state: unknown) {
      const row = typeof state === "object" && state !== null ? (state as { phase?: string; stop_reason?: string }) : {};
      if (row.phase === "stopped") return { state: "stopped", stop_reason: row.stop_reason ?? "kill_switch", needs_turn: false };
      return { state: "working", needs_turn: false };
    },
    emergencyStop() {
      return [];
    },
    Policy: { check() { return { allow: true }; } },
    AgentRuntime: { async runTurn() { return {}; } },
    ContextBuilder: { build() { return { prompt_version: "p7", system: "s", user: "u" }; } },
  };
}

function withLockedLastSeq(store: ReturnType<typeof r7Store>) {
  const base = store;
  return {
    ...base,
    withGoalTx(
      goal: string,
      lease: { holder: string; epoch: number },
      run: (tx: unknown) => unknown,
      signal?: AbortSignal,
    ) {
      return base.withGoalTx(goal, lease, async (tx) => {
        const row = tx as { readGoal?: () => Promise<unknown> };
        const wrapped = {
          ...tx,
          async readGoal() {
            const goalRow = await row.readGoal?.();
            const last = base.state.events.reduce((max, rowEv) => Math.max(max, rowEv.goal_seq), 0);
            return typeof goalRow === "object" && goalRow !== null ? { ...goalRow as object, last_seq: last } : { last_seq: last };
          },
        };
        return run(wrapped);
      }, signal);
    },
  };
}

// R16-01: frozen listKillPending shape without lease_holder; blocked acquire -> takeOverForKill + advance.
it("R16-01 pollKillSlot takeOverForKill when acquireLease would fail with frozen goal row", async () => {
  const { pollKillSlot } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["pollKillSlot"]);
  const taken: unknown[] = [];
  const advanced: unknown[] = [];
  await pollKillSlot({
    holder: "host-r16",
    listKillPending: () => [{ goal_id: GOAL, kill_id: KILL }],
    takeOverForKill(goalId: string, killId: string, taker: string) {
      taken.push({ goalId, killId, taker });
      return { epoch: 11 };
    },
    advance(goalId: string, epoch?: number, killId?: string) {
      if (epoch === undefined) {
        throw Object.assign(new Error("lease lost"), { code: "LeaseLost" });
      }
      advanced.push({ goalId, epoch, killId });
    },
  });
  expect(taken).toEqual([{ goalId: GOAL, killId: KILL, taker: "host-r16" }]);
  expect(advanced).toEqual([{ goalId: GOAL, epoch: 11, killId: KILL }]);
});

it("R16-01b advanceLive forKill takeOverForKill when ensureLease returns undefined", async () => {
  const store = r7Store({
    events: [RECEIVED, event(2, "operator.kill", { scope: "goal", kill_id: KILL })],
    cursor: 0,
    goal: { kill_requested: true },
    killPending: [{ goal_id: GOAL, kill_id: KILL }],
    leaseHeldBy: { [GOAL]: "stalled-host" },
    takeoverEpoch: 11,
  });
  const domain = stoppedDomain(store);
  const { buildLiveHostPorts } = await importAllOrFail("src/orchestration/application/live-host-ports.ts", ["buildLiveHostPorts"]);
  const ports = buildLiveHostPorts(
    {
      store,
      executors: wireTestRegistry(),
      faults: { hit() {}, async pause() {} },
      machine: {
        rehydrate: domain.Goal.rehydrate,
        step: domain.step,
        projection: domain.projection,
        emergencyStop: domain.emergencyStop,
      },
      policy: domain.Policy,
      runtime: domain.AgentRuntime,
      contextBuilder: domain.ContextBuilder,
      holder: "host-r16",
      timeScale: 1,
    },
    { wake: () => undefined, unsubs: [] },
  );
  await ports.advance(GOAL, undefined, KILL);
  await flushTicks(20);
  expect(store.calls.takeOvers.length).toBeGreaterThanOrEqual(1);
});

// R16-02a: epoch-1 cutoff must not abort held epoch-2 lease holder state.
it("R16-02a epoch 1 cutoff does not clear epoch 2 from held map", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const nowMs = { now: 4_000_000 };
  const base = r7Store({
    events: [RECEIVED],
    cursor: 0,
  });
  const store = {
    ...base,
    async renewLease(goal: string, holder: string, epoch: number) {
      if (epoch === 1) throw Object.assign(new Error("pg down"), { code: "StoreUnavailable" });
      return base.renewLease(goal, holder, epoch);
    },
  };
  const domain = stoppedDomain(store);
  const { buildLiveHostPorts } = await importAllOrFail("src/orchestration/application/live-host-ports.ts", ["buildLiveHostPorts"]);
  const ports = buildLiveHostPorts(
    {
      store,
      executors: wireTestRegistry(),
      faults: { hit() {}, async pause() {} },
      machine: {
        rehydrate: domain.Goal.rehydrate,
        step: domain.step,
        projection: domain.projection,
        emergencyStop: domain.emergencyStop,
      },
      policy: domain.Policy,
      runtime: domain.AgentRuntime,
      contextBuilder: domain.ContextBuilder,
      holder: "host-r16",
      nowMs: () => nowMs.now,
      timeScale: 1,
    },
    { wake: () => undefined, unsubs: [] },
  );
  await store.acquireLease(GOAL, "host-r16");
  ports.renewLease(GOAL);
  await flushTicks(2);
  nowMs.now += 1_050;
  await vi.advanceTimersByTimeAsync(1_050);
  await store.takeOverForKill(GOAL, KILL, "host-r16");
  ports.renewLease(GOAL);
  await flushTicks(4);
  const lease = store.leaseOf(GOAL);
  expect(lease).toBeGreaterThanOrEqual(2);
});

// R16-02b: after renew cutoff, dead epoch cannot commit scheduler batches.
it("R16-02b dead epoch cannot commit batches after renew cutoff", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const nowMs = { now: 5_000_000 };
  const base = r7Store({
    events: [RECEIVED, event(2, "task.evidence", { scope_ok: true, task_id: TASK })],
    cursor: 0,
    strictDrafts: true,
  });
  const store = {
    ...base,
    async renewLease() {
      throw Object.assign(new Error("pg down"), { code: "StoreUnavailable" });
    },
  };
  const domain = advanceDomain(store);
  const { buildLiveHostPorts } = await importAllOrFail("src/orchestration/application/live-host-ports.ts", ["buildLiveHostPorts"]);
  const ports = buildLiveHostPorts(
    {
      store,
      executors: wireTestRegistry(),
      faults: { hit() {}, async pause() {} },
      machine: {
        rehydrate: domain.Goal.rehydrate,
        step: domain.step,
        projection: domain.projection,
        emergencyStop: domain.emergencyStop,
      },
      policy: domain.Policy,
      runtime: domain.AgentRuntime,
      contextBuilder: domain.ContextBuilder,
      holder: "host-r16b",
      nowMs: () => nowMs.now,
      timeScale: 1,
    },
    { wake: () => undefined, unsubs: [] },
  );
  await store.acquireLease(GOAL, "host-r16b");
  void ports.advanceGoal(GOAL);
  await flushTicks(6);
  ports.renewLease(GOAL);
  nowMs.now += 1_200;
  await vi.advanceTimersByTimeAsync(1_200);
  await flushTicks(8);
  const epoch1AfterCutoff = base.calls.withGoalTx.filter((call) => call.lease.epoch === 1).length;
  expect(epoch1AfterCutoff).toBe(0);
});

function advanceDomain(store: ReturnType<typeof r7Store>) {
  return {
    Goal: {
      rehydrate(seen: R7Event[]) {
        return { seen: seen.length };
      },
    },
    step(state: unknown, seen: R7Event) {
      if (seen.type === "task.evidence" && (seen.payload as { scope_ok?: boolean }).scope_ok === true) {
        return {
          state,
          effects: [
            { effect: "emit", type: "task.created", draft: emitTaskCreatedDraft(TASK, "worker") },
            { effect: "enqueue", kind: "start_worker", task_id: TASK, idem_key: "start:1" },
          ],
        };
      }
      if (seen.type === "timer.fired") {
        return {
          state,
          effects: [{ effect: "enqueue", kind: "stop_worker", task_id: TASK, idem_key: "stop:1" }],
        };
      }
      return { state, effects: [] };
    },
    projection(state: unknown) {
      return typeof state === "object" && state !== null ? state : { state: "working" };
    },
    emergencyStop() {
      return [];
    },
  };
}

// R16-03a: concurrent worker.output between noteDelivery and lock -> partial batch, no CursorGap.
it("R16-03a in-lock tail suffix forces partial batch without CursorGap rollbacks", async () => {
  const { advanceGoal } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["advanceGoal"]);
  const { createFrozenAdvanceStore } = await importAllOrFail(
    "src/orchestration/application/frozen-store-bridge.ts",
    ["createFrozenAdvanceStore"],
  );
  const tail = event(6, "worker.output", { task_id: TASK });
  let noteCalls = 0;
  const base = r7Store({
    events: [RECEIVED, event(2, "task.evidence", { scope_ok: true, task_id: TASK }), event(3, "worker.output", { task_id: TASK }), event(4, "worker.output", { task_id: TASK }), event(5, "worker.output", { task_id: TASK })],
    cursor: 0,
    strictDrafts: true,
    async onNoteDelivery() {
      noteCalls += 1;
      if (noteCalls === 5) base.commitEvents([tail]);
    },
  });
  const store = withLockedLastSeq(base);
  const lease = await store.acquireLease(GOAL, "host-r16");
  const adapter = createFrozenAdvanceStore(store, { holder: "host-r16", epoch: lease.epoch });
  const domain = advanceDomain(store);
  const logs: string[] = [];
  const result = await advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 5, kill_requested: false },
    { ...adapter, log: (line: string) => logs.push(line) },
    {
      rehydrate: domain.Goal.rehydrate,
      project: domain.projection,
      step: domain.step,
    },
  );
  const tailSeq = base.state.events.reduce((max, row) => Math.max(max, row.goal_seq), 0);
  const caughtUp = tailSeq > result.cursor
    ? await advanceGoal(
      { goal_id: GOAL, cursor: result.cursor, last_seq: tailSeq, kill_requested: false },
      { ...adapter, log: (line: string) => logs.push(line) },
      {
        rehydrate: domain.Goal.rehydrate,
        project: domain.projection,
        step: domain.step,
      },
    )
    : result;
  expect(noteCalls).toBeGreaterThan(0);
  expect(logs.some((line) => line.includes("CursorGap"))).toBe(false);
  expect(caughtUp.cursor).toBeGreaterThanOrEqual(5);
  const types = base.state.events.map((row) => row.type);
  expect(types).toContain("task.created");
  expect(types).toContain("outbox.enqueued");
});

// R16-03b: worker.exited before lock must not be skipped when folding outbox.enqueued.
it("R16-03b foldOutboxEnqueued rejects cursor gap when worker.exited landed before lock", async () => {
  const { advanceGoal } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["advanceGoal"]);
  const { createFrozenAdvanceStore } = await importAllOrFail(
    "src/orchestration/application/frozen-store-bridge.ts",
    ["createFrozenAdvanceStore"],
  );
  const exited = event(3, "worker.exited", { task_id: TASK, outbox_id: OUTBOX, reason: "exited", exit_code: 0, signal: null, duration_ms: 1, detail: "" });
  let noteCalls = 0;
  const base = r7Store({
    events: [RECEIVED, event(2, "task.evidence", { scope_ok: true, task_id: TASK })],
    cursor: 0,
    strictDrafts: true,
    onNoteDelivery: () => {
      noteCalls += 1;
      if (noteCalls === 2) base.commitEvents([exited]);
    },
  });
  const store = withLockedLastSeq(base);
  const lease = await store.acquireLease(GOAL, "host-r16");
  const adapter = createFrozenAdvanceStore(store, { holder: "host-r16", epoch: lease.epoch });
  const stepped: number[] = [];
  const domain = {
    Goal: { rehydrate(seen: R7Event[]) { return { n: seen.length }; } },
    step(state: unknown, seen: R7Event) {
      if (seen.type === "task.evidence") {
        return {
          state,
          effects: [{ effect: "enqueue", kind: "run_review", task_id: TASK, idem_key: "run:1" }],
        };
      }
      return { state, effects: [] };
    },
    projection() { return { state: "working" }; },
    emergencyStop() { return []; },
  };
  const batch1 = await advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 2, kill_requested: false },
    adapter,
    {
      rehydrate: domain.Goal.rehydrate,
      project: domain.projection,
      step(s: unknown, e: R7Event) {
        stepped.push(e.goal_seq);
        return domain.step(s, e);
      },
    },
  );
  const tailSeq = base.state.events.reduce((max, row) => Math.max(max, row.goal_seq), 0);
  const batch2 = await advanceGoal(
    { goal_id: GOAL, cursor: batch1.cursor, last_seq: tailSeq, kill_requested: false },
    adapter,
    {
      rehydrate: domain.Goal.rehydrate,
      project: domain.projection,
      step(s: unknown, e: R7Event) {
        stepped.push(e.goal_seq);
        return domain.step(s, e);
      },
    },
  );
  expect(stepped).toEqual([1, 2, 3, 4]);
  expect(batch2.cursor).toBe(4);
  expect(base.state.events.some((row) => row.type === "worker.exited")).toBe(true);
  expect(base.state.events.some((row) => row.type === "outbox.enqueued")).toBe(true);
});

// R16-04: timer.fired stop_worker must append outbox.enqueued in the same tx.
it("R16-04 timer.fired stop_worker enqueues outbox.enqueued with cursor commit", async () => {
  const { advanceGoal } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["advanceGoal"]);
  const { createFrozenAdvanceStore } = await importAllOrFail(
    "src/orchestration/application/frozen-store-bridge.ts",
    ["createFrozenAdvanceStore"],
  );
  const base = r7Store({
    events: [
      RECEIVED,
      event(2, "task.created", { task_id: TASK, role: "worker" }),
      event(3, "worker.started", { task_id: TASK, outbox_id: OUTBOX }),
    ],
    cursor: 0,
    strictDrafts: true,
    dueTimers: [{ key: `worker_wallclock:${TASK}`, purpose: "worker_wallclock", ref: TASK, generation: 1, due_in_ms: 0 }],
  });
  const store = withLockedLastSeq(base);
  const lease = await store.acquireLease(GOAL, "host-r16");
  const adapter = createFrozenAdvanceStore(store, { holder: "host-r16", epoch: lease.epoch });
  const domain = advanceDomain(store);
  const batch = await advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 3, kill_requested: false },
    adapter,
    {
      rehydrate: domain.Goal.rehydrate,
      project: domain.projection,
      step: domain.step,
    },
  );
  const types = base.state.events.map((row) => row.type);
  expect(types).toContain("timer.fired");
  expect(types.filter((type) => type === "outbox.enqueued").length).toBeGreaterThanOrEqual(1);
  expect(batch.cursor).toBeGreaterThanOrEqual(5);
});

function idleSchedulerPorts() {
  return {
    renewLease() {},
    advanceGoal() {},
    listGoalsToAdvance() {
      return [];
    },
    writeHeartbeat() {},
    listKillPending() {
      return [];
    },
    tryLock() {
      return true;
    },
    takeOverForKill() {},
    advance() {},
    listIncompleteKills() {
      return [];
    },
    resumeKill() {},
  };
}

// R16-05a: transient failCommand retries with same claim token.
it("R16-05a stop_worker settlement retries transient failCommand with same claim token", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  let claimed = 0;
  let failCalls = 0;
  let failOnce = true;
  const host = createOrchestrationHost({
    ...idleSchedulerPorts(),
    runningCount: () => 0,
    claim(lane: string) {
      if (lane !== "stop" || claimed > 0) return undefined;
      claimed += 1;
      return { goalId: GOAL, goal_id: GOAL, kind: "stop_worker", attempts: 1, outbox_id: OUTBOX, claim_token: "tok-stop", task_id: TASK };
    },
    execute() {
      return Promise.resolve({ kind: "dead", error: "still running", error_code: "executor_failed" });
    },
    recover: () => Promise.resolve({ kind: "dead", error: "stop failed" }),
    confirmGone: () => true,
    failCommand() {
      failCalls += 1;
      if (failOnce) {
        failOnce = false;
        throw Object.assign(new Error("pg down"), { code: "StoreUnavailable" });
      }
      return { ok: true, state: "dead" };
    },
    completeCommand() {
      throw new Error("unexpected complete");
    },
    scheduleTimer: () => () => {},
  });
  host.doorbell();
  await flushTicks(40);
  expect(claimed).toBe(1);
  expect(failCalls).toBe(2);
});

// R16-05b: stale completion stops retry.
it("R16-05b stale failCommand receipt does not trap claim in settledIds", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  let claims = 0;
  const host = createOrchestrationHost({
    ...idleSchedulerPorts(),
    claim(lane: string) {
      if (lane !== "stop") return undefined;
      claims += 1;
      if (claims > 2) return undefined;
      return { goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: OUTBOX, claim_token: "tok-stale", task_id: TASK };
    },
    execute() {
      return Promise.resolve({ ok: false, error: "dead" });
    },
    recover() {
      return { kind: "dead", error: "stop failed" };
    },
    confirmGone() {
      return true;
    },
    failCommand() {
      return { ok: false, stale: true, reason: "stale_claim" };
    },
    scheduleTimer() {
      return () => {};
    },
  });
  host.doorbell();
  await flushTicks(12);
  host.doorbell();
  await flushTicks(12);
  expect(claims).toBe(2);
});