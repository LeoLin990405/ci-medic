import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BreakerRegistry,
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type LLMRequestPayload,
  type Logger,
  type TurnEvent,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import { createPiAgentRuntime, setTestSleep } from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FC1";
const TURN_2 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FC2";

const openServers: Server[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  while (openServers.length > 0) {
    const s = openServers.pop()!;
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }
});

type SimpleHandler = (req: IncomingMessage, res: ServerResponse) => void;

function makeInMemoryFetch(handler: SimpleHandler): typeof globalThis.fetch {
  return async (input, init) => {
    const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    const reqHeaders: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => {
      reqHeaders[k.toLowerCase()] = v;
    });
    let statusCode = 200;
    const respHeaders = new Headers();
    const chunks: string[] = [];

    return await new Promise<Response>((resolve, reject) => {
      const fakeReq = {
        url: `${parsed.pathname}${parsed.search}`,
        method: init?.method ?? "GET",
        headers: reqHeaders,
      } as unknown as IncomingMessage;

      const fakeRes = {
        writeHead(code: number, headers?: Record<string, string | string[]>) {
          statusCode = code;
          if (headers) {
            for (const [k, v] of Object.entries(headers)) {
              respHeaders.set(k, Array.isArray(v) ? v.join(", ") : v);
            }
          }
          return fakeRes;
        },
        setHeader(k: string, v: string | string[]) {
          respHeaders.set(k, Array.isArray(v) ? v.join(", ") : v);
        },
        write(chunk: string | Uint8Array) {
          chunks.push(typeof chunk === "string" ? chunk : new TextDecoder("utf-8").decode(chunk));
          return true;
        },
        end(chunk?: string | Uint8Array) {
          if (chunk !== undefined) {
            chunks.push(typeof chunk === "string" ? chunk : new TextDecoder("utf-8").decode(chunk));
          }
          resolve(new Response(chunks.join(""), { status: statusCode, headers: respHeaders }));
          return fakeRes;
        },
      } as unknown as ServerResponse;

      try {
        handler(fakeReq, fakeRes);
      } catch (err) {
        reject(err);
      }
    });
  };
}

async function startServer(
  handler: SimpleHandler,
): Promise<{ url: string; fetch?: typeof globalThis.fetch }> {
  const server = createServer(handler);
  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (err: NodeJS.ErrnoException): void => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = (): void => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(0, "127.0.0.1");
    });
    openServers.push(server);
    const addr = server.address() as AddressInfo;
    return { url: `http://127.0.0.1:${addr.port}` };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    server.close();
    // In sandboxes where loopback bind is denied (EPERM/EACCES), fall back cleanly to
    // in-memory fetch executing the exact same request handler without timing out.
    if (code === "EPERM" || code === "EACCES") {
      return { url: "http://127.0.0.1:19999", fetch: makeInMemoryFetch(handler) };
    }
    throw err;
  }
}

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

describe("R2-03 (A1#3): real adapter preserves pi-ai argumentsError -> batch pre-scan raw_args_unavailable", () => {
  it("blocks malformed Anthropic tool_use JSON as raw_args_unavailable with 0 GoalView calls and 1 completion", async () => {
    vi.stubEnv("NODE_ENV", "test");
    let completionCalls = 0;
    let goalViewCalls = 0;

    const { url, fetch } = await startServer((req, res) => {
      if (req.url?.includes("/count_tokens")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ input_tokens: 40 }));
        return;
      }
      if (req.url?.startsWith("/v1/messages")) {
        completionCalls += 1;
        res.writeHead(200, { "content-type": "text/event-stream" });
        const events = [
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", type: "message", role: "assistant", content: [], model: "claude-test", stop_reason: null, stop_sequence: null, usage: { input_tokens: 40, output_tokens: 1 } } })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "get_goal", input: {} } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: "{malformed json" } })}\n\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: 8 } })}\n\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ];
        res.end(events.join(""));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const created = LLMProviderFactory.create("anthropic", {
      model: "claude-test",
      base_url: url,
      ...(fetch ? { fetch } : {}),
    });
    await created.start();
    const rt = createPiAgentRuntime({
      provider: created.provider,
      goalView: makeGoalView(() => {
        goalViewCalls += 1;
      }),
      breakers: new BreakerRegistry(),
      secrets: { get: (k) => (k === "ANTHROPIC_API_KEY" ? "sk-test-key" : undefined), allValues: () => ["sk-test-key"] },
      logger: makeLogger(),
    });

    const events: TurnEvent[] = [];
    const res = await rt.runTurn({
      ...makeTurnReq({ turn_id: TURN_1 }),
      signal: new AbortController().signal,
      onEvent: async (ev) => {
        events.push(ev);
      },
    });

    await rt.dispose();
    await created.dispose();

    expect(res).toEqual({
      kind: "failed",
      failure: "invalid_decision",
      detail: "raw_args_unavailable",
      invalid_args_preview: null,
      usage: { input_tokens: 40, output_tokens: 8 },
    });
    expect(goalViewCalls).toBe(0);
    expect(completionCalls).toBe(1);
    expect(events.some((e) => e.kind === "tool_returned" && e.ok === false && e.preview === "raw_args_unavailable")).toBe(true);
  });

  it("blocks malformed OpenAI function_call JSON as raw_args_unavailable with 0 GoalView calls and 1 completion", async () => {
    vi.stubEnv("NODE_ENV", "test");
    let completionCalls = 0;
    let goalViewCalls = 0;

    const { url, fetch } = await startServer((req, res) => {
      if (req.url === "/responses/input_tokens") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ input_tokens: 35 }));
        return;
      }
      if (req.url === "/responses") {
        completionCalls += 1;
        res.writeHead(200, { "content-type": "text/event-stream" });
        const events = [
          `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "get_goal", arguments: "" } })}\n\n`,
          `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", delta: "{not_json" })}\n\n`,
          `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", arguments: "{not_json" })}\n\n`,
          `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", item: { type: "function_call", id: "fc_1", call_id: "call_1", name: "get_goal", arguments: "{not_json" } })}\n\n`,
          `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { status: "completed", usage: { input_tokens: 35, output_tokens: 7, total_tokens: 42 } } })}\n\n`,
        ];
        res.end(events.join(""));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const created = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: url,
      ...(fetch ? { fetch } : {}),
    });
    await created.start();
    const rt = createPiAgentRuntime({
      provider: created.provider,
      goalView: makeGoalView(() => {
        goalViewCalls += 1;
      }),
      breakers: new BreakerRegistry(),
      secrets: { get: (k) => (k === "OPENAI_API_KEY" ? "sk-oai-test" : undefined), allValues: () => ["sk-oai-test"] },
      logger: makeLogger(),
    });

    const res = await rt.runTurn({
      ...makeTurnReq({ turn_id: TURN_2 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });

    await rt.dispose();
    await created.dispose();

    expect(res).toEqual({
      kind: "failed",
      failure: "invalid_decision",
      detail: "raw_args_unavailable",
      invalid_args_preview: null,
      usage: { input_tokens: 35, output_tokens: 7 },
    });
    expect(goalViewCalls).toBe(0);
    expect(completionCalls).toBe(1);
  });
});

describe("R2-04 (A1#4): validate provider usage at response boundary without rejecting runTurn", () => {
  it("converts negative/non-integer/NaN provider usage into conservative adapter_internal_error without rejecting", async () => {
    vi.stubEnv("NODE_ENV", "test");

    // 1. Real Anthropic SSE returning negative output_tokens: -5
    const { url, fetch } = await startServer((req, res) => {
      if (req.url?.includes("/count_tokens")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ input_tokens: 50 }));
        return;
      }
      if (req.url?.startsWith("/v1/messages")) {
        res.writeHead(200, { "content-type": "text/event-stream" });
        const events = [
          `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_neg", type: "message", role: "assistant", content: [], model: "claude-test", stop_reason: null, stop_sequence: null, usage: { input_tokens: 50, output_tokens: 0 } } })}\n\n`,
          `event: content_block_start\ndata: ${JSON.stringify({ type: "content_block_start", index: 0, content_block: { type: "tool_use", id: "toolu_1", name: "classify", input: {} } })}\n\n`,
          `event: content_block_delta\ndata: ${JSON.stringify({ type: "content_block_delta", index: 0, delta: { type: "input_json_delta", partial_json: JSON.stringify({ size: "small", reason: "ok" }) } })}\n\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({ type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null }, usage: { output_tokens: -5 } })}\n\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ];
        res.end(events.join(""));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    const created = LLMProviderFactory.create("anthropic", {
      model: "claude-test",
      base_url: url,
      ...(fetch ? { fetch } : {}),
    });
    await created.start();
    const rt1 = createPiAgentRuntime({
      provider: created.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: (k) => (k === "ANTHROPIC_API_KEY" ? "sk-test" : undefined), allValues: () => ["sk-test"] },
      logger: makeLogger(),
    });

    const res1 = await rt1.runTurn({
      ...makeTurnReq({ turn_id: TURN_1 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt1.dispose();
    await created.dispose();

    expect(res1).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "adapter_internal_error",
      invalid_args_preview: null,
      usage: { input_tokens: 562, output_tokens: 2048 },
    });

    // 2. Direct provider returning NaN / float usage -> conservative reserve + adapter_internal_error (no reject)
    const badUsageProvider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r2-04-bad-usage",
      model: "claude",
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
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "c1", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
          usage: { input_tokens: Number.NaN, output_tokens: 1.5 },
          stop_reason: "tool_use",
        };
      },
    };
    const rt2 = createPiAgentRuntime({
      provider: badUsageProvider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    const res2 = await rt2.runTurn({
      ...makeTurnReq({ turn_id: TURN_2 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(res2).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "adapter_internal_error",
      invalid_args_preview: null,
      usage: { input_tokens: 562, output_tokens: 2048 },
    });
  });
});

describe("R2-07 (A1#7): freeze complete completion body (including max_tokens) across retries of a logical step", () => {
  it("never mutates max_tokens on retry; stops with budget_insufficient if frozen body no longer fits", async () => {
    const sentPayloads: LLMRequestPayload[] = [];
    const tightProvider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r2-07-tight",
      model: "claude",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        return { ok: true, input_tokens: 80 };
      },
      async stream(payload) {
        sentPayloads.push(payload);
        return {
          ok: false,
          error_kind: "http_5xx",
          http_status: 503,
          usage: { input_tokens: 45, output_tokens: 6 },
        };
      },
    };

    // Auditor 1 #7 exact numbers: budget=4000, guard=2048 -> usable=1952, reserved=592 -> attempt 1 max_tokens=1360.
    // After attempt 1 consumes 51 tokens, remaining output room is 1309 < 1360 -> MUST NOT mutate max_tokens to 1309!
    const rt = createPiAgentRuntime({
      provider: tightProvider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    setTestSleep(rt, async () => {});

    const res = await rt.runTurn({
      ...makeTurnReq({ turn_id: TURN_1, budget_remaining_tokens: 4000 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });

    expect(sentPayloads).toHaveLength(1);
    expect(sentPayloads[0]!.max_tokens).toBe(1360);
    expect(res).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "budget_insufficient",
      invalid_args_preview: null,
      usage: { input_tokens: 45, output_tokens: 6 },
    });
  });
});

describe("R2-10 (A2-C4): cancel unread non-2xx response bodies in countInputTokens", () => {
  it("cancels unread non-2xx count response body so streams do not leak", async () => {
    vi.stubEnv("NODE_ENV", "test");
    let bodyCancelled = false;
    const fakeStream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("service unavailable"));
      },
      cancel() {
        bodyCancelled = true;
      },
    });
    const fakeFetch: typeof globalThis.fetch = async () =>
      new Response(fakeStream, { status: 503, headers: { "content-type": "text/plain" } });

    const created = LLMProviderFactory.create("anthropic", {
      model: "claude-test",
      base_url: "http://127.0.0.1:19999",
      fetch: fakeFetch,
    });
    await created.start();

    const out = await created.provider.countInputTokens(
      {
        model: "claude-test",
        system: "SYS",
        messages: [{ role: "user", content: "USR" }],
        tools: [],
        tool_choice: "auto",
      },
      { apiKey: "sk-test", signal: new AbortController().signal, timeoutMs: 2000 },
    );
    await created.dispose();

    expect(out).toEqual({ ok: false, error_kind: "http_5xx", http_status: 503 });
    expect(bodyCancelled).toBe(true);
  });
});
