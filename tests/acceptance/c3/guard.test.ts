// C3-SM-12a, C3-SM-12b (specs/state-machine.md)
import { expect, it } from "vitest";
import { GoalRun } from "../../helpers/c3/run.js";
import { drafts, enqueues, needDecisions, variantOf } from "../../helpers/c3/effects.js";
import { CANCEL, EMIT, ENQ, S, expectEffects } from "./cases/common.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const WALL = "goal:wallclock";
const workerCreated = (run: GoalRun) => run.allEffects().filter((e: Any) => variantOf(e) === "emit" && e.draft?.type === "task.created" && e.draft?.payload?.role === "worker");
const recoverDecisions = (run: GoalRun) => needDecisions(run.allEffects()).filter((n: Any) => n.phase === "recover");

/** The Worker of a small run, running, with the `silent` ladder recorded up to `level` (exclusive of the row's own event). */
async function workingLaddered(upTo: Array<"warn" | "narrow_tools" | "abort" | "terminate">): Promise<GoalRun> {
  const run = await GoalRun.start();
  run.toRunning();
  for (const level of upTo) {
    const rec = run.guard(level, "silent", { observed: 130, threshold: 120 });
    expectEffects(rec, level === "terminate" ? [ENQ(`stop_worker:${run.worker()}`, "stop", 5000)] : [], level);
  }
  return run;
}

// ---------- C3-SM-12a ----------
it(`Scenario: ${S.SM12A} [warn]`, async () => {
  const run = await workingLaddered([]);
  expectEffects(run.guard("warn", "silent", { observed: 130, threshold: 120 }), []);
  expect(run.phase()).toBe("working");
  expect(run.proj().guard_narrowed).toBe(false);
});

it(`Scenario: ${S.SM12A} [narrow]`, async () => {
  const run = await workingLaddered(["warn"]);
  expectEffects(run.guard("narrow_tools", "silent"), []);
  expect(run.proj().guard_narrowed).toBe(true);
});

it(`Scenario: ${S.SM12A} [abort]`, async () => {
  const run = await workingLaddered(["warn", "narrow_tools"]);
  expectEffects(run.guard("abort", "silent"), []);
  expect(run.phase()).toBe("working");
});

it(`Scenario: ${S.SM12A} [terminate]`, async () => {
  const run = await workingLaddered(["warn", "narrow_tools", "abort"]);
  const t = run.worker();
  expectEffects(run.guard("terminate", "silent"), [ENQ(`stop_worker:${t}`, "stop", 5000)]);
  expect(enqueues(run.allEffects(), "stop_worker")).toHaveLength(1);
});

it(`Scenario: ${S.SM12A} [exit]`, async () => {
  const run = await workingLaddered(["warn", "narrow_tools", "abort", "terminate"]);
  const t = run.worker();
  const rec = run.workerExited("killed");
  expect(run.phase(), "still working: no recover, the Goal waits for `stop`").toBe("working");
  expect(rec.effects.filter((e: Any) => variantOf(e) === "need_decision")).toEqual([]);
  expect(rec.effects.filter((e: Any) => variantOf(e) === "emit")).toEqual([]);
  expect(run.taskView(t)).toMatchObject({ state: "failed", failure: "runaway_detected" });
  expect(rec.effects.map((e: Any) => (variantOf(e) === "cancel_timer" ? `cancel ${e.key}` : variantOf(e)))).toEqual([`cancel worker:${t}`]);
});

it(`Scenario: ${S.SM12A} [revoke]`, async () => {
  const run = await workingLaddered(["warn", "narrow_tools", "abort", "terminate"]);
  run.workerExited("killed");
  expectEffects(run.guard("revoke_lease", "silent"), []);
  expect(run.phase()).toBe("working");
});

it(`Scenario: ${S.SM12A} [stop]`, async () => {
  const run = await workingLaddered(["warn", "narrow_tools", "abort", "terminate"]);
  run.workerExited("killed");
  run.guard("revoke_lease", "silent");
  const rec = run.guard("stop", "silent", { observed: 130, threshold: 120 });
  expectEffects(rec, [EMIT("goal.stopped", "runaway_detected"), CANCEL(WALL)]);
  expect(run.proj()).toMatchObject({ state: "stopped", stop_reason: "runaway_detected", awaiting: null });
  const d = drafts(rec.effects, "goal.stopped")[0];
  expect(d.payload.summary).toContain("silent");
  expect(d.payload.summary).toContain("130");
  expect(d.payload.summary).toContain("120");
  expect(recoverDecisions(run)).toEqual([]);
});

// ---------- C3-SM-12b ----------
it(`Scenario: ${S.SM12B} [worker-l2]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  const t = run.worker();
  run.guard("terminate", "repeat_tool_signature");
  run.workerExited("killed");
  expectEffects(run.guard("revoke_lease", "repeat_tool_signature"), []);
  const rec = run.guard("stop", "repeat_tool_signature");
  expect(run.phase()).toBe("stopped");
  expect(run.proj().stop_reason).toBe("runaway_detected");
  expect(drafts(rec.effects, "goal.stopped")[0]?.payload.summary).toContain("repeat_tool_signature");
  expect(recoverDecisions(run)).toEqual([]);
  expect(workerCreated(run)).toHaveLength(1);
  expect(enqueues(run.allEffects(), "start_worker")).toHaveLength(1);
});

it(`Scenario: ${S.SM12B} [worker-l0]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  const t = run.worker();
  expectEffects(run.guard("terminate", "resource_output"), [ENQ(`stop_worker:${t}`, "stop", 5000)]);
  expect(run.phase()).toBe("working");
  const rec = run.workerExited("crashed");
  expect(run.phase(), "stopped on the exit, without waiting for `stop`").toBe("stopped");
  expect(run.proj().stop_reason).toBe("runaway_detected");
  expect(drafts(rec.effects, "goal.stopped")[0]?.payload).toMatchObject({ summary: expect.stringContaining("resource_output") });
  expect(recoverDecisions(run)).toEqual([]);
  expect(workerCreated(run)).toHaveLength(1);
  expect(run.detect(), "terminal: nothing more is asked for").toBeNull();
  expect(run.events.filter((e: Any) => e.type === "guard.escalated").map((e: Any) => e.payload.level)).toEqual(["terminate"]);
});

it(`Scenario: ${S.SM12B} [agent-abort-not-counted]`, async () => {
  const run = await GoalRun.start();
  for (const id of [1, 2]) {
    run.turnStarted();
    expectEffects(run.turnFailed("aborted", { usage: [0, 0] }), [CANCEL(`turn:${run.turn?.id}`), `need_decision classify a1 s1 [classify,stop]`]);
  }
  run.turnStarted();
  expectEffects(run.guard("abort", "repeat_tool_signature", { task_id: null, turn_id: run.turn?.id }), []);
  const rec = run.turnFailed("aborted", { usage: [0, 0] }); // the guard's abort: not counted
  expect(run.phase(), "not abort_loop").toBe("classify");
  expectEffects(rec, [CANCEL(`turn:${run.turn?.id}`), `need_decision classify a1 s1 [classify,stop]`]);
  const stop = run.guard("stop", "repeat_tool_signature", { task_id: null, turn_id: run.turn?.id });
  expect(run.phase()).toBe("stopped");
  expect(run.proj().stop_reason).toBe("runaway_detected");
  expect(drafts(stop.effects, "goal.stopped")).toHaveLength(1);
});

it(`Scenario: ${S.SM12B} [agent-l2]`, async () => {
  const run = await GoalRun.start();
  run.turnStarted();
  run.toolCalled("get_goal", "{}");
  expectEffects(run.guard("narrow_tools", "repeat_tool_signature", { task_id: null, turn_id: run.turn?.id }), []);
  expect([...run.tools()]).toEqual(["stop"]);
  expectEffects(run.guard("abort", "repeat_tool_signature", { task_id: null, turn_id: run.turn?.id }), []);
  const aborted = run.turnFailed("aborted", { usage: [0, 0] });
  expect(run.phase()).toBe("classify");
  expect(aborted.effects.some((e: Any) => variantOf(e) === "need_decision")).toBe(true);
  const rec = run.guard("stop", "repeat_tool_signature", { task_id: null, turn_id: run.turn?.id });
  expect(run.phase()).toBe("stopped");
  expect(run.proj().stop_reason).toBe("runaway_detected");
  expect(rec.effects.some((e: Any) => variantOf(e) === "emit" && e.draft?.type === "task.created")).toBe(false);
  expect(workerCreated(run)).toEqual([]);
});

it(`Scenario: ${S.SM12B} [l3]`, async () => {
  const run = await GoalRun.start();
  run.toWorking();
  const rec = run.guard("stop", "delivery_count");
  expect(run.phase()).toBe("stopped");
  const d = drafts(rec.effects, "goal.stopped")[0];
  expect(d.payload.reason).toBe("internal_error");
  expect(d.payload.summary).toContain("guard_l3:delivery_count");
  expect(enqueues(rec.effects, "stop_worker").map((e: Any) => [e.payload.reason, e.payload.grace_ms])).toEqual([["stop", 5000]]);
  // the goal.stopped C4 writes afterwards is only recorded
  const second = run.feed("goal.stopped", { reason: "internal_error", summary: "written by withEmergencyTx", side_effects: [] });
  expect(second.effects).toEqual([]);
  expect(run.proj().stop_reason).toBe("internal_error");
  expect(run.events.filter((e: Any) => e.type === "goal.stopped")).toHaveLength(2);
});
