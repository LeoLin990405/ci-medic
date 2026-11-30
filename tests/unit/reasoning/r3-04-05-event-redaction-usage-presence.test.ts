import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BreakerRegistry,
  ContextBuilder,
  LLMProviderFactory,
  createPromptStore,
  createStoreGoalView,
  executeReadOnlyTool,
  type BuiltContext,
  type EventEnvelope,
  type GoalView,
  type LLMProvider,
  type LLMRequestPayload,
  type Logger,
  type TurnEvent,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import { createPiAgentRuntime } from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const EVENT_1 = "e_01ARZ3NDEKTSV4RRFFQ69G5E01";
const EVENT_2 = "e_01ARZ3NDEKTSV4RRFFQ69G5E02";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5R4A";
const TURN_2 = "turn_01ARZ3NDEKTSV4RRFFQ69G5R4B";
const TURN_3 = "turn_01ARZ3NDEKTSV4RRFFQ69G5R4C";
const TURN_4 = "turn_01ARZ3NDEKTSV4RRFFQ69G5R4D";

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
    deadline_ms: 30000,
    ...overrides,
  };
}

describe("R3-04 (A1#4): event pointer recursive pre-serialization redaction for escaped secrets", () => {
  it("redacts secrets containing quotes and backslashes BEFORE JSON serialization across tool result, preview, and step-2 replay", async () => {
    const ESCAPED_SECRET = 'sec"quote\\slash_r3_04_99';
    const JSON_ESCAPED_FORM = JSON.stringify(ESCAPED_SECRET).slice(1, -1); // sec\"quote\\slash_r3_04_99

    const events: EventEnvelope[] = [
      {
        event_id: EVENT_1,
        tenant_id: "default",
        goal_id: GOAL_A,
        goal_seq: 1,
        ts: "2026-11-28T00:00:00.000Z",
        type: "goal.received",
        v: 1,
        actor: "orchestrator",
        payload: {
          objective: "fix",
          target: {
            origin: "fixture",
            fixture: "shop",
            scenario: "s1",
            allowed_scope: [`src/${ESCAPED_SECRET}/**`],
          },
          evidence: [],
          budget: { max_tokens: 50000, max_agent_turns: 10, max_worker_runs: 4, max_wall_clock_s: 300 },
        },
      },
      {
        event_id: EVENT_2,
        tenant_id: "default",
        goal_id: GOAL_A,
        goal_seq: 2,
        ts: "2026-11-28T00:00:01.000Z",
        type: "worker.exited",
        v: 1,
        actor: "worker",
        payload: {
          detail: `auth header=${ESCAPED_SECRET}`,
          nested: {
            arr: [ESCAPED_SECRET],
            [ESCAPED_SECRET]: "key-secret",
          },
        },
        prev_hash: "0".repeat(64),
        hash: "1".repeat(64),
      },
    ];

    // StoreGoalView WITHOUT secrets injected (mirrors B0 & production wiring where runtime owns secrets.allValues()).
    const storeView = createStoreGoalView({
      events: {
        async listByGoal() {
          return events;
        },
      },
      artifacts: { async getArtifact() { return null; } },
      tenant_id: "default",
    });

    // 1. Direct executeReadOnlyTool("read_evidence", event:<id>) must contain ZERO raw or JSON-escaped secret.
    const toolRes = await executeReadOnlyTool(
      "read_evidence",
      { pointer: `event:${EVENT_2}` },
      {
        goal_id: GOAL_A,
        goalView: storeView,
        known: [ESCAPED_SECRET],
        logger: makeLogger(),
      },
      new AbortController().signal,
    );
    expect(toolRes.ok).toBe(true);
    expect(toolRes.content).not.toContain(ESCAPED_SECRET);
    expect(toolRes.content).not.toContain(JSON_ESCAPED_FORM);
    expect(toolRes.content).not.toContain("slash_r3_04_99");
    expect(toolRes.content).not.toContain("prev_hash");

    // 2. End-to-end 2-step turn: step 1 reads event:<id>, step 2 submits classify.
    // Neither tool_returned.preview nor step-2 outbound replay messages may contain raw or JSON-escaped secret.
    const outboundPayloads: LLMRequestPayload[] = [];
    let step = 0;
    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r3-04-host",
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
      async stream(payload) {
        outboundPayloads.push(payload);
        step += 1;
        if (step === 1) {
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: "tc1", name: "read_evidence", raw_arguments: { pointer: `event:${EVENT_2}` } }],
            usage: { input_tokens: 40, output_tokens: 10 },
            stop_reason: "tool_use",
          };
        }
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "tc2", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
          usage: { input_tokens: 60, output_tokens: 10 },
          stop_reason: "tool_use",
        };
      },
    };

    const rt = createPiAgentRuntime({
      provider,
      goalView: storeView,
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [ESCAPED_SECRET] },
      logger: makeLogger(),
    });
    const turnEvents: TurnEvent[] = [];
    const res = await rt.runTurn(makeTurnReq({ turn_id: TURN_1 }), {
      signal: new AbortController().signal,
      onEvent: async (ev) => {
        turnEvents.push(ev);
      },
    });
    await rt.dispose();

    expect(res.kind).toBe("decision");
    const returnedEv = turnEvents.find((e) => e.kind === "tool_returned" && e.tool === "read_evidence");
    expect(returnedEv).toBeDefined();
    const returnedSerialized = JSON.stringify(returnedEv);
    expect(returnedSerialized).not.toContain(ESCAPED_SECRET);
    expect(returnedSerialized).not.toContain(JSON_ESCAPED_FORM);
    expect(returnedSerialized).not.toContain("slash_r3_04_99");

    expect(outboundPayloads).toHaveLength(2);
    const step2Wire = JSON.stringify(outboundPayloads[1]);
    expect(step2Wire).not.toContain(ESCAPED_SECRET);
    expect(step2Wire).not.toContain(JSON_ESCAPED_FORM);
    expect(step2Wire).not.toContain("slash_r3_04_99");

    // 3. ContextBuilder allowed_scope JSON serialization must also redact escaped secrets before JSON.stringify.
    const ctxBuilder = new ContextBuilder({
      goalView: storeView,
      secrets: { get: () => undefined, allValues: () => [ESCAPED_SECRET] },
      prompts: createPromptStore(),
      logger: makeLogger(),
    });
    const built = await ctxBuilder.build(
      {
        tenant_id: "default",
        goal_id: GOAL_A,
        phase: "classify",
        attempt: 1,
        awaiting_seq: 1,
        allowed_tools: ["classify", "stop"],
      },
      new AbortController().signal,
    );
    expect(built.user).not.toContain(ESCAPED_SECRET);
    expect(built.user).not.toContain(JSON_ESCAPED_FORM);
    expect(built.user).not.toContain("slash_r3_04_99");
  });
});

describe("R3-05 (A1#5/A2#3): wire usage presence enforcement and conservative rejection accounting", () => {
  it("rejects OpenAI Responses SSE omitting usage on response.completed with conservative pre-charge (602/2048)", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const sseBody = [
      `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "classify", arguments: "" } })}\n\n`,
      `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: "fc_1", output_index: 0, arguments: JSON.stringify({ size: "small", reason: "no-usage" }) })}\n\n`,
      `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "classify", arguments: JSON.stringify({ size: "small", reason: "no-usage" }) } })}\n\n`,
      // OMITS `usage` completely — pi-ai defaults to 0/0 unless C5 tracks raw wire usage presence!
      `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1", status: "completed", output: [{ type: "function_call", id: "fc_1", call_id: "call_1", name: "classify", arguments: JSON.stringify({ size: "small", reason: "no-usage" }) }] } })}\n\n`,
    ].join("");

    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/responses/input_tokens")) {
        return new Response(JSON.stringify({ input_tokens: 90 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.endsWith("/responses")) {
        return new Response(sseBody, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const created = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://127.0.0.1:19999",
      fetch: mockFetch,
    });
    await created.start();
    const rt = createPiAgentRuntime({
      provider: created.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai" : undefined), allValues: () => ["sk-oai"] },
      logger: makeLogger(),
    });

    const res = await rt.runTurn(makeTurnReq({ turn_id: TURN_1 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt.dispose();
    await created.dispose();

    // count=90, margin=max(512, ceil(9))=512 -> reservedInput=602, maxTokens=2048.
    expect(res).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "adapter_internal_error",
      invalid_args_preview: null,
      usage: { input_tokens: 602, output_tokens: 2048 },
    });
  });

  it("rejects Anthropic Messages SSE omitting input_tokens in message_start with conservative pre-charge (602/2048)", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const sseBody = [
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], model: "claude-test", stop_reason: null, stop_sequence: null, usage: {} } })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "classify", input: {} } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ size: "small", reason: "missing-in" }) } })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 8 } })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ].join("");

    const mockFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/count_tokens")) {
        return new Response(JSON.stringify({ input_tokens: 90 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/v1/messages")) {
        return new Response(sseBody, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response("not found", { status: 404 });
    };

    const created = LLMProviderFactory.create("anthropic", {
      model: "claude-test",
      base_url: "http://127.0.0.1:19999",
      fetch: mockFetch,
    });
    await created.start();
    const rt = createPiAgentRuntime({
      provider: created.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: (k) => (k === "ANTHROPIC_API_KEY" ? "sk-ant" : undefined), allValues: () => ["sk-ant"] },
      logger: makeLogger(),
    });

    const res = await rt.runTurn(makeTurnReq({ turn_id: TURN_2 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt.dispose();
    await created.dispose();

    expect(res).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "adapter_internal_error",
      invalid_args_preview: null,
      usage: { input_tokens: 602, output_tokens: 2048 },
    });
  });

  it("accepts explicit zero usage { input_tokens: 0, output_tokens: 0 } from both OpenAI and Anthropic", async () => {
    vi.stubEnv("NODE_ENV", "test");

    // 1. OpenAI explicit 0/0
    const oaiSse = [
      `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_0", call_id: "call_0", name: "classify", arguments: "" } })}\n\n`,
      `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: "fc_0", output_index: 0, arguments: JSON.stringify({ size: "small", reason: "zero-oai" }) })}\n\n`,
      `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_0", call_id: "call_0", name: "classify", arguments: JSON.stringify({ size: "small", reason: "zero-oai" }) } })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_0", status: "completed", output: [{ type: "function_call", id: "fc_0", call_id: "call_0", name: "classify", arguments: JSON.stringify({ size: "small", reason: "zero-oai" }) }], usage: { input_tokens: 0, output_tokens: 0, total_tokens: 0 } } })}\n\n`,
    ].join("");
    const oaiFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/responses/input_tokens")) {
        return new Response(JSON.stringify({ input_tokens: 20 }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(oaiSse, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const oai = LLMProviderFactory.create("openai", { model: "gpt-test", base_url: "http://127.0.0.1:19999", fetch: oaiFetch });
    await oai.start();
    const rtOai = createPiAgentRuntime({
      provider: oai.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai" : undefined), allValues: () => ["sk-oai"] },
      logger: makeLogger(),
    });
    const resOai = await rtOai.runTurn(makeTurnReq({ turn_id: TURN_3 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rtOai.dispose();
    await oai.dispose();
    expect(resOai).toMatchObject({
      kind: "decision",
      decision: { tool: "classify", args: { size: "small", reason: "zero-oai" } },
      usage: { input_tokens: 0, output_tokens: 0 },
    });

    // 2. Anthropic explicit 0/0
    const antSse = [
      `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_0", type: "message", role: "assistant", content: [], model: "claude-test", stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_0", name: "classify", input: {} } })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ size: "small", reason: "zero-ant" }) } })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
      `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 0 } })}\n\n`,
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
    ].join("");
    const antFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.includes("/count_tokens")) {
        return new Response(JSON.stringify({ input_tokens: 20 }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(antSse, { status: 200, headers: { "content-type": "text/event-stream" } });
    };
    const ant = LLMProviderFactory.create("anthropic", { model: "claude-test", base_url: "http://127.0.0.1:19999", fetch: antFetch });
    await ant.start();
    const rtAnt = createPiAgentRuntime({
      provider: ant.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: (k) => (k === "ANTHROPIC_API_KEY" ? "sk-ant" : undefined), allValues: () => ["sk-ant"] },
      logger: makeLogger(),
    });
    const resAnt = await rtAnt.runTurn(makeTurnReq({ turn_id: TURN_4 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rtAnt.dispose();
    await ant.dispose();
    expect(resAnt).toMatchObject({
      kind: "decision",
      decision: { tool: "classify", args: { size: "small", reason: "zero-ant" } },
      usage: { input_tokens: 0, output_tokens: 0 },
    });
  });

  it("retains conservative pre-charge (562/2048) instead of refunding 0/0 when provider.stream rejects after send boundary", async () => {
    const rejectingProvider: LLMProvider = {
      providerId: "openai",
      hostKey: "r3-05-reject-host",
      model: "gpt-test",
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
        await Promise.resolve();
        throw new Error("transport exploded after send");
      },
    };

    const rt = createPiAgentRuntime({
      provider: rejectingProvider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });

    const res = await rt.runTurn(makeTurnReq({ turn_id: TURN_1 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt.dispose();

    expect(res).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "adapter_internal_error",
      invalid_args_preview: null,
      usage: { input_tokens: 562, output_tokens: 2048 },
    });
  });
});
