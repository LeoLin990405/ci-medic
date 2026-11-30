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
  type RealProviderConfig,
  type SecretProvider,
  type Span,
  type Telemetry,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import { createStepExecutor } from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";

type PricingInput = {
  input: number;
  output: number;
  cache_read?: number;
  cache_write?: number;
};

type RealConfigWithPricing = RealProviderConfig & { pricing?: PricingInput };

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

class SimpleHttpSocket extends Duplex {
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

function buildHttpResponse(contentType: string, body: string): Buffer {
  return Buffer.from(
    [
      "HTTP/1.1 200 OK",
      `Content-Type: ${contentType}`,
      `Content-Length: ${Buffer.byteLength(body, "utf8")}`,
      "Connection: close",
      "",
      body,
    ].join("\r\n"),
    "utf8",
  );
}

function buildOpenAiClassifyHttpResponse(inputTokens: number, outputTokens: number): Buffer {
  const item = {
    type: "function_call",
    id: "fc_r22_04",
    call_id: "call_r22_04",
    name: "classify",
    arguments: '{"size":"small","reason":"ok"}',
  };
  const sse = [
    `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_r22_04", status: "in_progress", model: "gpt-test" } })}\n\n`,
    `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\n\n`,
    `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments })}\n\n`,
    `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments })}\n\n`,
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_r22_04", status: "completed", model: "gpt-test", output: [item], usage: { input_tokens: inputTokens, output_tokens: outputTokens, total_tokens: inputTokens + outputTokens } } })}\n\n`,
  ].join("");
  return buildHttpResponse("text/event-stream", sse);
}

function buildAnthropicClassifyHttpResponse(
  inputTokens: number,
  outputTokens: number,
  cacheRead = 0,
  cacheWrite = 0,
): Buffer {
  const sse = [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_r22_04",
        type: "message",
        role: "assistant",
        model: "claude-test",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: inputTokens,
          cache_read_input_tokens: cacheRead,
          cache_creation_input_tokens: cacheWrite,
          output_tokens: 0,
        },
      },
    })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "toolu_r22_04", name: "classify", input: {} },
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
      usage: { output_tokens: outputTokens },
    })}\n\n`,
    `event: message_stop\ndata: ${JSON.stringify({ type: "message_stop" })}\n\n`,
  ].join("");
  return buildHttpResponse("text/event-stream", sse);
}

describe("R22-04 (A2 #5): omit unknown cost.total when model pricing rates are unconfigured or zero placeholders", () => {
  it("omits cost_total and telemetry cost.total attribute when pricing is unconfigured or all-zero placeholder on OpenAI and Anthropic", async () => {
    for (const kind of ["openai", "anthropic"] as const) {
      for (const pricingMode of ["omitted", "zero-placeholder"] as const) {
        vi.stubEnv("NODE_ENV", "test");
        const secretName = kind === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
        const key = kind === "anthropic" ? `sk-ant-r22-04-${pricingMode}` : `sk-r22-04-${pricingMode}`;
        const sseResp =
          kind === "anthropic"
            ? buildAnthropicClassifyHttpResponse(45, 12)
            : buildOpenAiClassifyHttpResponse(45, 12);
        const countResp = buildHttpResponse("application/json", JSON.stringify({ input_tokens: 45 }));

        let connIdx = 0;
        vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
          const isCount = connIdx === 0;
          connIdx += 1;
          const sock = new SimpleHttpSocket(isCount ? countResp : sseResp);
          queueMicrotask(() => sock.completeHandshake());
          return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
        });

        const cfg: RealConfigWithPricing = {
          model: kind === "anthropic" ? "claude-test" : "gpt-test",
          base_url:
            kind === "anthropic"
              ? `http://ant-r22-04-${pricingMode}.local`
              : `http://oai-r22-04-${pricingMode}.local/v1`,
          ...(pricingMode === "zero-placeholder"
            ? { pricing: { input: 0, output: 0, cache_read: 0, cache_write: 0 } }
            : {}),
        };
        const prov = LLMProviderFactory.create(kind, cfg);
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
          ...makeTurnReq(`${kind === "anthropic" ? "A" : "O"}${pricingMode === "omitted" ? "1" : "2"}4`),
          signal: new AbortController().signal,
          onEvent: async () => {},
        });
        expect(res.kind, `${kind}/${pricingMode}`).toBe("decision");
        expect(res.usage, `${kind}/${pricingMode}`).toEqual({ input_tokens: 45, output_tokens: 12 });

        const attemptSpans = spans.filter((s) => s.name === "reasoning.attempt");
        expect(attemptSpans, `${kind}/${pricingMode} attempt span`).toHaveLength(1);
        expect(attemptSpans[0]!.attrs["input_tokens"]).toBe(45);
        expect(attemptSpans[0]!.attrs["output_tokens"]).toBe(12);
        // Must NOT report misleading cost.total = 0 when pricing is unknown/placeholder!
        expect("cost.total" in attemptSpans[0]!.attrs, `${kind}/${pricingMode} omit cost.total`).toBe(false);

        // Also check direct provider.stream() omits cost_total.
        const directRes = await prov.provider.stream(
          {
            model: cfg.model,
            system: "SYS",
            messages: [{ role: "user", content: "hi" }],
            tools: [],
            tool_choice: "auto",
            max_tokens: 512,
            temperature: 0,
          },
          { signal: new AbortController().signal, apiKey: key },
        );
        expect(directRes.ok, `${kind}/${pricingMode} direct stream ok`).toBe(true);
        if (directRes.ok) {
          expect(directRes.cost_total, `${kind}/${pricingMode} direct cost_total omitted`).toBeUndefined();
        }

        await rt.dispose();
        await prov.dispose();
        vi.restoreAllMocks();
      }
    }
  });

  it("accurately computes cost_total and emits telemetry cost.total when approved non-placeholder pricing rates are configured (OpenAI & Anthropic)", async () => {
    for (const kind of ["openai", "anthropic"] as const) {
      vi.stubEnv("NODE_ENV", "test");
      const secretName = kind === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
      const key = kind === "anthropic" ? "sk-ant-r22-04-priced" : "sk-r22-04-priced";
      const sseResp =
        kind === "anthropic"
          ? buildAnthropicClassifyHttpResponse(1000, 500, 2000, 1000)
          : buildOpenAiClassifyHttpResponse(1000, 500);
      // Anthropic's confirmed usage includes uncached + cache-read + cache-write tokens (4000);
      // mirror that complete bound so this pricing test reaches cost settlement instead of the
      // wrapper's intended over-grant stop. OpenAI's ordinary input count stays 1000.
      const countResp = buildHttpResponse(
        "application/json",
        JSON.stringify({ input_tokens: kind === "anthropic" ? 4000 : 1000 }),
      );

      let connIdx = 0;
      vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
        const isCount = connIdx === 0;
        connIdx += 1;
        const sock = new SimpleHttpSocket(isCount ? countResp : sseResp);
        queueMicrotask(() => sock.completeHandshake());
        return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
      });

      const mutablePricing: PricingInput = {
        input: 3,
        output: 15,
        cache_read: 0.3,
        cache_write: 3.75,
      };
      const cfg: RealConfigWithPricing = {
        model: kind === "anthropic" ? "claude-test" : "gpt-test",
        base_url:
          kind === "anthropic" ? "http://ant-r22-04-priced.local" : "http://oai-r22-04-priced.local/v1",
        pricing: mutablePricing,
      };
      const prov = LLMProviderFactory.create(kind, cfg);
      // Post-create mutation of caller pricing object must NOT affect snapshotted rates (R6-05).
      mutablePricing.input = 0;
      mutablePricing.output = 0;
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
        ...makeTurnReq(kind === "anthropic" ? "AP04" : "OP04"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await prov.dispose();
      vi.restoreAllMocks();

      expect(res.kind, kind).toBe("decision");
      const attemptSpans = spans.filter((s) => s.name === "reasoning.attempt");
      expect(attemptSpans, kind).toHaveLength(1);
      const expectedCost =
        kind === "anthropic"
          ? (3 * 1000 + 0.3 * 2000 + 3.75 * 1000 + 15 * 500) / 1_000_000 // 0.01485
          : (3 * 1000 + 15 * 500) / 1_000_000; // 0.0105
      expect(attemptSpans[0]!.attrs["cost.total"], `${kind} cost.total`).toBeTypeOf("number");
      expect(attemptSpans[0]!.attrs["cost.total"] as number, `${kind} exact cost`).toBeCloseTo(
        expectedCost,
        10,
      );
    }
  });

  it("suppresses placeholder cost_total = 0 on non-zero token usage in request-wrapper and rejects invalid negative pricing at factory creation", async () => {
    vi.stubEnv("NODE_ENV", "test");

    // 1. Defense in depth in request-wrapper: custom provider reporting cost_total = 0 with non-zero tokens.
    const fakeZeroCostProvider: LLMProvider = {
      countInputTokens: async () => ({ ok: true, input_tokens: 45 }),
      stream: async () => ({
        ok: true,
        text: "",
        tool_calls: [{ id: "tc1", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
        usage: { input_tokens: 45, output_tokens: 12 },
        usage_present: true,
        cost_total: 0,
        stop_reason: "tool_use",
      }),
    };
    const { telemetry, spans } = makeRecordingTelemetry();
    const exec = createStepExecutor({ breakers: new BreakerRegistry() });
    const out = await exec({
      provider: fakeZeroCostProvider,
      payload: {
        model: "fake-model",
        system: "SYS",
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        tool_choice: "auto",
      },
      budgetRemainingTokens: 100_000,
      deadlineAt: Date.now() + 30_000,
      clock: { now: () => Date.now() },
      secrets: { get: () => undefined, allValues: () => [] },
      signal: new AbortController().signal,
      telemetry,
      logicalStep: 1,
      attemptsSoFar: 0,
      maxAttempts: 5,
    });
    expect(out.response?.ok).toBe(true);
    const attemptSpans = spans.filter((s) => s.name === "reasoning.attempt");
    expect(attemptSpans).toHaveLength(1);
    expect("cost.total" in attemptSpans[0]!.attrs).toBe(false);

    // 2. Factory rejects invalid negative or non-finite pricing rates.
    expect(() =>
      LLMProviderFactory.create("openai", {
        model: "gpt-test",
        pricing: { input: -1, output: 10 },
      } as RealProviderConfig),
    ).toThrow();
    expect(() =>
      LLMProviderFactory.create("anthropic", {
        model: "claude-test",
        pricing: { input: Number.NaN, output: 10 },
      } as RealProviderConfig),
    ).toThrow();
  });
});
