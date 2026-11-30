// D4 unit tests for L1 spawn gates, L3 detectors, and the escalation ladder.
// C2 and C3 are injected fakes.
import { expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../../helpers/importOrFail.js";

it("refuses a worker start when kill, stop, terminal, or the worker budget says so", async () => {
  const reviewSpawn = await importOrFail("src/orchestration/application/guards.ts", "reviewSpawn");
  const base = { kill_requested: false, terminal: false, stop_requested: false, spent_worker_runs: 0, max_worker_runs: 1 };
  expect(reviewSpawn({ ...base, kill_requested: true })).toEqual({ admitted: false, reason: "kill_requested" });
  expect(reviewSpawn({ ...base, spent_worker_runs: 1 })).toEqual({ admitted: false, reason: "budget_exhausted" });
  expect(reviewSpawn({ ...base, terminal: true })).toEqual({ admitted: false, reason: "terminal" });
  expect(reviewSpawn({ ...base, stop_requested: true })).toEqual({ admitted: false, reason: "stop_requested" });
  expect(reviewSpawn(base)).toEqual({ admitted: true });
});

it("processes the last allowed delivery and dead-letters the one after it", async () => {
  const deliveryDisposition = await importOrFail("src/orchestration/application/guards.ts", "deliveryDisposition");
  expect(deliveryDisposition(3, 3)).toBe("process");
  expect(deliveryDisposition(4, 3)).toBe("dead_letter");
  expect(deliveryDisposition(5, 5)).toBe("process");
  expect(deliveryDisposition(6, 5)).toBe("dead_letter");
});

it("stops a system loop with a dead letter, then guard.escalated, then goal.stopped", async () => {
  const stopForSystemLoop = await importOrFail("src/orchestration/application/guards.ts", "stopForSystemLoop");
  const appended: Array<Record<string, unknown>> = [];
  const letters: Array<Record<string, unknown>> = [];
  const enqueued: string[] = [];
  const cancelled: string[] = [];
  let source = "";
  stopForSystemLoop({
    goalId: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    detector: "delivery_count",
    observed: 4,
    threshold: 3,
    poisonedSeq: 9,
    openWorkerTaskIds: ["t1"],
    producedEvents: [{ type: "goal.stopped" }],
    store: {
      withEmergencyTx(_goalId: string, run: (tx: {
        deadLetter(row: Record<string, unknown>): void;
        append(event: Record<string, unknown>): void;
        enqueue(command: string): void;
        writeProjection(projection: unknown, projectionSource: string): void;
        cancelTimer?(key: string): void;
      }) => void) {
        run({
          deadLetter(row) {
            letters.push(row);
          },
          append(event) {
            appended.push(event);
          },
          enqueue(command) {
            enqueued.push(command);
          },
          writeProjection(_projection, projectionSource) {
            source = projectionSource;
          },
          cancelTimer(key) {
            cancelled.push(key);
          },
        });
      },
    },
  });
  expect(letters).toEqual([{ goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV", seq: 9, detector: "delivery_count" }]);
  expect(appended).toEqual([
    { type: "guard.escalated", level: "stop", detector: "delivery_count", observed: 4, threshold: 3 },
    { type: "goal.stopped" },
  ]);
  expect(enqueued).toEqual(["stop_worker:t1"]);
  expect(source).toBe("emergency");
  expect(cancelled).toEqual([]);
});

it("records each missing ladder level and never steps backward", async () => {
  const planLadder = await importOrFail("src/orchestration/application/guards.ts", "planLadder");
  expect(planLadder(null, "warn")).toEqual(["warn"]);
  expect(planLadder("warn", "narrow_tools")).toEqual(["narrow_tools"]);
  expect(planLadder(null, "abort")).toEqual(["warn", "narrow_tools", "abort"]);
  expect(planLadder("abort", "warn")).toEqual([]);
  expect(planLadder("abort", "stop")).toEqual(["terminate", "revoke_lease", "stop"]);
  expect(planLadder("stop", "stop")).toEqual([]);
});

it("advances one ladder level at a time and waits until that level is complete", async () => {
  const advanceLadder = await importOrFail("src/orchestration/application/guards.ts", "advanceLadder");
  const base = {
    returned: "stop",
    openTurn: true,
    unfinishedWorkerIds: [] as string[],
    allowedTools: ["get_goal", "finish", "stop", "read_evidence"],
    holdsNewEpoch: false,
    narrowApplied: false,
  };
  const warn = advanceLadder({ ...base, recorded: null });
  expect(warn.events).toEqual([{ type: "guard.escalated", level: "warn" }]);
  expect(warn.recordedNow).toBe("warn");
  expect(warn.blockNewTurns).toBe(false);

  const narrow = advanceLadder({ ...base, recorded: "warn" });
  expect(narrow.events).toEqual([{ type: "guard.escalated", level: "narrow_tools" }]);
  expect(narrow.toolMode).toBe("narrowed");
  expect(narrow.allowedTools).toEqual(["finish", "stop"]);

  const waitingNarrow = advanceLadder({ ...base, recorded: "narrow_tools" });
  expect(waitingNarrow.events).toEqual([]);
  expect(waitingNarrow.recordedNow).toBe("narrow_tools");

  const abort = advanceLadder({ ...base, recorded: "narrow_tools", narrowApplied: true });
  expect(abort.events).toEqual([{ type: "guard.escalated", level: "abort" }]);
  expect(abort.abortReason).toBe("runaway");
  expect(abort.blockNewTurns).toBe(true);

  const stillOpen = advanceLadder({ ...base, recorded: "abort", narrowApplied: true, openTurn: true });
  expect(stillOpen.events).toEqual([]);

  const terminate = advanceLadder({ ...base, recorded: "abort", narrowApplied: true, openTurn: false });
  expect(terminate.events).toEqual([{ type: "guard.escalated", level: "terminate" }]);
  expect(terminate.enqueued).toEqual([]);

  const withWorker = advanceLadder({
    ...base,
    recorded: "abort",
    narrowApplied: true,
    openTurn: false,
    unfinishedWorkerIds: ["t1"],
  });
  expect(withWorker.enqueued).toEqual([{ command: "stop_worker:t1", reason: "stop", grace_ms: 5000 }]);

  const held = advanceLadder({
    ...base,
    recorded: "terminate",
    narrowApplied: true,
    openTurn: false,
    unfinishedWorkerIds: ["t1"],
  });
  expect(held.events).toEqual([]);

  const revoke = advanceLadder({ ...base, recorded: "terminate", narrowApplied: true, openTurn: false });
  expect(revoke.events).toEqual([{ type: "guard.escalated", level: "revoke_lease" }]);
  expect(revoke.revokeLease).toBe(true);

  const waitingEpoch = advanceLadder({ ...base, recorded: "revoke_lease", narrowApplied: true, openTurn: false });
  expect(waitingEpoch.events).toEqual([]);

  const stop = advanceLadder({
    ...base,
    recorded: "revoke_lease",
    narrowApplied: true,
    openTurn: false,
    holdsNewEpoch: true,
  });
  expect(stop.events).toEqual([{ type: "guard.escalated", level: "stop" }]);
});

it("ignores worker.output when counting events per minute", async () => {
  const countsTowardEventRate = await importOrFail("src/orchestration/application/guards.ts", "countsTowardEventRate");
  expect(countsTowardEventRate("worker.output")).toBe(false);
  expect(countsTowardEventRate("worker.progress")).toBe(true);
  expect(countsTowardEventRate("agent.tool.called")).toBe(true);
});

it("calls detectRunaway after a commit, after a tool call, and once a second", async () => {
  const createGuardSchedule = await importOrFail("src/orchestration/application/guards.ts", "createGuardSchedule");
  const calls: string[] = [];
  const schedule = createGuardSchedule({
    detect(reason: string) {
      calls.push(reason);
    },
  });
  schedule.afterCommit();
  schedule.afterToolCalled();
  schedule.tick(0);
  schedule.tick(999);
  schedule.tick(1000);
  expect(calls).toEqual(["commit", "tool", "second", "second"]);
});

it("pins the L3 default thresholds at 32, 300, and 5", async () => {
  const guards = await importAllOrFail("src/orchestration/application/guards.ts", [
    "GUARD_CAUSATION_DEPTH_MAX",
    "GUARD_EVENTS_PER_MINUTE_MAX",
    "GUARD_DELIVERY_MAX",
  ]);
  expect(guards.GUARD_CAUSATION_DEPTH_MAX).toBe(32);
  expect(guards.GUARD_EVENTS_PER_MINUTE_MAX).toBe(300);
  expect(guards.GUARD_DELIVERY_MAX).toBe(5);
});

it("reports a system loop only when causation, rate, or delivery exceeds its limit", async () => {
  const systemLoopBreach = await importOrFail("src/orchestration/application/guards.ts", "systemLoopBreach");
  const atLimit = { causationDepth: 3, recentEventCount: 20, deliveryCount: 3, causationDepthMax: 3, eventsPerMinuteMax: 20, deliveryMax: 3 };
  expect(systemLoopBreach(atLimit)).toBeUndefined();
  expect(systemLoopBreach({ ...atLimit, causationDepth: 4 })).toEqual({ detector: "causation_depth", observed: 4, threshold: 3 });
  expect(systemLoopBreach({ ...atLimit, recentEventCount: 21 })).toEqual({ detector: "event_rate", observed: 21, threshold: 20 });
  expect(systemLoopBreach({ ...atLimit, deliveryCount: 4 })).toEqual({ detector: "delivery_count", observed: 4, threshold: 3 });
  expect(systemLoopBreach({ causationDepth: 32, recentEventCount: 300, deliveryCount: 5 })).toBeUndefined();
  expect(systemLoopBreach({ causationDepth: 33, recentEventCount: 0, deliveryCount: 1 })).toEqual({
    detector: "causation_depth",
    observed: 33,
    threshold: 32,
  });
});

it("completes a refused worker start as cancelled and does not spawn", async () => {
  const finishRefusedStart = await importOrFail("src/orchestration/application/guards.ts", "finishRefusedStart");
  for (const reason of ["kill_requested", "budget_exhausted", "terminal", "stop_requested"] as const) {
    expect(finishRefusedStart({ admitted: false, reason })).toEqual({
      spawn: false,
      event: { type: "worker.exited", reason: "cancelled" },
    });
  }
  expect(finishRefusedStart({ admitted: true })).toEqual({ spawn: true });
});
