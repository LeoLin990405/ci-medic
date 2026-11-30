import http from "node:http";
import { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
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

class ControlledStreamSocket extends Duplex {
  connecting = true;
  readonly writtenChunks: Buffer[] = [];
  chunksPushed = 0;
  private requestReceived = false;
  private headersSent = false;
  private finished = false;
  private readonly headersBuf: Buffer;
  private readonly nextBodyChunk: (index: number) => Buffer | null | "hold";

  constructor(headersBuf: Buffer, nextBodyChunk: (index: number) => Buffer | null | "hold") {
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
      if (next === "hold") {
        return;
      }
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
    id: "fc_r22_03",
    call_id: "call_r22_03",
    name: "classify",
    arguments: '{"size":"small","reason":"ok"}',
  };
  return [
    `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_r22_03", status: "in_progress", model: "gpt-test" } })}\n\n`,
    `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\n\n`,
    `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments })}\n\n`,
    `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments })}\n\n`,
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_r22_03", status: "completed", model: "gpt-test", output: [item], usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 } } })}\n\n`,
  ].join("");
}

function buildValidAnthropicClassifySse(): string {
  return [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_r22_03",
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
      content_block: { type: "tool_use", id: "toolu_r22_03", name: "classify", input: {} },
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

async function runSseCase(
  kind: "openai" | "anthropic",
  turnSuffix: string,
  hostTag: string,
  nextChunk: (idx: number) => Buffer | null | "hold",
  signal?: AbortSignal,
): Promise<{
  res: Awaited<ReturnType<ReturnType<typeof AgentRuntimeFactory.create>["runtime"]["runTurn"]>>;
  sockets: ControlledStreamSocket[];
  getGoalCalls: number;
  elapsedMs: number;
}> {
  vi.stubEnv("NODE_ENV", "test");
  const secretName = kind === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
  const key = kind === "anthropic" ? `sk-ant-r22-03-${hostTag}` : `sk-r22-03-${hostTag}`;
  const sockets: ControlledStreamSocket[] = [];
  let getGoalCalls = 0;

  vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
    const idx = sockets.length;
    const sock =
      idx === 0
        ? new ControlledStreamSocket(makeChunkedHeaders("application/json"), (c) =>
            c === 0 ? buildOkCountChunk(45) : null,
          )
        : new ControlledStreamSocket(makeChunkedHeaders("text/event-stream"), nextChunk);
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
        ? `http://ant-r22-03-${hostTag}.local`
        : `http://oai-r22-03-${hostTag}.local/v1`,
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

  const startedAt = performance.now();
  const res = await rt.runtime.runTurn({
    ...makeTurnReq(turnSuffix),
    signal: signal ?? new AbortController().signal,
    onEvent: async () => {},
  });
  const elapsedMs = performance.now() - startedAt;
  await rt.dispose();
  await prov.dispose();
  vi.restoreAllMocks();
  return { res, sockets, getGoalCalls, elapsedMs };
}

describe("R22-03 (A2 #1 & A2 Imp #2): exact SSE protocol event filtering & whole-turn abort sealed-usage settlement", () => {
  it("never seals usage from Anthropic SSE frames dropped by SDK (event: ping / unnamed) or mismatched SSE event header vs JSON type", async () => {
    // Subcase A: Valid message_start + message_delta, but terminal message_stop sent under `event: ping`
    // (Anthropic SDK ignores `event: ping` and throws "Anthropic stream ended before message_stop").
    const pingStopSse = Buffer.from(
      [
        `event: message_start\ndata: ${JSON.stringify({
          type: "message_start",
          message: {
            id: "msg_ping_stop",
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
        `event: ping\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ].join(""),
      "utf8",
    );
    const rA = await runSseCase("anthropic", "3A01", "ant-ping-stop", (c) => (c === 0 ? pingStopSse : null));
    expect(rA.getGoalCalls).toBe(0);
    expect(rA.res.kind).toBe("failed");
    expect(rA.res.usage).toEqual({ input_tokens: 557, output_tokens: 2048 });

    // Subcase B: Allowlisted SSE header `event: message_stop` carrying mismatched JSON `type: "message_delta"`.
    const mismatchSse = Buffer.from(
      [
        `event: message_start\ndata: ${JSON.stringify({
          type: "message_start",
          message: {
            id: "msg_mismatch",
            type: "message",
            role: "assistant",
            model: "claude-test",
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 45, output_tokens: 0 },
          },
        })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 12 },
        })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ].join(""),
      "utf8",
    );
    const rB = await runSseCase("anthropic", "3A02", "ant-mismatch", (c) => (c === 0 ? mismatchSse : null));
    expect(rB.getGoalCalls).toBe(0);
    expect(rB.res.kind).toBe("failed");
    expect(rB.res.usage).toEqual({ input_tokens: 557, output_tokens: 2048 });

    // Subcase C: OpenAI mismatched SSE header `event: response.created` with JSON `type: "response.completed"`,
    // and `event: thread.message` (dropped/wrapped by OpenAI SDK) carrying `response.completed`.
    const oaiMismatch = Buffer.from(
      [
        `event: response.created\ndata: ${JSON.stringify({
          type: "response.completed",
          response: {
            id: "resp_mis",
            status: "completed",
            model: "gpt-test",
            output: [],
            usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 },
          },
        })}\n\n`,
      ].join(""),
      "utf8",
    );
    const rC = await runSseCase("openai", "3A03", "oai-mismatch", (c) => (c === 0 ? oaiMismatch : null));
    expect(rC.getGoalCalls).toBe(0);
    expect(rC.res.kind).toBe("failed");
    expect(rC.res.usage).toEqual({ input_tokens: 557, output_tokens: 2048 });

    const oaiThread = Buffer.from(
      [
        `event: thread.message\ndata: ${JSON.stringify({
          type: "response.completed",
          response: {
            id: "resp_thr",
            status: "completed",
            model: "gpt-test",
            output: [],
            usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 },
          },
        })}\n\n`,
      ].join(""),
      "utf8",
    );
    const rD = await runSseCase("openai", "3A04", "oai-thread", (c) => (c === 0 ? oaiThread : null));
    expect(rD.getGoalCalls).toBe(0);
    expect(rD.res.kind).toBe("failed");
    expect(rD.res.usage).toEqual({ input_tokens: 557, output_tokens: 2048 });
  });

  it("stops observing/sealing usage immediately on protocol error events or OpenAI [DONE] sentinel (same-chunk trailing terminal frames never seal usage)", async () => {
    // Subcase A (Anthropic): `event: error` BEFORE `message_delta` + `message_stop` in SAME TCP chunk.
    const antErrThenStop = Buffer.from(
      [
        `event: message_start\ndata: ${JSON.stringify({
          type: "message_start",
          message: {
            id: "msg_err_stop",
            type: "message",
            role: "assistant",
            model: "claude-test",
            content: [],
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 45, output_tokens: 0 },
          },
        })}\n\n`,
        `event: error\ndata: ${JSON.stringify({ type: "error", error: { type: "overloaded_error", message: "overloaded" } })}\n\n`,
        `event: message_delta\ndata: ${JSON.stringify({
          type: "message_delta",
          delta: { stop_reason: "end_turn", stop_sequence: null },
          usage: { output_tokens: 12 },
        })}\n\n`,
        `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
      ].join(""),
      "utf8",
    );
    const rA = await runSseCase("anthropic", "3B01", "ant-err-stop", (c) => (c === 0 ? antErrThenStop : null));
    expect(rA.getGoalCalls).toBe(0);
    expect(rA.res).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "retries_exhausted",
      invalid_args_preview: null,
      usage: { input_tokens: 557, output_tokens: 2048 },
    });

    // Subcase B (OpenAI): `event: error` BEFORE `response.completed` in SAME TCP chunk.
    const oaiErrThenDone = Buffer.from(
      [
        `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_err", status: "in_progress", model: "gpt-test" } })}\n\n`,
        `event: error\ndata: ${JSON.stringify({ type: "error", code: "server_error", message: "upstream boom" })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({
          type: "response.completed",
          response: {
            id: "resp_err",
            status: "completed",
            model: "gpt-test",
            output: [],
            usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 },
          },
        })}\n\n`,
      ].join(""),
      "utf8",
    );
    const rB = await runSseCase("openai", "3B02", "oai-err-done", (c) => (c === 0 ? oaiErrThenDone : null));
    expect(rB.getGoalCalls).toBe(0);
    expect(rB.res).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "retries_exhausted",
      invalid_args_preview: null,
      usage: { input_tokens: 557, output_tokens: 2048 },
    });

    // Subcase C (OpenAI): `[DONE]` sentinel BEFORE forged `response.completed` in SAME TCP chunk.
    const oaiSentinelThenDone = Buffer.from(
      [
        `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_sent", status: "in_progress", model: "gpt-test" } })}\n\n`,
        `data: [DONE]\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({
          type: "response.completed",
          response: {
            id: "resp_sent",
            status: "completed",
            model: "gpt-test",
            output: [],
            usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 },
          },
        })}\n\n`,
      ].join(""),
      "utf8",
    );
    const rC = await runSseCase("openai", "3B03", "oai-done-sentinel", (c) =>
      c === 0 ? oaiSentinelThenDone : null,
    );
    expect(rC.getGoalCalls).toBe(0);
    expect(rC.res).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "retries_exhausted",
      invalid_args_preview: null,
      usage: { input_tokens: 557, output_tokens: 2048 },
    });
  });

  it("settles already-sealed verified usage (45/12) within <= 1s when whole-turn kill aborts right after terminal seal (OpenAI & Anthropic), while still bounding hung providers", async () => {
    for (const kind of ["openai", "anthropic"] as const) {
      const validBuf = Buffer.from(
        kind === "anthropic" ? buildValidAnthropicClassifySse() : buildValidOpenAiClassifySse(),
        "utf8",
      );
      const ac = new AbortController();
      let killTimer: ReturnType<typeof setTimeout> | null = null;
      try {
        const { res, sockets, getGoalCalls, elapsedMs } = await runSseCase(
          kind,
          kind === "openai" ? "3C01" : "3C02",
          `kill-sealed-${kind}`,
          (c) => {
            if (c === 0) return validBuf;
            // Socket holds open after delivering the complete terminal frame (chunk 0);
            // once chunk 0 has been consumed and sealed, abort the whole turn with "kill"!
            if (killTimer === null) {
              killTimer = setTimeout(() => {
                ac.abort("kill");
              }, 20);
            }
            return "hold";
          },
          ac.signal,
        );
        expect(elapsedMs, `${kind} <= 1s abort latency`).toBeLessThan(1000);
        expect(sockets[1]!.destroyed, `${kind} socket destroyed`).toBe(true);
        expect(getGoalCalls, `${kind} 0 tools`).toBe(0);
        expect(res, `${kind} settles sealed usage on kill`).toEqual({
          kind: "aborted",
          abort_reason: "kill",
          usage: { input_tokens: 45, output_tokens: 12 },
        });
      } finally {
        if (killTimer !== null) clearTimeout(killTimer);
      }
    }

    // Hung provider ignoring opts.signal must still abort well within <= 1s and keep conservative usage.
    const acHung = new AbortController();
    const hungProvider: LLMProvider = {
      countInputTokens: async () => ({ ok: true, input_tokens: 45 }),
      stream: async () => await new Promise(() => {}),
    };
    const rt = AgentRuntimeFactory.create("pi", {
      provider: hungProvider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry({ now: () => 50_000 }),
      clock: { now: () => 50_000 },
      secrets: { get: () => "sk-hung", allValues: () => ["sk-hung"] },
      logger: makeLogger(),
    });
    await rt.start();
    const t0 = performance.now();
    const abortTimer = setTimeout(() => acHung.abort("kill"), 15);
    try {
      const resHung = await rt.runtime.runTurn({
        ...makeTurnReq("3C03"),
        signal: acHung.signal,
        onEvent: async () => {},
      });
      const elapsedMs = performance.now() - t0;
      expect(elapsedMs).toBeLessThan(500);
      expect(resHung).toEqual({
        kind: "aborted",
        abort_reason: "kill",
        usage: { input_tokens: 557, output_tokens: 2048 },
      });
    } finally {
      clearTimeout(abortTimer);
      await rt.dispose();
    }
  });
});
