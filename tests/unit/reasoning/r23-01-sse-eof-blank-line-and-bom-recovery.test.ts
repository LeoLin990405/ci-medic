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

function buildOpenAiClassifyWithoutFinalBlankLine(suffix: string): Buffer {
  const item = {
    type: "function_call",
    id: "fc_r23_01",
    call_id: "call_r23_01",
    name: "classify",
    arguments: '{"size":"small","reason":"ok"}',
  };
  return Buffer.from(
    [
      `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_r23_01", status: "in_progress", model: "gpt-test" } })}\n\n`,
      `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\n\n`,
      `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments })}\n\n`,
      `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments })}\n\n`,
      `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_r23_01", status: "completed", model: "gpt-test", output: [item], usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 } } })}${suffix}`,
    ].join(""),
    "utf8",
  );
}

function buildAnthropicClassifyWithoutFinalBlankLine(suffix: string): Buffer {
  return Buffer.from(
    [
      `event: message_start\ndata: ${JSON.stringify({
        type: "message_start",
        message: {
          id: "msg_r23_01",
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
        content_block: { type: "tool_use", id: "toolu_r23_01", name: "classify", input: {} },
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
      `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}${suffix}`,
    ].join(""),
    "utf8",
  );
}

async function runChunks(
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
  const key = kind === "anthropic" ? `sk-ant-r23-01-${hostTag}` : `sk-r23-01-${hostTag}`;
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
        ? `http://ant-r23-01-${hostTag}.local`
        : `http://oai-r23-01-${hostTag}.local/v1`,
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

describe("R23-01 (A1 #1 & A2 #1): SSE EOF blank-line requirement and BOM-consistent UTF-8 error recovery", () => {
  it("never dispatches or seals usage from unterminated EOF SSE frames (0 or 1 trailing newline), while accepting complete blank-line-terminated frames (OpenAI & Anthropic)", async () => {
    for (const kind of ["openai", "anthropic"] as const) {
      const build =
        kind === "anthropic"
          ? buildAnthropicClassifyWithoutFinalBlankLine
          : buildOpenAiClassifyWithoutFinalBlankLine;

      // 0 trailing newlines, 1 LF, and 1 CRLF all lack the SSE terminating blank line -> reject & retain 557/2048.
      for (const [label, suffix] of [
        ["zero-nl", ""],
        ["one-lf", "\n"],
        ["one-crlf", "\r\n"],
      ] as const) {
        const { res, getGoalCalls } = await runChunks(
          kind,
          `${kind === "anthropic" ? "A" : "O"}${label.slice(0, 2)}1`,
          `eof-${label}-${kind}`,
          [build(suffix)],
        );
        expect(getGoalCalls, `${kind}/${label} 0 tools`).toBe(0);
        expect(res.kind, `${kind}/${label} rejected`).toBe("failed");
        expect(res.usage, `${kind}/${label} conservative usage`).toEqual({
          input_tokens: 557,
          output_tokens: 2048,
        });
      }

      // Control: complete terminating blank line (\n\n and \r\n\r\n) seals verified 45/12 usage.
      for (const [label, suffix] of [
        ["two-lf", "\n\n"],
        ["two-crlf", "\r\n\r\n"],
      ] as const) {
        const { res } = await runChunks(
          kind,
          `${kind === "anthropic" ? "A" : "O"}${label.slice(0, 2)}2`,
          `eof-${label}-${kind}`,
          [build(suffix)],
        );
        expect(res, `${kind}/${label} succeeds`).toEqual({
          kind: "decision",
          decision: { tool: "classify", args: { size: "small", reason: "ok" } },
          prompt_version: "p1",
          usage: { input_tokens: 45, output_tokens: 12 },
        });
      }
    }
  });

  it("preserves mid-stream BOM semantics identically across same-chunk and split-chunk UTF-8 error recovery (never strips mid-stream U+FEFF from data: to seal 45/12)", async () => {
    const utf8Bom = Buffer.from([0xef, 0xbb, 0xbf]);
    const badUtf8 = Buffer.from([0xff, 0xfe]);

    for (const kind of ["openai", "anthropic"] as const) {
      const openingChunk =
        kind === "anthropic"
          ? Buffer.from(
              [
                `event: message_start\ndata: ${JSON.stringify({
                  type: "message_start",
                  message: {
                    id: "msg_r23_bom",
                    type: "message",
                    role: "assistant",
                    model: "claude-test",
                    content: [],
                    stop_reason: null,
                    stop_sequence: null,
                    usage: { input_tokens: 45, output_tokens: 0 },
                  },
                })}\n\n`,
                `event: message_delta\ndata: ${JSON.stringify({
                  type: "message_delta",
                  delta: { stop_reason: "end_turn", stop_sequence: null },
                  usage: { output_tokens: 12 },
                })}\n\n`,
                `event: message_stop\n`,
              ].join(""),
              "utf8",
            )
          : Buffer.from(
              `event: response.created\ndata: ${JSON.stringify({
                type: "response.created",
                response: { id: "resp_r23_bom", status: "in_progress", model: "gpt-test" },
              })}\n\n`,
              "utf8",
            );

      // Mid-stream BOM at byte 0 of chunk 1 right before `data:` makes the SSE field name `\uFEFFdata`
      // (NOT `data`), so continuous TextDecoder does NOT parse or seal the terminal frame.
      const bomPrefixedTerminal =
        kind === "anthropic"
          ? Buffer.concat([
              utf8Bom,
              Buffer.from(`data: ${JSON.stringify({ type: "message_stop" })}\n\n`, "utf8"),
            ])
          : Buffer.concat([
              utf8Bom,
              Buffer.from(
                `data: ${JSON.stringify({
                  type: "response.completed",
                  response: {
                    id: "resp_r23_bom",
                    status: "completed",
                    model: "gpt-test",
                    output: [],
                    usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 },
                  },
                })}\n\n`,
                "utf8",
              ),
            ]);

      // Mode 1: same-chunk (mid-stream BOM-prefixed data line + invalid UTF-8 in ONE chunk).
      const sameChunkRes = await runChunks(
        kind,
        kind === "anthropic" ? "AB01" : "OB01",
        `bom-same-${kind}`,
        [openingChunk, Buffer.concat([bomPrefixedTerminal, badUtf8])],
      );

      // Mode 2: split-chunk (mid-stream BOM-prefixed data line in chunk 1, invalid UTF-8 in chunk 2).
      const splitChunkRes = await runChunks(
        kind,
        kind === "anthropic" ? "AB02" : "OB02",
        `bom-split-${kind}`,
        [openingChunk, bomPrefixedTerminal, badUtf8],
      );

      expect(sameChunkRes.getGoalCalls, `${kind} same-chunk 0 tools`).toBe(0);
      expect(splitChunkRes.getGoalCalls, `${kind} split-chunk 0 tools`).toBe(0);
      expect(sameChunkRes.res.kind, `${kind} same-chunk failed`).toBe("failed");
      expect(splitChunkRes.res.kind, `${kind} split-chunk failed`).toBe("failed");
      // BOTH chunkings MUST agree: mid-stream BOM is preserved (invalid field `\uFEFFdata`),
      // so neither seals 45/12 and both retain conservative 557/2048!
      expect(sameChunkRes.res.usage, `${kind} same-chunk conservative 557/2048`).toEqual({
        input_tokens: 557,
        output_tokens: 2048,
      });
      expect(splitChunkRes.res.usage, `${kind} split-chunk conservative 557/2048`).toEqual({
        input_tokens: 557,
        output_tokens: 2048,
      });

      // Control: leading stream-start BOM at byte 0 IS stripped identically in same-chunk & split-chunk.
      const validWithByte0Bom = Buffer.concat([
        utf8Bom,
        kind === "anthropic"
          ? buildAnthropicClassifyWithoutFinalBlankLine("\n\n")
          : buildOpenAiClassifyWithoutFinalBlankLine("\n\n"),
      ]);
      const byte0Same = await runChunks(
        kind,
        kind === "anthropic" ? "AB03" : "OB03",
        `bom0-same-${kind}`,
        [Buffer.concat([validWithByte0Bom, badUtf8])],
      );
      const byte0Split = await runChunks(
        kind,
        kind === "anthropic" ? "AB04" : "OB04",
        `bom0-split-${kind}`,
        [validWithByte0Bom, badUtf8],
      );
      expect(byte0Same.res.kind, `${kind} byte0-same failed`).toBe("failed");
      expect(byte0Split.res.kind, `${kind} byte0-split failed`).toBe("failed");
      expect(byte0Same.res.usage, `${kind} byte0-same preserves 45/12`).toEqual({
        input_tokens: 45,
        output_tokens: 12,
      });
      expect(byte0Split.res.usage, `${kind} byte0-split preserves 45/12`).toEqual({
        input_tokens: 45,
        output_tokens: 12,
      });
    }
  });
});
