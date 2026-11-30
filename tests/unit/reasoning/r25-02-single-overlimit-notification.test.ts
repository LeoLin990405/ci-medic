import http from "node:http";
import { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createOwnedHttpTransport,
  ResponseTooLargeError,
} from "../../../src/reasoning/adapters/pi/http-transport.js";
import { wrapGuardedFetch } from "../../../src/reasoning/adapters/pi/providers.js";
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

class RawResponseSocket extends Duplex {
  connecting = true;
  readonly writtenChunks: Buffer[] = [];
  private responded = false;
  private readonly rawResponse: Buffer;

  constructor(rawResponse: Buffer) {
    super();
    this.rawResponse = rawResponse;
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

  override _read(): void {}

  override _write(
    chunk: Buffer | string,
    encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, encoding) : Buffer.from(chunk);
    this.writtenChunks.push(buf);
    callback();
    if (!this.responded) {
      const full = Buffer.concat(this.writtenChunks).toString("utf8");
      const headerEnd = full.indexOf("\r\n\r\n");
      if (headerEnd !== -1) {
        const headerPart = full.slice(0, headerEnd);
        const clMatch = /content-length:\s*(\d+)/i.exec(headerPart);
        const expectedLen = clMatch ? Number(clMatch[1]) : 0;
        const bodyBytes = Buffer.byteLength(full.slice(headerEnd + 4), "utf8");
        if (bodyBytes >= expectedLen) {
          this.responded = true;
          this.push(this.rawResponse);
          this.push(null);
        }
      }
    }
  }
}

function encodeChunkedBody(payload: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from(`${payload.byteLength.toString(16)}\r\n`, "ascii"),
    payload,
    Buffer.from("\r\n0\r\n\r\n", "ascii"),
  ]);
}

describe("R25-02 (A1 Imp #1 / A2 Imp #1): single onResponseTooLarge notification across wrapGuardedFetch & full provider entrypoints", () => {
  it("invokes onResponseTooLarge exactly once on injected baseFetch for declared Content-Length and mid-stream oversize", async () => {
    const smallCap = 64;

    // 1) Injected baseFetch + declared Content-Length > maxResponseBytes + hanging cancel()
    {
      let pullCalls = 0;
      let cancelCalls = 0;
      let limitHook = 0;

      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pullCalls += 1;
            controller.enqueue(new Uint8Array(128));
          },
          cancel() {
            cancelCalls += 1;
            // Never resolves — verifies bounded cancel wait AND single notification.
            return new Promise<void>(() => {});
          },
        },
        { highWaterMark: 0 },
      );

      const injectedBaseFetch: typeof globalThis.fetch = async () =>
        new Response(body, {
          status: 200,
          headers: {
            "content-type": "text/event-stream",
            "content-length": String(smallCap + 1),
          },
        });

      const guarded = wrapGuardedFetch(injectedBaseFetch, {
        kind: "openai",
        expectedApiKey: "sk-r25-02-injected-declared",
        maxResponseBytes: smallCap,
        onResponseTooLarge: () => {
          limitHook += 1;
        },
      });

      const t0 = performance.now();
      let caught: unknown;
      try {
        await guarded("http://r25-02-injected.local/v1/responses", {
          method: "POST",
          body: "{}",
        });
      } catch (err) {
        caught = err;
      }
      const elapsedMs = performance.now() - t0;

      expect(caught).toBeInstanceOf(ResponseTooLargeError);
      expect(elapsedMs, `bounded cancel elapsed=${elapsedMs.toFixed(1)}ms`).toBeLessThan(1_000);
      expect(pullCalls, "injected declared over-limit must not pull body").toBe(0);
      expect(cancelCalls, "injected declared over-limit must cancel body once").toBe(1);
      expect(limitHook, "injected declared over-limit must notify onResponseTooLarge exactly once").toBe(1);
    }

    // 2) Injected baseFetch + mid-stream chunked oversize (> maxResponseBytes)
    {
      let cancelCalls = 0;
      let limitHook = 0;
      let emitted = false;

      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (!emitted) {
              emitted = true;
              controller.enqueue(new Uint8Array(smallCap + 16).fill(0x61));
            } else {
              controller.close();
            }
          },
          cancel() {
            cancelCalls += 1;
          },
        },
        { highWaterMark: 0 },
      );

      const injectedBaseFetch: typeof globalThis.fetch = async () =>
        new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });

      const guarded = wrapGuardedFetch(injectedBaseFetch, {
        kind: "anthropic",
        expectedApiKey: "sk-ant-r25-02-injected-mid",
        maxResponseBytes: smallCap,
        onResponseTooLarge: () => {
          limitHook += 1;
        },
      });

      const resp = await guarded("http://r25-02-injected-mid.local/v1/messages", {
        method: "POST",
        body: "{}",
      });
      const reader = resp.body!.getReader();
      let streamErr: unknown;
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
        }
      } catch (err) {
        streamErr = err;
      }

      expect(streamErr).toBeInstanceOf(ResponseTooLargeError);
      expect(cancelCalls).toBe(1);
      expect(limitHook, "injected mid-stream oversize must notify onResponseTooLarge exactly once").toBe(1);
    }
  });

  it("invokes onResponseTooLarge exactly once on owned http-transport for declared Content-Length and mid-stream oversize", async () => {
    const smallCap = 64;

    // 1) Owned http-transport + declared Content-Length > maxResponseBytes over in-memory Duplex socket
    {
      const transport = createOwnedHttpTransport();
      const rawResp = Buffer.from(
        [
          "HTTP/1.1 200 OK",
          "Content-Type: text/event-stream",
          `Content-Length: ${smallCap + 1}`,
          "Connection: close",
          "",
          "",
        ].join("\r\n"),
        "ascii",
      );
      let sockRef: RawResponseSocket | null = null;
      vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
        const sock = new RawResponseSocket(rawResp);
        sockRef = sock;
        queueMicrotask(() => sock.completeHandshake());
        return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
      });

      let limitHook = 0;
      const guarded = wrapGuardedFetch(transport.fetch, {
        kind: "openai",
        expectedApiKey: "sk-r25-02-owned-declared",
        ownedTransport: transport,
        maxResponseBytes: smallCap,
        onResponseTooLarge: () => {
          limitHook += 1;
        },
      });

      let caught: unknown;
      try {
        await guarded("http://r25-02-owned.local/v1/responses", {
          method: "POST",
          body: "{}",
        });
      } catch (err) {
        caught = err;
      } finally {
        await transport.dispose();
        vi.restoreAllMocks();
      }

      expect(caught).toBeInstanceOf(ResponseTooLargeError);
      expect((sockRef as RawResponseSocket | null)?.destroyed).toBe(true);
      expect(limitHook, "owned declared over-limit must notify onResponseTooLarge exactly once").toBe(1);
    }

    // 2) Owned http-transport + mid-stream chunked oversize (> maxResponseBytes)
    {
      const transport = createOwnedHttpTransport();
      const rawResp = Buffer.concat([
        Buffer.from(
          [
            "HTTP/1.1 200 OK",
            "Content-Type: text/event-stream",
            "Transfer-Encoding: chunked",
            "Connection: close",
            "",
            "",
          ].join("\r\n"),
          "ascii",
        ),
        encodeChunkedBody(Buffer.alloc(smallCap + 16, 0x62)),
      ]);
      vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
        const sock = new RawResponseSocket(rawResp);
        queueMicrotask(() => sock.completeHandshake());
        return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
      });

      let limitHook = 0;
      const guarded = wrapGuardedFetch(transport.fetch, {
        kind: "anthropic",
        expectedApiKey: "sk-ant-r25-02-owned-mid",
        ownedTransport: transport,
        maxResponseBytes: smallCap,
        onResponseTooLarge: () => {
          limitHook += 1;
        },
      });

      let streamErr: unknown;
      try {
        const resp = await guarded("http://r25-02-owned-mid.local/v1/messages", {
          method: "POST",
          body: "{}",
        });
        const reader = resp.body!.getReader();
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
        }
      } catch (err) {
        streamErr = err;
      } finally {
        await transport.dispose();
        vi.restoreAllMocks();
      }

      expect(streamErr).toBeInstanceOf(ResponseTooLargeError);
      expect(limitHook, "owned mid-stream oversize must notify onResponseTooLarge exactly once").toBe(1);
    }
  });

  it("enforces identical pre-body over-limit rejection through full OpenAI and Anthropic provider entrypoints on BOTH owned http-transport and injected baseFetch", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      for (const kind of ["openai", "anthropic"] as const) {
        const secretEnv = kind === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
        const model = kind === "openai" ? "gpt-test" : "claude-test";
        const countJson = JSON.stringify({ input_tokens: 45 });
        const countRawResp = Buffer.from(
          [
            "HTTP/1.1 200 OK",
            "Content-Type: application/json",
            `Content-Length: ${Buffer.byteLength(countJson, "utf8")}`,
            "Connection: close",
            "",
            countJson,
          ].join("\r\n"),
          "utf8",
        );
        const overlimitRawResp = Buffer.from(
          [
            "HTTP/1.1 200 OK",
            "Content-Type: text/event-stream",
            `Content-Length: ${MAX_STREAM_BYTES + 1}`,
            "Connection: close",
            "",
            "",
          ].join("\r\n"),
          "ascii",
        );

        // A) Owned HTTP transport through full LLMProviderFactory + AgentRuntimeFactory
        let ownedResult: unknown;
        {
          vi.stubEnv("NODE_ENV", "test");
          const key = `sk-r25-02-${kind}-owned`;
          const sockets: RawResponseSocket[] = [];
          let getGoalCalls = 0;

          vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
            const idx = sockets.length;
            const sock = new RawResponseSocket(idx === 0 ? countRawResp : overlimitRawResp);
            sockets.push(sock);
            queueMicrotask(() => sock.completeHandshake());
            return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
          });

          const clock: MonotonicClock = { now: () => 50_000 };
          const secrets: SecretProvider = {
            get: (k) => (k === secretEnv ? key : undefined),
            allValues: () => [key],
          };
          const prov = LLMProviderFactory.create(kind, {
            model,
            base_url: `http://r25-02-${kind}-owned.local/v1`,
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

          ownedResult = await rt.runtime.runTurn({
            ...makeTurnReq(kind === "openai" ? "2A01" : "2B01"),
            signal: new AbortController().signal,
            onEvent: async () => {},
          });

          expect(sockets, `${kind} owned: 1 count + 1 stream, 0 retries`).toHaveLength(2);
          expect(sockets[1]!.destroyed, `${kind} owned stream socket destroyed`).toBe(true);
          expect(getGoalCalls, `${kind} owned: 0 tool calls`).toBe(0);
          expect(ownedResult, `${kind} owned conservative settlement`).toEqual({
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

        // B) Injected baseFetch through full LLMProviderFactory + AgentRuntimeFactory
        let injectedResult: unknown;
        {
          vi.stubEnv("NODE_ENV", "test");
          const key = `sk-r25-02-${kind}-injected`;
          let fetchCalls = 0;
          let pullCalls = 0;
          let cancelCalls = 0;
          let getGoalCalls = 0;

          const customFetch: typeof globalThis.fetch = async (input) => {
            fetchCalls += 1;
            const url =
              typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
            if (url.endsWith("/input_tokens") || url.endsWith("/count_tokens")) {
              return new Response(countJson, {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            const stream = new ReadableStream<Uint8Array>(
              {
                pull(controller) {
                  pullCalls += 1;
                  controller.enqueue(new Uint8Array(64));
                },
                cancel() {
                  cancelCalls += 1;
                  return new Promise<void>(() => {});
                },
              },
              { highWaterMark: 0 },
            );
            return new Response(stream, {
              status: 200,
              headers: {
                "content-type": "text/event-stream",
                "content-length": String(MAX_STREAM_BYTES + 1),
              },
            });
          };

          const clock: MonotonicClock = { now: () => 50_000 };
          const secrets: SecretProvider = {
            get: (k) => (k === secretEnv ? key : undefined),
            allValues: () => [key],
          };
          const prov = LLMProviderFactory.create(kind, {
            model,
            base_url: `http://r25-02-${kind}-injected.local/v1`,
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

          const t0 = performance.now();
          injectedResult = await rt.runtime.runTurn({
            ...makeTurnReq(kind === "openai" ? "2A02" : "2B02"),
            signal: new AbortController().signal,
            onEvent: async () => {},
          });
          const elapsedMs = performance.now() - t0;

          expect(elapsedMs, `${kind} injected bounded cancel elapsed=${elapsedMs.toFixed(1)}ms`).toBeLessThan(
            1_000,
          );
          expect(fetchCalls, `${kind} injected: 1 count + 1 stream, 0 retries`).toBe(2);
          expect(pullCalls, `${kind} injected: 0 body pulls`).toBe(0);
          expect(cancelCalls, `${kind} injected: 1 bounded cancel`).toBe(1);
          expect(getGoalCalls, `${kind} injected: 0 tool calls`).toBe(0);
          expect(injectedResult, `${kind} owned vs injected settlement parity`).toEqual(ownedResult);

          await rt.dispose();
          await prov.dispose();
        }
      }
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }

    expect(unhandled, "zero unhandledRejections during over-limit cancel cleanup").toEqual([]);
  });
});
