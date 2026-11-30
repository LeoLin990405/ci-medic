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

function makeGoalView(onCall: () => void): GoalView {
  return {
    async getGoal() {
      onCall();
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
      onCall();
      return [];
    },
    async getTaskResult() {
      onCall();
      return null;
    },
    async readPointer() {
      onCall();
      return null;
    },
    async readEvent() {
      onCall();
      return null;
    },
    async listEvents() {
      onCall();
      return [];
    },
  };
}

function makeTurnReq(turnSuffix: string): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user: "USR",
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

function antToolBlockSse(index: number, id: string, name: string, argsJson: string): string {
  return [
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index,
      content_block: { type: "tool_use", id, name, input: {} },
    })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index,
      delta: { type: "input_json_delta", partial_json: argsJson },
    })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({
      type: "content_block_stop",
      index,
    })}\n\n`,
  ].join("");
}

function antMessageStartSse(id: string): string {
  return `event: message_start\ndata: ${JSON.stringify({
    type: "message_start",
    message: {
      id,
      type: "message",
      role: "assistant",
      content: [],
      model: "claude-test",
      stop_reason: null,
      stop_sequence: null,
      usage: { input_tokens: 45, output_tokens: 0 },
    },
  })}\n\n`;
}

function antMessageDeltaSse(stopReason = "tool_use", outputTokens = 12): string {
  return `event: message_delta\ndata: ${JSON.stringify({
    type: "message_delta",
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: { output_tokens: outputTokens },
  })}\n\n`;
}

function antMessageStopSse(): string {
  return `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`;
}

async function runAnthropicSseScenario(
  suffix: string,
  sseBody: string,
): Promise<{
  res: Awaited<ReturnType<ReturnType<typeof AgentRuntimeFactory.create>["runtime"]["runTurn"]>>;
  goalViewCalls: number;
  completions: number;
}> {
  let goalViewCalls = 0;
  let completions = 0;
  const customFetch: typeof globalThis.fetch = async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/v1/messages/count_tokens")) {
      return new Response(JSON.stringify({ input_tokens: 45 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    completions += 1;
    return new Response(sseBody, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };

  const prov = LLMProviderFactory.create("anthropic", {
    model: "claude-test",
    base_url: `https://ant-r17-02-${suffix}.local`,
    fetch: customFetch,
  });
  await prov.start();
  const rt = AgentRuntimeFactory.create("pi", {
    provider: prov.provider,
    goalView: makeGoalView(() => {
      goalViewCalls += 1;
    }),
    breakers: new BreakerRegistry(),
    secrets: {
      get: (k) => (k === "ANTHROPIC_API_KEY" ? "sk-ant-r17-02-key-123456" : undefined),
      allValues: () => ["sk-ant-r17-02-key-123456"],
    },
    logger: makeLogger(),
  });
  await rt.start();
  const res = await rt.runtime.runTurn({
    ...makeTurnReq(suffix),
    signal: new AbortController().signal,
    onEvent: async () => {},
  });
  await rt.dispose();
  await prov.dispose();
  return { res, goalViewCalls, completions };
}

describe("R17-02 (Auditor 1 #2): seal Anthropic tool batch on message_stop against post-terminal & duplicate terminal frames", () => {
  it("rejects the entire batch (raw_args_unavailable, 0 GoalView calls, 0 decisions) when a read-only tool_use block arrives after message_stop", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const sse = [
      antMessageStartSse("msg_r17_1"),
      antToolBlockSse(0, "toolu_cls_1", "classify", '{"size":"small","reason":"ok"}'),
      antMessageDeltaSse("tool_use", 12),
      antMessageStopSse(),
      // Post-terminal injected read-only tool block after message_stop
      antToolBlockSse(1, "toolu_ro_late", "get_goal", "{}"),
    ].join("");

    const { res, goalViewCalls, completions } = await runAnthropicSseScenario("72A1", sse);
    expect(res).toEqual({
      kind: "failed",
      failure: "invalid_decision",
      detail: "raw_args_unavailable",
      invalid_args_preview: null,
      usage: { input_tokens: 45, output_tokens: 12 },
    });
    expect(goalViewCalls).toBe(0);
    expect(completions).toBe(1);
  });

  it("rejects the entire batch (raw_args_unavailable, 0 GoalView calls, 0 decisions) when a decision tool_use block arrives after message_stop", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const sse = [
      antMessageStartSse("msg_r17_2"),
      antToolBlockSse(0, "toolu_ro_1", "get_goal", "{}"),
      antMessageDeltaSse("tool_use", 12),
      antMessageStopSse(),
      // Post-terminal injected decision tool block after message_stop
      antToolBlockSse(1, "toolu_cls_late", "classify", '{"size":"small","reason":"post-stop"}'),
    ].join("");

    const { res, goalViewCalls, completions } = await runAnthropicSseScenario("72B2", sse);
    expect(res).toEqual({
      kind: "failed",
      failure: "invalid_decision",
      detail: "raw_args_unavailable",
      invalid_args_preview: null,
      usage: { input_tokens: 45, output_tokens: 12 },
    });
    expect(goalViewCalls).toBe(0);
    expect(completions).toBe(1);
  });

  it("rejects the entire batch (raw_args_unavailable, 0 GoalView calls, 0 decisions) when a duplicate message_stop event arrives", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const sse = [
      antMessageStartSse("msg_r17_3"),
      antToolBlockSse(0, "toolu_cls_3", "classify", '{"size":"small","reason":"dup-stop"}'),
      antMessageDeltaSse("tool_use", 12),
      antMessageStopSse(),
      // Duplicate terminal frame
      antMessageStopSse(),
    ].join("");

    const { res, goalViewCalls, completions } = await runAnthropicSseScenario("72C3", sse);
    expect(res).toEqual({
      kind: "failed",
      failure: "invalid_decision",
      detail: "raw_args_unavailable",
      invalid_args_preview: null,
      usage: { input_tokens: 45, output_tokens: 12 },
    });
    expect(goalViewCalls).toBe(0);
    expect(completions).toBe(1);
  });

  it("rejects the entire batch (raw_args_unavailable, 0 GoalView calls, 0 decisions) when a post-message_stop content block or message_delta arrives", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const sse = [
      antMessageStartSse("msg_r17_4"),
      antToolBlockSse(0, "toolu_cls_4", "classify", '{"size":"small","reason":"post-delta"}'),
      antMessageDeltaSse("tool_use", 12),
      antMessageStopSse(),
      // Post-terminal content block & message_delta frame after message_stop
      `event: content_block_start\ndata: ${JSON.stringify({
        type: "content_block_start",
        index: 1,
        content_block: { type: "text", text: "" },
      })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        index: 1,
        delta: { type: "text_delta", text: "injected post-terminal text" },
      })}\n\n`,
      `event: content_block_stop\ndata: ${JSON.stringify({
        type: "content_block_stop",
        index: 1,
      })}\n\n`,
      antMessageDeltaSse("end_turn", 12),
    ].join("");

    const { res, goalViewCalls, completions } = await runAnthropicSseScenario("72D4", sse);
    expect(res).toEqual({
      kind: "failed",
      failure: "invalid_decision",
      detail: "raw_args_unavailable",
      invalid_args_preview: null,
      usage: { input_tokens: 45, output_tokens: 12 },
    });
    expect(goalViewCalls).toBe(0);
    expect(completions).toBe(1);
  });
});
