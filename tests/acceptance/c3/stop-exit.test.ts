// C3-SM-04a, C3-SM-04b, C3-SM-10b, C3-SM-11a (specs/state-machine.md)
import { expect, it } from "vitest";
import { sideEffectLines, variantOf } from "../../helpers/c3/effects.js";
import { GoalRun } from "../../helpers/c3/run.js";
import { orch } from "../../helpers/c3/sut.js";
import { CANCEL, EMIT, ENQ, S, expectEffects } from "./cases/common.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const stoppedOf = (run: GoalRun) => run.allEffects().find((e: Any) => variantOf(e) === "emit" && e.draft?.type === "goal.stopped")?.draft;

// ---------- C3-SM-04a ----------
it(`Scenario: ${S.SM04A} [running]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  const t = run.worker();
  const rec = run.kill();
  expectEffects(rec, [EMIT("goal.stopped", "kill_switch"), ENQ(`stop_worker:${t}:kill`, "kill", 2000), CANCEL("goal:wallclock"), CANCEL(`worker:${t}`)]);
  const d = stoppedOf(run);
  expect(d.payload.reason).toBe("kill_switch");
  expect(sideEffectLines(d)).toEqual(["process_group:terminating", "workspace:retained"]);
  expect(d.payload.side_effects.find((s: Any) => s.kind === "workspace").ref).toBe(run.task(t).created.workspace_ref);
  expect(run.proj().awaiting).toBeNull();
});

it(`Scenario: ${S.SM04A} [pending]`, async () => {
  const run = await GoalRun.start();
  run.toWorking(); // enqueued, never started
  const t = run.worker();
  const rec = run.kill();
  expectEffects(rec, [EMIT("goal.stopped", "kill_switch"), ENQ(`stop_worker:${t}:kill`, "kill", 2000), CANCEL("goal:wallclock")]);
  const d = stoppedOf(run);
  expect(sideEffectLines(d)).toEqual([`process_group:pending:${t}:unknown`, "workspace:retained"]);
  expect(run.proj().awaiting).toBeNull();
});

it(`Scenario: ${S.SM04A} [none]`, async () => {
  const run = await GoalRun.start();
  const rec = run.kill();
  expectEffects(rec, [EMIT("goal.stopped", "kill_switch"), CANCEL("goal:wallclock")]);
  expect(stoppedOf(run).payload.side_effects).toEqual([]);
  expect(run.proj().awaiting).toBeNull();
});

it(`Scenario: ${S.SM04A} [late-exit]`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  const t = run.worker();
  run.kill();
  const sideEffectsBefore = JSON.stringify(stoppedOf(run).payload.side_effects);
  const late = run.workerExited("killed", { task: t });
  expectEffects(late, []);
  expect(run.phase()).toBe("stopped");
  expect(JSON.stringify(stoppedOf(run).payload.side_effects), "unchanged: C7 aggregates from later events").toBe(sideEffectsBefore);
  const view = run.taskView(t);
  expect(view, "the task is failed / killed").toMatchObject({ state: "failed" });
  expect([view.failure, view.result?.exit_reason]).toContain("killed");
});

// ---------- C3-SM-04b ----------
it(`Scenario: ${S.SM04B}`, async () => {
  const emergencyStop = await orch("emergencyStop");
  const t1 = "t_01JDT0000000000000000000001";
  const t2 = "t_01JDT0000000000000000000002";
  const handle = { host_id: "host-1", pgid: 4242, proc_start: "123456" };
  // `facts` allows only the documented keys: the function must not read anything else
  const facts = new Proxy({
    open_worker_tasks: [
      { task_id: t1, workspace_ref: `ws/${t1}`, handle, has_spawn_intent: true },
      { task_id: t2, workspace_ref: `ws/${t2}`, handle: null, has_spawn_intent: true },
    ],
    active_timer_keys: ["goal:wallclock", `worker:${t1}`],
  }, {
    get(target, key) {
      if (typeof key === "string" && !(key in target) && key !== "then") throw new Error(`emergencyStop read facts.${key}, which R29 does not define`);
      return target[key as keyof typeof target];
    },
  });
  const effects = emergencyStop(facts, "internal_error", "cascade limit");
  expect(Array.isArray(effects)).toBe(true);
  const summarized = effects.map((e: Any) => {
    switch (variantOf(e)) {
      case "emit": return `emit ${e.draft?.type}:${e.draft?.payload?.reason}`;
      case "enqueue": return `enqueue ${e.idem_key}{${e.payload?.reason},${e.payload?.grace_ms}}`;
      case "cancel_timer": return `cancel ${e.key}`;
      default: return `unexpected ${JSON.stringify(e)}`;
    }
  });
  expect(summarized).toEqual([
    "emit goal.stopped:internal_error", `enqueue stop_worker:${t1}{stop,5000}`, `enqueue stop_worker:${t2}{stop,5000}`, "cancel goal:wallclock", `cancel worker:${t1}`,
  ]);
  const d = effects[0].draft;
  expect(d.payload.summary).toBe("cascade limit");
  expect(sideEffectLines(d).sort()).toEqual([`process_group:pending:${t2}:unknown`, "process_group:terminating", "workspace:retained", "workspace:retained"]);
  expect(effects[1].payload.task_id).toBe(t1);
  expect(effects[2].payload.task_id).toBe(t2);
});

// ---------- C3-SM-10b ----------
it(`Scenario: ${S.SM10B}`, async () => {
  const run = await GoalRun.start({ budget: { max_tokens: 100 } });
  run.turnStarted({ reserved: 10 });
  run.decide("classify", { size: "small", reason: "single failing unit test" }, { usage: [90, 0] }); // 90
  run.allow();
  run.turnStarted({ reserved: 10 }); // 100 including the reservation
  expect(run.proj().spent.tokens).toBe(100);
  expect(run.phase()).toBe("dispatch");
  const before = run.allEffects().length;
  run.decide("dispatch", { objective: "fix the off-by-one", scope_globs: ["src/**"] }, { usage: [20, 0] });
  const produced = run.allEffects().slice(before);
  const exhausted = produced.filter((e: Any) => variantOf(e) === "emit" && e.draft?.type === "budget.exhausted");
  const stops = produced.filter((e: Any) => variantOf(e) === "emit" && e.draft?.type === "goal.stopped");
  expect(exhausted.map((e: Any) => e.draft.payload)).toEqual([{ dimension: "tokens", limit: 100, spent: 110 }]);
  expect(stops.map((e: Any) => e.draft.payload.reason)).toEqual(["budget_exhausted"]);
  expect(run.phase()).toBe("stopped");
  expect(run.proj().stop_reason).toBe("budget_exhausted");
  // one each in the whole log as well
  expect(run.allEffects().filter((e: Any) => variantOf(e) === "emit" && e.draft?.type === "budget.exhausted")).toHaveLength(1);
  expect(run.allEffects().filter((e: Any) => variantOf(e) === "emit" && e.draft?.type === "goal.stopped")).toHaveLength(1);
});

// ---------- C3-SM-11a ----------
it(`Scenario: ${S.SM11A}`, async () => {
  const run = await GoalRun.start();
  run.toRunning();
  const t = run.worker();
  run.fire(`worker:${t}`); // #34: stop_worker:<t>{timeout, 5000} is enqueued, no exit yet
  expect(run.outboxFor(`stop_worker:${t}`)).toBeTruthy();
  const rec = run.kill();
  const kills = rec.effects.filter((e: Any) => variantOf(e) === "enqueue" && e.idem_key === `stop_worker:${t}:kill`);
  expect(kills).toHaveLength(1);
  expect(kills[0].payload).toEqual({ task_id: t, reason: "kill", grace_ms: 2000 });
  expect(run.outboxFor(`stop_worker:${t}`), "the ordinary stop was not swallowed").toBeTruthy();
  expect(run.phase()).toBe("stopped");
});
