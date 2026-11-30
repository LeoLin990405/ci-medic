// R7-04: the production bridge reads emergency facts and loop observations from the store, a
// delivery-limit stop with an open Worker commits dead letter + guard.escalated(stop) +
// goal.stopped(internal_error) + stop_worker + emergency projection + cursor in one emergency
// transaction, and C3 `detectRunaway(state, limits, now_ts)` runs after every commit and on the tick.
import { formalAllowedTools, formalDetectRunaway, flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { expect, it } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { GOAL, OUTBOX, OUTBOX_B, REVIEW_TASK, TASK, TASK_B, TURN } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event } from "./r7-store.js";

const DB_NOW = "2026-11-28T12:00:00.000Z";

// R22-05: a neutral L2 detector counts toward the recorded guard level. This replaces the R8
// `4c55fbff` test that locked `resource_memory` (terminate) into `recordedGuardLevelOf`, asserting
// one side of the unresolved X-3 L0 resource-ladder question. `repeat_tool_signature` (warn) is
// counted regardless of whether `resource_*` is later excluded, so neither conflicting X-3
// behaviour is asserted while `Q-C4-X3-L0-RESOURCE-LADDER` stays on H-18 stop-wait for the
// Planner/Owner. `advance-view.ts` is intentionally UNCHANGED (R7 `c68eb36` rejected the premature
// `resource_*` exclusion; R21 `e62b293` A1 #5 re-flags the conflict).
it("R22-05: recordedGuardLevelOf counts a neutral L2 escalation (X-3 resource semantics unresolved)", async () => {
  const { recordedGuardLevelOf, guardLevelIndex } = await importAllOrFail("src/orchestration/application/advance-view.ts", [
    "recordedGuardLevelOf",
    "guardLevelIndex",
  ]);
  const events = [
    { type: "guard.escalated", goal_seq: 2, payload: { level: "warn", detector: "repeat_tool_signature", task_id: "t_01" } },
  ];
  expect(recordedGuardLevelOf(events)).toBe(guardLevelIndex("warn"));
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
  limits_snapshot: { turn_timeout_ms: 5_000, turn_token_reserve: 60_000, guard_silent_s: 120, guard_delivery_max: 5 },
});

it("readEmergencyFacts comes from the persisted events and command rows only", async () => {
  const { createFrozenAdvanceStore } = await importAllOrFail("src/orchestration/application/frozen-store-bridge.ts", [
    "createFrozenAdvanceStore",
  ]);
  const store = r7Store({
    events: [
      RECEIVED,
      event(2, "task.created", { task_id: TASK, role: "worker", workspace_ref: `ws/${TASK}` }),
      event(3, "outbox.enqueued", { kind: "start_worker", task_id: TASK, outbox_id: OUTBOX, idem_key: `start_worker:${TASK}` }),
      event(4, "agent.turn.started", { turn_id: TURN, phase: "dispatch" }),
      event(5, "agent.decision", { turn_id: TURN }),
      event(6, "worker.started", { task_id: TASK, outbox_id: OUTBOX, handle: "h-1" }),
      event(7, "task.created", { task_id: TASK_B, role: "worker", workspace_ref: `ws/${TASK_B}` }),
      // A start command that is already dead still counts: it may have spawned.
      event(8, "outbox.enqueued", { kind: "start_worker", task_id: TASK_B, outbox_id: OUTBOX_B, idem_key: `start_worker:${TASK_B}` }),
      event(9, "task.created", { task_id: REVIEW_TASK, role: "reviewer", workspace_ref: `ws/${REVIEW_TASK}` }),
      event(10, "review.passed", { task_id: REVIEW_TASK }),
    ],
  });
  // Command rows: the live start was never given an intent; the dead start was.
  store.getCommand = async (outboxId: string) => ({
    outbox_id: outboxId,
    kind: "start_worker",
    task_id: outboxId === OUTBOX ? TASK : TASK_B,
    state: outboxId === OUTBOX ? "running" : "dead",
    spawn_intent_at: outboxId === OUTBOX ? null : "2026-11-28T11:59:00.000Z",
  });
  const lease = await store.acquireLease(GOAL, "host-1");
  const adapter = createFrozenAdvanceStore(store, { holder: "host-1", epoch: lease.epoch }) as ReturnType<
    typeof createFrozenAdvanceStore
  > & { readEmergencyFacts(goalId: string): Promise<unknown> };
  const facts = await adapter.readEmergencyFacts(GOAL);
  // Every Worker task whose start was enqueued and that has no worker.exited, with its traces.
  expect((facts as { open_worker_tasks: unknown }).open_worker_tasks).toEqual([
    { task_id: TASK, workspace_ref: `ws/${TASK}`, handle: "h-1", has_spawn_intent: true, command_id: `start_worker:${TASK}`, outbox_id: OUTBOX },
    { task_id: TASK_B, workspace_ref: `ws/${TASK_B}`, handle: null, has_spawn_intent: true, command_id: `start_worker:${TASK_B}`, outbox_id: OUTBOX_B },
  ]);
  // goal:wallclock from goal.received; turn:<T> was cancelled by the decision; worker:<t> while the
  // Worker has not exited; review:<r> was cancelled by the result.
  expect((facts as { active_timer_keys: unknown }).active_timer_keys).toEqual(["goal:wallclock", `worker:${TASK}`]);
  expect(store.violations).toEqual([]);
});

it("observeLoop counts recent events through the store and measures the causation chain", async () => {
  const { createFrozenAdvanceStore } = await importAllOrFail("src/orchestration/application/frozen-store-bridge.ts", [
    "createFrozenAdvanceStore",
  ]);
  const events = [RECEIVED];
  for (let seq = 2; seq <= 5; seq += 1) {
    events.push({ ...event(seq, "worker.progress", { task_id: TASK }), causation_id: r7EventId(seq - 1) });
  }
  // A later event whose causation cannot be followed: depth 0, never a false breach.
  events.push({ ...event(6, "worker.progress", { task_id: TASK }), causation_id: "e_00000000000000000000000000" });
  const store = r7Store({ events, recentEvents: 37 });
  const lease = await store.acquireLease(GOAL, "host-1");
  const adapter = createFrozenAdvanceStore(store, { holder: "host-1", epoch: lease.epoch }) as ReturnType<
    typeof createFrozenAdvanceStore
  > & { observeLoop(goalId: string, seq: number): Promise<Record<string, number>> };
  expect(await adapter.observeLoop(GOAL, 5)).toEqual({ causationDepth: 4, recentEventCount: 37, deliveryCount: 0 });
  expect(await adapter.observeLoop(GOAL, 6)).toMatchObject({ causationDepth: 0 });
  // C4-GRD-02 (b): `countRecentEvents(goal_id, 60 s, { exclude_types: ["worker.output"] })`.
  expect(store.calls.countRecentEvents).toEqual([37, 37]);
});

it("a delivery-limit stop with an open Worker commits the whole stop in one emergency transaction", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const store = r7Store({
    events: [
      RECEIVED,
      event(2, "task.created", { task_id: TASK, role: "worker", workspace_ref: `ws/${TASK}` }),
      event(3, "outbox.enqueued", { kind: "start_worker", task_id: TASK, outbox_id: OUTBOX, idem_key: `start_worker:${TASK}` }),
      event(4, "worker.started", { task_id: TASK, outbox_id: OUTBOX, handle: "h-1" }),
    ],
    cursor: 3,
    goalsToAdvance: [GOAL],
    // The 6th delivery of the next event: over guard_delivery_max (5).
    deliveryCounts: [6],
  });
  store.getCommand = async () => ({ outbox_id: OUTBOX, kind: "start_worker", task_id: TASK, state: "running", spawn_intent_at: "2026-11-28T11:59:00.000Z" });
  const emergencyCalls: unknown[] = [];
  const domain = {
    EventStoreFactory: { create: () => store },
    Goal: { rehydrate() { return {}; } },
    step() {
      throw new Error("the poison event must not be stepped");
    },
    projection() {
      return { state: "working", needs_turn: false, tasks: [] };
    },
    detectRunaway: formalDetectRunaway,
    allowedTools: formalAllowedTools,
    emergencyStop(facts: unknown, reason: string, summary: string) {
      emergencyCalls.push({ facts, reason, summary });
      return [{ kind: "emit", draft: { type: "goal.stopped", reason: "internal_error", summary, side_effects: [] } }];
    },
    Policy: { check() { return { allow: true }; } },
    AgentRuntime: { async runTurn() { return {}; } },
    ContextBuilder: { build() { return { prompt_version: "p7", system: "s", user: "u" }; } },
  };
  const wired = wireLiveHost({
    domain,
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-1",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.doorbell();
  await flushTicks(60);

  // C3 `emergencyStop(facts, ...)` saw the Worker read from the persisted events and command row.
  expect(emergencyCalls).toEqual([
    {
      facts: {
        open_worker_tasks: [{ task_id: TASK, workspace_ref: `ws/${TASK}`, handle: "h-1", has_spawn_intent: true, command_id: `start_worker:${TASK}`, outbox_id: OUTBOX }],
        active_timer_keys: ["goal:wallclock", `worker:${TASK}`],
      },
      reason: "internal_error",
      summary: "delivery_count 6",
    },
  ]);
  // One emergency transaction, atomically: dead letter (`dead_letters(goal_id, consumer, goal_seq, detector)`),
  // guard.escalated(stop), goal.stopped, the stop command, the emergency projection, and the
  // cursor past the poisoned event.
  expect(store.calls.withEmergencyTx).toHaveLength(1);
  expect(store.state.deadLetters).toEqual([{ goal_id: GOAL, consumer: "scheduler", seq: 4, detector: "delivery_count" }]);
  expect(store.state.events.slice(4).map((row) => row.type)).toEqual(["guard.escalated", "goal.stopped"]);
  expect(store.state.events[4]).toMatchObject({
    type: "guard.escalated",
    level: "stop",
    detector: "delivery_count",
    task_id: null,
    turn_id: null,
    observed: 6,
    threshold: 5,
  });
  expect(store.state.events[5]).toMatchObject({ type: "goal.stopped", reason: "internal_error", summary: "delivery_count 6" });
  expect(store.state.commands).toEqual([
    {
      kind: "stop_worker",
      task_id: TASK,
      idem_key: `stop_worker:${TASK}`,
      payload: { task_id: TASK, reason: "stop", grace_ms: 5000 },
      command_id: `start_worker:${TASK}`,
      outbox_id: OUTBOX,
    },
  ]);
  expect(store.state.projections.at(-1)?.patch).toEqual({ state: "stopped", stop_reason: "internal_error", projection_source: "emergency" });
  expect(store.state.cursor).toBe(4);
  // The poison event was never stepped and nothing was written outside the emergency transaction.
  expect(store.state.taskProjections).toEqual([]);
  expect(store.violations).toEqual([]);
  expect(store.state.events).toHaveLength(6);
  expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
});

it("C3 detectRunaway runs after each commit and on the tick with the fold, the Goal's limits and the database time", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const store = r7Store({
    events: [RECEIVED, event(2, "task.evidence", { scope_ok: true })],
    cursor: 0,
    goalsToAdvance: [GOAL],
  });
  const detectCalls: Array<{ state: unknown; limits: unknown; now: unknown }> = [];
  let hits = 1;
  const domain = {
    EventStoreFactory: { create: () => store },
    Goal: { rehydrate() { return { folded: 0 }; } },
    step(state: { folded: number }, seen: R7Event) {
      return { state: { folded: state.folded + 1, last: seen.type }, effects: [] };
    },
    projection(state: { folded: number }) {
      return { state: "working", needs_turn: false, tasks: [], folded: state.folded };
    },
    allowedTools: formalAllowedTools,
    emergencyStop() { return []; },
    Policy: { check() { return { allow: true }; } },
    // C3-RUN-01: `detectRunaway(state, limits, now_ts)`; one `terminate` hit for the Worker task.
    detectRunaway(state: unknown, limits: unknown, now: unknown) {
      detectCalls.push({ state, limits, now });
      if (hits > 0) {
        hits -= 1;
        return { detector: "silent", level: "terminate", observed: 121, threshold: 120, task_id: TASK, turn_id: null };
      }
      return null;
    },
    AgentRuntime: { async runTurn() { return {}; } },
    ContextBuilder: { build() { return { prompt_version: "p7", system: "s", user: "u" }; } },
  };
  const wired = wireLiveHost({
    domain,
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-1",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.doorbell();
  await flushTicks(60);
  // Post-commit: the state is the fold after the batch, the limits are goal.received's
  // limits_snapshot, and now_ts is the database clock (C3 V-14).
  expect(detectCalls.length).toBeGreaterThanOrEqual(1);
  expect(detectCalls[0]?.state).toEqual({ folded: 2, last: "task.evidence" });
  expect(detectCalls[0]?.limits).toMatchObject({ guard_silent_s: 120, guard_delivery_max: 5 });
  expect(detectCalls[0]?.now).toBe(DB_NOW);

  // One `guard.escalated` per ladder level from the lowest up to the one C3 returned (C4-GRD-03),
  // each recorded in a Goal transaction together with its state-machine effects.
  const guards = store.state.events.filter((row) => row.type === "guard.escalated");
  expect(guards.map((row) => row["level"])).toEqual(["warn", "narrow_tools", "abort", "terminate"]);
  expect(guards.at(-1)).toMatchObject({
    level: "terminate",
    detector: "silent",
    task_id: TASK,
    turn_id: null,
    observed: 121,
    threshold: 120,
  });
  expect(store.state.projections.at(-1)?.patch).toMatchObject({ projection_source: "normal" });
  // Every level was folded before the cursor moved past it.
  expect(store.state.cursor).toBe(6);
  expect(store.violations).toEqual([]);

  // The tick polls the Goal. That commit evaluates the guard, afterCommit evaluates it again,
  // and the once-per-second check evaluates it once more. 100 ms later none of the three is due.
  const before = detectCalls.length;
  wired.host.tick(1_000);
  await flushTicks(20);
  expect(detectCalls.length).toBe(before + 3);
  expect(detectCalls.slice(before).every((call) => call.now === DB_NOW)).toBe(true);
  wired.host.tick(1_100);
  await flushTicks(20);
  expect(detectCalls.length).toBe(before + 3);
  expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
});

it("an abort-level runaway aborts the open turn with reason runaway and starts no new turn", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const store = r7Store({ events: [RECEIVED, event(2, "policy.allowed", { decision_event_id: r7EventId(1), turn_id: TURN, tool: "classify", flags: ["small"] })], cursor: 0, goalsToAdvance: [GOAL] });
  let seen: { aborted: boolean; reason?: unknown } | undefined;
  let resolveTurn: (value: unknown) => void = () => undefined;
  let hitOnce = true;
  const domain = {
    EventStoreFactory: { create: () => store },
    Goal: { rehydrate() { return {}; } },
    step(state: unknown) { return { state, effects: [] }; },
    projection() {
      return { state: "classify", needs_turn: true, awaiting: { phase: "classify", attempt: 1, awaiting_seq: 2 }, tasks: [] };
    },
    allowedTools: formalAllowedTools,
    emergencyStop() { return []; },
    Policy: { check() { return { allow: true }; } },
    detectRunaway() {
      if (!hitOnce) return null;
      hitOnce = false;
      return { detector: "repeat_tool_signature", level: "abort", observed: 8, threshold: 8, task_id: null, turn_id: TURN };
    },
    AgentRuntime: {
      runTurn(request: { signal?: { aborted: boolean; reason?: unknown } }) {
        seen = request.signal;
        return new Promise((resolve) => {
          resolveTurn = resolve;
        });
      },
    },
    ContextBuilder: { build() { return { prompt_version: "p7", system: "s", user: "u" }; } },
  };
  const wired = wireLiveHost({
    domain,
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-1",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.doorbell();
  await flushTicks(60);
  // The batch that crossed abort is judged before any model turn (R36-03).
  expect(seen, "runTurn is not called once the batch has reached abort").toBeUndefined();
  expect(store.state.events.filter((row) => row.type === "guard.escalated").map((row) => row["level"])).toEqual(["warn", "narrow_tools", "abort"]);
  expect(store.violations).toEqual([]);
  resolveTurn({ kind: "aborted", abort_reason: "runaway", usage: { input_tokens: 0, output_tokens: 0 } });
  await flushTicks(20);
  wired.host.doorbell();
  wired.host.tick(2_000);
  await flushTicks(60);
  expect(store.state.events.filter((row) => row.type === "agent.turn.started")).toHaveLength(0);
  expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
});
