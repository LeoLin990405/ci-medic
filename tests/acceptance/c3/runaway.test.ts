// C3-RUN-01a, C3-RUN-01b, C3-RUN-02a (specs/runaway.md)
import { expect, it } from "vitest";
import { FINISH, SMALL_CLASSIFY, T0, GoalRun } from "../../helpers/c3/run.js";
import { turnId } from "../../helpers/c3/ids.js";
import { patchState, S } from "./cases/common.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const SIG = "f".repeat(64);
const ms = (run: GoalRun) => run.clock - T0; // ms since goal.received at the current clock
const guardEvents = (run: GoalRun) => run.events.filter((e: Any) => e.type === "guard.escalated");
const levels = (run: GoalRun) => guardEvents(run).map((e: Any) => e.payload.level);
const detectors = (run: GoalRun) => guardEvents(run).map((e: Any) => e.payload.detector);
/** C4's loop: take what `detectRunaway` asks for and append it, until nothing fires or the Goal ends. */
function escalate(run: GoalRun, max = 8): Any[] {
  const said: Any[] = [];
  for (let i = 0; i < max && !run.isTerminal(); i++) {
    const d = run.detect();
    if (!d) break;
    said.push(d);
    run.guard(d.level, d.detector, { task_id: d.task_id ?? null, turn_id: d.turn_id ?? null, observed: d.observed, threshold: d.threshold });
  }
  return said;
}

/** Five non-progressing turns: two aborts, a reject, a failure, and an open turn replaced during takeover. */
function fiveTurnsNowhere(run: GoalRun, firstTurn: number, tool: "classify" | "finish"): void {
  for (const n of [firstTurn, firstTurn + 1]) {
    run.turnStarted({ turn_id: turnId(n) });
    run.turnFailed("aborted", { usage: [0, 0] });
  }
  run.turnStarted({ turn_id: turnId(firstTurn + 2) });
  run.decide(tool, tool === "classify" ? SMALL_CLASSIFY() : FINISH(), { turn_id: turnId(firstTurn + 2) });
  run.reject("scope", "not_within_allowed_scope at /args/reason");
  run.turnStarted({ turn_id: turnId(firstTurn + 3) });
  run.turnFailed("invalid_decision", { usage: [10, 1] });
  run.turnStarted({ turn_id: turnId(firstTurn + 4) });
  // R2 C5/C-05 doesn't count a healthy in-flight turn. Replacing it makes its lack of progress observable.
  run.turnStarted({ turn_id: turnId(firstTurn + 5) });
}

// ---------- C3-RUN-01a ----------
it(`Scenario: ${S.RUN01A} [silent]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  const t = run.worker();
  expect(run.detect(), "freshly started: not silent yet").toBeNull();
  const d = run.detect(ms(run) + 121_000); // 121 s after worker.started, no worker.output since
  expect(d).toMatchObject({ detector: "silent", task_id: t, turn_id: null });
  expect(d.observed).toBeGreaterThanOrEqual(d.threshold);
  expect(d.threshold).toBe(120);
});

it(`Scenario: ${S.RUN01A} [worker-loop]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  for (let i = 0; i < 7; i++) run.output({ tool_signature: SIG, text: `tool call ${i}` });
  expect(run.detect(), "7 of 8").toBeNull();
  run.output({ tool_signature: SIG, text: "tool call 7" });
  const d = run.detect();
  expect(d).toMatchObject({ detector: "repeat_tool_signature", task_id: run.worker(), turn_id: null });
  expect(d.observed).toBeGreaterThanOrEqual(8);
});

it(`Scenario: ${S.RUN01A} [agent-loop]`, async () => {
  const run = await GoalRun.start();
  const preview = "{\"lines\":50}";
  for (const n of [1, 2]) {
    run.turnStarted({ turn_id: turnId(n) });
    for (let i = 0; i < 3; i++) run.toolCalled("get_goal", preview);
    run.turnFailed("aborted", { usage: [0, 0] });
  }
  expect(run.detect(), "6 of 8, across turns").toBeNull();
  run.turnStarted({ turn_id: turnId(3) });
  run.toolCalled("get_goal", preview);
  expect(run.detect(), "7 of 8").toBeNull();
  run.toolCalled("get_goal", preview);
  const d = run.detect();
  expect(d).toMatchObject({ detector: "repeat_tool_signature", task_id: null, turn_id: turnId(3) }); // the turn of the last call
  expect(d.observed).toBeGreaterThanOrEqual(8);
});

it(`Scenario: ${S.RUN01A} [no-progress]`, async () => {
  const run = await GoalRun.start();
  fiveTurnsNowhere(run, 1, "classify");
  const d = run.detect();
  expect(d).toMatchObject({ detector: "no_progress", task_id: null, turn_id: null });
  expect(d.observed).toBeGreaterThanOrEqual(5);
});

it(`Scenario: ${S.RUN01A} [reentry]`, async () => {
  const run = await GoalRun.start({ large: true });
  run.toLargeDispatch();
  expect(run.limits.guard_phase_reentry_n).toBe(6);
  expect(run.phase()).toBe("dispatch");
  expect(run.state.counters.phase_entries.dispatch).toBe(1);
  // The v1 one-replan cap keeps this normal two-step workflow from reaching six dispatch visits.
  // Construct the threshold observations on an otherwise genuine dispatch state.
  run.state = patchState(run.state, "counters.phase_entries.dispatch", 5);
  expect(run.detect(), "five entries do not fire").toBeNull();
  run.state = patchState(run.state, "counters.phase_entries.dispatch", 6);
  const d = run.detect();
  expect(d).toMatchObject({ detector: "phase_reentry", task_id: null, turn_id: null });
  expect(d.observed).toBeGreaterThanOrEqual(6);
});

// ---------- C3-RUN-01b ----------
/** `detectRunaway` after every event of a sequence already played on `run` (replayed from the log). */
function detectAtEveryStep(run: GoalRun): Any[] {
  const out: Any[] = [];
  for (let k = 1; k <= run.events.length; k++) {
    const state = run.m.Goal.rehydrate(run.events.slice(0, k), run.deps);
    out.push(run.m.detectRunaway(state, run.limits, run.events[k - 1].ts));
  }
  return out;
}

it(`Scenario: ${S.RUN01B} [heartbeat]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  run.tick = 10_000;
  for (let i = 0; i < 54; i++) run.output({ tool_signature: null, text: `heartbeat ${i}` }); // nine minutes
  expect(ms(run)).toBeGreaterThanOrEqual(540_000);
  expect(run.detect(), "a heartbeat counts as output").toBeNull();
  expect(detectAtEveryStep(run).filter((d) => d !== null), "never fires").toEqual([]);
});

it(`Scenario: ${S.RUN01B} [slow-progress]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  run.tick = 2_000;
  for (let s = 2; s <= 580; s += 2) {
    run.output({ text: `log line at ${s} s` });
    if (s === 100 || s === 300 || s === 500) run.progress((s * 7919).toString(16).padStart(40, "0"));
  }
  expect(run.events.filter((e: Any) => e.type === "worker.progress")).toHaveLength(3);
  expect(ms(run)).toBeGreaterThanOrEqual(580_000);
  expect(detectAtEveryStep(run).filter((d) => d !== null), "progressing: never fires").toEqual([]);
}, 60_000);

it(`Scenario: ${S.RUN01B} [small]`, async () => {
  const run = await GoalRun.start();
  run.toFinished();
  expect(run.events.filter((e: Any) => e.type === "agent.turn.started")).toHaveLength(3);
  expect(detectAtEveryStep(run).filter((d) => d !== null), "small → fixed never fires").toEqual([]);
});

it(`Scenario: ${S.RUN01B} [large]`, async () => {
  const run = await GoalRun.start({ large: true });
  run.toLargeDispatch();
  run.passStep("s1");
  run.failStep("s2", "crashed");
  run.agent("retry", { task_id: run.worker(), note: "again" });
  run.workerStarted();
  run.workerExited("crashed");
  run.agent("replan", { reason: "s2 again" });
  run.agent("submit_plan", { steps: [{ id: "s2", objective: "fix printer", depends_on: [], scope_globs: ["src/printer/**"], acceptance: "printer tests pass" }] });
  run.passStep("s2");
  run.reviewStarted();
  run.reviewPassed();
  run.agent("finish", { outcome: "fixed", summary: "done", evidence: [] });
  expect(run.phase()).toBe("finished");
  expect(run.events.filter((e: Any) => e.type === "policy.allowed" && e.payload.tool === "replan")).toHaveLength(1);
  expect(detectAtEveryStep(run).filter((d) => d !== null), "two steps and one replan never fire").toEqual([]);
});

it(`Scenario: ${S.RUN01B} [reviewing]`, async () => {
  const run = await GoalRun.start();
  run.toReviewRunning();
  expect(run.detect(ms(run) + 240_000), "no running Worker: silent does not apply").toBeNull();
});

it(`Scenario: ${S.RUN01B} [text-lookalike]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  for (let i = 0; i < 8; i++) run.output({ tool_signature: null, text: "the same text every time" });
  expect(run.detect(), "identical text with null signatures is not a loop").toBeNull();
});

it(`Scenario: ${S.RUN01B} [agent-normal-reads]`, async () => {
  const run = await GoalRun.start();
  const preview = "{\"lines\":50}";
  const fired: string[] = [];
  const check = (label: string) => {
    if (run.detect() !== null) fired.push(label);
  };
  // 2 aborted, 1 rejected, 1 failed, 1 successful turn; one get_goal at the start of each
  for (const n of [1, 2]) {
    run.turnStarted({ turn_id: turnId(n) });
    check(`T${n} started`);
    run.toolCalled("get_goal", preview);
    check(`T${n} read`);
    run.turnFailed("aborted", { usage: [0, 0] });
    check(`T${n} aborted`);
  }
  run.turnStarted({ turn_id: turnId(3) });
  check("T3 started");
  run.toolCalled("get_goal", preview);
  check("T3 read");
  run.decide("classify", { size: "small", reason: "x" }, { turn_id: turnId(3) });
  run.reject("scope", "not_within_allowed_scope at /args/reason");
  check("T3 rejected");
  run.turnStarted({ turn_id: turnId(4) });
  check("T4 started");
  run.toolCalled("get_goal", preview);
  check("T4 read");
  run.turnFailed("invalid_decision", { usage: [10, 1] });
  check("T4 failed");
  run.turnStarted({ turn_id: turnId(5) });
  check("T5 started");
  run.toolCalled("get_goal", preview);
  check("T5 read");
  run.decide("classify", { size: "small", reason: "x" }, { turn_id: turnId(5) });
  run.allow();
  check("T5 done");
  expect(run.phase()).toBe("dispatch");
  expect(fired, "a normal phase of five turns never fires (QUESTION Q-T-08)").toEqual([]);
});

// ---------- C3-RUN-02a ----------
it(`Scenario: ${S.RUN02A} [full]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  run.jump(ms(run) + 121_000);
  const said = escalate(run);
  expect(said.map((d) => d.level)).toEqual(["warn", "narrow_tools", "abort", "terminate", "revoke_lease", "stop"]);
  expect(run.phase()).toBe("stopped");
  expect(run.detect(), "after `stop` is recorded").toBeNull();
  expect(detectors(run).every((x) => x === "silent")).toBe(true);
});

it(`Scenario: ${S.RUN02A} [latched-after-exit]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  run.jump(ms(run) + 121_000);
  for (const level of ["warn", "narrow_tools", "abort", "terminate"]) run.guard(level, "silent");
  run.workerExited("killed"); // nothing runs any more: silent no longer holds
  expect(run.phase()).toBe("working");
  expect(run.detect()?.level, "still latched").toBe("revoke_lease");
  expect(run.detect()?.level, "the same answer until it is recorded").toBe("revoke_lease");
  run.guard("revoke_lease", "silent");
  expect(run.detect()?.level).toBe("stop");
  run.guard("stop", "silent");
  expect(run.phase()).toBe("stopped");
  expect(run.detect()).toBeNull();
  expect(levels(run).at(-1), "M10: the last one is `stop`").toBe("stop");
});

it(`Scenario: ${S.RUN02A} [cross-detector]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  for (let i = 0; i < 8; i++) run.output({ tool_signature: SIG, text: `tool call ${i}` });
  expect(run.detect()).toMatchObject({ detector: "repeat_tool_signature", level: "warn" });
  run.guard("warn", "repeat_tool_signature");
  expect(run.detect()).toMatchObject({ level: "narrow_tools" });
  run.guard("narrow_tools", "repeat_tool_signature");
  // the loop ends and the run progresses to finalize, where five turns get nowhere
  run.workerExited("exited");
  run.evidence();
  run.reviewStarted();
  run.reviewPassed();
  expect(run.phase()).toBe("finalize");
  expect(run.detect(), "the repeat episode is over and nothing is latched").toBeNull();
  fiveTurnsNowhere(run, 10, "finish");
  expect(run.detect()).toMatchObject({ detector: "no_progress", level: "abort" }); // not `warn`: the ladder never goes back
});

it(`Scenario: ${S.RUN02A} [resource]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  run.guard("terminate", "resource_output");
  run.workerExited("crashed");
  expect(run.phase()).toBe("stopped");
  expect(run.proj().stop_reason).toBe("runaway_detected");
  expect(run.detect()).toBeNull();
});

it(`Scenario: ${S.RUN02A} [l0-cross-batch]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  run.guard("terminate", "resource_output");
  const cut = run.events.length; // the scheduler's batch boundary falls here: the exit is not folded yet
  const state = run.rehydrate(cut);
  expect(run.m.projection(state).state).toBe("working");
  expect(run.m.detectRunaway(state, run.limits, run.events[cut - 1].ts), "not revoke_lease: L0 is not on the ladder").toBeNull();
});

it(`Scenario: ${S.RUN02A} [l0-restart]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  run.guard("terminate", "resource_output");
  const cut = run.events.length;
  const fresh = await GoalRun.start(); // a new host, rehydrated to the cursor
  const state = fresh.m.Goal.rehydrate(run.events.slice(0, cut), fresh.deps);
  expect(fresh.m.detectRunaway(state, fresh.limits, run.events[cut - 1].ts)).toBeNull();
  run.workerExited("crashed");
  const folded = fresh.m.step(state, run.events[cut], fresh.deps);
  expect(fresh.m.projection(folded.state)).toMatchObject({ state: "stopped", stop_reason: "runaway_detected" });
  expect(fresh.m.detectRunaway(folded.state, fresh.limits, run.events[cut].ts)).toBeNull();
  expect(guardEvents(run), "the only guard.escalated from start to end").toHaveLength(1);
});

it(`Scenario: ${S.RUN02A} [clears-before-abort]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  run.jump(ms(run) + 121_000);
  run.guard("warn", "silent");
  expect(run.detect()?.level).toBe("narrow_tools");
  run.output({ text: "back at work" }); // the Worker resumed: silent no longer holds
  expect(run.detect(), "not latched below abort: the episode may simply end").toBeNull();
});
