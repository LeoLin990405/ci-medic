import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BreakerRegistry,
  jcs,
  type BuiltContext,
  type GoalView,
  type Logger,
  type MonotonicClock,
  type SecretProvider,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import {
  createAnthropicProvider,
  createOpenAIProvider,
  createPiAgentRuntime,
  setTestSleep,
} from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA1";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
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
    deadline_ms: 60000,
    ...overrides,
  };
}

function makeClock(now = 1000): MonotonicClock {
  return { now: () => now };
}

function makeSecrets(): SecretProvider {
  return {
    get: (n) =>
      n === "ANTHROPIC_API_KEY"
        ? "SYNTH_ANT_KEY_R1_WIRE"
        : n === "OPENAI_API_KEY"
          ? "SYNTH_OAI_KEY_R1_WIRE"
          : undefined,
    allValues: () => ["SYNTH_ANT_KEY_R1_WIRE", "SYNTH_OAI_KEY_R1_WIRE"],
  };
}

function makeSseResponse(chunks: string[], opts: { failAfterChunks?: boolean } = {}): Response {
  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) {
        controller.enqueue(enc.encode(c));
      }
      if (opts.failAfterChunks) {
        controller.error(new Error("socket closed mid-stream"));
      } else {
        controller.close();
      }
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream" },
  });
}

function projectForComparison(
  kind: "anthropic" | "openai",
  body: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const keep =
    kind === "anthropic"
      ? ["model", "system", "messages", "tools", "tool_choice", "thinking"]
      : ["model", "input", "instructions", "tools", "tool_choice", "parallel_tool_calls", "reasoning", "text", "truncation"];
  for (const k of keep) {
    if (body[k] !== undefined) out[k] = body[k];
  }
  return out;
}

describe("R1-02 (A1#2/A2-C1): wire payload identity between count and completion on Anthropic and OpenAI", () => {
  it("matches count body and projected completion body byte-for-byte across multi-step replay and step-8 narrowing on Anthropic & OpenAI", async () => {
    vi.stubEnv("NODE_ENV", "test");

    for (const kind of ["anthropic", "openai"] as const) {
      const counts: Array<Record<string, unknown>> = [];
      const completions: Array<Record<string, unknown>> = [];
      let stepIdx = 0;

      const fakeFetch: typeof globalThis.fetch = async (input, init) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;

        if (url.includes("/count_tokens") || url.includes("/responses/input_tokens")) {
          counts.push(body);
          return new Response(JSON.stringify({ input_tokens: 80 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }

        completions.push(body);
        stepIdx += 1;
        const isLast = stepIdx === 8;
        const toolName = isLast ? "classify" : "get_goal";
        const toolArgs = isLast ? '{"size":"small","reason":"done"}' : "{}";

        if (kind === "anthropic") {
          return makeSseResponse([
            `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: `msg_${stepIdx}`, type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [], stop_reason: null, usage: { input_tokens: 80, output_tokens: 1 } } })}\n\n`,
            `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: `toolu_${stepIdx}`, name: toolName, input: {} } })}\n\n`,
            `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: toolArgs } })}\n\n`,
            `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
            `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 10 } })}\n\n`,
            `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
          ]);
        }

        return makeSseResponse([
          `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: `resp_${stepIdx}`, status: "in_progress", model: "gpt-4o" } })}\n\n`,
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { id: `fc_${stepIdx}`, type: "function_call", call_id: `call_${stepIdx}`, name: toolName, arguments: "" } })}\n\n`,
          `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: `fc_${stepIdx}`, output_index: 0, delta: toolArgs })}\n\n`,
          `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { id: `fc_${stepIdx}`, type: "function_call", call_id: `call_${stepIdx}`, name: toolName, arguments: toolArgs } })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: `resp_${stepIdx}`, status: "completed", model: "gpt-4o", output: [{ id: `fc_${stepIdx}`, type: "function_call", call_id: `call_${stepIdx}`, name: toolName, arguments: toolArgs }], usage: { input_tokens: 80, output_tokens: 10, total_tokens: 90 } } })}\n\n`,
        ]);
      };

      const created =
        kind === "anthropic"
          ? createAnthropicProvider({ model: "claude-sonnet-4-5", base_url: "http://127.0.0.1:19001", fetch: fakeFetch })
          : createOpenAIProvider({ model: "gpt-4o", base_url: "http://127.0.0.1:19001/v1", fetch: fakeFetch });

      const rt = createPiAgentRuntime({
        provider: created.provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(makeClock()),
        secrets: makeSecrets(),
        logger: makeLogger(),
        clock: makeClock(),
      });

      const res = await rt.runTurn({
        ...makeTurnReq(),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });

      expect(res.kind).toBe("decision");
      expect(counts).toHaveLength(8);
      expect(completions).toHaveLength(8);

      // Every single step (including multi-step history replay & step 8 narrowed tools) must match byte-for-byte!
      for (let i = 0; i < 8; i += 1) {
        expect(jcs(counts[i]!)).toBe(jcs(projectForComparison(kind, completions[i]!)));
      }
      // Step 8 tools must be narrowed to [classify, stop]
      const step8Tools = (counts[7]!["tools"] as Array<{ name: string }>).map((t) => t.name).sort();
      expect(step8Tools).toEqual(["classify", "stop"]);

      await created.dispose();
    }
  });

  it("refuses to send completion (0 completion HTTP calls) when expectedCountPayloadHash mismatches real wire body", async () => {
    vi.stubEnv("NODE_ENV", "test");
    let completionRequests = 0;

    const mismatchFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/v1/messages") || url.includes("/responses")) {
        completionRequests += 1;
      }
      return new Response("should not be called", { status: 500 });
    };

    const payload = {
      model: "claude-sonnet-4-5",
      system: "SYS",
      messages: [{ role: "user" as const, content: "USR" }],
      tools: [],
      tool_choice: "auto" as const,
      max_tokens: 512,
    };

    const ant = createAnthropicProvider({ model: "claude-sonnet-4-5", base_url: "http://127.0.0.1:19002", fetch: mismatchFetch });
    const antRes = await ant.provider.stream(payload, {
      apiKey: "SYNTH_ANT_KEY_R1_WIRE",
      signal: new AbortController().signal,
      timeoutMs: 5000,
      expectedCountPayloadHash: "0".repeat(64),
    });
    expect(antRes).toEqual({ ok: false, error_kind: "payload_mismatch" });

    const oai = createOpenAIProvider({ model: "gpt-4o", base_url: "http://127.0.0.1:19002/v1", fetch: mismatchFetch });
    const oaiRes = await oai.provider.stream(
      { ...payload, model: "gpt-4o" },
      {
        apiKey: "SYNTH_OAI_KEY_R1_WIRE",
        signal: new AbortController().signal,
        timeoutMs: 5000,
        expectedCountPayloadHash: "0".repeat(64),
      },
    );
    expect(oaiRes).toEqual({ ok: false, error_kind: "payload_mismatch" });
    expect(completionRequests).toBe(0);

    await ant.dispose();
    await oai.dispose();
  });
});

describe("R1-05 (A1#5/A2-C5): HTTP 200 mid-stream disconnect, strict pre-send classification, and cached input token accounting", () => {
  it("classifies HTTP 200 mid-stream disconnect on Anthropic & OpenAI as unknown_outcome (0 retries, full reservedInput + maxTokens)", async () => {
    vi.stubEnv("NODE_ENV", "test");

    for (const kind of ["anthropic", "openai"] as const) {
      let completionCalls = 0;

      const cutFetch: typeof globalThis.fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/count_tokens") || url.includes("/responses/input_tokens")) {
          return new Response(JSON.stringify({ input_tokens: 80 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        completionCalls += 1;
        if (kind === "anthropic") {
          return makeSseResponse(
            [
              `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_cut", type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [], stop_reason: null, usage: { input_tokens: 80, output_tokens: 1 } } })}\n\n`,
            ],
            { failAfterChunks: true },
          );
        }
        return makeSseResponse(
          [
            `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_cut", status: "in_progress", model: "gpt-4o" } })}\n\n`,
          ],
          { failAfterChunks: true },
        );
      };

      const created =
        kind === "anthropic"
          ? createAnthropicProvider({ model: "claude-sonnet-4-5", base_url: "http://127.0.0.1:19003", fetch: cutFetch })
          : createOpenAIProvider({ model: "gpt-4o", base_url: "http://127.0.0.1:19003/v1", fetch: cutFetch });
      const rt = createPiAgentRuntime({
        provider: created.provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(makeClock()),
        secrets: makeSecrets(),
        logger: makeLogger(),
        clock: makeClock(),
      });
      setTestSleep(rt, async () => {});

      const res = await rt.runTurn({
        ...makeTurnReq(),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });

      // reservedInput = 80 + max(512, ceil(80*0.1)) = 592; maxTokens = 2048
      expect(completionCalls).toBe(1);
      expect(res).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "retries_exhausted",
        invalid_args_preview: null,
        usage: { input_tokens: 592, output_tokens: 2048 },
      });
      await created.dispose();
    }
  });

  it("does not retry generic 'fetch failed' without provable pre-send errno and accounts full reserve", async () => {
    vi.stubEnv("NODE_ENV", "test");
    let completionCalls = 0;

    const failFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/count_tokens")) {
        return new Response(JSON.stringify({ input_tokens: 80 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      completionCalls += 1;
      // Plain Node fetch TypeError("fetch failed") without provable pre-send errno (e.g. post-send disconnect)
      throw new TypeError("fetch failed");
    };

    const ant = createAnthropicProvider({ model: "claude-sonnet-4-5", base_url: "http://127.0.0.1:19004", fetch: failFetch });
    const rt = createPiAgentRuntime({
      provider: ant.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(makeClock()),
      secrets: makeSecrets(),
      logger: makeLogger(),
      clock: makeClock(),
    });
    setTestSleep(rt, async () => {});

    const res = await rt.runTurn({
      ...makeTurnReq(),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });

    expect(completionCalls).toBe(1);
    expect(res).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "retries_exhausted",
      invalid_args_preview: null,
      usage: { input_tokens: 592, output_tokens: 2048 },
    });
    await ant.dispose();
  });

  it("includes cached_tokens / cache_read / cache_creation in reported input_tokens on OpenAI and Anthropic", async () => {
    vi.stubEnv("NODE_ENV", "test");

    // OpenAI: input_tokens: 80 with cached_tokens: 50 -> must report 80 (not 30!)
    const oaiCachedFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/responses/input_tokens")) {
        return new Response(JSON.stringify({ input_tokens: 80 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      const args = '{"size":"small","reason":"cached"}';
      return makeSseResponse([
        `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_c", status: "in_progress", model: "gpt-4o" } })}\n\n`,
        `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { id: "fc_c", type: "function_call", call_id: "call_c", name: "classify", arguments: "" } })}\n\n`,
        `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { id: "fc_c", type: "function_call", call_id: "call_c", name: "classify", arguments: args } })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_c", status: "completed", model: "gpt-4o", output: [{ id: "fc_c", type: "function_call", call_id: "call_c", name: "classify", arguments: args }], usage: { input_tokens: 80, input_tokens_details: { cached_tokens: 50 }, output_tokens: 12, total_tokens: 92 } } })}\n\n`,
      ]);
    };

    const oai = createOpenAIProvider({ model: "gpt-4o", base_url: "http://127.0.0.1:19005/v1", fetch: oaiCachedFetch });
    const rtOai = createPiAgentRuntime({
      provider: oai.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(makeClock()),
      secrets: makeSecrets(),
      logger: makeLogger(),
      clock: makeClock(),
    });
    const resOai = await rtOai.runTurn({
      ...makeTurnReq(),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(resOai.kind).toBe("decision");
    expect(resOai.usage).toEqual({ input_tokens: 80, output_tokens: 12 });
    await oai.dispose();

    // Anthropic: input: 30, cache_read: 50, cache_creation: 20 -> must report 100!
    const antCachedFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/count_tokens")) {
        return new Response(JSON.stringify({ input_tokens: 100 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return makeSseResponse([
        `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_c", type: "message", role: "assistant", model: "claude-sonnet-4-5", content: [], stop_reason: null, usage: { input_tokens: 30, cache_read_input_tokens: 50, cache_creation_input_tokens: 20, output_tokens: 1 } } })}\n\n`,
        `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_c", name: "classify", input: {} } })}\n\n`,
        `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: '{"size":"small","reason":"cached"}' } })}\n\n`,
        `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 9 } })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ]);
    };

    const ant = createAnthropicProvider({ model: "claude-sonnet-4-5", base_url: "http://127.0.0.1:19005", fetch: antCachedFetch });
    const rtAnt = createPiAgentRuntime({
      provider: ant.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(makeClock()),
      secrets: makeSecrets(),
      logger: makeLogger(),
      clock: makeClock(),
    });
    const resAnt = await rtAnt.runTurn({
      ...makeTurnReq(),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(resAnt.kind).toBe("decision");
    expect(resAnt.usage).toEqual({ input_tokens: 100, output_tokens: 9 });
    await ant.dispose();
  });
});
