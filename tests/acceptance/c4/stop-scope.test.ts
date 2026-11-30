import { existsSync } from "node:fs";
import { expect, it } from "vitest";
import { useTmpDirs } from "../../helpers/repo.js";
import { expectCancelledReview, expectInterruptedReview, expectTerminal, waitLog } from "../../helpers/c4/checks.js";
import { waitFor, withWorld, type World, type WorldOptions } from "../../helpers/c4/world.js";

const tmp = useTmpDirs();
const run = (label: string, opts: Omit<WorldOptions, "label">, body: (w: World) => Promise<void>) =>
  withWorld(tmp(label), { label, ...opts }, body);

it("Scenario: C4-DSP-07a either stop path is enough [1]", async () => {
  await run("dsp07a1", { harness: { executors: { start_worker: { worker: { run_ms: 60_000, ignore_sigterm: true } } } } }, async (w) => {
    const goal = await w.createGoal({ limits: { worker_timeout_ms: 1000 } });
    const started = await w.waitEvent(goal, "worker.started");
    await waitFor(async () => (await w.commands(goal, "stop_worker")).some((c) => c.payload.reason === "timeout" && c.state === "running"), "ordinary stop running");
    const kill = await w.kill(goal);
    const goneAt = await w.waitGone(started.payload.task_id, 2700);
    expect(goneAt - kill.m0).toBeLessThanOrEqual(2700);
  });
}, 30_000);

it("Scenario: C4-DSP-07a either stop path is enough [2]", async () => {
  await run("dsp07a2", { harness: { executors: { start_worker: { worker: { run_ms: 60_000, ignore_sigterm: true } }, stop_worker: { throw_always: true } } } }, async (w) => {
    const goal = await w.createGoal();
    const started = await w.waitEvent(goal, "worker.started");
    await w.kill(goal);
    await w.waitGone(started.payload.task_id, 3000);
    const exits = await w.ofType(goal, "worker.exited", (p) => p.reason === "killed");
    expect(exits).toHaveLength(1);
    expect(exits[0].payload.outbox_id).toBe(started.payload.outbox_id);
  });
}, 30_000);

it("Scenario: C4-DSP-07a either stop path is enough [3]", async () => {
  await run("dsp07a3", { hosts: [{ roles: ["scheduler"] }] }, async (w) => {
    const goal = await w.createGoal();
    const task = (await w.waitEvent(goal, "task.created")).payload.task_id;
    expect(await w.commands(goal, "start_worker")).toHaveLength(1);
    await w.kill(goal);
    await w.startHost({ id: "dispatcher", roles: ["dispatcher"] });
    const stop = await waitFor(async () => (await w.commands(goal, "stop_worker")).find((c) => c.idem_key === `stop_worker:${task}:kill` && c.state === "done") ?? null, "empty stop done");
    expect(stop).toBeDefined();
    expect(w.starts()).toEqual([]);
    expect(await w.ofType(goal, "worker.exited", (p) => p.reason === "killed")).toEqual([]);
    await w.waitEvent(goal, "worker.exited", (p) => p.reason === "cancelled");
  });
}, 30_000);

it("Scenario: C4-DSP-07a either stop path is enough [4]", async () => {
  await run("dsp07a4", { harness: { executors: { run_review: { test_run_ms: 30_000 } } } }, async (w) => {
    const goal = await w.createGoal();
    await w.waitEvent(goal, "review.started");
    await new Promise((r) => setTimeout(r, 2000));
    await w.kill(goal);
    const rejected = await w.waitEvent(goal, "review.rejected", (p) => p.outcome === "cancelled", 3000);
    expectCancelledReview(rejected);
    expect(await w.ofType(goal, "review.rejected")).toHaveLength(1);
  });
}, 30_000);

it("Scenario: C4-DSP-08a failures after the intent never free a slot early [1]", async () => {
  await run("dsp08a1", { env: { CIMEDIC_MAX_WORKERS: "1" }, harness: { executors: { start_worker: { throw_while_running: { message: "synthetic executor failure" }, cleanup_confirms: [true] } } } }, async (w) => {
    const a = await w.createGoal();
    const b = await w.createGoal();
    const exited = await w.waitEvent(a, "worker.exited", (p) => p.reason === "crashed");
    expect(exited.payload.detail).toBe("executor failed");
    expect(await w.ofType(a, "outbox.dead")).toEqual([]);
    expect(w.probeFree(exited.payload.task_id)).toBe(true);
    await waitFor(async () => (await w.commands(b, "start_worker"))[0]?.claimed_at, "Goal B claimed");
  });
}, 60_000);

it("Scenario: C4-DSP-08a failures after the intent never free a slot early [2]", async () => {
  await run("dsp08a2", { env: { CIMEDIC_MAX_WORKERS: "1" }, harness: { executors: { start_worker: { throw_while_running: { message: "synthetic executor failure" }, cleanup_confirms: [false, true] } } } }, async (w) => {
    const a = await w.createGoal();
    const b = await w.createGoal();
    await waitLog(w, "command.cleanup_unconfirmed");
    expect((await w.commands(b, "start_worker"))[0]?.claimed_at ?? null).toBeNull();
    await w.waitEvent(a, "worker.exited", (p) => p.reason === "crashed", 15_000);
    await waitFor(async () => (await w.commands(b, "start_worker"))[0]?.claimed_at, "Goal B claimed after cleanup");
  });
}, 60_000);

for (const row of [3, 4] as const) {
  it(`Scenario: C4-DSP-08a failures after the intent never free a slot early [${row}]`, async () => {
    await run(`dsp08a${row}`, {
      hosts: row === 4 ? [{ fault: "disp.before_complete:1" }] : undefined,
      timeScale: 0.01,
      env: { CIMEDIC_MAX_WORKERS: "1" },
      harness: { executors: { start_worker: { throw_while_running: row === 3 ? { message: "synthetic executor failure" } : undefined, cleanup_confirms: [false, false, false, false], worker: { run_ms: 60_000 } } } },
    }, async (w) => {
      const a = await w.createGoal();
      const b = await w.createGoal();
      if (row === 4) {
        for (let attempt = 1; attempt <= 4; attempt++) {
          await w.host().exited;
          if (attempt < 4) await w.restart("h1", { fault: "disp.before_complete:1" });
        }
        await w.restart("h1");
      }
      const exited = await w.waitEvent(a, "worker.exited", (p) => p.reason === "crashed", 30_000);
      const stop = (await w.commands(a, "stop_worker")).find((c) => c.idem_key === `stop_worker:${exited.payload.task_id}`);
      expect(stop).toBeDefined();
      expect(exited.payload.outbox_id).toBe((await w.commands(a, "start_worker"))[0].outbox_id);
      await waitFor(async () => (await w.commands(b, "start_worker"))[0]?.claimed_at, "Goal B claimed after stop executor");
    });
  }, 90_000);
}

it("Scenario: C4-DSP-08a failures after the intent never free a slot early [5]", async () => {
  await run("dsp08a5", { hosts: [{ fault: "disp.before_complete:1" }], timeScale: 0.01, env: { CIMEDIC_MAX_WORKERS: "1" }, harness: { executors: { pid_start_unverifiable: true, start_worker: { worker: { run_ms: 60_000 } } } } }, async (w) => {
    const a = await w.createGoal();
    const b = await w.createGoal();
    for (let attempt = 1; attempt <= 4; attempt++) {
      await w.host().exited;
      if (attempt < 4) await w.restart("h1", { fault: "disp.before_complete:1" });
    }
    await w.restart("h1");
    await waitFor(async () => (await w.commands(a, "stop_worker")).some((c) => c.state === "dead" && c.error_code === "worker_unconfirmed"), "unconfirmed stop", 30_000);
    expect(await w.ofType(a, "worker.exited")).toEqual([]);
    expect((await w.commands(b, "start_worker"))[0]?.claimed_at ?? null).toBeNull();
  });
}, 90_000);

it("Scenario: C4-DSP-08a failures after the intent never free a slot early [6]", async () => {
  await run("dsp08a6", { env: { CIMEDIC_MAX_WORKERS: "1" }, harness: { executors: { start_worker: { retry_before_begin_spawn: "always" } } } }, async (w) => {
    const a = await w.createGoal();
    const b = await w.createGoal();
    const dead = await w.waitEvent(a, "outbox.dead", (p) => p.error_code === "claims_exhausted", 30_000);
    const exited = await w.waitEvent(a, "worker.exited", (p) => p.reason === "crashed");
    expect(exited.goal_seq).toBe(dead.goal_seq + 1);
    expect(exited.payload.outbox_id).toBe(dead.payload.outbox_id);
    expect(w.starts()).toEqual([]);
    await waitFor(async () => (await w.commands(b, "start_worker"))[0]?.claimed_at, "Goal B claimed");
    expect((await w.goal(a)).state).not.toBe("working");
  });
}, 60_000);

for (const row of [7, 8] as const) {
  it(`Scenario: C4-DSP-08a failures after the intent never free a slot early [${row}]`, async () => {
    await run(`dsp08a${row}`, {
      hosts: [{ fault: "disp.before_complete:1" }],
      timeScale: 0.01,
      harness: { executors: { pid_start_unverifiable: row === 8, run_review: { test_run_ms: 60_000 } } },
    }, async (w) => {
      const goal = await w.createGoal();
      for (let attempt = 1; attempt <= 4; attempt++) {
        await w.host().exited;
        if (attempt < 4) await w.restart("h1", { fault: "disp.before_complete:1" });
      }
      await w.restart("h1");
      const reviewTaskId = (await w.ofType(goal, "task.created", (p) => p.role === "reviewer"))[0]?.payload.task_id;
      const stop = await waitFor(async () => (await w.commands(goal, "stop_worker")).find((c) => c.task_id === reviewTaskId) ?? null, "review stop", 30_000);
      if (row === 7) {
        const rejected = await w.waitEvent(goal, "review.rejected");
        expectInterruptedReview(rejected);
        await waitFor(() => w.scopeRecords(goal).some((r) => r.disposed), "review scope disposed");
      } else {
        await waitFor(async () => (await w.store.getCommand(stop.outbox_id)).state === "dead", "unconfirmed review stop");
        expect(await w.ofType(goal, "review.rejected")).toEqual([]);
        expect(w.scopeRecords(goal).some((r) => r.disposed)).toBe(false);
      }
    });
  }, 120_000);
}

for (const row of [1, 2, 3] as const) {
  it(`Scenario: C4-DSP-09a terminal goal releases this host's resources by type [${row}]`, async () => {
    await run(`dsp09a${row}`, {
      harness: row === 3 ? { cascade: "diverge", executors: { start_worker: { retry_before_begin_spawn: "always" } } } : undefined,
    }, async (w) => {
      const goal = await w.createGoal();
      if (row === 1) await expectTerminal(w, goal, "finished", "fixed");
      if (row === 2) {
        await w.waitEvent(goal, "review.started");
        await w.kill(goal);
        await expectTerminal(w, goal, "stopped", "kill_switch");
      }
      if (row === 3) await expectTerminal(w, goal, "stopped", "internal_error");
      await waitFor(() => w.scopeRecords(goal).filter((r) => r.disposed).length === 1, "scope disposed", 5000);
      const resources = w.scopeRecords(goal)[0];
      expect(existsSync(resources.review_copy_path)).toBe(false);
      expect(existsSync(resources.workspace_path)).toBe(row !== 1);
      expect(w.lifecycle((r) => r.goal_id === goal && r.kind === "start" && !r.exit_mono)).toEqual([]);
    });
  }, 120_000);
}
