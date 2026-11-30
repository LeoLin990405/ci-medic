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

function buildOpenAiClassifySseBytes(reasonText: string): Buffer {
  const args = JSON.stringify({ size: "small", reason: reasonText });
  const item = {
    type: "function_call",
    id: "fc_r22_02",
    call_id: "call_r22_02",
    name: "classify",
    arguments: args,
  };
  return Buffer.from(
    [
      `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_r22_02", status: "in_progress", model: "gpt-test" } })}\n\n`,
      `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\n\n`,
      `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: args })}\n\n`,
      `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: args })}\n\n`,
      `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_r22_02", status: "completed", model: "gpt-test", output: [item], usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 } } })}\n\n`,
    ].join(""),
    "utf8",
  );
}

function buildAnthropicClassifySseBytes(reasonText: string): Buffer {
  const args = JSON.stringify({ size: "small", reason: reasonText });
  return Buffer.from(
    [
      `event: message_start\ndata: ${JSON.stringify({
        type: "message_start",
        message: {
          id: "msg_r22_02",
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
        content_block: { type: "tool_use", id: "toolu_r22_02", name: "classify", input: {} },
      })}\n\n`,
      `event: content_block_delta\ndata: ${JSON.stringify({
        type: "content_block_delta",
        index: 0,
        delta: { type: "input_json_delta", partial_json: args },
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

/** Replaces ALL occurrences of ASCII `marker` in `buf` with raw invalid UTF-8 bytes (`0xff 0xfe`). */
function injectInvalidUtf8AtMarker(buf: Buffer, marker = "BADUTF8"): Buffer {
  const markerBuf = Buffer.from(marker, "ascii");
  const badBytes = Buffer.from([0xff, 0xfe]);
  const parts: Buffer[] = [];
  let cursor = 0;
  let replaced = 0;
  for (;;) {
    const idx = buf.indexOf(markerBuf, cursor);
    if (idx === -1) break;
    parts.push(buf.subarray(cursor, idx), badBytes);
    cursor = idx + markerBuf.byteLength;
    replaced += 1;
  }
  if (replaced === 0) throw new Error("marker not found");
  parts.push(buf.subarray(cursor));
  return Buffer.concat(parts);
}

async function runRawChunks(
  kind: "openai" | "anthropic",
  turnSuffix: string,
  hostTag: string,
  chunks: readonly Buffer[],
): Promise<{
  res: Awaited<ReturnType<ReturnType<typeof AgentRuntimeFactory.create>["runtime"]["runTurn"]>>;
  sockets: PullHttpSocket[];
  getGoalCalls: number;
}> {
  vi.stubEnv("NODE_ENV", "test");
  const secretName = kind === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
  const key = kind === "anthropic" ? `sk-ant-r22-02-${hostTag}` : `sk-r22-02-${hostTag}`;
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
            c < chunks.length ? chunks[c]! : null,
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
        ? `http://ant-r22-02-${hostTag}.local`
        : `http://oai-r22-02-${hostTag}.local/v1`,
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
    ...makeTurnReq(turnSuffix),
    signal: new AbortController().signal,
    onEvent: async () => {},
  });
  await rt.dispose();
  await prov.dispose();
  vi.restoreAllMocks();
  return { res, sockets, getGoalCalls };
}

describe("R22-02 (A1 #2): strict incremental UTF-8 decoding (fatal: true) in raw SSE validator", () => {
  it("rejects malformed UTF-8 inside JSON string arguments instead of substituting U+FFFD, executing 0 tools and retaining conservative 557/2048 usage (OpenAI & Anthropic)", async () => {
    for (const kind of ["openai", "anthropic"] as const) {
      const base =
        kind === "anthropic"
          ? buildAnthropicClassifySseBytes("prefix-BADUTF8-suffix")
          : buildOpenAiClassifySseBytes("prefix-BADUTF8-suffix");
      const corrupted = injectInvalidUtf8AtMarker(base, "BADUTF8");

      const { res, sockets, getGoalCalls } = await runRawChunks(
        kind,
        kind === "openai" ? "2A01" : "2A02",
        `badstr-${kind}`,
        [corrupted],
      );

      expect(getGoalCalls, `${kind} 0 tools`).toBe(0);
      expect(sockets, `${kind} 0 retries`).toHaveLength(2);
      expect(sockets[1]!.destroyed, `${kind} socket destroyed`).toBe(true);
      expect(res, `${kind} rejects corrupted UTF-8`).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "retries_exhausted",
        invalid_args_preview: null,
        usage: { input_tokens: 557, output_tokens: 2048 },
      });
    }
  });

  it("decodes valid multi-byte UTF-8 sequences (2-byte, 3-byte, 4-byte) split mid-codepoint across TCP chunks (OpenAI & Anthropic)", async () => {
    const multiByteReason = "café中文🚀ok";
    const utf8Check = Buffer.from(multiByteReason, "utf8");
    expect(utf8Check.byteLength).toBeGreaterThan(multiByteReason.length);

    for (const kind of ["openai", "anthropic"] as const) {
      const full =
        kind === "anthropic"
          ? buildAnthropicClassifySseBytes(multiByteReason)
          : buildOpenAiClassifySseBytes(multiByteReason);

      // Find the multi-byte sequence inside the buffer and slice EVERY single byte inside that region
      // into its own 1-byte TCP chunk so every 2/3/4-byte codepoint crosses chunk boundaries!
      const anchor = Buffer.from("caf", "ascii");
      const regionStart = full.indexOf(anchor);
      expect(regionStart, kind).toBeGreaterThan(0);
      const regionEnd = regionStart + utf8Check.byteLength;
      const chunks: Buffer[] = [full.subarray(0, regionStart)];
      for (let i = regionStart; i < regionEnd; i += 1) {
        chunks.push(full.subarray(i, i + 1));
      }
      chunks.push(full.subarray(regionEnd));

      const { res } = await runRawChunks(
        kind,
        kind === "openai" ? "2B01" : "2B02",
        `splitutf8-${kind}`,
        chunks,
      );

      expect(res, `${kind} exact multi-byte decision`).toEqual({
        kind: "decision",
        decision: { tool: "classify", args: { size: "small", reason: multiByteReason } },
        prompt_version: "p1",
        usage: { input_tokens: 45, output_tokens: 12 },
      });
    }
  });

  it("rejects tools/decisions while preserving exact sealed 45/12 usage when invalid UTF-8 or truncated EOF UTF-8 arrives AFTER terminal frame (same chunk, separate chunk, and EOF flush)", async () => {
    const badComment = Buffer.from([0x3a, 0x20, 0xff, 0xfe, 0x0a]); // ": <bad>\n"
    const truncatedEofUtf8 = Buffer.from([0x3a, 0xe4, 0xb8]); // ": <incomplete 3-byte char at EOF>"

    for (const kind of ["openai", "anthropic"] as const) {
      const valid =
        kind === "anthropic"
          ? buildAnthropicClassifySseBytes("ok")
          : buildOpenAiClassifySseBytes("ok");

      // Subcase A: Same TCP chunk (valid terminal frame + invalid UTF-8 tail).
      const rSame = await runRawChunks(kind, kind === "openai" ? "2C01" : "2C02", `postsame-${kind}`, [
        Buffer.concat([valid, badComment]),
      ]);
      expect(rSame.getGoalCalls, `${kind} same-chunk 0 tools`).toBe(0);
      expect(rSame.sockets, `${kind} same-chunk 0 retries`).toHaveLength(2);
      expect(rSame.res, `${kind} same-chunk preserves 45/12`).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "retries_exhausted",
        invalid_args_preview: null,
        usage: { input_tokens: 45, output_tokens: 12 },
      });

      // Subcase B: Separate TCP chunks (chunk 0 valid terminal frame, chunk 1 invalid UTF-8).
      const rSplit = await runRawChunks(kind, kind === "openai" ? "2C03" : "2C04", `postsplit-${kind}`, [
        valid,
        badComment,
      ]);
      expect(rSplit.getGoalCalls, `${kind} split-chunk 0 tools`).toBe(0);
      expect(rSplit.sockets, `${kind} split-chunk 0 retries`).toHaveLength(2);
      expect(rSplit.res, `${kind} split-chunk preserves 45/12`).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "retries_exhausted",
        invalid_args_preview: null,
        usage: { input_tokens: 45, output_tokens: 12 },
      });

      // Subcase C: Truncated multi-byte UTF-8 sequence at EOF after valid terminal frame.
      const rEof = await runRawChunks(kind, kind === "openai" ? "2C05" : "2C06", `posteof-${kind}`, [
        valid,
        truncatedEofUtf8,
      ]);
      expect(rEof.getGoalCalls, `${kind} eof-trunc 0 tools`).toBe(0);
      expect(rEof.sockets, `${kind} eof-trunc 0 retries`).toHaveLength(2);
      expect(rEof.res, `${kind} eof-trunc preserves 45/12`).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "retries_exhausted",
        invalid_args_preview: null,
        usage: { input_tokens: 45, output_tokens: 12 },
      });
    }
  });
});
