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

function openAiRawArgsSse(rawArgs: string): string {
  return [
    `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_r13_03", status: "in_progress", model: "gpt-test" } })}\n\n`,
    `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "classify", arguments: "" } })}\n\n`,
    `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: "fc_1", output_index: 0, delta: rawArgs })}\n\n`,
    `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: "fc_1", output_index: 0, arguments: rawArgs })}\n\n`,
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "classify", arguments: rawArgs } })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_r13_03", status: "completed", model: "gpt-test", output: [{ type: "function_call", id: "fc_1", call_id: "call_1", name: "classify", arguments: rawArgs }], usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 } } })}\n\n`,
  ].join("");
}

function anthropicRawArgsSse(rawArgs: string, includeStop: boolean): string {
  const lines = [
    `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_r13_03", type: "message", role: "assistant", content: [], model: "claude-test", stop_reason: null, stop_sequence: null, usage: { input_tokens: 50, output_tokens: 1 } } })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "classify", input: {} } })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: rawArgs } })}\n\n`,
  ];
  if (includeStop) {
    lines.push(
      `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
    );
  }
  lines.push(
    `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 14 } })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  );
  return lines.join("");
}

// Both strings fail strict JSON.parse() yet are silently auto-repaired by pi-ai's repairJson():
// 1) Invalid escape sequence `\d` inside JSON string literal.
// 2) Raw U+000A newline control character inside JSON string literal.
const PI_AUTO_REPAIRED_CASES = [
  { label: "invalid escape \\d", raw: '{"size":"small","reason":"path C:\\dir"}' },
  { label: "raw newline control char", raw: '{"size":"small","reason":"line1\nline2"}' },
] as const;

describe("R13-03 (Auditor 2 #1): strict raw stream tool JSON validation & Anthropic content_block_stop", () => {
  it("rejects OpenAI function_call raw JSON that fails strict JSON.parse even when pi auto-repairs it", async () => {
    vi.stubEnv("NODE_ENV", "test");

    for (const [idx, tc] of PI_AUTO_REPAIRED_CASES.entries()) {
      expect(() => JSON.parse(tc.raw)).toThrow();

      let completions = 0;
      let goalViewCalls = 0;
      const customFetch: typeof globalThis.fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/responses/input_tokens")) {
          return new Response(JSON.stringify({ input_tokens: 45 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        completions += 1;
        return new Response(openAiRawArgsSse(tc.raw), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      };

      const prov = LLMProviderFactory.create("openai", {
        model: "gpt-test",
        base_url: `https://oai-r13-03-${idx}.local/v1`,
        fetch: customFetch,
      });
      await prov.start();
      const rt = AgentRuntimeFactory.create("pi", {
        provider: prov.provider,
        goalView: makeGoalView(() => {
          goalViewCalls += 1;
        }),
        breakers: new BreakerRegistry(),
        secrets: { get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-r13-03" : undefined), allValues: () => ["sk-oai-r13-03"] },
        logger: makeLogger(),
      });
      await rt.start();

      const events: TurnEvent[] = [];
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(`3A0${idx}`),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });
      await rt.dispose();
      await prov.dispose();

      expect(res, tc.label).toEqual({
        kind: "failed",
        failure: "invalid_decision",
        detail: "raw_args_unavailable",
        invalid_args_preview: null,
        usage: { input_tokens: 45, output_tokens: 12 },
      });
      expect(completions).toBe(1);
      expect(goalViewCalls).toBe(0);
      expect(
        events.some((e) => e.kind === "tool_returned" && e.ok === false && e.preview === "raw_args_unavailable"),
      ).toBe(true);
    }
  });

  it("rejects Anthropic tool_use raw JSON that fails strict JSON.parse even when pi auto-repairs it", async () => {
    vi.stubEnv("NODE_ENV", "test");

    for (const [idx, tc] of PI_AUTO_REPAIRED_CASES.entries()) {
      expect(() => JSON.parse(tc.raw)).toThrow();

      let completions = 0;
      let goalViewCalls = 0;
      const customFetch: typeof globalThis.fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/count_tokens")) {
          return new Response(JSON.stringify({ input_tokens: 50 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        completions += 1;
        return new Response(anthropicRawArgsSse(tc.raw, true), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      };

      const prov = LLMProviderFactory.create("anthropic", {
        model: "claude-test",
        base_url: `https://ant-r13-03-${idx}.local`,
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
          get: (k) => (k === "ANTHROPIC_API_KEY" ? "sk-ant-r13-03" : undefined),
          allValues: () => ["sk-ant-r13-03"],
        },
        logger: makeLogger(),
      });
      await rt.start();

      const events: TurnEvent[] = [];
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(`3B0${idx}`),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });
      await rt.dispose();
      await prov.dispose();

      expect(res, tc.label).toEqual({
        kind: "failed",
        failure: "invalid_decision",
        detail: "raw_args_unavailable",
        invalid_args_preview: null,
        usage: { input_tokens: 50, output_tokens: 14 },
      });
      expect(completions).toBe(1);
      expect(goalViewCalls).toBe(0);
      expect(
        events.some((e) => e.kind === "tool_returned" && e.ok === false && e.preview === "raw_args_unavailable"),
      ).toBe(true);
    }
  });

  it("rejects the entire batch when Anthropic omits content_block_stop on a tool_use block (single and mixed batch)", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const scenarios: Array<{ label: string; sse: string }> = [
      {
        label: "complete JSON but missing content_block_stop",
        sse: anthropicRawArgsSse('{"size":"small","reason":"missing stop"}', false),
      },
      {
        label: "truncated JSON with missing content_block_stop",
        sse: anthropicRawArgsSse('{"size":"small","reason":"unclosed', false),
      },
      {
        label: "mixed batch: closed get_goal + unclosed classify blocks entire batch with 0 GoalView calls",
        sse: [
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_mix", type: "message", role: "assistant", content: [], model: "claude-test", stop_reason: null, stop_sequence: null, usage: { input_tokens: 50, output_tokens: 1 } } })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_ro", name: "get_goal", input: {} } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{}" } })}\n\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "toolu_dec", name: "classify", input: {} } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"size":"small","reason":"ok"}' } })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 14 } })}\n\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ].join(""),
      },
    ];

    for (const [idx, sc] of scenarios.entries()) {
      let completions = 0;
      let goalViewCalls = 0;
      const customFetch: typeof globalThis.fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.includes("/count_tokens")) {
          return new Response(JSON.stringify({ input_tokens: 50 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        completions += 1;
        return new Response(sc.sse, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      };

      const prov = LLMProviderFactory.create("anthropic", {
        model: "claude-test",
        base_url: `https://ant-r13-03-stop-${idx}.local`,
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
          get: (k) => (k === "ANTHROPIC_API_KEY" ? "sk-ant-r13-03" : undefined),
          allValues: () => ["sk-ant-r13-03"],
        },
        logger: makeLogger(),
      });
      await rt.start();

      const res = await rt.runtime.runTurn({
        ...makeTurnReq(`3C0${idx}`),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await prov.dispose();

      expect(res, sc.label).toEqual({
        kind: "failed",
        failure: "invalid_decision",
        detail: "raw_args_unavailable",
        invalid_args_preview: null,
        usage: { input_tokens: 50, output_tokens: 14 },
      });
      expect(completions).toBe(1);
      expect(goalViewCalls).toBe(0);
    }
  });
});
