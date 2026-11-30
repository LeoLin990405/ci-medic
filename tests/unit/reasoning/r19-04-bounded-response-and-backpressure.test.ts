import http, { IncomingMessage } from "node:http";
import { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createOwnedHttpTransport } from "../../../src/reasoning/adapters/pi/http-transport.js";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type LLMRequestPayload,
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
    allowed_tools: ["classify", "stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 60_000,
  };
}

function encodeHttpChunk(payload: Buffer | string): Buffer {
  const buf = typeof payload === "string" ? Buffer.from(payload, "utf8") : payload;
  return Buffer.concat([
    Buffer.from(`${buf.byteLength.toString(16)}\r\n`, "ascii"),
    buf,
    Buffer.from("\r\n", "ascii"),
  ]);
}

/**
 * Pull-driven in-memory HTTP socket: produces one response chunk per `_read()` call so
 * `res.pause()` backpressure and `res.destroy()` oversize termination stop production immediately.
 */
class StreamingHttpSocket extends Duplex {
  connecting = true;
  chunksPushed = 0;
  bodyBytesPushed = 0;
  private readonly writtenChunks: Buffer[] = [];
  private requestComplete = false;
  private headersPushed = false;
  private eofPushed = false;
  private readonly headerHead: Buffer;
  private readonly nextChunk: (index: number) => Buffer | null;

  constructor(
    headerHead: string,
    nextChunk: (index: number) => Buffer | null,
  ) {
    super({ highWaterMark: 16 * 1024 });
    this.headerHead = Buffer.from(headerHead, "utf8");
    this.nextChunk = nextChunk;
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

  private pumpNext(): void {
    if (this.destroyed || !this.requestComplete || this.eofPushed) return;
    if (!this.headersPushed) {
      this.headersPushed = true;
      this.push(this.headerHead);
      return;
    }
    const raw = this.nextChunk(this.chunksPushed);
    if (raw === null) {
      this.eofPushed = true;
      this.push(Buffer.from("0\r\n\r\n", "ascii"));
      this.push(null);
      return;
    }
    this.chunksPushed += 1;
    this.bodyBytesPushed += raw.byteLength;
    this.push(encodeHttpChunk(raw));
  }

  override _read(): void {
    setImmediate(() => this.pumpNext());
  }

  override _write(
    chunk: Buffer | string,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, encoding) : Buffer.from(chunk);
    this.writtenChunks.push(buf);
    callback();
    if (!this.requestComplete) {
      const full = Buffer.concat(this.writtenChunks).toString("utf8");
      const headerEnd = full.indexOf("\r\n\r\n");
      if (headerEnd !== -1) {
        const headerPart = full.slice(0, headerEnd);
        const clMatch = /content-length:\s*(\d+)/i.exec(headerPart);
        const expectedLen = clMatch ? Number(clMatch[1]) : 0;
        const bodyBytes = Buffer.byteLength(full.slice(headerEnd + 4), "utf8");
        if (bodyBytes >= expectedLen) {
          this.requestComplete = true;
          setImmediate(() => this.pumpNext());
        }
      }
    }
  }
}

function makeChunkedHeaders(contentType: string): string {
  return [
    "HTTP/1.1 200 OK",
    `Content-Type: ${contentType}`,
    "Transfer-Encoding: chunked",
    "Connection: close",
    "",
    "",
  ].join("\r\n");
}

function buildOkCountChunk(inputTokens: number): Buffer {
  return Buffer.from(JSON.stringify({ input_tokens: inputTokens }), "utf8");
}

function buildOkAnthropicClassifySse(): Buffer {
  const sse = [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_r19_04_ok",
        type: "message",
        role: "assistant",
        content: [],
        model: "claude-test",
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 45, output_tokens: 1 },
      },
    })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "toolu_ok_1", name: "classify", input: {} },
    })}\n\n`,
    `event: content_block_delta\ndata: ${JSON.stringify({
      type: "content_block_delta",
      index: 0,
      delta: { type: "input_json_delta", partial_json: '{"size":"small","reason":"healthy"}' },
    })}\n\n`,
    `event: content_block_stop\ndata: ${JSON.stringify({
      type: "content_block_stop",
      index: 0,
    })}\n\n`,
    `event: message_delta\ndata: ${JSON.stringify({
      type: "message_delta",
      delta: { stop_reason: "tool_use", stop_sequence: null },
      usage: { output_tokens: 12 },
    })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ].join("");
  return Buffer.from(sse, "utf8");
}

function buildOkOpenAiClassifySse(): Buffer {
  const item = {
    type: "function_call",
    id: "fc_r19_04_ok",
    call_id: "call_r19_04_ok",
    name: "classify",
    arguments: '{"size":"small","reason":"healthy"}',
  };
  const sse = [
    `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_ok", status: "in_progress", model: "gpt-test" } })}\n\n`,
    `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\n\n`,
    `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments })}\n\n`,
    `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments })}\n\n`,
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_ok", status: "completed", model: "gpt-test", output: [item], usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 } } })}\n\n`,
  ].join("");
  return Buffer.from(sse, "utf8");
}

describe("R19-04 (Auditor 2 #2): bounded supplier response bytes and ReadableStream backpressure", () => {
  it("destroys oversized chunked countInputTokens response (> 256 KiB) immediately without buffering unbounded JSON", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const key = "sk-ant-r19-04-count-cap-11111111";
    const padChunk = Buffer.from("a".repeat(32 * 1024), "utf8");
    const totalPadChunks = 64; // 2 MiB total if never capped
    const sockets: StreamingHttpSocket[] = [];

    vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
      const sock = new StreamingHttpSocket(makeChunkedHeaders("application/json"), (idx) => {
        if (idx === 0) return Buffer.from('{"input_tokens":45,"pad":"', "utf8");
        if (idx <= totalPadChunks) return padChunk;
        if (idx === totalPadChunks + 1) return Buffer.from('"}', "utf8");
        return null;
      });
      sockets.push(sock);
      queueMicrotask(() => sock.completeHandshake());
      return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
    });

    const prov = LLMProviderFactory.create("anthropic", {
      model: "claude-test",
      base_url: "http://ant-r19-04-cntcap.local",
    });
    await prov.start();

    const payload: LLMRequestPayload = {
      system: "SYS",
      messages: [{ role: "user", content: "hello" }],
      tools: [
        {
          name: "classify",
          description: "classify",
          parameters: { type: "object", properties: { size: { type: "string" } } },
        },
      ],
      tool_choice: "auto",
      max_tokens: 512,
      temperature: 0,
    };

    const res = await prov.provider.countInputTokens(payload, {
      signal: new AbortController().signal,
      timeoutMs: 5_000,
      apiKey: key,
    });
    await prov.dispose();

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.error_kind).toBe("unknown_outcome");
    }
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.destroyed).toBe(true);
    // Must stop well below the 2 MiB offered payload (capped at 256 KiB).
    expect(sockets[0]!.bodyBytesPushed).toBeLessThan(512 * 1024);
  });

  it("aborts oversized streaming tool-call deltas (> 1 MiB) immediately on Anthropic & OpenAI, retains conservative usage, executes 0 tools, and keeps subsequent turns healthy", async () => {
    vi.stubEnv("NODE_ENV", "test");

    for (const kind of ["anthropic", "openai"] as const) {
      const key =
        kind === "anthropic"
          ? "sk-ant-r19-04-toolcap-22222222"
          : "sk-r19-04-toolcap-22222222";
      const secretName = kind === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
      const pad32k = "x".repeat(32 * 1024);
      const totalDeltaChunks = 96; // 3 MiB if uncapped
      const sockets: StreamingHttpSocket[] = [];
      let getGoalCalls = 0;

      vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
        const idx = sockets.length;
        let sock: StreamingHttpSocket;
        if (idx === 0 || idx === 2) {
          sock = new StreamingHttpSocket(makeChunkedHeaders("application/json"), (c) =>
            c === 0 ? buildOkCountChunk(45) : null,
          );
        } else if (idx === 1) {
          if (kind === "anthropic") {
            const startFrame = Buffer.from(
              [
                `event: message_start\ndata: ${JSON.stringify({
                  type: "message_start",
                  message: {
                    id: "msg_big_tool",
                    type: "message",
                    role: "assistant",
                    content: [],
                    model: "claude-test",
                    stop_reason: null,
                    stop_sequence: null,
                    usage: { input_tokens: 45, output_tokens: 1 },
                  },
                })}\n\n`,
                `event: content_block_start\ndata: ${JSON.stringify({
                  type: "content_block_start",
                  index: 0,
                  content_block: { type: "tool_use", id: "toolu_big", name: "classify", input: {} },
                })}\n\n`,
                `event: content_block_delta\ndata: ${JSON.stringify({
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "input_json_delta", partial_json: '{"size":"small","reason":"' },
                })}\n\n`,
              ].join(""),
              "utf8",
            );
            const deltaFrame = Buffer.from(
              `event: content_block_delta\ndata: ${JSON.stringify({
                type: "content_block_delta",
                index: 0,
                delta: { type: "input_json_delta", partial_json: pad32k },
              })}\n\n`,
              "utf8",
            );
            const endFrame = Buffer.from(
              [
                `event: content_block_delta\ndata: ${JSON.stringify({
                  type: "content_block_delta",
                  index: 0,
                  delta: { type: "input_json_delta", partial_json: '"}' },
                })}\n\n`,
                `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
                `event: message_delta\ndata: ${JSON.stringify({
                  type: "message_delta",
                  delta: { stop_reason: "tool_use", stop_sequence: null },
                  usage: { output_tokens: 12 },
                })}\n\n`,
                `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
              ].join(""),
              "utf8",
            );
            sock = new StreamingHttpSocket(makeChunkedHeaders("text/event-stream"), (c) => {
              if (c === 0) return startFrame;
              if (c <= totalDeltaChunks) return deltaFrame;
              if (c === totalDeltaChunks + 1) return endFrame;
              return null;
            });
          } else {
            const item = {
              type: "function_call",
              id: "fc_big",
              call_id: "call_big",
              name: "classify",
              arguments: "",
            };
            const startFrame = Buffer.from(
              [
                `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_big", status: "in_progress", model: "gpt-test" } })}\n\n`,
                `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item })}\n\n`,
                `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: '{"size":"small","reason":"' })}\n\n`,
              ].join(""),
              "utf8",
            );
            const deltaFrame = Buffer.from(
              `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: pad32k })}\n\n`,
              "utf8",
            );
            const fullArgs = `{"size":"small","reason":"${pad32k.repeat(totalDeltaChunks)}"}`;
            const endFrame = Buffer.from(
              [
                `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: '"}' })}\n\n`,
                `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: fullArgs })}\n\n`,
                `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item: { ...item, arguments: fullArgs } })}\n\n`,
                `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_big", status: "completed", model: "gpt-test", output: [{ ...item, arguments: fullArgs }], usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 } } })}\n\n`,
              ].join(""),
              "utf8",
            );
            sock = new StreamingHttpSocket(makeChunkedHeaders("text/event-stream"), (c) => {
              if (c === 0) return startFrame;
              if (c <= totalDeltaChunks) return deltaFrame;
              if (c === totalDeltaChunks + 1) return endFrame;
              return null;
            });
          }
        } else {
          sock = new StreamingHttpSocket(makeChunkedHeaders("text/event-stream"), (c) =>
            c === 0
              ? kind === "anthropic"
                ? buildOkAnthropicClassifySse()
                : buildOkOpenAiClassifySse()
              : null,
          );
        }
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
            ? "http://ant-r19-04-toolcap.local"
            : "http://oai-r19-04-toolcap.local/v1",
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

      const res1 = await rt.runtime.runTurn({
        ...makeTurnReq(kind === "anthropic" ? "94A1" : "94B1"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });

      expect(sockets, kind).toHaveLength(2);
      expect(sockets[1]!.destroyed, kind).toBe(true);
      // Aborted immediately after crossing 1 MiB single tool-arg cap (must not buffer 3 MiB).
      expect(sockets[1]!.bodyBytesPushed, kind).toBeLessThan(2 * 1024 * 1024);
      expect(getGoalCalls, kind).toBe(0);
      expect(res1, kind).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "retries_exhausted",
        invalid_args_preview: null,
        usage: { input_tokens: 557, output_tokens: 2048 },
      });

      // Subsequent normal turn on the same runtime must succeed cleanly.
      const res2 = await rt.runtime.runTurn({
        ...makeTurnReq(kind === "anthropic" ? "94A2" : "94B2"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await prov.dispose();

      expect(res2.kind, kind).toBe("decision");
      vi.restoreAllMocks();
    }
  });

  it("destroys oversized streaming SSE response (> 16 MiB), retains conservative usage, executes 0 tools, and keeps subsequent turns healthy", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const key = "sk-ant-r19-04-ssecap-33333333";
    const commentChunk = Buffer.from(`: ${"z".repeat(256 * 1024 - 4)}\n\n`, "utf8");
    const totalCommentChunks = 80; // 20 MiB if uncapped (> 16 MiB limit)
    const sockets: StreamingHttpSocket[] = [];

    vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
      const idx = sockets.length;
      let sock: StreamingHttpSocket;
      if (idx === 0 || idx === 2) {
        sock = new StreamingHttpSocket(makeChunkedHeaders("application/json"), (c) =>
          c === 0 ? buildOkCountChunk(45) : null,
        );
      } else if (idx === 1) {
        sock = new StreamingHttpSocket(makeChunkedHeaders("text/event-stream"), (c) => {
          if (c < totalCommentChunks) return commentChunk;
          if (c === totalCommentChunks) return buildOkAnthropicClassifySse();
          return null;
        });
      } else {
        sock = new StreamingHttpSocket(makeChunkedHeaders("text/event-stream"), (c) =>
          c === 0 ? buildOkAnthropicClassifySse() : null,
        );
      }
      sockets.push(sock);
      queueMicrotask(() => sock.completeHandshake());
      return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
    });

    const clock: MonotonicClock = { now: () => 60_000 };
    const secrets: SecretProvider = {
      get: (k) => (k === "ANTHROPIC_API_KEY" ? key : undefined),
      allValues: () => [key],
    };

    const prov = LLMProviderFactory.create("anthropic", {
      model: "claude-test",
      base_url: "http://ant-r19-04-ssecap.local",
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

    const res1 = await rt.runtime.runTurn({
      ...makeTurnReq("94C1"),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });

    expect(sockets).toHaveLength(2);
    expect(sockets[1]!.destroyed).toBe(true);
    // Destroyed immediately upon crossing 16 MiB (must not read full 20 MiB stream).
    expect(sockets[1]!.bodyBytesPushed).toBeLessThan(18 * 1024 * 1024);
    expect(res1).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "retries_exhausted",
      invalid_args_preview: null,
      usage: { input_tokens: 557, output_tokens: 2048 },
    });

    // Follow-up turn on the same runtime remains healthy.
    const res2 = await rt.runtime.runTurn({
      ...makeTurnReq("94C2"),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt.dispose();
    await prov.dispose();

    expect(res2.kind).toBe("decision");
  });

  it("applies ReadableStream backpressure in OwnedHttpTransport: pauses IncomingMessage while unread and resumes on pull()", async () => {
    const chunkSize = 32 * 1024;
    const totalChunks = 32; // 1 MiB total
    const payloadChunk = Buffer.alloc(chunkSize, 0x61); // 'a'
    const sockets: StreamingHttpSocket[] = [];

    const pauseSpy = vi.spyOn(IncomingMessage.prototype, "pause");
    const resumeSpy = vi.spyOn(IncomingMessage.prototype, "resume");

    vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
      const sock = new StreamingHttpSocket(makeChunkedHeaders("application/octet-stream"), (c) =>
        c < totalChunks ? payloadChunk : null,
      );
      sockets.push(sock);
      queueMicrotask(() => sock.completeHandshake());
      return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
    });

    const transport = createOwnedHttpTransport();
    const resp = await transport.fetch("http://bp-r19-04.local/stream", { method: "GET" });

    // Wait without reading from resp.body so any missing backpressure drains all 32 chunks eagerly.
    await new Promise<void>((resolve) => setTimeout(resolve, 40));

    expect(pauseSpy).toHaveBeenCalled();
    expect(sockets[0]!.chunksPushed).toBeLessThan(16);

    const resumeBeforeRead = resumeSpy.mock.calls.length;
    const reader = resp.body!.getReader();
    let totalReceived = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      totalReceived += value.byteLength;
    }
    await transport.dispose();

    expect(resumeSpy.mock.calls.length).toBeGreaterThan(resumeBeforeRead);
    expect(totalReceived).toBe(chunkSize * totalChunks);
  });
});
