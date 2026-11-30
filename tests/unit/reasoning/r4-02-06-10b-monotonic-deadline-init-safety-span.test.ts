import {
  mkdtempSync,
  rmSync,
  writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach,
  describe,
  expect,
  it } from "vitest";
import {
  BreakerRegistry,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type Logger,
  type MonotonicClock,
  type Telemetry,
  type TurnEvent,
  type TurnRequest,
  } from "../../../src/reasoning/index.js";
import { createPiAgentRuntime,
  createScriptedAgentRuntime,
} from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5D01";
const TURN_2 = "turn_01ARZ3NDEKTSV4RRFFQ69G5D02";
const TURN_3 = "turn_01ARZ3NDEKTSV4RRFFQ69G5D03";
const TURN_4 = "turn_01ARZ3NDEKTSV4RRFFQ69G5D04";
const TURN_5 = "turn_01ARZ3NDEKTSV4RRFFQ69G5D05";
const TURN_6 = "turn_01ARZ3NDEKTSV4RRFFQ69G5D06";
const TURN_7 = "turn_01ARZ3NDEKTSV4RRFFQ69G5D07";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "c5-r4-b2-"));
  tempDirs.push(d);
  return d;
}

function makeLogger(): Logger {
  const logger: Logger = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    child() {
      return logger;
    },
    flush: async () => {},
  };
  return logger;
}

function makeGoalView(): GoalView {
  return {
    async getGoal() {
      return {
        goal_id: GOAL_A,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "fixture",
        state: "classify",
        objective: "fix",
        allowed_scope: ["src/**"],
        evidence: [],
        budget: { max_tokens: 100000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
        spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
      };
    },
    async listTasks() {
      return [];
    },
    async getTaskResult() {
      return null;
    },
    async readPointer() {
      return null;
    },
    async readEvent() {
      return null;
    },
    async listEvents() {
      return [];
    },
  };
}

function makeTurnReq(overrides: Partial<TurnRequest> = {}): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user: "USR",
  };
  return {
    goal_id: GOAL_A,
    turn_id: TURN_1,
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["classify", "stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 2000,
    ...overrides,
  };
}

describe("R4-02 (A1-#2/A2-C1): direct monotonic clock deadline checks before count, stream, onEvent, and decision return", () => {
  it("blocks count when count span callback advances monotonic clock past 2000ms deadline (2100ms)", async () => {
    let now = 0;
    const clock: MonotonicClock = { now: () => now };
    let countCalls = 0;
    let streamCalls = 0;

    const telemetry: Telemetry = {
      startSpan(name) {
        if (name === "reasoning.count_tokens") {
          now = 2100; // Cross 2000ms deadline synchronously before timer fires
        }
        return { setAttr() {}, recordError() {}, end() {} };
      },
      counter: () => ({ inc() {} }),
      histogram: () => ({ observe() {} }),
      flush: async () => {},
    };

    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r4-02-count",
      model: "claude",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        countCalls += 1;
        return { ok: true, input_tokens: 50 };
      },
      async stream() {
        streamCalls += 1;
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "c1", name: "classify", raw_arguments: { size: "small", reason: "late" } }],
          usage: { input_tokens: 50, output_tokens: 5 },
          stop_reason: "tool_use",
        };
      },
    };

    const rt = createPiAgentRuntime({
      provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      telemetry,
      clock,
    });

    const res = await rt.runTurn(makeTurnReq({ turn_id: TURN_1, deadline_ms: 2000 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt.dispose();

    expect(res).toEqual({
      kind: "aborted",
      abort_reason: "turn_timeout",
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    expect(countCalls).toBe(0);
    expect(streamCalls).toBe(0);
  });

  it("blocks completion when attempt span callback advances monotonic clock past 2000ms deadline (2100ms)", async () => {
    let now = 0;
    const clock: MonotonicClock = { now: () => now };
    let streamCalls = 0;

    const telemetry: Telemetry = {
      startSpan(name) {
        if (name === "reasoning.attempt") {
          now = 2100; // Cross deadline right after startSpan, before timer fires
        }
        return { setAttr() {}, recordError() {}, end() {} };
      },
      counter: () => ({ inc() {} }),
      histogram: () => ({ observe() {} }),
      flush: async () => {},
    };

    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r4-02-attempt",
      model: "claude",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        return { ok: true, input_tokens: 50 };
      },
      async stream() {
        streamCalls += 1;
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "c1", name: "classify", raw_arguments: { size: "small", reason: "late" } }],
          usage: { input_tokens: 50, output_tokens: 5 },
          stop_reason: "tool_use",
        };
      },
    };

    const rt = createPiAgentRuntime({
      provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      telemetry,
      clock,
    });

    const res = await rt.runTurn(makeTurnReq({ turn_id: TURN_2, deadline_ms: 2000 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt.dispose();

    expect(res).toEqual({
      kind: "aborted",
      abort_reason: "turn_timeout",
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    expect(streamCalls).toBe(0);
  });

  it("blocks subsequent onEvent delivery and decision return when clock crosses 2000ms deadline during event callback or stream return", async () => {
    // Subcase A: clock crosses deadline inside first onEvent -> second onEvent must NOT run AND result must be aborted(turn_timeout)
    let nowA = 0;
    const clockA: MonotonicClock = { now: () => nowA };
    const deliveredA: TurnEvent[] = [];

    const providerA: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r4-02-event-a",
      model: "claude",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        return { ok: true, input_tokens: 50 };
      },
      async stream() {
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "c1", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
          usage: { input_tokens: 50, output_tokens: 5 },
          stop_reason: "tool_use",
        };
      },
    };

    const rtA = createPiAgentRuntime({
      provider: providerA,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clockA),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      clock: clockA,
    });

    const resA = await rtA.runTurn(makeTurnReq({ turn_id: TURN_3, deadline_ms: 2000 }), {
      signal: new AbortController().signal,
      onEvent: async (ev) => {
        deliveredA.push(ev);
        nowA = 2100; // Cross deadline synchronously inside first onEvent (tool_called)
      },
    });
    await rtA.dispose();

    expect(deliveredA).toHaveLength(1);
    expect(deliveredA[0]!.kind).toBe("tool_called");
    expect(resA).toEqual({
      kind: "aborted",
      abort_reason: "turn_timeout",
      usage: { input_tokens: 50, output_tokens: 5 },
    });

    // Subcase B: clock crosses deadline inside the LAST onEvent (tool_returned) -> MUST still abort(turn_timeout), NOT return decision!
    let nowB = 0;
    const clockB: MonotonicClock = { now: () => nowB };
    const deliveredB: TurnEvent[] = [];
    const rtB = createPiAgentRuntime({
      provider: providerA,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clockB),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      clock: clockB,
    });
    const resB = await rtB.runTurn(makeTurnReq({ turn_id: TURN_4, deadline_ms: 2000 }), {
      signal: new AbortController().signal,
      onEvent: async (ev) => {
        deliveredB.push(ev);
        if (ev.kind === "tool_returned") {
          nowB = 2100; // Cross deadline during the final event callback
        }
      },
    });
    await rtB.dispose();

    expect(deliveredB.map((e) => e.kind)).toEqual(["tool_called", "tool_returned"]);
    expect(resB).toEqual({
      kind: "aborted",
      abort_reason: "turn_timeout",
      usage: { input_tokens: 50, output_tokens: 5 },
    });
  });
});

describe("R4-06 (A1-#6): enter try/catch/finally immediately after claimActiveTurnId in pi and scripted", () => {
  it("contains one-shot clock.now() init throw in both pi and scripted runtimes and releases turn_id for retry", async () => {
    // 1. pi runtime
    let piClockCalls = 0;
    const flakyPiClock: MonotonicClock = {
      now() {
        piClockCalls += 1;
        if (piClockCalls === 1) {
          throw new Error("transient monotonic clock glitch");
        }
        return 1000;
      },
    };
    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r4-06-pi",
      model: "claude",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        return { ok: true, input_tokens: 40 };
      },
      async stream() {
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "c1", name: "classify", raw_arguments: { size: "small", reason: "retried" } }],
          usage: { input_tokens: 40, output_tokens: 5 },
          stop_reason: "tool_use",
        };
      },
    };
    const piRt = createPiAgentRuntime({
      provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(flakyPiClock),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      clock: flakyPiClock,
    });

    const piFirst = await piRt.runTurn(makeTurnReq({ turn_id: TURN_5 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(piFirst).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "adapter_internal_error",
      invalid_args_preview: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    });

    // Retrying with the EXACT same turn_id MUST succeed (not aborted/shutdown)!
    const piSecond = await piRt.runTurn(makeTurnReq({ turn_id: TURN_5 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(piSecond).toMatchObject({
      kind: "decision",
      decision: { tool: "classify", args: { size: "small", reason: "retried" } },
    });
    await piRt.dispose();

    // 2. scripted runtime
    const dir = makeTempDir();
    const scriptPath = join(dir, "s.json");
    writeFileSync(
      scriptPath,
      JSON.stringify({
        script_version: 1,
        phases: {
          classify: [
            { steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "scripted-ok" } }] }] },
          ],
        },
      }),
    );

    let scrClockCalls = 0;
    const flakyScrClock: MonotonicClock = {
      now() {
        scrClockCalls += 1;
        if (scrClockCalls === 1) {
          throw new Error("transient scripted clock glitch");
        }
        return 1000;
      },
    };
    const scr = createScriptedAgentRuntime({
      script_path: scriptPath,
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        targetOf: async () => ({ origin: "fixture", fixture: "fix-math", scenario: "s1" }),
      },
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(flakyScrClock),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      clock: flakyScrClock,
    });
    await scr.start();

    const scrFirst = await scr.runtime.runTurn(makeTurnReq({ turn_id: TURN_6 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(scrFirst).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "adapter_internal_error",
      invalid_args_preview: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    });

    const scrSecond = await scr.runtime.runTurn(makeTurnReq({ turn_id: TURN_6 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(scrSecond).toMatchObject({
      kind: "decision",
      decision: { tool: "classify", args: { size: "small", reason: "scripted-ok" } },
    });
    await scr.dispose();
  });
});

describe("R4-10b (A2-Imp2): record request_attempts and logical_steps live at send boundary on turn span", () => {
  it("reports request_attempts=1 and logical_steps=1 alongside pre-charged tokens when aborted in-flight", async () => {
    const turnSpanAttrs: Record<string, unknown> = {};
    const telemetry: Telemetry = {
      startSpan(name) {
        return {
          setAttr(k, v) {
            if (name === "reasoning.turn") {
              turnSpanAttrs[k] = v;
            }
          },
          recordError() {},
          end() {},
        };
      },
      counter: () => ({ inc() {} }),
      histogram: () => ({ observe() {} }),
      flush: async () => {},
    };

    const ac = new AbortController();
    let streamEntered = false;
    const hangingProvider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r4-10b-span",
      model: "claude",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        return { ok: true, input_tokens: 50 };
      },
      async stream() {
        streamEntered = true;
        // Abort immediately while stream is in-flight (ignoring signal to exercise outer raceAbort)
        queueMicrotask(() => ac.abort("kill"));
        return await new Promise(() => {});
      },
    };

    const rt = createPiAgentRuntime({
      provider: hangingProvider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      telemetry,
    });

    const res = await rt.runTurn(makeTurnReq({ turn_id: TURN_7, deadline_ms: 10000 }), {
      signal: ac.signal,
      onEvent: async () => {},
    });
    await rt.dispose();

    expect(streamEntered).toBe(true);
    expect(res).toEqual({
      kind: "aborted",
      abort_reason: "kill",
      usage: { input_tokens: 562, output_tokens: 2048 },
    });
    expect(turnSpanAttrs["input_tokens"]).toBe(562);
    expect(turnSpanAttrs["output_tokens"]).toBe(2048);
    expect(turnSpanAttrs["request_attempts"]).toBe(1);
    expect(turnSpanAttrs["logical_steps"]).toBe(1);
  });
});
