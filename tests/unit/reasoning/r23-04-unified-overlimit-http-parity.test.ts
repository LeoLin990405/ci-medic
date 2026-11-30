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

function makeContentLengthHeaders(contentType: string, clHeaderLines: readonly string[]): Buffer {
  return Buffer.from(
    [
      "HTTP/1.1 200 OK",
      `Content-Type: ${contentType}`,
      ...clHeaderLines,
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
  bodyChunksPushed = 0;
  private requestReceived = false;
  private headersSent = false;
  private finished = false;
  private readonly headersBuf: Buffer;
  private readonly chunked: boolean;
  private readonly nextBodyChunk: (index: number) => Buffer | null;

  constructor(
    headersBuf: Buffer,
    chunked: boolean,
    nextBodyChunk: (index: number) => Buffer | null,
  ) {
    super();
    this.headersBuf = headersBuf;
    this.chunked = chunked;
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
      // Yield once after pushing headers so transport can reject oversized Content-Length before body.
      queueMicrotask(() => this.pump());
      return;
    }
    while (!this.destroyed && !this.finished) {
      const next = this.nextBodyChunk(this.bodyChunksPushed);
      if (next === null) {
        this.finished = true;
        if (this.chunked) {
          this.push(Buffer.from("0\r\n\r\n", "ascii"));
        }
        this.push(null);
        return;
      }
      this.bodyChunksPushed += 1;
      const wire = this.chunked ? encodeHttpChunk(next) : next;
      if (!this.push(wire)) return;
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
    id: "fc_r23_04",
    call_id: "call_r23_04",
    name: "classify",
    arguments: '{"size":"small","reason":"ok"}',
  };
  return Buffer.from(
    [
      `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_r23_04", status: "in_progress", model: "gpt-test" } })}\n\n`,
      `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\n\n`,
      `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments })}\n\n`,
      `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments })}\n\n`,
      `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_r23_04", status: "completed", model: "gpt-test", output: [item], usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 } } })}\n\n`,
    ].join(""),
    "utf8",
  );
}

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

describe("R23-04 (A2 Imp #1): unified over-limit HTTP settlement parity across owned http-transport and injected baseFetch", () => {
  it("rejects Content-Length > 16 MiB (single and RFC-9110 duplicate headers) BEFORE delivering any body bytes on BOTH owned http-transport and injected baseFetch, awaiting async body cancellation and keeping conservative 557/2048", async () => {
    const validSse = buildValidOpenAiClassifySse();
    const overBytes = MAX_STREAM_BYTES + 4096;
    const padChunks = buildExactCommentPaddingChunks(overBytes - validSse.byteLength);
    // Body begins with a complete valid terminal frame (45/12) in chunk 0, followed by >16 MiB padding.
    const bodyChunks = [validSse, ...padChunks];

    for (const headerMode of ["single-cl", "duplicate-cl"] as const) {
      // 1) Owned http-transport path
      {
        vi.stubEnv("NODE_ENV", "test");
        const key = `sk-r23-04-owned-${headerMode}`;
        const sockets: PullHttpSocket[] = [];
        let getGoalCalls = 0;
        const clLines =
          headerMode === "single-cl"
            ? [`Content-Length: ${overBytes}`]
            : [`Content-Length: ${overBytes}`, `Content-Length: ${overBytes}`];

        vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
          const idx = sockets.length;
          const sock =
            idx === 0
              ? new PullHttpSocket(makeChunkedHeaders("application/json"), true, (c) =>
                  c === 0 ? buildOkCountChunk(45) : null,
                )
              : new PullHttpSocket(makeContentLengthHeaders("text/event-stream", clLines), false, (c) =>
                  c < bodyChunks.length ? bodyChunks[c]! : null,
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
          base_url: `http://oai-r23-04-owned-${headerMode}.local/v1`,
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
          ...makeTurnReq(headerMode === "single-cl" ? "4A01" : "4A02"),
          signal: new AbortController().signal,
          onEvent: async () => {},
        });

        expect(sockets, `owned/${headerMode} no retries`).toHaveLength(2);
        expect(sockets[1]!.destroyed, `owned/${headerMode} socket destroyed`).toBe(true);
        expect(sockets[1]!.bodyChunksPushed, `owned/${headerMode} 0 body chunks pushed`).toBe(0);
        expect(getGoalCalls, `owned/${headerMode} 0 tools`).toBe(0);
        expect(res, `owned/${headerMode} conservative settlement`).toEqual({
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

      // 2) Injected baseFetch path (with async cancel() hook!)
      {
        vi.stubEnv("NODE_ENV", "test");
        const key = `sk-r23-04-inj-${headerMode}`;
        let fetchCalls = 0;
        let pullCalls = 0;
        let asyncCancelCompleted = false;
        let getGoalCalls = 0;

        const customFetch: typeof globalThis.fetch = async (input) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          if (url.endsWith("/input_tokens")) {
            return new Response(JSON.stringify({ input_tokens: 45 }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          fetchCalls += 1;
          let cursor = 0;
          const stream = new ReadableStream<Uint8Array>({
            pull(controller) {
              pullCalls += 1;
              if (cursor >= bodyChunks.length) {
                controller.close();
                return;
              }
              const next = bodyChunks[cursor++]!;
              controller.enqueue(new Uint8Array(next.buffer, next.byteOffset, next.byteLength));
            },
            async cancel() {
              // Simulate async transport stream teardown (must be awaited BEFORE runTurn returns!).
              await new Promise<void>((r) => setTimeout(r, 15));
              asyncCancelCompleted = true;
            },
          }, { highWaterMark: 0 });
          const headers = new Headers({ "content-type": "text/event-stream" });
          if (headerMode === "single-cl") {
            headers.set("content-length", String(overBytes));
          } else {
            headers.append("content-length", String(overBytes));
            headers.append("content-length", String(overBytes));
          }
          return new Response(stream, { status: 200, headers });
        };

        const clock: MonotonicClock = { now: () => 50_000 };
        const secrets: SecretProvider = {
          get: (k) => (k === "OPENAI_API_KEY" ? key : undefined),
          allValues: () => [key],
        };
        const prov = LLMProviderFactory.create("openai", {
          model: "gpt-test",
          base_url: `http://oai-r23-04-inj-${headerMode}.local/v1`,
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
          ...makeTurnReq(headerMode === "single-cl" ? "4B01" : "4B02"),
          signal: new AbortController().signal,
          onEvent: async () => {},
        });

        expect(fetchCalls, `injected/${headerMode} no retries`).toBe(1);
        expect(pullCalls, `injected/${headerMode} 0 body pulls`).toBe(0);
        expect(asyncCancelCompleted, `injected/${headerMode} async cancel awaited before return`).toBe(true);
        expect(getGoalCalls, `injected/${headerMode} 0 tools`).toBe(0);
        expect(res, `injected/${headerMode} conservative settlement`).toEqual({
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
    }
  });

  it("enforces strict RFC 9110 decimal Content-Length parsing (ignoring non-digit scientific notation like '1e8') identically and settles identical chunked >16 MiB prefix usage on BOTH transports", async () => {
    const validSse = buildValidOpenAiClassifySse();

    // Subcase A: non-RFC Content-Length ("1e8") on a valid small 200 stream MUST NOT trigger false ResponseTooLargeError.
    {
      vi.stubEnv("NODE_ENV", "test");
      const key = "sk-r23-04-nonrfc-cl";
      const customFetch: typeof globalThis.fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/input_tokens")) {
          return new Response(JSON.stringify({ input_tokens: 45 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(new Uint8Array(validSse), {
          status: 200,
          headers: {
            "content-type": "text/event-stream",
            "content-length": "1e8",
          },
        });
      };

      const clock: MonotonicClock = { now: () => 50_000 };
      const secrets: SecretProvider = {
        get: (k) => (k === "OPENAI_API_KEY" ? key : undefined),
        allValues: () => [key],
      };
      const prov = LLMProviderFactory.create("openai", {
        model: "gpt-test",
        base_url: "http://oai-r23-04-nonrfc.local/v1",
        fetch: customFetch,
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
        ...makeTurnReq("4C01"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await prov.dispose();

      expect(res.kind).toBe("decision");
      expect(res.usage).toEqual({ input_tokens: 45, output_tokens: 12 });
    }

    // Subcase B: Omitted Content-Length (chunked) crossing 16 MiB produces identical 16 MiB prefix
    // settlement across BOTH owned http-transport and injected baseFetch (45/12 when terminal frame
    // completes <= 16 MiB; 557/2048 when terminal frame straddles 16 MiB).
    for (const boundaryMode of ["terminal-before-cap", "terminal-straddles-cap"] as const) {
      const padBytes =
        boundaryMode === "terminal-before-cap"
          ? MAX_STREAM_BYTES - validSse.byteLength - 256
          : MAX_STREAM_BYTES - (validSse.byteLength - 30);
      const padChunks = buildExactCommentPaddingChunks(padBytes);
      const tailChunks =
        boundaryMode === "terminal-before-cap"
          ? [validSse, Buffer.from(`:${"t".repeat(4094)}\n`, "ascii")]
          : [validSse];
      const allChunks = [...padChunks, ...tailChunks];
      const expectedUsage =
        boundaryMode === "terminal-before-cap"
          ? { input_tokens: 45, output_tokens: 12 }
          : { input_tokens: 557, output_tokens: 2048 };

      // Owned http-transport
      const ownedRes = await (async () => {
        vi.stubEnv("NODE_ENV", "test");
        const key = `sk-r23-04-chk-owned-${boundaryMode}`;
        const sockets: PullHttpSocket[] = [];
        vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
          const idx = sockets.length;
          const sock =
            idx === 0
              ? new PullHttpSocket(makeChunkedHeaders("application/json"), true, (c) =>
                  c === 0 ? buildOkCountChunk(45) : null,
                )
              : new PullHttpSocket(makeChunkedHeaders("text/event-stream"), true, (c) =>
                  c < allChunks.length ? allChunks[c]! : null,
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
          base_url: `http://oai-r23-04-chk-owned-${boundaryMode}.local/v1`,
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
          ...makeTurnReq(boundaryMode === "terminal-before-cap" ? "4D01" : "4D02"),
          signal: new AbortController().signal,
          onEvent: async () => {},
        });
        expect(sockets[1]!.destroyed).toBe(true);
        await rt.dispose();
        await prov.dispose();
        vi.restoreAllMocks();
        return res;
      })();

      // Injected baseFetch
      const injectedRes = await (async () => {
        vi.stubEnv("NODE_ENV", "test");
        const key = `sk-r23-04-chk-inj-${boundaryMode}`;
        let streamCancelled = false;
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
              if (cursor >= allChunks.length) {
                controller.close();
                return;
              }
              const next = allChunks[cursor++]!;
              controller.enqueue(new Uint8Array(next.buffer, next.byteOffset, next.byteLength));
            },
            cancel() {
              streamCancelled = true;
            },
          }, { highWaterMark: 0 });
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
          base_url: `http://oai-r23-04-chk-inj-${boundaryMode}.local/v1`,
          fetch: customFetch,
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
          ...makeTurnReq(boundaryMode === "terminal-before-cap" ? "4E01" : "4E02"),
          signal: new AbortController().signal,
          onEvent: async () => {},
        });
        expect(streamCancelled).toBe(true);
        await rt.dispose();
        await prov.dispose();
        vi.restoreAllMocks();
        return res;
      })();

      expect(ownedRes, `owned/${boundaryMode}`).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "retries_exhausted",
        invalid_args_preview: null,
        usage: expectedUsage,
      });
      expect(injectedRes, `injected/${boundaryMode} parity with owned`).toEqual(ownedRes);
    }
  });
});
