// C3-SM-01a, C3-SM-01b, C3-SM-05a, C3-SM-06a, C3-SM-09a (specs/state-machine.md)
import { expect, it } from "vitest";
import { SMALL_DISPATCH, GoalRun, deepEffects, type StepRecord } from "../../helpers/c3/run.js";
import { drafts, enqueues, variantOf } from "../../helpers/c3/effects.js";
import { goalId, taskIdFrom } from "../../helpers/c3/ids.js";
import { Rng, playRandom } from "../../helpers/c3/random.js";
import { DEPS } from "../../helpers/c3/sut.js";
import { S } from "./cases/common.js";
import { WALK_CASES } from "./cases/walkthrough.cases.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const GOAL_STATES = ["classify", "plan", "dispatch", "working", "reviewing", "recover", "final_review", "finalize", "finished", "stopped"];

async function playWalk(row: string): Promise<GoalRun> {
  const c = WALK_CASES.find((x) => x.row === row);
  if (!c) throw new Error(`no walkthrough case ${row}`);
  const run = await GoalRun.start(c.runOpts);
  c.flow(run);
  return run;
}

// ---------- C3-SM-01a ----------
it(`Scenario: ${S.SM01A}`, async () => {
  let cuts = 0;
  for (const c of WALK_CASES) {
    const run = await playWalk(c.row);
    const events = run.events;
    const n = events.length;
    const whole = run.m.Goal.rehydrate(events, run.deps);
    expect(whole, `${c.row}: rehydrate(E) equals the stepwise state`).toEqual(run.state);
    // direct effects of the first k events when the log is stepped from scratch
    const offsets = run.records.map((_, k) => run.records.slice(0, k).reduce((acc, r) => acc + r.effects.length, 0));
    const fromScratch = run.records.flatMap((r) => r.effects);
    for (let k = 0; k < n; k++) {
      const label = `${c.row}: cut after ${k} of ${n}`;
      let state = run.m.Goal.rehydrate(events.slice(0, k), run.deps);
      const collected: Any[] = [];
      for (let i = k; i < n; i++) {
        const out = run.m.step(state, events[i], run.deps);
        state = out.state;
        collected.push(...out.effects);
      }
      expect(state, `${label}: final state`).toEqual(whole);
      expect(collected, `${label}: effects of events ${k + 1}..${n}, idem_keys and payloads included`).toEqual(fromScratch.slice(offsets[k]));
      cuts++;
    }
  }
  expect(cuts).toBeGreaterThan(100);
}, 120_000);

// ---------- C3-SM-01b ----------
it(`Scenario: ${S.SM01B}`, async () => {
  const run0 = await GoalRun.start();
  const machine = run0.m;
  const SEED = 0xc3c3c3;
  console.log(`C3-SM-01b: random seed ${SEED}`);
  let total = 0;
  for (let i = 0; i < 600; i++) {
    const label = `sequence ${i} (seed ${SEED})`;
    const run = new GoalRun(machine, { ...DEPS }, goalId(i + 1));
    playRandom(run, new Rng(SEED + i), 20 + (i % 40));
    total += run.events.length;
    let a: Any;
    let b: Any;
    expect(() => (a = machine.Goal.rehydrate(run.events, run.deps)), label).not.toThrow();
    expect(() => (b = machine.Goal.rehydrate(run.events, run.deps)), label).not.toThrow();
    expect(b, label).toEqual(a);
    const pa = machine.projection(a);
    const pb = machine.projection(b);
    expect(GOAL_STATES, `${label}: phase is a goal_state (${pa?.state})`).toContain(pa?.state);
    expect(pb, label).toEqual(pa);
    const taskIds = (p: Any) => (p?.tasks ?? []).map((t: Any) => t.id ?? t.task_id).sort();
    expect(taskIds(pb), `${label}: derived task ids`).toEqual(taskIds(pa));
    expect(run.rehydrate(), `${label}: rehydrate equals the stepwise state`).toEqual(run.state);
  }
  console.log(`C3-SM-01b: 600 sequences, ${total} events`);
  expect(total, "the sequences are long enough to leave the initial phase").toBeGreaterThan(300);
}, 300_000);

// ---------- C3-SM-05a ----------
it(`Scenario: ${S.SM05A}`, async () => {
  const run = await GoalRun.start({ large: true, limits: { worker_timeout_ms: 600000 } });
  expect(Object.keys(run.deps), "Deps carries no configuration").toEqual(["hash"]);
  run.toLargeDispatch();
  run.passStep("s1");
  run.failStep("s2", "crashed");
  run.agent("retry", { task_id: run.worker(), note: "again" });
  run.workerStarted();
  const plain = run.m.Goal.rehydrate(run.events, run.deps);
  const smuggled = run.m.Goal.rehydrate(run.events, { ...run.deps, limits: { worker_timeout_ms: 1 }, flags: { "workflow.large": false } });
  expect(smuggled, "configuration in deps is ignored").toEqual(plain);
  expect(smuggled).toEqual(run.state);
  const workerTimer = run.allEffects().find((e: Any) => e?.key === `worker:${run.worker()}`);
  expect(workerTimer?.due_in_ms, "the timer comes from the snapshot (600000), not from deps (1)").toBe(600000);
  expect(run.phase(), "the large workflow ran although deps said workflow.large = false").toBe("working");

  // a snapshot with max_plan_steps = 4 (constructed past Goal.create) still caps plans at 2
  const four = await GoalRun.start({ large: true, limits: { max_plan_steps: 4 } });
  four.toPlan();
  const three = {
    steps: [
      { id: "s1", objective: "fix parser", depends_on: [], scope_globs: ["src/parser/**"], acceptance: "parser tests pass" },
      { id: "s2", objective: "fix printer", depends_on: ["s1"], scope_globs: ["src/printer/**"], acceptance: "printer tests pass" },
      { id: "s3", objective: "fix lexer", depends_on: ["s2"], scope_globs: ["src/lexer/**"], acceptance: "lexer tests pass" },
    ],
  };
  const result = four.checkNow("submit_plan", three);
  expect(result).toMatchObject({ allow: false, rule: "count_limit" });
  expect(result.detail.startsWith("plan_too_long")).toBe(true);
});

// ---------- C3-SM-06a ----------
const KEYS_ROWS: Array<[string, (run: GoalRun) => void, (run: GoalRun) => StepRecord, (run: GoalRun, rec: StepRecord) => Array<[Any, string]>]> = [
  ["task-created",
    (run) => { run.toDispatch(); run.turnStarted(); run.decide("dispatch", SMALL_DISPATCH()); },
    (run) => run.allow(),
    (_run, rec) => [[drafts(rec.effects, "task.created")[0]?.idem_key, `${rec.event.id}:task.created`]]],
  ["start",
    (run) => { run.toDispatch(); run.turnStarted(); run.decide("dispatch", SMALL_DISPATCH()); },
    (run) => run.allow(),
    (_run, rec) => [[enqueues(rec.effects)[0]?.idem_key, `start_worker:${taskIdFrom(rec.event.id)}`]]],
  ["review",
    (run) => run.toExited(),
    (run) => run.evidence(),
    (_run, rec) => [
      [drafts(rec.effects, "task.created")[0]?.idem_key, `${rec.event.id}:task.created`],
      [enqueues(rec.effects)[0]?.idem_key, `run_review:${taskIdFrom(rec.event.id)}`],
    ]],
  ["stop",
    (run) => run.toRunning(),
    (run) => run.fire(`worker:${run.worker()}`),
    (run, rec) => [[enqueues(rec.effects)[0]?.idem_key, `stop_worker:${run.worker()}`]]],
  ["kill",
    (run) => { run.toRunning(); run.fire(`worker:${run.worker()}`); }, // the ordinary stop exists first
    (run) => run.kill(),
    (run, rec) => [[enqueues(rec.effects)[0]?.idem_key, `stop_worker:${run.worker()}:kill`]]],
];

for (const [row, setup, trigger, keys] of KEYS_ROWS) {
  it(`Scenario: ${S.SM06A} [${row}]`, async () => {
    const run = await GoalRun.start();
    setup(run);
    const before = run.state;
    const rec = trigger(run);
    for (const [got, want] of keys(run, rec)) expect(got, row).toBe(want);
    if (row === "kill") {
      expect(run.outboxFor(`stop_worker:${run.worker()}`), "the ordinary stop is still there").toBeTruthy();
      expect(run.outboxFor(`stop_worker:${run.worker()}:kill`), "the kill stop coexists").toBeTruthy();
    }
    // stepping the same event again from the same state gives exactly the same effects
    const again = run.m.step(before, rec.event, run.deps);
    expect(again.effects, `${row}: deterministic`).toEqual(rec.effects);
    expect(again.state, `${row}: same single-step state`).toEqual(rec.stateAfterStep);
  });
}

// ---------- C3-SM-09a ----------
it(`Scenario: ${S.SM09A}`, async () => {
  const run = (await GoalRun.start()).toDispatch();
  run.turnStarted();
  run.decide("dispatch", SMALL_DISPATCH());
  const kill = run.kill(); // stopped(kill_switch) while the decision was still open
  expect(run.phase()).toBe("stopped");
  expect(drafts(kill.effects, "goal.stopped")[0]?.payload.reason).toBe("kill_switch");
  const rec = run.allow(); // the verdict of the turn that started before the kill
  expect(run.phase(), "phase unchanged").toBe("stopped");
  expect(deepEffects(rec), "no effects (#52)").toEqual([]);
  expect(run.allEffects().some((e: Any) => variantOf(e) === "enqueue" && /^(start_worker|run_review):/.test(String(e.idem_key))), "no new command").toBe(false);
});
