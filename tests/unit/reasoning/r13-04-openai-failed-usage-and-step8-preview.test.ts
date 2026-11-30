import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type Logger,
  type TurnEvent,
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

function makeGoalView(onGetGoal?: () => void): GoalView {
  return {
    async getGoal() {
      onGetGoal?.();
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

function makeTurnReq(turnSuffix: string, overrides: Partial<TurnRequest> = {}): TurnRequest {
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
    ...overrides,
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
    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: `resp_${callId}`, status: "completed", model: "gpt-test", output: [item], usage: { input_tokens: 50, output_tokens: 10, total_tokens: 60 } } })}\n\n`,
  ].join("");
}

describe("R13-04 (Auditor 2 #3 & #4): OpenAI response.failed usage & step-8 denied known-tool preview", () => {
  it("extracts valid numeric usage from OpenAI response.failed without retrying, and keeps conservative reserve on missing/invalid usage (A2 #3)", async () => {
    vi.stubEnv("NODE_ENV", "test");

    // 1. Valid numeric usage in response.failed: (80, 10) instead of conservative reserve (592, 2048).
    let validFailCompletions = 0;
    const validFailFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/responses/input_tokens")) {
        return new Response(JSON.stringify({ input_tokens: 80 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      validFailCompletions += 1;
      const sse = [
        `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_fail_1", status: "in_progress", model: "gpt-test" } })}\n\n`,
        `event: response.failed\ndata: ${JSON.stringify({
          type: "response.failed",
          response: {
            id: "resp_fail_1",
            status: "failed",
            error: { code: "server_error", message: "transient model failure" },
            usage: { input_tokens: 80, output_tokens: 10, total_tokens: 90 },
          },
        })}\n\n`,
      ].join("");
      return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
    };

    const prov1 = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "https://oai-r13-04-valid.local/v1",
      fetch: validFailFetch,
    });
    await prov1.start();
    const rt1 = AgentRuntimeFactory.create("pi", {
      provider: prov1.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-r13-04" : undefined), allValues: () => ["sk-oai-r13-04"] },
      logger: makeLogger(),
    });
    await rt1.start();

    const resValid = await rt1.runtime.runTurn({
      ...makeTurnReq("4A01"),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt1.dispose();
    await prov1.dispose();

    expect(validFailCompletions).toBe(1);
    expect(resValid).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "retries_exhausted",
      invalid_args_preview: null,
      usage: { input_tokens: 80, output_tokens: 10 },
    });

    // 2. Invalid/missing usage in response.failed: stays conservative (592, 2048) and does NOT retry.
    for (const [idx, badUsage] of [null, { input_tokens: -5, output_tokens: 10 }].entries()) {
      let badCompletions = 0;
      const badFetch: typeof globalThis.fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/responses/input_tokens")) {
          return new Response(JSON.stringify({ input_tokens: 80 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        badCompletions += 1;
        const sse = [
          `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: `resp_fail_bad_${idx}`, status: "in_progress", model: "gpt-test" } })}\n\n`,
          `event: response.failed\ndata: ${JSON.stringify({
            type: "response.failed",
            response: {
              id: `resp_fail_bad_${idx}`,
              status: "failed",
              error: { code: "server_error", message: "failure without valid usage" },
              usage: badUsage,
            },
          })}\n\n`,
        ].join("");
        return new Response(sse, { status: 200, headers: { "content-type": "text/event-stream" } });
      };

      const provBad = LLMProviderFactory.create("openai", {
        model: "gpt-test",
        base_url: `https://oai-r13-04-bad-${idx}.local/v1`,
        fetch: badFetch,
      });
      await provBad.start();
      const rtBad = AgentRuntimeFactory.create("pi", {
        provider: provBad.provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets: { get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-r13-04" : undefined), allValues: () => ["sk-oai-r13-04"] },
        logger: makeLogger(),
      });
      await rtBad.start();

      const resBad = await rtBad.runtime.runTurn({
        ...makeTurnReq(`4B0${idx}`),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rtBad.dispose();
      await provBad.dispose();

      expect(badCompletions).toBe(1);
      expect(resBad).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "retries_exhausted",
        invalid_args_preview: null,
        // reserve for input=80: ceil(80 * 1.15) + 500 = 92 + 500 = 592; max_tokens = 2048
        usage: { input_tokens: 592, output_tokens: 2048 },
      });
    }
  });

  it("keeps canonical schema preview '{}' for step-8 denied get_goal while preserving unknown_tool outbound replay (A2 #4)", async () => {
    vi.stubEnv("NODE_ENV", "test");

    // Part 1: 8-step repeated get_goal -> 7 executed + 1 denied, ALL 8 audit tool_called previews === "{}".
    let stepCalls = 0;
    let getGoalCalls = 0;
    const customFetch8: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/responses/input_tokens")) {
        return new Response(JSON.stringify({ input_tokens: 50 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      stepCalls += 1;
      return new Response(openAiToolCallSse(`call_g_${stepCalls}`, "get_goal", {}), {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const prov8 = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "https://oai-r13-04-step8.local/v1",
      fetch: customFetch8,
    });
    await prov8.start();
    const rt8 = AgentRuntimeFactory.create("pi", {
      provider: prov8.provider,
      goalView: makeGoalView(() => {
        getGoalCalls += 1;
      }),
      breakers: new BreakerRegistry(),
      secrets: { get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-r13-04" : undefined), allValues: () => ["sk-oai-r13-04"] },
      logger: makeLogger(),
    });
    await rt8.start();

    const events8: TurnEvent[] = [];
    const res8 = await rt8.runtime.runTurn({
      ...makeTurnReq("4C01"),
      signal: new AbortController().signal,
      onEvent: async (ev) => {
        events8.push(ev);
      },
    });
    await rt8.dispose();
    await prov8.dispose();

    expect(stepCalls).toBe(8);
    expect(getGoalCalls).toBe(7);
    expect(res8.kind).toBe("failed");
    if (res8.kind === "failed") {
      expect(res8.failure).toBe("agent_step_limit");
      expect(res8.detail).toBe("step_limit");
    }

    const calledEvents = events8.filter((e) => e.kind === "tool_called");
    const returnedEvents = events8.filter((e) => e.kind === "tool_returned");
    expect(calledEvents).toHaveLength(8);
    expect(returnedEvents).toHaveLength(8);
    // All 8 steps share the exact same R25 (tool, preview) signature!
    for (const ev of calledEvents) {
      expect(ev.tool).toBe("get_goal");
      expect(ev.preview).toBe("{}");
    }
    for (let i = 0; i < 7; i += 1) {
      expect(returnedEvents[i]?.ok).toBe(true);
    }
    expect(returnedEvents[7]?.ok).toBe(false);
    expect(returnedEvents[7]?.preview).toBe("tool_not_allowed");

    // Part 2: Narrowed mode rejects get_goal on step 1 -> canonical "{}" audit preview,
    // while step 2 outbound replay STILL uses unknown_tool + {"_omitted":"unknown_tool"},
    // AND truly unknown tool (shell_exec) STILL gets unknown_tool in both audit & replay.
    const capturedCompletionBodies: string[] = [];
    let narrowedSteps = 0;
    const narrowedFetch: typeof globalThis.fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/responses/input_tokens")) {
        return new Response(JSON.stringify({ input_tokens: 50 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      capturedCompletionBodies.push(typeof init?.body === "string" ? init.body : "");
      narrowedSteps += 1;
      if (narrowedSteps === 1) {
        return new Response(openAiToolCallSse("call_n_1", "get_goal", {}), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      if (narrowedSteps === 2) {
        return new Response(openAiToolCallSse("call_n_2", "shell_exec", { cmd: "id" }), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      }
      return new Response(
        openAiToolCallSse("call_n_3", "stop", { reason_code: "bad_input", summary: "done" }),
        { status: 200, headers: { "content-type": "text/event-stream" } },
      );
    };

    const provN = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "https://oai-r13-04-narrow.local/v1",
      fetch: narrowedFetch,
    });
    await provN.start();
    const rtN = AgentRuntimeFactory.create("pi", {
      provider: provN.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-r13-04" : undefined), allValues: () => ["sk-oai-r13-04"] },
      logger: makeLogger(),
    });
    await rtN.start();

    const eventsN: TurnEvent[] = [];
    const resN = await rtN.runtime.runTurn({
      ...makeTurnReq("4D01", { tool_mode: "narrowed", allowed_tools: ["finish", "stop"] }),
      signal: new AbortController().signal,
      onEvent: async (ev) => {
        eventsN.push(ev);
      },
    });
    await rtN.dispose();
    await provN.dispose();

    expect(resN.kind).toBe("decision");
    const calledN = eventsN.filter((e) => e.kind === "tool_called");
    // Known but denied get_goal keeps canonical schema preview "{}"
    expect(calledN[0]?.tool).toBe("get_goal");
    expect(calledN[0]?.preview).toBe("{}");
    // Truly unknown shell_exec stays unknown_tool + {"_omitted":"unknown_tool"}
    expect(calledN[1]?.tool).toBe("unknown_tool");
    expect(calledN[1]?.preview).toBe('{"_omitted":"unknown_tool"}');
    // Outbound replay on step 2 STILL projects denied get_goal as unknown_tool
    expect(capturedCompletionBodies[1]).toContain('"name":"unknown_tool"');
    expect(capturedCompletionBodies[1]).toContain('\\"_omitted\\":\\"unknown_tool\\"');
  });
});
