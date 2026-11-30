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

function buildValidOpenAiClassifySse(): string {
  const item = {
    type: "function_call",
    id: "fc_r21_03",
    call_id: "call_r21_03",
    name: "classify",
    arguments: '{"size":"small","reason":"ok"}',
  };
  return [
    `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_r21_03", status: "in_progress", model: "gpt-test" } })}\n\n`,
    `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\n\n`,
    `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments })}\n\n`,
    `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments })}\n\n`,
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_r21_03", status: "completed", model: "gpt-test", output: [item], usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 } } })}\n\n`,
  ].join("");
}

function buildValidAnthropicClassifySse(): string {
  return [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_r21_03",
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
      content_block: { type: "tool_use", id: "toolu_r21_03", name: "classify", input: {} },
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
  ].join("");
}

async function runStreamCase(
  kind: "openai" | "anthropic",
  turnSuffix: string,
  hostTag: string,
  nextStreamChunk: (chunkIndex: number) => Buffer | null,
): Promise<{
  res: Awaited<ReturnType<ReturnType<typeof AgentRuntimeFactory.create>["runtime"]["runTurn"]>>;
  sockets: PullHttpSocket[];
  getGoalCalls: number;
}> {
  vi.stubEnv("NODE_ENV", "test");
  const secretName = kind === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
  const key = kind === "anthropic" ? `sk-ant-r21-03-${hostTag}` : `sk-r21-03-${hostTag}`;
  const sockets: PullHttpSocket[] = [];
  let getGoalCalls = 0;

  vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
    const idx = sockets.length;
    const sock =
      idx === 0
        ? new PullHttpSocket(makeChunkedHeaders("application/json"), (c) =>
            c === 0 ? buildOkCountChunk(45) : null,
          )
        : new PullHttpSocket(makeChunkedHeaders("text/event-stream"), nextStreamChunk);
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
        ? `http://ant-r21-03-${hostTag}.local`
        : `http://oai-r21-03-${hostTag}.local/v1`,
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

describe("R21-03 (A1 #3 & A2 #3): preserve sealed verified terminal usage across post-terminal errors and stream-limit aborts", () => {
  it("retains full conservative reservation (557/2048) when malformed JSON or stream-limit breach occurs BEFORE terminal frame (OpenAI & Anthropic)", async () => {
    for (const kind of ["openai", "anthropic"] as const) {
      const validSse =
        kind === "anthropic" ? buildValidAnthropicClassifySse() : buildValidOpenAiClassifySse();

      // Subcase A: Pre-terminal malformed non-content-block JSON before valid terminal frame.
      const preMalformed = Buffer.from(`event: ping\ndata: {broken-pre-terminal\n\n${validSse}`, "utf8");
      const rA = await runStreamCase(kind, kind === "openai" ? "23A1" : "23A2", `premal-${kind}`, (c) =>
        c === 0 ? preMalformed : null,
      );
      expect(rA.getGoalCalls, `${kind} pre-malformed tools`).toBe(0);
      expect(rA.res.kind, `${kind} pre-malformed kind`).toBe("failed");
      expect(rA.res.usage, `${kind} pre-malformed usage`).toEqual({
        input_tokens: 557,
        output_tokens: 2048,
      });

      // Subcase B: Pre-terminal line-cap breach (> 256 KiB line before any terminal frame).
      const preLimit = Buffer.from(`data: ${"x".repeat(300 * 1024)}\n\n`, "utf8");
      const rB = await runStreamCase(kind, kind === "openai" ? "23A3" : "23A4", `prelim-${kind}`, (c) =>
        c === 0 ? preLimit : null,
      );
      expect(rB.getGoalCalls, `${kind} pre-limit tools`).toBe(0);
      expect(rB.sockets, `${kind} pre-limit sockets`).toHaveLength(2);
      expect(rB.res, `${kind} pre-limit res`).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "retries_exhausted",
        invalid_args_preview: null,
        usage: { input_tokens: 557, output_tokens: 2048 },
      });
    }
  });

  it("preserves exact sealed terminal usage (45/12) while rejecting tool batch when malformed JSON follows valid terminal frame in SAME chunk or SEPARATE chunks (OpenAI & Anthropic)", async () => {
    const trailingMalformed = `event: ping\ndata: {broken-post-terminal-json\n\n`;

    for (const kind of ["openai", "anthropic"] as const) {
      const validSse =
        kind === "anthropic" ? buildValidAnthropicClassifySse() : buildValidOpenAiClassifySse();

      // Subcase A: Valid terminal frame + malformed trailing frame in the SAME TCP chunk.
      const sameChunk = Buffer.from(`${validSse}${trailingMalformed}`, "utf8");
      const rSame = await runStreamCase(kind, kind === "openai" ? "23B1" : "23B2", `same-${kind}`, (c) =>
        c === 0 ? sameChunk : null,
      );
      expect(rSame.getGoalCalls, `${kind} same-chunk tools`).toBe(0);
      expect(rSame.sockets, `${kind} same-chunk no retries`).toHaveLength(2);
      expect(rSame.res.kind, `${kind} same-chunk kind`).toBe("failed");
      expect(rSame.res.usage, `${kind} same-chunk sealed usage`).toEqual({
        input_tokens: 45,
        output_tokens: 12,
      });

      // Subcase B: Valid terminal frame in chunk 0, malformed trailing frame in chunk 1.
      const chunk0 = Buffer.from(validSse, "utf8");
      const chunk1 = Buffer.from(trailingMalformed, "utf8");
      const rSplit = await runStreamCase(kind, kind === "openai" ? "23B3" : "23B4", `split-${kind}`, (c) => {
        if (c === 0) return chunk0;
        if (c === 1) return chunk1;
        return null;
      });
      expect(rSplit.getGoalCalls, `${kind} split-chunk tools`).toBe(0);
      expect(rSplit.sockets, `${kind} split-chunk no retries`).toHaveLength(2);
      expect(rSplit.res.kind, `${kind} split-chunk kind`).toBe("failed");
      expect(rSplit.res.usage, `${kind} split-chunk sealed usage`).toEqual({
        input_tokens: 45,
        output_tokens: 12,
      });
    }
  });

  it("preserves exact sealed terminal usage (45/12) with 0 retries and 0 tools when post-terminal SSE flood or oversized line trips stream-limit abort (OpenAI & Anthropic)", async () => {
    const eventFloodBatch = Buffer.from(
      Array.from({ length: 200 }, () => `event: ping\ndata: {}\n\n`).join(""),
      "utf8",
    );
    const oversizeTrailingLine = Buffer.from(`data: ${"z".repeat(300 * 1024)}\n\n`, "utf8");

    for (const kind of ["openai", "anthropic"] as const) {
      const validSse =
        kind === "anthropic" ? buildValidAnthropicClassifySse() : buildValidOpenAiClassifySse();
      const validBuf = Buffer.from(validSse, "utf8");

      // Subcase A: Post-terminal SSE event flood (> 16,384 events).
      const rFlood = await runStreamCase(kind, kind === "openai" ? "23C1" : "23C2", `flood-${kind}`, (c) => {
        if (c === 0) return validBuf;
        if (c <= 100) return eventFloodBatch; // 20,000 events > 16,384 cap
        return null;
      });
      expect(rFlood.getGoalCalls, `${kind} post-flood tools`).toBe(0);
      expect(rFlood.sockets, `${kind} post-flood no retries`).toHaveLength(2);
      expect(rFlood.sockets[1]!.destroyed, `${kind} post-flood socket destroyed`).toBe(true);
      expect(rFlood.res, `${kind} post-flood res`).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "retries_exhausted",
        invalid_args_preview: null,
        usage: { input_tokens: 45, output_tokens: 12 },
      });

      // Subcase B: Post-terminal oversized line (> 256 KiB) concatenated in the SAME TCP chunk!
      const sameChunkLimit = Buffer.concat([validBuf, oversizeTrailingLine]);
      const rLine = await runStreamCase(kind, kind === "openai" ? "23C3" : "23C4", `line-${kind}`, (c) =>
        c === 0 ? sameChunkLimit : null,
      );
      expect(rLine.getGoalCalls, `${kind} post-line tools`).toBe(0);
      expect(rLine.sockets, `${kind} post-line no retries`).toHaveLength(2);
      expect(rLine.sockets[1]!.destroyed, `${kind} post-line socket destroyed`).toBe(true);
      expect(rLine.res, `${kind} post-line res`).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "retries_exhausted",
        invalid_args_preview: null,
        usage: { input_tokens: 45, output_tokens: 12 },
      });
    }
  });
});
