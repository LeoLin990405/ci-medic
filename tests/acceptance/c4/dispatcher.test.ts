import { join } from "node:path";
import { expect, it } from "vitest";
import { CHECK_IDS } from "../../helpers/builders.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { expectInterruptedReview, expectOnly, expectTerminal, waitLog } from "../../helpers/c4/checks.js";
import { waitFor, withWorld, type World, type WorldOptions } from "../../helpers/c4/world.js";

const tmp = useTmpDirs();
const run = (label: string, opts: Omit<WorldOptions, "label">, body: (w: World) => Promise<void>) =>
  withWorld(tmp(label), { label, ...opts }, body);

for (const row of [1, 2] as const) {
  it(`Scenario: C4-DSP-01a lanes, leases and latency are observable [${row}]`, async () => {
    await run(`dsp01a${row}`, { harness: { doorbell: row === 1 } }, async (w) => {
      const samples = [];
      for (let i = 0; i < 20; i++) {
        const goal = await w.createGoal();
        const kill = await w.kill(goal);
        const command = await waitFor(async () => {
          const rows = await w.commands(goal, "stop_worker");
          return rows.find((c) => c.idem_key.endsWith(":kill") && c.claimed_at) ?? null;
        }, "claimed kill stop", 5_000);
        const operator = (await w.ofType(goal, "operator.kill"))[0];
        samples.push(Date.parse(command.claimed_at) - Date.parse(operator.ts));
        expect(kill.goal_ids).toContain(goal);
      }
      samples.sort((a, b) => a - b);
      expect(samples[Math.ceil(samples.length * 0.95) - 1]).toBeLessThanOrEqual(200);
    });
  }, 120_000);
}

it("Scenario: C4-DSP-01a lanes, leases and latency are observable [3]", async () => {
  await run("dsp01a3", {}, async (w) => {
    const goal = await w.createGoal();
    await w.waitEvent(goal, "review.passed");
    await w.kill(goal);
    const commands = await w.commands(goal);
    for (const [kind, expected] of [["start_worker", 720_000], ["run_review", 390_000], ["stop_worker", 45_000]] as const) {
      const command = commands.find((c) => c.kind === kind);
      expect(command, kind).toBeDefined();
      const lease = Date.parse(command.lease_expires_at) - Date.parse(command.claimed_at);
      expect(lease).toBeGreaterThanOrEqual(expected - 1000);
      expect(lease).toBeLessThanOrEqual(expected + 1000);
    }
  });
}, 90_000);

it("Scenario: C4-DSP-01a lanes, leases and latency are observable [4]", async () => {
  await run("dsp01a4", {
    env: { CIMEDIC_MAX_WORKERS: "1" },
    harness: { bulkhead: 5, executors: { start_worker: { worker: { run_ms: 2000 } }, run_review: { test_run_ms: 2000 } } },
  }, async (w) => {
    const goals = [];
    for (let i = 0; i < 5; i++) goals.push(await w.createGoal());
    for (const goal of goals) await expectTerminal(w, goal, "finished", "fixed");
    const intervals = w.logs().filter((l) => l.msg === "command.started").map((start) => {
      const finish = w.log("command.finished", (d) => d.outbox_id === start.detail?.outbox_id)[0];
      return { start: Date.parse(start.detail.db_ts), end: Date.parse(finish?.detail.db_ts) };
    });
    for (const point of intervals.flatMap((x) => [x.start, x.end])) {
      expect(intervals.filter((x) => x.start <= point && point < x.end).length).toBeLessThanOrEqual(3);
    }
  });
}, 120_000);

it("Scenario: C4-DSP-01b global worker bulkhead honored across hosts", async () => {
  await run("dsp01b", { hosts: [], env: { CIMEDIC_MAX_WORKERS: "2" } }, async (w) => {
    const goals = [];
    for (let i = 0; i < 6; i++) goals.push(await w.createGoal());
    for (const id of ["h1", "h2"]) await w.startHost({ id, roles: ["dispatcher"], harness: { executors: { start_worker: { worker: { run_ms: 2000, bulkhead_dir: join(w.dataDir, "bulkhead") } } } } });
    await w.startHost({ id: "scheduler", roles: ["scheduler"] });
    for (const goal of goals) await expectTerminal(w, goal, "finished", "fixed");
    expect(w.overlapMarkers()).toEqual([]);
    const starts = w.lifecycle((r) => r.kind === "start");
    for (const start of starts) {
      const active = starts.filter((other) => Number(other.mono) <= Number(start.mono) && w.lifecycle((r) => r.kind === "exit" && r.pgid === other.pgid && Number(r.mono) > Number(start.mono)).length > 0);
      expect(active.length).toBeLessThanOrEqual(2);
    }
  });
}, 120_000);

const registryRows = [
  { row: 1, registry: "unknown_push", error: "factory_unknown_kind", text: "unexpected executor kind push" },
  { row: 2, registry: "missing_run_review", error: "missing executor run_review", text: "missing executor run_review" },
  { row: 3, registry: "duplicate_start_worker", error: "factory_duplicate_kind", text: "factory_duplicate_kind" },
] as const;
for (const row of registryRows) {
  it(`Scenario: C4-DSP-02a registry violations fail start-up [${row.row}]`, async () => {
    await run(`dsp02a${row.row}`, { hosts: [{ harness: { registry: row.registry } }] }, async (w) => {
      const exited = await w.host().exited;
      expect(exited.code).toBe(78);
      expect(w.host().stderr).toContain(row.error);
      expect(w.host().stderr).toContain(row.text);
      expect((await w.host().readyz()).status).not.toBe(200);
    });
  }, 30_000);
}

it("Scenario: C4-DSP-02a registry violations fail start-up [4]", async () => {
  await run("dsp02a4", { hosts: [{ env: { NODE_ENV: "production" } }] }, async (w) => {
    expect((await w.host().exited).code).toBe(78);
    expect(w.host().stderr).toContain("factory_fake_in_production");
    expect((await w.host().readyz()).status).not.toBe(200);
  });
}, 30_000);

it("Scenario: C4-DSP-02a registry violations fail start-up [5]", async () => {
  await run("dsp02a5", { hosts: [{ env: { NODE_ENV: "production", CIMEDIC_TEST_FAULT: "sched.before_tx_commit" } }] }, async (w) => {
    expect((await w.host().exited).code).toBe(78);
    expect(w.host().stderr).toContain("test hooks are only allowed when NODE_ENV=test");
    expect((await w.host().readyz()).status).not.toBe(200);
  });
}, 30_000);

it("Scenario: C4-DSP-03a executor results are handled per contract [1]", async () => {
  await run("dsp03a1", { hosts: [], timeScale: 0.01, harness: { executors: { start_worker: { hang_after_claim: true, worker: { run_ms: 200 } } } } }, async (w) => {
    const goal = await w.createGoal();
    await w.startHost({ id: "h1", roles: ["scheduler", "dispatcher"] });
    const started = await w.waitEvent(goal, "worker.started");
    await w.startHost({ id: "h2", roles: ["dispatcher"] });
    await waitFor(() => w.executorCalls((c) => c.method === "recover" && c.outbox_id === started.payload.outbox_id), "recover call");
    const recover = w.executorCalls((c) => c.method === "recover")[0];
    expect(recover.prior.events_for_outbox.length).toBeGreaterThan(0);
  });
}, 90_000);

it("Scenario: C4-DSP-03a executor results are handled per contract [2]", async () => {
  await run("dsp03a2", { harness: { executors: { start_worker: { retry_before_begin_spawn: "always" } } } }, async (w) => {
    const goal = await w.createGoal();
    await waitFor(async () => (await w.goal(goal)).state !== "working" && (await w.commands(goal, "start_worker"))[0]?.state === "dead", "retry exhaustion", 30_000);
    const claims = w.executorCalls((c) => c.method === "execute");
    expect(claims).toHaveLength(4);
    for (const [i, expected] of [1000, 2000, 4000].entries()) {
      const gap = claims[i + 1].mono - claims[i].mono;
      expect(gap).toBeGreaterThanOrEqual(expected * 0.5);
      expect(gap).toBeLessThanOrEqual(expected * 1.5);
    }
    const command = (await w.commands(goal, "start_worker"))[0];
    expect(command.error_code).toBe("claims_exhausted");
    expect(await w.ofType(goal, "worker.exited", (p) => p.reason === "crashed")).toHaveLength(1);
  });
}, 60_000);

it("Scenario: C4-DSP-03a executor results are handled per contract [3]", async () => {
  await run("dsp03a3", { hosts: [], timeScale: 0.01, harness: { executors: { start_worker: { complete_after_ms: 5000, worker: { run_ms: 200 } } } } }, async (w) => {
    const goal = await w.createGoal();
    await w.startHost({ id: "h1", roles: ["scheduler", "dispatcher"] });
    await w.waitEvent(goal, "worker.started");
    await w.startHost({ id: "h2", roles: ["dispatcher"] });
    await waitLog(w, "command.stale_completion");
    expect(await w.ofType(goal, "worker.exited")).toHaveLength(1);
    expect(w.executorCalls((c) => c.method === "complete" && c.stale)).toHaveLength(1);
  });
}, 60_000);

it("Scenario: C4-DSP-03a executor results are handled per contract [4]", async () => {
  const synthetic = ["sk-ant", "synthetic-c4-not-a-real-secret"].join("-");
  const path = "/private/c4/synthetic/review.ts";
  await run("dsp03a4", { harness: { executors: { run_review: { throw_before_spawn: { message: `Error: ${synthetic} at ${path}:12:3` } } } } }, async (w) => {
    const goal = await w.createGoal();
    await w.waitEvent(goal, "outbox.dead", (p) => p.kind === "run_review");
    const dead = (await w.ofType(goal, "outbox.dead"))[0];
    expect(dead.payload.error_code).toBe("executor_failed");
    expect(dead.payload.last_error).not.toContain(synthetic);
    expect(dead.payload.last_error).not.toContain(path);
    expect(dead.payload.last_error).not.toMatch(/\n\s+at\s+/);
    expect(JSON.stringify(w.logs())).not.toContain(synthetic);
    expect(JSON.stringify(w.logs())).not.toContain(path);
  });
}, 60_000);

it("Scenario: C4-DSP-03a executor results are handled per contract [5]", async () => {
  await run("dsp03a5", { harness: { executors: { start_worker: { worker: { run_ms: 3000 } } } } }, async (w) => {
    const goal = await w.createGoal();
    const command = (await w.commands(goal, "start_worker"))[0] ?? await waitFor(async () => (await w.commands(goal, "start_worker"))[0] ?? null, "worker command");
    await new Promise((r) => setTimeout(r, 1000));
    expect((await w.store.getCommand(command.outbox_id)).state).toBe("running");
    await waitFor(async () => (await w.store.getCommand(command.outbox_id)).state === "done", "worker done", 10_000);
  });
}, 30_000);

it("Scenario: C4-DSP-03a executor results are handled per contract [6]", async () => {
  await run("dsp03a6", { timeScale: 0.01, harness: { executors: { hard_deadline_ms: { start_worker: 3000 }, start_worker: { worker: { run_ms: 60_000, ignore_sigterm: true } } } } }, async (w) => {
    const goal = await w.createGoal();
    const exited = await w.waitEvent(goal, "worker.exited", (p) => p.reason === "timeout", 10_000);
    expect(exited.payload.detail).toContain("executor hard deadline");
    const command = (await w.commands(goal, "start_worker"))[0];
    expect(command.state).toBe("done");
    expect(Date.parse(command.completed_at)).toBeLessThan(Date.parse(command.lease_expires_at));
    await w.waitGone(exited.payload.task_id);
    expect(w.lifecycle((r) => r.task_id === exited.payload.task_id && r.kind === "signal" && r.signal === "SIGKILL")).toHaveLength(1);
  });
}, 30_000);

it("Scenario: C4-DSP-03a executor results are handled per contract [7]", async () => {
  await run("dsp03a7", { env: { CIMEDIC_MAX_WORKERS: "1" }, harness: { executors: { start_worker: { throw_before_begin_spawn: { error: "PermanentExecutorError", code: "sandbox_unavailable" } } } } }, async (w) => {
    const goal = await w.createGoal();
    const waiting = await w.createGoal();
    const dead = await w.waitEvent(goal, "outbox.dead", (p) => p.error_code === "sandbox_unavailable");
    const exited = await w.waitEvent(goal, "worker.exited", (p) => p.reason === "crashed");
    expect(exited.goal_seq).toBe(dead.goal_seq + 1);
    expect(exited.payload.outbox_id).toBe(dead.payload.outbox_id);
    expect(exited.payload.exit_code).toBeNull();
    expect(w.lifecycle((r) => r.goal_id === goal && r.kind === "start")).toEqual([]);
    expect(w.starts()).toEqual([]);
    await expectTerminal(w, goal, "stopped", "sandbox_unavailable");
    await waitFor(async () => (await w.commands(waiting, "start_worker"))[0]?.claimed_at, "waiting Goal claimed after slot release");
  });
}, 60_000);

it("Scenario: C4-DSP-03a executor results are handled per contract [8]", async () => {
  await run("dsp03a8", { hosts: [], pauses: ["disp.after_begin_spawn"], timeScale: 0.01 }, async (w) => {
    const goal = await w.createGoal();
    await w.startHost({ id: "foreign", roles: ["scheduler", "dispatcher"] });
    await w.waitPaused("disp.after_begin_spawn");
    w.host("foreign").signal("SIGSTOP");
    await w.startHost({ id: "local", roles: ["dispatcher"] });
    await waitLog(w, "recover.foreign_host");
    const command = (await w.commands(goal, "start_worker"))[0];
    expect(command.state).toBe("pending");
    expect(await w.ofType(goal, "worker.exited")).toEqual([]);
    w.host("foreign").signal("SIGCONT");
  });
}, 60_000);

it("Scenario: C4-DSP-03a executor results are handled per contract [9]", async () => {
  await run("dsp03a9", { timeScale: 0.01, harness: { executors: { hard_deadline_ms: { run_review: 3000 }, run_review: { test_run_ms: 60_000 } } } }, async (w) => {
    const goal = await w.createGoal();
    const rejected = await w.waitEvent(goal, "review.rejected", (p) => p.outcome === "timeout", 20_000);
    expect(rejected.payload.checks).toHaveLength(7);
    expect([...rejected.payload.failed].sort()).toEqual(rejected.payload.checks.filter((c: { ok: boolean }) => !c.ok).map((c: { id: string }) => c.id).sort());
    expect(rejected.payload.checks.find((c: { id: string }) => c.id === "fresh_clone_tests").detail).toBe("executor hard deadline");
    for (const check of rejected.payload.checks.filter((c: { id: string }) => c.id !== "fresh_clone_tests" && !c.ok)) expect(check.detail).toBe("not run (timeout)");
    await waitFor(() => w.executorCalls((c) => c.method === "cleanup" && c.confirmed_gone), "review cleanup");
  });
}, 60_000);

it("Scenario: C4-DSP-03a executor results are handled per contract [10]", async () => {
  await run("dsp03a10", { timeScale: 0.01, harness: { executors: { hard_deadline_ms: { stop_worker: 3000 }, stop_worker: { hang: true } } } }, async (w) => {
    const goal = await w.createGoal();
    await w.waitEvent(goal, "worker.started");
    await w.kill(goal);
    await waitFor(async () => (await w.commands(goal, "stop_worker")).some((c) => c.retry_in_ms === 200), "stop retry");
    const stopOutboxId = (await w.commands(goal, "stop_worker"))[0]?.outbox_id;
    expect(await w.ofType(goal, "worker.exited", (p) => p.outbox_id === stopOutboxId)).toEqual([]);
    await waitFor(async () => (await w.commands(goal, "stop_worker")).some((c) => c.attempts >= 2), "immediate stop retry", 5_000);
  });
}, 30_000);

it("Scenario: C4-DSP-03a executor results are handled per contract [11]", async () => {
  await run("dsp03a11", { harness: { executors: { run_review: { snapshot_mismatch: true } } } }, async (w) => {
    const goal = await w.createGoal();
    const rejected = await w.waitEvent(goal, "review.rejected");
    expectInterruptedReview(rejected, "snapshot verification failed");
    expect(w.executorCalls((c) => c.method === "release" && c.kind === "run_review")).toHaveLength(1);
    expect(w.starts(undefined, "review_test")).toEqual([]);
    expect(w.lifecycle((r) => r.kind === "refused" && r.reason === "snapshot_mismatch")).toHaveLength(1);
    expect(await w.ofType(goal, "outbox.dead", (p) => p.kind === "run_review")).toEqual([]);
    expect(await w.ofType(goal, "review.rejected")).toHaveLength(1);
  });
}, 60_000);

it("Scenario: C4-DSP-04a stale executor progress rejected and its worker stopped", async () => {
  await run("dsp04a", { hosts: [], timeScale: 0.01, harness: { executors: { start_worker: { worker: { run_ms: 60_000 } } } } }, async (w) => {
    const goal = await w.createGoal();
    await w.startHost({ id: "h1", roles: ["scheduler", "dispatcher"] });
    const started = await w.waitEvent(goal, "worker.started");
    w.host("h1").signal("SIGSTOP");
    await w.startHost({ id: "h2", roles: ["dispatcher"] });
    await waitFor(() => w.executorCalls((c) => c.method === "recover"), "second claim");
    w.host("h1").signal("SIGCONT");
    await waitLog(w, "appendProgress.StaleClaim");
    expect(await w.ofType(goal, "worker.output", (p) => p.text === "stale executor output")).toEqual([]);
    await w.waitGone(started.payload.task_id, 3000);
    const count = (await w.events(goal)).length;
    await new Promise((r) => setTimeout(r, 500));
    expect((await w.events(goal)).length).toBe(count);
  });
}, 60_000);
