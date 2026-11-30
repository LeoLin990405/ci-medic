import http from "node:http";
import { Duplex } from "node:stream";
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
  type TurnEvent,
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

function makeTurnReq(turnSuffix: string, deadlineMs = 30_000): TurnRequest {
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
    deadline_ms: deadlineMs,
  };
}

function encodeHttpChunk(data: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from(`${data.byteLength.toString(16)}\r\n`, "ascii"),
    data,
    Buffer.from("\r\n", "ascii"),
  ]);
}

function makeChunkedHeaders(contentType: string): Buffer {
  return Buffer.from(
    [
      "HTTP/1.1 200 OK",
      `Content-Type: ${contentType}`,
      "Transfer-Encoding: chunked",
      "Connection: close",
      "",
      "",
    ].join("\r\n"),
    "ascii",
  );
}

class PullStreamingHttpSocket extends Duplex {
  connecting = true;
  readonly writtenChunks: Buffer[] = [];
  bodyBytesPushed = 0;
  chunksPushed = 0;
  private requestReceived = false;
  private headersSent = false;
  private finished = false;
  private readonly headersBuf: Buffer;
  private readonly nextBodyChunk: (index: number) => Buffer | null;

  constructor(headersBuf: Buffer, nextBodyChunk: (index: number) => Buffer | null) {
    super();
    this.headersBuf = headersBuf;
    this.nextBodyChunk = nextBodyChunk;
  }

  setTimeout(): this {
    return this;
  }
  setNoDelay(): this {
    return this;
  }
  setKeepAlive(): this {
    return this;
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }

  completeHandshake(): void {
    if (this.destroyed || !this.connecting) return;
    this.connecting = false;
    this.emit("connect");
  }

  private pump(): void {
    if (this.destroyed || this.finished || !this.requestReceived) return;
    if (!this.headersSent) {
      this.headersSent = true;
      if (!this.push(this.headersBuf)) return;
    }
    while (!this.destroyed && !this.finished) {
      const next = this.nextBodyChunk(this.chunksPushed);
      if (next === null) {
        this.finished = true;
        this.push(Buffer.from("0\r\n\r\n", "ascii"));
        this.push(null);
        return;
      }
      this.chunksPushed += 1;
      this.bodyBytesPushed += next.byteLength;
      if (!this.push(encodeHttpChunk(next))) {
        return;
      }
    }
  }

  override _read(): void {
    this.pump();
  }

  override _write(
    chunk: Buffer | string,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, encoding) : Buffer.from(chunk);
    this.writtenChunks.push(buf);
    callback();
    if (!this.requestReceived) {
      const full = Buffer.concat(this.writtenChunks).toString("utf8");
      const headerEnd = full.indexOf("\r\n\r\n");
      if (headerEnd !== -1) {
        const headerPart = full.slice(0, headerEnd);
        const clMatch = /content-length:\s*(\d+)/i.exec(headerPart);
        const expectedLen = clMatch ? Number(clMatch[1]) : 0;
        const bodyBytes = Buffer.byteLength(full.slice(headerEnd + 4), "utf8");
        if (bodyBytes >= expectedLen) {
          this.requestReceived = true;
          this.pump();
        }
      }
    }
  }
}

function buildOkCountChunk(inputTokens: number): Buffer {
  return Buffer.from(JSON.stringify({ input_tokens: inputTokens }), "utf8");
}

function buildOpenAiClassifySseWithCrlf(): string {
  const item = {
    type: "function_call",
    id: "fc_r21_02_crlf",
    call_id: "call_r21_02_crlf",
    name: "classify",
    arguments: '{"size":"small","reason":"split-crlf"}',
  };
  return [
    `event: response.created\r\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_r21_02", status: "in_progress", model: "gpt-test" } })}\r\n\r\n`,
    `event: response.output_item.added\r\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\r\n\r\n`,
    `event: response.function_call_arguments.delta\r\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments })}\r\n\r\n`,
    `event: response.function_call_arguments.done\r\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments })}\r\n\r\n`,
    `event: response.output_item.done\r\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\r\n\r\n`,
    `event: response.completed\r\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_r21_02", status: "completed", model: "gpt-test", output: [item], usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 } } })}\r\n\r\n`,
  ].join("");
}

function buildAnthropicClassifySseWithCrlf(): string {
  return [
    `event: message_start\r\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_r21_02",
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
      content_block: { type: "tool_use", id: "toolu_r21_02", name: "classify", input: {} },
    })}\r\n\r\n`,
    `event: content_block_delta\r\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: '{"size":"small","reason":"split-crlf"}' },
    })}\r\n\r\n`,
    `event: content_block_stop\r\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\r\n\r\n`,
    `event: message_delta\r\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: { output_tokens: 12 },
    })}\r\n\r\n`,
    `event: message_stop\r\ndata: ${JSON.stringify({ type: "message_stop" })}\r\n\r\n`,
  ].join("");
}

/** Splits `text` at every `\r\n` boundary so `\r` ends chunk N and `\n` begins chunk N+1. */
function splitAcrossEveryCrlf(text: string): Buffer[] {
  const parts: Buffer[] = [];
  let cursor = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 13 /* \r */ && text.charCodeAt(i + 1) === 10 /* \n */) {
      parts.push(Buffer.from(text.slice(cursor, i + 1), "utf8"));
      cursor = i + 1;
    }
  }
  if (cursor < text.length) {
    parts.push(Buffer.from(text.slice(cursor), "utf8"));
  }
  return parts;
}

describe("R21-02 (A1 #1 & A2 #2): O(N) incremental SSE scanning, single-line/event caps, split CRLF, and cooperative yield", () => {
  it("aborts multi-chunk newline-less 2 MiB SSE line immediately at the 256 KiB line cap in O(1) time/memory with 0 tools and closed socket", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const key = "sk-r21-02-longline-11111111";
    const chunk1k = Buffer.from("a".repeat(1024), "utf8");
    const prefixChunk = Buffer.from("data: ", "utf8");
    const totalChunks = 2048; // 2 MiB with zero newlines
    const sockets: PullStreamingHttpSocket[] = [];
    let getGoalCalls = 0;

    vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
      const idx = sockets.length;
      const sock =
        idx === 0
          ? new PullStreamingHttpSocket(makeChunkedHeaders("application/json"), (c) =>
              c === 0 ? buildOkCountChunk(45) : null,
            )
          : new PullStreamingHttpSocket(makeChunkedHeaders("text/event-stream"), (c) => {
              if (c === 0) return prefixChunk;
              if (c <= totalChunks) return chunk1k;
              return null;
            });
      sockets.push(sock);
      queueMicrotask(() => sock.completeHandshake());
      return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
    });

    const realClock: MonotonicClock = { now: () => performance.now() };
    const secrets: SecretProvider = {
      get: (k) => (k === "OPENAI_API_KEY" ? key : undefined),
      allValues: () => [key],
    };

    const prov = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://oai-r21-02-longline.local/v1",
      attempt_timeout_ms: 5000,
    });
    await prov.start();
    const rt = AgentRuntimeFactory.create("pi", {
      provider: prov.provider,
      goalView: makeGoalView(() => {
        getGoalCalls += 1;
      }),
      breakers: new BreakerRegistry(realClock),
      clock: realClock,
      secrets,
      logger: makeLogger(),
    });
    await rt.start();

    const events: TurnEvent[] = [];
    const startedAt = performance.now();
    const res = await rt.runtime.runTurn({
      ...makeTurnReq("22A1", 1500),
      signal: new AbortController().signal,
      onEvent: async (ev) => {
        events.push(ev);
      },
    });
    const elapsedMs = performance.now() - startedAt;

    expect(sockets).toHaveLength(2);
    // Socket must already be destroyed BEFORE dispose() and well before 2 MiB was pushed.
    expect(sockets[1]!.destroyed).toBe(true);
    expect(sockets[1]!.bodyBytesPushed).toBeLessThan(512 * 1024);
    expect(elapsedMs).toBeLessThan(1000);
    expect(getGoalCalls).toBe(0);
    expect(events).toHaveLength(0);
    expect(res).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "retries_exhausted",
      invalid_args_preview: null,
      usage: { input_tokens: 557, output_tokens: 2048 },
    });

    await rt.dispose();
    await prov.dispose();
  });

  it("aborts multi-line single SSE event exceeding the 512 KiB event cap with socket destroyed before dispose and 0 tools", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const key = "sk-r21-02-longevent-22222222";
    // Each `data:` line is only 8 KiB (well below 256 KiB line cap), with NO blank-line separator.
    const dataLine8k = Buffer.from(`data: ${"b".repeat(8192)}\n`, "utf8");
    const totalLines = 128; // 1 MiB single event (> 512 KiB event cap)
    const sockets: PullStreamingHttpSocket[] = [];
    let getGoalCalls = 0;

    vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
      const idx = sockets.length;
      const sock =
        idx === 0
          ? new PullStreamingHttpSocket(makeChunkedHeaders("application/json"), (c) =>
              c === 0 ? buildOkCountChunk(45) : null,
            )
          : new PullStreamingHttpSocket(makeChunkedHeaders("text/event-stream"), (c) =>
              c < totalLines ? dataLine8k : null,
            );
      sockets.push(sock);
      queueMicrotask(() => sock.completeHandshake());
      return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
    });

    const clock: MonotonicClock = { now: () => 50_000 };
    const secrets: SecretProvider = {
      get: (k) => (k === "OPENAI_API_KEY" ? key : undefined),
      allValues: () => [key],
    };

    const prov = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://oai-r21-02-longevent.local/v1",
    });
    await prov.start();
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
      ...makeTurnReq("22B1", 30_000),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });

    expect(sockets).toHaveLength(2);
    expect(sockets[1]!.destroyed).toBe(true);
    // Aborted immediately past 512 KiB single-event cap (must not buffer 1 MiB).
    expect(sockets[1]!.bodyBytesPushed).toBeLessThan(768 * 1024);
    expect(getGoalCalls).toBe(0);
    expect(res).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "retries_exhausted",
      invalid_args_preview: null,
      usage: { input_tokens: 557, output_tokens: 2048 },
    });

    await rt.dispose();
    await prov.dispose();
  });

  it("preserves exact parsing when every CRLF is split across chunk boundaries for both OpenAI and Anthropic", async () => {
    vi.stubEnv("NODE_ENV", "test");

    for (const kind of ["openai", "anthropic"] as const) {
      const secretName = kind === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
      const key = kind === "anthropic" ? "sk-ant-r21-02-crlf-3333" : "sk-r21-02-crlf-3333";
      const sseChunks = splitAcrossEveryCrlf(
        kind === "anthropic" ? buildAnthropicClassifySseWithCrlf() : buildOpenAiClassifySseWithCrlf(),
      );
      expect(sseChunks.length, kind).toBeGreaterThan(10);
      const sockets: PullStreamingHttpSocket[] = [];

      vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
        const idx = sockets.length;
        const sock =
          idx === 0
            ? new PullStreamingHttpSocket(makeChunkedHeaders("application/json"), (c) =>
                c === 0 ? buildOkCountChunk(45) : null,
              )
            : new PullStreamingHttpSocket(makeChunkedHeaders("text/event-stream"), (c) =>
                c < sseChunks.length ? sseChunks[c]! : null,
              );
        sockets.push(sock);
        queueMicrotask(() => sock.completeHandshake());
        return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
      });

      const clock: MonotonicClock = { now: () => 50_000 };
      const secrets: SecretProvider = {
        get: (k) => (k === secretName ? key : undefined),
        allValues: () => [key],
      };

      const prov = LLMProviderFactory.create(kind, {
        model: kind === "anthropic" ? "claude-test" : "gpt-test",
        base_url:
          kind === "anthropic"
            ? "http://ant-r21-02-crlf.local"
            : "http://oai-r21-02-crlf.local/v1",
      });
      await prov.start();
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
        ...makeTurnReq(kind === "anthropic" ? "22C1" : "22C2", 30_000),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await prov.dispose();

      expect(res, kind).toEqual({
        kind: "decision",
        decision: { tool: "classify", args: { size: "small", reason: "split-crlf" } },
        prompt_version: "p1",
        usage: { input_tokens: 45, output_tokens: 12 },
      });
      vi.restoreAllMocks();
    }
  });

  it("cooperatively yields during fast synchronous in-memory short SSE chunks so kill fires promptly with 0 Decisions and 0 events", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const key = "sk-r21-02-yield-44444444";
    const commentChunk = new TextEncoder().encode(`: ${"k".repeat(250)}\n`);
    const maxChunks = 50_000; // ~12.6 MiB < 16 MiB, 50k lines < 65,536, each line 253B << 256 KiB
    let chunksProduced = 0;
    let streamCancelled = false;
    const ac = new AbortController();
    let killTimer: ReturnType<typeof setTimeout> | null = null;

    const customFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/input_tokens")) {
        return new Response(JSON.stringify({ input_tokens: 45 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (chunksProduced === 0) {
            // Schedule kill timer as soon as streaming begins; without cooperative macrotask
            // yielding, a pure microtask pull cascade drains all 50,000 chunks before timers run.
            killTimer = setTimeout(() => {
              ac.abort("kill");
            }, 0);
          }
          if (chunksProduced >= maxChunks) {
            controller.close();
            return;
          }
          chunksProduced += 1;
          controller.enqueue(commentChunk);
        },
        cancel() {
          streamCancelled = true;
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const realClock: MonotonicClock = { now: () => performance.now() };
    const secrets: SecretProvider = {
      get: (k) => (k === "OPENAI_API_KEY" ? key : undefined),
      allValues: () => [key],
    };

    const prov = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://oai-r21-02-yield.local/v1",
      fetch: customFetch,
      attempt_timeout_ms: 10_000,
    });
    await prov.start();
    const rt = AgentRuntimeFactory.create("pi", {
      provider: prov.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(realClock),
      clock: realClock,
      secrets,
      logger: makeLogger(),
    });
    await rt.start();

    const events: TurnEvent[] = [];
    const startedAt = performance.now();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("22D1", 10_000),
        signal: ac.signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });
      const elapsedMs = performance.now() - startedAt;

      expect(res).toEqual({
        kind: "aborted",
        abort_reason: "kill",
        usage: { input_tokens: 557, output_tokens: 2048 },
      });
      expect(streamCancelled).toBe(true);
      expect(chunksProduced).toBeLessThan(10_000);
      expect(elapsedMs).toBeLessThan(1000);
      expect(events).toHaveLength(0);
    } finally {
      if (killTimer !== null) clearTimeout(killTimer);
      await rt.dispose();
      await prov.dispose();
    }
  });
});
