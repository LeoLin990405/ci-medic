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
  type TurnEvent,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import { createStepExecutor } from "../../../src/reasoning/testing.js";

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

class BarrierStreamSocket extends Duplex {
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

  pushLateChunk(data: Buffer): void {
    if (this.destroyed || this.finished) return;
    this.push(encodeHttpChunk(data));
  }

  private pump(): void {
    if (this.destroyed || this.finished || !this.requestReceived) return;
    if (!this.headersSent) {
      this.headersSent = true;
      if (!this.push(this.headersBuf)) return;
    }
    while (!this.destroyed && !this.finished) {
      const next = this.nextBodyChunk(this.chunksPushed);
      if (next === "hold") return;
      if (next === null) {
        this.finished = true;
        this.push(Buffer.from("0\r\n\r\n", "ascii"));
        this.push(null);
        return;
      }
      this.chunksPushed += 1;
      if (!this.push(encodeHttpChunk(next))) return;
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
    id: "fc_r23_02",
    call_id: "call_r23_02",
    name: "classify",
    arguments: '{"size":"small","reason":"ok"}',
  };
  return Buffer.from(
    [
      `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_r23_02", status: "in_progress", model: "gpt-test" } })}\n\n`,
      `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\n\n`,
      `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments })}\n\n`,
      `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments })}\n\n`,
      `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
      `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_r23_02", status: "completed", model: "gpt-test", output: [item], usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 } } })}\n\n`,
    ].join(""),
    "utf8",
  );
}

describe("R23-02 (A1 #2 & A2 #2): deterministic post-kill settlement from pre-abort sealed usage only and bounded await of wrapper settlement", () => {
  it("awaits actual wrapper settlement after pi loop exits on kill when terminal usage was sealed BEFORE abort, settling exact 45/12 with 0 post-return mutations", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const key = "sk-r23-02-preseal-11111111";
    const validBuf = buildValidOpenAiClassifySse();
    const sockets: BarrierStreamSocket[] = [];
    let getGoalCalls = 0;

    // Deterministic barrier: hold chunk 1 after chunk 0 delivers & seals the complete terminal frame.
    let resolveChunk0Delivered!: () => void;
    const chunk0Delivered = new Promise<void>((r) => {
      resolveChunk0Delivered = r;
    });

    vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
      const idx = sockets.length;
      const sock =
        idx === 0
          ? new BarrierStreamSocket(makeChunkedHeaders("application/json"), (c) =>
              c === 0 ? buildOkCountChunk(45) : null,
            )
          : new BarrierStreamSocket(makeChunkedHeaders("text/event-stream"), (c) => {
              if (c === 0) return validBuf;
              resolveChunk0Delivered();
              return "hold";
            });
      sockets.push(sock);
      queueMicrotask(() => sock.completeHandshake());
      return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
    });

    const prov = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://oai-r23-02-preseal.local/v1",
    });
    await prov.start();

    // Wrap the real provider so its stream() cleanup finishes deterministically 30ms AFTER abort —
    // long after pi's inner stream closes and loopPromise exits (< 2ms), proving runtime.ts awaits
    // the ACTUAL stepExecutor settlement Promise rather than only loopPromise!
    const realProv = prov.provider;
    let releaseCleanup!: () => void;
    const cleanupBarrier = new Promise<void>((r) => {
      releaseCleanup = r;
    });
    let cleanupFinished = false;
    const wrappedProvider: LLMProvider = {
      ...realProv,
      countInputTokens: (p, o) => realProv.countInputTokens(p, o),
      stream: async (p, o) => {
        const res = await realProv.stream(p, o);
        await cleanupBarrier;
        cleanupFinished = true;
        return res;
      },
    };

    const clock: MonotonicClock = { now: () => 50_000 };
    const secrets: SecretProvider = {
      get: (k) => (k === "OPENAI_API_KEY" ? key : undefined),
      allValues: () => [key],
    };
    const rt = AgentRuntimeFactory.create("pi", {
      provider: wrappedProvider,
      goalView: makeGoalView(() => {
        getGoalCalls += 1;
      }),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
    });
    await rt.start();

    const ac = new AbortController();
    const events: TurnEvent[] = [];
    const t0 = performance.now();
    const turnPromise = rt.runtime.runTurn({
      ...makeTurnReq("2A01"),
      signal: ac.signal,
      onEvent: async (ev) => {
        events.push(ev);
      },
    });

    // Wait deterministically until chunk 0 (complete terminal frame) has been pushed and processed.
    await chunk0Delivered;
    await new Promise<void>((r) => setTimeout(r, 15));

    // Fire kill AFTER terminal frame was sealed; release wrapper cleanup 30ms later (well after pi loop exits).
    ac.abort("kill");
    const releaseTimer = setTimeout(() => {
      releaseCleanup();
    }, 30);

    try {
      const res = await turnPromise;
      const elapsedMs = performance.now() - t0;

      expect(elapsedMs).toBeLessThan(1000);
      expect(cleanupFinished).toBe(true);
      expect(getGoalCalls).toBe(0);
      expect(events).toHaveLength(0);
      expect(res).toEqual({
        kind: "aborted",
        abort_reason: "kill",
        usage: { input_tokens: 45, output_tokens: 12 },
      });
      // Verify zero post-return usage mutation after runTurn settles.
      await new Promise<void>((r) => setTimeout(r, 25));
      expect(res).toEqual({
        kind: "aborted",
        abort_reason: "kill",
        usage: { input_tokens: 45, output_tokens: 12 },
      });
    } finally {
      clearTimeout(releaseTimer);
      releaseCleanup();
      await rt.dispose();
      await prov.dispose();
    }
  });

  it("discards late unsealed usage returned after kill (both ok:true and error_kind:'aborted' late replies, plus post-abort SSE frames) and retains conservative 557/2048", async () => {
    // Subcase A: kill fires BEFORE any terminal frame; provider resolves 10ms AFTER kill with `ok: true, usage: 10/5`.
    {
      let resolveStreamStarted!: () => void;
      const streamStarted = new Promise<void>((r) => {
        resolveStreamStarted = r;
      });
      let releaseLateReply!: () => void;
      const lateReplyBarrier = new Promise<void>((r) => {
        releaseLateReply = r;
      });

      const lateOkProvider: LLMProvider = {
        providerId: "openai",
        hostKey: "late-ok.local",
        model: "gpt-test",
        maxOutputTokens: 2048,
        marginPct: 10,
        marginAbs: 512,
        guardTokens: 2048,
        countTimeoutMs: 5000,
        attemptTimeoutMs: 30000,
        requiresApiKey: false,
        countInputTokens: async () => ({ ok: true, input_tokens: 45 }),
        stream: async () => {
          resolveStreamStarted();
          await lateReplyBarrier;
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: "tc_late", name: "classify", raw_arguments: { size: "small", reason: "late" } }],
            usage: { input_tokens: 10, output_tokens: 5 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        },
      };

      const rt = AgentRuntimeFactory.create("pi", {
        provider: lateOkProvider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry({ now: () => 50_000 }),
        clock: { now: () => 50_000 },
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
      });
      await rt.start();

      const ac = new AbortController();
      const events: TurnEvent[] = [];
      const turnPromise = rt.runtime.runTurn({
        ...makeTurnReq("2B01"),
        signal: ac.signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });

      await streamStarted;
      ac.abort("kill");
      // Release late reply 10ms AFTER kill (well inside any 50ms cleanup window!).
      const t = setTimeout(() => releaseLateReply(), 10);
      try {
        const res = await turnPromise;
        expect(events).toHaveLength(0);
        expect(res).toEqual({
          kind: "aborted",
          abort_reason: "kill",
          usage: { input_tokens: 557, output_tokens: 2048 },
        });
      } finally {
        clearTimeout(t);
        releaseLateReply();
        await rt.dispose();
      }
    }

    // Subcase B: kill fires BEFORE any terminal frame; provider resolves 10ms AFTER kill with
    // `{ ok: false, error_kind: "aborted", usage: { 10, 5 } }` (plain unsealed usage object!).
    {
      let resolveStreamStarted!: () => void;
      const streamStarted = new Promise<void>((r) => {
        resolveStreamStarted = r;
      });
      let releaseLateAbort!: () => void;
      const lateAbortBarrier = new Promise<void>((r) => {
        releaseLateAbort = r;
      });

      const latePlainAbortProvider: LLMProvider = {
        providerId: "openai",
        hostKey: "late-abort.local",
        model: "gpt-test",
        maxOutputTokens: 2048,
        marginPct: 10,
        marginAbs: 512,
        guardTokens: 2048,
        countTimeoutMs: 5000,
        attemptTimeoutMs: 30000,
        requiresApiKey: false,
        countInputTokens: async () => ({ ok: true, input_tokens: 45 }),
        stream: async () => {
          resolveStreamStarted();
          await lateAbortBarrier;
          return {
            ok: false,
            error_kind: "aborted",
            usage: { input_tokens: 10, output_tokens: 5 },
          };
        },
      };

      const exec = createStepExecutor({ breakers: new BreakerRegistry({ now: () => 50_000 }) });
      const ac = new AbortController();
      const deltas: Array<{ inD: number; outD: number }> = [];
      const execPromise = exec({
        provider: latePlainAbortProvider,
        payload: {
          model: "gpt-test",
          system: "SYS",
          messages: [{ role: "user", content: "hi" }],
          tools: [],
          tool_choice: "auto",
        },
        budgetRemainingTokens: 100_000,
        tokensUsedSoFar: 0,
        deadlineAt: 80_000,
        clock: { now: () => 50_000 },
        secrets: { get: () => undefined, allValues: () => [] },
        signal: ac.signal,
        logicalStep: 1,
        isFirstAttemptOfTurn: true,
        attemptsSoFar: 0,
        maxAttempts: 5,
        onUsageDelta: (inD, outD) => deltas.push({ inD, outD }),
      });

      await streamStarted;
      ac.abort("kill");
      const t = setTimeout(() => releaseLateAbort(), 10);
      try {
        const out = await execPromise;
        expect(out.abortedReason).toBe("kill");
        expect(out.usageAdded).toEqual({ input_tokens: 557, output_tokens: 2048 });
        const sumIn = deltas.reduce((a, d) => a + d.inD, 0);
        const sumOut = deltas.reduce((a, d) => a + d.outD, 0);
        expect({ input_tokens: sumIn, output_tokens: sumOut }).toEqual({
          input_tokens: 557,
          output_tokens: 2048,
        });
      } finally {
        clearTimeout(t);
        releaseLateAbort();
      }
    }

    // Subcase C: direct createStepExecutor on `lateOkProvider` (resolves `ok: true, usage: 10/5`
    // 10ms AFTER kill without any pre-abort sealed callback) MUST keep conservative 557/2048.
    {
      let resolveStreamStarted!: () => void;
      const streamStarted = new Promise<void>((r) => {
        resolveStreamStarted = r;
      });
      let releaseLateOk!: () => void;
      const lateOkBarrier = new Promise<void>((r) => {
        releaseLateOk = r;
      });
      const lateOkDirectProvider: LLMProvider = {
        providerId: "openai",
        hostKey: "late-ok-direct.local",
        model: "gpt-test",
        maxOutputTokens: 2048,
        marginPct: 10,
        marginAbs: 512,
        guardTokens: 2048,
        countTimeoutMs: 5000,
        attemptTimeoutMs: 30000,
        requiresApiKey: false,
        countInputTokens: async () => ({ ok: true, input_tokens: 45 }),
        stream: async () => {
          resolveStreamStarted();
          await lateOkBarrier;
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: "tc_late2", name: "classify", raw_arguments: { size: "small", reason: "late" } }],
            usage: { input_tokens: 10, output_tokens: 5 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        },
      };

      const exec = createStepExecutor({ breakers: new BreakerRegistry({ now: () => 50_000 }) });
      const ac = new AbortController();
      const execPromise = exec({
        provider: lateOkDirectProvider,
        payload: {
          model: "gpt-test",
          system: "SYS",
          messages: [{ role: "user", content: "hi" }],
          tools: [],
          tool_choice: "auto",
        },
        budgetRemainingTokens: 100_000,
        tokensUsedSoFar: 0,
        deadlineAt: 80_000,
        clock: { now: () => 50_000 },
        secrets: { get: () => undefined, allValues: () => [] },
        signal: ac.signal,
        logicalStep: 1,
        isFirstAttemptOfTurn: true,
        attemptsSoFar: 0,
        maxAttempts: 5,
      });

      await streamStarted;
      ac.abort("kill");
      const t = setTimeout(() => releaseLateOk(), 10);
      try {
        const out = await execPromise;
        expect(out.abortedReason).toBe("kill");
        expect(out.usageAdded).toEqual({ input_tokens: 557, output_tokens: 2048 });
      } finally {
        clearTimeout(t);
        releaseLateOk();
      }
    }

    // Subcase D: real OpenAI provider via BarrierStreamSocket where kill fires BEFORE any terminal
    // frame arrives, and a late `response.completed` SSE frame is pushed AFTER kill. Must retain
    // conservative 557/2048 (pre-abort freeze rejects post-abort SSE sealing).
    {
      vi.stubEnv("NODE_ENV", "test");
      const key = "sk-r23-02-postabort-22222222";
      const sockets: BarrierStreamSocket[] = [];
      let resolveStreamOpened!: () => void;
      const streamOpened = new Promise<void>((r) => {
        resolveStreamOpened = r;
      });
      const createdFrame = Buffer.from(
        `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_late", status: "in_progress", model: "gpt-test" } })}\n\n`,
        "utf8",
      );

      vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
        const idx = sockets.length;
        const sock =
          idx === 0
            ? new BarrierStreamSocket(makeChunkedHeaders("application/json"), (c) =>
                c === 0 ? buildOkCountChunk(45) : null,
              )
            : new BarrierStreamSocket(makeChunkedHeaders("text/event-stream"), (c) => {
                if (c === 0) return createdFrame;
                resolveStreamOpened();
                return "hold";
              });
        sockets.push(sock);
        queueMicrotask(() => sock.completeHandshake());
        return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
      });

      const prov = LLMProviderFactory.create("openai", {
        model: "gpt-test",
        base_url: "http://oai-r23-02-postabort.local/v1",
      });
      await prov.start();
      const clock: MonotonicClock = { now: () => 50_000 };
      const secrets: SecretProvider = {
        get: (k) => (k === "OPENAI_API_KEY" ? key : undefined),
        allValues: () => [key],
      };
      const rt = AgentRuntimeFactory.create("pi", {
        provider: prov.provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(clock),
        clock,
        secrets,
        logger: makeLogger(),
      });
      await rt.start();

      const ac = new AbortController();
      const turnPromise = rt.runtime.runTurn({
        ...makeTurnReq("2D01"),
        signal: ac.signal,
      });

      await streamOpened;
      await new Promise<void>((r) => setTimeout(r, 10));
      ac.abort("kill");
      sockets[1]?.pushLateChunk(buildValidOpenAiClassifySse());

      try {
        const res = await turnPromise;
        expect(res).toEqual({
          kind: "aborted",
          abort_reason: "kill",
          usage: { input_tokens: 557, output_tokens: 2048 },
        });
      } finally {
        await rt.dispose();
        await prov.dispose();
      }
    }
  });

  it("aborts cleanly within < 1s with conservative 557/2048, 0 decisions, and 0 events when provider hangs indefinitely on kill", async () => {
    let resolveStreamStarted!: () => void;
    const streamStarted = new Promise<void>((r) => {
      resolveStreamStarted = r;
    });
    const hungProvider: LLMProvider = {
      providerId: "openai",
      hostKey: "hung.local",
      model: "gpt-test",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 30000,
      requiresApiKey: false,
      countInputTokens: async () => ({ ok: true, input_tokens: 45 }),
      stream: async () => {
        resolveStreamStarted();
        return await new Promise(() => {});
      },
    };

    const rt = AgentRuntimeFactory.create("pi", {
      provider: hungProvider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry({ now: () => 50_000 }),
      clock: { now: () => 50_000 },
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    await rt.start();

    const ac = new AbortController();
    const events: TurnEvent[] = [];
    const turnPromise = rt.runtime.runTurn({
      ...makeTurnReq("2C01"),
      signal: ac.signal,
      onEvent: async (ev) => {
        events.push(ev);
      },
    });

    await streamStarted;
    const killAt = performance.now();
    ac.abort("kill");
    const res = await turnPromise;
    const elapsedAfterKillMs = performance.now() - killAt;
    await rt.dispose();

    expect(elapsedAfterKillMs).toBeLessThan(500);
    expect(events).toHaveLength(0);
    expect(res).toEqual({
      kind: "aborted",
      abort_reason: "kill",
      usage: { input_tokens: 557, output_tokens: 2048 },
    });
  });
});
