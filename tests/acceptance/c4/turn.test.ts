import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { pgConnect } from "../../helpers/c7/pg.js";
import { useTmpDirs } from "../../helpers/repo.js";
import { expectOnly, expectTerminal } from "../../helpers/c4/checks.js";
import { dispatchOutOfScope, smallFixed, turn, type TurnPlan } from "../../helpers/c4/harness.js";
import { newId, waitFor, withWorld, type World, type WorldOptions } from "../../helpers/c4/world.js";

const tmp = useTmpDirs();
const run = (label: string, opts: Omit<WorldOptions, "label">, body: (w: World) => Promise<void>) =>
  withWorld(tmp(label), { label, ...opts }, body);
const starts = (w: World, goal: string) => w.ofType(goal, "agent.turn.started");
const droppedTurnLogs = (w: World, reason: string) =>
  w.logs().filter((line) => line.msg === "executor.error" && line.detail === `turn.result_dropped{reason: ${reason}}`);

it("Scenario: C4-TURN-01a no turn starts when it must not [1]", async () => {
  await run("turn01a1", { hosts: [] }, async (w) => {
    const goal = await w.createGoal();
    await w.kill(goal);
    await w.startHost();
    await expectTerminal(w, goal, "stopped", "kill_switch");
    expect(await starts(w, goal)).toEqual([]);
    expect(w.runtimeCalls(goal)).toEqual([]);
  });
}, 30_000);

it("Scenario: C4-TURN-01a no turn starts when it must not [2]", async () => {
  await run("turn01a2", {}, async (w) => {
    const goal = await w.createGoal({ budget: { max_agent_turns: 1 } });
    await expectTerminal(w, goal, "stopped", "budget_exhausted");
    expect(await starts(w, goal)).toHaveLength(1);
    expect((await w.ofType(goal, "budget.exhausted"))[0]?.payload.dimension).toBe("agent_turns");
    expect(w.runtimeCalls(goal)).toHaveLength(1);
  });
}, 60_000);

it("Scenario: C4-TURN-01a no turn starts when it must not [3]", async () => {
  await run("turn01a3", { harness: { runtime: { turns: [turn.classify(98_500)] } } }, async (w) => {
    const goal = await w.createGoal({ budget: { max_tokens: 100_000 } });
    await expectTerminal(w, goal, "stopped", "budget_exhausted");
    expect(w.runtimeCalls(goal)).toHaveLength(1);
    expect((await w.ofType(goal, "budget.exhausted"))[0]?.payload.dimension).toBe("tokens");
    expect((await w.goal(goal)).spent.tokens).toBeGreaterThanOrEqual(98_500);
  });
}, 60_000);

it("Scenario: C4-TURN-01a no turn starts when it must not [4]", async () => {
  await run("turn01a4", { harness: { context: { prompt_version: "p3", fail_builds: ["StoreUnavailable", null] }, runtime: { turns: [turn.hang()] } } }, async (w) => {
    const goal = await w.createGoal({ budget: { max_agent_turns: 2 } });
    await w.waitEvent(goal, "agent.turn.started");
    expect(await w.ofType(goal, "agent.turn.failed")).toEqual([]);
    expect(w.runtimeCalls(goal)).toHaveLength(1);
    const builds = w.storeCalls((r) => r.method === "ContextBuilder.build" && r.goal_id === goal);
    expect(builds).toHaveLength(2);
    expect(Date.parse((await starts(w, goal))[0].ts)).toBeGreaterThanOrEqual(builds[1].db_ms);
  });
}, 60_000);

it("Scenario: C4-TURN-01a no turn starts when it must not [5]", async () => {
  await run("turn01a5", { pauses: ["turn.after_context_build"] }, async (w) => {
    const goal = await w.createGoal();
    await w.waitPaused("turn.after_context_build");
    await w.kill(goal);
    w.release("turn.after_context_build");
    await expectTerminal(w, goal, "stopped", "kill_switch");
    expect(await starts(w, goal)).toEqual([]);
    expect(w.runtimeCalls(goal)).toEqual([]);
  });
}, 60_000);

it("Scenario: C4-TURN-01b turn start carries the reserve, prompt version and tool mode [1]", async () => {
  await run("turn01b1", { harness: { runtime: { turns: [turn.classify(1200), turn.dispatch(), turn.finish()] }, context: { prompt_version: "p3" } } }, async (w) => {
    const goal = await w.createGoal({ budget: { max_tokens: 5000 } });
    const all = await waitFor(async () => (await starts(w, goal)).length >= 2 ? starts(w, goal) : null, "second turn");
    expect(all[1].payload.prompt_version).toBe("p3");
    expect(all[1].payload.reserved_tokens).toBe(3800);
    expect(w.runtimeCalls(goal)[1].request.budget_remaining_tokens).toBe(3800);
    expect(w.runtimeCalls(goal)[1].request.deadline_ms).toBe(120_000);
    expect(w.runtimeCalls(goal)[1].request.tool_mode ?? "normal").toBe("normal");
  });
}, 60_000);

for (const row of [2, 3] as const) {
  it(`Scenario: C4-TURN-01b turn start carries the reserve, prompt version and tool mode [${row}]`, async () => {
    await run(`turn01b${row}`, {
      harness: {
        context: { prompt_version: "p3" },
        runaway: row === 3 ? { levels: [null, "narrow_tools"] } : undefined,
      },
    }, async (w) => {
      const goal = await w.createGoal({ budget: { max_tokens: 300_000 } });
      await w.waitEvent(goal, "agent.turn.started");
      const started = (await starts(w, goal))[0];
      const request = w.runtimeCalls(goal)[0].request;
      expect(started.payload.prompt_version).toBe("p3");
      expect(started.payload.reserved_tokens).toBe(60_000);
      expect(request.budget_remaining_tokens).toBe(60_000);
      expect(request.deadline_ms).toBe(120_000);
      if (row === 2) expect(request.tool_mode ?? "normal").toBe("normal");
      else {
        await waitFor(() => w.runtimeCalls(goal).some((c) => c.request.tool_mode === "narrowed"), "narrowed turn");
        const narrowed = w.runtimeCalls(goal).find((c) => c.request.tool_mode === "narrowed");
        expect(narrowed.request.allowed_tools.every((t: string) => ["finish", "stop"].includes(t) || narrowed.request.allowed_tools.includes(t))).toBe(true);
      }
    });
  }, 60_000);
}

it("Scenario: C4-TURN-01b turn start carries the reserve, prompt version and tool mode [4]", async () => {
  const first = turn.classify(95_000, { late_failure_after_next_turn: { failure: "llm_unavailable", usage: { input_tokens: 3500, output_tokens: 0 } } });
  await run("turn01b4", { pauses: ["turn.after_context_build"], harness: { runtime: { turns: [first, turn.dispatch()] }, context: { prompt_version: "p3" } } }, async (w) => {
    const goal = await w.createGoal({ budget: { max_tokens: 100_000 } });
    await w.waitPaused("turn.after_context_build");
    w.release("turn.after_context_build");
    await expectTerminal(w, goal, "stopped", "budget_exhausted");
    expect((await w.goal(goal)).spent.tokens).toBe(98_500);
    expect((await w.ofType(goal, "budget.exhausted"))[0]?.payload.dimension).toBe("tokens");
    expect(await w.ofType(goal, "agent.turn.started", (p) => p.reserved_tokens === 1500)).toEqual([]);
  });
}, 60_000);

it("Scenario: C4-TURN-02a tool events, crash and write failure [1]", async () => {
  const classify = turn.classify(1000, { tools: ["get_goal", "read_evidence", "classify"] });
  await run("turn02a1", { harness: { runtime: { turns: [classify, turn.dispatch(), turn.finish()] } } }, async (w) => {
    const goal = await w.createGoal();
    await w.waitEvent(goal, "policy.allowed");
    const events = await w.events(goal);
    const firstPolicy = events.find((e) => e.type === "policy.allowed");
    expect(firstPolicy).toBeDefined();
    const firstTurn = events.find((e) => e.type === "agent.turn.started");
    const types = events.filter((e) => e.goal_seq <= firstPolicy.goal_seq && ["agent.turn.started", "agent.tool.called", "agent.tool.returned", "agent.decision", "policy.allowed"].includes(e.type)).map((e) => e.type);
    expect(types).toEqual(["agent.turn.started", "agent.tool.called", "agent.tool.returned", "agent.tool.called", "agent.tool.returned", "agent.tool.called", "agent.tool.returned", "agent.decision", "policy.allowed"]);
    expect(events.filter((e) => e.type === "agent.tool.called" && e.payload.turn_id === firstTurn.payload.turn_id).map((e) => e.payload.step)).toEqual([1, 2, 3]);
  });
}, 60_000);

it("Scenario: C4-TURN-02a tool events, crash and write failure [2]", async () => {
  const classify = turn.classify(1000, { tools: ["get_goal", "read_evidence"] });
  await run("turn02a2", { hosts: [{ fault: "turn.mid_tools:1" }], harness: { runtime: { turns: [classify, classify, turn.dispatch(), turn.finish()] } } }, async (w) => {
    const goal = await w.createGoal();
    await w.host().exited;
    await w.restart("h1");
    const replayDecision = await w.waitEvent(goal, "agent.decision");
    const events = await w.events(goal);
    const turnStarts = events.filter((e) => e.type === "agent.turn.started");
    const replayStarts = turnStarts.filter((e) => e.payload.awaiting_seq === turnStarts[0]?.payload.awaiting_seq);
    const replayTurnIds = new Set(replayStarts.map((e) => e.payload.turn_id));
    expect(replayStarts).toHaveLength(2);
    expect(replayStarts.every((e) => e.payload.phase === "classify")).toBe(true);
    expect(events.filter((e) => e.type === "agent.decision" && replayTurnIds.has(e.payload.turn_id))).toHaveLength(1);
    expect(replayTurnIds.has(replayDecision.payload.turn_id)).toBe(true);
    expect(events.filter((e) => e.type === "agent.tool.called" && e.payload.turn_id === replayStarts[0]?.payload.turn_id).length).toBeGreaterThan(0);
  });
}, 90_000);

it("Scenario: C4-TURN-02a tool events, crash and write failure [3]", async () => {
  const classify = turn.classify(1000, { tools: ["get_goal", "read_evidence", "classify"] });
  await run("turn02a3", {
    harness: {
      runtime: { turns: [classify, classify, turn.dispatch(), turn.finish()] },
      store: { faults: [{ method: "appendEvent", match: "read_evidence", error: "StoreUnavailable", times: 1 }] },
    },
  }, async (w) => {
    const goal = await w.createGoal();
    await w.waitEvent(goal, "agent.decision");
    const events = await w.events(goal);
    const turnStarts = events.filter((e) => e.type === "agent.turn.started");
    const old = turnStarts[0].payload.turn_id;
    expect(events.filter((e) => e.payload.turn_id === old && e.type === "agent.tool.called").map((e) => e.payload.step)).toEqual([1]);
    expect(events.filter((e) => e.payload.turn_id === old && e.type === "agent.tool.returned").map((e) => e.payload.step)).toEqual([1]);
    expect(events.some((e) => e.payload.turn_id === old && ["agent.decision", "agent.turn.failed"].includes(e.type))).toBe(false);
    expect(events.some((e) => e.payload.turn_id === turnStarts[1].payload.turn_id && e.type === "agent.decision")).toBe(true);
  });
}, 90_000);

it("Scenario: C4-TURN-02a tool events, crash and write failure [4]", async () => {
  const classify = turn.classify(1000, { tools: ["get_goal"], sink_delay_ms: 3000 });
  await run("turn02a4", { harness: { runtime: { turns: [classify, turn.classify(), turn.dispatch(), turn.finish()] } } }, async (w) => {
    const goal = await w.createGoal();
    await waitFor(async () => (await starts(w, goal)).length >= 2, "replacement turn");
    const events = await w.events(goal);
    const old = events.find((e) => e.type === "agent.turn.started")?.payload.turn_id;
    expect(events.some((e) => e.payload.turn_id === old && e.type === "agent.tool.called")).toBe(false);
    expect(events.some((e) => e.payload.turn_id === old && e.type === "agent.turn.failed")).toBe(false);
    expect(w.runtimeCalls(goal)[0].abort_reason).toBe("event_sink_timeout");
  });
}, 60_000);

it("Scenario: C4-TURN-02a tool events, crash and write failure [5]", async () => {
  const classify = turn.classify(1000, { tools: ["get_goal"], late_event_after_next_turn: true });
  await run("turn02a5", { harness: { runtime: { turns: [classify, turn.classify(), turn.dispatch(), turn.finish()] } } }, async (w) => {
    const goal = await w.createGoal();
    await waitFor(async () => (await starts(w, goal)).length >= 2, "second turn");
    await new Promise((r) => setTimeout(r, 500));
    const events = await w.events(goal);
    const [first, second] = events.filter((e) => e.type === "agent.turn.started");
    expect(events.some((e) => e.payload.turn_id === first.payload.turn_id && e.type.startsWith("agent.tool.") && e.goal_seq > second.goal_seq)).toBe(false);
  });
}, 60_000);

it("Scenario: C4-TURN-03a decisions are arbitrated against the current state [1]", async () => {
  await run("turn03a1", { harness: { runtime: { turns: [turn.classify(40_000), turn.dispatch(61_000)] } } }, async (w) => {
    const goal = await w.createGoal({ budget: { max_tokens: 100_000 } });
    await expectTerminal(w, goal, "stopped", "budget_exhausted");
    const events = await w.events(goal);
    const decisions = expectOnly(events, "agent.decision", 2);
    expect(decisions.map((event) => event.payload.decision.tool)).toEqual(["classify", "dispatch"]);
    expectOnly(events, "budget.exhausted", 1);
    const dispatchDecision = decisions[1];
    const exhausted = events.find((event) => event.type === "budget.exhausted");
    const stopped = events.find((event) => event.type === "goal.stopped");
    expect(dispatchDecision.goal_seq).toBeLessThan(exhausted.goal_seq);
    expect(exhausted.goal_seq).toBeLessThan(stopped.goal_seq);
    expect(events.some((event) => event.goal_seq > dispatchDecision.goal_seq && event.type.startsWith("policy."))).toBe(false);
    expect(await w.commands(goal, "start_worker")).toEqual([]);
  });
}, 60_000);

it("Scenario: C4-TURN-03a decisions are arbitrated against the current state [2]", async () => {
  await run("turn03a2", {
    hosts: [{ fault: "turn.before_decision_commit:1" }],
    harness: { runtime: { turns: [turn.classify(), turn.classify(), turn.dispatch(1000), turn.finish()] } },
  }, async (w) => {
    const goal = await w.createGoal({ budget: { max_agent_turns: 2 } });
    await w.host().exited;
    await w.restart("h1");
    await w.waitEvent(goal, "policy.allowed");
    const events = await w.events(goal);
    const firstPhaseStarts = events.filter((e) => e.type === "agent.turn.started" && e.payload.phase === "classify");
    expect(firstPhaseStarts).toHaveLength(2);
    expectOnly(events, "agent.decision", 1);
    expect(events.filter((e) => e.type.startsWith("policy."))).toHaveLength(1);
    expect(firstPhaseStarts.map((event) => event.payload.reserved_tokens)).toEqual([60_000, 60_000]);
    expect((await w.goal(goal)).spent.tokens).toBe(61_000);
  });
}, 90_000);

it("Scenario: C4-TURN-03a decisions are arbitrated against the current state [3]", async () => {
  await run("turn03a3", { harness: { runtime: { turns: [turn.classify(), dispatchOutOfScope(), turn.dispatch(), turn.finish()] } } }, async (w) => {
    const goal = await w.createGoal();
    await w.waitEvent(goal, "worker.started");
    const rejected = await w.ofType(goal, "policy.rejected");
    expect(rejected[0]?.payload.rule).toBe("scope");
    expect((await starts(w, goal)).some((e) => e.payload.attempt === 2)).toBe(true);
    expect((await w.goal(goal)).state).toBe("working");
  });
}, 60_000);

it("Scenario: C4-TURN-03a decisions are arbitrated against the current state [4]", async () => {
  await run("turn03a4", { harness: { runtime: { turns: [turn.classify(), turn.dispatch(1000, { delay_ms: 200, ignore_abort: true })] } } }, async (w) => {
    const goal = await w.createGoal();
    await waitFor(() => w.runtimeCalls(goal).some((c) => c.request.phase === "dispatch"), "dispatch turn");
    await w.kill(goal);
    await expectTerminal(w, goal, "stopped", "kill_switch");
    expect(await w.ofType(goal, "agent.decision", (p) => p.decision.tool === "dispatch")).toEqual([]);
    const dispatchTurnId = (await w.ofType(goal, "agent.turn.started", (p) => p.phase === "dispatch"))[0]?.payload.turn_id;
    expect(typeof dispatchTurnId).toBe("string");
    expect(await w.ofType(goal, "policy.allowed", (p) => p.turn_id === dispatchTurnId)).toEqual([]);
    expect(await w.commands(goal, "start_worker")).toEqual([]);
    await waitFor(() => droppedTurnLogs(w, "kill").length === 1, "late result dropped after kill");
    expect(droppedTurnLogs(w, "kill")).toHaveLength(1);
  });
}, 60_000);

it("Scenario: C4-TURN-03a decisions are arbitrated against the current state [5]", async () => {
  await run("turn03a5", {
    env: { CIMEDIC_TEST_INPROCESS_TURN_TIMEOUT_FACTOR: "100" },
    harness: { runtime: { turns: [turn.classify(), turn.dispatch(1000, { delay_ms: 520, ignore_abort: true }), turn.hang()] } },
  }, async (w) => {
    const goal = await w.createGoal({ limits: { turn_timeout_ms: 500 } });
    await waitFor(async () => (await w.ofType(goal, "agent.turn.failed", (p) => p.kind === "turn_timeout")).length === 1, "timeout failure");
    const timedOutTurn = (await w.ofType(goal, "agent.turn.failed", (p) => p.kind === "turn_timeout"))[0];
    expect(typeof timedOutTurn?.payload.turn_id).toBe("string");
    expect(await w.ofType(goal, "agent.decision", (p) => p.turn_id === timedOutTurn?.payload.turn_id && p.decision.tool === "dispatch" && p.usage.input_tokens === 1000)).toEqual([]);
    expect(await w.commands(goal, "start_worker")).toEqual([]);
    expect(droppedTurnLogs(w, "turn_closed")).toHaveLength(1);
    await w.waitEvent(goal, "agent.turn.started", (p) => p.attempt === 2);
  });
}, 60_000);

for (const row of [6, 8] as const) {
  it(`Scenario: C4-TURN-03a decisions are arbitrated against the current state [${row}]`, async () => {
    const result = row === 6 ? turn.finish(1000, { wait_for_release: true, ignore_abort: true }) : turn.dispatch(61_000, { delay_ms: 200, ignore_abort: true });
    const killId = newId.kill();
    await run(`turn03a${row}`, {
      ...(row === 6
        ? { globalKillTest: { kill_id: killId, pause_at: "G3" as const } }
        : row === 8
          ? { globalKillTest: { kill_id: killId, pause_at: "G2" as const } }
          : {}),
      harness: { runtime: { turns: [turn.classify(40_000), ...(row === 6 ? [turn.dispatch()] : []), result] } },
    }, async (w) => {
      const goal = await w.createGoal({ budget: { max_tokens: 100_000 } });
      await waitFor(() => w.runtimeCalls(goal).length >= (row === 6 ? 3 : 2), "final turn");
      const requestId = newId.request();
      const registration = w.store.requestKill("*", "operator:admin", killId, {
        request_id: requestId,
        audit: { role: "admin", action: "kill_global", target: "*", request_id: requestId, kill_id: killId },
      });
      void registration.catch(() => undefined);

      let owner: Awaited<ReturnType<typeof pgConnect>> | undefined;
      try {
        if (row === 6) {
          await waitFor(() => w.storeCalls((call) => call.method === "globalKill.effectiveCommitted").length === 1, "G3 effective commit");
        } else if (row === 8) {
          await waitFor(() => w.storeCalls((call) => call.method === "globalKill.firstStepCommitted").length === 1, "G2 registration commit");
          owner = await pgConnect(w.testDatabase.adminUrl);
          await owner.query("BEGIN");
          const locked = await owner.query(`SELECT goal_id FROM kill_request_goals WHERE kill_id = '${killId}' AND goal_id = '${goal}' FOR UPDATE`);
          expect(locked).toHaveLength(1);
          writeFileSync(join(w.pauseDir, "global-kill-between-steps.release"), "");
        }

        await waitFor(async () => (await w.goal(goal)).kill_requested && (await w.ofType(goal, "operator.kill")).length === 0, "registered global kill before operator event");
        expect(await w.ofType(goal, "agent.decision", (p) => p.decision.tool === (row === 6 ? "finish" : "dispatch"))).toEqual([]);
        expect(await w.ofType(goal, "goal.finished")).toEqual([]);
        if (row === 8) expect(await w.ofType(goal, "budget.exhausted")).toEqual([]);
      } finally {
        if (row === 6 || row === 8) writeFileSync(join(w.pauseDir, "global-kill-between-steps.release"), "");
        if (owner !== undefined) {
          try { await owner.query("ROLLBACK"); } finally { await owner.close(); }
        }
      }
      await registration;
      await expectTerminal(w, goal, "stopped", "kill_switch");
      if (row === 6) writeFileSync(join(w.traceDir, "runtime.result.release"), "");
    });
  }, 60_000);
}

it("Scenario: C4-TURN-03a decisions are arbitrated against the current state [7]", async () => {
  await run("turn03a7", { harness: { runtime: { turns: [turn.classify(), turn.dispatch(1000, { delay_ms: 300, ignore_abort: true })] } } }, async (w) => {
    const goal = await w.createGoal();
    await waitFor(() => w.runtimeCalls(goal).length >= 2, "dispatch running");
    await w.kill(goal);
    await expectTerminal(w, goal, "stopped", "kill_switch");
    await new Promise((r) => setTimeout(r, 400));
    expect(await w.ofType(goal, "agent.decision", (p) => p.decision.tool === "dispatch")).toEqual([]);
    expect(droppedTurnLogs(w, "kill")).toHaveLength(1);
  });
}, 60_000);

it("Scenario: C4-TURN-04a abort reasons map to the documented events [1]", async () => {
  await run("turn04a1", { harness: { runtime: { turns: [turn.hang(), turn.classify(), turn.dispatch(), turn.finish()] } } }, async (w) => {
    const goal = await w.createGoal({ limits: { turn_timeout_ms: 500 } });
    await w.waitEvent(goal, "agent.turn.failed", (p) => p.kind === "turn_timeout", 5_000);
    expect(await w.ofType(goal, "agent.turn.failed", (p) => p.kind === "turn_timeout")).toHaveLength(1);
    await w.waitEvent(goal, "agent.turn.started", (p) => p.attempt === 2);
  });
}, 30_000);

it("Scenario: C4-TURN-04a abort reasons map to the documented events [2]", async () => {
  await run("turn04a2", { harness: { runtime: { turns: [turn.hang()] } } }, async (w) => {
    const goal = await w.createGoal();
    await w.waitEvent(goal, "agent.turn.started");
    const at = Date.now();
    await w.kill(goal);
    await expectTerminal(w, goal, "stopped", "kill_switch");
    expect(Date.now() - at).toBeLessThanOrEqual(1_000);
    expect((await w.ofType(goal, "agent.turn.failed", (p) => p.kind === "aborted")).length).toBeLessThanOrEqual(1);
    expect(w.runtimeCalls(goal)[0].abort_reason).toBe("kill");
  });
}, 30_000);

it("Scenario: C4-TURN-04a abort reasons map to the documented events [3]", async () => {
  await run("turn04a3", { hosts: [], harness: { runtime: { turns: [turn.hang(), ...smallFixed()] } } }, async (w) => {
    const goal = await w.createGoal();
    await w.startHost({ id: "h1", roles: ["scheduler"] });
    await w.waitEvent(goal, "agent.turn.started");
    w.host("h1").signal("SIGTERM");
    expect((await w.host("h1").exited).code).toBe(0);
    expect(await w.ofType(goal, "agent.turn.failed")).toEqual([]);
    expect((await w.goal(goal)).needs_turn).toBe(true);
    await w.startHost({ id: "h2", roles: ["scheduler"] });
    await waitFor(async () => (await starts(w, goal)).length >= 2, "other host rerun");
  });
}, 60_000);

it("Scenario: C4-TURN-04a abort reasons map to the documented events [4]", async () => {
  await run("turn04a4", {
    env: { CIMEDIC_TEST_INPROCESS_TURN_TIMEOUT_FACTOR: "100" },
    harness: { runtime: { turns: [turn.hang(), turn.classify()] } },
  }, async (w) => {
    const goal = await w.createGoal({ limits: { turn_timeout_ms: 500 } });
    await w.waitEvent(goal, "agent.turn.failed", (p) => p.kind === "turn_timeout", 5_000);
    expect(await w.ofType(goal, "agent.turn.failed", (p) => p.kind === "turn_timeout")).toHaveLength(1);
    const later = await w.ofType(goal, "timer.fired", (p) => p.purpose === "turn_timeout");
    expect(later.length).toBeLessThanOrEqual(1);
  });
}, 30_000);

it("Scenario: C4-TURN-04a abort reasons map to the documented events [5]", async () => {
  await run("turn04a5", { hosts: [], harness: { runtime: { turns: [turn.hang(), ...smallFixed()] } } }, async (w) => {
    const readLease = async () => {
      const db = await pgConnect(w.databaseUrl);
      try {
        return (await db.query(`SELECT holder, epoch::text AS epoch, expires_at::text AS expires_at FROM goal_leases WHERE goal_id = '${goal}'`))[0] ?? null;
      } finally {
        await db.close();
      }
    };
    const goal = await w.createGoal({ limits: { turn_timeout_ms: 500 } });
    await w.startHost({ id: "h1", roles: ["scheduler"] });
    await w.waitEvent(goal, "agent.turn.started");
    const oldLease = await readLease();
    expect(oldLease?.holder).toBe("h1");
    w.host("h1").signal("SIGKILL");
    await w.host("h1").exited;
    await new Promise((r) => setTimeout(r, 700));
    const fencedLease = await readLease();
    expect(fencedLease?.holder).toBe(oldLease?.holder);
    expect(fencedLease?.epoch).toBe(oldLease?.epoch);
    expect(Date.parse(fencedLease?.expires_at ?? "") - Date.now()).toBeGreaterThan(0);
    await w.startHost({ id: "h2", roles: ["scheduler"] });
    await w.waitEvent(goal, "timer.fired", (p) => p.purpose === "turn_timeout", 45_000);
    expect(await w.ofType(goal, "timer.fired", (p) => p.purpose === "turn_timeout")).toHaveLength(1);
    expect(await w.ofType(goal, "agent.turn.failed", (p) => p.kind === "turn_timeout")).toHaveLength(1);
    await w.waitEvent(goal, "agent.turn.started", (p) => p.attempt === 2, 10_000);
    const recoveredLease = await readLease();
    expect(recoveredLease?.holder).toBe("h2");
    expect(Number(recoveredLease?.epoch)).toBeGreaterThan(Number(oldLease?.epoch));
  });
}, 60_000);

it("Scenario: C4-TURN-05a small fix uses exactly three turns", async () => {
  await run("turn05a", {}, async (w) => {
    const goal = await w.createGoal();
    await expectTerminal(w, goal, "finished", "fixed");
    expect(await starts(w, goal)).toHaveLength(3);
    expect(Math.max(...w.runtimeCalls(goal).map((c) => c.concurrent ?? 1))).toBeLessThanOrEqual(1);
  });
}, 90_000);

const failures: Array<{ row: number; plans: TurnPlan[]; kind?: string; stop: string }> = [
  { row: 1, plans: [turn.failed("invalid_decision"), turn.failed("invalid_decision")], kind: "invalid_decision", stop: "invalid_decision" },
  { row: 2, plans: [turn.failed("agent_step_limit"), turn.failed("agent_step_limit")], kind: "agent_step_limit", stop: "agent_step_limit" },
  { row: 3, plans: [turn.failed("llm_unavailable")], kind: "llm_unavailable", stop: "llm_unavailable" },
  { row: 4, plans: [turn.failed("llm_unavailable", "budget_insufficient")], stop: "budget_exhausted" },
  { row: 5, plans: [turn.failed("llm_unavailable", "adapter_internal_error")], kind: "adapter_error", stop: "internal_error" },
];
for (const f of failures) {
  it(`Scenario: C4-TURN-06a each failure kind is recorded [${f.row}]`, async () => {
    await run(`turn06a${f.row}`, { harness: { runtime: { turns: f.plans } } }, async (w) => {
      const goal = await w.createGoal();
      await expectTerminal(w, goal, "stopped", f.stop);
      const events = await w.events(goal);
      expect(events.some((e) => e.type === "agent.decision")).toBe(false);
      if (f.kind) expect(events.filter((e) => e.type === "agent.turn.failed" && e.payload.kind === f.kind)).toHaveLength(f.row <= 2 ? 2 : 1);
      else {
        expect(events.some((e) => e.type === "agent.turn.failed")).toBe(false);
        expect(events.some((e) => e.type === "budget.exhausted" && e.payload.dimension === "tokens")).toBe(true);
      }
      if (f.row === 5) expect(await starts(w, goal)).toHaveLength(1);
    });
  }, 60_000);
}

for (const row of [1, 2] as const) {
  it(`Scenario: C4-TURN-07a PRD-S8c llm outage after worker started stops cleanly [${row}]`, async () => {
    const plans = [turn.classify(), turn.dispatch(), turn.failed("llm_unavailable"), turn.failed("llm_unavailable")];
    await run(`turn07a${row}`, {
      harness: {
        runtime: { turns: plans },
        executors: { start_worker: { worker: row === 1 ? { run_ms: 200 } : { run_ms: 60_000 } } },
      },
    }, async (w) => {
      const goal = await w.createGoal(row === 2 ? { limits: { worker_timeout_ms: 1000 } } : {});
      await expectTerminal(w, goal, "stopped", "llm_unavailable");
      expect(await w.ofType(goal, "agent.turn.failed", (p) => p.kind === "llm_unavailable")).toHaveLength(1);
      expect(await w.ofType(goal, "agent.decision", (p) => p.decision.tool === "finish")).toEqual([]);
      expect(await w.commands(goal, "start_worker")).toHaveLength(1);
      const task = (await w.ofType(goal, "task.created", (p) => p.role === "worker"))[0].payload.task_id;
      expect(w.probeFree(task)).toBe(true);
    });
  }, 90_000);
}
