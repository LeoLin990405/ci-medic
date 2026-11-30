import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type Logger,
  type MonotonicClock,
  type SecretProvider,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";

afterEach(() => {
  vi.restoreAllMocks();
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
        allowed_scope: ["get_goal", "classify", "stop"],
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
    allowed_tools: ["get_goal", "classify", "stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 30_000,
  };
}

/** Builds SSE payload whose final terminal event ends with a SINGLE `\r` (caller appends `\n` or `\n\r\n`). */
function buildTerminalEndingInCr(kind: "openai" | "anthropic"): Buffer {
  if (kind === "openai") {
    const item = {
      type: "function_call",
      id: "fc_r24_02",
      call_id: "call_r24_02",
      name: "classify",
      arguments: '{"size":"small","reason":"ok"}',
    };
    const sse =
      [
        `event: response.created\r\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_r24_02", status: "in_progress", model: "gpt-test" } })}\r\n\r\n`,
        `event: response.output_item.added\r\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\r\n\r\n`,
        `event: response.function_call_arguments.delta\r\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments })}\r\n\r\n`,
        `event: response.function_call_arguments.done\r\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments })}\r\n\r\n`,
        `event: response.output_item.done\r\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\r\n\r\n`,
        `event: response.completed\r\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_r24_02", status: "completed", model: "gpt-test", output: [item], usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 } } })}\r`,
      ].join("");
    return Buffer.from(sse, "utf8");
  }

  const sse =
    [
      `event: message_start\r\ndata: ${JSON.stringify({
        type: "message_start",
        message: {
          id: "msg_r24_02",
          type: "message",
          role: "assistant",
          model: "claude-test",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 45, output_tokens: 0 },
        },
      })}\r\n\r\n`,
      `event: content_block_start\r\ndata: ${JSON.stringify({
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_r24_02", name: "classify", input: {} },
      })}\r\n\r\n`,
      `event: content_block_delta\r\ndata: ${JSON.stringify({
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '{"size":"small","reason":"ok"}' },
      })}\r\n\r\n`,
      `event: content_block_stop\r\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\r\n\r\n`,
      `event: message_delta\r\ndata: ${JSON.stringify({
        type: "message_delta",
        delta: { stop_reason: "tool_use", stop_sequence: null },
        usage: { output_tokens: 12 },
      })}\r\n\r\n`,
      `event: message_stop\r\ndata: ${JSON.stringify({ type: "message_stop" })}\r`,
    ].join("");
  return Buffer.from(sse, "utf8");
}

function makeChunkFetch(
  kind: "openai" | "anthropic",
  chunks: ReadonlyArray<Buffer | "hold">,
  onHeld?: () => void,
): typeof globalThis.fetch {
  return async (input) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    if (url.endsWith("/input_tokens") || url.endsWith("/count_tokens")) {
      return new Response(JSON.stringify({ input_tokens: 45 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    let idx = 0;
    const stream = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          if (idx >= chunks.length) {
            controller.close();
            return;
          }
          const item = chunks[idx++]!;
          if (item === "hold") {
            onHeld?.();
            return new Promise<void>(() => {});
          }
          controller.enqueue(new Uint8Array(item.buffer, item.byteOffset, item.byteLength));
        },
      },
      { highWaterMark: 0 },
    );
    return new Response(stream, {
      status: 200,
      headers: { "content-type": "text/event-stream" },
    });
  };
}

describe("R24-02 (A1 #2 & A2 #2): preserve pending trailing CR across empty decoded chunks in SSE validator", () => {
  it("rejects single-CRLF unterminated trailing SSE frame identically with and without an intervening 0-byte chunk on EOF (OpenAI & Anthropic)", async () => {
    for (const kind of ["openai", "anthropic"] as const) {
      const prefixEndingInCr = buildTerminalEndingInCr(kind);
      const lf = Buffer.from("\n", "ascii");

      for (const mode of ["direct-crlf-split", "empty-chunk-between-cr-and-lf"] as const) {
        vi.stubEnv("NODE_ENV", "test");
        const secretName = kind === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
        const key = kind === "anthropic" ? `sk-ant-r24-02-${mode}` : `sk-r24-02-${mode}`;
        let getGoalCalls = 0;

        const chunks =
          mode === "direct-crlf-split"
            ? [prefixEndingInCr, lf]
            : [prefixEndingInCr, Buffer.alloc(0), lf];

        const prov = LLMProviderFactory.create(kind, {
          model: kind === "anthropic" ? "claude-test" : "gpt-test",
          base_url:
            kind === "anthropic"
              ? `http://ant-r24-02-eof-${mode}.local`
              : `http://oai-r24-02-eof-${mode}.local/v1`,
          fetch: makeChunkFetch(kind, chunks),
        });
        await prov.start();
        const clock: MonotonicClock = { now: () => 50_000 };
        const secrets: SecretProvider = {
          get: (k) => (k === secretName ? key : undefined),
          allValues: () => [key],
        };
        const rt = AgentRuntimeFactory.create("pi", {
          provider: prov.provider,
          goalView: makeGoalView(() => {
            getGoalCalls += 1;
          }),
          breakers: new BreakerRegistry(clock),
          clock,
          secrets,
          logger: makeLogger(),
        });
        await rt.start();

        const res = await rt.runtime.runTurn({
          ...makeTurnReq(`${kind === "anthropic" ? "A" : "O"}${mode === "direct-crlf-split" ? "1" : "2"}42`),
          signal: new AbortController().signal,
          onEvent: async () => {},
        });
        await rt.dispose();
        await prov.dispose();

        expect(getGoalCalls, `${kind}/${mode} 0 tools`).toBe(0);
        expect(res, `${kind}/${mode} conservative settlement`).toEqual({
          kind: "failed",
          failure: "llm_unavailable",
          detail: "adapter_internal_error",
          invalid_args_preview: null,
          usage: { input_tokens: 557, output_tokens: 2048 },
        });
      }
    }
  });

  it("never seals usage from [CR, 0-byte chunk, LF] before kill, retaining conservative 557/2048 on BOTH OpenAI & Anthropic while still accepting complete CRLF+CRLF frames with empty chunks", async () => {
    for (const kind of ["openai", "anthropic"] as const) {
      const prefixEndingInCr = buildTerminalEndingInCr(kind);
      const secretName = kind === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";

      // 1) Kill after [prefixEndingInCr, empty, "\n", "hold"] -> MUST retain conservative 557/2048
      {
        vi.stubEnv("NODE_ENV", "test");
        const key = kind === "anthropic" ? "sk-ant-r24-02-kill" : "sk-r24-02-kill";
        let getGoalCalls = 0;
        let resolveHeld!: () => void;
        const held = new Promise<void>((r) => {
          resolveHeld = r;
        });

        const prov = LLMProviderFactory.create(kind, {
          model: kind === "anthropic" ? "claude-test" : "gpt-test",
          base_url:
            kind === "anthropic"
              ? "http://ant-r24-02-kill.local"
              : "http://oai-r24-02-kill.local/v1",
          fetch: makeChunkFetch(
            kind,
            [
              prefixEndingInCr,
              Buffer.alloc(0),
              Buffer.from("\n", "ascii"),
              Buffer.from(":keepalive-after-single-crlf\n", "ascii"),
              Buffer.from(":keepalive-2\n", "ascii"),
              "hold",
            ],
            resolveHeld,
          ),
        });
        await prov.start();
        const clock: MonotonicClock = { now: () => 50_000 };
        const secrets: SecretProvider = {
          get: (k) => (k === secretName ? key : undefined),
          allValues: () => [key],
        };
        const rt = AgentRuntimeFactory.create("pi", {
          provider: prov.provider,
          goalView: makeGoalView(() => {
            getGoalCalls += 1;
          }),
          breakers: new BreakerRegistry(clock),
          clock,
          secrets,
          logger: makeLogger(),
        });
        await rt.start();

        const ac = new AbortController();
        const turnPromise = rt.runtime.runTurn({
          ...makeTurnReq(`${kind === "anthropic" ? "A" : "O"}K42`),
          signal: ac.signal,
          onEvent: async () => {},
        });

        await held;
        ac.abort("kill");
        const res = await turnPromise;
        await rt.dispose();
        await prov.dispose();

        expect(getGoalCalls, `${kind}/kill 0 tools`).toBe(0);
        expect(res, `${kind}/kill conservative settlement`).toEqual({
          kind: "aborted",
          abort_reason: "kill",
          usage: { input_tokens: 557, output_tokens: 2048 },
        });
      }

      // 2) Control: complete CRLF + CRLF with empty chunks between CR and LF succeeds with 45/12
      {
        vi.stubEnv("NODE_ENV", "test");
        const key = kind === "anthropic" ? "sk-ant-r24-02-ok" : "sk-r24-02-ok";
        const prov = LLMProviderFactory.create(kind, {
          model: kind === "anthropic" ? "claude-test" : "gpt-test",
          base_url:
            kind === "anthropic"
              ? "http://ant-r24-02-ok.local"
              : "http://oai-r24-02-ok.local/v1",
          fetch: makeChunkFetch(kind, [
            prefixEndingInCr,
            Buffer.alloc(0),
            Buffer.from("\n\r", "ascii"),
            Buffer.alloc(0),
            Buffer.from("\n", "ascii"),
          ]),
        });
        await prov.start();
        const clock: MonotonicClock = { now: () => 50_000 };
        const secrets: SecretProvider = {
          get: (k) => (k === secretName ? key : undefined),
          allValues: () => [key],
        };
        const rt = AgentRuntimeFactory.create("pi", {
          provider: prov.provider,
          goalView: makeGoalView(),
          breakers: new BreakerRegistry(clock),
          clock,
          secrets,
          logger: makeLogger(),
        });
        await rt.start();

        const res = await rt.runtime.runTurn({
          ...makeTurnReq(`${kind === "anthropic" ? "A" : "O"}C42`),
          signal: new AbortController().signal,
          onEvent: async () => {},
        });
        await rt.dispose();
        await prov.dispose();

        expect(res.kind, `${kind}/complete-crlf-crlf`).toBe("decision");
        expect(res.usage, `${kind}/complete-crlf-crlf usage`).toEqual({
          input_tokens: 45,
          output_tokens: 12,
        });
      }
    }
  });
});
