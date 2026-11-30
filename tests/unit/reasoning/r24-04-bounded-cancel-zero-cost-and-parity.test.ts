import http from "node:http";
import { Duplex } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createOwnedHttpTransport,
  parseDeclaredContentLength,
  ResponseTooLargeError,
} from "../../../src/reasoning/adapters/pi/http-transport.js";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type Logger,
  type MonotonicClock,
  type SecretProvider,
  type Span,
  type Telemetry,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const MAX_COUNT_BYTES = 256 * 1024;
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

interface RecordedSpan {
  name: string;
  attrs: Record<string, unknown>;
}

function makeRecordingTelemetry(): { telemetry: Telemetry; spans: RecordedSpan[] } {
  const spans: RecordedSpan[] = [];
  const telemetry: Telemetry = {
    startSpan(name, initialAttrs) {
      const rec: RecordedSpan = { name, attrs: { ...(initialAttrs ?? {}) } };
      spans.push(rec);
      const span: Span = {
        setAttr(k, v) {
          rec.attrs[k] = v;
        },
        addEvent() {},
        end() {},
      };
      return span;
    },
    recordMetric() {},
  };
  return { telemetry, spans };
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
        allowed_scope: ["classify", "stop"],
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

function buildOpenAiCachedZeroCostSse(): Buffer {
  const item = {
    type: "function_call",
    id: "fc_r24_04",
    call_id: "call_r24_04",
    name: "classify",
    arguments: '{"size":"small","reason":"ok"}',
  };
  const sse = [
    `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_r24_04", status: "in_progress", model: "gpt-test" } })}\n\n`,
    `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\n\n`,
    `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments })}\n\n`,
    `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments })}\n\n`,
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({
      type: "response.completed",
      response: {
        id: "resp_r24_04",
        status: "completed",
        model: "gpt-test",
        output: [item],
        // All 2000 input tokens are cached (non-cached input = 0), output = 500
        usage: {
          input_tokens: 2000,
          output_tokens: 500,
          total_tokens: 2500,
          input_tokens_details: { cached_tokens: 2000 },
        },
      },
    })}\n\n`,
  ].join("");
  return Buffer.from(sse, "utf8");
}

function buildAnthropicCachedZeroCostSse(): Buffer {
  const sse = [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_r24_04",
        type: "message",
        role: "assistant",
        model: "claude-test",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: 0,
          cache_read_input_tokens: 2000,
          cache_creation_input_tokens: 0,
          output_tokens: 0,
        },
      },
    })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "toolu_r24_04", name: "classify", input: {} },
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
      usage: { output_tokens: 500 },
    })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ].join("");
  return Buffer.from(sse, "utf8");
}

describe("R24-04 (A1 Imp #1/#2/#3 & A2 Imp #1/#2/#3): bounded over-limit cancel(), known $0 cost preservation, and transport parity distinction", () => {
  it("bounds response.body.cancel() wait on over-limit Content-Length (>16 MiB stream & >256 KiB count) so hung or late-rejecting cancel() still rejects promptly with 0 unhandledRejections", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      // 1) Stream > 16 MiB with a never-resolving cancel()
      let streamCancelStarted = false;
      const hungCancelStreamFetch: typeof globalThis.fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/input_tokens")) {
          return new Response(JSON.stringify({ input_tokens: 45 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        const body = new ReadableStream<Uint8Array>(
          {
            pull() {},
            cancel() {
              streamCancelStarted = true;
              return new Promise<void>(() => {});
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(body, {
          status: 200,
          headers: {
            "content-type": "text/event-stream",
            "content-length": String(MAX_STREAM_BYTES + 1),
          },
        });
      };

      const prov = LLMProviderFactory.create("openai", {
        model: "gpt-test",
        base_url: "http://oai-r24-04-hung-cancel.local/v1",
        fetch: hungCancelStreamFetch,
      });
      await prov.start();
      const clock: MonotonicClock = { now: () => 50_000 };
      const rt = AgentRuntimeFactory.create("pi", {
        provider: prov.provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(clock),
        clock,
        secrets: { get: (k) => (k === "OPENAI_API_KEY" ? "sk-r24-04-hung" : undefined), allValues: () => ["sk-r24-04-hung"] },
        logger: makeLogger(),
      });
      await rt.start();

      const t0 = performance.now();
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("44A1"),
        signal: new AbortController().signal,
      });
      const elapsedMs = performance.now() - t0;

      await rt.dispose();
      await prov.dispose();

      expect(streamCancelStarted).toBe(true);
      expect(elapsedMs).toBeLessThan(400);
      expect(res).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "retries_exhausted",
        invalid_args_preview: null,
        usage: { input_tokens: 557, output_tokens: 2048 },
      });

      // 2) Count > 256 KiB with a late-rejecting cancel() (rejects after 80ms)
      let rejectLateCancel!: (err: Error) => void;
      const lateRejectCountFetch: typeof globalThis.fetch = async () => {
        const body = new ReadableStream<Uint8Array>(
          {
            pull() {},
            cancel() {
              return new Promise<void>((_res, rej) => {
                rejectLateCancel = rej;
              });
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(body, {
          status: 200,
          headers: {
            "content-type": "application/json",
            "content-length": String(MAX_COUNT_BYTES + 1),
          },
        });
      };
      const provCount = LLMProviderFactory.create("openai", {
        model: "gpt-test",
        base_url: "http://oai-r24-04-count-cap.local/v1",
        fetch: lateRejectCountFetch,
      });
      await provCount.start();
      const tCount = performance.now();
      const countRes = await provCount.provider.countInputTokens(
        {
          model: "gpt-test",
          system: "SYS",
          messages: [{ role: "user", content: "hi" }],
          tools: [],
          tool_choice: "auto",
        },
        { signal: new AbortController().signal, timeoutMs: 5000, apiKey: "sk-r24-04-cnt" },
      );
      const countElapsedMs = performance.now() - tCount;
      // Trigger late cancel() rejection AFTER countInputTokens already settled.
      rejectLateCancel(new Error("late cancel boom"));
      await new Promise<void>((r) => setTimeout(r, 25));
      await provCount.dispose();

      expect(countElapsedMs).toBeLessThan(400);
      expect(countRes).toEqual({ ok: false, error_kind: "unknown_outcome" });
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }, 1500);

  it("preserves known cost_total = 0 and telemetry cost.total = 0 when all incurred token buckets have explicit 0 rates while unused bucket has positive rate (OpenAI & Anthropic)", async () => {
    for (const kind of ["openai", "anthropic"] as const) {
      vi.stubEnv("NODE_ENV", "test");
      const secretName = kind === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
      const key = kind === "anthropic" ? "sk-ant-r24-04-zero" : "sk-r24-04-zero";
      const sseBuf = kind === "anthropic" ? buildAnthropicCachedZeroCostSse() : buildOpenAiCachedZeroCostSse();

      const customFetch: typeof globalThis.fetch = async (input) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (url.endsWith("/input_tokens") || url.endsWith("/count_tokens")) {
          return new Response(JSON.stringify({ input_tokens: 2000 }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(new Uint8Array(sseBuf), {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      };

      // Non-placeholder pricing: unused `input` is $3/1M, while BOTH incurred buckets (`cache_read`, `output`) are explicitly $0/1M -> known $0 cost!
      const prov = LLMProviderFactory.create(kind, {
        model: kind === "anthropic" ? "claude-test" : "gpt-test",
        base_url:
          kind === "anthropic"
            ? "http://ant-r24-04-zero.local"
            : "http://oai-r24-04-zero.local/v1",
        fetch: customFetch,
        pricing: { input: 3, output: 0, cache_read: 0 },
      });
      await prov.start();

      const { telemetry, spans } = makeRecordingTelemetry();
      const clock: MonotonicClock = { now: () => 50_000 };
      const secrets: SecretProvider = {
        get: (k) => (k === secretName ? key : undefined),
        allValues: () => [key],
      };
      const rt = AgentRuntimeFactory.create("pi", {
        provider: prov.provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(clock),
        clock,
        secrets,
        logger: makeLogger(),
        telemetry,
      });
      await rt.start();

      const res = await rt.runtime.runTurn({
        ...makeTurnReq(`${kind === "anthropic" ? "A" : "O"}Z44`),
        signal: new AbortController().signal,
      });
      expect(res.kind, `${kind} decision`).toBe("decision");
      expect(res.usage, `${kind} usage`).toEqual({ input_tokens: 2000, output_tokens: 500 });

      const attemptSpans = spans.filter((s) => s.name === "reasoning.attempt");
      expect(attemptSpans, `${kind} attempt span`).toHaveLength(1);
      expect(attemptSpans[0]!.attrs["cost.total"], `${kind} span preserves known 0`).toBe(0);

      const directRes = await prov.provider.stream(
        {
          model: kind === "anthropic" ? "claude-test" : "gpt-test",
          system: "SYS",
          messages: [{ role: "user", content: "hi" }],
          tools: [],
          tool_choice: "auto",
          max_tokens: 512,
          temperature: 0,
        },
        { signal: new AbortController().signal, timeoutMs: 30_000, apiKey: key },
      );
      expect(directRes.ok, `${kind} direct ok`).toBe(true);
      if (directRes.ok) {
        expect(directRes.cost_total, `${kind} direct preserves known 0`).toBe(0);
      }

      await rt.dispose();
      await prov.dispose();
    }
  });

  it("explicitly distinguishes Node HTTP parser rejections (duplicate/non-digit Content-Length) from application-level parseDeclaredContentLength / ResponseTooLargeError on owned socket vs injected Headers", async () => {
    const runOwnedHeaderProbe = async (
      clLines: readonly string[],
    ): Promise<{ name: string; code: string | null; limitHook: number }> => {
      const transport = createOwnedHttpTransport();
      const rawResp = Buffer.from(
        [
          "HTTP/1.1 200 OK",
          "Content-Type: text/event-stream",
          ...clLines,
          "Connection: close",
          "",
          "",
        ].join("\r\n"),
        "ascii",
      );
      vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
        const sock = new RawResponseSocket(rawResp);
        queueMicrotask(() => sock.completeHandshake());
        return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
      });

      let limitHook = 0;
      try {
        await transport.fetchWithPreWriteGate(
          "http://probe-r24-04.local/v1/responses",
          { method: "POST", body: "{}" },
          {
            maxResponseBytes: MAX_STREAM_BYTES,
            onResponseTooLarge: () => {
              limitHook += 1;
            },
          },
        );
        return { name: "Resolved", code: null, limitHook };
      } catch (err) {
        const e = err as Error & { code?: string };
        return {
          name: e.name,
          code: typeof e.code === "string" ? e.code : null,
          limitHook,
        };
      } finally {
        await transport.dispose();
        vi.restoreAllMocks();
      }
    };

    // 1) Owned HTTP transport: valid single oversized decimal Content-Length hits application-level ResponseTooLargeError + limitHook
    const singleOversize = await runOwnedHeaderProbe([`Content-Length: ${MAX_STREAM_BYTES + 1}`]);
    expect(singleOversize).toEqual({
      name: ResponseTooLargeError.name,
      code: null,
      limitHook: 1,
    });

    // 2) Owned HTTP transport: duplicate Content-Length and scientific notation fail closed inside Node HTTP parser (llhttp) BEFORE response callback
    const duplicateCl = await runOwnedHeaderProbe([
      `Content-Length: ${MAX_STREAM_BYTES + 1}`,
      `Content-Length: ${MAX_STREAM_BYTES + 1}`,
    ]);
    expect(duplicateCl.code).toBe("HPE_UNEXPECTED_CONTENT_LENGTH");
    expect(duplicateCl.limitHook).toBe(0);

    const sciNotationCl = await runOwnedHeaderProbe(["Content-Length: 1e8"]);
    expect(sciNotationCl.code).toBe("HPE_INVALID_CONTENT_LENGTH");
    expect(sciNotationCl.limitHook).toBe(0);

    // 3) Application-level parser used by injected Fetch Headers handles comma-joined duplicates & rejects non-decimal tokens identically
    expect(parseDeclaredContentLength(`${MAX_STREAM_BYTES + 1}, ${MAX_STREAM_BYTES + 1}`)).toBe(
      MAX_STREAM_BYTES + 1,
    );
    expect(parseDeclaredContentLength(["100", String(MAX_STREAM_BYTES + 1)])).toBe(
      MAX_STREAM_BYTES + 1,
    );
    expect(parseDeclaredContentLength("1e8")).toBeUndefined();
    expect(parseDeclaredContentLength("9".repeat(400))).toBe(Number.MAX_SAFE_INTEGER);
  });
});
