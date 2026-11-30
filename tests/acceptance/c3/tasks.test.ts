// C3-SM-07a, C3-SM-07b, C3-SM-08a, C3-SM-08b (specs/state-machine.md)
import { expect, it } from "vitest";
import { GoalRun, deepEffects, deepEvents, type StepRecord } from "../../helpers/c3/run.js";
import { drafts, enqueues, needDecisions, variantOf } from "../../helpers/c3/effects.js";
import { goalId } from "../../helpers/c3/ids.js";
import { Rng, liveWorkerTasks, playRandom } from "../../helpers/c3/random.js";
import { DEPS } from "../../helpers/c3/sut.js";
import { CANCEL, EMIT, ENQ, ND, S, expectEffects } from "./cases/common.js";
import { CYCLIC_PLAN, STEP1, STEP2, stepUnderReview } from "./cases/transitions.cases.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const seq = (rec: StepRecord) => rec.event.goal_seq;
const stopWorkerStops = (run: GoalRun) => enqueues(run.allEffects(), "stop_worker");
const workerCreated = (run: GoalRun) => run.allEffects().filter((e: Any) => variantOf(e) === "emit" && e.draft?.type === "task.created" && e.draft?.payload?.role === "worker");

// ---------- C3-SM-07a ----------
it(`Scenario: ${S.SM07A}`, async () => {
  const run0 = await GoalRun.start();
  const machine = run0.m;
  const SEED = 0x7a7a7a;
  console.log(`C3-SM-07a: random seed ${SEED}`);
  let steps = 0;
  let guarded = 0;
  for (let i = 0; i < 600; i++) {
    const label = `sequence ${i} (seed ${SEED})`;
    const run = new GoalRun(machine, { ...DEPS }, goalId(i + 1));
    // Preserve random admission cases and also give the later-phase invariant reachable inputs.
    if (i % 2 === 0) {
      run.receive();
      run.toRunning();
    }
    playRandom(run, new Rng(SEED + i), 20 + (i % 40));
    const events = run.events;
    // live Worker tasks strictly before each event, from the log only
    const liveBefore: string[][] = [];
    const live = new Set<string>();
    for (const ev of events) {
      liveBefore.push([...live]);
      if (ev.type === "outbox.enqueued" && ev.payload.kind === "start_worker") live.add(ev.payload.task_id);
      if (ev.type === "worker.exited") live.delete(ev.payload.task_id);
    }
    for (let k = 0; k < events.length; k++) {
      const rec = run.records[k];
      const state = machine.Goal.rehydrate(events.slice(0, k + 1), run.deps);
      const tasks = machine.projection(state)?.tasks ?? [];
      const active = tasks.filter((t: Any) => t.state === "pending" || t.state === "running");
      expect(active.length, `${label}: after goal_seq ${events[k].goal_seq} at most one pending/running task (${active.map((t: Any) => t.id ?? t.task_id)})`).toBeLessThanOrEqual(1);
      const exitedHere = new Set(deepEvents(rec).filter((e: Any) => e.type === "worker.exited").map((e: Any) => e.payload.task_id));
      const others = liveBefore[k].filter((t) => !exitedHere.has(t));
      if (others.length > 0) {
        guarded++;
        const fx = deepEffects(rec);
        expect(fx.filter((e: Any) => variantOf(e) === "emit" && e.draft?.type === "task.created"), `${label}: task.created while ${others} is unexited`).toEqual([]);
        expect(fx.filter((e: Any) => variantOf(e) === "need_decision" && e.phase === "recover"), `${label}: need_decision(recover) while ${others} is unexited`).toEqual([]);
      }
      steps++;
    }
    expect(liveWorkerTasks(run), label).toEqual([...live]);
  }
  console.log(`C3-SM-07a: 600 sequences, ${steps} steps, ${guarded} steps taken while a Worker task was unexited`);
  expect(steps, "the sequences are long enough to leave the initial phase").toBeGreaterThan(300);
  expect(guarded, "the property was exercised").toBeGreaterThan(10);
}, 300_000);

// ---------- C3-SM-07b ----------
it(`Scenario: ${S.SM07B} [dead-started]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  const t = run.worker();
  expectEffects(run.dead("start_worker", "claims_exhausted"), [ENQ(`stop_worker:${t}`, "stop", 5000)], "the dead letter only stops");
  expect(run.phase()).toBe("working");
  const rec = run.workerExited("crashed");
  expectEffects(rec, [CANCEL(`worker:${t}`), ND("recover", 1, seq(rec), ["retry", "stop"])], "the exit recovers (crash)");
});

it(`Scenario: ${S.SM07B} [dead-intent-only]`, async () => {
  const run = await GoalRun.start();
  run.toWorking(); // never started: maybe only a spawn intent
  const t = run.worker();
  expectEffects(run.dead("start_worker", "claims_exhausted"), [ENQ(`stop_worker:${t}`, "stop", 5000)]);
  expect(run.phase()).toBe("working");
  expect(needDecisions(run.last().effects)).toEqual([]);
  expect(enqueues(run.allEffects(), "start_worker")).toHaveLength(1);
  expect(workerCreated(run)).toHaveLength(1);
});

it(`Scenario: ${S.SM07B} [dead-intent-confirmed]`, async () => {
  const run = await GoalRun.start();
  run.toWorking();
  const t = run.worker();
  run.dead("start_worker", "claims_exhausted");
  const rec = run.workerExited("crashed"); // written by the stop executor once the process is confirmed gone (R22)
  expectEffects(rec, [ND("recover", 1, seq(rec), ["retry", "stop"])]);
  expect(run.phase()).toBe("recover");
  expect(run.checkNow("retry", { task_id: t, note: "again" }).allow).toBe(true);
});

it(`Scenario: ${S.SM07B} [dead-intent-unconfirmed]`, async () => {
  const run = await GoalRun.start();
  run.toWorking();
  const t = run.worker();
  run.dead("start_worker", "claims_exhausted");
  expectEffects(run.dead("stop_worker", "worker_unconfirmed"), [EMIT("goal.stopped", "internal_error"), ENQ(`stop_worker:${t}`, "stop", 5000), CANCEL("goal:wallclock")]);
  expect(run.phase()).toBe("stopped");
  expect(run.proj().stop_reason).toBe("internal_error");
  expect(workerCreated(run)).toHaveLength(1);
});

it(`Scenario: ${S.SM07B} [timeout-then-dead]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  const t = run.worker();
  run.fire(`worker:${t}`); // terminating = timeout
  expectEffects(run.dead("start_worker", "claims_exhausted"), [], "no new command: a stop is already in flight");
  expect(stopWorkerStops(run)).toHaveLength(1);
  const rec = run.workerExited("crashed");
  expectEffects(rec, [ND("recover", 1, seq(rec), ["retry", "stop"])]);
  // the recover is a timeout: a retried attempt timing out again stops as worker_timeout
  run.agent("retry", { task_id: t, note: "again" });
  run.workerStarted();
  run.fire(`worker:${run.worker()}`);
  run.workerExited("killed");
  expect(run.proj().stop_reason).toBe("worker_timeout");
});

it(`Scenario: ${S.SM07B} [timeout-stop-then-exit]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  const t = run.worker();
  run.fire(`worker:${t}`); // o1 = start, o2 = stop are both registered
  const o1 = run.startOutbox(t);
  const o2 = run.outboxFor(`stop_worker:${t}`);
  expect(o1).not.toBe(o2);
  const rec = run.workerExited("killed", { outbox: o1 });
  expectEffects(rec, [ND("recover", 1, seq(rec), ["retry", "stop"])], "current; #32 with the timeout; worker:<t> already fired, nothing to cancel");
  expect(run.phase()).toBe("recover");
  // an exit that names the stop command instead is unknown (C3-COR-01b [exit-wrong-command])
  const other = await GoalRun.start();
  other.toRunning();
  const t2 = other.worker();
  other.fire(`worker:${t2}`);
  const bad = other.workerExited("killed", { outbox: other.outboxFor(`stop_worker:${t2}`) });
  expect(drafts(bad.effects, "goal.stopped")[0]?.payload).toMatchObject({ reason: "internal_error", summary: expect.stringContaining("unknown_reference") });
});

it(`Scenario: ${S.SM07B} [evidence-before-exit]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  const t = run.worker();
  const rec = run.evidence({ scope_ok: true });
  expect(run.phase()).toBe("stopped");
  expect(drafts(rec.effects, "goal.stopped")[0]?.payload).toMatchObject({ reason: "internal_error", summary: expect.stringContaining("unknown_reference") });
  expect(enqueues(rec.effects, "stop_worker").map((e: Any) => [e.idem_key, e.payload.reason, e.payload.grace_ms])).toEqual([[`stop_worker:${t}`, "stop", 5000]]);
  expect(run.phase()).toBe("stopped");
  expect(workerCreated(run)).toHaveLength(1);
  expect(run.taskView(t)?.state, "not accepted").not.toBe("succeeded");
});

it(`Scenario: ${S.SM07B} [evidence-before-exit-false]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  const t = run.worker();
  const rec = run.evidence({ scope_ok: false });
  expect(run.proj().stop_reason, "unknown first, not scope_violation").toBe("internal_error");
  expect(drafts(rec.effects, "goal.stopped")[0]?.payload.summary).toContain("unknown_reference");
  expect(enqueues(rec.effects, "stop_worker").map((e: Any) => e.idem_key), "the stop is still enqueued for t").toEqual([`stop_worker:${t}`]);
  expect(run.taskView(t)?.state).not.toBe("discarded");
});

it(`Scenario: ${S.SM07B} [unconfirmed]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  const rec = run.dead("start_worker", "worker_unconfirmed");
  expect(run.phase()).toBe("stopped");
  expect(drafts(rec.effects, "goal.stopped")[0]?.payload).toMatchObject({ reason: "internal_error", summary: expect.stringContaining("worker_unconfirmed") });
  expect(workerCreated(run)).toHaveLength(1);
  expect(enqueues(run.allEffects(), "start_worker")).toHaveLength(1);
});

// ---------- C3-SM-08a ----------
const baseCommit = (run: GoalRun) => run.events[0].payload.target.base_commit;
const baseOf = (run: GoalRun, task: string) => run.task(task).created.base;
const runReviewPayloads = (run: GoalRun) => enqueues(run.allEffects(), "run_review").map((e: Any) => e.payload);

it(`Scenario: ${S.SM08A} [ready]`, async () => {
  const run = await GoalRun.start({ large: true });
  run.toLargeDispatch();
  run.passStep("s1");
  expect(run.phase()).toBe("dispatch");
  expect(run.checkNow("dispatch", STEP1)).toMatchObject({ allow: false, rule: "count_limit" });
  expect(run.checkNow("dispatch", STEP1).detail.startsWith("step_not_ready")).toBe(true);
  expect(run.checkNow("dispatch", STEP2).allow, "s2 is ready once s1 passed").toBe(true);
});

it(`Scenario: ${S.SM08A} [first-base]`, async () => {
  const run = await GoalRun.start({ large: true });
  run.toLargeDispatch();
  run.agent("dispatch", STEP1);
  expect(baseOf(run, run.worker())).toEqual({ kind: "fixture", commit: baseCommit(run) });
  const start = enqueues(run.allEffects(), "start_worker")[0].payload;
  expect(start.base).toEqual({ kind: "fixture", commit: baseCommit(run) });
  expect(start).toMatchObject({ task_id: run.worker(), attempt: 1, executor: "mock", sandbox: "worktree", workspace_ref: `ws/${run.worker()}`, objective: STEP1.objective, scope_globs: STEP1.scope_globs, mock_output: null });
  expect(start.evidence).toEqual([]);
  expect(start.acceptance).toEqual(run.events[0].payload.acceptance);
});

it(`Scenario: ${S.SM08A} [final]`, async () => {
  const run = await GoalRun.start({ large: true });
  run.toLargeDispatch();
  run.passStep("s1");
  stepUnderReview(run, STEP2);
  const head = run.last().event.payload.head;
  run.reviewPassed();
  expect(run.phase()).toBe("final_review");
  const reviews = runReviewPayloads(run);
  expect(reviews.map((r: Any) => r.mode)).toEqual(["step", "step", "final"]);
  const final = reviews[2];
  expect(final).toMatchObject({ target_task_ids: [run.worker(0), run.worker(1)], base: { kind: "fixture", commit: baseCommit(run) }, head });
  expect(run.taskView(run.worker(0)).state).toBe("succeeded");
});

it(`Scenario: ${S.SM08A} [rejected-not-base]`, async () => {
  const run = await GoalRun.start({ large: true });
  run.toLargeDispatch();
  run.agent("dispatch", STEP1);
  run.workerStarted();
  run.workerExited("exited");
  const evidence = run.evidence({ result_commit: "c".repeat(39) + "1" }); // X
  const x = evidence.event.payload.result_commit;
  run.reviewStarted();
  run.reviewRejected();
  expect(run.phase()).toBe("recover");
  run.agent("retry", { task_id: run.worker(0), note: "wrong test changed" });
  const retry = run.worker(1);
  expect(baseOf(run, retry)).toEqual(baseOf(run, run.worker(0)));
  expect(JSON.stringify(baseOf(run, retry))).not.toContain(x);
  expect(run.task(retry).created.retry_of).toBe(run.worker(0));
  // the retried step's review is a step review of the retry; nothing was accepted as a baseline
  expect(runReviewPayloads(run).map((r: Any) => r.mode)).toEqual(["step"]);
  expect(runReviewPayloads(run)[0].head).toBe(x);
});

it(`Scenario: ${S.SM08A} [replan-reuse]`, async () => {
  const run = await GoalRun.start({ large: true });
  run.toLargeDispatch();
  run.passStep("s1"); // C1 = s1's result commit
  const c1 = run.events.filter((e: Any) => e.type === "task.evidence").at(-1).payload.result_commit;
  run.failStep("s2", "crashed");
  run.agent("retry", { task_id: run.worker(), note: "again" });
  run.workerStarted();
  run.workerExited("crashed");
  run.agent("replan", { reason: "s2 needs a different approach" });
  run.agent("submit_plan", { steps: [{ id: "s2", objective: "fix printer differently", depends_on: [], scope_globs: ["src/printer/**"], acceptance: "printer tests pass" }] });
  run.failStep("s2", "crashed");
  expect(run.phase(), "first failure of v2's s2").toBe("recover");
  expect([...run.tools()].sort(), "the new plan can retry after the one replan was used").toEqual(["retry", "stop"]);
  expect(run.checkNow("retry", { task_id: run.worker(), note: "again" }).allow).toBe(true);
  // workerOrder: 0 = s1 (v1), 1 = s2 (v1), 2 = its retry, 3 = s2 (v2), 4 = its retry
  const v2Task = run.worker(3);
  expect(run.task(v2Task).created.plan_version).toBe(2);
  expect(run.worker(), "the failed v2 task is the current one").toBe(v2Task);
  expect(baseOf(run, v2Task)).toEqual({ kind: "integration", commit: c1 });
  run.agent("retry", { task_id: v2Task, note: "again" });
  run.workerStarted();
  run.workerExited("exited");
  run.evidence();
  run.reviewStarted();
  const passedStep = run.reviewPassed();
  expect(run.phase()).toBe("final_review");
  const final = runReviewPayloads(run).at(-1);
  expect(final.mode).toBe("final");
  expect(final.target_task_ids, "v1's s1 and v2's last s2 task, in the order their reviews passed").toEqual([run.worker(0), run.worker(4)]);
  expect(final.base).toEqual({ kind: "fixture", commit: baseCommit(run) });
  expect(final.head).toBe(passedStep.event.payload.head);
});

it(`Scenario: ${S.SM08A} [complete]`, async () => {
  const run = await GoalRun.start({ large: true });
  run.toLargeDispatch();
  run.passStep("s1");
  run.passStep("s2");
  run.reviewStarted();
  run.reviewPassed();
  run.agent("finish", { outcome: "fixed", summary: "both fixed", evidence: [] });
  expect(run.proj()).toMatchObject({ state: "finished", outcome: "fixed", stop_reason: null });
});

it(`Scenario: ${S.SM08A} [no-ready]`, async () => {
  const run = await GoalRun.start({ large: true });
  run.toPlan();
  run.agent("submit_plan", CYCLIC_PLAN()); // constructed corrupted state: s2 ↔ s3 depend on each other
  stepUnderReview(run, STEP1);
  const rec = run.reviewPassed();
  expect(run.phase()).toBe("stopped");
  expect(drafts(rec.effects, "goal.stopped")[0]?.payload).toMatchObject({ reason: "internal_error", summary: expect.stringContaining("no_ready_step") });
  expect(needDecisions(run.allEffects()).filter((n: Any) => n.phase === "dispatch")).toHaveLength(1); // only the one after the plan
});

// ---------- C3-SM-08b ----------
it(`Scenario: ${S.SM08B}`, async () => {
  const run = await GoalRun.start({ large: true });
  expect(run.limits.max_plan_steps).toBe(2);
  run.toPlan();
  const three = {
    steps: [
      { id: "s1", objective: "fix parser", depends_on: [], scope_globs: ["src/parser/**"], acceptance: "parser tests pass" },
      { id: "s2", objective: "fix printer", depends_on: ["s1"], scope_globs: ["src/printer/**"], acceptance: "printer tests pass" },
      { id: "s3", objective: "fix lexer", depends_on: ["s2"], scope_globs: ["src/lexer/**"], acceptance: "lexer tests pass" },
    ],
  };
  for (let i = 0; i < 2; i++) {
    const r = run.agentChecked("submit_plan", three);
    expect(r.result).toMatchObject({ allow: false, rule: "count_limit" });
    expect(r.result.detail.startsWith("plan_too_long")).toBe(true);
  }
  const rejected = run.events.filter((e: Any) => e.type === "policy.rejected");
  expect(rejected.map((e: Any) => [e.payload.rule, e.payload.detail.startsWith("plan_too_long")])).toEqual([["count_limit", true], ["count_limit", true]]);
  expect(run.phase()).toBe("stopped");
  expect(run.proj().stop_reason).toBe("policy_denied");
  expect(run.allEffects().some((e: Any) => variantOf(e) === "emit" && e.draft?.type === "task.created")).toBe(false);
  expect(enqueues(run.allEffects())).toEqual([]);
});
