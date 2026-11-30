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
  type ModelPricingRates,
  type MonotonicClock,
  type SecretProvider,
  type Span,
  type Telemetry,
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

function buildOpenAiSseResponse(
  nonCachedInput: number,
  outputTokens: number,
  cachedTokens = 0,
  cacheWriteTokens = 0,
): Buffer {
  const totalInput = nonCachedInput + cachedTokens + cacheWriteTokens;
  const item = {
    type: "function_call",
    id: "fc_r23_03",
    call_id: "call_r23_03",
    name: "classify",
    arguments: '{"size":"small","reason":"ok"}',
  };
  const usagePayload: Record<string, unknown> = {
    input_tokens: totalInput,
    output_tokens: outputTokens,
    total_tokens: totalInput + outputTokens,
  };
  if (cachedTokens > 0 || cacheWriteTokens > 0) {
    usagePayload["input_tokens_details"] = {
      ...(cachedTokens > 0 ? { cached_tokens: cachedTokens } : {}),
      ...(cacheWriteTokens > 0 ? { cache_write_tokens: cacheWriteTokens } : {}),
    };
  }
  const sse = [
    `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_r23_03", status: "in_progress", model: "gpt-test" } })}\n\n`,
    `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\n\n`,
    `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments })}\n\n`,
    `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments })}\n\n`,
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_r23_03", status: "completed", model: "gpt-test", output: [item], usage: usagePayload } })}\n\n`,
  ].join("");
  return buildHttpResponse("text/event-stream", sse);
}

function buildAnthropicSseResponse(
  nonCachedInput: number,
  outputTokens: number,
  cacheRead = 0,
  cacheWrite = 0,
): Buffer {
  const sse = [
    `event: message_start\ndata: ${JSON.stringify({
      type: "message_start",
      message: {
        id: "msg_r23_03",
        type: "message",
        role: "assistant",
        model: "claude-test",
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: {
          input_tokens: nonCachedInput,
          cache_read_input_tokens: cacheRead,
          cache_creation_input_tokens: cacheWrite,
          output_tokens: 0,
        },
      },
    })}\n\n`,
    `event: content_block_start\ndata: ${JSON.stringify({
      type: "content_block_start",
      index: 0,
      content_block: { type: "tool_use", id: "toolu_r23_03", name: "classify", input: {} },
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

async function runSinglePricingCase(opts: {
  kind: "openai" | "anthropic";
  pricing: ModelPricingRates;
  nonCachedInput: number;
  outputTokens: number;
  cacheRead: number;
  cacheWrite: number;
  suffix: string;
}): Promise<{
  attemptAttrs: Record<string, unknown>;
  directCostTotal: number | undefined;
}> {
  vi.stubEnv("NODE_ENV", "test");
  const secretName = opts.kind === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
  const key = opts.kind === "anthropic" ? `sk-ant-r23-03-${opts.suffix}` : `sk-r23-03-${opts.suffix}`;
  const sseResp =
    opts.kind === "anthropic"
      ? buildAnthropicSseResponse(opts.nonCachedInput, opts.outputTokens, opts.cacheRead, opts.cacheWrite)
      : buildOpenAiSseResponse(opts.nonCachedInput, opts.outputTokens, opts.cacheRead, opts.cacheWrite);
  const countResp = buildHttpResponse(
    "application/json",
    JSON.stringify({ input_tokens: opts.nonCachedInput + opts.cacheRead + opts.cacheWrite }),
  );

  let connIdx = 0;
  vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
    const isCount = connIdx === 0;
    connIdx += 1;
    const sock = new SimpleHttpSocket(isCount ? countResp : sseResp);
    queueMicrotask(() => sock.completeHandshake());
    return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
  });

  const model = opts.kind === "anthropic" ? "claude-test" : "gpt-test";
  const prov = LLMProviderFactory.create(opts.kind, {
    model,
    base_url:
      opts.kind === "anthropic"
        ? `http://ant-r23-03-${opts.suffix}.local`
        : `http://oai-r23-03-${opts.suffix}.local/v1`,
    pricing: opts.pricing,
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

  try {
    const res = await rt.runtime.runTurn({
      ...makeTurnReq(opts.suffix),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(res.kind, `${opts.kind}/${opts.suffix}`).toBe("decision");
    const attemptSpans = spans.filter((s) => s.name === "reasoning.attempt");
    expect(attemptSpans, `${opts.kind}/${opts.suffix} attempt span`).toHaveLength(1);

    const directRes = await prov.provider.stream(
      {
        model,
        system: "SYS",
        messages: [{ role: "user", content: "hi" }],
        tools: [],
        tool_choice: "auto",
        max_tokens: 512,
        temperature: 0,
      },
      { signal: new AbortController().signal, apiKey: key, timeoutMs: 30_000 },
    );
    expect(directRes.ok, `${opts.kind}/${opts.suffix} direct ok`).toBe(true);
    return {
      attemptAttrs: attemptSpans[0]!.attrs,
      directCostTotal: directRes.ok ? directRes.cost_total : undefined,
    };
  } finally {
    await rt.dispose();
    await prov.dispose();
    vi.restoreAllMocks();
  }
}

describe("R23-03 (A1 Imp #4 & A2 Imp #2): omit cost.total when any incurred token bucket lacks explicit pricing", () => {
  it("omits cost_total and telemetry cost.total when cache_read or cache_write rate is omitted and response incurs > 0 tokens in that bucket (OpenAI & Anthropic)", async () => {
    for (const kind of ["openai", "anthropic"] as const) {
      // Missing cache_read with > 0 cacheRead tokens -> MUST omit cost.total
      const missingRead = await runSinglePricingCase({
        kind,
        pricing: { input: 3, output: 15 },
        nonCachedInput: 1000,
        outputTokens: 500,
        cacheRead: 2000,
        cacheWrite: 0,
        suffix: `${kind === "anthropic" ? "A" : "O"}R03`,
      });
      expect("cost.total" in missingRead.attemptAttrs, `${kind} missing cache_read omits span cost.total`).toBe(false);
      expect(missingRead.directCostTotal, `${kind} missing cache_read omits cost_total`).toBeUndefined();

      // Missing cache_write with > 0 cacheWrite tokens -> MUST omit cost.total
      const missingWrite = await runSinglePricingCase({
        kind,
        pricing: { input: 3, output: 15, cache_read: 0.3 },
        nonCachedInput: 1000,
        outputTokens: 500,
        cacheRead: 2000,
        cacheWrite: 1000,
        suffix: `${kind === "anthropic" ? "A" : "O"}W03`,
      });
      expect("cost.total" in missingWrite.attemptAttrs, `${kind} missing cache_write omits span cost.total`).toBe(false);
      expect(missingWrite.directCostTotal, `${kind} missing cache_write omits cost_total`).toBeUndefined();
    }
  });

  it("emits exact cost.total when cache rates are omitted and response incurs 0 cache tokens (OpenAI & Anthropic)", async () => {
    for (const kind of ["openai", "anthropic"] as const) {
      const zeroCache = await runSinglePricingCase({
        kind,
        pricing: { input: 3, output: 15 },
        nonCachedInput: 1000,
        outputTokens: 500,
        cacheRead: 0,
        cacheWrite: 0,
        suffix: `${kind === "anthropic" ? "A" : "O"}Z03`,
      });
      const expected = (3 * 1000 + 15 * 500) / 1_000_000; // 0.0105
      expect(zeroCache.attemptAttrs["cost.total"], `${kind} zero-cache span cost.total`).toBeCloseTo(expected, 10);
      expect(zeroCache.directCostTotal, `${kind} zero-cache direct cost_total`).toBeCloseTo(expected, 10);
    }
  });

  it("distinguishes explicit 0 cache rate from omitted rate: emits exact cost.total when explicit cache_read: 0 covers > 0 cacheRead tokens (OpenAI & Anthropic)", async () => {
    for (const kind of ["openai", "anthropic"] as const) {
      const explicitZero = await runSinglePricingCase({
        kind,
        pricing: { input: 3, output: 15, cache_read: 0 },
        nonCachedInput: 1000,
        outputTokens: 500,
        cacheRead: 2000,
        cacheWrite: 0,
        suffix: `${kind === "anthropic" ? "A" : "O"}E03`,
      });
      const expected = (3 * 1000 + 0 * 2000 + 15 * 500) / 1_000_000; // 0.0105
      expect(explicitZero.attemptAttrs["cost.total"], `${kind} explicit-0 cache_read span cost.total`).toBeCloseTo(
        expected,
        10,
      );
      expect(explicitZero.directCostTotal, `${kind} explicit-0 cache_read direct cost_total`).toBeCloseTo(
        expected,
        10,
      );

      // Explicit input: 0 with positive output: 15 and explicit cache_read: 0 is non-placeholder and complete.
      const explicitZeroInput = await runSinglePricingCase({
        kind,
        pricing: { input: 0, output: 15, cache_read: 0 },
        nonCachedInput: 1000,
        outputTokens: 500,
        cacheRead: 2000,
        cacheWrite: 0,
        suffix: `${kind === "anthropic" ? "A" : "O"}I03`,
      });
      const expectedZeroIn = (15 * 500) / 1_000_000; // 0.0075
      expect(explicitZeroInput.attemptAttrs["cost.total"], `${kind} explicit-0 input span cost.total`).toBeCloseTo(
        expectedZeroIn,
        10,
      );
      expect(explicitZeroInput.directCostTotal, `${kind} explicit-0 input direct cost_total`).toBeCloseTo(
        expectedZeroIn,
        10,
      );
    }
  });
});
