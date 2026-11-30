// C3-COR-01a, C3-COR-01b, C3-COR-02a, C3-COR-02b, C3-COR-03a, C3-REC-01a, C3-REC-02a (specs/correlation-and-recovery.md)
import { expect, it } from "vitest";
import { GoalRun, deepEffects } from "../../helpers/c3/run.js";
import { drafts, enqueues, scheduled, variantOf } from "../../helpers/c3/effects.js";
import { goalId, outboxId, turnId } from "../../helpers/c3/ids.js";
import { CANCEL, EMIT, ENQ, ND, S, SCHED, expectEffects } from "./cases/common.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const seq = (rec: Any) => rec.event.goal_seq;
const T1 = turnId(1);
const T2 = turnId(2);
const WALL = "goal:wallclock";

/** A small run whose review r1 timed out (#41) and is therefore in `recover`. */
async function reviewTimedOut(): Promise<GoalRun> {
  const run = await GoalRun.start();
  run.toReviewRunning();
  run.fire(`review:${run.review()}`);
  expect(run.phase()).toBe("recover");
  return run;
}
/** A small run whose Worker timed out (timer → exit) and is therefore in `recover`. */
async function workerTimedOut(): Promise<GoalRun> {
  const run = await GoalRun.start();
  run.toRunning();
  run.fire(`worker:${run.worker()}`);
  run.workerExited("killed");
  expect(run.phase()).toBe("recover");
  return run;
}
const reviewPassedFields = (run: GoalRun, o: Any = {}) => ({ ...run.reviewFields(run.review()), checks: [], ...o });

const unknownStop = (run: GoalRun, rec: Any, cancels: string[], stops: string[] = []) => {
  expect(run.phase(), "unknown → stopped").toBe("stopped");
  expectEffects(rec, [EMIT("goal.stopped", "internal_error"), ...stops.map((t) => ENQ(`stop_worker:${t}`, "stop", 5000)), ...[...cancels].sort().map(CANCEL)]);
  const d = drafts(rec.effects, "goal.stopped")[0];
  expect(d.payload.reason).toBe("internal_error");
  expect(d.payload.summary).toContain("unknown_reference");
  expect(run.allEffects().some((e: Any) => variantOf(e) === "emit" && e.draft?.type === "goal.finished"), "no goal.finished").toBe(false);
  expect(deepEffects(rec).some((e: Any) => variantOf(e) === "emit" && e.draft?.type === "task.created" && e.draft?.payload?.role === "reviewer"), "no new review task").toBe(false);
  return d;
};

// ---------- C3-COR-01a ----------
it(`Scenario: ${S.COR01A} [review-late-recover]`, async () => {
  const run = await reviewTimedOut();
  const r1 = run.review();
  expectEffects(run.reviewPassed(), [], "stale");
  expect(run.phase()).toBe("recover");
  expect(run.taskView(r1), "r1 stays failed").toMatchObject({ state: "failed" });
});

it(`Scenario: ${S.COR01A} [review-late-next]`, async () => {
  const run = await reviewTimedOut();
  const r1 = run.review();
  run.agent("retry", { task_id: run.worker(0), note: "again" });
  run.workerStarted();
  expect(run.phase()).toBe("working");
  expectEffects(run.reviewPassed({ task: r1 }), [], "stale for the next task too"); // r1's own fields: retired, not unknown
  expect(run.phase()).toBe("working");
  expect(run.taskView(r1).state).toBe("failed");
});

it(`Scenario: ${S.COR01A} [evidence-after-timeout-exit]`, async () => {
  const run = await workerTimedOut();
  const t1 = run.worker();
  expectEffects(run.evidence({ task: t1, scope_ok: true }), [], "stale");
  expect(run.phase()).toBe("recover");
  expect(run.taskView(t1).state).toBe("failed");
});

it(`Scenario: ${S.COR01A} [evidence-old-task]`, async () => {
  const run = await workerTimedOut();
  const t1 = run.worker(0);
  run.agent("retry", { task_id: t1, note: "again" });
  run.workerStarted();
  expectEffects(run.evidence({ task: t1 }), [], "stale");
  expect(run.phase()).toBe("working");
  expect(enqueues(run.allEffects(), "run_review")).toHaveLength(0);
});

it(`Scenario: ${S.COR01A} [exit-duplicate]`, async () => {
  const run = await GoalRun.start();
  run.toReviewing();
  expectEffects(run.workerExited("crashed"), [], "duplicate");
  expect(run.phase()).toBe("reviewing");
  expect(run.taskView(run.worker()).state).toBe("succeeded");
});

it(`Scenario: ${S.COR01A} [turn-start-duplicate]`, async () => {
  const run = await GoalRun.start();
  run.turnStarted({ turn_id: T1 });
  const generation = run.timers.get(`turn:${T1}`)?.generation;
  const again = run.turnStarted({ turn_id: T1 }); // same turn_id, a new envelope
  expect(again.event.goal_seq).toBe(3);
  expectEffects(again, [], "duplicate");
  expect(run.phase()).toBe("classify");
  expect(scheduled(run.last().effects)).toEqual([]);
  expect(run.timers.get(`turn:${T1}`)?.generation, "turn:T1 is not re-armed").toBe(generation);
});

it(`Scenario: ${S.COR01A} [timer-cancelled]`, async () => {
  const run = await GoalRun.start();
  run.toReviewing(); // #30 cancelled worker:<t1>
  expect(run.timers.get(`worker:${run.worker()}`)?.status).toBe("cancelled");
  expectEffects(run.fire(`worker:${run.worker()}`), [], "stale");
  expect(run.phase()).toBe("reviewing");
  expect(enqueues(run.allEffects(), "stop_worker")).toHaveLength(0);
});

it(`Scenario: ${S.COR01A} [turn-second-result]`, async () => {
  const run = await GoalRun.start();
  run.turnStarted();
  run.decide("classify", { size: "small", reason: "single failing unit test" });
  expectEffects(run.turnFailed("invalid_decision"), [], "duplicate");
  expect(run.phase()).toBe("classify");
  // turn_failures did not move: the next real failure is still the first of the phase
  run.reject("scope", "not_within_allowed_scope at /args/reason");
  run.turnStarted();
  expectEffects(run.turnFailed("invalid_decision"), [CANCEL(`turn:${run.turn?.id}`), ND("classify", 3, seq(run.last()), ["classify", "stop"])], "a first failure");
});

it(`Scenario: ${S.COR01A} [turn-late-decision]`, async () => {
  const run = await GoalRun.start();
  run.turnStarted({ turn_id: T1, reserved: 60000 });
  const fired = run.fire(`turn:${T1}`); // #26 → need_decision(attempt 2); 60000 charged, not refunded
  const failedSeq = fired.cascade[0].event.goal_seq;
  expect(run.proj().awaiting).toEqual({ phase: "classify", attempt: 2, awaiting_seq: failedSeq });
  expectEffects(run.decide("classify", { size: "small", reason: "x" }, { turn_id: T1, usage: [30, 10] }), [], "duplicate");
  expect(run.proj().spent.tokens, "charged per C3-BUD-02: never more than already charged").toBe(60000);
  expect(run.proj().awaiting, "unchanged").toEqual({ phase: "classify", attempt: 2, awaiting_seq: failedSeq });
});

// ---------- C3-COR-01b ----------
it(`Scenario: ${S.COR01B} [exit-wrong-command]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  const t = run.worker();
  run.fire(`worker:${t}`); // o1 = start (already registered), o2 = the timeout stop
  const o2 = run.outboxFor(`stop_worker:${t}`);
  const rec = run.workerExited("killed", { outbox: o2 }); // worker.exited always names the start command
  unknownStop(run, rec, [WALL], [t]);
  expect(enqueues(rec.effects, "stop_worker").map((e: Any) => e.idem_key), "the exit did not count").toEqual([`stop_worker:${t}`]);
});

it(`Scenario: ${S.COR01B} [review-wrong-head-step]`, async () => {
  const run = await GoalRun.start();
  run.toReviewRunning();
  const rec = run.reviewPassed({ fields: reviewPassedFields(run, { head: "a".repeat(40) }) });
  unknownStop(run, rec, [WALL, `review:${run.review()}`]);
});

it(`Scenario: ${S.COR01B} [review-wrong-head-final]`, async () => {
  const run = await GoalRun.start({ large: true });
  run.toLargeDispatch();
  run.passStep("s1");
  run.passStep("s2");
  run.reviewStarted();
  expect(run.phase()).toBe("final_review");
  const rec = run.reviewPassed({ fields: reviewPassedFields(run, { head: "a".repeat(40) }) });
  unknownStop(run, rec, [WALL, `review:${run.review()}`]);
  expect(enqueues(run.allEffects(), "run_review")).toHaveLength(3);
});

it(`Scenario: ${S.COR01B} [review-wrong-outbox]`, async () => {
  const run = await GoalRun.start();
  run.toReviewRunning();
  const registered = run.task(run.review()).reviewOutbox;
  const stranger = outboxId(9);
  expect(stranger).not.toBe(registered);
  const rec = run.reviewPassed({ fields: reviewPassedFields(run, { outbox_id: stranger }) });
  unknownStop(run, rec, [WALL, `review:${run.review()}`]);
});

it(`Scenario: ${S.COR01B} [evidence-before-exit]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  const t = run.worker();
  unknownStop(run, run.evidence(), [WALL, `worker:${t}`], [t]);
});

it(`Scenario: ${S.COR01B} [timer-wrong-purpose]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  const t = run.worker();
  unknownStop(run, run.fire(`worker:${t}`, { purpose: "review_timeout" }), [WALL, `worker:${t}`], [t]);
});

it(`Scenario: ${S.COR01B} [timer-wrong-generation]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  const t = run.worker();
  unknownStop(run, run.fire(`worker:${t}`, { generation: 2 }), [WALL, `worker:${t}`], [t]);
});

it(`Scenario: ${S.COR01B} [timer-wrong-ref]`, async () => {
  const run = await GoalRun.start();
  unknownStop(run, run.fire(WALL, { ref: goalId(99) }), [WALL]);
});

it(`Scenario: ${S.COR01B} [dead-wrong-kind]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  const t = run.worker();
  run.fire(`worker:${t}`);
  const o5 = run.outboxFor(`stop_worker:${t}`);
  const rec = run.dead("stop_worker", "claims_exhausted", { task: t, outbox: o5, kind: "start_worker" });
  unknownStop(run, rec, [WALL], [t]); // the worker timer already fired; the task never exited
});

it(`Scenario: ${S.COR01B} [policy-wrong-tool]`, async () => {
  const run = await GoalRun.start();
  run.turnStarted();
  run.decide("classify", { size: "small", reason: "single failing unit test" });
  const rec = run.allow({ tool: "dispatch" }); // the decision (#6) already cancelled turn:T1
  unknownStop(run, rec, [WALL]);
});

// ---------- C3-COR-02a ----------
it(`Scenario: ${S.COR02A} [superseded]`, async () => {
  const run = await GoalRun.start();
  run.turnStarted({ turn_id: T1 });
  run.turnStarted({ turn_id: T2 }); // takeover with the same attempt and awaiting_seq
  expectEffects(run.turnFailed("turn_timeout", { turn_id: T1, usage: [0, 0] }), [], "stale");
  expect(run.proj().awaiting, "awaiting unchanged").toEqual({ phase: "classify", attempt: 1, awaiting_seq: 1 });
  // the current turn is T2: its result closes the awaiting decision
  const rec = run.decide("classify", { size: "small", reason: "x" }, { turn_id: T2 });
  expectEffects(rec, [CANCEL(`turn:${T2}`)]);
  run.allow();
  expect(run.phase()).toBe("dispatch");
});

it(`Scenario: ${S.COR02A} [aborted-keeps]`, async () => {
  const run = await GoalRun.start();
  run.turnStarted();
  expect(run.proj().awaiting).toEqual({ phase: "classify", attempt: 1, awaiting_seq: 1 });
  const rec = run.turnFailed("aborted", { usage: [0, 0] });
  expect(seq(rec)).toBeGreaterThan(1);
  expectEffects(rec, [CANCEL(`turn:${T1}`), ND("classify", 1, 1, ["classify", "stop"])]);
  expect(run.proj().awaiting).toEqual({ phase: "classify", attempt: 1, awaiting_seq: 1 });
});

it(`Scenario: ${S.COR02A} [aborted-takeover]`, async () => {
  const run = await GoalRun.start();
  run.turnStarted();
  run.turnFailed("aborted", { usage: [0, 0] });
  const rec = run.turnStarted({ turn_id: T2, attempt: 1, awaiting_seq: 1 });
  expectEffects(rec, [SCHED(`turn:${T2}`, run.limits.turn_timeout_ms, "turn_timeout")], "current: #4");
  expect(run.phase()).toBe("classify");
  run.decide("classify", { size: "small", reason: "x" }, { turn_id: T2 });
  run.allow();
  expect(run.phase(), "T2 is the current turn").toBe("dispatch");
});

it(`Scenario: ${S.COR02A} [older-attempt]`, async () => {
  const run = await GoalRun.start();
  run.turnStarted();
  run.decide("classify", { size: "small", reason: "x" });
  run.reject("scope", "not_within_allowed_scope at /args/reason");
  expect(run.proj().awaiting?.attempt).toBe(2);
  const rec = run.turnStarted({ attempt: 1, awaiting_seq: 1 });
  expect(run.phase()).toBe("stopped");
  expect(drafts(rec.effects, "goal.stopped")[0]?.payload).toMatchObject({ reason: "internal_error", summary: expect.stringContaining("turn_mismatch") });
});

it(`Scenario: ${S.COR02A} [rejected-anchor]`, async () => {
  const run = (await GoalRun.start()).toDispatch();
  run.turnStarted();
  run.decide("dispatch", { objective: "fix", scope_globs: ["src/**"] });
  const rec = run.reject("scope", "not_within_allowed_scope at /args/scope_globs/0");
  expectEffects(rec, [ND("dispatch", 2, seq(rec), ["dispatch", "stop"])], "nothing to cancel: the decision (#6) closed the turn");
  expect(run.proj().awaiting).toEqual({ phase: "dispatch", attempt: 2, awaiting_seq: seq(rec) });
});

it(`Scenario: ${S.COR02A} [turn-timer-open]`, async () => {
  const run = await GoalRun.start();
  run.turnStarted();
  const rec = run.fire(`turn:${T1}`);
  const failed = drafts(rec.effects, "agent.turn.failed")[0];
  expect(failed?.payload).toMatchObject({ turn_id: T1, kind: "turn_timeout", usage: { input_tokens: 0, output_tokens: 0 } });
  expectEffects(rec, [EMIT("agent.turn.failed", "turn_timeout"), ND("classify", 2, rec.cascade[0].event.goal_seq, ["classify", "stop"])]);
});

it(`Scenario: ${S.COR02A} [turn-timer-decided]`, async () => {
  const run = await GoalRun.start();
  run.turnStarted();
  run.decide("classify", { size: "small", reason: "x" });
  expect(run.timers.get(`turn:${T1}`)?.status).toBe("cancelled");
  expectEffects(run.fire(`turn:${T1}`), [], "stale");
  expect(run.phase()).toBe("classify");
});

it(`Scenario: ${S.COR02B}`, async () => {
  const run = await GoalRun.start();
  for (const id of [T1, T2]) {
    run.turnStarted({ turn_id: id });
    expectEffects(run.turnFailed("aborted", { usage: [0, 0] }), [CANCEL(`turn:${id}`), ND("classify", 1, 1, ["classify", "stop"])]);
  }
  run.turnStarted({ turn_id: turnId(3) });
  const rec = run.turnFailed("aborted", { usage: [0, 0] });
  expect(run.phase()).toBe("stopped");
  expect(drafts(rec.effects, "goal.stopped")[0]?.payload).toMatchObject({ reason: "internal_error", summary: expect.stringContaining("abort_loop") });
});

// ---------- C3-COR-03a ----------
it(`Scenario: ${S.COR03A} [crash]`, async () => {
  const run = await GoalRun.start();
  run.turnStarted();
  const p = run.m.projection(run.rehydrate());
  expect(p.awaiting).toEqual({ phase: "classify", attempt: 1, awaiting_seq: 1 });
  expect(p.needs_turn).toBe(true);
});

it(`Scenario: ${S.COR03A} [rerun]`, async () => {
  const run = await GoalRun.start();
  run.turnStarted({ turn_id: T1 });
  run.turnStarted({ turn_id: T2 });
  run.decide("classify", { size: "small", reason: "x" }, { turn_id: T2 });
  const rec = run.allow();
  const p = run.m.projection(run.rehydrate());
  expect(p.awaiting).toEqual({ phase: "dispatch", attempt: 1, awaiting_seq: seq(rec) });
  expect(p.needs_turn).toBe(true);
  expect(p.spent.agent_turns).toBe(2);
  expect(run.timers.get(`turn:${T1}`)?.status).toBe("cancelled");
});

it(`Scenario: ${S.COR03A} [terminal]`, async () => {
  const run = (await GoalRun.start()).toDispatch();
  run.turnStarted();
  run.kill();
  const p = run.m.projection(run.rehydrate());
  expect(p.awaiting).toBeNull();
  expect(p.needs_turn).toBe(false);
  const other = await GoalRun.start();
  other.toRunning();
  other.exhausted("tokens", 1, 2);
  expect(other.m.projection(other.rehydrate())).toMatchObject({ awaiting: null, needs_turn: false });
});

// ---------- C3-REC-01a ----------
it(`Scenario: ${S.REC01A} [suffix]`, async () => {
  const run = await GoalRun.start();
  run.toExited();
  const cursor = run.events.length;
  const evidence = { task_id: run.worker(), outbox_id: run.startOutbox(), diff_artifact: "artifact:" + "d".repeat(64), files: [{ path: "src/cart.ts", added: 1, removed: 1 }], scope_ok: true, out_of_scope: [], result_commit: "c".repeat(39) + "1", argv_artifact: null, worker_report: null };
  const state = run.m.Goal.rehydrate(run.events.slice(0, cursor), run.deps);
  expect(run.m.projection(state).state).toBe("working");
  const out = run.m.step(state, run.envelope("task.evidence", evidence), run.deps);
  expect(run.m.projection(out.state).state).toBe("reviewing");
  const created = out.effects.filter((e: Any) => variantOf(e) === "emit" && e.draft?.type === "task.created");
  const review = out.effects.filter((e: Any) => variantOf(e) === "enqueue" && String(e.idem_key).startsWith("run_review:"));
  const timers = out.effects.filter((e: Any) => variantOf(e) === "schedule_timer");
  expect(created).toHaveLength(1);
  expect(review).toHaveLength(1);
  expect(timers.map((e: Any) => e.key)).toEqual([`review:${created[0].draft.payload.task_id}`]);
  expect(out.effects.filter((e: Any) => variantOf(e) === "cancel_timer").map((e: Any) => e.key)).toEqual([`worker:${run.worker()}`]);
  expect(out.effects).toHaveLength(4);
});

it(`Scenario: ${S.REC01A} [restep]`, async () => {
  const run = await GoalRun.start();
  run.toExited();
  const ev = run.envelope("task.evidence", {
    task_id: run.worker(), outbox_id: run.startOutbox(), diff_artifact: "artifact:" + "d".repeat(64), files: [], scope_ok: true, out_of_scope: [],
    result_commit: "c".repeat(39) + "1", argv_artifact: null, worker_report: null,
  });
  const once = run.m.step(run.state, ev, run.deps);
  expect(run.m.projection(once.state).state).toBe("reviewing");
  const twice = run.m.step(once.state, ev, run.deps);
  expect(twice.effects, "duplicate: no effects").toEqual([]);
  expect(twice.state).toEqual(once.state);
});

it(`Scenario: ${S.REC01A} [no-reschedule]`, async () => {
  const run = await GoalRun.start();
  run.turnStarted();
  const started = run.events.at(-1);
  const state = run.m.Goal.rehydrate(run.events, run.deps);
  const again = run.m.step(state, started, run.deps);
  expect(again.effects, "duplicate: nothing, in particular no schedule_timer").toEqual([]);
  expect(again.state).toEqual(state);
});

// ---------- C3-REC-02a ----------
it(`Scenario: ${S.REC02A} [worker]`, async () => {
  for (const reason of ["timeout", "killed", "exited"]) {
    const run = await GoalRun.start();
    run.toRunning();
    const t = run.worker();
    expectEffects(run.fire(`worker:${t}`), [ENQ(`stop_worker:${t}`, "timeout", 5000)]);
    expectEffects(run.workerExited(reason), [ND("recover", 1, run.last().event.goal_seq, ["retry", "stop"])], `${reason}: recover`);
    expect(run.phase(), reason).toBe("recover");
    // the recover reason is timeout: the same thing happening to the retry stops as worker_timeout
    run.agent("retry", { task_id: t, note: "again" });
    const t2 = run.worker();
    run.workerStarted();
    run.fire(`worker:${t2}`);
    run.workerExited(reason);
    expect(run.proj().stop_reason, `${reason}`).toBe("worker_timeout");
  }
});

it(`Scenario: ${S.REC02A} [review]`, async () => {
  const run = await GoalRun.start();
  run.toReviewRunning();
  const r = run.review();
  expectEffects(run.fire(`review:${r}`), [ND("recover", 1, run.last().event.goal_seq, ["retry", "stop"])]);
  expect(run.phase()).toBe("recover");
  expect(run.taskView(r).state, "r1 retired").toBe("failed");
  expectEffects(run.reviewPassed(), [], "a late result is stale");
});

it(`Scenario: ${S.REC02A} [goal]`, async () => {
  const run = await GoalRun.start();
  run.toWorking();
  const t = run.worker();
  run.workerStarted();
  const rec = run.fire(WALL, {}, 1_900_000);
  expectEffects(rec, [
    EMIT("budget.exhausted", "wall_clock"), EMIT("goal.stopped", "budget_exhausted"), ENQ(`stop_worker:${t}`, "stop", 5000), CANCEL(`worker:${t}`),
  ]);
  expect(run.proj().stop_reason).toBe("budget_exhausted");
  expect(drafts(rec.effects, "budget.exhausted")[0].payload).toEqual({ dimension: "wall_clock", limit: 1800, spent: 1900 });
});
