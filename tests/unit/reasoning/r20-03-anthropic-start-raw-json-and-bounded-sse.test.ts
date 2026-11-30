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

function makeTurnReq(turnSuffix: string, tools = ["get_goal", "classify", "stop"]): TurnRequest {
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
    allowed_tools: tools,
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

class PullHttpSocket extends Duplex {
  connecting = true;
  chunksPushed = 0;
  private readonly writtenChunks: Buffer[] = [];
  private requestComplete = false;
  private headersPushed = false;
  private eofPushed = false;
  private readonly headerHead: Buffer;
  private readonly chunked: boolean;
  private readonly nextChunk: (index: number) => Buffer | null;

  constructor(headerHead: string, chunked: boolean, nextChunk: (index: number) => Buffer | null) {
    super({ highWaterMark: 16 * 1024 });
    this.headerHead = Buffer.from(headerHead, "utf8");
    this.chunked = chunked;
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
      if (this.chunked) this.push(Buffer.from("0\r\n\r\n", "ascii"));
      this.push(null);
      return;
    }
    this.chunksPushed += 1;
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

function buildOkCountSocket(): PullHttpSocket {
  const body = Buffer.from(JSON.stringify({ input_tokens: 45 }), "utf8");
  const head = [
    "HTTP/1.1 200 OK",
    "Content-Type: application/json",
    `Content-Length: ${body.byteLength}`,
    "Connection: close",
    "",
    "",
  ].join("\r\n");
  return new PullHttpSocket(head, false, (i) => (i === 0 ? body : null));
}

function buildSseSocket(nextChunk: (i: number) => Buffer | null): PullHttpSocket {
  const head = [
    "HTTP/1.1 200 OK",
    "Content-Type: text/event-stream",
    "Transfer-Encoding: chunked",
    "Connection: close",
    "",
    "",
  ].join("\r\n");
  return new PullHttpSocket(head, true, nextChunk);
}

function buildOkAnthropicClassifyChunk(): Buffer {
  return Buffer.from(
    [
      `event: message_start\ndata: ${JSON.stringify({
        type: "message_start",
        message: {
          id: "msg_r20_03_ok",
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
        content_block: { type: "tool_use", id: "toolu_r20_03_ok", name: "classify", input: {} },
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

function buildOkOpenAiClassifyChunk(): Buffer {
  const item = {
    type: "function_call",
    id: "fc_r20_03_ok",
    call_id: "call_r20_03_ok",
    name: "classify",
    arguments: '{"size":"small","reason":"ok"}',
  };
  return Buffer.from(
    [
      `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_ok", status: "in_progress", model: "gpt-test" } })}\n\n`,
      `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\n\n`,
      `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments })}\n\n`,
      `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments })}\n\n`,
      `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_ok", status: "completed", model: "gpt-test", output: [item], usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 } } })}\n\n`,
    ].join(""),
    "utf8",
  );
}

describe("R20-03 (A1 #3/#4 & A2 Imp #4): require message_start, validate raw pre-repair SSE JSON, and cap hostile SSE streams in O(1)", () => {
  it("rejects Anthropic stream omitting message_start even when message_delta provides input_tokens & output_tokens (conservative 557/2048, 0 tools, 0 Decisions)", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const key = "sk-ant-r20-03-nostart-11111111";
    const clock: MonotonicClock = { now: () => 40_000 };
    const secrets: SecretProvider = {
      get: (k) => (k === "ANTHROPIC_API_KEY" ? key : undefined),
      allValues: () => [key],
    };

    for (const toolMode of ["decision", "readonly"] as const) {
      let getGoalCalls = 0;
      const sseNoStart = Buffer.from(
        [
          // Deliberately NO message_start event!
          `event: content_block_start\ndata: ${JSON.stringify({
            type: "content_block_start",
            index: 0,
            content_block:
              toolMode === "decision"
                ? { type: "tool_use", id: "toolu_nostart", name: "classify", input: { size: "small", reason: "forged" } }
                : { type: "tool_use", id: "toolu_nostart_ro", name: "get_goal", input: {} },
          })}\n\n`,
          `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: 0 })}\n\n`,
          `event: message_delta\ndata: ${JSON.stringify({
            type: "message_delta",
            delta: { stop_reason: "tool_use", stop_sequence: null },
            usage: { input_tokens: 45, output_tokens: 12 },
          })}\n\n`,
          `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
        ].join(""),
        "utf8",
      );

      let socketIdx = 0;
      vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
        const sock = socketIdx === 0 ? buildOkCountSocket() : buildSseSocket((i) => (i === 0 ? sseNoStart : null));
        socketIdx += 1;
        queueMicrotask(() => sock.completeHandshake());
        return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
      });

      const prov = LLMProviderFactory.create("anthropic", {
        model: "claude-test",
        base_url: "http://ant-r20-03-nostart.local",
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
        ...makeTurnReq(toolMode === "decision" ? "20G1" : "20G2"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await prov.dispose();
      vi.restoreAllMocks();

      expect(getGoalCalls, toolMode).toBe(0);
      expect(res, toolMode).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "adapter_internal_error",
        invalid_args_preview: null,
        usage: { input_tokens: 557, output_tokens: 2048 },
      });
    }
  });

  it("rejects Anthropic content_block_start with invalid raw JSON in content_block.input repaired by pi-ai parseJsonWithRepair (invalid escape / raw control char), executing 0 tools and 0 Decisions", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const key = "sk-ant-r20-03-rawjson-22222222";
    const clock: MonotonicClock = { now: () => 45_000 };
    const secrets: SecretProvider = {
      get: (k) => (k === "ANTHROPIC_API_KEY" ? key : undefined),
      allValues: () => [key],
    };

    for (const toolMode of ["decision", "readonly"] as const) {
      let getGoalCalls = 0;
      // Invalid raw JSON that pi-ai's `parseJsonWithRepair` silently repairs before `onProviderStreamEvent`:
      // - decision: invalid backslash escape `\p` inside string literal
      // - readonly: raw unescaped tab control character (0x09) inside string literal
      const badStartData =
        toolMode === "decision"
          ? '{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_bad_raw","name":"classify","input":{"size":"small","reason":"bad\\path"}}}'
          : '{"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_bad_ro","name":"get_goal","input":{"note":"raw\ttab"}}}';

      const sseBadRaw = Buffer.from(
        [
          `event: message_start\ndata: ${JSON.stringify({
            type: "message_start",
            message: {
              id: "msg_bad_raw",
              type: "message",
              role: "assistant",
              content: [],
              model: "claude-test",
              stop_reason: null,
              stop_sequence: null,
              usage: { input_tokens: 45, output_tokens: 1 },
            },
          })}\n\n`,
          // Invalid raw JSON with NO input_json_delta — pi-ai's parseJsonWithRepair silently repairs it!
          `event: content_block_start\ndata: ${badStartData}\n\n`,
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

      let socketIdx = 0;
      vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
        const sock = socketIdx === 0 ? buildOkCountSocket() : buildSseSocket((i) => (i === 0 ? sseBadRaw : null));
        socketIdx += 1;
        queueMicrotask(() => sock.completeHandshake());
        return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
      });

      const prov = LLMProviderFactory.create("anthropic", {
        model: "claude-test",
        base_url: "http://ant-r20-03-rawjson.local",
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
        ...makeTurnReq(toolMode === "decision" ? "20H1" : "20H2"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await prov.dispose();
      vi.restoreAllMocks();

      expect(getGoalCalls, toolMode).toBe(0);
      expect(res, toolMode).toEqual({
        kind: "failed",
        failure: "invalid_decision",
        detail: "raw_args_unavailable",
        invalid_args_preview: null,
        usage: { input_tokens: 45, output_tokens: 12 },
      });
    }
  });

  it("short-circuits hostile < 16 MiB SSE streams (> 128 tool calls and post-terminal floods) in O(1) well under 200ms, destroys sockets, and keeps next turn healthy", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const clock: MonotonicClock = { now: () => 50_000 };

    // Subcase A: Anthropic > 128 tool calls (< 16 MiB total) -> aborts immediately well before 500 blocks, next turn succeeds.
    {
      const key = "sk-ant-r20-03-flood-33333333";
      const secrets: SecretProvider = {
        get: (k) => (k === "ANTHROPIC_API_KEY" ? key : undefined),
        allValues: () => [key],
      };
      const startFrame = Buffer.from(
        `event: message_start\ndata: ${JSON.stringify({
          type: "message_start",
          message: {
            id: "msg_many_tools",
            type: "message",
            role: "assistant",
            content: [],
            model: "claude-test",
            stop_reason: null,
            stop_sequence: null,
            usage: { input_tokens: 45, output_tokens: 1 },
          },
        })}\n\n`,
        "utf8",
      );
      const totalToolBlocks = 400;
      const sockets: PullHttpSocket[] = [];
      vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
        const idx = sockets.length;
        let sock: PullHttpSocket;
        if (idx === 0 || idx === 2) {
          sock = buildOkCountSocket();
        } else if (idx === 1) {
          sock = buildSseSocket((c) => {
            if (c === 0) return startFrame;
            if (c <= totalToolBlocks) {
              const bIdx = c - 1;
              return Buffer.from(
                [
                  `event: content_block_start\ndata: ${JSON.stringify({
                    type: "content_block_start",
                    index: bIdx,
                    content_block: { type: "tool_use", id: `toolu_${bIdx}`, name: "get_goal", input: {} },
                  })}\n\n`,
                  `event: content_block_stop\ndata: ${JSON.stringify({ type: "content_block_stop", index: bIdx })}\n\n`,
                ].join(""),
                "utf8",
              );
            }
            return null;
          });
        } else {
          sock = buildSseSocket((c) => (c === 0 ? buildOkAnthropicClassifyChunk() : null));
        }
        sockets.push(sock);
        queueMicrotask(() => sock.completeHandshake());
        return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
      });

      const prov = LLMProviderFactory.create("anthropic", {
        model: "claude-test",
        base_url: "http://ant-r20-03-flood.local",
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

      const t0 = performance.now();
      const res1 = await rt.runtime.runTurn({
        ...makeTurnReq("20I1"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      const elapsedMs = performance.now() - t0;

      expect(sockets).toHaveLength(2);
      expect(sockets[1]!.destroyed).toBe(true);
      expect(sockets[1]!.chunksPushed).toBeLessThan(200);
      expect(elapsedMs).toBeLessThan(500);
      expect(res1).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "retries_exhausted",
        invalid_args_preview: null,
        usage: { input_tokens: 557, output_tokens: 2048 },
      });

      const res2 = await rt.runtime.runTurn({
        ...makeTurnReq("20I2"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await prov.dispose();
      expect(res2.kind).toBe("decision");
      vi.restoreAllMocks();
    }

    // Subcase B: OpenAI post-terminal flood (thousands of post-terminal frames in < 16 MiB) aborts immediately and keeps next turn healthy.
    {
      const key = "sk-r20-03-oai-flood-44444444";
      const secrets: SecretProvider = {
        get: (k) => (k === "OPENAI_API_KEY" ? key : undefined),
        allValues: () => [key],
      };
      const postTermBatch = Buffer.from(
        Array.from({ length: 20 }, (_, j) =>
          `event: response.output_item.added\ndata: ${JSON.stringify({
            type: "response.output_item.added",
            output_index: j + 1,
            item: { type: "function_call", id: `fc_p_${j}`, call_id: `call_p_${j}`, name: "classify", arguments: "{}" },
          })}\n\n`,
        ).join(""),
        "utf8",
      );
      const totalPostBatches = 200; // 4000 post-terminal frames (< 1 MiB total)
      const sockets: PullHttpSocket[] = [];
      vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
        const idx = sockets.length;
        let sock: PullHttpSocket;
        if (idx === 0 || idx === 2) {
          sock = buildOkCountSocket();
        } else if (idx === 1) {
          sock = buildSseSocket((c) => {
            if (c === 0) return buildOkOpenAiClassifyChunk();
            if (c <= totalPostBatches) return postTermBatch;
            return null;
          });
        } else {
          sock = buildSseSocket((c) => (c === 0 ? buildOkOpenAiClassifyChunk() : null));
        }
        sockets.push(sock);
        queueMicrotask(() => sock.completeHandshake());
        return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
      });

      const prov = LLMProviderFactory.create("openai", {
        model: "gpt-test",
        base_url: "http://oai-r20-03-flood.local/v1",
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

      const t0 = performance.now();
      const res1 = await rt.runtime.runTurn({
        ...makeTurnReq("20J1"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      const elapsedMs = performance.now() - t0;

      expect(sockets).toHaveLength(2);
      expect(sockets[1]!.destroyed).toBe(true);
      expect(sockets[1]!.chunksPushed).toBeLessThan(20);
      expect(elapsedMs).toBeLessThan(500);
      expect(res1.kind).toBe("failed");

      const res2 = await rt.runtime.runTurn({
        ...makeTurnReq("20J2"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await prov.dispose();
      expect(res2.kind).toBe("decision");
    }
  });
});
