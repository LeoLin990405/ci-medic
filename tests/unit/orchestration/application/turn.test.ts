// D3 unit tests for turn preflight, tool events, and result arbitration.
// C2, C3, and C5 are injected fakes.
import { expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../../helpers/importOrFail.js";

it("does not start a turn while kill_requested", async () => {
  const prepareTurn = await importOrFail("src/orchestration/application/turn.ts", "prepareTurn");
  const appended: string[] = [];
  const calls: string[] = [];
  const view = {
    goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    kill_requested: true,
    terminal: false,
    needs_turn: true,
    narrow_tools: false,
    open_turn_id: null as string | null,
    awaiting_seq: 4,
    phase: "classify",
    attempt: 1,
    max_tokens: 100_000,
    spent_tokens: 0,
    max_agent_turns: 4,
    spent_agent_turns: 0,
    turn_token_reserve: 60_000,
    turn_timeout_ms: 500,
    operator_kill_written: false,
  };
  await prepareTurn({
    view,
    newTurnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    store: {
      withGoalTx(_goalId: string, run: (tx: { append(event: { type: string }): void }) => void) {
        run({
          append(event) {
            appended.push(event.type);
          },
        });
      },
    },
    builder: {
      build() {
        calls.push("build");
        return { prompt_version: "p3", allowed_tools: [], context: {} };
      },
    },
    runtime: {
      runTurn() {
        calls.push("run");
      },
    },
    catchUp(current: { terminal: boolean }) {
      calls.push("catchUp");
      current.terminal = true;
    },
  });
  expect(calls).toEqual(["catchUp"]);
  expect(appended).toEqual([]);
});

it("appends budget.exhausted(tokens) and does not run a turn below 2000", async () => {
  const prepareTurn = await importOrFail("src/orchestration/application/turn.ts", "prepareTurn");
  const budgets = [
    { max_tokens: 1_000, spent_tokens: 1_000 },
    { max_tokens: 5_000, spent_tokens: 3_010 },
  ];
  for (const budget of budgets) {
    const appended: Array<{ type: string; reason?: string }> = [];
    const calls: string[] = [];
    await prepareTurn({
      view: {
        goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        kill_requested: false,
        terminal: false,
        needs_turn: true,
        narrow_tools: false,
        open_turn_id: null,
        awaiting_seq: 1,
        phase: "classify",
        attempt: 1,
        max_agent_turns: 4,
        spent_agent_turns: 0,
        turn_token_reserve: 60_000,
        turn_timeout_ms: 500,
        operator_kill_written: true,
        ...budget,
      },
      newTurnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      store: {
        withGoalTx(_goalId: string, run: (tx: { append(event: { type: string; reason?: string }): void }) => void) {
          run({
            append(event) {
              appended.push(event);
            },
          });
        },
      },
      builder: {
        build() {
          calls.push("build");
          return { prompt_version: "p3", allowed_tools: [], context: {} };
        },
      },
      runtime: {
        runTurn() {
          calls.push("run");
        },
      },
    });
    expect(appended).toEqual([{ type: "budget.exhausted", dimension: "tokens", limit: budget.max_tokens, spent: budget.spent_tokens }]);
    expect(calls).toEqual([]);
  }
});

it("appends budget.exhausted(agent_turns) when another turn would pass the cap", async () => {
  const prepareTurn = await importOrFail("src/orchestration/application/turn.ts", "prepareTurn");
  const appended: Array<{ type: string; reason?: string }> = [];
  const calls: string[] = [];
  await prepareTurn({
    view: {
      goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      kill_requested: false,
      terminal: false,
      needs_turn: true,
      narrow_tools: false,
      open_turn_id: null,
      awaiting_seq: 2,
      phase: "classify",
      attempt: 1,
      max_tokens: 100_000,
      spent_tokens: 0,
      max_agent_turns: 1,
      spent_agent_turns: 1,
      turn_token_reserve: 60_000,
      turn_timeout_ms: 500,
      operator_kill_written: true,
    },
    newTurnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FBV",
    store: {
      withGoalTx(_goalId: string, run: (tx: { append(event: { type: string; reason?: string }): void }) => void) {
        run({
          append(event) {
            appended.push(event);
          },
        });
      },
    },
    builder: {
      build() {
        calls.push("build");
        return { prompt_version: "p3", allowed_tools: [], context: {} };
      },
    },
    runtime: {
      runTurn() {
        calls.push("run");
      },
    },
  });
  expect(appended).toEqual([{ type: "budget.exhausted", dimension: "agent_turns", limit: 1, spent: 1 }]);
  expect(calls).toEqual([]);
});

it("appends nothing when context build raises StoreUnavailable", async () => {
  const prepareTurn = await importOrFail("src/orchestration/application/turn.ts", "prepareTurn");
  const appended: string[] = [];
  let thrown = "";
  try {
    await prepareTurn({
      view: {
        goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        kill_requested: false,
        terminal: false,
        needs_turn: true,
        narrow_tools: false,
        open_turn_id: null,
        awaiting_seq: 1,
        phase: "classify",
        attempt: 1,
        max_tokens: 100_000,
        spent_tokens: 0,
        max_agent_turns: 4,
        spent_agent_turns: 0,
        turn_token_reserve: 60_000,
        turn_timeout_ms: 500,
        operator_kill_written: true,
      },
      newTurnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      store: {
        withGoalTx(_goalId: string, run: (tx: { append(event: { type: string }): void }) => void) {
          run({
            append(event) {
              appended.push(event.type);
            },
          });
        },
      },
      builder: {
        build() {
          throw Object.assign(new Error("down"), { code: "StoreUnavailable" });
        },
      },
      runtime: {
        runTurn() {
          appended.push("run");
        },
      },
    });
  } catch (error) {
    thrown = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : "";
  }
  expect(thrown).toBe("StoreUnavailable");
  expect(appended).toEqual([]);
});

it("starts a turn with the reserve, prompt version, and tool mode", async () => {
  const prepareTurn = await importOrFail("src/orchestration/application/turn.ts", "prepareTurn");
  const rows = [
    { max_tokens: 5_000, spent_tokens: 1_200, narrow_tools: false, reserved: 3_800, tool_mode: "normal" },
    { max_tokens: 300_000, spent_tokens: 0, narrow_tools: false, reserved: 60_000, tool_mode: "normal" },
    { max_tokens: 300_000, spent_tokens: 0, narrow_tools: true, reserved: 60_000, tool_mode: "narrowed" },
  ];
  for (const row of rows) {
    const appended: Array<Record<string, unknown>> = [];
    const requests: Array<Record<string, unknown>> = [];
    await prepareTurn({
      view: {
        goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        kill_requested: false,
        terminal: false,
        needs_turn: true,
        narrow_tools: row.narrow_tools,
        open_turn_id: null,
        awaiting_seq: 7,
        phase: "classify",
        attempt: 2,
        max_tokens: row.max_tokens,
        spent_tokens: row.spent_tokens,
        max_agent_turns: 4,
        spent_agent_turns: 0,
        turn_token_reserve: 60_000,
        turn_timeout_ms: 800,
        operator_kill_written: true,
      },
      newTurnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FDV",
      store: {
        withGoalTx(_goalId: string, run: (tx: { append(event: Record<string, unknown>): void }) => void) {
          run({
            append(event) {
              appended.push(event);
            },
          });
        },
      },
      builder: {
        build() {
          return { prompt_version: "p3", allowed_tools: ["finish"], context: { ok: true } };
        },
      },
      runtime: {
        runTurn(request: Record<string, unknown>) {
          requests.push(request);
        },
      },
    });
    expect(appended).toEqual([
      {
        type: "agent.turn.started",
        turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5FDV",
        idem_key: "turn:turn_01ARZ3NDEKTSV4RRFFQ69G5FDV:started",
        causation_id: null,
        phase: "classify",
        attempt: 2,
        awaiting_seq: 7,
        prompt_version: "p3",
        reserved_tokens: row.reserved,
      },
    ]);
    // One real AbortSignal per turn (R7-06): the runtime and the context builder share it.
    expect(requests).toEqual([
      {
        goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5FDV",
        phase: "classify",
        attempt: 2,
        awaiting_seq: 7,
        context: { prompt_version: "p3", system: "", user: "" },
        allowed_tools: [],
        budget_remaining_tokens: row.reserved,
        deadline_ms: 800,
        tool_mode: row.tool_mode,
        signal: expect.objectContaining({ aborted: false }),
      },
    ]);
  }
});

it("recomputes the reserve under the lock after the backlog is caught up", async () => {
  const prepareTurn = await importOrFail("src/orchestration/application/turn.ts", "prepareTurn");
  const appended: Array<{ type: string; reason?: string }> = [];
  const calls: string[] = [];
  const view = {
    goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    kill_requested: false,
    terminal: false,
    needs_turn: true,
    narrow_tools: false,
    open_turn_id: null as string | null,
    awaiting_seq: 4,
    phase: "classify",
    attempt: 1,
    max_tokens: 100_000,
    spent_tokens: 95_000,
    max_agent_turns: 4,
    spent_agent_turns: 0,
    turn_token_reserve: 60_000,
    turn_timeout_ms: 500,
    operator_kill_written: true,
  };
  await prepareTurn({
    view,
    newTurnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FCV",
    store: {
      withGoalTx(_goalId: string, run: (tx: { append(event: { type: string; reason?: string }): void }) => void) {
        run({
          append(event) {
            appended.push(event);
          },
        });
      },
    },
    builder: {
      build() {
        calls.push("build");
        return { prompt_version: "p3", allowed_tools: [], context: {} };
      },
    },
    runtime: {
      runTurn() {
        calls.push("run");
      },
    },
    catchUp(current: { spent_tokens: number }) {
      calls.push("catchUp");
      if (calls.filter((call) => call === "catchUp").length === 2) current.spent_tokens = 98_500;
    },
  });
  expect(calls).toEqual(["catchUp", "build", "catchUp"]);
  expect(appended).toEqual([{ type: "budget.exhausted", dimension: "tokens", limit: 100_000, spent: 98_500 }]);
});

it("does not start a turn when kill lands during the context-build pause", async () => {
  const prepareTurn = await importOrFail("src/orchestration/application/turn.ts", "prepareTurn");
  const appended: string[] = [];
  const calls: string[] = [];
  const view = {
    goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    kill_requested: false,
    terminal: false,
    needs_turn: true,
    narrow_tools: false,
    open_turn_id: null as string | null,
    awaiting_seq: 4,
    phase: "classify",
    attempt: 1,
    max_tokens: 100_000,
    spent_tokens: 0,
    max_agent_turns: 4,
    spent_agent_turns: 0,
    turn_token_reserve: 60_000,
    turn_timeout_ms: 500,
    operator_kill_written: false,
  };
  await prepareTurn({
    view,
    newTurnId: "t5",
    faults: {
      async pause(point: string) {
        calls.push(`pause:${point}`);
        view.kill_requested = true;
      },
    },
    store: {
      withGoalTx(_goalId: string, run: (tx: { append(event: { type: string }): void }) => void) {
        run({
          append(event) {
            appended.push(event.type);
          },
        });
      },
    },
    builder: {
      build() {
        calls.push("build");
        return { prompt_version: "p3", allowed_tools: [], context: {} };
      },
    },
    runtime: {
      runTurn() {
        calls.push("run");
      },
    },
    catchUp() {
      calls.push("catchUp");
    },
  });
  expect(calls).toEqual(["catchUp", "build", "pause:turn.after_context_build", "catchUp"]);
  expect(appended).toEqual([]);
});

it("runs at most one turn at a time and skips a goal that does not need one", async () => {
  const { prepareTurn, createTurnGate } = await importAllOrFail("src/orchestration/application/turn.ts", [
    "prepareTurn",
    "createTurnGate",
  ]);
  const gate = createTurnGate();
  const runs: string[] = [];
  const view = {
    goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    kill_requested: false,
    terminal: false,
    needs_turn: true,
    narrow_tools: false,
    open_turn_id: null,
    awaiting_seq: 1,
    phase: "classify",
    attempt: 1,
    max_tokens: 100_000,
    spent_tokens: 0,
    max_agent_turns: 4,
    spent_agent_turns: 0,
    turn_token_reserve: 60_000,
    turn_timeout_ms: 500,
    operator_kill_written: true,
  };
  const deps = {
    view,
    gate,
    store: {
      withGoalTx(_goalId: string, run: (tx: { append(event: { type: string }): void }) => void) {
        run({ append() {} });
      },
    },
    builder: {
      build() {
        return { prompt_version: "p3", allowed_tools: [], context: {} };
      },
    },
  };
  await prepareTurn({
    ...deps,
    newTurnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    runtime: {
      runTurn() {
        runs.push("turn_01ARZ3NDEKTSV4RRFFQ69G5FAV");
      },
    },
  });
  await prepareTurn({
    ...deps,
    newTurnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FBV",
    runtime: {
      runTurn() {
        runs.push("turn_01ARZ3NDEKTSV4RRFFQ69G5FBV");
      },
    },
  });
  view.needs_turn = false;
  const idle = createTurnGate();
  await prepareTurn({
    ...deps,
    view,
    gate: idle,
    newTurnId: "t3",
    runtime: {
      runTurn() {
        runs.push("t3");
      },
    },
  });
  expect(runs).toEqual(["turn_01ARZ3NDEKTSV4RRFFQ69G5FAV"]);
});

async function thrownCode(run: () => void | Promise<void>): Promise<string> {
  try {
    await run();
    return "";
  } catch (error) {
    if (typeof error !== "object" || error === null || !("code" in error)) return "";
    const code = (error as { code: unknown }).code;
    return typeof code === "string" ? code : "";
  }
}

it("records tool events one transaction at a time and rejects a late write", async () => {
  const recordToolEvent = await importOrFail("src/orchestration/application/turn.ts", "recordToolEvent");
  const appended: string[] = [];
  const hits: string[] = [];
  let transactions = 0;
  let failNext = false;
  let revokeInside = false;
  const view = { goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV", open_turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV" as string | null };
  const sink = { aborted: false };
  const deps = {
    view,
    sink,
    leaseValid: true,
    abandoned: new Set<string>(),
    faults: {
      hit(point: string) {
        hits.push(point);
      },
    },
    store: {
      withGoalTx(_goalId: string, run: (tx: { append(event: { type: string; name?: string }): void }) => void) {
        transactions += 1;
        if (failNext) {
          failNext = false;
          throw Object.assign(new Error("down"), { code: "StoreUnavailable" });
        }
        if (revokeInside) deps.leaseValid = false;
        run({
          append(event) {
            const tool = typeof (event as { tool?: unknown }).tool === "string"
              ? (event as { tool: string }).tool
              : typeof (event as { payload?: { tool?: unknown } }).payload?.tool === "string"
                ? (event as { payload: { tool: string } }).payload.tool
                : "";
            appended.push(`${event.type}:${tool}`);
          },
        });
      },
    },
  };
  recordToolEvent({ ...deps, event: { kind: "called", name: "get_goal", turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV" } });
  recordToolEvent({ ...deps, event: { kind: "returned", name: "get_goal", turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV" } });
  expect(transactions).toBe(2);
  expect(appended).toEqual(["agent.tool.called:get_goal", "agent.tool.returned:get_goal"]);
  expect(hits).toEqual(["turn.mid_tools", "turn.mid_tools"]);

  failNext = true;
  expect(await thrownCode(() => recordToolEvent({ ...deps, event: { kind: "called", name: "read_evidence", turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV" } }))).toBe(
    "StoreUnavailable",
  );
  const afterFailure = transactions;
  expect(await thrownCode(() => recordToolEvent({ ...deps, event: { kind: "called", name: "classify", turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV" } }))).toBe(
    "TurnAbandoned",
  );
  expect(transactions).toBe(afterFailure);
  expect(appended).toEqual(["agent.tool.called:get_goal", "agent.tool.returned:get_goal"]);

  const fresh = new Set<string>();
  sink.aborted = true;
  expect(await thrownCode(() => recordToolEvent({ ...deps, abandoned: fresh, event: { kind: "called", name: "x", turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV" } }))).toBe(
    "ToolWriteRejected",
  );
  sink.aborted = false;
  deps.leaseValid = false;
  expect(
    await thrownCode(() => recordToolEvent({ ...deps, abandoned: fresh, event: { kind: "called", name: "x", turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV" } })),
  ).toBe("ToolWriteRejected");
  deps.leaseValid = true;
  view.open_turn_id = "turn_01ARZ3NDEKTSV4RRFFQ69G5FBV";
  expect(
    await thrownCode(() => recordToolEvent({ ...deps, abandoned: fresh, event: { kind: "called", name: "x", turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV" } })),
  ).toBe("ToolWriteRejected");

  view.open_turn_id = "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV";
  deps.leaseValid = true;
  revokeInside = true;
  const beforeRevoke = appended.length;
  expect(
    await thrownCode(() =>
      recordToolEvent(
        Object.assign(deps, { abandoned: fresh, event: { kind: "called", name: "late", turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV" } }),
      ),
    ),
  ).toBe("ToolWriteRejected");
  expect(appended).toHaveLength(beforeRevoke);
});

it("drops a decision when kill is requested and resumes a missing operator.kill", async () => {
  const settleTurn = await importOrFail("src/orchestration/application/turn.ts", "settleTurn");
  const logs: string[] = [];
  const appended: string[] = [];
  const resumed: string[] = [];
  const run = async (operatorKillWritten: boolean) => {
    appended.length = 0;
    logs.length = 0;
    await settleTurn({
      view: {
        goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        kill_requested: true,
        terminal: false,
        open_turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        operator_kill_written: operatorKillWritten,
        stop_reason: "",
      },
      turnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      killId: "k1",
      result: { kind: "decision", name: "finish", usage: 61_000 },
      store: {
        log(line: string) {
          logs.push(line);
        },
        resumeKill(killId: string) {
          resumed.push(killId);
        },
        withGoalTx(_goalId: string, task: (tx: { append(event: { type: string }): void }) => void) {
          task({
            append(event) {
              appended.push(event.type);
            },
          });
        },
      },
    });
  };
  expect(await thrownCode(async () => run(false))).toBe("");
  expect(appended).toEqual([]);
  expect(logs).toEqual(["turn.result_dropped{reason: kill}"]);
  expect(resumed).toEqual(["k1"]);
  await run(true);
  expect(appended).toEqual([]);
  expect(resumed).toEqual(["k1"]);
  expect(logs).toEqual(["turn.result_dropped{reason: kill}"]);
});

it("steps a decision after catch-up and does not check policy when that step is terminal", async () => {
  const settleTurn = await importOrFail("src/orchestration/application/turn.ts", "settleTurn");
  const order: string[] = [];
  const view = {
    goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    kill_requested: false,
    terminal: false,
    open_turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV" as string | null,
    operator_kill_written: true,
    stop_reason: "",
  };
  await settleTurn({
    view,
    turnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    result: {
      kind: "decision",
      name: "dispatch",
      decision: { tool: "dispatch", args: { objective: "fix the off-by-one", scope_globs: ["src/**"] } },
      usage: 61_000,
    },
    catchUp() {
      order.push("catchUp");
    },
    step() {
      order.push("step");
      return { terminal: true };
    },
    policy: {
      check() {
        order.push("policy");
        return "allowed";
      },
    },
    store: {
      withGoalTx(_goalId: string, task: (tx: { append(event: { type: string }): void; enqueue?(command: string): void }) => void) {
        order.push("tx");
        task({
          append(event) {
            order.push(`append:${event.type}`);
          },
          enqueue(command) {
            order.push(`enqueue:${command}`);
          },
        });
      },
    },
  });
  expect(order).toEqual(["tx", "catchUp", "append:agent.decision", "step"]);
});

it("checks policy after a decision cascade that leaves the goal open", async () => {
  const settleTurn = await importOrFail("src/orchestration/application/turn.ts", "settleTurn");
  const order: string[] = [];
  await settleTurn({
    view: {
      goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      kill_requested: false,
      terminal: false,
      open_turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      operator_kill_written: true,
      stop_reason: "",
    },
    turnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    result: {
      kind: "decision",
      name: "dispatch",
      decision: { tool: "dispatch", args: { objective: "fix the off-by-one", scope_globs: ["src/**"] } },
    },
    catchUp() {
      order.push("catchUp");
    },
    step() {
      order.push("step");
      return { terminal: false };
    },
    policy: {
      check() {
        order.push("policy");
        return "rejected";
      },
    },
    store: {
      withGoalTx(_goalId: string, task: (tx: { append(event: { type: string }): void }) => void) {
        order.push("tx");
        task({
          append(event) {
            order.push(`append:${event.type}`);
            return { id: "e_01ARZ3NDEKTSV4RRFFQ69G5FBV" };
          },
        });
      },
    },
  });
  expect(order).toEqual(["tx", "catchUp", "append:agent.decision", "step", "policy", "append:policy.rejected", "step"]);
});

it("drops a late decision for a closed turn or an already stopped goal", async () => {
  const settleTurn = await importOrFail("src/orchestration/application/turn.ts", "settleTurn");
  const rows = [
    { open_turn_id: null as string | null, terminal: false, stop_reason: "", log: "turn.result_dropped{reason: turn_closed}" },
    { open_turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV", terminal: true, stop_reason: "kill_switch", log: "turn.result_dropped{reason: kill}" },
    { open_turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV", terminal: true, stop_reason: "budget_exhausted", log: "turn.result_dropped{reason: terminal}" },
  ];
  for (const row of rows) {
    const logs: string[] = [];
    const appended: string[] = [];
    await settleTurn({
      view: {
        goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        kill_requested: false,
        terminal: row.terminal,
        open_turn_id: row.open_turn_id,
        operator_kill_written: true,
        stop_reason: row.stop_reason,
      },
      turnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      result: { kind: "decision", name: "dispatch" },
      store: {
        log(line: string) {
          logs.push(line);
        },
        withGoalTx(_goalId: string, task: (tx: { append(event: { type: string }): void }) => void) {
          task({
            append(event) {
              appended.push(event.type);
            },
          });
        },
      },
    });
    expect(logs).toEqual([row.log]);
    expect(appended).toEqual([]);
  }
});

it("maps an aborted turn onto one documented event or onto nothing", async () => {
  const settleTurn = await importOrFail("src/orchestration/application/turn.ts", "settleTurn");
  const viewFor = (openTurnId: string | null) => ({
    goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    kill_requested: false,
    terminal: false,
    open_turn_id: openTurnId,
    operator_kill_written: true,
    stop_reason: "",
  });
  const settle = async (
    result: { kind: string; reason: string; duplicate_turn?: boolean },
    view: ReturnType<typeof viewFor>,
  ) => {
    const appended: Array<{ type: string; kind?: string }> = [];
    await settleTurn({
      view,
      turnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      result,
      store: {
        withGoalTx(_goalId: string, task: (tx: { append(event: { type: string; kind?: string }): void }) => void) {
          task({
            append(event) {
              appended.push(event);
            },
          });
        },
      },
    });
    return appended;
  };
  const failed = (kind: string, detail: string) => ({
    type: "agent.turn.failed",
    turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    phase: "classify",
    kind,
    detail,
    invalid_args_preview: null,
    usage: { input_tokens: 0, output_tokens: 0 },
  });
  const timeoutView = viewFor("turn_01ARZ3NDEKTSV4RRFFQ69G5FAV");
  expect(await settle({ kind: "aborted", reason: "turn_timeout" }, timeoutView)).toEqual([failed("turn_timeout", "turn_timeout")]);
  expect(await settle({ kind: "aborted", abort_reason: "turn_timeout" }, viewFor("turn_01ARZ3NDEKTSV4RRFFQ69G5FAV"))).toEqual([failed("turn_timeout", "turn_timeout")]);
  expect(await settle({ kind: "aborted", reason: "turn_timeout" }, timeoutView)).toEqual([]);
  expect(await settle({ kind: "aborted", reason: "kill" }, viewFor("turn_01ARZ3NDEKTSV4RRFFQ69G5FAV"))).toEqual([failed("aborted", "kill")]);
  expect(await settle({ kind: "aborted", reason: "runaway" }, viewFor("turn_01ARZ3NDEKTSV4RRFFQ69G5FAV"))).toEqual([failed("aborted", "runaway")]);
  for (const reason of ["lease_lost", "shutdown", "event_sink_failed", "event_sink_timeout"]) {
    const open = viewFor("turn_01ARZ3NDEKTSV4RRFFQ69G5FAV");
    expect(await settle({ kind: "aborted", reason }, open)).toEqual([]);
    expect(open.open_turn_id).toBe("turn_01ARZ3NDEKTSV4RRFFQ69G5FAV");
  }
  const duplicate = viewFor("turn_01ARZ3NDEKTSV4RRFFQ69G5FAV");
  expect(await settle({ kind: "aborted", reason: "shutdown", duplicate_turn: true }, duplicate)).toEqual([]);
  expect(duplicate.open_turn_id).toBe("turn_01ARZ3NDEKTSV4RRFFQ69G5FAV");
});

it("records a failed turn without a decision or a new worker", async () => {
  const settleTurn = await importOrFail("src/orchestration/application/turn.ts", "settleTurn");
  const failed = (kind: string, detail: string) => ({
    type: "agent.turn.failed",
    turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    phase: "classify",
    kind,
    detail,
    invalid_args_preview: null,
    usage: { input_tokens: 0, output_tokens: 0 },
  });
  const rows: Array<{ result: { kind: string; detail?: string; failure?: string }; events: Array<Record<string, unknown>> }> = [
    { result: { kind: "invalid_decision" }, events: [failed("invalid_decision", "invalid_decision")] },
    { result: { kind: "agent_step_limit" }, events: [failed("agent_step_limit", "agent_step_limit")] },
    { result: { kind: "llm_unavailable" }, events: [failed("llm_unavailable", "llm_unavailable")] },
    { result: { kind: "failed", failure: "llm_unavailable", detail: "retries_exhausted" }, events: [failed("llm_unavailable", "retries_exhausted")] },
    { result: { kind: "failed", detail: "budget_insufficient" }, events: [{ type: "budget.exhausted", dimension: "tokens", limit: 100_000, spent: 0 }] },
    { result: { kind: "failed", detail: "adapter_internal_error" }, events: [failed("adapter_error", "adapter_internal_error")] },
  ];
  for (const row of rows) {
    const appended: Array<{ type: string; kind?: string; reason?: string }> = [];
    const enqueued: string[] = [];
    await settleTurn({
      view: {
        goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        kill_requested: false,
        terminal: false,
        open_turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        operator_kill_written: true,
        stop_reason: "",
        max_tokens: 100_000,
      },
      turnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      result: row.result,
      store: {
        withGoalTx(_goalId: string, task: (tx: { append(event: { type: string; kind?: string; reason?: string }): void; enqueue?(command: string): void }) => void) {
          task({
            append(event) {
              appended.push(event);
            },
            enqueue(command) {
              enqueued.push(command);
            },
          });
        },
      },
    });
    expect(appended).toEqual(row.events);
    expect(enqueued).toEqual([]);
  }
});

it("hits the turn fault points after start and before the decision commits", async () => {
  const { prepareTurn, settleTurn } = await importAllOrFail("src/orchestration/application/turn.ts", ["prepareTurn", "settleTurn"]);
  const hits: string[] = [];
  const faults = {
    hit(point: string) {
      hits.push(point);
    },
    pause() {
      return undefined;
    },
  };
  await prepareTurn({
    view: {
      goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      kill_requested: false,
      terminal: false,
      needs_turn: true,
      narrow_tools: false,
      open_turn_id: null,
      awaiting_seq: 1,
      phase: "classify",
      attempt: 1,
      max_tokens: 100_000,
      spent_tokens: 0,
      max_agent_turns: 4,
      spent_agent_turns: 0,
      turn_token_reserve: 60_000,
      turn_timeout_ms: 500,
      operator_kill_written: true,
    },
    newTurnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    faults,
    store: {
      withGoalTx(_goalId: string, run: (tx: { append(): void }) => void) {
        run({ append() {} });
      },
    },
    builder: {
      build() {
        return { prompt_version: "p3", allowed_tools: [], context: {} };
      },
    },
    runtime: { runTurn() {} },
  });
  await settleTurn({
    view: {
      goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      kill_requested: false,
      terminal: false,
      open_turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      operator_kill_written: true,
      stop_reason: "",
    },
    turnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    result: { kind: "decision", name: "dispatch" },
    faults,
    step() {
      return { terminal: true };
    },
    store: {
      withGoalTx(_goalId: string, run: (tx: { append(): void }) => void) {
        run({ append() {} });
      },
    },
  });
  expect(hits).toEqual(["turn.after_started", "turn.before_decision_commit"]);
});

it("releases the turn gate once the open turn is settled", async () => {
  const { prepareTurn, settleTurn, createTurnGate } = await importAllOrFail("src/orchestration/application/turn.ts", [
    "prepareTurn",
    "settleTurn",
    "createTurnGate",
  ]);
  const gate = createTurnGate();
  const runs: string[] = [];
  const view = {
    goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    kill_requested: false,
    terminal: false,
    needs_turn: true,
    narrow_tools: false,
    open_turn_id: null as string | null,
    awaiting_seq: 1,
    phase: "classify",
    attempt: 1,
    max_tokens: 100_000,
    spent_tokens: 0,
    max_agent_turns: 4,
    spent_agent_turns: 0,
    turn_token_reserve: 60_000,
    turn_timeout_ms: 500,
    operator_kill_written: true,
    stop_reason: "",
  };
  const common = {
    view,
    gate,
    store: {
      withGoalTx(_goalId: string, run: (tx: { append(event: { type: string }): void }) => void) {
        run({
          append(event) {
            if (event.type === "agent.turn.failed") view.open_turn_id = null;
          },
        });
      },
    },
    builder: {
      build() {
        return { prompt_version: "p3", allowed_tools: [], context: {} };
      },
    },
  };
  await prepareTurn({ ...common, newTurnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV", runtime: { runTurn() { runs.push("turn_01ARZ3NDEKTSV4RRFFQ69G5FAV"); } } });
  view.open_turn_id = "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV";
  await settleTurn({ ...common, turnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV", result: { kind: "aborted", reason: "turn_timeout" } });
  view.attempt = 2;
  await prepareTurn({ ...common, newTurnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FBV", runtime: { runTurn() { runs.push("turn_01ARZ3NDEKTSV4RRFFQ69G5FBV"); } } });
  expect(runs).toEqual(["turn_01ARZ3NDEKTSV4RRFFQ69G5FAV", "turn_01ARZ3NDEKTSV4RRFFQ69G5FBV"]);
});

it("aborts the in-process turn signal when a kill is observed", async () => {
  const observeTurnKill = await importOrFail("src/orchestration/application/turn.ts", "observeTurnKill");
  const signal: { aborted: boolean; reason?: string } = { aborted: false };
  const pauses: string[] = [];
  const faults = {
    pause(point: string) {
      pauses.push(point);
    },
  };
  await observeTurnKill({ kill_requested: false }, signal, faults);
  expect(signal.aborted).toBe(false);
  expect(pauses).toEqual(["turn.inprocess_poll"]);
  await observeTurnKill({ kill_requested: true }, signal, faults);
  expect(signal).toEqual({ aborted: true, reason: "kill" });
  expect(pauses).toEqual(["turn.inprocess_poll", "turn.inprocess_poll"]);
});

it("holds the gate before context build so two opens start one turn", async () => {
  const { prepareTurn, createTurnGate } = await importAllOrFail("src/orchestration/application/turn.ts", [
    "prepareTurn",
    "createTurnGate",
  ]);
  const gate = createTurnGate();
  const started: string[] = [];
  let releaseBuild: (() => void) | undefined;
  const buildGate = new Promise<void>((resolve) => {
    releaseBuild = resolve;
  });
  const view = {
    goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    kill_requested: false,
    terminal: false,
    needs_turn: true,
    narrow_tools: false,
    open_turn_id: null,
    awaiting_seq: 3,
    phase: "plan",
    attempt: 1,
    max_tokens: 100_000,
    spent_tokens: 0,
    max_agent_turns: 4,
    spent_agent_turns: 0,
    turn_token_reserve: 60_000,
    turn_timeout_ms: 500,
    operator_kill_written: true,
  };
  const deps = {
    view,
    gate,
    store: {
      withGoalTx(_goalId: string, run: (tx: { append(event: { type: string }): void }) => void) {
        run({
          append(event) {
            started.push(event.type);
          },
        });
      },
    },
    builder: {
      async build() {
        await buildGate;
        return { prompt_version: "p3", allowed_tools: ["finish"], context: { system: "s", user: "u" } };
      },
    },
  };
  const first = prepareTurn({ ...deps, newTurnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV", runtime: { runTurn() {} } });
  const second = prepareTurn({ ...deps, newTurnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FBV", runtime: { runTurn() {} } });
  releaseBuild?.();
  const results = await Promise.all([first, second]);
  expect(results[0]?.started).toBe(true);
  expect(results[1]).toEqual({ started: false });
  expect(started).toEqual(["agent.turn.started"]);
});

it("refuses a stale awaiting_seq and releases the gate when the turn does not start", async () => {
  const { prepareTurn, createTurnGate } = await importAllOrFail("src/orchestration/application/turn.ts", [
    "prepareTurn",
    "createTurnGate",
  ]);
  const gate = createTurnGate();
  const started: string[] = [];
  const view = {
    goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    kill_requested: false,
    terminal: false,
    needs_turn: true,
    narrow_tools: false,
    open_turn_id: null,
    awaiting_seq: 4,
    phase: "classify",
    attempt: 1,
    max_tokens: 100_000,
    spent_tokens: 0,
    max_agent_turns: 4,
    spent_agent_turns: 0,
    turn_token_reserve: 60_000,
    turn_timeout_ms: 500,
    operator_kill_written: true,
  };
  const result = await prepareTurn({
    view,
    gate,
    newTurnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FCV",
    store: {
      withGoalTx(_goalId: string, run: (tx: { append(event: { type: string }): void }) => void) {
        run({
          append(event) {
            started.push(event.type);
          },
        });
      },
    },
    builder: {
      build() {
        view.awaiting_seq = 5;
        return { prompt_version: "p3", allowed_tools: ["finish"], context: {} };
      },
    },
    runtime: { runTurn() { started.push("run"); } },
  });
  expect(result).toEqual({ started: false });
  expect(started).toEqual([]);
  expect(gate.holds(view.goal_id)).toBe(false);
});

it("fires due timers in the settle transaction and releases a non-terminal decision", async () => {
  const { prepareTurn, settleTurn, createTurnGate } = await importAllOrFail("src/orchestration/application/turn.ts", [
    "prepareTurn",
    "settleTurn",
    "createTurnGate",
  ]);
  const gate = createTurnGate();
  const order: string[] = [];
  const view = {
    goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    kill_requested: false,
    terminal: false,
    needs_turn: true,
    narrow_tools: false,
    open_turn_id: null as string | null,
    awaiting_seq: 1,
    phase: "classify",
    attempt: 1,
    max_tokens: 100_000,
    spent_tokens: 0,
    max_agent_turns: 4,
    spent_agent_turns: 0,
    turn_token_reserve: 60_000,
    turn_timeout_ms: 500,
    operator_kill_written: true,
    stop_reason: "",
  };
  await prepareTurn({
    view,
    gate,
    newTurnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    store: {
      withGoalTx(_goalId: string, run: (tx: { append(): void }) => void) {
        run({ append() {} });
      },
    },
    builder: { build() { return { prompt_version: "p3", allowed_tools: ["finish"], context: {} }; } },
    runtime: { runTurn() {} },
  });
  expect(gate.holds(view.goal_id)).toBe(true);
  view.open_turn_id = "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV";
  await settleTurn({
    view,
    gate,
    turnId: "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    result: {
      kind: "decision",
      name: "dispatch",
      decision: { tool: "dispatch", args: { objective: "fix the off-by-one", scope_globs: ["src/**"] } },
      usage: { input_tokens: 3, output_tokens: 4 },
    },
    step() {
      order.push("step");
      return { terminal: false };
    },
    store: {
      dueTimers() {
        return [{ key: "turn:T", purpose: "turn_timeout", ref: "T", generation: 1 }];
      },
      withGoalTx(_goalId: string, run: (tx: {
        append(event: { type: string; turn_id?: string; decision?: unknown; usage_detail?: unknown }): void;
        markTimerFired(key: string): void;
      }) => void) {
        order.push("tx");
        run({
          append(event) {
            order.push(event.type);
            if (event.type === "agent.decision") {
              order.push(event.turn_id ?? "");
              order.push(JSON.stringify(event.decision));
              order.push(JSON.stringify(event.usage));
            }
          },
          markTimerFired(key) {
            order.push(`fired:${key}`);
          },
        });
      },
    },
  });
  expect(order).toEqual([
    "tx",
    "fired:turn:T",
    "timer.fired",
    "step",
    "agent.decision",
    "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    "{\"tool\":\"dispatch\",\"args\":{\"objective\":\"fix the off-by-one\",\"scope_globs\":[\"src/**\"]}}",
    "{\"input_tokens\":3,\"output_tokens\":4}",
    "step",
  ]);
  expect(gate.holds(view.goal_id)).toBe(false);
  expect(view.open_turn_id).toBeNull();
});

it("submits a legal turn id as a draft the payload schema accepts", async () => {
  const prepareTurn = await importOrFail("src/orchestration/application/turn.ts", "prepareTurn");
  const validator = await importOrFail("src/shared-kernel/index.ts", "validator");
  const turnId = "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const appended: Array<Record<string, unknown>> = [];
  await prepareTurn({
    view: {
      goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      kill_requested: false,
      terminal: false,
      needs_turn: true,
      narrow_tools: false,
      open_turn_id: null,
      awaiting_seq: 1,
      phase: "classify",
      attempt: 1,
      max_tokens: 100_000,
      spent_tokens: 0,
      max_agent_turns: 4,
      spent_agent_turns: 0,
      turn_token_reserve: 60_000,
      turn_timeout_ms: 500,
      operator_kill_written: true,
    },
    newTurnId: turnId,
    store: {
      withGoalTx(_goalId: string, run: (tx: { append(event: Record<string, unknown>): void }) => void) {
        run({
          append(event) {
            appended.push(event);
          },
        });
      },
    },
    builder: {
      build() {
        return { prompt_version: "p3", allowed_tools: [], context: {} };
      },
    },
    runtime: {
      runTurn() {
        return undefined;
      },
    },
  });
  expect(appended).toHaveLength(1);
  const event = appended[0];
  expect(event?.["type"]).toBe("agent.turn.started");
  expect(event?.["turn_id"]).toBe(turnId);
  expect(event?.["idem_key"]).toBe(`turn:${turnId}:started`);
  expect(JSON.stringify(event)).not.toContain("2026-11-28T12:00:00.000Z");
  expect(JSON.stringify(event)).not.toContain("e_00000000000000000000000000");
  const payload = {
    turn_id: event?.["turn_id"],
    phase: event?.["phase"],
    attempt: event?.["attempt"],
    awaiting_seq: event?.["awaiting_seq"],
    prompt_version: event?.["prompt_version"],
    reserved_tokens: event?.["reserved_tokens"],
  };
  const checked = validator("events/agent.turn.started.v1.schema.json")(payload);
  expect(checked.ok, JSON.stringify(checked.errors ?? checked)).toBe(true);
});

const LEGAL_TURN = "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const LEGAL_GOAL = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const DECISION_ID = "e_01ARZ3NDEKTSV4RRFFQ69G5FBV";
const FIXED_TS = "2026-11-28T12:00:00.000Z";

function openView(): Record<string, unknown> {
  return {
    goal_id: LEGAL_GOAL,
    kill_requested: false,
    terminal: false,
    needs_turn: true,
    narrow_tools: false,
    open_turn_id: null,
    awaiting_seq: 1,
    phase: "classify",
    attempt: 1,
    max_tokens: 100_000,
    spent_tokens: 0,
    max_agent_turns: 4,
    spent_agent_turns: 0,
    turn_token_reserve: 60_000,
    turn_timeout_ms: 500,
    operator_kill_written: false,
    kill_id: "kill-0123456789abcdef0123456789abcdef",
    stop_reason: "",
  };
}

it("tracks runTurn and cites the decision id assigned by this append", async () => {
  const prepareTurn = await importOrFail("src/orchestration/application/turn.ts", "prepareTurn");
  const appended: Array<Record<string, unknown>> = [];
  const requests: Array<Record<string, unknown>> = [];
  let resolveResult: (value: unknown) => void = () => {};
  const view = openView();
  const prepared = await prepareTurn({
    view,
    newTurnId: LEGAL_TURN,
    catchUp(current: { open_turn_id: string | null }) {
      current.open_turn_id = LEGAL_TURN;
    },
    step() {
      return { terminal: false };
    },
    policy: {
      check() {
        return "allowed";
      },
    },
    store: {
      withGoalTx(_goalId: string, run: (tx: { append(event: Record<string, unknown>): { id: string } | void }) => void) {
        run({
          append(event) {
            appended.push(event);
            if (event["type"] === "agent.decision") return { id: DECISION_ID };
            return { id: "e_01ARZ3NDEKTSV4RRFFQ69G5FCV" };
          },
        });
      },
    },
    builder: {
      build() {
        return { prompt_version: "p3", system: "sys", user: "ask", allowed_tools: ["finish"] };
      },
    },
    runtime: {
      runTurn(request: Record<string, unknown>) {
        requests.push(request);
        return new Promise((resolve) => {
          resolveResult = resolve;
        });
      },
    },
  });
  expect(prepared.done).toBeInstanceOf(Promise);
  expect(appended.map((event) => event["type"])).toEqual(["agent.turn.started"]);
  expect(JSON.stringify(appended[0])).not.toContain(FIXED_TS);
  expect(JSON.stringify(appended[0])).not.toContain("e_00000000000000000000000000");
  expect(requests[0]?.["context"]).toEqual({ prompt_version: "p3", system: "sys", user: "ask" });
  view["open_turn_id"] = LEGAL_TURN;
  resolveResult({
    kind: "decision",
    name: "finish",
    decision: { tool: "finish", args: { outcome: "fixed", summary: "done", evidence: [] } },
    usage: { input_tokens: 2, output_tokens: 3 },
  });
  await prepared.done;
  const allowed = appended.find((event) => event["type"] === "policy.allowed");
  expect(allowed?.["decision_event_id"]).toBe(DECISION_ID);
  expect(JSON.stringify(appended)).not.toContain("e_01ARZ3NDEKTSV4RRFFQ69G5FAV");
});

it("drops a late decision, cascades a due timer, and resumes a missing operator kill", async () => {
  const prepareTurn = await importOrFail("src/orchestration/application/turn.ts", "prepareTurn");
  const late: string[] = [];
  const lateView = openView();
  let resolveLate: (value: unknown) => void = () => {};
  const latePrepared = await prepareTurn({
    view: lateView,
    newTurnId: LEGAL_TURN,
    catchUp(current: { open_turn_id: string | null; terminal: boolean }) {
      if (late.includes("started")) {
        current.open_turn_id = null;
        current.terminal = true;
      }
    },
    store: {
      withGoalTx(_goalId: string, run: (tx: { append(event: { type: string }): void }) => void) {
        run({
          append(event) {
            late.push(event.type);
          },
        });
      },
    },
    builder: { build() { return { prompt_version: "p3", system: "s", user: "u", allowed_tools: ["finish"] }; } },
    runtime: {
      runTurn() {
        return new Promise((resolve) => {
          resolveLate = resolve;
        });
      },
    },
  });
  late.push("started");
  expect(latePrepared.done).toBeInstanceOf(Promise);
  resolveLate({ kind: "decision", name: "finish", decision: { tool: "finish" }, usage: { input_tokens: 1, output_tokens: 1 } });
  await latePrepared.done;
  expect(late.filter((item) => item === "agent.decision")).toEqual([]);

  const cascaded: string[] = [];
  const cascadeView = openView();
  let resolveCascade: (value: unknown) => void = () => {};
  const cascadePrepared = await prepareTurn({
    view: cascadeView,
    newTurnId: LEGAL_TURN,
    catchUp(current: { open_turn_id: string | null }) {
      current.open_turn_id = LEGAL_TURN;
    },
    step(_view: unknown, event: { type?: string }) {
      cascaded.push(`step:${event.type ?? ""}`);
      if (event.type === "timer.fired") return { terminal: true };
      return { terminal: false };
    },
    store: {
      dueTimers() {
        return [
          { key: "turn:a", purpose: "turn_timeout", ref: "a", generation: 1 },
          { key: "turn:b", purpose: "turn_timeout", ref: "b", generation: 1 },
        ];
      },
      withGoalTx(_goalId: string, run: (tx: {
        append(event: { type: string }): void;
        markTimerFired(key: string): void;
        cancelTimer(key: string): void;
      }) => void) {
        run({
          append(event) {
            cascaded.push(event.type);
          },
          markTimerFired(key) {
            cascaded.push(`fired:${key}`);
          },
          cancelTimer(key) {
            cascaded.push(`cancel:${key}`);
          },
        });
      },
    },
    builder: { build() { return { prompt_version: "p3", system: "s", user: "u", allowed_tools: ["finish"] }; } },
    runtime: {
      runTurn() {
        return new Promise((resolve) => {
          resolveCascade = resolve;
        });
      },
    },
  });
  cascadeView["open_turn_id"] = LEGAL_TURN;
  expect(cascadePrepared.done).toBeInstanceOf(Promise);
  resolveCascade({ kind: "decision", name: "finish", decision: { tool: "finish" }, usage: { input_tokens: 1, output_tokens: 1 } });
  await cascadePrepared.done;
  expect(cascaded).toContain("fired:turn:a");
  expect(cascaded).toContain("step:timer.fired");
  expect(cascaded).toContain("cancel:turn:b");
  expect(cascaded).not.toContain("agent.decision");

  const resumed: string[] = [];
  const killView = openView();
  let resolveKill: (value: unknown) => void = () => {};
  let killReads = 0;
  const killPrepared = await prepareTurn({
    view: killView,
    newTurnId: LEGAL_TURN,
    catchUp(current: { open_turn_id: string | null; kill_requested: boolean; operator_kill_written: boolean }) {
      killReads += 1;
      current.open_turn_id = LEGAL_TURN;
      if (killReads < 3) return;
      current.kill_requested = true;
      current.operator_kill_written = false;
    },
    store: {
      resumeKill(killId: string) {
        resumed.push(killId);
      },
      withGoalTx(_goalId: string, run: (tx: { append(event: { type: string }): void }) => void) {
        run({
          append(event) {
            resumed.push(event.type);
          },
        });
      },
    },
    builder: { build() { return { prompt_version: "p3", system: "s", user: "u", allowed_tools: ["finish"] }; } },
    runtime: {
      runTurn() {
        return new Promise((resolve) => {
          resolveKill = resolve;
        });
      },
    },
  });
  expect(killPrepared.done).toBeInstanceOf(Promise);
  resolveKill({ kind: "decision", name: "finish", decision: { tool: "finish" }, usage: { input_tokens: 1, output_tokens: 1 } });
  await killPrepared.done;
  expect(resumed).toContain("kill-0123456789abcdef0123456789abcdef");
});
