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

function makeTurnReq(turnSuffix: string, budgetRemaining = 100000): TurnRequest {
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
    budget_remaining_tokens: budgetRemaining,
    deadline_ms: 30000,
  };
}

function sse(eventName: string, data: Record<string, unknown>): string {
  return `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
}

async function runAnthropicSse(
  sseBody: string,
  turnSuffix: string,
  hostLabel: string,
  maxOutputTokens = 2048,
  maxSteps?: number,
) {
  vi.stubEnv("NODE_ENV", "test");
  const secret = `sk-ant-r18-03-${hostLabel}-12345678`;
  const customFetch: typeof globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.includes("/count_tokens")) {
      return new Response(JSON.stringify({ input_tokens: 45 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(sseBody, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };

  const { goalView, calls } = makeCountingGoalView();
  const prov = LLMProviderFactory.create("anthropic", {
    model: "claude-test",
    base_url: `https://ant-r18-03-${hostLabel}.local`,
    fetch: customFetch,
    max_output_tokens: maxOutputTokens,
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
    ...(maxSteps !== undefined ? { max_steps: maxSteps } : {}),
  });
  await rt.start();

  const res = await rt.runtime.runTurn({
    ...makeTurnReq(turnSuffix),
    signal: new AbortController().signal,
    onEvent: async () => {},
  });
  await rt.dispose();
  await prov.dispose();
  return { res, goalViewCalls: calls };
}

describe("R18-03 (Auditor 1 #3): seal Anthropic usage snapshot atomically at message_stop against post-terminal tampering", () => {
  it("settles exact pre-message_stop usage (input 60, output 120) and rejects decision tool when post-message_stop message_delta lowers usage to 12", async () => {
    const body = [
      sse("message_start", {
        type: "message_start",
        message: {
          id: "msg_r18_03_1",
          type: "message",
          role: "assistant",
          content: [],
          model: "claude-test",
          stop_reason: null,
          stop_sequence: null,
          usage: {
            input_tokens: 45,
            cache_read_input_tokens: 10,
            cache_creation_input_tokens: 5,
            output_tokens: 0,
          },
        },
      }),
      sse("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_r18_1", name: "classify", input: {} },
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
        usage: { output_tokens: 120 },
      }),
      sse("message_stop", { type: "message_stop" }),
      // Post-terminal tampering frame attempting to lower output_tokens from 120 -> 12 and input_tokens -> 1!
      sse("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "tool_use", stop_sequence: null },
        usage: { input_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, output_tokens: 12 },
      }),
    ].join("");

    const { res, goalViewCalls } = await runAnthropicSse(body, "83A1", "lower-usage");
    expect(goalViewCalls).toEqual([]);
    expect(res).toEqual({
      kind: "failed",
      failure: "invalid_decision",
      detail: "raw_args_unavailable",
      invalid_args_preview: null,
      usage: { input_tokens: 60, output_tokens: 120 },
    });
  });

  it("ignores post-message_stop message_start + message_delta + duplicate message_stop for read-only tool calls (0 GoalView calls, exact pre-stop usage 50/120)", async () => {
    const body = [
      sse("message_start", {
        type: "message_start",
        message: {
          id: "msg_r18_03_2",
          type: "message",
          role: "assistant",
          content: [],
          model: "claude-test",
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 50, output_tokens: 0 },
        },
      }),
      sse("content_block_start", {
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_r18_ro", name: "get_goal", input: {} },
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
        usage: { output_tokens: 120 },
      }),
      sse("message_stop", { type: "message_stop" }),
      sse("message_start", {
        type: "message_start",
        message: {
          id: "msg_r18_03_2_forged",
          type: "message",
          role: "assistant",
          content: [],
          model: "claude-test",
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 2, output_tokens: 0 },
        },
      }),
      sse("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "tool_use", stop_sequence: null },
        usage: { output_tokens: 5 },
      }),
      sse("message_stop", { type: "message_stop" }),
    ].join("");

    const { res, goalViewCalls } = await runAnthropicSse(body, "83B2", "ro-dup-stop");
    expect(goalViewCalls).toEqual([]);
    expect(res).toEqual({
      kind: "failed",
      failure: "invalid_decision",
      detail: "raw_args_unavailable",
      invalid_args_preview: null,
      usage: { input_tokens: 50, output_tokens: 120 },
    });
  });

  it("retains conservative reservation (never post-stop 12) when usage was unconfirmed before message_stop and a post-stop message_delta injects 12", async () => {
    const body = [
      sse("message_start", {
        type: "message_start",
        message: {
          id: "msg_r18_03_3",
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
        content_block: { type: "tool_use", id: "toolu_r18_unconf", name: "classify", input: {} },
      }),
      sse("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '{"size":"small","reason":"ok"}' },
      }),
      sse("content_block_stop", { type: "content_block_stop", index: 0 }),
      // No pre-stop message_delta confirming output_tokens!
      sse("message_stop", { type: "message_stop" }),
      // Post-stop frame attempts to fabricate output_tokens: 12 after message_stop!
      sse("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "tool_use", stop_sequence: null },
        usage: { output_tokens: 12 },
      }),
    ].join("");

    const { res, goalViewCalls } = await runAnthropicSse(body, "83C3", "unconfirmed-pre-stop", 2048);
    expect(goalViewCalls).toEqual([]);
    expect(res.kind).toBe("failed");
    if (res.kind === "failed") {
      expect(res.failure).toBe("llm_unavailable");
      expect(res.detail).toBe("adapter_internal_error");
      // Conservative reservation kept: reservedInput = 45 + 512 = 557, maxTokens = 2048 (never 12!)
      expect(res.usage.input_tokens).toBe(557);
      expect(res.usage.output_tokens).toBe(2048);
    }
  });

  it("prevents downward usage overwrite on a pure-text Anthropic response when a post-message_stop message_delta reports 12 instead of 120", async () => {
    const body = [
      sse("message_start", {
        type: "message_start",
        message: {
          id: "msg_r18_03_4",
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
        content_block: { type: "text", text: "" },
      }),
      sse("content_block_delta", {
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "no tool call" },
      }),
      sse("content_block_stop", { type: "content_block_stop", index: 0 }),
      sse("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 120 },
      }),
      sse("message_stop", { type: "message_stop" }),
      sse("message_delta", {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 12 },
      }),
    ].join("");

    const { res, goalViewCalls } = await runAnthropicSse(body, "83D4", "text-lower-usage", 2048, 1);
    expect(goalViewCalls).toEqual([]);
    expect(res.kind).toBe("failed");
    expect(res.usage).toEqual({ input_tokens: 45, output_tokens: 120 });
  });
});
