import {
  mkdtempSync,
  rmSync,
  writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach,
  describe,
  expect,
  it,
  vi } from "vitest";
import {
  BreakerRegistry,
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type Logger,
  type MonotonicClock,
  type Telemetry,
  type TurnRequest,
  } from "../../../src/reasoning/index.js";
import { attachScriptedObserver,
  createPiAgentRuntime,
  setTestSleep,
  createScriptedAgentRuntime,
} from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";

function turnId(n: number): string {
  return `turn_01ARZ3NDEKTSV4RRFFQ69G6${String(n).padStart(2, "0")}`;
}

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "c5-r6-b2-"));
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
    async getGoal(goal_id) {
      return {
        goal_id,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "fixture",
        state: "classify",
        objective: "fix bug",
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

function makeTurnReq(n: number, overrides: Partial<TurnRequest> = {}): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user: "USR",
  };
  return {
    goal_id: GOAL_A,
    turn_id: turnId(n),
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["classify", "stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 30000,
    ...overrides,
  };
}

function openaiSuccessSse(inputTokens: number, outputTokens: number): string {
  const argsJson = JSON.stringify({ size: "small", reason: "ok" });
  const item = { type: "function_call", id: "fc_1", call_id: "call_1", name: "classify", arguments: argsJson };
  return [
    `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\n\n`,
    `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: "fc_1", output_index: 0, arguments: argsJson })}\n\n`,
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1", status: "completed", output: [item], usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens } } })}\n\n`,
  ].join("");
}

describe("R6-03 (A1-#3/A2-C2): enforce minNeeded (1000ms first attempt / 5000ms retry) right before wire transmission", () => {
  it("blocks first completion when remaining drops to 500ms (or 999ms) during SDK serialization with 0 sends and 0/0 usage", async () => {
    vi.stubEnv("NODE_ENV", "test");

    for (const remainingAtSend of [500, 999]) {
      let nowMs = 1000;
      const clock: MonotonicClock = { now: () => nowMs };
      const deadlineMs = 2000; // deadlineAt = 3000
      let countCalls = 0;
      let streamCalls = 0;

      const fakeFetch: typeof globalThis.fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/input_tokens")) {
          countCalls += 1;
          return new Response(JSON.stringify({ input_tokens: 50 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        streamCalls += 1;
        return new Response(openaiSuccessSse(50, 6), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      };

      const created = LLMProviderFactory.create("openai", {
        model: "gpt-test",
        base_url: "http://127.0.0.1:19950",
        fetch: fakeFetch,
      });
      await created.start();

      const telemetry: Telemetry = {
        startSpan(name) {
          if (name === "reasoning.attempt") {
            // Advance clock AFTER request-wrapper postSpanRem check, DURING SDK payload prep!
            queueMicrotask(() => {
              nowMs = 1000 + deadlineMs - remainingAtSend;
            });
          }
          return { setAttr() {}, end() {} };
        },
      };

      const rt = createPiAgentRuntime({
        provider: created.provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(clock),
        clock,
        telemetry,
        secrets: {
          get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-test-123456" : undefined),
          allValues: () => ["sk-oai-test-123456"],
        },
        logger: makeLogger(),
      });

      const res = await rt.runTurn({
        ...makeTurnReq(remainingAtSend === 500 ? 1 : 2, { deadline_ms: deadlineMs }),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await created.dispose();

      expect(countCalls).toBe(1);
      expect(streamCalls).toBe(0);
      expect(res).toEqual({
        kind: "aborted",
        abort_reason: "turn_timeout",
        usage: { input_tokens: 0, output_tokens: 0 },
      });
    }
  });

  it("blocks retry attempt #2 when remaining drops to 4999ms during SDK serialization without sending retry or charging retry reserve", async () => {
    vi.stubEnv("NODE_ENV", "test");

    let nowMs = 1000;
    const clock: MonotonicClock = { now: () => nowMs };
    const deadlineMs = 10_000; // deadlineAt = 11_000
    let countCalls = 0;
    let streamCalls = 0;

    const fakeFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/input_tokens")) {
        countCalls += 1;
        return new Response(JSON.stringify({ input_tokens: 50 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      streamCalls += 1;
      if (streamCalls === 1) {
        return new Response(JSON.stringify({ error: { message: "temp 503" } }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(openaiSuccessSse(50, 6), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const created = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://127.0.0.1:19951",
      fetch: fakeFetch,
    });
    await created.start();

    let attemptSpans = 0;
    const telemetry: Telemetry = {
      startSpan(name) {
        if (name === "reasoning.attempt") {
          attemptSpans += 1;
          if (attemptSpans === 2) {
            // Remaining drops to 4999ms (< 5000ms retry threshold) DURING retry #2 SDK serialization!
            queueMicrotask(() => {
              nowMs = 11_000 - 4999;
            });
          }
        }
        return { setAttr() {}, end() {} };
      },
    };

    const rt = createPiAgentRuntime({
      provider: created.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock),
      clock,
      telemetry,
      secrets: {
        get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-test-123456" : undefined),
        allValues: () => ["sk-oai-test-123456"],
      },
      logger: makeLogger(),
    });
    setTestSleep(rt, async () => {});

    const res = await rt.runTurn({
      ...makeTurnReq(3, { deadline_ms: deadlineMs }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt.dispose();
    await created.dispose();

    expect(countCalls).toBe(1);
    expect(streamCalls).toBe(1);
    expect(res).toEqual({
      kind: "aborted",
      abort_reason: "turn_timeout",
      // Preserves attempt 1's 503 conservative input reserve (562/0) and refunds unsent retry #2's reserve!
      usage: { input_tokens: 562, output_tokens: 0 },
    });
  });
});

describe("R6-04 (A2-C3): distinguish turn-deadline-clamped in-flight timeout vs standalone per-attempt timeout", () => {
  it("maps turn-deadline-clamped in-flight timeout to aborted(turn_timeout) without tripping breaker, while standalone per-attempt timeout maps to failed(llm_unavailable, retries_exhausted) and counts on breaker", async () => {
    const dir = makeTempDir();
    const slowScriptPath = join(dir, "slow-reply.json");
    writeFileSync(
      slowScriptPath,
      JSON.stringify({
        script_version: 1,
        phases: {
          classify: [
            {
              steps: [
                {
                  attempts: [
                    {
                      delay_ms: 5000,
                      tool_calls: [{ name: "classify", arguments: { size: "small", reason: "too slow" } }],
                      usage: { input: 50, output: 6 },
                    },
                  ],
                },
              ],
            },
          ],
        },
      }),
    );

    const key = { providerId: "scripted", hostKey: "scripted" };

    // 1. C5-TURN-04a [deadline-in-flight]: 1200ms turn budget with deterministic injected clock,
    //    30000ms attempt_timeout_ms, 5000ms slow reply -> attemptTimeoutMs is clamped to 700ms
    //    (< 30000ms) and fires well before the 1200ms turn timer without CPU-load startup jitter.
    const clampedClock: MonotonicClock = { now: () => 10_000 };
    const breakersClamped = new BreakerRegistry(clampedClock);
    // Seed 4 prior failures so if clamped timeout wrongly counted as failure #5, breaker would immediately OPEN!
    for (let i = 0; i < 4; i += 1) {
      const slot = breakersClamped.tryClaimSendSlot(key);
      if (slot.ok) breakersClamped.recordFailure(key, slot, "http_5xx");
    }

    const rtClamped = createScriptedAgentRuntime({
      script_path: slowScriptPath,
      attempt_timeout_ms: 30_000,
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        targetOf: async () => ({ origin: "fixture", fixture: "fix-math", scenario: "s1" }),
      },
      goalView: makeGoalView(),
      breakers: breakersClamped,
      clock: clampedClock,
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      sleep: async () => {},
    });
    await rtClamped.start();

    let clampedStreams = 0;
    attachScriptedObserver(rtClamped.runtime, {
      onStream() {
        clampedStreams += 1;
      },
    });

    const resClamped = await rtClamped.runtime.runTurn({
      ...makeTurnReq(11, { deadline_ms: 1200 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rtClamped.dispose();

    expect(clampedStreams).toBe(1);
    expect(resClamped.kind).toBe("aborted");
    if (resClamped.kind === "aborted") {
      expect(resClamped.abort_reason).toBe("turn_timeout");
      expect(resClamped.usage.input_tokens).toBeGreaterThan(0);
      expect(resClamped.usage.output_tokens).toBe(2048);
    }
    // Must NOT have tripped the breaker!
    expect(breakersClamped.getState(key)).toBe("closed");

    // 2. C5-LLM-01a [timeout-no-retry]: 60000ms turn budget, 120ms standalone attempt_timeout_ms, 5000ms slow reply
    //    -> attemptTimeoutMs === clampedAttemptCap (120ms), NOT clamped by turn deadline!
    const breakersStandalone = new BreakerRegistry();
    for (let i = 0; i < 4; i += 1) {
      const slot = breakersStandalone.tryClaimSendSlot(key);
      if (slot.ok) breakersStandalone.recordFailure(key, slot, "http_5xx");
    }

    const rtStandalone = createScriptedAgentRuntime({
      script_path: slowScriptPath,
      attempt_timeout_ms: 120,
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        targetOf: async () => ({ origin: "fixture", fixture: "fix-math", scenario: "s1" }),
      },
      goalView: makeGoalView(),
      breakers: breakersStandalone,
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      sleep: async () => {},
    });
    await rtStandalone.start();

    let standaloneStreams = 0;
    attachScriptedObserver(rtStandalone.runtime, {
      onStream() {
        standaloneStreams += 1;
      },
    });

    const resStandalone = await rtStandalone.runtime.runTurn({
      ...makeTurnReq(12, { deadline_ms: 60_000 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rtStandalone.dispose();

    expect(standaloneStreams).toBe(1);
    expect(resStandalone.kind).toBe("failed");
    if (resStandalone.kind === "failed") {
      expect(resStandalone.failure).toBe("llm_unavailable");
      expect(resStandalone.detail).toBe("retries_exhausted");
      expect(resStandalone.usage.input_tokens).toBeGreaterThan(0);
      expect(resStandalone.usage.output_tokens).toBe(2048);
    }
    // Standalone supplier timeout MUST count as failure #5 and open the breaker!
    expect(breakersStandalone.getState(key)).toBe("open");
  });
});

describe("R6-07 (A1-Imp2): exclude pre_send_connection from sent request_attempts and logical_steps while keeping retry cap bounded", () => {
  it("reports only actually sent attempts on turnSpan after pre_send_connection retries and bounds all-connect-fail to 4 tries with 0 sent attempts", async () => {
    // 1. Two pre_send_connection failures followed by a real sent success -> request_attempts === 1, logical_steps === 1
    let callIdx = 0;
    const provRecover: LLMProvider = {
      providerId: "p-psc-1",
      hostKey: "h-psc-1",
      model: "m-test",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 0,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        return { ok: true, input_tokens: 50 };
      },
      async stream() {
        callIdx += 1;
        if (callIdx <= 2) {
          return { ok: false, error_kind: "pre_send_connection" };
        }
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "c1", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
          usage: { input_tokens: 50, output_tokens: 6 },
          stop_reason: "tool_use",
        };
      },
    };

    const spanAttrs1: Record<string, unknown> = {};
    const rt1 = createPiAgentRuntime({
      provider: provRecover,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      telemetry: {
        startSpan(name) {
          return {
            setAttr(k, v) {
              if (name === "reasoning.turn") spanAttrs1[k] = v;
            },
            end() {},
          };
        },
      },
    });
    setTestSleep(rt1, async () => {});

    const res1 = await rt1.runTurn({
      ...makeTurnReq(21),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt1.dispose();

    expect(callIdx).toBe(3);
    expect(res1).toEqual({
      kind: "decision",
      decision: { tool: "classify", args: { size: "small", reason: "ok" } },
      prompt_version: "p1",
      usage: { input_tokens: 50, output_tokens: 6 },
    });
    expect(spanAttrs1["request_attempts"]).toBe(1);
    expect(spanAttrs1["logical_steps"]).toBe(1);

    // 2. All pre_send_connection failures -> capped at 4 tries, 0 sent request_attempts, 0 logical_steps, 0/0 usage
    let allFailCalls = 0;
    const provAllFail: LLMProvider = {
      ...provRecover,
      providerId: "p-psc-2",
      hostKey: "h-psc-2",
      async stream() {
        allFailCalls += 1;
        return { ok: false, error_kind: "pre_send_connection" };
      },
    };
    const spanAttrs2: Record<string, unknown> = {};
    const rt2 = createPiAgentRuntime({
      provider: provAllFail,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      telemetry: {
        startSpan(name) {
          return {
            setAttr(k, v) {
              if (name === "reasoning.turn") spanAttrs2[k] = v;
            },
            end() {},
          };
        },
      },
    });
    setTestSleep(rt2, async () => {});

    const res2 = await rt2.runTurn({
      ...makeTurnReq(22),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt2.dispose();

    expect(allFailCalls).toBe(4);
    expect(res2).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "retries_exhausted",
      invalid_args_preview: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    expect(spanAttrs2["request_attempts"]).toBe(0);
    expect(spanAttrs2["logical_steps"]).toBe(0);
  });
});
