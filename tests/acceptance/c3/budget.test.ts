// C3-BUD-01a, C3-BUD-02a, C3-BUD-03a (specs/budget-scope-ids.md)
import { expect, it } from "vitest";
import { drafts, enqueues, needDecisions, variantOf } from "../../helpers/c3/effects.js";
import { turnId } from "../../helpers/c3/ids.js";
import { SMALL_CLASSIFY, SMALL_DISPATCH, GoalRun, deepEffects } from "../../helpers/c3/run.js";
import { orch } from "../../helpers/c3/sut.js";
import { S } from "./cases/common.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const plain = (v: Any) => JSON.parse(JSON.stringify(v));
const BUDGET_KEYS = ["max_tokens", "max_agent_turns", "max_worker_runs", "max_wall_clock_s"];
const isBudget = (o: Any) => o && typeof o === "object" && !("error" in o) && BUDGET_KEYS.every((k) => typeof o[k] === "number");

// ---------- C3-BUD-01a ----------
const DEFAULT_BUDGET = { max_tokens: 300000, max_agent_turns: 16, max_worker_runs: 6, max_wall_clock_s: 1800 };
const MERGE_ROWS: Array<[string, Any, Any]> = [
  ["lower", { max_tokens: 1000 }, { max_tokens: 1000 }],
  ["none", undefined, {}],
  ["above", { max_worker_runs: 100 }, "max_worker_runs"],
  ["zero", { max_agent_turns: 0 }, "max_agent_turns"],
  ["fraction", { max_tokens: 1.5 }, "max_tokens"],
  ["negative", { max_tokens: -3 }, "max_tokens"],
  ["string", { max_wall_clock_s: "60" }, "max_wall_clock_s"],
];

for (const [row, request, expected] of MERGE_ROWS) {
  it(`Scenario: ${S.BUD01A} [${row}]`, async () => {
    const mergeBudget = await orch("mergeBudget");
    const defaults = { ...DEFAULT_BUDGET };
    const out = plain(request === undefined ? mergeBudget(defaults) : mergeBudget(defaults, request));
    if (typeof expected === "string") {
      expect(isBudget(out), `${row}: an error, not a budget`).toBe(false);
      expect(JSON.stringify(out), `${row}: the error names the dimension`).toContain(expected);
    } else {
      expect(out, row).toEqual({ ...DEFAULT_BUDGET, ...expected });
    }
    expect(defaults, "defaults are not mutated").toEqual(DEFAULT_BUDGET);
  });
}

// ---------- C3-BUD-02a ----------
const spentTokens = (run: GoalRun) => run.proj().spent.tokens;

it(`Scenario: ${S.BUD02A} [settle-down]`, async () => {
  const run = await GoalRun.start();
  run.turnStarted({ reserved: 60000 });
  expect(spentTokens(run), "after the turn started").toBe(60000);
  run.decide("classify", SMALL_CLASSIFY(), { usage: [100, 20] });
  expect(spentTokens(run), "after settlement").toBe(120);
});

it(`Scenario: ${S.BUD02A} [settle-two-turns]`, async () => {
  const run = await GoalRun.start();
  run.turnStarted({ reserved: 60000 });
  run.decide("classify", SMALL_CLASSIFY(), { usage: [100, 20] });
  run.turnStarted({ turn_id: turnId(2), reserved: 60000 });
  expect(spentTokens(run)).toBe(60120);
  run.turnFailed("invalid_decision", { usage: [50, 5] });
  expect(spentTokens(run)).toBe(175);
});

it(`Scenario: ${S.BUD02A} [timer-no-refund]`, async () => {
  const run = await GoalRun.start();
  run.turnStarted({ reserved: 60000 });
  const fired = run.fire(`turn:${run.turn?.id}`); // #26: agent.turn.failed(turn_timeout, 0/0)
  expect(drafts(fired.effects, "agent.turn.failed")[0]?.payload.usage).toEqual({ input_tokens: 0, output_tokens: 0 });
  expect(spentTokens(run)).toBe(60000);
});

it(`Scenario: ${S.BUD02A} [timer-late-real]`, async () => {
  const run = await GoalRun.start();
  const t1 = turnId(1);
  run.turnStarted({ turn_id: t1, reserved: 60000 });
  run.fire(`turn:${t1}`);
  expect(spentTokens(run)).toBe(60000);
  run.decide("classify", SMALL_CLASSIFY(), { turn_id: t1, usage: [30, 10] }); // late real result of the timer-closed turn
  expect(spentTokens(run)).toBe(60000);
});

it(`Scenario: ${S.BUD02A} [crash-rerun]`, async () => {
  const run = await GoalRun.start();
  run.turnStarted({ turn_id: turnId(1), reserved: 60000 }); // committed; the host crashes before the decision
  run.turnStarted({ turn_id: turnId(2), reserved: 60000 }); // the new host takes over with the same attempt and awaiting_seq
  run.decide("classify", SMALL_CLASSIFY(), { turn_id: turnId(2), usage: [100, 0] });
  expect(spentTokens(run)).toBe(60100);
});

it(`Scenario: ${S.BUD02A} [duplicate-same]`, async () => {
  const run = await GoalRun.start();
  run.turnStarted({ reserved: 60000 });
  run.decide("classify", SMALL_CLASSIFY(), { usage: [40, 0] });
  expect(spentTokens(run)).toBe(40);
  run.turnFailed("invalid_decision", { usage: [30, 10] }); // duplicate result of the same turn
  expect(spentTokens(run)).toBe(40);
});

it(`Scenario: ${S.BUD02A} [started-runs]`, async () => {
  const run = await GoalRun.start();
  run.toDispatch();
  run.turnStarted();
  run.decide("dispatch", SMALL_DISPATCH());
  const allowed = run.allow(); // #12
  expect(allowed.cascade.map((r) => r.event.type)).toContain("task.created");
  expect(run.proj().spent.worker_runs, "after the dispatch was allowed").toBe(0);
  run.workerStarted(); // #27
  expect(run.proj().spent.worker_runs, "after worker.started").toBe(1);
  run.workerExited("exited");
  run.evidence(); // a review task is created: it is not a Worker run
  expect(run.proj().spent.worker_runs).toBe(1);
  expect(run.reviewOrder).toHaveLength(1);
});

it(`Scenario: ${S.BUD02A} [wall]`, async () => {
  const run = await GoalRun.start();
  expect(run.events[0].ts).toBe("2026-11-27T10:00:00.000Z");
  run.turnStarted();
  run.feed("agent.tool.called", { turn_id: run.turn?.id, step: 1, tool: "get_goal", args_preview: "{}" }, {}, 125_900);
  expect(run.last().event.ts).toBe("2026-11-27T10:02:05.900Z");
  expect(run.proj().spent.wall_clock_s).toBe(125);
  const a = run.m.Goal.rehydrate(run.events, run.deps);
  const b = run.m.Goal.rehydrate(run.events, run.deps);
  expect(run.m.projection(a).spent.wall_clock_s).toBe(125);
  expect(run.m.projection(b).spent.wall_clock_s).toBe(125);
  expect(a).toEqual(b);
});

it(`Scenario: ${S.BUD02A} [wall-exhausted]`, async () => {
  const run = await GoalRun.start({ budget: { max_wall_clock_s: 120 } });
  const fired = run.fire("goal:wallclock", {}, 121_500);
  const exhausted = drafts(fired.effects, "budget.exhausted");
  expect(exhausted.map((d) => d.payload)).toEqual([{ dimension: "wall_clock", limit: 120, spent: 121 }]);
  expect(run.phase()).toBe("stopped");
  expect(run.proj().stop_reason).toBe("budget_exhausted");
});

// ---------- C3-BUD-03a ----------
it(`Scenario: ${S.BUD03A} [last-turn]`, async () => {
  const run = await GoalRun.start({ budget: { max_agent_turns: 3 } });
  run.toFinished(); // classify, dispatch, finalize: exactly three turns
  expect(eventsOf(run, "agent.turn.started")).toHaveLength(3);
  expect(run.phase()).toBe("finished");
  expect(run.proj().outcome).toBe("fixed");
  expect(run.allEffects().some((e: Any) => variantOf(e) === "emit" && e.draft?.type === "budget.exhausted")).toBe(false);
});

it(`Scenario: ${S.BUD03A} [turn-over]`, async () => {
  const run = await GoalRun.start({ budget: { max_agent_turns: 2 } });
  run.agent("classify", SMALL_CLASSIFY());
  run.turnStarted();
  run.decide("dispatch", SMALL_DISPATCH());
  run.allow();
  run.turnStarted(); // a third start with max_agent_turns = 2 (C4's pre-check missing)
  expect(run.allEffects().filter((e: Any) => variantOf(e) === "emit" && e.draft?.type === "budget.exhausted").map((e) => e.draft.payload)).toEqual([
    { dimension: "agent_turns", limit: 2, spent: 3 },
  ]);
  expect(run.phase()).toBe("stopped");
  expect(run.proj().stop_reason).toBe("budget_exhausted");
  expect(run.last().effects.some((e: Any) => variantOf(e) === "schedule_timer"), "no turn timer for the refused turn").toBe(false);
});

it(`Scenario: ${S.BUD03A} [failure-settles]`, async () => {
  const run = await GoalRun.start({ budget: { max_tokens: 100 } });
  expect(spentTokens(run)).toBe(0);
  run.turnStarted({ reserved: 100 });
  run.turnFailed("invalid_decision", { usage: [20, 0] });
  expect(spentTokens(run)).toBe(20);
  expect(run.phase()).toBe("classify");
  expect(needDecisions(run.last().effects).map((n: Any) => [n.phase, n.attempt])).toEqual([["classify", 2]]);
});

it(`Scenario: ${S.BUD03A} [failure-exhausts]`, async () => {
  const run = await GoalRun.start({ budget: { max_tokens: 100 } });
  run.turnStarted({ reserved: 10 });
  run.decide("classify", SMALL_CLASSIFY(), { usage: [90, 0] }); // 90 charged so far
  run.allow();
  expect(spentTokens(run)).toBe(90);
  run.turnStarted({ reserved: 10 });
  const failed = run.turnFailed("invalid_decision", { usage: [20, 0] });
  expect(spentTokens(run)).toBe(110);
  expect(run.phase()).toBe("stopped");
  expect(run.proj().stop_reason).toBe("budget_exhausted");
  expect(needDecisions(deepEffects(failed))).toEqual([]);
});

it(`Scenario: ${S.BUD03A} [last-worker]`, async () => {
  const run = await GoalRun.start({ budget: { max_worker_runs: 1 } });
  run.toRecoverAfterReject(); // the one run completed; the review was rejected
  expect(run.proj().spent.worker_runs).toBe(1);
  const retry = run.agentChecked("retry", { task_id: run.worker(0), note: "second attempt" });
  expect(retry.result).toMatchObject({ allow: false, rule: "budget" });
  expect(retry.result.detail.startsWith("worker_runs_exhausted")).toBe(true);
  expect(drafts(run.allEffects(), "budget.exhausted").map((d) => d.payload)).toEqual([{ dimension: "worker_runs", limit: 1, spent: 1 }]);
  expect(run.phase()).toBe("stopped");
  expect(run.proj().stop_reason).toBe("budget_exhausted");
  expect(enqueues(run.allEffects(), "start_worker")).toHaveLength(1);
});

it(`Scenario: ${S.BUD03A} [after-terminal]`, async () => {
  const run = await GoalRun.start({ budget: { max_tokens: 60000 } });
  run.agent("classify", SMALL_CLASSIFY(), { reserved: 1000 });
  run.agent("dispatch", SMALL_DISPATCH(), { reserved: 1000 });
  run.kill();
  expect(run.phase()).toBe("stopped");
  const before = run.proj().spent;
  // R36/R50 exclude post-terminal starts and decisions from billing. Existing charges remain.
  run.workerStarted();
  run.feed("agent.turn.started", { turn_id: turnId(9), phase: "dispatch", attempt: 1, awaiting_seq: 2, prompt_version: "p1", reserved_tokens: 50000 });
  run.feed("agent.decision", { turn_id: turnId(9), decision: { tool: "dispatch", args: SMALL_DISPATCH() }, usage: { input_tokens: 200000, output_tokens: 0 } });
  expect(run.proj().spent).toMatchObject({ tokens: before.tokens, agent_turns: before.agent_turns, worker_runs: before.worker_runs });
  expect(run.allEffects().some((e: Any) => variantOf(e) === "emit" && e.draft?.type === "budget.exhausted"), "no budget.exhausted after terminal").toBe(false);
  expect(run.phase()).toBe("stopped");
  expect(run.proj().stop_reason).toBe("kill_switch");
});

function eventsOf(run: GoalRun, type: string): Any[] {
  return run.events.filter((e: Any) => e.type === type);
}
