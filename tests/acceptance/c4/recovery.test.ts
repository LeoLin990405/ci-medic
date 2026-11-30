import { expect, it } from "vitest";
import { useTmpDirs } from "../../helpers/repo.js";
import { expectCancelledReview, expectInterruptedReview, expectNoOverlap, expectOnly, expectTerminal, waitLog } from "../../helpers/c4/checks.js";
import { smallFixedWithRetry, turn } from "../../helpers/c4/harness.js";
import { KILL_POINTS, type KillPoint } from "../../helpers/c4/sut.js";
import { waitFor, withWorld, type World, type WorldOptions } from "../../helpers/c4/world.js";

const tmp = useTmpDirs();
const run = (label: string, opts: Omit<WorldOptions, "label">, body: (w: World) => Promise<void>) =>
  withWorld(tmp(label), { label, ...opts }, body);

const recoveryPoints: Record<number, KillPoint> = {
  1: "disp.after_claim",
  2: "disp.after_begin_spawn",
  3: "disp.after_os_spawn",
  4: "disp.after_spawn",
  5: "disp.before_complete",
};
for (const row of [1, 2, 3, 4, 5] as const) {
  it(`Scenario: C4-DSP-05a crash at each spawn stage recovers without a second process [${row}]`, async () => {
    await run(`dsp05a${row}`, {
      hosts: [{ fault: `${recoveryPoints[row]}:1` }],
      timeScale: 0.01,
      harness: {
        runtime: { turns: smallFixedWithRetry() },
        executors: { start_worker: { worker: { run_ms: 60_000, detach_from_launcher: row === 4 } } },
      },
    }, async (w) => {
      const goal = await w.createGoal();
      await w.host().exited;
      await new Promise((r) => setTimeout(r, 2000));
      await w.restart("h1");
      if (row === 1) {
        await expectTerminal(w, goal, "finished", "fixed");
        expect(w.starts()).toHaveLength(1);
      } else {
        const exited = await w.waitEvent(goal, "worker.exited", (p) => p.reason === "crashed", 30_000);
        expect(exited.payload.outbox_id).toBeDefined();
        expect(w.starts()).toHaveLength(row <= 3 ? 0 : 1);
        if (row === 5) expect(exited.payload.detail).toContain("dispatcher lost");
      }
      if (row === 3) expect(w.lifecycle((r) => r.kind === "start" && r.process === "launcher").length).toBe(1);
      if (row === 4 || row === 5) expect(w.executorCalls((c) => c.method === "execute" && c.spawned)).toHaveLength(1);
      expectNoOverlap(w);
    });
  }, 120_000);
}

for (const row of [6, 7, 8, 12] as const) {
  it(`Scenario: C4-DSP-05a crash at each spawn stage recovers without a second process [${row}]`, async () => {
    const point = row === 7 ? "disp.after_begin_spawn" : "disp.after_spawn";
    await run(`dsp05a${row}`, {
      hosts: [{ fault: `${point}:2` }],
      timeScale: 0.01,
      harness: { executors: { run_review: { test_run_ms: 60_000 } } },
    }, async (w) => {
      const goal = await w.createGoal();
      await w.host().exited;
      if (row === 8) await w.kill(goal);
      await new Promise((r) => setTimeout(r, 2000));
      await w.restart("h1");
      if (row === 7) {
        await w.waitEvent(goal, "review.passed", () => true, 30_000);
        expect(w.starts(undefined, "review_test")).toHaveLength(1);
        expect(await w.ofType(goal, "review.rejected")).toEqual([]);
      } else {
        const rejected = await w.waitEvent(goal, "review.rejected", () => true, 30_000);
        if (row === 8) expectCancelledReview(rejected);
        else expectInterruptedReview(rejected);
        expect(w.starts(undefined, "review_test")).toHaveLength(0);
        expect(await w.ofType(goal, "review.rejected")).toHaveLength(1);
      }
      expectNoOverlap(w);
    });
  }, 120_000);
}

it("Scenario: C4-DSP-05a crash at each spawn stage recovers without a second process [9]", async () => {
  await run("dsp05a9", { timeScale: 0.01, harness: { executors: { start_worker: { process_case: "same-tick-reuse", worker: { run_ms: 60_000 } } } } }, async (w) => {
    const goal = await w.createGoal();
    await w.waitEvent(goal, "worker.started");
    await waitFor(() => w.executorCalls((c) => c.method === "recover" && c.result === "retry"), "identity refusal");
    const unrelated = w.fakeProcesses((r) => r.role === "unrelated")[0];
    expect(() => process.kill(unrelated.pid, 0)).not.toThrow();
    expect(w.lifecycle((r) => r.kind === "signal" && r.pid === unrelated.pid)).toEqual([]);
    expect((await w.commands(goal, "start_worker"))[0].state).not.toBe("done");
  });
}, 60_000);

it("Scenario: C4-DSP-05a crash at each spawn stage recovers without a second process [10]", async () => {
  await run("dsp05a10", { timeScale: 0.01, harness: { executors: { start_worker: { process_case: "post-leader-descendant", worker: { run_ms: 60_000 } } } } }, async (w) => {
    const goal = await w.createGoal();
    const exited = await w.waitEvent(goal, "worker.exited", (p) => p.reason === "crashed", 30_000);
    const descendant = w.fakeProcesses((r) => r.role === "descendant")[0];
    expect(w.lifecycle((r) => r.kind === "exit" && r.pid === descendant.pid)).toHaveLength(1);
    expect(exited.payload.reason).toBe("crashed");
    expectNoOverlap(w);
  });
}, 60_000);

it("Scenario: C4-DSP-05a crash at each spawn stage recovers without a second process [11]", async () => {
  await run("dsp05a11", { timeScale: 0.01, harness: { executors: { start_worker: { process_case: "supervisor-killed", worker: { run_ms: 60_000 } } } } }, async (w) => {
    const goal = await w.createGoal();
    const exited = await w.waitEvent(goal, "worker.exited", (p) => p.reason === "crashed", 30_000);
    await w.waitGone(exited.payload.task_id);
    expect(w.executorCalls((c) => c.method === "recover" && c.spawned)).toEqual([]);
    expectNoOverlap(w);
  });
}, 60_000);

it("Scenario: C4-DSP-05a crash at each spawn stage recovers without a second process [13]", async () => {
  await run("dsp05a13", { hosts: [], pauses: ["disp.after_os_spawn"], timeScale: 0.01 }, async (w) => {
    const goal = await w.createGoal();
    await w.startHost({ id: "h1", roles: ["scheduler", "dispatcher"] });
    await w.waitPaused("disp.after_os_spawn");
    w.host("h1").signal("SIGSTOP");
    await w.startHost({ id: "h2", roles: ["dispatcher"] });
    await w.waitEvent(goal, "worker.exited", (p) => p.reason === "crashed", 30_000);
    w.host("h1").signal("SIGCONT");
    w.release("disp.after_os_spawn");
    await waitLog(w, "release.failed");
    expect(w.starts()).toEqual([]);
    expectNoOverlap(w);
  });
}, 60_000);

it("Scenario: C4-DSP-05a crash at each spawn stage recovers without a second process [14]", async () => {
  for (const processCase of ["launcher-pid-missing", "launcher-pid-reuse", "launcher-pgid-mismatch", "launcher-outbox-mismatch"] as const) {
    await run(`dsp05a14-${processCase}`, { timeScale: 0.01, env: { CIMEDIC_MAX_WORKERS: "1" }, harness: { executors: { start_worker: { process_case: processCase, worker: { run_ms: 60_000 } } } } }, async (w) => {
      const goal = await w.createGoal();
      const waiting = await w.createGoal();
      await waitFor(() => w.executorCalls((c) => c.method === "recover" && c.result === "retry"), `${processCase}: launcher identity refusal`);
      const unrelated = w.fakeProcesses((r) => r.role === "unrelated_launcher")[0];
      if (processCase === "launcher-pid-missing") expect(unrelated).toBeUndefined();
      else {
        expect(unrelated).toBeDefined();
        expect(() => process.kill(unrelated.pid, 0)).not.toThrow();
        expect(w.lifecycle((r) => r.kind === "signal" && r.pid === unrelated.pid)).toEqual([]);
      }
      expect((await w.commands(goal, "start_worker"))[0].state).not.toBe("done");
      expect((await w.commands(waiting, "start_worker"))[0]?.claimed_at ?? null).toBeNull();
    });
  }
}, 240_000);

it("Scenario: C4-DSP-06a every gate of the launch refuses a dead permission [1]", async () => {
  await run("dsp06a1", { hosts: [{ roles: ["scheduler"] }] }, async (w) => {
    const goal = await w.createGoal();
    await waitFor(async () => (await w.commands(goal, "start_worker"))[0] ?? null, "pending worker command");
    await w.kill(goal);
    await w.startHost({ id: "dispatcher", roles: ["dispatcher"] });
    const exited = await w.waitEvent(goal, "worker.exited", (p) => p.reason === "cancelled");
    expect(w.starts()).toEqual([]);
    expect(await w.ofType(goal, "worker.started")).toEqual([]);
    expect(exited.payload.reason).toBe("cancelled");
    expectNoOverlap(w);
  });
}, 30_000);

for (const row of [2, 3] as const) {
  it(`Scenario: C4-DSP-06a every gate of the launch refuses a dead permission [${row}]`, async () => {
    const point = row === 2 ? "disp.before_begin_spawn" : "disp.after_begin_spawn";
    await run(`dsp06a${row}`, { pauses: [point] }, async (w) => {
      const goal = await w.createGoal();
      await w.waitPaused(point);
      await w.kill(goal);
      w.release(point);
      await w.waitEvent(goal, "worker.exited", (p) => p.reason === "cancelled");
      expect(w.starts()).toEqual([]);
      if (row === 2) expect(w.executorCalls((c) => c.method === "beginSpawn" && c.reason === "kill_requested")).toHaveLength(1);
      else await waitFor(() => w.lifecycle((r) => r.process === "launcher" && r.kind === "exit").length > 0, "launcher gone", 3000);
      expectNoOverlap(w);
    });
  }, 30_000);
}

it("Scenario: C4-DSP-06a every gate of the launch refuses a dead permission [4]", async () => {
  await run("dsp06a4", { harness: { executors: { start_worker: { worker: { run_ms: 60_000 } } } } }, async (w) => {
    const goal = await w.createGoal();
    await w.waitEvent(goal, "worker.started");
    await w.kill(goal);
    const exited = await w.waitEvent(goal, "worker.exited", (p) => p.reason === "killed", 5000);
    expectOnly(await w.events(goal), "worker.exited", 1);
    expect(exited.payload.reason).toBe("killed");
    expectNoOverlap(w);
  });
}, 30_000);

it("Scenario: C4-DSP-06a every gate of the launch refuses a dead permission [5]", async () => {
  await run("dsp06a5", { hosts: [], harness: { bulkhead: 0 } }, async (w) => {
    const goal = await w.createGoal({ budget: { max_wall_clock_s: 1 } });
    await w.startHost({ id: "scheduler", roles: ["scheduler"] });
    await expectTerminal(w, goal, "stopped", "budget_exhausted");
    await w.startHost({ id: "dispatcher", roles: ["dispatcher"] });
    await w.waitEvent(goal, "worker.exited", (p) => p.reason === "cancelled");
    expect(w.starts()).toEqual([]);
  });
}, 30_000);

it("Scenario: C4-DSP-06a every gate of the launch refuses a dead permission [6]", async () => {
  await run("dsp06a6", { hosts: [], pauses: ["disp.after_claim"], timeScale: 0.01 }, async (w) => {
    const goal = await w.createGoal();
    await w.startHost({ id: "h1", roles: ["scheduler", "dispatcher"] });
    await w.waitPaused("disp.after_claim");
    await w.startHost({ id: "h2", roles: ["dispatcher"] });
    await waitFor(() => w.executorCalls((c) => c.method === "recover"), "second claim");
    w.release("disp.after_claim");
    await waitFor(() => w.executorCalls((c) => c.method === "beginSpawn" && c.reason === "not_live"), "stale beginSpawn");
    expect(w.starts()).toEqual([]);
  });
}, 60_000);

it("Scenario: C4-DSP-06a every gate of the launch refuses a dead permission [7]", async () => {
  await run("dsp06a7", { hosts: [], pauses: ["disp.after_begin_spawn"], timeScale: 0.01 }, async (w) => {
    const goal = await w.createGoal();
    await w.startHost({ id: "h1", roles: ["scheduler", "dispatcher"] });
    await w.waitPaused("disp.after_begin_spawn");
    await w.startHost({ id: "h2", roles: ["dispatcher"] });
    await w.waitEvent(goal, "worker.exited", (p) => p.reason === "crashed");
    w.release("disp.after_begin_spawn");
    await waitFor(() => w.executorCalls((c) => c.method === "assertLive" && c.live === false), "stale release recheck");
    expect(w.starts()).toEqual([]);
    expect(await w.ofType(goal, "worker.exited")).toHaveLength(1);
  });
}, 60_000);

it("Scenario: C4-DSP-06a every gate of the launch refuses a dead permission [8]", async () => {
  await run("dsp06a8", { hosts: [], pauses: ["disp.after_spawn"], timeScale: 0.01, harness: { executors: { start_worker: { worker: { run_ms: 60_000 } } } } }, async (w) => {
    const goal = await w.createGoal();
    await w.startHost({ id: "h1", roles: ["scheduler", "dispatcher"] });
    await w.waitPaused("disp.after_spawn");
    await w.startHost({ id: "h2", roles: ["dispatcher"] });
    await w.waitEvent(goal, "worker.exited", (p) => p.reason === "crashed");
    w.release("disp.after_spawn");
    await waitLog(w, "appendProgress.StaleClaim");
    expectNoOverlap(w);
  });
}, 60_000);

it("Scenario: C4-DSP-06a every gate of the launch refuses a dead permission [9]", async () => {
  await run("dsp06a9", { pauses: ["disp.after_begin_spawn"] }, async (w) => {
    const goal = await w.createGoal({ budget: { max_wall_clock_s: 1 } });
    await w.waitPaused("disp.after_begin_spawn");
    await expectTerminal(w, goal, "stopped", "budget_exhausted");
    w.release("disp.after_begin_spawn");
    await w.waitEvent(goal, "worker.exited", (p) => p.reason === "cancelled");
    expect(w.starts()).toEqual([]);
    expect(w.executorCalls((c) => c.method === "assertLive" && c.goal_terminal)).toHaveLength(1);
  });
}, 30_000);

it("Scenario: C4-DSP-06a every gate of the launch refuses a dead permission [10]", async () => {
  await run("dsp06a10", { pauses: ["disp.between_recheck_and_release"], harness: { executors: { start_worker: { worker: { run_ms: 60_000 } } } } }, async (w) => {
    const goal = await w.createGoal();
    await w.waitPaused("disp.between_recheck_and_release");
    const kill = await w.kill(goal);
    w.release("disp.between_recheck_and_release");
    const exited = await w.waitEvent(goal, "worker.exited", (p) => ["killed", "cancelled"].includes(p.reason), 5000);
    expect(w.starts().length).toBeLessThanOrEqual(1);
    expectOnly(await w.events(goal), "worker.exited", 1);
    await w.waitGone(exited.payload.task_id, Math.max(1, 3500 - (Date.now() - kill.m0)));
    expectNoOverlap(w);
  });
}, 30_000);

it("Scenario: C4-DSP-06a every gate of the launch refuses a dead permission [11]", async () => {
  await run("dsp06a11", { hosts: [{ roles: ["scheduler"] }] }, async (w) => {
    const goal = await w.createGoal();
    await waitFor(async () => (await w.commands(goal, "run_review"))[0] ?? null, "pending review command");
    await w.kill(goal);
    await w.startHost({ id: "dispatcher", roles: ["dispatcher"] });
    const rejected = await w.waitEvent(goal, "review.rejected");
    expectCancelledReview(rejected);
    expect(w.starts(undefined, "review_test")).toEqual([]);
  });
}, 30_000);

it("Scenario: C4-DSP-06a every gate of the launch refuses a dead permission [12]", async () => {
  await run("dsp06a12", { pauses: ["disp.after_os_spawn"] }, async (w) => {
    const goal = await w.createGoal();
    await w.waitPaused("disp.after_os_spawn");
    await w.kill(goal);
    await waitFor(() => w.lifecycle((r) => r.process === "launcher" && r.kind === "exit").length > 0, "stop lane launcher cleanup", 3000);
    w.release("disp.after_os_spawn");
    await w.waitEvent(goal, "worker.exited", (p) => p.reason === "cancelled");
    expect(w.starts()).toEqual([]);
    expect(w.executorCalls((c) => c.method === "release")).toEqual([]);
    expectNoOverlap(w);
  });
}, 30_000);

it("Scenario: C4-DSP-06a every gate of the launch refuses a dead permission [13]", async () => {
  await run("dsp06a13", { pauses: ["stop.after_read_records", "launcher.after_pid_record"], harness: { executors: { start_worker: { process_case: "handover", worker: { run_ms: 60_000 } } } } }, async (w) => {
    const goal = await w.createGoal();
    await w.waitEvent(goal, "worker.started");
    const kill = await w.kill(goal);
    await w.waitPaused("stop.after_read_records");
    await w.waitPaused("launcher.after_pid_record");
    w.release("launcher.after_pid_record");
    w.release("stop.after_read_records");
    const exited = await w.waitEvent(goal, "worker.exited", (p) => p.reason === "killed", 5000);
    expectOnly(await w.events(goal), "worker.exited", 1);
    await w.waitGone(exited.payload.task_id, Math.max(1, 3500 - (Date.now() - kill.m0)));
    expectNoOverlap(w);
  });
}, 30_000);
