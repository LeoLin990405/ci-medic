import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type Logger,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";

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

function makeCountingGoalView(): { goalView: GoalView; calls: string[] } {
  const calls: string[] = [];
  const goalView: GoalView = {
    async getGoal() {
      calls.push("getGoal");
      return {
        goal_id: GOAL_A,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "fixture",
        state: "classify",
        objective: "fix test",
        allowed_scope: ["src/**"],
        evidence: [],
        budget: { max_tokens: 100000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
        spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
      };
    },
    async listTasks() {
      calls.push("listTasks");
      return [];
    },
    async getTaskResult() {
      calls.push("getTaskResult");
      return null;
    },
    async readPointer() {
      calls.push("readPointer");
      return null;
    },
    async readEvent() {
      calls.push("readEvent");
      return null;
    },
    async listEvents() {
      calls.push("listEvents");
      return [];
    },
  };
  return { goalView, calls };
}

function makeTurnReq(turnSuffix: string): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user: "ordinary prompt",
  };
  return {
    goal_id: GOAL_A,
    turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${turnSuffix}`,
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["classify", "stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 30000,
  };
}

function sse(eventName: string, data: Record<string, unknown>): string {
  return `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
}

describe("R19-02 (Auditor 1 #2 & Auditor 2 #1): Anthropic sealed-only usage settlement & monotonic cumulative usage enforcement", () => {
  it("retains full conservative reservation (557/2048) with 0 retries when Anthropic stream disconnects after intermediate message_delta.usage BEFORE message_stop", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const secret = "sk-ant-r19-02-disc-11111111";
    let streamCalls = 0;

    const customFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/count_tokens")) {
        return new Response(JSON.stringify({ input_tokens: 45 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      streamCalls += 1;
      const enc = new TextEncoder();
      const chunks = [
        sse("message_start", {
          type: "message_start",
          message: {
            id: "msg_r19_disc",
            type: "message",
            role: "assistant",
            content: [],
            model: "claude-test",
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 45, output_tokens: 0 },
          },
        }),
        sse("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_r19_disc", name: "classify", input: {} },
        }),
        sse("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: '{"size":"small","reason":"ok"}' },
        }),
        sse("content_block_stop", { type: "content_block_stop", index: 0 }),
        sse("message_delta", {
          type: "message_delta",
          delta: { stop_reason: "tool_use", stop_sequence: null },
          usage: { output_tokens: 12 },
        }),
      ];
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const c of chunks) {
            controller.enqueue(enc.encode(c));
          }
          // Disconnect AFTER consumer reads message_delta.usage, BEFORE message_stop!
          setTimeout(() => {
            controller.error(new Error("socket_reset_before_message_stop"));
          }, 10);
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const { goalView, calls } = makeCountingGoalView();
    const prov = LLMProviderFactory.create("anthropic", {
      model: "claude-test",
      base_url: "https://ant-r19-02-disc.local",
      fetch: customFetch,
      max_output_tokens: 2048,
    });
    await prov.start();
    const rt = AgentRuntimeFactory.create("pi", {
      provider: prov.provider,
      goalView,
      breakers: new BreakerRegistry(),
      secrets: {
        get: (k) => (k === "ANTHROPIC_API_KEY" ? secret : undefined),
        allValues: () => [secret],
      },
      logger: makeLogger(),
    });
    await rt.start();

    const res = await rt.runtime.runTurn({
      ...makeTurnReq("92A1"),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt.dispose();
    await prov.dispose();

    expect(streamCalls).toBe(1);
    expect(calls).toEqual([]);
    expect(res).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "retries_exhausted",
      invalid_args_preview: null,
      // Conservative reservation kept: reservedInput = 45 + 512 = 557, maxTokens = 2048 (NEVER 45/12!)
      usage: { input_tokens: 557, output_tokens: 2048 },
    });
  });

  it("retains full conservative reservation (557/2048) with 0 retries when Anthropic stream times out after intermediate message_delta.usage BEFORE message_stop", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const secret = "sk-ant-r19-02-tmo-22222222";
    let streamCalls = 0;

    const customFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/count_tokens")) {
        return new Response(JSON.stringify({ input_tokens: 45 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      streamCalls += 1;
      const enc = new TextEncoder();
      const firstChunks = [
        sse("message_start", {
          type: "message_start",
          message: {
            id: "msg_r19_tmo",
            type: "message",
            role: "assistant",
            content: [],
            model: "claude-test",
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 45, output_tokens: 0 },
          },
        }),
        sse("message_delta", {
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 12 },
        }),
      ];
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const c of firstChunks) {
            controller.enqueue(enc.encode(c));
          }
          // Stall without message_stop until attempt timeout aborts the request!
          const sig = init?.signal;
          const onAbort = () => {
            try {
              const err = new Error("aborted");
              err.name = "AbortError";
              controller.error(err);
            } catch {
              // ignore if already errored
            }
          };
          if (sig?.aborted) onAbort();
          else sig?.addEventListener("abort", onAbort, { once: true });
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const { goalView, calls } = makeCountingGoalView();
    const prov = LLMProviderFactory.create("anthropic", {
      model: "claude-test",
      base_url: "https://ant-r19-02-tmo.local",
      fetch: customFetch,
      max_output_tokens: 2048,
      attempt_timeout_ms: 80,
    });
    await prov.start();
    const rt = AgentRuntimeFactory.create("pi", {
      provider: prov.provider,
      goalView,
      breakers: new BreakerRegistry(),
      secrets: {
        get: (k) => (k === "ANTHROPIC_API_KEY" ? secret : undefined),
        allValues: () => [secret],
      },
      logger: makeLogger(),
    });
    await rt.start();

    const res = await rt.runtime.runTurn({
      ...makeTurnReq("92B2"),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt.dispose();
    await prov.dispose();

    expect(streamCalls).toBe(1);
    expect(calls).toEqual([]);
    expect(res).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "retries_exhausted",
      invalid_args_preview: null,
      usage: { input_tokens: 557, output_tokens: 2048 },
    });
  });

  it("rejects pre-message_stop cumulative usage regression (output 120 -> 12 and input/cache decrease) with conservative 557/2048, 0 tools, and 0 follow-up requests", async () => {
    vi.stubEnv("NODE_ENV", "test");

    // Subcase A: output_tokens regresses 120 -> 12 BEFORE message_stop on decision tool
    {
      const secret = "sk-ant-r19-02-reg-out-33333333";
      let streamCalls = 0;
      const body = [
        sse("message_start", {
          type: "message_start",
          message: {
            id: "msg_r19_reg_out",
            type: "message",
            role: "assistant",
            content: [],
            model: "claude-test",
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 45, output_tokens: 0 },
          },
        }),
        sse("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_r19_reg", name: "classify", input: {} },
        }),
        sse("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: '{"size":"small","reason":"ok"}' },
        }),
        sse("content_block_stop", { type: "content_block_stop", index: 0 }),
        sse("message_delta", {
          type: "message_delta",
          delta: { stop_reason: null, stop_sequence: null },
          usage: { output_tokens: 120 },
        }),
        // Pre-stop cumulative output_tokens regression (120 -> 12)!
        sse("message_delta", {
          type: "message_delta",
          delta: { stop_reason: "tool_use", stop_sequence: null },
          usage: { output_tokens: 12 },
        }),
        sse("message_stop", { type: "message_stop" }),
      ].join("");

      const customFetch: typeof globalThis.fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/count_tokens")) {
          return new Response(JSON.stringify({ input_tokens: 45 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        streamCalls += 1;
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      };

      const { goalView, calls } = makeCountingGoalView();
      const prov = LLMProviderFactory.create("anthropic", {
        model: "claude-test",
        base_url: "https://ant-r19-02-reg-out.local",
        fetch: customFetch,
        max_output_tokens: 2048,
      });
      await prov.start();
      const rt = AgentRuntimeFactory.create("pi", {
        provider: prov.provider,
        goalView,
        breakers: new BreakerRegistry(),
        secrets: {
          get: (k) => (k === "ANTHROPIC_API_KEY" ? secret : undefined),
          allValues: () => [secret],
        },
        logger: makeLogger(),
      });
      await rt.start();

      const res = await rt.runtime.runTurn({
        ...makeTurnReq("92C1"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await prov.dispose();

      expect(streamCalls).toBe(1);
      expect(calls).toEqual([]);
      expect(res).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "adapter_internal_error",
        invalid_args_preview: null,
        usage: { input_tokens: 557, output_tokens: 2048 },
      });
    }

    // Subcase B: input_tokens / cache_read_input_tokens regresses BEFORE message_stop on read-only tool -> 0 GoalView calls, 0 follow-up LLM requests!
    {
      const secret = "sk-ant-r19-02-reg-in-44444444";
      let streamCalls = 0;
      const body = [
        sse("message_start", {
          type: "message_start",
          message: {
            id: "msg_r19_reg_in",
            type: "message",
            role: "assistant",
            content: [],
            model: "claude-test",
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 60, cache_read_input_tokens: 20, output_tokens: 0 },
          },
        }),
        sse("content_block_start", {
          type: "content_block_start",
          index: 0,
          content_block: { type: "tool_use", id: "toolu_r19_ro", name: "get_goal", input: {} },
        }),
        sse("content_block_delta", {
          type: "content_block_delta",
          index: 0,
          delta: { type: "input_json_delta", partial_json: "{}" },
        }),
        sse("content_block_stop", { type: "content_block_stop", index: 0 }),
        sse("message_delta", {
          type: "message_delta",
          delta: { stop_reason: "tool_use", stop_sequence: null },
          usage: { input_tokens: 10, cache_read_input_tokens: 5, output_tokens: 12 },
        }),
        sse("message_stop", { type: "message_stop" }),
      ].join("");

      const customFetch: typeof globalThis.fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/count_tokens")) {
          return new Response(JSON.stringify({ input_tokens: 45 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        streamCalls += 1;
        return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
      };

      const { goalView, calls } = makeCountingGoalView();
      const prov = LLMProviderFactory.create("anthropic", {
        model: "claude-test",
        base_url: "https://ant-r19-02-reg-in.local",
        fetch: customFetch,
        max_output_tokens: 2048,
      });
      await prov.start();
      const rt = AgentRuntimeFactory.create("pi", {
        provider: prov.provider,
        goalView,
        breakers: new BreakerRegistry(),
        secrets: {
          get: (k) => (k === "ANTHROPIC_API_KEY" ? secret : undefined),
          allValues: () => [secret],
        },
        logger: makeLogger(),
      });
      await rt.start();

      const res = await rt.runtime.runTurn({
        ...makeTurnReq("92C2"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await prov.dispose();

      expect(streamCalls).toBe(1);
      expect(calls).toEqual([]);
      expect(res).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "adapter_internal_error",
        invalid_args_preview: null,
        usage: { input_tokens: 557, output_tokens: 2048 },
      });
    }
  });

  it("rejects duplicate message_start BEFORE message_stop with conservative 557/2048, 0 tool calls, and 0 decisions", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const secret = "sk-ant-r19-02-dupstart-55555555";
    let streamCalls = 0;

    const body = [
      sse("message_start", {
        type: "message_start",
        message: {
          id: "msg_r19_dup1",
          type: "message",
          role: "assistant",
          content: [],
          model: "claude-test",
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 80, output_tokens: 0 },
        },
      }),
      sse("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_r19_dup", name: "classify", input: {} },
      }),
      sse("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '{"size":"small","reason":"ok"}' },
      }),
      sse("content_block_stop", { type: "content_block_stop", index: 0 }),
      // Duplicate message_start BEFORE message_stop!
      sse("message_start", {
        type: "message_start",
        message: {
          id: "msg_r19_dup2",
          type: "message",
          role: "assistant",
          content: [],
          model: "claude-test",
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 80, output_tokens: 0 },
        },
      }),
      sse("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "tool_use", stop_sequence: null },
        usage: { output_tokens: 12 },
      }),
      sse("message_stop", { type: "message_stop" }),
    ].join("");

    const customFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/count_tokens")) {
        return new Response(JSON.stringify({ input_tokens: 45 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      streamCalls += 1;
      return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
    };

    const { goalView, calls } = makeCountingGoalView();
    const prov = LLMProviderFactory.create("anthropic", {
      model: "claude-test",
      base_url: "https://ant-r19-02-dupstart.local",
      fetch: customFetch,
      max_output_tokens: 2048,
    });
    await prov.start();
    const rt = AgentRuntimeFactory.create("pi", {
      provider: prov.provider,
      goalView,
      breakers: new BreakerRegistry(),
      secrets: {
        get: (k) => (k === "ANTHROPIC_API_KEY" ? secret : undefined),
        allValues: () => [secret],
      },
      logger: makeLogger(),
    });
    await rt.start();

    const res = await rt.runtime.runTurn({
      ...makeTurnReq("92D4"),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt.dispose();
    await prov.dispose();

    expect(streamCalls).toBe(1);
    expect(calls).toEqual([]);
    expect(res).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "adapter_internal_error",
      invalid_args_preview: null,
      usage: { input_tokens: 557, output_tokens: 2048 },
    });
  });
});
