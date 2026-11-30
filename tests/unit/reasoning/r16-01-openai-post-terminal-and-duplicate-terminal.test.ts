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

function sseToolItem(
  outputIndex: number,
  item: { type: "function_call"; id: string; call_id: string; name: string; arguments: string },
): string {
  return [
    `event: response.output_item.added\ndata: ${JSON.stringify({
      type: "response.output_item.added",
      output_index: outputIndex,
      item: { ...item, arguments: "" },
    })}\n\n`,
    `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({
      type: "response.function_call_arguments.delta",
      item_id: item.id,
      output_index: outputIndex,
      delta: item.arguments,
    })}\n\n`,
    `event: response.function_call_arguments.done\ndata: ${JSON.stringify({
      type: "response.function_call_arguments.done",
      item_id: item.id,
      output_index: outputIndex,
      arguments: item.arguments,
    })}\n\n`,
    `event: response.output_item.done\ndata: ${JSON.stringify({
      type: "response.output_item.done",
      output_index: outputIndex,
      item,
    })}\n\n`,
  ].join("");
}

async function runOpenAiSseScenario(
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
    if (url.endsWith("/responses/input_tokens")) {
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

  const prov = LLMProviderFactory.create("openai", {
    model: "gpt-test",
    base_url: `https://oai-r16-01-${suffix}.local/v1`,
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
      get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-r16-01-key-123456" : undefined),
      allValues: () => ["sk-oai-r16-01-key-123456"],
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

describe("R16-01 (Auditor 2 #1): lock OpenAI terminal output reconciliation against post-terminal & duplicate terminal events", () => {
  it("rejects the entire batch (raw_args_unavailable, 0 GoalView calls, 0 decisions) when an extra read-only function_call arrives after response.completed", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const classifyItem = {
      type: "function_call" as const,
      id: "fc_cls_1",
      call_id: "call_cls_1",
      name: "classify",
      arguments: '{"size":"small","reason":"ok"}',
    };
    const postTerminalReadOnly = {
      type: "function_call" as const,
      id: "fc_ro_late",
      call_id: "call_ro_late",
      name: "get_goal",
      arguments: "{}",
    };
    const sse = [
      `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_1", status: "in_progress", model: "gpt-test" } })}\n\n`,
      sseToolItem(0, classifyItem),
      `event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: {
          id: "resp_1",
          status: "completed",
          model: "gpt-test",
          output: [classifyItem],
          usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 },
        },
      })}\n\n`,
      // Post-terminal injected read-only call never confirmed by response.completed.output
      sseToolItem(1, postTerminalReadOnly),
    ].join("");

    const { res, goalViewCalls, completions } = await runOpenAiSseScenario("61A1", sse);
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

  it("rejects the entire batch (raw_args_unavailable, 0 GoalView calls, 0 decisions) when a decision function_call arrives after response.completed", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const readOnlyItem = {
      type: "function_call" as const,
      id: "fc_ro_1",
      call_id: "call_ro_1",
      name: "get_goal",
      arguments: "{}",
    };
    const postTerminalDecision = {
      type: "function_call" as const,
      id: "fc_cls_late",
      call_id: "call_cls_late",
      name: "classify",
      arguments: '{"size":"small","reason":"post-terminal"}',
    };
    const sse = [
      `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_2", status: "in_progress", model: "gpt-test" } })}\n\n`,
      sseToolItem(0, readOnlyItem),
      `event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: {
          id: "resp_2",
          status: "completed",
          model: "gpt-test",
          output: [readOnlyItem],
          usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 },
        },
      })}\n\n`,
      // Post-terminal injected decision call never confirmed by response.completed.output
      sseToolItem(1, postTerminalDecision),
    ].join("");

    const { res, goalViewCalls, completions } = await runOpenAiSseScenario("61B2", sse);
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

  it("rejects the entire batch (raw_args_unavailable, 0 GoalView calls, 0 decisions) when a duplicate response.completed event arrives", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const readOnlyItem = {
      type: "function_call" as const,
      id: "fc_ro_dup",
      call_id: "call_ro_dup",
      name: "get_goal",
      arguments: "{}",
    };
    const classifyItem = {
      type: "function_call" as const,
      id: "fc_cls_dup",
      call_id: "call_cls_dup",
      name: "classify",
      arguments: '{"size":"small","reason":"dup-terminal"}',
    };
    const completedEv = `event: response.completed\ndata: ${JSON.stringify({
      type: "response.completed",
      response: {
        id: "resp_3",
        status: "completed",
        model: "gpt-test",
        output: [readOnlyItem, classifyItem],
        usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 },
      },
    })}\n\n`;
    const sse = [
      `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_3", status: "in_progress", model: "gpt-test" } })}\n\n`,
      sseToolItem(0, readOnlyItem),
      sseToolItem(1, classifyItem),
      completedEv,
      // Duplicate terminal event must poison the batch
      completedEv,
    ].join("");

    const { res, goalViewCalls, completions } = await runOpenAiSseScenario("61C3", sse);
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
