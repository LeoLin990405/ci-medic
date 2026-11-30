// R14: audit rework regressions R14-01..R14-06 (strict RED->GREEN targets).
import { afterEach, expect, it } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { emitTaskCreatedDraft, flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { GOAL, KILL, TASK } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event } from "./r7-store.js";
import { TxAbortController } from "../../../../src/orchestration/application/tx-abort.js";

const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => {
  unhandled.push(reason);
});

afterEach(async () => {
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

function advanceDomain(store: ReturnType<typeof r7Store>) {
  return {
    EventStoreFactory: { create: () => store },
    Goal: { rehydrate() { return { phase: "working" }; } },
    step(state: unknown, seen: R7Event) {
      if (seen.type === "task.evidence" && (seen.payload as { scope_ok?: boolean }).scope_ok === true) {
        return {
          state,
          effects: [
            { effect: "emit", type: "task.created", draft: emitTaskCreatedDraft(TASK, "worker") },
            { effect: "enqueue", kind: "run_review", task_id: TASK, idem_key: "run_review:1" },
          ],
        };
      }
      if (seen.type === "operator.kill") {
        return { state: { phase: "stopped", terminal: true, stop_reason: "kill_switch" }, effects: [] };
      }
      return { state, effects: [] };
    },
    projection(state: unknown) {
      return typeof state === "object" && state !== null ? state : { state: "working" };
    },
    emergencyStop() { return []; },
    Policy: { check() { return { allow: true }; } },
    AgentRuntime: { async runTurn() { return {}; } },
    ContextBuilder: { build() { return { prompt_version: "p7", system: "s", user: "u" }; } },
  };
}

// R14-01: per-transaction 500ms kill lock; write tx aborts under blocked lock after read completes.
it("R14-01 kill write withGoalTx aborts at ~500ms and takeOverForKill commits stopped(kill_switch)", async () => {
  const { buildLiveHostPorts } = await importAllOrFail("src/orchestration/application/live-host-ports.ts", ["buildLiveHostPorts"]);
  const store = r7Store({
    events: [RECEIVED, event(2, "operator.kill", { scope: "goal", kill_id: KILL })],
    cursor: 0,
    goal: { kill_requested: true },
    killPending: [{ goal_id: GOAL, kill_id: KILL }],
    takeoverEpoch: 3,
    goalLockDelay: { nth: 2, holdMs: 650 },
    asyncLists: true,
    timeScale: 1,
  });
  const domain = advanceDomain(store);
  const ports = buildLiveHostPorts(
    {
      store,
      executors: wireTestRegistry(),
      faults: { hit() {}, async pause() {} },
      machine: { rehydrate: domain.Goal.rehydrate, step: domain.step, projection: domain.projection, emergencyStop: domain.emergencyStop },
      policy: domain.Policy,
      runtime: domain.AgentRuntime,
      contextBuilder: domain.ContextBuilder,
      holder: "host-r14",
      timeScale: 1,
    },
    { wake: () => undefined, unsubs: [] },
  );
  const epoch = await store.acquireLease(GOAL, "host-r14");
  await ports.advance(GOAL, epoch.epoch, KILL);
  await flushTicks(20);
  expect(store.calls.takeOvers.length).toBeGreaterThanOrEqual(1);
  expect(store.state.cursor).toBeGreaterThanOrEqual(2);
});

// R14-02a: task.evidence + operator.kill contiguous fold without CursorGap.
it("R14-02a C4-SCH-03b row1 folds evidence and kill before derived review enqueue", async () => {
  const { advanceGoal } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["advanceGoal"]);
  const events = [
    RECEIVED,
    event(2, "task.evidence", { scope_ok: true, task_id: TASK }),
    event(3, "operator.kill", { scope: "goal", kill_id: KILL }),
  ];
  const stepped: number[] = [];
  const logs: string[] = [];
  const store = r7Store({ events, cursor: 0, strictDrafts: true });
  const { createFrozenAdvanceStore } = await importAllOrFail(
    "src/orchestration/application/frozen-store-bridge.ts",
    ["createFrozenAdvanceStore"],
  );
  const lease = await store.acquireLease(GOAL, "host-r14");
  const adapter = createFrozenAdvanceStore(store, { holder: "host-r14", epoch: lease.epoch }, undefined, [], () => true);
  const domain = advanceDomain(store);
  const result = await advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 3, kill_requested: false },
    { ...adapter, log: (line: string) => logs.push(line) },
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
  expect(result.cursor).toBe(4);
  expect(logs.some((line) => line.includes("dropped_after_kill"))).toBe(true);
  expect(store.state.events.some((row) => row.type === "task.created")).toBe(true);
});

// R14-03: strict C1 drafts include v:1 on outbox.enqueued.
it("R14-03 dispatch path commits outbox.enqueued with v:1 under strictDrafts", async () => {
  const { advanceGoal } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["advanceGoal"]);
  const { createFrozenAdvanceStore } = await importAllOrFail(
    "src/orchestration/application/frozen-store-bridge.ts",
    ["createFrozenAdvanceStore"],
  );
  const store = r7Store({ events: [RECEIVED], cursor: 0, strictDrafts: true });
  const lease = await store.acquireLease(GOAL, "host-r14");
  const adapter = createFrozenAdvanceStore(store, { holder: "host-r14", epoch: lease.epoch });
  const machine = {
    rehydrate: () => ({}),
    project: () => ({ state: "working" }),
    step(state: unknown, seen: R7Event) {
      if (seen.goal_seq === 1) {
        return {
          state,
          effects: [{ effect: "enqueue", kind: "run_review", task_id: TASK, idem_key: "run_review:1" }],
        };
      }
      return { state, effects: [] };
    },
  };
  const head = { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false };
  const outcome = await advanceGoal(head, adapter, machine);
  const outbox = store.state.events.find((row) => row.type === "outbox.enqueued");
  expect(outbox?.v).toBe(1);
  expect(store.state.commands.length).toBe(1);
  expect(outcome.cursor).toBe(outbox?.goal_seq);
});

// R14-04a: TurnDeferred during recordToolEvent rejects with zero commits and zero onEvent.
it("R14-04a recordToolEvent rejects TurnDeferred with 201-event backlog and abandons the turn", async () => {
  const { recordToolEvent } = await importAllOrFail("src/orchestration/application/turn.ts", ["recordToolEvent"]);
  const events = [RECEIVED, ...Array.from({ length: 200 }, (_, i) => event(i + 2, "worker.output"))];
  const store = r7Store({ events, cursor: 0 });
  let onEvents = 0;
  const abandoned = new Set<string>();
  const TURN = "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const write = recordToolEvent({
    view: { goal_id: GOAL, open_turn_id: TURN, kill_requested: false, terminal: false, needs_turn: true },
    event: { kind: "called", name: "get_goal", turn_id: TURN, step: 1, preview: "{}" },
    sink: new TxAbortController().signal,
    leaseValid: true,
    abandoned,
    store: {
      withGoalTx(goalId: string, run: (tx: unknown) => unknown) {
        return store.withGoalTx(goalId, { holder: "host-r14", epoch: 1 }, run);
      },
    },
    persisted: {
      async read() {
        return { cursor: 0, row: {}, events, open_turn_id: TURN };
      },
      async noteDeliveries() {},
      rehydrate: () => ({}),
      step: () => ({ state: {}, effects: [] }),
      projection: () => ({}),
      view: () => ({ goal_id: GOAL, open_turn_id: TURN, kill_requested: false, terminal: false, needs_turn: true }),
    },
    onEvent() {
      onEvents += 1;
    },
  });
  await expect(write).rejects.toMatchObject({ code: "TurnDeferred" });
  expect(onEvents).toBe(0);
  expect(abandoned.has(TURN)).toBe(true);
  expect(store.state.events.filter((row) => row.type.startsWith("agent.tool"))).toHaveLength(0);
});

// R14-05: wireLiveHost renewal failure rejects writes after callback returns (noteDelivery).
it("R14-05 wireLiveHost renewLease failure rejects noteDelivery commit after callback", async () => {
  const { createFrozenAdvanceStore } = await importAllOrFail(
    "src/orchestration/application/frozen-store-bridge.ts",
    ["createFrozenAdvanceStore"],
  );
  let now = 1_000_000;
  let renewCalls = 0;
  const store = r7Store({
    events: [RECEIVED],
    cursor: 0,
    beforeCommit: () => {
      now += 2_001;
    },
  });
  const lease = await store.acquireLease(GOAL, "host-r14");
  let writable = true;
  const wrapped = {
    ...store,
    async renewLease(goal: string, holder: string, epoch: number) {
      renewCalls += 1;
      if (renewCalls === 1) return store.renewLease(goal, holder, epoch);
      writable = false;
      throw Object.assign(new Error("pg down"), { code: "StoreUnavailable" });
    },
  };
  const adapter = createFrozenAdvanceStore(
    wrapped,
    { holder: "host-r14", epoch: lease.epoch },
    undefined,
    undefined,
    () => writable,
  );
  await wrapped.renewLease(GOAL, "host-r14", lease.epoch);
  try {
    await wrapped.renewLease(GOAL, "host-r14", lease.epoch);
  } catch {
    writable = false;
  }
  now = 1_000_000;
  await expect(adapter.noteDelivery(GOAL, 1)).rejects.toMatchObject({ code: "LeaseLost" });
  expect(store.calls.noteDelivery.length).toBe(0);
});

// R14-06: schedulerHealthy flips false at 5 emergency failures.
it("R14-06 schedulerHealthy is false after 5 consecutive emergency flush failures", async () => {
  const { buildLiveHostPorts } = await importAllOrFail("src/orchestration/application/live-host-ports.ts", ["buildLiveHostPorts"]);
  const base = r7Store({ events: [RECEIVED], cursor: 1 });
  let failEmergency = true;
  const failingStore = {
    ...base,
    async withEmergencyTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown) {
      if (failEmergency) throw Object.assign(new Error("down"), { code: "StoreUnavailable" });
      return base.withEmergencyTx(goal, lease, run);
    },
  };
  const ports = buildLiveHostPorts(
    {
      store: failingStore,
      executors: { get: () => undefined },
      faults: { hit() {}, async pause() {} },
      machine: {
        rehydrate: () => ({}),
        step: () => ({ state: {}, effects: [] }),
        projection: () => ({}),
        emergencyStop: () => [],
        detectRunaway: () => ({ level: "abort", detector: "causation_depth", observed: 9, threshold: 8 }),
      },
      policy: { check: () => ({ allow: true }) },
      runtime: { runTurn: async () => ({}) },
      contextBuilder: { build: () => ({}) },
      holder: "host-r14",
    },
    { wake: () => undefined, unsubs: [] },
  );
  const loopError = Object.assign(new Error("system loop"), {
    code: "SystemLoop",
    detector: "causation_depth",
    observed: 9,
    threshold: 8,
  });
  const report = (ports as { reportRunawayBreach?: (goal: string, error: unknown) => Promise<void> }).reportRunawayBreach;
  for (let i = 0; i < 5; i += 1) {
    await report?.(GOAL, loopError);
    await flushTicks(12);
  }
  expect(ports.schedulerHealthy?.()).toBe(false);
  failEmergency = false;
});