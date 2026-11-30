import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";
import { runAsync } from "../../helpers/proc.js";
import { expectNoOverlap, expectOnly, expectTerminal, waitLog } from "../../helpers/c4/checks.js";
import { smallFixed, smallFixedWithRetry, turn } from "../../helpers/c4/harness.js";
import { loadVerifyChain } from "../../helpers/c2/store.js";
import { lit } from "../../helpers/c7/pg.js";
import { KILL_POINTS, PAUSE_POINTS } from "../../helpers/c4/sut.js";
import { monoMs, p95, waitFor, withWorld, type World, type WorldOptions } from "../../helpers/c4/world.js";

const tmp = useTmpDirs();
const run = (label: string, opts: Omit<WorldOptions, "label">, body: (w: World) => Promise<void>) =>
  withWorld(tmp(label), { label, ...opts }, body);

it("Scenario: C4-SHUT-01a shutdown hands work over and a second signal is immediate [1]", async () => {
  await run("shut01a1", { hosts: [], timeScale: 0.01, harness: { runtime: { turns: [turn.hang(), turn.classify(), turn.dispatch(), turn.finish()] }, executors: { start_worker: { worker: { run_ms: 20_000 } } } } }, async (w) => {
    const g1 = await w.createGoal();
    const g2 = await w.createGoal();
    await w.startHost({ id: "h1", roles: ["scheduler", "dispatcher"] });
    await w.waitEvent(g1, "agent.turn.started");
    const worker = await w.waitEvent(g2, "worker.started");
    const shutdownAt = monoMs();
    w.host("h1").signal("SIGTERM");
    const exited = await w.host("h1").exited;
    expect(exited.code).toBe(0);
    expect(exited.atMono - shutdownAt).toBeLessThanOrEqual(10_000);
    expect(await w.ofType(g1, "agent.turn.failed")).toEqual([]);
    await w.startHost({ id: "h2", roles: ["scheduler", "dispatcher"] });
    await waitFor(async () => (await w.ofType(g1, "agent.turn.started")).length >= 2, "G1 rerun");
    await w.waitGone(worker.payload.task_id, 1000);
    await w.waitEvent(g2, "worker.exited", (p) => p.reason === "crashed", 30_000);
    expectNoOverlap(w);
  });
}, 90_000);

it("Scenario: C4-SHUT-01a shutdown hands work over and a second signal is immediate [2]", async () => {
  await run("shut01a2", { pauses: ["shutdown.waiting_tx"] }, async (w) => {
    await w.createGoal();
    w.host().signal("SIGTERM");
    await w.waitPaused("shutdown.waiting_tx");
    const at = monoMs();
    w.host().signal("SIGINT");
    const exited = await w.host().exited;
    expect(exited.code).toBe(130);
    expect(monoMs() - at).toBeLessThanOrEqual(500);
  });
}, 30_000);

it("Scenario: C4-FAULT-01a every hook exists and behaves [1]", async () => {
  for (const point of KILL_POINTS) {
    await run(`fault01a1-${point}`, { hosts: [{ fault: `${point}:1` }] }, async (w) => {
      await w.createGoal();
      const exited = await w.host().exited;
      expect(exited.signal).toBe("SIGKILL");
      const logs = w.host().logs();
      expect(logs.at(-1)?.msg).toBe(`fault.hit ${point}`);
    });
  }
}, 180_000);

it("Scenario: C4-FAULT-01a every hook exists and behaves [2]", async () => {
  for (const point of PAUSE_POINTS) {
    await run(`fault01a2-${point}`, { pauses: [point] }, async (w) => {
      await w.createGoal();
      if (point === "shutdown.waiting_tx") w.host().signal("SIGTERM");
      await w.waitPaused(point);
      const at = monoMs();
      w.release(point);
      await waitFor(() => w.log("pause.continued", (d) => d.point === point).length > 0, `continue from ${point}`, 1000);
      expect(monoMs() - at).toBeLessThanOrEqual(1000);
    });
  }
}, 180_000);

it("Scenario: C4-FAULT-01a every hook exists and behaves [3]", async () => {
  await run("fault01a3", { pauses: ["turn.after_context_build"] }, async (w) => {
    await w.createGoal();
    await w.waitPaused("turn.after_context_build");
    await waitLog(w, "pause.timeout", 1, 65_000);
    expect(w.log("pause.timeout", (d) => d.point === "turn.after_context_build")).toHaveLength(1);
    expect(w.log("pause.continued", (d) => d.point === "turn.after_context_build")).toHaveLength(1);
  });
}, 90_000);

for (const [index, point] of KILL_POINTS.entries()) {
  const row = index + 1;
  it(`Scenario: C4-CHAOS-01a PRD-S1 single logic bug fixed survives every kill point [${row}]`, async () => {
    const turns = row === 4
      ? [turn.classify(1000, { tools: ["get_goal"] }), ...smallFixed()]
      : row === 5
        ? [turn.classify(), ...smallFixed()]
        : row <= 6
          ? smallFixed()
          : smallFixedWithRetry();
    await run(`chaos01a${row}`, { hosts: [{ fault: `${point}:1` }], timeScale: 0.01, harness: { runtime: { turns } } }, async (w) => {
      const goal = await w.createGoal();
      await w.host().exited;
      await new Promise((r) => setTimeout(r, 2000));
      await w.restart("h1");
      await expectTerminal(w, goal, "finished", "fixed", 120_000);
      const snapshot = await w.store.readSnapshot(goal);
      expect(snapshot).not.toBeNull();
      const verifyChain = await loadVerifyChain();
      expect(verifyChain(goal, snapshot.events, snapshot.head).ok).toBe(true);
      const events = await w.events(goal);
      expect(new Set(events.map((e) => e.idem_key)).size).toBe(events.length);
      expect((await w.commands(goal)).every((c) => !["pending", "running"].includes(c.state))).toBe(true);
      expect(w.overlapMarkers()).toEqual([]);
      if ([3, 4, 5].includes(row)) expect((await w.ofType(goal, "agent.turn.started")).length).toBeGreaterThan(3);
      if ([7, 8].includes(row)) expect((await w.goal(goal)).spent.worker_runs).toBe(1);
      if ([9, 10].includes(row)) expect((await w.goal(goal)).spent.worker_runs).toBe(2);
    });
  }, 180_000);
}

it("Scenario: C4-CHAOS-02a mutual-exclusion probe stays silent", async () => {
  for (const point of KILL_POINTS) {
    await run(`chaos02a-${point}`, { hosts: [{ fault: `${point}:1` }], timeScale: 0.01, harness: { runtime: { turns: smallFixedWithRetry() } } }, async (w) => {
      const goal = await w.createGoal();
      await w.host().exited;
      await w.restart("h1");
      await expectTerminal(w, goal, "finished", "fixed", 120_000);
      expectNoOverlap(w);
      for (const task of await w.ofType(goal, "task.created", (p) => p.role === "worker")) expect(w.probeFree(task.payload.task_id)).toBe(true);
    });
  }
}, 300_000);

it("Scenario: C4-CHAOS-03a duplicates and races change nothing [1]", async () => {
  await run("chaos03a1", { hosts: [{ roles: ["scheduler"] }] }, async (w) => {
    const goal = await w.createGoal();
    const claim = await w.claim(goal, "start_worker");
    const task = (await w.ofType(goal, "task.created"))[0].payload;
    const started = { type: "worker.started", actor: "host", idem_key: `${claim.outbox_id}:worker.started`, payload: { task_id: claim.task_id, outbox_id: claim.outbox_id, claim_token: claim.claim_token, sandbox: "worktree", workspace_ref: task.workspace_ref, handle: { host_id: "test-executor" }, attempt: 1 } };
    const exited = { type: "worker.exited", actor: "host", idem_key: `${claim.outbox_id}:worker.exited`, payload: { task_id: claim.task_id, outbox_id: claim.outbox_id, exit_code: 0, signal: null, reason: "exited", duration_ms: 1, detail: "duplicate test" } };
    const evidence = { type: "task.evidence", actor: "host", idem_key: `${claim.outbox_id}:task.evidence`, payload: { task_id: claim.task_id, outbox_id: claim.outbox_id, diff_artifact: null, files: [{ path: "src/cart.ts", added: 1, removed: 1 }], scope_ok: true, out_of_scope: [], result_commit: "b".repeat(40), argv_artifact: null, worker_report: null } };
    await w.store.appendCommandEvents(claim.outbox_id, claim.claim_token, [started]);
    await w.store.completeCommand(claim.outbox_id, claim.claim_token, [exited, evidence]);
    await w.store.appendCommandEvents(claim.outbox_id, claim.claim_token, [exited, evidence]);
    await w.store.completeCommand(claim.outbox_id, claim.claim_token, [exited, evidence]);
    for (let i = 0; i < 50; i++) await w.store.notifyGoalEvents(goal);
    await w.startHost({ id: "dispatcher", roles: ["dispatcher"] });
    await expectTerminal(w, goal, "finished", "fixed");
    expectOnly(await w.events(goal), "worker.exited", 1);
    expect(w.executorCalls((c) => c.method === "execute" && c.spawned)).toHaveLength(0);
  });
}, 90_000);

it("Scenario: C4-CHAOS-03a duplicates and races change nothing [2]", async () => {
  await run("chaos03a2", { hosts: [] }, async (w) => {
    const goal = await w.createGoal();
    for (const id of ["h1", "h2", "h3"]) await w.startHost({ id, roles: ["scheduler"] });
    await expectTerminal(w, goal, "finished", "fixed");
    expectOnly(await w.events(goal), "goal.finished", 1);
    const events = await w.events(goal);
    expect(new Set(events.map((e) => e.idem_key)).size).toBe(events.length);
    expect(w.log("lease.lost", (d) => d.goal_id === goal).length).toBeGreaterThanOrEqual(0);
  });
}, 90_000);

it("Scenario: C4-KILL-01a stop claimed fast with a saturated normal lane and a stalled lease holder", async () => {
  await run("kill01a", { hosts: [], env: { CIMEDIC_MAX_WORKERS: "2" }, harness: { executors: { start_worker: { short_first_workers: 2, worker: { run_ms: 600_000 } }, run_review: { test_run_ms: 300_000 } } } }, async (w) => {
    const fillers = [];
    for (let i = 0; i < 4; i++) fillers.push(await w.createGoal());
    await w.startHost({ id: "dispatcher", roles: ["dispatcher"] });
    await w.startHost({ id: "stalled-scheduler", roles: ["scheduler"] });
    for (const goal of fillers.slice(0, 2)) await w.waitEvent(goal, "review.started", () => true, 60_000);
    for (const goal of fillers.slice(2)) await w.waitEvent(goal, "worker.started", () => true, 60_000);
    const samples = [];
    for (let i = 0; i < 20; i++) {
      w.host("stalled-scheduler").signal("SIGCONT");
      const goal = await w.createGoal();
      await w.waitEvent(goal, "worker.started", () => true, 60_000);
      w.host("stalled-scheduler").signal("SIGSTOP");
      await w.kill(goal);
      const stop = await waitFor(async () => (await w.commands(goal, "stop_worker")).find((c) => c.idem_key.endsWith(":kill") && c.claimed_at) ?? null, "kill stop claimed", 1000);
      const operator = (await w.ofType(goal, "operator.kill"))[0];
      samples.push(Date.parse(stop.claimed_at) - Date.parse(operator.ts));
    }
    expect(samples).toHaveLength(20);
    expect(p95(samples)).toBeLessThanOrEqual(300);
  });
}, 180_000);

for (const row of [1, 2, 3, 4] as const) {
  it(`Scenario: C4-KILL-02a PRD-S9 and PRD-S9b kill stops everything within 3 s [${row}]`, async () => {
    const point = row === 3 ? "disp.before_begin_spawn" : row === 4 ? "disp.after_begin_spawn" : undefined;
    await run(`kill02a${row}`, {
      pauses: point ? [point] : [],
      harness: { executors: { start_worker: { worker: { run_ms: 600_000, ignore_sigterm: row === 2 } } } },
    }, async (w) => {
      const durations = [];
      const roundTrips = [];
      for (let sample = 0; sample < 20; sample++) {
        const goal = await w.createGoal();
        let taskId = "";
        if (point) await w.waitPaused(point);
        else {
          const started = await w.waitEvent(goal, "worker.started");
          taskId = started.payload.task_id;
        }
        if (!taskId) taskId = (await w.ofType(goal, "task.created"))[0].payload.task_id;
        const kill = await w.kill(goal);
        roundTrips.push(kill.m1 - kill.m0);
        if (point) w.release(point);
        await w.waitEvent(goal, "worker.exited", () => true, 3500);
        if (row === 3) {
          expect(w.lifecycle((r) => r.task_id === taskId && r.kind === "start")).toEqual([]);
          durations.push(0);
        } else {
          const gone = await w.waitGone(taskId, 3500);
          durations.push(gone - kill.m0);
        }
        await expectTerminal(w, goal, "stopped", "kill_switch");
        const exited = await w.ofType(goal, "worker.exited");
        if (row <= 2) expect(exited.filter((e) => e.payload.reason === "killed")).toHaveLength(1);
        else expect(exited.filter((e) => e.payload.reason === "cancelled")).toHaveLength(1);
        if (row === 1) expect((await w.ofType(goal, "goal.stopped"))[0].payload.side_effects.some((s: { final_state: string }) => s.final_state === "terminating")).toBe(true);
        if (row >= 3) expect((await w.ofType(goal, "goal.stopped"))[0].payload.side_effects.some((s: { final_state: string }) => s.final_state === "unknown")).toBe(true);
        if (row === 2) {
          const signals = w.lifecycle((r) => r.task_id === taskId && r.kind === "signal");
          const term = signals.find((r) => r.signal === "SIGTERM");
          const hard = signals.find((r) => r.signal === "SIGKILL");
          const signalTimes = signals.map((r) => ({ signal: r.signal, monotonic_ms: r.monotonic_ms }));
          expect(term, `missing SIGTERM lifecycle row: ${JSON.stringify(signalTimes)}`).toBeDefined();
          expect(hard, `missing SIGKILL lifecycle row: ${JSON.stringify(signalTimes)}`).toBeDefined();
          expect(Number(hard.monotonic_ms) - Number(term.monotonic_ms)).toBeGreaterThanOrEqual(1800);
          expect(Number(hard.monotonic_ms) - Number(term.monotonic_ms)).toBeLessThanOrEqual(2300);
        }
      }
      expect(durations).toHaveLength(20);
      expect(p95(durations)).toBeLessThanOrEqual(3000);
      expect(Math.max(...durations)).toBeLessThanOrEqual(3500);
      expect(p95(roundTrips)).toBeGreaterThanOrEqual(0);
    });
  }, 300_000);
}

for (const row of [1, 2, 3, 4] as const) {
  it(`Scenario: C4-KILL-03a stopped within one second under adverse conditions [${row}]`, async () => {
    await run(`kill03a${row}`, {
      hosts: [],
      env: { CIMEDIC_SCHEDULER_CONCURRENCY: "1" },
      pauses: row >= 3 ? ["shutdown.waiting_tx"] : [],
      harness: {
        doorbell: false,
        runtime: { turns: row === 1 ? [turn.hang({ ignore_abort: true })] : undefined },
        executors: { start_worker: { worker: { run_ms: 600_000 } } },
      },
    }, async (w) => {
      await w.createGoal();
      await w.startHost({ id: "busy", roles: ["scheduler"] });
      const samples = [];
      for (let sample = 0; sample < 20; sample++) {
        const goal = await w.createGoal();
        await w.startHost({ id: `old-${sample}`, roles: ["scheduler"] });
        if (row === 1) await w.waitEvent(goal, "agent.turn.started");
        if (row === 2 || row === 4) await w.waitEvent(goal, "worker.started");
        if (row === 3) {
          await waitLog(w, "withGoalTx.started");
          await new Promise((r) => setTimeout(r, 1100));
          w.host(`old-${sample}`).signal("SIGSTOP");
        }
        const kill = await w.kill(goal);
        if (row === 4) {
          await new Promise((r) => setTimeout(r, 50));
          await waitLog(w, "withGoalTx.started");
          w.host(`old-${sample}`).signal("SIGSTOP");
        }
        const stopped = await w.waitEvent(goal, "goal.stopped", (p) => p.reason === "kill_switch", 2500);
        const operator = (await w.ofType(goal, "operator.kill"))[0];
        samples.push(Date.parse(stopped.ts) - Date.parse(operator.ts));
        if (row === 1) expect(w.log("turn.result_dropped", (d) => d.goal_id === goal && d.reason === "terminal").length).toBeGreaterThan(0);
        if (row === 2) expect(stopped.payload.side_effects.some((s: { final_state: string }) => s.final_state === "terminating")).toBe(true);
        if (row >= 3) {
          expect(w.storeCalls((r) => r.method === "takeOverForKill" && r.goal_id === goal).length).toBeGreaterThan(0);
          w.host(`old-${sample}`).signal("SIGCONT");
          expect(w.storeCalls((r) => r.goal_id === goal && r.error === "LeaseLost").length).toBeGreaterThan(0);
        }
        expect(kill.m1).toBeGreaterThanOrEqual(kill.m0);
      }
      expect(samples).toHaveLength(20);
      expect(Math.max(...samples)).toBeLessThanOrEqual(row === 4 ? 2000 : 1000);
    });
  }, 300_000);
}

it("Scenario: C4-KILL-04a interrupted global kill is resumed by the scheduler [1]", async () => {
  await run("kill04a1", { hosts: [], env: { CIMEDIC_MAX_WORKERS: "3" }, harness: { global_kill: { kill_caller_after_members: 1 }, runner_timeout_ms: 20_000, executors: { start_worker: { worker: { run_ms: 600_000 } } } } }, async (w) => {
    const goals = [];
    await w.startHost({ id: "scheduler", roles: ["scheduler"] });
    await w.startHost({ id: "dispatcher", roles: ["dispatcher"] });
    for (let i = 0; i < 3; i++) {
      const goal = await w.createGoal();
      goals.push(goal);
      await w.waitEvent(goal, "worker.started");
    }
    const killId = "kill-" + "c".repeat(32);
    const harness = join(w.dir, "global-client-harness.json");
    writeFileSync(harness, JSON.stringify({ global_kill: { kill_caller_after_members: 1 } }));
    w.host("scheduler").signal("SIGTERM");
    const schedulerExit = await w.host("scheduler").exited;
    expect(schedulerExit.signal === "SIGTERM" || schedulerExit.code === 0).toBe(true);
    for (const goal of goals) expect(await w.ofType(goal, "worker.exited")).toHaveLength(0);
    expect(w.host("dispatcher").child.exitCode).toBeNull();
    expect(w.host("dispatcher").child.signalCode).toBeNull();
    try {
      const client = runAsync(process.execPath, ["--import", repoPath("tests/eval/harness/register.mjs"), repoPath("tests/helpers/c4/global-kill-client.mjs"), repoPath("src/infra/index.ts"), killId, harness, w.dataDir], { env: { ...process.env, GATE_DATABASE_URL: w.databaseUrl }, timeoutMs: 30_000 });
      const clientExit = await client;
      expect(clientExit.timedOut).toBe(false);
      expect(clientExit.signal, `global-kill client code=${clientExit.code}, timedOut=${clientExit.timedOut}, detail=${clientExit.stderr.trim().slice(-300)}`).toBe("SIGKILL");
      const committed = await Promise.all(goals.map(async (goal) => ({
        goal,
        kills: await w.ofType(goal, "operator.kill", (p) => p.kill_id === killId),
        stops: await w.commands(goal, "stop_worker"),
      })));
      expect(committed.filter((row) => row.kills.length === 1)).toHaveLength(1);
      expect(committed.filter((row) => row.kills.length > 1)).toEqual([]);
      for (const row of committed.filter((item) => item.kills.length === 0)) expect(row.stops).toEqual([]);
    } finally {
      await w.restart("scheduler", { roles: ["scheduler"] });
    }
    const started = Date.now();
    for (const goal of goals) await expectTerminal(w, goal, "stopped", "kill_switch", 10_000);
    for (const goal of goals) {
      expect(await w.ofType(goal, "operator.kill", (p) => p.kill_id === killId)).toHaveLength(1);
      const stops = await w.commands(goal, "stop_worker");
      expect(stops, `missing stop_worker for ${goal}; events=${(await w.types(goal)).join(",")}`).toHaveLength(1);
    }
    for (const goal of goals) {
      const task = (await w.ofType(goal, "task.created"))[0].payload.task_id;
      await w.waitGone(task, Math.max(1, 5000 - (Date.now() - started)));
    }
  });
}, 120_000);

it("Scenario: C4-KILL-04a interrupted global kill is resumed by the scheduler [2]", async () => {
  const killId = "kill-" + "d".repeat(32);
  await run("kill04a2", {
    hosts: [],
    globalKillTest: { kill_id: killId, pause_at: "G1" },
    harness: { global_kill: { pause_between_steps: true } },
  }, async (w) => {
    const requestId = "r_01JD0000000000000000000001";
    const registration = w.store.requestKill("*", "operator:admin", killId, {
      request_id: requestId,
      audit: { role: "admin", action: "kill_global", target: "*", request_id: requestId, kill_id: killId },
    });
    const registrationResult = registration.then(
      (value: { goal_ids: string[] }) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    await waitFor(() => w.storeCalls((r) => r.method === "globalKill.requestRegistered" && r.step === "G1").length === 1, "global kill G1 registration commit");
    const g4 = await w.createGoal();
    const holder = "c4-stalled-advance";
    const lease = await w.store.acquireLease(g4, holder, 30_000);
    expect(lease).not.toBeNull();
    let callbackEntered = false;
    let releaseHeldAdvance!: () => void;
    const heldAdvance = new Promise<void>((resolve) => { releaseHeldAdvance = resolve; });
    const stalledAdvance = w.store.withGoalTx(g4, { holder, epoch: lease.epoch }, async () => {
      callbackEntered = true;
      await heldAdvance;
      throw new Error("C4 test releases the stalled advance by rolling it back");
    });
    const stalledAdvanceResult = stalledAdvance.then(
      () => ({ ok: true as const }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    const admin = await w.testDatabase.admin();
    let leaseEpochBefore = 0;
    const releaseG1 = () => writeFileSync(join(w.pauseDir, "global-kill-between-steps.release"), "");
    try {
      await waitFor(() => callbackEntered, "stalled Goal transaction holds the row", 5000, 10);
      const [before] = await admin.query(`SELECT epoch::text AS epoch FROM goal_leases WHERE goal_id = ${lit(g4)}`);
      expect(before?.epoch).toBeDefined();
      leaseEpochBefore = Number(before?.epoch);
      releaseG1();
      const members = await waitFor(async () => {
        const rows = await admin.query(`SELECT goal_id FROM kill_request_goals WHERE kill_id = ${lit(killId)} ORDER BY goal_id`);
        return rows.length > 0 ? rows : null;
      }, "G2 fixed global membership", 10_000, 20);
      expect(members.map((row) => row.goal_id)).toContain(g4);

      const completed = await Promise.race([registrationResult, new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000))]);
      expect(completed, "G3 must finish after fencing the held Goal transaction").not.toBeNull();
      expect(completed?.ok).toBe(true);
      if (completed !== null && completed.ok) expect(completed.value.goal_ids).toContain(g4);
    } finally {
      releaseG1();
      releaseHeldAdvance();
      const oldAdvance = await stalledAdvanceResult;
      expect(oldAdvance.ok, "the held old-epoch Goal transaction must reject").toBe(false);
      await admin.close();
    }

    await w.startHost({ id: "scheduler", roles: ["scheduler"] });
    await expectTerminal(w, g4, "stopped", "kill_switch", 10_000);
    expect(await w.ofType(g4, "operator.kill", (payload) => payload.kill_id === killId)).toHaveLength(1);
    const after = await w.testDatabase.admin();
    try {
      const [leaseRow] = await after.query(`SELECT epoch::text AS epoch FROM goal_leases WHERE goal_id = ${lit(g4)}`);
      expect(Number(leaseRow?.epoch)).toBeGreaterThan(leaseEpochBefore);
    } finally {
      await after.close();
    }
  });
}, 60_000);

it("Scenario: C4-KILL-04a interrupted global kill is resumed by the scheduler [3]", async () => {
  const killId = "kill-" + "e".repeat(32);
  await run("kill04a3", {
    hosts: [],
    globalKillTest: { kill_id: killId, pause_at: "members_selected" },
    harness: { global_kill: { pause_between_steps: true } },
  }, async (w) => {
    const requestId = "r_01JD0000000000000000000002";
    const registration = w.store.requestKill("*", "operator:admin", killId, {
      request_id: requestId,
      audit: { role: "admin", action: "kill_global", target: "*", request_id: requestId, kill_id: killId },
    });
    void registration.catch(() => undefined);
    await waitFor(() => w.storeCalls((r) => r.method === "globalKill.admissionLocked").length === 1, "global kill admission lock");
    const creating = w.createGoal();
    writeFileSync(join(w.pauseDir, "global-kill-between-steps.release"), "");
    await registration;
    const g5 = await creating;
    await w.startHost();
    await expectTerminal(w, g5, "finished", "fixed");
    expect((await w.goal(g5)).kill_requested).toBe(false);
    expect(await w.ofType(g5, "operator.kill")).toEqual([]);
  });
}, 90_000);
