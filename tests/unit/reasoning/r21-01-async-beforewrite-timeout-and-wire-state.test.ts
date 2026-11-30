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

function makeTurnReq(turnSuffix: string, deadlineMs = 60_000): TurnRequest {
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
    deadline_ms: deadlineMs,
  };
}

class ControlledDuplexSocket extends Duplex {
  connecting = true;
  readonly writtenChunks: Buffer[] = [];
  private readonly responder?: (writtenText: string, sock: ControlledDuplexSocket) => void;
  private responded = false;

  constructor(responder?: (writtenText: string, sock: ControlledDuplexSocket) => void) {
    super();
    this.responder = responder;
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

  totalWrittenBytes(): number {
    return this.writtenChunks.reduce((sum, b) => sum + b.byteLength, 0);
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
    if (!this.responded && this.responder) {
      const full = Buffer.concat(this.writtenChunks).toString("utf8");
      const headerEnd = full.indexOf("\r\n\r\n");
      if (headerEnd !== -1) {
        const headerPart = full.slice(0, headerEnd);
        const clMatch = /content-length:\s*(\d+)/i.exec(headerPart);
        const expectedLen = clMatch ? Number(clMatch[1]) : 0;
        const bodyBytes = Buffer.byteLength(full.slice(headerEnd + 4), "utf8");
        if (bodyBytes >= expectedLen) {
          this.responded = true;
          this.responder(full, this);
        }
      }
    }
  }
}

function buildOkCountHttpResponse(inputTokens: number): string {
  const body = JSON.stringify({ input_tokens: inputTokens });
  return [
    "HTTP/1.1 200 OK",
    "Content-Type: application/json",
    `Content-Length: ${Buffer.byteLength(body, "utf8")}`,
    "Connection: close",
    "",
    body,
  ].join("\r\n");
}

function buildOkClassifySseHttpResponse(): string {
  const item = {
    type: "function_call",
    id: "fc_r21_01",
    call_id: "call_r21_01",
    name: "classify",
    arguments: '{"size":"small","reason":"ok"}',
  };
  const sse = [
    `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_r21_01", status: "in_progress", model: "gpt-test" } })}\n\n`,
    `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\n\n`,
    `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments })}\n\n`,
    `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments })}\n\n`,
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_r21_01", status: "completed", model: "gpt-test", output: [item], usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 } } })}\n\n`,
  ].join("");
  return [
    "HTTP/1.1 200 OK",
    "Content-Type: text/event-stream",
    `Content-Length: ${Buffer.byteLength(sse, "utf8")}`,
    "Connection: close",
    "",
    sse,
  ].join("\r\n");
}

describe("R21-01 (A1 #2 & A2 #1): transport write state on real-timer timeouts & async beforeWrite cancellation", () => {
  it("cancels hanging async verifyBeforeWrite on real call timeout with 0 HTTP bytes, 0/0 usage, closed BreakerRegistry across 5 turns, and turn #6 succeeding", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const key = "sk-r21-01-async-bw-11111111";
    const host = "oai-r21-01-async-bw.local";
    const clock: MonotonicClock = { now: () => 50_000 };
    const breakers = new BreakerRegistry(clock, 30_000);
    const bKey = { providerId: "openai", hostKey: host };

    let hangNextStreamBeforeWrite = true;
    let streamHandshakeCompleted = false;
    const sockets: ControlledDuplexSocket[] = [];

    vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
      const idx = sockets.length;
      const isCount = idx % 2 === 0;
      const sock = new ControlledDuplexSocket((_req, s) => {
        s.push(isCount ? buildOkCountHttpResponse(45) : buildOkClassifySseHttpResponse());
        s.push(null);
      });
      sockets.push(sock);
      queueMicrotask(() => {
        if (!isCount && hangNextStreamBeforeWrite) {
          streamHandshakeCompleted = true;
        }
        sock.completeHandshake();
      });
      return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
    });

    // Versioned async SecretProvider: passes R18-01 concrete version gate, but hangs inside
    // completion's async `verifyBeforeWrite` (`secrets.get`) past real `attempt_timeout_ms` (60ms).
    const secrets = {
      version: 1,
      get: async (k: string) => {
        if (k !== "OPENAI_API_KEY") return undefined;
        if (streamHandshakeCompleted) {
          streamHandshakeCompleted = false;
          // Hang until real attempt_timeout_ms timer aborts linked.controller!
          return await new Promise<string | undefined>(() => {});
        }
        return key;
      },
      allValues: async () => [key],
    } as SecretProvider;

    const prov = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: `http://${host}/v1`,
      attempt_timeout_ms: 60,
    });
    await prov.start();
    const rt = AgentRuntimeFactory.create("pi", {
      provider: prov.provider,
      goalView: makeGoalView(),
      breakers,
      clock,
      secrets,
      logger: makeLogger(),
    });
    await rt.start();

    for (let i = 1; i <= 5; i += 1) {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(`21A${i}`, 60_000),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      const streamSock = sockets[i * 2 - 1]!;
      expect(streamSock.totalWrittenBytes(), `turn ${i}`).toBe(0);
      expect(streamSock.destroyed, `turn ${i} socket destroyed`).toBe(true);
      expect(res, `turn ${i}`).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "retries_exhausted",
        invalid_args_preview: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(breakers.getState(bKey), `breaker after turn ${i}`).toBe("closed");
      expect(breakers.isOpenOrProbeBusy(bKey, 50_000), `breaker open check after turn ${i}`).toBe(false);
    }

    // Turn #6 (normal, non-hanging beforeWrite) must NOT be blocked and must send & succeed.
    hangNextStreamBeforeWrite = false;
    const res6 = await rt.runtime.runTurn({
      ...makeTurnReq("21A6", 60_000),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt.dispose();
    await prov.dispose();

    expect(sockets).toHaveLength(12);
    expect(sockets[11]!.totalWrittenBytes()).toBeGreaterThan(0);
    expect(res6.kind).toBe("decision");
    expect(breakers.getState(bKey)).toBe("closed");
  });

  it("opens shared BreakerRegistry after 5 post-flush real-timer server hangs (wire_sent: true) and short-circuits turn #6 with circuit_open", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const key = "sk-r21-01-postflush-tmo-22222222";
    const host = "oai-r21-01-postflush-tmo.local";
    const clock: MonotonicClock = { now: () => 50_000 };
    const breakers = new BreakerRegistry(clock, 30_000);
    const bKey = { providerId: "openai", hostKey: host };
    const sockets: ControlledDuplexSocket[] = [];

    vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
      const idx = sockets.length;
      const isCount = idx % 2 === 0;
      const sock = new ControlledDuplexSocket(
        isCount
          ? (_req, s) => {
              s.push(buildOkCountHttpResponse(45));
              s.push(null);
            }
          : () => {
              // Post-flush server hang: request bytes arrived, server never responds until attempt_timeout_ms fires.
            },
      );
      sockets.push(sock);
      queueMicrotask(() => sock.completeHandshake());
      return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
    });

    const secrets: SecretProvider = {
      get: (k) => (k === "OPENAI_API_KEY" ? key : undefined),
      allValues: () => [key],
    };

    const prov = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: `http://${host}/v1`,
      attempt_timeout_ms: 60,
    });
    await prov.start();
    const rt = AgentRuntimeFactory.create("pi", {
      provider: prov.provider,
      goalView: makeGoalView(),
      breakers,
      clock,
      secrets,
      logger: makeLogger(),
    });
    await rt.start();

    for (let i = 1; i <= 5; i += 1) {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(`21B${i}`, 60_000),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      const streamSock = sockets[i * 2 - 1]!;
      expect(streamSock.totalWrittenBytes(), `turn ${i}`).toBeGreaterThan(0);
      expect(res, `turn ${i}`).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "retries_exhausted",
        invalid_args_preview: null,
        usage: { input_tokens: 557, output_tokens: 2048 },
      });
    }

    expect(breakers.getState(bKey)).toBe("open");

    // Turn #6 must short-circuit immediately with circuit_open and 0 new sockets.
    const res6 = await rt.runtime.runTurn({
      ...makeTurnReq("21B6", 60_000),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt.dispose();
    await prov.dispose();

    expect(sockets).toHaveLength(10);
    expect(res6).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "circuit_open",
      invalid_args_preview: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
  });

  it("cancels slow async verifyBeforeWrite promptly on real call timeout on injected fetch with 0 upstream calls and closed breaker", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const key = "sk-r21-01-custom-fetch-33333333";
    const host = "oai-r21-01-custom-fetch.local";
    const clock: MonotonicClock = { now: () => 50_000 };
    const breakers = new BreakerRegistry(clock, 30_000);
    const bKey = { providerId: "openai", hostKey: host };

    let delayNextStreamBeforeWrite = true;
    let countFinishedForTurn = false;
    let getCallsAfterCount = 0;
    let streamFetchCalls = 0;
    const pendingTimers: ReturnType<typeof setTimeout>[] = [];

    const customFetch: typeof globalThis.fetch = async (input) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.endsWith("/input_tokens")) {
        countFinishedForTurn = true;
        getCallsAfterCount = 0;
        return new Response(JSON.stringify({ input_tokens: 45 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      streamFetchCalls += 1;
      const item = {
        type: "function_call",
        id: "fc_r21_01_cf",
        call_id: "call_r21_01_cf",
        name: "classify",
        arguments: '{"size":"small","reason":"ok"}',
      };
      const sse = [
        `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_r21_01_cf", status: "in_progress", model: "gpt-test" } })}\n\n`,
        `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\n\n`,
        `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments })}\n\n`,
        `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments })}\n\n`,
        `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
        `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_r21_01_cf", status: "completed", model: "gpt-test", output: [item], usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 } } })}\n\n`,
      ].join("");
      return new Response(sse, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      });
    };

    const secrets = {
      version: 1,
      get: async (k: string) => {
        if (k !== "OPENAI_API_KEY") return undefined;
        if (countFinishedForTurn && delayNextStreamBeforeWrite) {
          getCallsAfterCount += 1;
          // Call #1 after count is request-wrapper's pre-attempt resolveApiKey();
          // Call #2 is stream's async verifyBeforeWrite() inside attempt_timeout_ms!
          if (getCallsAfterCount === 2) {
            return await new Promise<string | undefined>((resolve) => {
              const t = setTimeout(() => resolve(key), 500);
              t.unref?.();
              pendingTimers.push(t);
            });
          }
        }
        return key;
      },
      allValues: async () => [key],
    } as SecretProvider;

    const prov = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: `http://${host}/v1`,
      fetch: customFetch,
      attempt_timeout_ms: 40,
    });
    await prov.start();
    const rt = AgentRuntimeFactory.create("pi", {
      provider: prov.provider,
      goalView: makeGoalView(),
      breakers,
      clock,
      secrets,
      logger: makeLogger(),
    });
    await rt.start();

    try {
      const startedAt = performance.now();
      for (let i = 1; i <= 5; i += 1) {
        countFinishedForTurn = false;
        const res = await rt.runtime.runTurn({
          ...makeTurnReq(`21C${i}`, 60_000),
          signal: new AbortController().signal,
          onEvent: async () => {},
        });
        expect(res, `turn ${i}`).toEqual({
          kind: "failed",
          failure: "llm_unavailable",
          detail: "retries_exhausted",
          invalid_args_preview: null,
          usage: { input_tokens: 0, output_tokens: 0 },
        });
        expect(breakers.getState(bKey), `breaker after turn ${i}`).toBe("closed");
      }
      const elapsedMs = performance.now() - startedAt;
      // 5 turns * 40ms timeout must finish far below 5 * 500ms = 2500ms!
      expect(elapsedMs).toBeLessThan(1200);
      expect(streamFetchCalls).toBe(0);

      delayNextStreamBeforeWrite = false;
      countFinishedForTurn = false;
      const res6 = await rt.runtime.runTurn({
        ...makeTurnReq("21C6", 60_000),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(streamFetchCalls).toBe(1);
      expect(res6.kind).toBe("decision");
      expect(breakers.getState(bKey)).toBe("closed");
    } finally {
      for (const t of pendingTimers) clearTimeout(t);
      await rt.dispose();
      await prov.dispose();
    }
  });
});
