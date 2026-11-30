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

function makeTurnReq(turnSuffix: string, deadlineMs = 30000): TurnRequest {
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

class PausedHttpSocket extends Duplex {
  connecting = true;
  readonly writtenChunks: Buffer[] = [];
  private readonly responder?: (writtenText: string, sock: PausedHttpSocket) => void;
  private responded = false;

  constructor(responder?: (writtenText: string, sock: PausedHttpSocket) => void) {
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
    id: "fc_r18_02",
    call_id: "call_r18_02",
    name: "classify",
    arguments: '{"size":"small","reason":"ok"}',
  };
  const sse = [
    `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_r18_02", status: "in_progress", model: "gpt-test" } })}\n\n`,
    `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\n\n`,
    `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments })}\n\n`,
    `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments })}\n\n`,
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_r18_02", status: "completed", model: "gpt-test", output: [item], usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 } } })}\n\n`,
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

describe("R18-02 (Auditor 1 #2): re-check abort & monotonic deadline AFTER sync credential check before socket commit", () => {
  it("writes 0 HTTP bytes and returns aborted(turn_timeout) when monotonic clock crosses deadlineAt - minInitMs during sync secrets.get() inside count authorizeWrite", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const key = "sk-r18-02-cnt-get-deadline-1111";
    let nowMs = 10_000;
    const deadlineMs = 30_000; // deadlineAt = 40_000, minInitMs = 1000 -> latestSendAt = 39_000
    const clock: MonotonicClock = { now: () => nowMs };

    let handshakeDone = false;
    let postHandshakeGetCalls = 0;
    const sockets: PausedHttpSocket[] = [];

    vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
      const sock = new PausedHttpSocket((_req, s) => {
        s.push(buildOkCountHttpResponse(45));
        s.push(null);
      });
      sockets.push(sock);
      queueMicrotask(() => {
        handshakeDone = true;
        sock.completeHandshake();
      });
      return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
    });

    const secrets: SecretProvider = {
      get: (k) => {
        if (k !== "OPENAI_API_KEY") return undefined;
        if (handshakeDone) {
          postHandshakeGetCalls += 1;
          // Calls 1 & 2 are inside async verifyWriteBoundarySecrets (resolveApiKey + Step 3);
          // Call 3 is inside synchronous authorizeWrite -> verifyCredentialSyncAtWrite!
          if (postHandshakeGetCalls === 3) {
            // Cross deadlineAt - minInitMs (39_000) while keeping real wall-clock timer un-fired.
            nowMs = 39_500;
          }
        }
        return key;
      },
      allValues: () => [key],
    };

    const prov = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://oai-r18-02-cnt-get.local/v1",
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
      ...makeTurnReq("82A1", deadlineMs),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt.dispose();
    await prov.dispose();

    expect(postHandshakeGetCalls).toBe(3);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.totalWrittenBytes()).toBe(0);
    expect(res).toEqual({
      kind: "aborted",
      abort_reason: "turn_timeout",
      usage: { input_tokens: 0, output_tokens: 0 },
    });
  });

  it("writes 0 HTTP bytes and returns aborted(turn_timeout) when monotonic clock crosses deadlineAt during sync secrets.allValues() inside count authorizeWrite", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const key = "sk-r18-02-cnt-all-deadline-2222";
    let nowMs = 10_000;
    const deadlineMs = 30_000; // deadlineAt = 40_000
    const clock: MonotonicClock = { now: () => nowMs };

    let handshakeDone = false;
    let postHandshakeAllValuesCalls = 0;
    const sockets: PausedHttpSocket[] = [];

    vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
      const sock = new PausedHttpSocket((_req, s) => {
        s.push(buildOkCountHttpResponse(45));
        s.push(null);
      });
      sockets.push(sock);
      queueMicrotask(() => {
        handshakeDone = true;
        sock.completeHandshake();
      });
      return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
    });

    const secrets: SecretProvider = {
      get: (k) => (k === "OPENAI_API_KEY" ? key : undefined),
      allValues: () => {
        if (handshakeDone) {
          postHandshakeAllValuesCalls += 1;
          // Calls 1 & 2 are inside verifyWriteBoundarySecrets; Call 3 is inside sync authorizeWrite!
          if (postHandshakeAllValuesCalls === 3) {
            nowMs = 40_050;
          }
        }
        return [key];
      },
    };

    const prov = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://oai-r18-02-cnt-all.local/v1",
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
      ...makeTurnReq("82B2", deadlineMs),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt.dispose();
    await prov.dispose();

    expect(postHandshakeAllValuesCalls).toBe(3);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.totalWrittenBytes()).toBe(0);
    expect(res).toEqual({
      kind: "aborted",
      abort_reason: "turn_timeout",
      usage: { input_tokens: 0, output_tokens: 0 },
    });
  });

  it("writes 0 HTTP bytes on synchronous abort during count allValues() AND on stream clock crossing deadlineAt - minNeeded during stream authorizeWrite", async () => {
    vi.stubEnv("NODE_ENV", "test");

    // Subcase A: Synchronous abort triggered inside count authorizeWrite -> secrets.allValues()
    {
      const key = "sk-r18-02-cnt-abort-3333";
      const ac = new AbortController();
      let handshakeDone = false;
      let postHandshakeAllValuesCalls = 0;
      const sockets: PausedHttpSocket[] = [];

      vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
        const sock = new PausedHttpSocket((_req, s) => {
          s.push(buildOkCountHttpResponse(45));
          s.push(null);
        });
        sockets.push(sock);
        queueMicrotask(() => {
          handshakeDone = true;
          sock.completeHandshake();
        });
        return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
      });

      const secrets: SecretProvider = {
        get: (k) => (k === "OPENAI_API_KEY" ? key : undefined),
        allValues: () => {
          if (handshakeDone) {
            postHandshakeAllValuesCalls += 1;
            if (postHandshakeAllValuesCalls === 3) {
              ac.abort("kill");
            }
          }
          return [key];
        },
      };

      const prov = LLMProviderFactory.create("openai", {
        model: "gpt-test",
        base_url: "http://oai-r18-02-cnt-abort.local/v1",
      });
      await prov.start();
      const rt = AgentRuntimeFactory.create("pi", {
        provider: prov.provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets,
        logger: makeLogger(),
      });
      await rt.start();

      const res = await rt.runtime.runTurn({
        ...makeTurnReq("82C1"),
        signal: ac.signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await prov.dispose();

      expect(postHandshakeAllValuesCalls).toBe(3);
      expect(sockets).toHaveLength(1);
      expect(sockets[0]!.totalWrittenBytes()).toBe(0);
      expect(res).toEqual({
        kind: "aborted",
        abort_reason: "kill",
        usage: { input_tokens: 0, output_tokens: 0 },
      });
    }

    vi.restoreAllMocks();

    // Subcase B: Stream monotonic clock crosses deadlineAt - minNeeded during sync secrets.get() in authorizeWrite
    {
      const key = "sk-r18-02-stm-deadline-4444";
      let nowMs = 10_000;
      const deadlineMs = 30_000; // deadlineAt = 40_000, first attempt minNeeded = 1000 -> latestSendAt = 39_000
      const clock: MonotonicClock = { now: () => nowMs };

      let streamHandshakeDone = false;
      let streamPostHandshakeGetCalls = 0;
      const sockets: PausedHttpSocket[] = [];

      vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
        const idx = sockets.length;
        const sock = new PausedHttpSocket((_req, s) => {
          s.push(idx === 0 ? buildOkCountHttpResponse(45) : buildOkClassifySseHttpResponse());
          s.push(null);
        });
        sockets.push(sock);
        queueMicrotask(() => {
          if (idx === 1) streamHandshakeDone = true;
          sock.completeHandshake();
        });
        return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
      });

      const secrets: SecretProvider = {
        get: (k) => {
          if (k !== "OPENAI_API_KEY") return undefined;
          if (streamHandshakeDone) {
            streamPostHandshakeGetCalls += 1;
            if (streamPostHandshakeGetCalls === 3) {
              nowMs = 39_500;
            }
          }
          return key;
        },
        allValues: () => [key],
      };

      const prov = LLMProviderFactory.create("openai", {
        model: "gpt-test",
        base_url: "http://oai-r18-02-stm-deadline.local/v1",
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
        ...makeTurnReq("82C2", deadlineMs),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await prov.dispose();

      expect(streamPostHandshakeGetCalls).toBe(3);
      expect(sockets).toHaveLength(2);
      expect(sockets[0]!.totalWrittenBytes()).toBeGreaterThan(0);
      expect(sockets[1]!.totalWrittenBytes()).toBe(0);
      expect(res).toEqual({
        kind: "aborted",
        abort_reason: "turn_timeout",
        usage: { input_tokens: 0, output_tokens: 0 },
      });
    }
  });
});
