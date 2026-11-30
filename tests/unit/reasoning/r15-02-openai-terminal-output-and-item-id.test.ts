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
    base_url: `https://oai-r15-02-${suffix}.local/v1`,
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
      get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-r15-02-key-123456" : undefined),
      allValues: () => ["sk-oai-r15-02-key-123456"],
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

describe("R15-02 (Auditor 1 #1 & Auditor 2 #3): mandatory OpenAI terminal output reconciliation & item_id enforcement", () => {
  it("rejects the entire batch with raw_args_unavailable (0 GoalView calls, 0 decisions) when response.completed.response.output is empty, missing, or non-array", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const validArgs = '{"size":"small","reason":"ok"}';
    const twoCallPrefix = [
      `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_1", status: "in_progress", model: "gpt-test" } })}\n\n`,
      `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_ro", call_id: "call_ro", name: "get_goal", arguments: "" } })}\n\n`,
      `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "fc_ro", output_index: 0, delta: "{}" })}\n\n`,
      `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: "fc_ro", output_index: 0, arguments: "{}" })}\n\n`,
      `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_ro", call_id: "call_ro", name: "get_goal", arguments: "{}" } })}\n\n`,
      `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 1, item: { type: "function_call", id: "fc_cls", call_id: "call_cls", name: "classify", arguments: "" } })}\n\n`,
      `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "fc_cls", output_index: 1, delta: validArgs })}\n\n`,
      `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: "fc_cls", output_index: 1, arguments: validArgs })}\n\n`,
      `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 1, item: { type: "function_call", id: "fc_cls", call_id: "call_cls", name: "classify", arguments: validArgs } })}\n\n`,
    ].join("");

    const cases: Array<{ label: string; suffix: string; completedResponse: Record<string, unknown> }> = [
      {
        label: "response.completed.response.output is empty array [] despite 2 streamed calls",
        suffix: "2A01",
        completedResponse: {
          id: "resp_1",
          status: "completed",
          model: "gpt-test",
          output: [],
          usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 },
        },
      },
      {
        label: "response.completed.response.output is missing (undefined)",
        suffix: "2A02",
        completedResponse: {
          id: "resp_2",
          status: "completed",
          model: "gpt-test",
          usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 },
        },
      },
      {
        label: "response.completed.response.output is non-array (null)",
        suffix: "2A03",
        completedResponse: {
          id: "resp_3",
          status: "completed",
          model: "gpt-test",
          output: null,
          usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 },
        },
      },
      {
        label: "response.completed.response.output is non-array (object)",
        suffix: "2A04",
        completedResponse: {
          id: "resp_4",
          status: "completed",
          model: "gpt-test",
          output: { unexpected: true },
          usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 },
        },
      },
    ];

    for (const tc of cases) {
      const sse = `${twoCallPrefix}event: response.completed\ndata: ${JSON.stringify({
        type: "response.completed",
        response: tc.completedResponse,
      })}\n\n`;
      const { res, goalViewCalls, completions } = await runOpenAiSseScenario(tc.suffix, sse);
      expect(res, tc.label).toEqual({
        kind: "failed",
        failure: "invalid_decision",
        detail: "raw_args_unavailable",
        invalid_args_preview: null,
        usage: { input_tokens: 45, output_tokens: 12 },
      });
      expect(goalViewCalls, tc.label).toBe(0);
      expect(completions, tc.label).toBe(1);
    }
  });

  it("rejects the entire batch with raw_args_unavailable when delta or arguments.done omits item_id", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const validArgs = '{"size":"small","reason":"ok"}';
    const item = { type: "function_call", id: "fc_1", call_id: "call_1", name: "classify", arguments: validArgs };

    const cases: Array<{ label: string; suffix: string; sse: string }> = [
      {
        label: "response.function_call_arguments.delta omits item_id",
        suffix: "2B01",
        sse: [
          `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_d1", status: "in_progress", model: "gpt-test" } })}\n\n`,
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\n\n`,
          `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", output_index: 0, delta: validArgs })}\n\n`,
          `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_d1", status: "completed", model: "gpt-test", output: [item], usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 } } })}\n\n`,
        ].join(""),
      },
      {
        label: "response.function_call_arguments.done omits item_id",
        suffix: "2B02",
        sse: [
          `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_d2", status: "in_progress", model: "gpt-test" } })}\n\n`,
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\n\n`,
          `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", output_index: 0, arguments: validArgs })}\n\n`,
          `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_d2", status: "completed", model: "gpt-test", output: [item], usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 } } })}\n\n`,
        ].join(""),
      },
      {
        label: "mixed batch: valid get_goal + classify with empty item_id on delta",
        suffix: "2B03",
        sse: [
          `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_d3", status: "in_progress", model: "gpt-test" } })}\n\n`,
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_ro", call_id: "call_ro", name: "get_goal", arguments: "" } })}\n\n`,
          `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "fc_ro", output_index: 0, delta: "{}" })}\n\n`,
          `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_ro", call_id: "call_ro", name: "get_goal", arguments: "{}" } })}\n\n`,
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 1, item: { ...item, arguments: "" } })}\n\n`,
          `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "", output_index: 1, delta: validArgs })}\n\n`,
          `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 1, item })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({
            type: "response.completed",
            response: {
              id: "resp_d3",
              status: "completed",
              model: "gpt-test",
              output: [
                { type: "function_call", id: "fc_ro", call_id: "call_ro", name: "get_goal", arguments: "{}" },
                item,
              ],
              usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 },
            },
          })}\n\n`,
        ].join(""),
      },
    ];

    for (const tc of cases) {
      const { res, goalViewCalls, completions } = await runOpenAiSseScenario(tc.suffix, tc.sse);
      expect(res, tc.label).toEqual({
        kind: "failed",
        failure: "invalid_decision",
        detail: "raw_args_unavailable",
        invalid_args_preview: null,
        usage: { input_tokens: 45, output_tokens: 12 },
      });
      expect(goalViewCalls, tc.label).toBe(0);
      expect(completions, tc.label).toBe(1);
    }
  });
});
