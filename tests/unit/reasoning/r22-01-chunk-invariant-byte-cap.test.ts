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
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const MAX_STREAM_BYTES = 16 * 1024 * 1024;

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

class PullHttpSocket extends Duplex {
  connecting = true;
  readonly writtenChunks: Buffer[] = [];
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

function buildOkCountChunk(inputTokens = 45): Buffer {
  return Buffer.from(JSON.stringify({ input_tokens: inputTokens }), "utf8");
}

function buildValidOpenAiClassifySse(): Buffer {
  const item = {
    type: "function_call",
    id: "fc_r22_01",
    call_id: "call_r22_01",
    name: "classify",
    arguments: '{"size":"small","reason":"ok"}',
  };
  return Buffer.from(
    [
      `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_r22_01", status: "in_progress", model: "gpt-test" } })}\n\n`,
      `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\n\n`,
      `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments })}\n\n`,
      `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments })}\n\n`,
      `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_r22_01", status: "completed", model: "gpt-test", output: [item], usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 } } })}\n\n`,
    ].join(""),
    "utf8",
  );
}

function buildValidAnthropicClassifySse(): Buffer {
  return Buffer.from(
    [
      `event: message_start\ndata: ${JSON.stringify({
        type: "message_start",
        message: {
          id: "msg_r22_01",
          type: "message",
          role: "assistant",
          model: "claude-test",
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 45, output_tokens: 0 },
        },
      })}\n\n`,
      `event: content_block_start\ndata: ${JSON.stringify({
        type: "content_block_start",
        index: 0,
        content_block: { type: "tool_use", id: "toolu_r22_01", name: "classify", input: {} },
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
}

/**
 * Produces SSE comment padding chunks summing to EXACTLY `targetBytes` bytes,
 * keeping every line well below the 256 KiB single-line cap (64 KiB per comment line).
 */
function buildExactCommentPaddingChunks(targetBytes: number): Buffer[] {
  const chunks: Buffer[] = [];
  const blockSize = 64 * 1024;
  const fullBlock = Buffer.from(`:${"p".repeat(blockSize - 2)}\n`, "ascii");
  let rem = targetBytes;
  while (rem >= blockSize) {
    chunks.push(fullBlock);
    rem -= blockSize;
  }
  if (rem > 0) {
    if (rem === 1) {
      chunks.push(Buffer.from("\n", "ascii"));
    } else {
      chunks.push(Buffer.from(`:${"p".repeat(rem - 2)}\n`, "ascii"));
    }
  }
  return chunks;
}

describe("R22-01 (A1 #1 & A2 #2): chunk-invariant HTTP 16 MiB total byte cap validation", () => {
  it("settles identical verified usage (45/12) with 0 tools and closed socket on owned http-transport whether terminal frame + over-16-MiB tail arrive in SAME chunk or SEPARATE chunks (OpenAI & Anthropic)", async () => {
    for (const kind of ["openai", "anthropic"] as const) {
      const validSse =
        kind === "anthropic" ? buildValidAnthropicClassifySse() : buildValidOpenAiClassifySse();
      // Place validSse completely inside 16 MiB (ending 256 bytes before 16 MiB),
      // followed by 4096 bytes of trailing comment padding pushing total to 16 MiB + 3840 bytes.
      const padBytesBeforeValid = MAX_STREAM_BYTES - validSse.byteLength - 256;
      const padChunks = buildExactCommentPaddingChunks(padBytesBeforeValid);
      const overLimitTail = Buffer.from(`:${"t".repeat(4094)}\n`, "ascii");

      for (const mode of ["same-chunk", "split-chunk"] as const) {
        vi.stubEnv("NODE_ENV", "test");
        const secretName = kind === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
        const key = kind === "anthropic" ? `sk-ant-r22-01-${mode}` : `sk-r22-01-${mode}`;
        const sockets: PullHttpSocket[] = [];
        let getGoalCalls = 0;

        const tailChunks =
          mode === "same-chunk"
            ? [Buffer.concat([validSse, overLimitTail])]
            : [validSse, overLimitTail];
        const allStreamChunks = [...padChunks, ...tailChunks];

        vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
          const idx = sockets.length;
          const sock =
            idx === 0
              ? new PullHttpSocket(makeChunkedHeaders("application/json"), (c) =>
                  c === 0 ? buildOkCountChunk(45) : null,
                )
              : new PullHttpSocket(makeChunkedHeaders("text/event-stream"), (c) =>
                  c < allStreamChunks.length ? allStreamChunks[c]! : null,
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
              ? `http://ant-r22-01-${mode}.local`
              : `http://oai-r22-01-${mode}.local/v1`,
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
          ...makeTurnReq(`${kind === "anthropic" ? "A" : "O"}${mode === "same-chunk" ? "1" : "2"}01`),
          signal: new AbortController().signal,
          onEvent: async () => {},
        });

        expect(sockets, `${kind}/${mode} sockets`).toHaveLength(2);
        // Socket must already be destroyed BEFORE dispose().
        expect(sockets[1]!.destroyed, `${kind}/${mode} socket destroyed`).toBe(true);
        expect(getGoalCalls, `${kind}/${mode} 0 tools`).toBe(0);
        expect(res, `${kind}/${mode} result`).toEqual({
          kind: "failed",
          failure: "llm_unavailable",
          detail: "retries_exhausted",
          invalid_args_preview: null,
          usage: { input_tokens: 45, output_tokens: 12 },
        });

        await rt.dispose();
        await prov.dispose();
        vi.restoreAllMocks();
      }
    }
  });

  it("settles identical verified usage (45/12) on injected baseFetch (enforceBoundedResponseBody) across same-chunk vs split-chunk 16 MiB boundary crossing", async () => {
    const validSse = buildValidOpenAiClassifySse();
    const padBytesBeforeValid = MAX_STREAM_BYTES - validSse.byteLength - 256;
    const padChunks = buildExactCommentPaddingChunks(padBytesBeforeValid);
    const overLimitTail = Buffer.from(`:${"t".repeat(4094)}\n`, "ascii");

    for (const mode of ["same-chunk", "split-chunk"] as const) {
      vi.stubEnv("NODE_ENV", "test");
      const key = `sk-r22-01-bf-${mode}`;
      const extraTrailing = Buffer.from(":never-read-after-16mib\n", "ascii");
      const tailChunks =
        mode === "same-chunk"
          ? [Buffer.concat([validSse, overLimitTail]), extraTrailing]
          : [validSse, overLimitTail, extraTrailing];
      const allStreamChunks = [...padChunks, ...tailChunks];
      let streamCancelled = false;
      let getGoalCalls = 0;

      const customFetch: typeof globalThis.fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/input_tokens")) {
          return new Response(JSON.stringify({ input_tokens: 45 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        let cursor = 0;
        const stream = new ReadableStream<Uint8Array>({
          pull(controller) {
            if (cursor >= allStreamChunks.length) {
              controller.close();
              return;
            }
            const next = allStreamChunks[cursor++]!;
            controller.enqueue(new Uint8Array(next.buffer, next.byteOffset, next.byteLength));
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

      const clock: MonotonicClock = { now: () => 50_000 };
      const secrets: SecretProvider = {
        get: (k) => (k === "OPENAI_API_KEY" ? key : undefined),
        allValues: () => [key],
      };
      const prov = LLMProviderFactory.create("openai", {
        model: "gpt-test",
        base_url: `http://oai-r22-01-bf-${mode}.local/v1`,
        fetch: customFetch,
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
        ...makeTurnReq(mode === "same-chunk" ? "B101" : "B201"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await prov.dispose();

      expect(getGoalCalls, `${mode} 0 tools`).toBe(0);
      expect(res, `${mode} result`).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "retries_exhausted",
        invalid_args_preview: null,
        usage: { input_tokens: 45, output_tokens: 12 },
      });
      expect(streamCancelled, `${mode} stream cancelled`).toBe(true);
    }
  });

  it("retains full conservative pre-charge (557/2048) when the terminal SSE frame itself straddles the 16 MiB boundary", async () => {
    for (const kind of ["openai", "anthropic"] as const) {
      vi.stubEnv("NODE_ENV", "test");
      const validSse =
        kind === "anthropic" ? buildValidAnthropicClassifySse() : buildValidOpenAiClassifySse();
      // Place validSse so its last 30 bytes (including the closing terminal frame) land AFTER 16 MiB!
      const padBytes = MAX_STREAM_BYTES - (validSse.byteLength - 30);
      const padChunks = buildExactCommentPaddingChunks(padBytes);
      const allStreamChunks = [...padChunks, validSse];

      const secretName = kind === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
      const key = kind === "anthropic" ? "sk-ant-r22-01-straddle" : "sk-r22-01-straddle";
      const sockets: PullHttpSocket[] = [];
      let getGoalCalls = 0;

      vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
        const idx = sockets.length;
        const sock =
          idx === 0
            ? new PullHttpSocket(makeChunkedHeaders("application/json"), (c) =>
                c === 0 ? buildOkCountChunk(45) : null,
              )
            : new PullHttpSocket(makeChunkedHeaders("text/event-stream"), (c) =>
                c < allStreamChunks.length ? allStreamChunks[c]! : null,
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
            ? "http://ant-r22-01-straddle.local"
            : "http://oai-r22-01-straddle.local/v1",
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
        ...makeTurnReq(kind === "anthropic" ? "C101" : "C201"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });

      expect(sockets, `${kind} sockets`).toHaveLength(2);
      expect(sockets[1]!.destroyed, `${kind} socket destroyed`).toBe(true);
      expect(getGoalCalls, `${kind} 0 tools`).toBe(0);
      expect(res, `${kind} straddle keeps conservative usage`).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "retries_exhausted",
        invalid_args_preview: null,
        usage: { input_tokens: 557, output_tokens: 2048 },
      });

      await rt.dispose();
      await prov.dispose();
      vi.restoreAllMocks();
    }
  });
});
