import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BreakerRegistry,
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type LLMStreamResult,
  type Logger,
  type MonotonicClock,
  type Telemetry,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import { createPiAgentRuntime } from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";

function turnId(n: number): string {
  return `turn_01ARZ3NDEKTSV4RRFFQ69G5F${String(n).padStart(2, "0")}`;
}

afterEach(() => {
  vi.unstubAllEnvs();
});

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

describe("R5-03 (A1-#3): invalid usage / adapter_internal_error never increments shared breaker and releases half-open probe", () => {
  it("keeps shared breaker closed across 5 consecutive invalid-usage responses so 6th turn sends and succeeds", async () => {
    let nowMs = 1000;
    const clock: MonotonicClock = { now: () => nowMs };
    const breakers = new BreakerRegistry(clock);

    let countCalls = 0;
    let streamCalls = 0;
    const scriptOutcomes: LLMStreamResult[] = [
      {
        ok: true,
        text: "",
        tool_calls: [{ id: "c1", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
        usage: { input_tokens: 50, output_tokens: 0 },
        usage_present: false,
        stop_reason: "tool_use",
      },
      { ok: false, error_kind: "invalid_usage", http_status: 200 },
      {
        ok: true,
        text: "",
        tool_calls: [{ id: "c3", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
        usage: { input_tokens: -5, output_tokens: 4 },
        stop_reason: "tool_use",
      },
      { ok: false, error_kind: "invalid_usage", http_status: 200 },
      {
        ok: true,
        text: "",
        tool_calls: [{ id: "c5", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
        usage: { input_tokens: 50, output_tokens: 0 },
        usage_present: false,
        stop_reason: "tool_use",
      },
      {
        ok: true,
        text: "",
        tool_calls: [{ id: "c6", name: "classify", raw_arguments: { size: "small", reason: "recovered" } }],
        usage: { input_tokens: 50, output_tokens: 6 },
        stop_reason: "tool_use",
      },
    ];

    const provider: LLMProvider = {
      providerId: "p-invalid-usage",
      hostKey: "h-invalid-usage",
      model: "m-test",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 0,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        countCalls += 1;
        return { ok: true, input_tokens: 50 };
      },
      async stream() {
        const next = scriptOutcomes[streamCalls]!;
        streamCalls += 1;
        return next;
      },
    };

    const rt = createPiAgentRuntime({
      provider,
      goalView: makeGoalView(),
      breakers,
      clock,
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });

    for (let i = 1; i <= 5; i += 1) {
      const res = await rt.runTurn({
        ...makeTurnReq(i),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "adapter_internal_error",
        invalid_args_preview: null,
        usage: { input_tokens: 562, output_tokens: 2048 },
      });
    }

    expect(breakers.getState({ providerId: "p-invalid-usage", hostKey: "h-invalid-usage" })).toBe("closed");

    const res6 = await rt.runTurn({
      ...makeTurnReq(6),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt.dispose();

    expect(countCalls).toBe(6);
    expect(streamCalls).toBe(6);
    expect(res6).toEqual({
      kind: "decision",
      decision: { tool: "classify", args: { size: "small", reason: "recovered" } },
      prompt_version: "p1",
      usage: { input_tokens: 50, output_tokens: 6 },
    });
  });

  it("releases half-open probe slot cleanly when probe returns invalid_usage so the very next turn can probe and close the breaker", async () => {
    let nowMs = 1000;
    const clock: MonotonicClock = { now: () => nowMs };
    const breakers = new BreakerRegistry(clock, 30_000);
    const key = { providerId: "p-probe-iu", hostKey: "h-probe-iu" };

    // Trip breaker open with 5 genuine http_5xx failures.
    for (let i = 0; i < 5; i += 1) {
      const slot = breakers.tryClaimSendSlot(key, nowMs);
      expect(slot.ok).toBe(true);
      if (slot.ok) breakers.recordFailure(key, slot, "http_5xx", nowMs);
    }
    expect(breakers.getState(key)).toBe("open");

    // Advance past 30s open window so next attempt claims the single half-open probe slot.
    nowMs += 31_000;

    let callNum = 0;
    const provider: LLMProvider = {
      providerId: key.providerId,
      hostKey: key.hostKey,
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
        callNum += 1;
        if (callNum === 1) {
          return { ok: false, error_kind: "invalid_usage", http_status: 200 };
        }
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "c2", name: "classify", raw_arguments: { size: "small", reason: "probe-ok" } }],
          usage: { input_tokens: 50, output_tokens: 7 },
          stop_reason: "tool_use",
        };
      },
    };

    const rt = createPiAgentRuntime({
      provider,
      goalView: makeGoalView(),
      breakers,
      clock,
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });

    // Probe 1 receives invalid_usage -> conservative pre-charge + adapter_internal_error, slot released (NOT re-opened for 30s!).
    const probeRes1 = await rt.runTurn({
      ...makeTurnReq(11),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(probeRes1).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "adapter_internal_error",
      invalid_args_preview: null,
      usage: { input_tokens: 562, output_tokens: 2048 },
    });

    // 1ms later (still well under 30s!) Probe 2 MUST NOT be short-circuited by circuit_open; it must succeed and close breaker.
    nowMs += 1;
    const probeRes2 = await rt.runTurn({
      ...makeTurnReq(12),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt.dispose();

    expect(callNum).toBe(2);
    expect(probeRes2).toEqual({
      kind: "decision",
      decision: { tool: "classify", args: { size: "small", reason: "probe-ok" } },
      prompt_version: "p1",
      usage: { input_tokens: 50, output_tokens: 7 },
    });
    expect(breakers.getState(key)).toBe("closed");
  });
});

describe("R5-04 (A2-C2): final pre-send monotonic deadlineAtMs gate inside wrapGuardedFetch after SDK serialization", () => {
  it("blocks countInputTokens and stream with 0 HTTP sends and 0/0 usage when monotonic clock expires during SDK body construction", async () => {
    vi.stubEnv("NODE_ENV", "test");

    // 1. Expire monotonic clock AFTER request-wrapper post-span check, DURING countInputTokens capturePiWireBody()
    let nowCount = 1000;
    const countClock: MonotonicClock = { now: () => nowCount };
    let countHttpCalls = 0;
    let streamHttpCalls1 = 0;

    const countFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/input_tokens")) {
        countHttpCalls += 1;
        return new Response(JSON.stringify({ input_tokens: 50 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      streamHttpCalls1 += 1;
      return new Response(openaiSuccessSse(50, 6), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const p1 = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://127.0.0.1:19999",
      fetch: countFetch,
    });
    await p1.start();

    const telemetryCountExpire: Telemetry = {
      startSpan(name) {
        if (name === "reasoning.count_tokens") {
          // Fires during async capturePiWireBody() AFTER request-wrapper already passed postSpanCountRem!
          queueMicrotask(() => {
            nowCount = 3500;
          });
        }
        return { setAttr() {}, end() {} };
      },
    };
    const rt1 = createPiAgentRuntime({
      provider: p1.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(countClock),
      clock: countClock,
      telemetry: telemetryCountExpire,
      secrets: { get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-test-123456" : undefined), allValues: () => ["sk-oai-test-123456"] },
      logger: makeLogger(),
    });
    const resCountExpired = await rt1.runTurn({
      ...makeTurnReq(21, { deadline_ms: 2000 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt1.dispose();
    await p1.dispose();

    expect(countHttpCalls).toBe(0);
    expect(streamHttpCalls1).toBe(0);
    expect(resCountExpired).toEqual({
      kind: "aborted",
      abort_reason: "turn_timeout",
      usage: { input_tokens: 0, output_tokens: 0 },
    });

    // 2. Expire monotonic clock AFTER request-wrapper post-span check, DURING stream() SDK serialization before baseFetch
    let nowStream = 1000;
    const streamClock: MonotonicClock = { now: () => nowStream };
    let countHttpCalls2 = 0;
    let streamHttpCalls2 = 0;

    const streamFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/input_tokens")) {
        countHttpCalls2 += 1;
        return new Response(JSON.stringify({ input_tokens: 50 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      streamHttpCalls2 += 1;
      return new Response(openaiSuccessSse(50, 6), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const p2 = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://127.0.0.1:19999",
      fetch: streamFetch,
    });
    await p2.start();

    const telemetryStreamExpire: Telemetry = {
      startSpan(name) {
        if (name === "reasoning.attempt") {
          // Fires during async SDK payload serialization AFTER request-wrapper passed postSpanRem & pre-charged!
          queueMicrotask(() => {
            nowStream = 3500;
          });
        }
        return { setAttr() {}, end() {} };
      },
    };
    const rt2 = createPiAgentRuntime({
      provider: p2.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(streamClock),
      clock: streamClock,
      telemetry: telemetryStreamExpire,
      secrets: { get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-test-123456" : undefined), allValues: () => ["sk-oai-test-123456"] },
      logger: makeLogger(),
    });
    const resStreamExpired = await rt2.runTurn({
      ...makeTurnReq(22, { deadline_ms: 2000 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt2.dispose();
    await p2.dispose();

    expect(countHttpCalls2).toBe(1);
    expect(streamHttpCalls2).toBe(0);
    expect(resStreamExpired).toEqual({
      kind: "aborted",
      abort_reason: "turn_timeout",
      usage: { input_tokens: 0, output_tokens: 0 },
    });
  });
});
