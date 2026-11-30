// R4-04: frozen C5 build, in-tx lease, Policy object, and C2 timer ports.
import { expect, it } from "vitest";
import { importOrFail } from "../../../helpers/importOrFail.js";

const GOAL = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN = "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TASK = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const DECISION = "e_01ARZ3NDEKTSV4RRFFQ69G5FBV";

function openView(phase = "dispatch") {
  return {
    goal_id: GOAL,
    kill_requested: false,
    terminal: false,
    needs_turn: true,
    narrow_tools: false,
    open_turn_id: null as string | null,
    awaiting_seq: 3,
    phase,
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
}

function settleView(openTurn: string | null = TURN) {
  return {
    goal_id: GOAL,
    kill_requested: false,
    terminal: false,
    open_turn_id: openTurn,
    operator_kill_written: true,
    stop_reason: "",
    phase: "dispatch",
  };
}

it("builds a turn from the frozen context request and phase tools", async () => {
  const prepareTurn = await importOrFail("src/orchestration/application/turn.ts", "prepareTurn");
  const builds: unknown[] = [];
  const requests: Array<{ allowed_tools?: unknown; context?: unknown; signal?: unknown }> = [];
  const started = await prepareTurn({
    view: openView("dispatch"),
    newTurnId: TURN,
    allowedTools(input: string | { phase?: string }) {
      const phase = typeof input === "string" ? input : input.phase;
      return phase === "dispatch" ? ["dispatch", "finish"] : ["stop"];
    },
    store: {
      withGoalTx(_goalId: string, run: (tx: { append(): void }) => void) {
        run({ append() {} });
      },
    },
    builder: {
      build(input: unknown, signal: unknown) {
        builds.push(input, signal);
        return { prompt_version: "p3", system: "sys", user: "ask" };
      },
    },
    runtime: {
      runTurn(request: { allowed_tools?: unknown; context?: unknown; signal?: unknown }) {
        requests.push(request);
      },
    },
  });
  expect(builds[0]).toEqual({
    tenant_id: "default",
    goal_id: GOAL,
    phase: "dispatch",
    attempt: 1,
    awaiting_seq: 3,
    allowed_tools: ["dispatch", "finish"],
  });
  expect(started).toMatchObject({ started: true });
  expect(requests[0]?.context).toEqual({ prompt_version: "p3", system: "sys", user: "ask" });
  expect(requests[0]?.allowed_tools).toEqual(["dispatch", "finish"]);
  expect(builds[1]).toBe(requests[0]?.signal);
});

it("passes the turn sink as the second onEvent argument", async () => {
  const prepareTurn = await importOrFail("src/orchestration/application/turn.ts", "prepareTurn");
  const heard: unknown[] = [];
  let requestSignal: unknown;
  await prepareTurn({
    view: openView(),
    newTurnId: TURN,
    onEvent(_event: unknown, sink: unknown) {
      heard.push(sink);
    },
    store: {
      withGoalTx(_goalId: string, run: (tx: { append(): void }) => void) {
        run({ append() {} });
      },
    },
    builder: {
      build() {
        return { prompt_version: "p3", allowed_tools: ["dispatch"], system: "s", user: "u" };
      },
    },
    runtime: {
      runTurn(request: { signal?: unknown; onEvent?: (event: unknown) => void }) {
        requestSignal = request.signal;
        request.onEvent?.({ kind: "tool_called", step: 1, tool: "dispatch", preview: "p" });
      },
    },
  });
  expect(heard[0]).toBe(requestSignal);

  const recordToolEvent = await importOrFail("src/orchestration/application/turn.ts", "recordToolEvent");
  const sink = { aborted: false };
  let forwarded: unknown = "missing";
  recordToolEvent({
    view: { goal_id: GOAL, open_turn_id: TURN },
    event: { kind: "called", name: "dispatch", turn_id: TURN },
    sink,
    leaseValid: true,
    onEvent(_event: unknown, sinkSignal: unknown) {
      forwarded = sinkSignal;
    },
    store: {
      withGoalTx(_goalId: string, run: (tx: { append(event: { type: string; name?: string }): void }) => void) {
        run({
          append() {},
        });
      },
    },
  });
  expect(forwarded).toBe(sink);
});

it("accepts a tool write only when the transaction state still holds the lease and turn", async () => {
  const recordToolEvent = await importOrFail("src/orchestration/application/turn.ts", "recordToolEvent");
  const appended: string[] = [];
  const run = (leaseValid: boolean, state: { lease_valid: boolean; open_turn_id: string | null }) => {
    appended.length = 0;
    let code = "";
    try {
      recordToolEvent({
        view: { goal_id: GOAL, open_turn_id: TURN },
        event: { kind: "called", name: "dispatch", turn_id: TURN },
        sink: { aborted: false },
        leaseValid,
        store: {
          withGoalTx(_goalId: string, runTx: (tx: {
            append(event: { type: string; name?: string }): void;
            readState(): { lease_valid: boolean; open_turn_id: string | null };
          }) => void) {
            runTx({
              readState() {
                return state;
              },
              append(event) {
                const tool = typeof (event as { tool?: unknown }).tool === "string"
                  ? (event as { tool: string }).tool
                  : typeof (event as { payload?: { tool?: unknown } }).payload?.tool === "string"
                    ? (event as { payload: { tool: string } }).payload.tool
                    : (event as { name?: string }).name ?? "";
                appended.push(`${event.type}:${tool}`);
              },
            });
          },
        },
      });
    } catch (error) {
      code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : "throw";
    }
    return code;
  };
  expect(run(false, { lease_valid: true, open_turn_id: TURN })).toBe("");
  expect(appended).toEqual(["agent.tool.called:dispatch"]);
  expect(run(true, { lease_valid: false, open_turn_id: TURN })).toBe("ToolWriteRejected");
  expect(appended).toEqual([]);
  expect(run(true, { lease_valid: true, open_turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G5FBV" })).toBe("ToolWriteRejected");
});

it("steps the budget cascade before policy and maps an object denial into one commit", async () => {
  const settleTurn = await importOrFail("src/orchestration/application/turn.ts", "settleTurn");
  const charged = { phase: "dispatch", spent_tokens: 1020, terminal: false };
  let policyCalls = 0;
  const exhausted: string[] = [];
  await settleTurn({
    view: settleView(),
    turnId: TURN,
    result: { kind: "decision", name: "dispatch", decision: { tool: "dispatch", args: { objective: "fix the off-by-one", scope_globs: ["src/**"] } }, usage: { input_tokens: 80, output_tokens: 40 } },
    step(_state: unknown, event: { type?: string }) {
      if (event.type === "agent.decision") {
        return {
          state: { terminal: false },
          effects: [{ kind: "emit", type: "budget.exhausted", draft: { dimension: "tokens", limit: 1000, spent: 1020 } }],
        };
      }
      if (event.type === "budget.exhausted") return { state: { phase: "stopped" }, effects: [] };
      return { state: { phase: "working" }, effects: [] };
    },
    policy: {
      check() {
        policyCalls += 1;
        return { allow: true, flags: [] };
      },
    },
    store: {
      withGoalTx(_goalId: string, run: (tx: { append(event: { type: string }): void }) => void) {
        run({
          append(event) {
            exhausted.push(event.type);
          },
        });
      },
    },
  });
  expect(exhausted).toContain("budget.exhausted");
  expect(policyCalls).toBe(0);

  const order: string[] = [];
  const checks: Array<{ state: unknown; decision: unknown; config: unknown }> = [];
  const rejected: Array<Record<string, unknown>> = [];
  await settleTurn({
    view: settleView(),
    turnId: TURN,
    result: { kind: "decision", name: "dispatch", decision: { tool: "dispatch", args: { objective: "fix the off-by-one", scope_globs: ["src/**"] } }, usage: { input_tokens: 3, output_tokens: 1 } },
    policyConfig: { schema_ok: true },
    step(state: unknown, event: { type?: string }) {
      order.push(`step:${event.type ?? ""}`);
      if (event.type === "policy.rejected") {
        return {
          state,
          effects: [{ kind: "enqueue", command: { kind: "start_worker", task_id: TASK, idem_key: "start:1" } }],
        };
      }
      if (event.type === "agent.decision") return { state: charged, effects: [] };
      return { state, effects: [] };
    },
    policy: {
      check(state: unknown, decision: unknown, config: unknown) {
        checks.push({ state, decision, config });
        order.push("policy");
        return { allow: false, rule: "budget", detail: "tokens_exhausted", overreach: false, count: 2 };
      },
    },
    store: {
      withGoalTx(_goalId: string, run: (tx: {
        append(event: { type: string }): { id: string };
        enqueue(command: { kind: string }): void;
        writeProjection(projection: unknown, source: string): void;
        writeCursor(cursor: number): void;
      }) => void) {
        order.push("tx");
        let seq = 0;
        run({
          append(event) {
            order.push(`append:${event.type}`);
            if (event.type === "policy.rejected") rejected.push(event);
            seq += 1;
            return { id: DECISION, goal_seq: seq };
          },
          enqueue(command) {
            order.push(`enqueue:${command.kind}`);
          },
          writeProjection(_projection, source) {
            order.push(`projection:${source}`);
          },
          writeCursor(cursor: number) {
            order.push(`cursor:${cursor}`);
          },
        });
      },
    },
  });
  expect(checks).toEqual([
    { state: charged, decision: { tool: "dispatch", args: { objective: "fix the off-by-one", scope_globs: ["src/**"] } }, config: { schema_ok: true } },
  ]);
  expect(rejected[0]).toMatchObject({
    type: "policy.rejected",
    rule: "budget",
    detail: "tokens_exhausted",
    overreach: false,
    rejections_in_phase: 2,
  });
  expect(order).toEqual([
    "tx",
    "append:agent.decision",
    "step:agent.decision",
    "policy",
    "append:policy.rejected",
    "step:policy.rejected",
    "enqueue:start_worker",
    "projection:normal",
    "cursor:2",
  ]);

  const rolled: string[] = [];
  let outboxCode = "";
  try {
    await settleTurn({
      view: settleView(),
      turnId: TURN,
      result: { kind: "decision", name: "dispatch", decision: { tool: "dispatch", args: { objective: "fix the off-by-one", scope_globs: ["src/**"] } }, usage: { input_tokens: 1, output_tokens: 1 } },
      step(state: unknown, event: { type?: string }) {
        if (event.type === "policy.rejected") {
          return { state, effects: [{ kind: "enqueue", command: { kind: "start_worker", task_id: TASK, idem_key: "start:1" } }] };
        }
        return { state: charged, effects: [] };
      },
      policy: {
        check() {
          return { allow: false, rule: "budget", detail: "tokens_exhausted", overreach: false, count: 2 };
        },
      },
      store: {
        withGoalTx(_goalId: string, run: (tx: {
          append(event: { type: string }): { id: string };
          enqueue(): void;
          writeCursor(): void;
        }) => void) {
          run({
            append() {
              return { id: DECISION };
            },
            enqueue() {
              throw Object.assign(new Error("outbox down"), { code: "OutboxRejected" });
            },
            writeCursor() {
              rolled.push("cursor");
            },
          });
        },
      },
    });
  } catch (error) {
    outboxCode = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : "throw";
  }
  expect(outboxCode).toBe("OutboxRejected");
  expect(rolled).toEqual([]);
});

it("drops a decision when the transaction lease or open turn disagrees with the caller", async () => {
  const settleTurn = await importOrFail("src/orchestration/application/turn.ts", "settleTurn");
  const appended: string[] = [];
  const logs: string[] = [];
  const run = async (openTurn: string | null, state: { lease_valid: boolean; open_turn_id: string | null }) => {
    appended.length = 0;
    logs.length = 0;
    await settleTurn({
      view: settleView(openTurn),
      turnId: TURN,
      result: { kind: "decision", name: "dispatch", decision: { tool: "dispatch", args: { objective: "fix the off-by-one", scope_globs: ["src/**"] } }, usage: { input_tokens: 1, output_tokens: 1 } },
      store: {
        log(line: string) {
          logs.push(line);
        },
        withGoalTx(_goalId: string, task: (tx: {
          append(event: { type: string }): { id: string };
          readState(): { lease_valid: boolean; open_turn_id: string | null };
        }) => void) {
          task({
            readState() {
              return state;
            },
            append(event) {
              appended.push(event.type);
              return { id: DECISION };
            },
          });
        },
      },
    });
  };
  await run(null, { lease_valid: true, open_turn_id: TURN });
  expect(appended).toContain("agent.decision");
  await run(TURN, { lease_valid: false, open_turn_id: TURN });
  expect(appended).toEqual([]);
  expect(logs).toContain("turn.result_dropped{reason: lease}");
});

it("fires settle timers from the transaction port with generation and an idempotency key", async () => {
  const settleTurn = await importOrFail("src/orchestration/application/turn.ts", "settleTurn");
  const marks: Array<{ key: string; generation: number | undefined }> = [];
  const fired: Array<{ idem_key?: string }> = [];
  let storeReads = 0;
  await settleTurn({
    view: settleView(),
    turnId: TURN,
    result: { kind: "failed", failure: "llm_unavailable", detail: "circuit_open", usage: { input_tokens: 1, output_tokens: 0 } },
    step() {
      return { terminal: false };
    },
    store: {
      dueTimers() {
        storeReads += 1;
        return [{ key: "store:only", purpose: "turn_timeout", ref: TURN, generation: 1 }];
      },
      withGoalTx(_goalId: string, run: (tx: {
        dueTimers(): Array<{ key: string; purpose: string; ref: string; generation: number }>;
        markTimerFired(key: string, generation?: number): void;
        append(event: { type: string; idem_key?: string }): void;
        cancelTimer(key: string): void;
      }) => void) {
        run({
          dueTimers() {
            return [{ key: "turn:T", purpose: "turn_timeout", ref: TURN, generation: 4 }];
          },
          markTimerFired(key, generation) {
            marks.push({ key, generation });
          },
          append(event) {
            if (event.type === "timer.fired") fired.push(event);
          },
          cancelTimer() {},
        });
      },
    },
  });
  expect(storeReads).toBe(0);
  expect(marks).toEqual([{ key: "turn:T", generation: 4 }]);
  expect(fired[0]?.idem_key).toBe("timer:turn:T:4:timer.fired");

  let missingPort = "";
  try {
    await settleTurn({
      view: settleView(),
      turnId: TURN,
      result: { kind: "failed", failure: "llm_unavailable", detail: "circuit_open", usage: { input_tokens: 1, output_tokens: 0 } },
      store: {
        dueTimers() {
          return [{ key: "turn:T", purpose: "turn_timeout", ref: TURN, generation: 1 }];
        },
        withGoalTx(_goalId: string, run: (tx: { append(event: { type: string }): void }) => void) {
          run({
            append() {},
          });
        },
      },
    });
  } catch (error) {
    missingPort = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : "throw";
  }
  expect(missingPort).toBe("TxPortRequired");
});
