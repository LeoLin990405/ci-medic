import { expect, it } from "vitest";
import { useTmpDirs } from "../../helpers/repo.js";
import { expectOnly, expectTerminal } from "../../helpers/c4/checks.js";
import { withWorld, type World, type WorldOptions } from "../../helpers/c4/world.js";

const tmp = useTmpDirs();
const run = (label: string, opts: Omit<WorldOptions, "label">, body: (w: World) => Promise<void>) =>
  withWorld(tmp(label), { label, ...opts }, body);

it("Scenario: C4-TMR-01a timers fire once, survive host loss and stop at a terminal state [1]", async () => {
  await run("tmr01a1", {
    harness: { executors: { start_worker: { worker: { run_ms: 60_000, ignore_sigterm: true } } } },
  }, async (w) => {
    const goal = await w.createGoal({ limits: { worker_timeout_ms: 1000 } });
    const started = await w.waitEvent(goal, "worker.started");
    const fired = await w.waitEvent(goal, "timer.fired", (p) => p.purpose === "worker_wallclock", 5_000);
    expect(fired.payload.generation).toBe(1);
    expect(Date.parse(fired.ts) - Date.parse(started.ts)).toBeGreaterThanOrEqual(800);
    expect(Date.parse(fired.ts) - Date.parse(started.ts)).toBeLessThanOrEqual(2_000);
    const stop = (await w.commands(goal, "stop_worker")).find((c) => c.payload.reason === "timeout");
    expect(stop?.payload.grace_ms).toBe(5_000);
    expect(stop?.idem_key).toBe(`stop_worker:${started.payload.task_id}`);
  });
}, 30_000);

it("Scenario: C4-TMR-01a timers fire once, survive host loss and stop at a terminal state [2]", async () => {
  await run("tmr01a2", {
    hosts: [{ roles: ["scheduler"] }, { id: "dispatcher", roles: ["dispatcher"] }],
    harness: { runner_timeout_ms: 20_000, executors: { start_worker: { worker: { run_ms: 60_000 } } } },
  }, async (w) => {
    const goal = await w.createGoal({ limits: { worker_timeout_ms: 1000 } });
    await w.waitEvent(goal, "worker.started");
    w.host().signal("SIGKILL");
    await w.host().exited;
    await new Promise((r) => setTimeout(r, 1_200));
    await w.restart("h1", { roles: ["scheduler"] });
    const fired = await w.waitEvent(goal, "timer.fired", (p) => p.timer_key.startsWith("worker:"), 10_000);
    expectOnly(await w.events(goal), "timer.fired", 1);
    expect(fired.payload.generation).toBe(1);
  });
}, 30_000);

it("Scenario: C4-TMR-01a timers fire once, survive host loss and stop at a terminal state [3]", async () => {
  await run("tmr01a3", {
    hosts: [{ fault: "sched.before_tx_commit:3" }],
    harness: { runtime: { turns: [{ phase: "classify", result: { kind: "hang" }, delay_ms: 60_000 }] } },
  }, async (w) => {
    const goal = await w.createGoal({ budget: { max_wall_clock_s: 1 }, limits: { turn_timeout_ms: 1000 } });
    await w.waitEvent(goal, "agent.turn.started");
    await w.host().exited;
    expect(await w.ofType(goal, "timer.fired")).toEqual([]);
    await w.restart("h1");
    await expectTerminal(w, goal, "stopped", "budget_exhausted", 30_000);
    const fired = await w.ofType(goal, "timer.fired");
    expect(fired.filter((e) => e.payload.timer_key === "goal:wallclock")).toHaveLength(1);
    expect(fired.filter((e) => e.payload.timer_key.startsWith("turn:"))).toEqual([]);
    expect((await w.persistedTimerRows(goal)).find((t) => t.timer_key.startsWith("turn:"))?.state).toBe("cancelled");
  });
}, 60_000);
