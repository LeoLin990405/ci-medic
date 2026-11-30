import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type Logger,
  type SecretProvider,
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

function makeGoalView(objective = "Investigate test failure"): GoalView {
  return {
    async getGoal() {
      return {
        goal_id: GOAL_A,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "fixture",
        state: "classify",
        objective,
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

function makeTurnReq(turnSuffix: string, context: BuiltContext): TurnRequest {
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

function openAiToolCallSse(callId: string, name: string, args: Record<string, unknown>): string {
  const argsJson = JSON.stringify(args);
  const item = {
    type: "function_call",
    id: `fc_${callId}`,
    call_id: callId,
    name,
    arguments: argsJson,
  };
  return [
    `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: `resp_${callId}`, status: "in_progress", model: "gpt-test" } })}\n\n`,
    `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\n\n`,
    `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: argsJson })}\n\n`,
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: `resp_${callId}`, status: "completed", model: "gpt-test", output: [item], usage: { input_tokens: 40, output_tokens: 12, total_tokens: 52 } } })}\n\n`,
  ].join("");
}

function anthropicToolCallSse(callId: string, name: string, args: Record<string, unknown>): string {
  const argsJson = JSON.stringify(args);
  return [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: `msg_${callId}`, type: "message", role: "assistant", content: [], model: "claude-test", stop_reason: null, stop_sequence: null, usage: { input_tokens: 40, output_tokens: 1 } } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: callId, name, input: {} } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: argsJson } })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 12 } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ].join("");
}

function expectNoEightByteFragment(haystack: string, secret: string): void {
  for (let i = 0; i <= secret.length - 8; i += 1) {
    expect(haystack).not.toContain(secret.slice(i, i + 8));
  }
}

describe("R14-01 (Auditor 1 #1 & Auditor 2 #1): pre-send secret-fragment guard across all credential rotation windows", () => {
  it("Window 1: blocks sending when credential rotates between prepareRequest and countInputTokens (stale allValues) without mutating req.context.user, and re-sanitizes clean-context history before counting", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const keyV1 = "sk-live-initial-clean-key-111111";
    const keyV2 = "sk-live-rot-window1-frag99-222222";
    const frag = "rot-window1-frag99";

    // Subcase 1a (OpenAI & Anthropic): req.context.user contains fragment of keyV2, while allValues() still returns [keyV1]
    // and secrets.get() returns rotated keyV2 right before countInputTokens -> fail closed with 0 wire sends!
    for (const kind of ["openai", "anthropic"] as const) {
      const countBodies: string[] = [];
      const completionBodies: string[] = [];
      const customFetch: typeof globalThis.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const body = typeof init?.body === "string" ? init.body : "";
        if (url.includes("input_tokens") || url.includes("count_tokens")) {
          countBodies.push(body);
          return new Response(JSON.stringify({ input_tokens: 40 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        completionBodies.push(body);
        return new Response(
          kind === "openai"
            ? openAiToolCallSse("c1", "classify", { size: "small", reason: "ok" })
            : anthropicToolCallSse("toolu_1", "classify", { size: "small", reason: "ok" }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      };

      const prov = LLMProviderFactory.create(kind, {
        model: kind === "openai" ? "gpt-test" : "claude-test",
        base_url: kind === "openai" ? "https://oai-r14-w1a.local/v1" : "https://ant-r14-w1a.local",
        fetch: customFetch,
      });
      await prov.start();

      const secrets: SecretProvider = {
        // Stale allValues() still only has keyV1 when prepareRequest runs,
        // while get() returns newly rotated keyV2 during request-wrapper credential resolution!
        allValues: () => [keyV1],
        get: (name) =>
          name === (kind === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY") ? keyV2 : undefined,
      };
      const rt = AgentRuntimeFactory.create("pi", {
        provider: prov.provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets,
        logger: makeLogger(),
      });
      await rt.start();

      const ctx: BuiltContext = {
        prompt_version: "p1",
        system: "SYS",
        user: `state:\n{"fixture":"${frag}"}`,
      };
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(kind === "openai" ? "1A01" : "1A02", ctx),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await prov.dispose();

      expect(res.kind, kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.failure).toBe("llm_unavailable");
        expect(res.detail).toBe("adapter_internal_error");
      }
      expect(countBodies, kind).toHaveLength(0);
      expect(completionBodies, kind).toHaveLength(0);
      expect(ctx.user).toContain(frag);
    }

    // Subcase 1b (OpenAI): req.context is clean; step 1 get_goal returns objective containing `frag`,
    // then between step-2 prepareRequest (allValues=[keyV1]) and step-2 countInputTokens, get() rotates to keyV2.
    // Either re-sanitized BEFORE count (identical clean count & completion bytes, 0 keyV2 fragments) or failed closed.
    let stepNum = 0;
    let currentKey = keyV1;
    const step2CountBodies: string[] = [];
    const step2CompletionBodies: string[] = [];
    const customFetch1b: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = typeof init?.body === "string" ? init.body : "";
      if (url.endsWith("/responses/input_tokens")) {
        if (stepNum >= 1) step2CountBodies.push(body);
        return new Response(JSON.stringify({ input_tokens: 45 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      stepNum += 1;
      if (stepNum === 1) {
        // Rotate get() to keyV2 after step 1 finishes; allValues() stays stale [keyV1]!
        currentKey = keyV2;
        return new Response(openAiToolCallSse("c_ro", "get_goal", {}), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      step2CompletionBodies.push(body);
      return new Response(openAiToolCallSse("c_dec", "classify", { size: "small", reason: "ok" }), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const prov1b = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "https://oai-r14-w1b.local/v1",
      fetch: customFetch1b,
    });
    await prov1b.start();
    const rt1b = AgentRuntimeFactory.create("pi", {
      provider: prov1b.provider,
      goalView: makeGoalView(`failure note mentioning ${frag}`),
      breakers: new BreakerRegistry(),
      secrets: {
        allValues: () => [keyV1],
        get: (n) => (n === "OPENAI_API_KEY" ? currentKey : undefined),
      },
      logger: makeLogger(),
    });
    await rt1b.start();

    const res1b = await rt1b.runtime.runTurn({
      ...makeTurnReq("1B01", { prompt_version: "p1", system: "SYS", user: "state:\n{\"fixture\":\"clean\"}" }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt1b.dispose();
    await prov1b.dispose();

    expect(res1b.kind).toBe("decision");
    expect(step2CountBodies).toHaveLength(1);
    expect(step2CompletionBodies).toHaveLength(1);
    expectNoEightByteFragment(step2CountBodies[0]!, keyV2);
    expectNoEightByteFragment(step2CompletionBodies[0]!, keyV2);
  });

  it("Window 2: fails closed with 0 completion sends when credential rotates AFTER countInputTokens and BEFORE stream attempt 0", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const keyV1 = "sk-live-beta-initial-clean-111111";
    const keyV2 = "sk-live-rot-w2-frag88-secret-2222";
    const frag = "rot-w2-frag88";

    for (const kind of ["openai", "anthropic"] as const) {
      let currentKey = keyV1;
      let countCalls = 0;
      let completionCalls = 0;
      const recordedBodies: string[] = [];

      const customFetch: typeof globalThis.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const body = typeof init?.body === "string" ? init.body : "";
        recordedBodies.push(body);
        if (url.includes("input_tokens") || url.includes("count_tokens")) {
          countCalls += 1;
          // Rotate credential AFTER countInputTokens succeeds, BEFORE stream attempt 0!
          currentKey = keyV2;
          return new Response(JSON.stringify({ input_tokens: 40 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        completionCalls += 1;
        return new Response(
          kind === "openai"
            ? openAiToolCallSse("c2", "classify", { size: "small", reason: "ok" })
            : anthropicToolCallSse("toolu_2", "classify", { size: "small", reason: "ok" }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      };

      const prov = LLMProviderFactory.create(kind, {
        model: kind === "openai" ? "gpt-test" : "claude-test",
        base_url: kind === "openai" ? "https://oai-r14-w2.local/v1" : "https://ant-r14-w2.local",
        fetch: customFetch,
      });
      await prov.start();

      const breakers = new BreakerRegistry();
      const rt = AgentRuntimeFactory.create("pi", {
        provider: prov.provider,
        goalView: makeGoalView(),
        breakers,
        secrets: {
          allValues: () => [keyV1],
          get: (n) =>
            n === (kind === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY") ? currentKey : undefined,
        },
        logger: makeLogger(),
      });
      await rt.start();

      const ctx: BuiltContext = {
        prompt_version: "p1",
        system: "SYS",
        user: `state:\n{"fixture":"${frag}"}`,
      };
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(kind === "openai" ? "2A01" : "2A02", ctx),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await prov.dispose();

      expect(res.kind, kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.failure).toBe("llm_unavailable");
        expect(res.detail).toBe("adapter_internal_error");
        expect(res.usage).toEqual({ input_tokens: 0, output_tokens: 0 });
      }
      expect(countCalls, kind).toBe(1);
      expect(completionCalls, kind).toBe(0);
      expect(ctx.user).toContain(frag);
    }
  });

  it("Window 3: fails closed before retry stream attempt 1 when credential rotates after attempt 0 returns HTTP 503", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const keyV1 = "sk-live-gamma-initial-clean-11111";
    const keyV2 = "sk-live-rot-w3-frag77-secret-2222";
    const frag = "rot-w3-frag77";

    for (const kind of ["openai", "anthropic"] as const) {
      let currentKey = keyV1;
      let countCalls = 0;
      let completionCalls = 0;
      const completionAuthHeaders: string[] = [];

      const customFetch: typeof globalThis.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("input_tokens") || url.includes("count_tokens")) {
          countCalls += 1;
          return new Response(JSON.stringify({ input_tokens: 40 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        completionCalls += 1;
        const headers = new Headers(init?.headers);
        completionAuthHeaders.push(headers.get("authorization") ?? headers.get("x-api-key") ?? "");
        if (completionCalls === 1) {
          // Attempt 0 fails with retryable 503 under keyV1, and credential rotates to keyV2 before retry attempt 1!
          currentKey = keyV2;
          return new Response(JSON.stringify({ error: { message: "transient 503" } }), {
            status: 503,
            headers: { "content-type": "application/json", "retry-after": "0" },
          });
        }
        return new Response(
          kind === "openai"
            ? openAiToolCallSse("c3", "classify", { size: "small", reason: "ok" })
            : anthropicToolCallSse("toolu_3", "classify", { size: "small", reason: "ok" }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      };

      const prov = LLMProviderFactory.create(kind, {
        model: kind === "openai" ? "gpt-test" : "claude-test",
        base_url: kind === "openai" ? "https://oai-r14-w3.local/v1" : "https://ant-r14-w3.local",
        fetch: customFetch,
      });
      await prov.start();

      const rt = AgentRuntimeFactory.create("pi", {
        provider: prov.provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets: {
          allValues: () => [keyV1],
          get: (n) =>
            n === (kind === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY") ? currentKey : undefined,
        },
        logger: makeLogger(),
      });
      await rt.start();

      const ctx: BuiltContext = {
        prompt_version: "p1",
        system: "SYS",
        user: `state:\n{"fixture":"${frag}"}`,
      };
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(kind === "openai" ? "3A01" : "3A02", ctx),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await prov.dispose();

      expect(res.kind, kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.failure).toBe("llm_unavailable");
        expect(res.detail).toBe("adapter_internal_error");
      }
      expect(countCalls, kind).toBe(1);
      // Only attempt 0 ran under keyV1; retry attempt 1 was intercepted BEFORE sending wire bytes under keyV2!
      expect(completionCalls, kind).toBe(1);
      expect(completionAuthHeaders[0]).toContain(keyV1);
      expect(ctx.user).toContain(frag);
    }
  });
});
