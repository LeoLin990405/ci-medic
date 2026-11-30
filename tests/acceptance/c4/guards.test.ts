import { expect, it } from "vitest";
import { useTmpDirs } from "../../helpers/repo.js";
import { draft, enqueuedDraft, newTask, outputDraft, progressDraft, startPayload, taskCreatedDraft } from "../../helpers/c2/builders.js";
import type { GoalTx } from "../../../src/orchestration/ports/event-store.js";
import { lit } from "../../helpers/c7/pg.js";
import { appendWorkerOutputs, deadLetters, expectTerminal, waitLog } from "../../helpers/c4/checks.js";
import { smallFixed, turn } from "../../helpers/c4/harness.js";
import { LADDER } from "../../helpers/c4/sut.js";
import { waitFor, withWorld, type World, type WorldOptions } from "../../helpers/c4/world.js";

const tmp = useTmpDirs();
const run = (label: string, opts: Omit<WorldOptions, "label">, body: (w: World) => Promise<void>) =>
  withWorld(tmp(label), { label, ...opts }, body);

for (const [row, maximum, used] of [[1, 60_000, 60_000], [2, 5_000, 3_010]]) {
  it(`Scenario: C4-GRD-01a budget and kill gate every expensive start [${row}]`, async () => {
    await run(`grd01a${row}`, { hosts: [] }, async (w) => {
      const goal = await w.createGoal({ budget: { max_tokens: maximum } });
      const [received] = await w.events(goal);
      const holder = "budget-fixture";
      const { epoch } = await w.store.acquireLease(goal, holder, 10_000);
      await w.store.withGoalTx(goal, { holder, epoch }, async (tx: {
        appendEvents(events: Record<string, unknown>[]): Promise<Array<{ id: string; payload: { turn_id: string } }>>;
      }) => {
        const [started] = await tx.appendEvents([draft("agent.turn.started", {
          cause: received.id,
          payload: { reserved_tokens: used, awaiting_seq: received.goal_seq },
        })]);
        await tx.appendEvents([draft("agent.decision", {
          cause: started.id,
          payload: { turn_id: started.payload.turn_id, usage: { input_tokens: used, output_tokens: 0 } },
        })]);
      });
      await w.store.releaseLease(goal, holder, epoch);
      await w.startHost();
      const stopped = await expectTerminal(w, goal, "stopped", "budget_exhausted");
      expect(stopped.spent.tokens).toBe(used);
      expect(w.runtimeCalls(goal)).toHaveLength(0);
      expect(await w.ofType(goal, "budget.exhausted")).toHaveLength(1);
      expect((await w.ofType(goal, "budget.exhausted"))[0]?.payload.dimension).toBe("tokens");
    });
  }, 60_000);
}

it("Scenario: C4-GRD-01a budget and kill gate every expensive start [3]", async () => {
  await run("grd01a3", {
    harness: { executors: { start_worker: { worker: { run_ms: 60_000 } } } },
  }, async (w) => {
    const goal = await w.createGoal({ budget: { max_worker_runs: 1 } });
    const first = await w.waitEvent(goal, "worker.started");
    const { payload: firstPayload } = await w.store.getCommand(first.payload.outbox_id);
    await waitFor(async () => (await w.goal(goal)).spent.worker_runs === 1, "first worker spend");
    const holder = w.host().id;
    const lease = await w.store.acquireLease(goal, holder, 30_000);
    expect(lease).not.toBeNull();
    const task = newTask();
    const idem = `start_worker:${task}`;
    // Prepare the pending command through the real EventStore. The test
    // isolates the dispatcher fence from admission by workflow policy.
    const outbox = await w.store.withGoalTx(goal, { holder, epoch: lease.epoch }, async (tx: GoalTx) => {
      const [created] = await tx.appendEvents([taskCreatedDraft(task, first.id)]);
      await tx.upsertTaskProjection({
        id: task, goal_id: goal, role: "worker", step_id: null, plan_version: 0, executor: "mock",
        objective: "fixture worker past budget", scope_globs: ["src/**"], state: "pending", attempt: 1,
        retry_of: null, result: null, failure: null,
      });
      const payload = { ...firstPayload, task_id: task, workspace_ref: startPayload(task).workspace_ref };
      const queued = await tx.enqueueCommand({ kind: "start_worker", task_id: task, payload, idem_key: idem });
      await tx.appendEvents([enqueuedDraft(queued.outbox_id, "start_worker", task, idem, created.id)]);
      return queued.outbox_id;
    });
    const refused = await w.waitEvent(goal, "worker.exited", (p) => p.outbox_id === outbox && p.reason === "cancelled");
    expect(refused.payload.task_id).not.toBe(first.payload.task_id);
    expect((await w.ofType(goal, "worker.started")).map((event) => event.payload.task_id)).toEqual([first.payload.task_id]);
    expect(w.lifecycle((record) => record.kind === "start" && record.task_id === refused.payload.task_id)).toEqual([]);
    const db = await w.testDatabase.admin();
    try {
      const [row] = await db.query(`SELECT spawn_intent_at IS NULL AS never_spawned FROM outbox WHERE id = ${lit(outbox)}`);
      expect(row?.never_spawned).toBe("t");
    } finally {
      await db.close();
    }
  });
}, 90_000);

it("Scenario: C4-GRD-01a budget and kill gate every expensive start [4]", async () => {
  await run("grd01a4", { hosts: [{ roles: ["scheduler"] }] }, async (w) => {
    const goal = await w.createGoal();
    const command = await w.claim(goal, "start_worker");
    await w.kill(goal);
    expect(await w.store.beginSpawn(command.outbox_id, command.claim_token)).toEqual({ ok: false, reason: "kill_requested" });
    await expectTerminal(w, goal, "stopped", "kill_switch");
    expect(w.starts()).toEqual([]);
    expect(await w.ofType(goal, "worker.started")).toEqual([]);
  });
}, 30_000);

it("Scenario: C4-GRD-02a each system-loop detector stops the goal with cleanup [1]", async () => {
  await run("grd02a1", {
    hosts: [
      { id: "scheduler", roles: ["scheduler"] },
      { id: "dispatcher", roles: ["dispatcher"] },
    ],
    harness: { executors: { start_worker: { worker: { run_ms: 60_000 } } }, runner_timeout_ms: 20_000 },
  }, async (w) => {
    const goal = await w.createGoal({ limits: { guard_causation_depth_max: 20 } });
    const precondition = await waitFor(async () => (await w.events(goal))
      .find((event) => event.type === "worker.started" || event.type === "goal.stopped"), "worker start or precondition failure", 30_000)
      .catch(async (error: unknown) => {
        const eventSummary = (await w.events(goal)).map((event) => ({ seq: event.goal_seq, type: event.type, reason: event.payload?.reason }));
        const logSummary = w.logs().slice(-30).map((line) => ({ host: line.__host, msg: line.msg, code: line.detail?.code, error_name: line.detail?.error_name }));
        const appPassword = new URL(w.databaseUrl).password;
        const hostSummary = [...w.hosts.values()].map((host) => ({
          id: host.id,
          exit_code: host.child.exitCode,
          signal: host.child.signalCode,
          stderr: host.stderr.replaceAll(w.databaseUrl, "<db-url>").replaceAll(appPassword, "<redacted>").slice(-500),
        }));
        throw new Error(`${error instanceof Error ? error.message : String(error)}; events=${JSON.stringify(eventSummary)}; logs=${JSON.stringify(logSummary)}; hosts=${JSON.stringify(hostSummary)}`);
      });
    expect(precondition.type, JSON.stringify({ events: (await w.events(goal)).map((event) => ({ type: event.type, reason: event.payload?.reason, detector: event.payload?.detector })), dead_letters: await deadLetters(w, goal) })).toBe("worker.started");
    const started = precondition;
    const { task_id: task, outbox_id: outbox, claim_token: token } = started.payload;
    const workerStart = await waitFor(() => w.starts().find((record) => record.outbox_id === outbox), "C6 Worker process start");
    expect(() => process.kill(workerStart.pid, 0)).not.toThrow();

    // Keep the real dispatcher and its C6 Worker alive while only the scheduler is paused. Each
    // output names the preceding persisted event, so the store sees a real causal chain.
    const scheduler = w.host("scheduler");
    scheduler.signalHost("SIGSTOP");
    try {
      let cause = started.id;
      const chain = [];
      for (let line = 1; line <= 30; line += 1) {
        const [event] = await w.store.appendCommandEvents(outbox, token, [outputDraft({ task, cause }, line, `causation link ${line}`)]);
        chain.push(event);
        cause = event.id;
      }
      expect(chain).toHaveLength(30);
      expect(chain.every((event, index) => event.causation_id === (index === 0 ? started.id : chain[index - 1].id))).toBe(true);
      expect(() => process.kill(workerStart.pid, 0)).not.toThrow();
    } finally {
      scheduler.signalHost("SIGCONT");
    }
    const stopped = await expectTerminal(w, goal, "stopped", "internal_error");
    expect(stopped.projection_source).toBe("emergency");
    expect((await deadLetters(w, goal)).map((d) => d.detector)).toEqual(["causation_depth"]);
    const events = await w.events(goal);
    const guard = events.find((e) => e.type === "guard.escalated");
    expect(guard?.payload).toMatchObject({ level: "stop", detector: "causation_depth", threshold: 20 });
    expect(guard?.payload.observed).toBeGreaterThan(20);
    expect(events.find((e) => e.type === "goal.stopped")?.goal_seq).toBeGreaterThan(guard?.goal_seq);
    expect(events.filter((e) => e.type === "guard.escalated")).toHaveLength(1);
    await w.waitGone(task, 6_000);
    expect(() => process.kill(workerStart.pid, 0)).toThrow();
    expect(w.probeFree(task)).toBe(true);
  });
}, 90_000);

it("Scenario: C4-GRD-02a each system-loop detector stops the goal with cleanup [2]", async () => {
  await run("grd02a2", { harness: { executors: { start_worker: { worker: { run_ms: 60_000 } } } } }, async (w) => {
    const goal = await w.createGoal({ limits: { guard_events_per_minute_max: 20 } });
    const started = await w.waitEvent(goal, "worker.started");
    const { task_id: task, outbox_id: outbox, claim_token: token } = started.payload;
    const progress = Array.from({ length: 25 }, (_, index) =>
      progressDraft({ task, outbox, cause: started.id }, index + 1, index.toString(16).padStart(40, "0")));
    expect(await w.store.appendCommandEvents(outbox, token, progress)).toHaveLength(25);
    const terminal = await expectTerminal(w, goal, "stopped", "internal_error");
    expect(terminal.projection_source).toBe("emergency");
    expect((await deadLetters(w, goal))[0]?.detector).toBe("event_rate");
    expect((await w.ofType(goal, "guard.escalated"))[0]?.payload.detector).toBe("event_rate");
    await w.waitGone(task, 6000);
  });
}, 60_000);

it("Scenario: C4-GRD-02a each system-loop detector stops the goal with cleanup [3]", async () => {
  await run("grd02a3", {
    hosts: [{ id: "h1", roles: ["scheduler"] }, { id: "h2", roles: ["dispatcher"] }],
    harness: { executors: { start_worker: { worker: { run_ms: 60_000 } } } },
  }, async (w) => {
    const goal = await w.createGoal({ limits: { guard_delivery_max: 3 } });
    const started = await w.waitEvent(goal, "worker.started");
    const db = await w.testDatabase.admin();
    try {
      await waitFor(async () => {
        const [current] = await db.query(`SELECT c.seq, g.last_seq FROM goals g JOIN cursors c
          ON c.goal_id = g.id AND c.consumer = 'scheduler' WHERE g.id = ${lit(goal)}`);
        return current?.seq === current?.last_seq && Number(current?.seq) >= started.goal_seq;
      }, "scheduler caught up with the running worker");
      w.host("h1").signal("SIGKILL");
      expect((await w.host("h1").exited).signal).toBe("SIGKILL");
      const { task_id: task, outbox_id: outbox, claim_token: token } = started.payload;
      const [pending] = await w.store.appendCommandEvents(outbox, token, [progressDraft({ task, outbox, cause: started.id }, 1)]);
      await w.restart("h1", { roles: ["scheduler"], harness: {
        store: { faults: [{ method: "advanceCursor", error: "Boom", times: "always", match: JSON.stringify(["scheduler", pending.goal_seq]) }] },
      } });
      const terminal = await w.waitTerminal(goal, 40_000).catch(async (error: Error) => {
        const delivery = (await db.query(`SELECT count FROM event_deliveries
          WHERE goal_id = ${lit(goal)} AND consumer = 'scheduler' AND goal_seq = ${Number(pending.goal_seq)}`))[0];
        const state = await w.goal(goal);
        const messages = w.logs("h1").map((entry) => entry.msg ?? entry.message).filter((message): message is string => typeof message === "string");
        throw new Error(`${error.message}; delivery=${delivery?.count ?? "absent"} state=${state.state} host=${w.host("h1").child.exitCode ?? "live"} messages=${[...new Set(messages)].join(",")}`, { cause: error });
      });
      expect(terminal).toMatchObject({ state: "stopped", stop_reason: "internal_error" });
      expect(terminal.projection_source).toBe("emergency");
      expect(await deadLetters(w, goal)).toEqual([{ consumer: "scheduler", seq: String(pending.goal_seq), detector: "delivery_count" }]);
      expect((await w.ofType(goal, "guard.escalated"))[0]?.payload).toMatchObject({ level: "stop", detector: "delivery_count", observed: 4, threshold: 3 });
      await w.waitGone(task, 6_000);
    } finally {
      await db.close();
    }
  });
}, 80_000);

it("Scenario: C4-GRD-02a each system-loop detector stops the goal with cleanup [4]", async () => {
  await run("grd02a4", { hosts: [] }, async (w) => {
    const goal = await w.createGoal({ limits: { guard_delivery_max: 3 } });
    const [pending] = await w.events(goal);
    const db = await w.testDatabase.admin();
    try {
      const count = async () => (await db.query(`SELECT count FROM event_deliveries
        WHERE goal_id = ${lit(goal)} AND consumer = 'scheduler' AND goal_seq = ${Number(pending.goal_seq)}`))[0]?.count;
      for (let delivery = 1; delivery <= 3; delivery++) {
        const o = { id: "h1", fault: "sched.before_tx_commit:1" } as const;
        const host = delivery === 1 ? await w.startHost(o) : await w.restart("h1", o);
        expect((await host.exited).signal).toBe("SIGKILL");
        expect(Number(await count())).toBe(delivery);
        expect(await w.types(goal)).toEqual(["goal.received"]);
        expect(await deadLetters(w, goal)).toEqual([]);
      }
      await w.restart("h1");
      await expectTerminal(w, goal, "stopped", "internal_error");
      expect(Number(await count())).toBe(4);
      const letters = await deadLetters(w, goal);
      expect(letters).toHaveLength(1);
      expect(letters[0]).toMatchObject({ detector: "delivery_count", seq: String(pending.goal_seq) });
    } finally {
      await db.close();
    }
  });
}, 90_000);

it("Scenario: C4-GRD-02b chatty but progressing worker is never stopped by L3", async () => {
  await run("grd02b", {
    harness: { executors: { start_worker: { worker: { run_ms: 60_000, output_lines: 1500, progress_every_ms: 30_000 } } } },
  }, async (w) => {
    const goal = await w.createGoal();
    await expectTerminal(w, goal, "finished", "fixed", 120_000);
    expect((await w.ofType(goal, "worker.output")).length).toBeGreaterThanOrEqual(1500);
    expect(await w.ofType(goal, "guard.escalated")).toEqual([]);
    expect(await deadLetters(w, goal)).toEqual([]);
    expect(w.lifecycle((r) => r.kind === "signal" && r.signal === "SIGKILL")).toEqual([]);
  });
}, 150_000);

it("Scenario: C4-GRD-03a every ladder step is recorded and completed in order [1]", async () => {
  await run("grd03a1", { harness: { runaway: { levels: ["warn"] } } }, async (w) => {
    const goal = await w.createGoal();
    await w.waitEvent(goal, "guard.escalated");
    const guards = await w.ofType(goal, "guard.escalated");
    expect(guards.map((e) => e.payload.level)).toEqual(["warn"]);
  });
}, 30_000);

it("Scenario: C4-GRD-03a every ladder step is recorded and completed in order [2]", async () => {
  await run("grd03a2", { harness: { runaway: { levels: ["narrow_tools"] } } }, async (w) => {
    const goal = await w.createGoal();
    await waitFor(() => w.runtimeCalls(goal).some((c) => c.request.tool_mode === "narrowed"), "narrowed request");
    expect((await w.ofType(goal, "guard.escalated")).map((e) => e.payload.level)).toEqual(["warn", "narrow_tools"]);
    const request = w.runtimeCalls(goal).find((c) => c.request.tool_mode === "narrowed").request;
    expect(request.allowed_tools).toEqual(["stop"]);
  });
}, 60_000);

it("Scenario: C4-GRD-03a every ladder step is recorded and completed in order [3]", async () => {
  await run("grd03a3", { harness: { runtime: { turns: [turn.hang()] }, runaway: { levels: ["abort"], activate_when: "turn_open" } } }, async (w) => {
    const goal = await w.createGoal();
    await w.waitEvent(goal, "agent.turn.failed", (p) => p.kind === "aborted");
    expect((await w.ofType(goal, "guard.escalated")).map((e) => e.payload.level)).toEqual(["warn", "narrow_tools", "abort"]);
    expect(w.runtimeCalls(goal)[0].abort_reason).toBe("runaway");
  });
}, 30_000);

it("Scenario: C4-GRD-03a every ladder step is recorded and completed in order [4]", async () => {
  await run("grd03a4", { harness: { executors: { start_worker: { worker: { run_ms: 60_000, ignore_sigterm: true } } }, runaway: { levels: ["terminate"], activate_when: "worker_started" } } }, async (w) => {
    const goal = await w.createGoal();
    await w.waitEvent(goal, "worker.started");
    await w.waitEvent(goal, "worker.exited", () => true, 15_000);
    const stop = (await w.commands(goal, "stop_worker")).find((c) => c.payload.reason === "stop");
    expect(stop?.payload.grace_ms).toBe(5000);
    const task = (await w.ofType(goal, "task.created"))[0].payload.task_id;
    const signals = w.lifecycle((r) => r.task_id === task && r.kind === "signal");
    expect(signals.some((r) => r.signal === "SIGKILL")).toBe(true);
    const term = signals.find((r) => r.signal === "SIGTERM");
    const kill = signals.find((r) => r.signal === "SIGKILL");
    expect(kill.monotonic_ms - term.monotonic_ms).toBeGreaterThanOrEqual(4500);
  });
}, 60_000);

it("Scenario: C4-GRD-03a every ladder step is recorded and completed in order [5]", async () => {
  await run("grd03a5", { harness: {
    runaway: { levels: ["revoke_lease"], activate_when: "worker_started" },
    executors: { start_worker: { worker: { run_ms: 60_000, ignore_sigterm: true } } },
  } }, async (w) => {
    const goal = await w.createGoal();
    await w.waitEvent(goal, "worker.started");
    const db = await w.testDatabase.admin();
    try {
      const readLease = async () => (await db.query(`SELECT holder, epoch FROM goal_leases WHERE goal_id = ${lit(goal)}`))[0];
      const before = await readLease();
      expect(before?.holder).toBe(w.host().id);
      const exited = await w.waitEvent(goal, "worker.exited");
      const revoked = await w.waitEvent(goal, "guard.escalated", (p) => p.level === "revoke_lease");
      expect(exited.goal_seq).toBeLessThan(revoked.goal_seq);
      const later = await waitFor(async () => {
        const lease = await readLease();
        return lease?.holder === before.holder && Number(lease.epoch) > Number(before.epoch) ? lease : null;
      }, "same host holding the new epoch");
      expect(await w.store.withGoalTx(goal, { holder: later.holder, epoch: Number(later.epoch) }, async (tx: GoalTx) =>
        tx.getCursor("scheduler"))).toBeGreaterThanOrEqual(revoked.goal_seq);
      await expect(w.store.withGoalTx(goal, { holder: before.holder, epoch: Number(before.epoch) }, async () => undefined))
        .rejects.toMatchObject({ code: "LeaseLost" });
    } finally {
      await db.close();
    }
  });
}, 90_000);

it("Scenario: C4-GRD-03a every ladder step is recorded and completed in order [6]", async () => {
  await run("grd03a6", { harness: { runaway: { levels: ["stop"], activate_when: "worker_started" } } }, async (w) => {
    const goal = await w.createGoal();
    await expectTerminal(w, goal, "stopped", "runaway_detected");
    const guards = await w.ofType(goal, "guard.escalated");
    expect(guards.map((e) => e.payload.level)).toEqual(LADDER);
    const events = await w.events(goal);
    expect(events.find((e) => e.type === "worker.exited")?.goal_seq).toBeLessThan(guards.find((e) => e.payload.level === "revoke_lease")?.goal_seq);
    expect(events.at(-1)?.type).toBe("goal.stopped");
  });
}, 90_000);

it("Scenario: C4-GRD-03a every ladder step is recorded and completed in order [7]", async () => {
  await run("grd03a7", {
    hosts: [{ id: "h1", roles: ["scheduler"] }, { id: "h2", roles: ["dispatcher"] }],
    harness: {
      runaway: { levels: ["stop"], activate_when: "worker_started" },
      executors: { start_worker: { worker: { run_ms: 60_000, ignore_sigterm: true } } },
    },
  }, async (w) => {
    const goal = await w.createGoal();
    const terminate = await w.waitEvent(goal, "guard.escalated", (p) => p.level === "terminate");
    expect(await w.commands(goal, "stop_worker")).toHaveLength(1);
    expect(await w.ofType(goal, "worker.exited")).toEqual([]);
    w.host().signal("SIGKILL");
    expect((await w.host().exited).signal).toBe("SIGKILL");
    await w.restart("h1", { roles: ["scheduler"] });
    const terminal = await w.waitTerminal(goal, 60_000);
    const events = await w.events(goal);
    const outline = events.map((event) => `${event.goal_seq}:${event.type}${event.type === "guard.escalated" ? `(${event.payload.level},${event.payload.detector})` : ""}`).join(" ");
    expect(terminal, outline).toMatchObject({ state: "stopped", stop_reason: "runaway_detected" });
    const guards = events.filter((event) => event.type === "guard.escalated");
    expect(guards.map((e) => e.payload.level)).toEqual(LADDER);
    expect(new Set(guards.map((e) => e.id)).size).toBe(guards.length);
    expect(await w.commands(goal, "stop_worker")).toHaveLength(1);
    const exited = await w.waitEvent(goal, "worker.exited");
    expect(exited.goal_seq).toBeGreaterThan(terminate.goal_seq);
    expect(exited.goal_seq).toBeLessThan(guards.find((e) => e.payload.level === "revoke_lease")?.goal_seq);
  });
}, 90_000);

it("Scenario: C4-GRD-03a every ladder step is recorded and completed in order [8]", async () => {
  const looping = Array.from({ length: 8 }, () => turn.classify(1000, { tools: ["get_goal"] }));
  await run("grd03a8", { harness: { runtime: { turns: looping }, runaway: { levels: ["warn", "narrow_tools", "abort", "terminate", "revoke_lease", "stop"], detector: "repeat_tool_signature" } } }, async (w) => {
    const goal = await w.createGoal();
    await expectTerminal(w, goal, "stopped", "runaway_detected");
    expect((await w.ofType(goal, "guard.escalated")).map((e) => e.payload.level)).toEqual(LADDER);
    expect(await w.ofType(goal, "task.created")).toEqual([]);
    expect(await w.commands(goal, "stop_worker")).toEqual([]);
    const abortSeq = (await w.ofType(goal, "guard.escalated", (p) => p.level === "abort"))[0].goal_seq;
    expect((await w.ofType(goal, "agent.turn.started")).every((e) => e.goal_seq < abortSeq)).toBe(true);
  });
}, 90_000);

it("Scenario: C4-GRD-03b PRD-S15 runaway stop is never retried", async () => {
  await run("grd03b", { harness: { runaway: { levels: ["stop"], detector: "repeat_tool_signature", activate_when: "worker_started" }, executors: { start_worker: { worker: { run_ms: 60_000, progress_every_ms: 1000 } } } } }, async (w) => {
    const goal = await w.createGoal();
    await expectTerminal(w, goal, "stopped", "runaway_detected");
    expect((await w.ofType(goal, "task.created", (p) => p.role === "worker"))).toHaveLength(1);
    expect(await w.commands(goal, "start_worker")).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 500));
    expect(await w.commands(goal, "start_worker")).toHaveLength(1);
  });
}, 90_000);
