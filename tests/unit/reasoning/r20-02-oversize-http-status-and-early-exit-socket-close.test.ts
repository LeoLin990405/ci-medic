import http from "node:http";
import { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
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

function makeGoalView(): GoalView {
  return {
    async getGoal() {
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

class ControlledHttpSocket extends Duplex {
  connecting = true;
  bodyBytesPushed = 0;
  private readonly writtenChunks: Buffer[] = [];
  private requestComplete = false;
  private headersPushed = false;
  private eofPushed = false;
  private chunkIdx = 0;
  private readonly headerHead: Buffer;
  private readonly chunked: boolean;
  private readonly holdOpenOnNull: boolean;
  private readonly nextChunk: (index: number) => Buffer | null;

  constructor(opts: {
    headerHead: string;
    chunked?: boolean;
    holdOpenOnNull?: boolean;
    nextChunk: (index: number) => Buffer | null;
  }) {
    super({ highWaterMark: 16 * 1024 });
    this.headerHead = Buffer.from(opts.headerHead, "utf8");
    this.chunked = opts.chunked === true;
    this.holdOpenOnNull = opts.holdOpenOnNull === true;
    this.nextChunk = opts.nextChunk;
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
    const raw = this.nextChunk(this.chunkIdx);
    if (raw === null) {
      if (this.holdOpenOnNull) {
        return;
      }
      this.eofPushed = true;
      if (this.chunked) {
        this.push(Buffer.from("0\r\n\r\n", "ascii"));
      }
      this.push(null);
      return;
    }
    this.chunkIdx += 1;
    this.bodyBytesPushed += raw.byteLength;
    this.push(this.chunked ? encodeHttpChunk(raw) : raw);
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

function buildOkCountSocket(): ControlledHttpSocket {
  const body = Buffer.from(JSON.stringify({ input_tokens: 45 }), "utf8");
  const head = [
    "HTTP/1.1 200 OK",
    "Content-Type: application/json",
    `Content-Length: ${body.byteLength}`,
    "Connection: close",
    "",
    "",
  ].join("\r\n");
  return new ControlledHttpSocket({
    headerHead: head,
    nextChunk: (i) => (i === 0 ? body : null),
  });
}

function buildOkAnthropicClassifySocket(): ControlledHttpSocket {
  const sse = Buffer.from(
    [
      `event: message_start\ndata: ${JSON.stringify({
        type: "message_start",
        message: {
          id: "msg_r20_02_ok",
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
        content_block: { type: "tool_use", id: "toolu_r20_02_ok", name: "classify", input: {} },
      })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: '{"size":"small","reason":"ok"}' },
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
  const head = [
    "HTTP/1.1 200 OK",
    "Content-Type: text/event-stream",
    "Transfer-Encoding: chunked",
    "Connection: close",
    "",
    "",
  ].join("\r\n");
  return new ControlledHttpSocket({
    headerHead: head,
    chunked: true,
    nextChunk: (i) => (i === 0 ? sse : null),
  });
}

function buildOversizeErrorSocket(
  status: number,
  mode: "content_length" | "chunked",
  extraHeaders: string[] = [],
): ControlledHttpSocket {
  const chunk32k = Buffer.alloc(32 * 1024, 0x45); // 'E'
  const head = [
    `HTTP/1.1 ${status} Error`,
    "Content-Type: text/plain",
    ...(mode === "content_length"
      ? [`Content-Length: ${20 * 1024 * 1024}`]
      : ["Transfer-Encoding: chunked"]),
    ...extraHeaders,
    "Connection: close",
    "",
    "",
  ].join("\r\n");
  return new ControlledHttpSocket({
    headerHead: head,
    chunked: mode === "chunked",
    nextChunk: (i) => (i < 640 ? chunk32k : null), // 20 MiB if never destroyed
  });
}

describe("R20-02 (A1 #2 & A2 #1/#4): preserve authoritative HTTP status on oversize error bodies & close socket on early SSE exit", () => {
  it("preserves auth_failed (0 retries, breaker stays closed) on oversize Content-Length & chunked 401/403 for both countInputTokens and stream", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const key = "sk-ant-r20-02-auth-11111111";
    const host = "ant-r20-02-auth.local";
    const clock: MonotonicClock = { now: () => 20_000 };
    const breakers = new BreakerRegistry(clock, 30_000);
    const bKey = { providerId: "anthropic", hostKey: host };
    const secrets: SecretProvider = {
      get: (k) => (k === "ANTHROPIC_API_KEY" ? key : undefined),
      allValues: () => [key],
    };

    // 1. Oversize Content-Length 401 & chunked 403 on countInputTokens -> auth_failed, 0 retries, socket destroyed early.
    {
      const countSockets: ControlledHttpSocket[] = [];
      let modeIdx = 0;
      vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
        const sock =
          modeIdx === 0
            ? buildOversizeErrorSocket(401, "content_length")
            : buildOversizeErrorSocket(403, "chunked");
        modeIdx += 1;
        countSockets.push(sock);
        queueMicrotask(() => sock.completeHandshake());
        return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
      });

      const prov = LLMProviderFactory.create("anthropic", {
        model: "claude-test",
        base_url: `http://${host}`,
      });
      await prov.start();
      const rt = AgentRuntimeFactory.create("pi", {
        provider: prov.provider,
        goalView: makeGoalView(),
        breakers,
        clock,
        secrets,
        logger: makeLogger(),
      });
      await rt.start();

      const res401 = await rt.runtime.runTurn({
        ...makeTurnReq("20C1"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      const res403 = await rt.runtime.runTurn({
        ...makeTurnReq("20C2"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await prov.dispose();

      expect(countSockets).toHaveLength(2); // 0 retries on both 401 and 403!
      expect(countSockets[0]!.destroyed).toBe(true);
      expect(countSockets[0]!.bodyBytesPushed).toBeLessThan(64 * 1024);
      expect(countSockets[1]!.destroyed).toBe(true);
      expect(countSockets[1]!.bodyBytesPushed).toBeLessThan(64 * 1024);
      expect(res401).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "auth_failed",
        invalid_args_preview: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(res403).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "auth_failed",
        invalid_args_preview: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      vi.restoreAllMocks();
    }

    // 2. Five consecutive oversize 401/403 responses on stream -> auth_failed, 0 retries, breaker stays closed, turn #6 succeeds.
    {
      const streamSockets: ControlledHttpSocket[] = [];
      let turnIndex = 0;
      vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
        const idx = streamSockets.length;
        const isCount = idx % 2 === 0;
        let sock: ControlledHttpSocket;
        if (isCount) {
          sock = buildOkCountSocket();
        } else if (turnIndex < 5) {
          sock =
            turnIndex % 2 === 0
              ? buildOversizeErrorSocket(401, "content_length")
              : buildOversizeErrorSocket(403, "chunked");
          turnIndex += 1;
        } else {
          sock = buildOkAnthropicClassifySocket();
        }
        streamSockets.push(sock);
        queueMicrotask(() => sock.completeHandshake());
        return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
      });

      const prov = LLMProviderFactory.create("anthropic", {
        model: "claude-test",
        base_url: `http://${host}`,
      });
      await prov.start();
      const rt = AgentRuntimeFactory.create("pi", {
        provider: prov.provider,
        goalView: makeGoalView(),
        breakers,
        clock,
        secrets,
        logger: makeLogger(),
      });
      await rt.start();

      for (let i = 1; i <= 5; i += 1) {
        const res = await rt.runtime.runTurn({
          ...makeTurnReq(`20D${i}`),
          signal: new AbortController().signal,
          onEvent: async () => {},
        });
        const errSock = streamSockets[i * 2 - 1]!;
        expect(errSock.destroyed, `turn ${i}`).toBe(true);
        expect(errSock.bodyBytesPushed, `turn ${i}`).toBeLessThan(64 * 1024);
        expect(res, `turn ${i}`).toEqual({
          kind: "failed",
          failure: "llm_unavailable",
          detail: "auth_failed",
          invalid_args_preview: null,
          usage: { input_tokens: 557, output_tokens: 0 },
        });
        expect(breakers.getState(bKey), `breaker after auth turn ${i}`).toBe("closed");
      }

      const res6 = await rt.runtime.runTurn({
        ...makeTurnReq("20D6"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await prov.dispose();

      expect(streamSockets).toHaveLength(12);
      expect(res6.kind).toBe("decision");
      expect(breakers.getState(bKey)).toBe("closed");
    }
  });

  it("preserves retryable http_429 (with Retry-After) and http_5xx on oversize error bodies and succeeds on retry", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const key = "sk-ant-r20-02-retry-22222222";
    const host = "ant-r20-02-retry.local";
    const clock: MonotonicClock = { now: () => 25_000 };
    const secrets: SecretProvider = {
      get: (k) => (k === "ANTHROPIC_API_KEY" ? key : undefined),
      allValues: () => [key],
    };

    // Direct stream check for Retry-After preservation on oversize 429
    {
      const directSockets: ControlledHttpSocket[] = [];
      vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
        const sock = buildOversizeErrorSocket(429, "content_length", ["Retry-After: 0.01"]);
        directSockets.push(sock);
        queueMicrotask(() => sock.completeHandshake());
        return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
      });
      const prov = LLMProviderFactory.create("anthropic", {
        model: "claude-test",
        base_url: `http://${host}`,
      });
      await prov.start();
      const payload: LLMRequestPayload = {
        system: "SYS",
        messages: [{ role: "user", content: "hi" }],
        tools: [{ name: "classify", description: "c", parameters: { type: "object", properties: {} } }],
        tool_choice: "auto",
        max_tokens: 512,
        temperature: 0,
      };
      const directRes = await prov.provider.stream(payload, {
        signal: new AbortController().signal,
        timeoutMs: 5_000,
        apiKey: key,
      });
      await prov.dispose();

      expect(directSockets).toHaveLength(1);
      expect(directSockets[0]!.destroyed).toBe(true);
      expect(directSockets[0]!.bodyBytesPushed).toBeLessThan(64 * 1024);
      expect(directRes).toMatchObject({
        ok: false,
        error_kind: "http_429",
        http_status: 429,
        retry_after_ms: 10,
      });
      vi.restoreAllMocks();
    }

    // End-to-end turn retry: oversize 429 -> oversize chunked 503 -> 200 OK decision
    const sockets: ControlledHttpSocket[] = [];
    vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
      const idx = sockets.length;
      let sock: ControlledHttpSocket;
      if (idx === 0) sock = buildOkCountSocket();
      else if (idx === 1) sock = buildOversizeErrorSocket(429, "content_length", ["Retry-After: 0.01"]);
      else if (idx === 2) sock = buildOversizeErrorSocket(503, "chunked");
      else sock = buildOkAnthropicClassifySocket();
      sockets.push(sock);
      queueMicrotask(() => sock.completeHandshake());
      return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
    });

    const prov = LLMProviderFactory.create("anthropic", {
      model: "claude-test",
      base_url: `http://${host}`,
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
      ...makeTurnReq("20E1"),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt.dispose();
    await prov.dispose();

    expect(sockets).toHaveLength(4);
    expect(sockets[1]!.destroyed).toBe(true);
    expect(sockets[1]!.bodyBytesPushed).toBeLessThan(64 * 1024);
    expect(sockets[2]!.destroyed).toBe(true);
    expect(sockets[2]!.bodyBytesPushed).toBeLessThan(64 * 1024);
    expect(res.kind).toBe("decision");
  });

  it("closes underlying socket immediately BEFORE dispose() when Anthropic SSE emits early event: error and holds TCP connection open", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const key = "sk-ant-r20-02-earlyerr-33333333";
    const host = "ant-r20-02-earlyerr.local";
    const clock: MonotonicClock = { now: () => 30_000 };
    const secrets: SecretProvider = {
      get: (k) => (k === "ANTHROPIC_API_KEY" ? key : undefined),
      allValues: () => [key],
    };

    const sockets: ControlledHttpSocket[] = [];
    vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
      const idx = sockets.length;
      let sock: ControlledHttpSocket;
      if (idx === 0) {
        sock = buildOkCountSocket();
      } else {
        const sseErrChunk = Buffer.from(
          [
            `event: message_start\ndata: ${JSON.stringify({
              type: "message_start",
              message: {
                id: "msg_early_err",
                type: "message",
                role: "assistant",
                content: [],
                model: "claude-test",
                stop_reason: null,
                stop_sequence: null,
                usage: { input_tokens: 45, output_tokens: 1 },
              },
            })}\n\n`,
            `event: error\ndata: ${JSON.stringify({
              type: "error",
              error: { type: "overloaded_error", message: "boom" },
            })}\n\n`,
          ].join(""),
          "utf8",
        );
        const keepAlivePad = Buffer.from(`: ${"k".repeat(32 * 1024)}\n\n`, "utf8");
        const head = [
          "HTTP/1.1 200 OK",
          "Content-Type: text/event-stream",
          "Transfer-Encoding: chunked",
          "Connection: keep-alive",
          "",
          "",
        ].join("\r\n");
        // Emits SSE error frame, then a trailing comment chunk (triggering backpressure pause),
        // and holds socket open indefinitely without EOF.
        sock = new ControlledHttpSocket({
          headerHead: head,
          chunked: true,
          holdOpenOnNull: true,
          nextChunk: (c) => {
            if (c === 0) return sseErrChunk;
            if (c === 1) return keepAlivePad;
            return null;
          },
        });
      }
      sockets.push(sock);
      queueMicrotask(() => sock.completeHandshake());
      return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
    });

    const prov = LLMProviderFactory.create("anthropic", {
      model: "claude-test",
      base_url: `http://${host}`,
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
      ...makeTurnReq("20F1"),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });

    // CRITICAL (A2 #1): Underlying socket MUST ALREADY be destroyed BEFORE dispose() is called!
    expect(sockets).toHaveLength(2);
    expect(res).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "retries_exhausted",
      invalid_args_preview: null,
      usage: { input_tokens: 557, output_tokens: 2048 },
    });
    expect(sockets[1]!.destroyed).toBe(true);

    await rt.dispose();
    await prov.dispose();
  });
});
