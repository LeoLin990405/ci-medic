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
    id: "fc_r20_01",
    call_id: "call_r20_01",
    name: "classify",
    arguments: '{"size":"small","reason":"ok"}',
  };
  const sse = [
    `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_r20_01", status: "in_progress", model: "gpt-test" } })}\n\n`,
    `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\n\n`,
    `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments })}\n\n`,
    `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments })}\n\n`,
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_r20_01", status: "completed", model: "gpt-test", output: [item], usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 } } })}\n\n`,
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

describe("R20-01 (A1 #1/Imp #1 & A2 #2): pre-flush sync kill zero-byte rollback & non-breaker local pre-send timeout", () => {
  it("rolls back to 0 bytes, 0/0 usage, 0 request_attempts, 0 logical_steps, and releases half-open probe slot when kill fires synchronously during finalCommitCheck", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const key = "sk-r20-01-sync-kill-11111111";
    const host = "oai-r20-01-sync-kill.local";
    const nowMs = 35_000;
    const turnAbort = new AbortController();
    let streamHandshakeDone = false;
    let streamPostHandshakeGetCalls = 0;
    let armedAfterSyncGet = false;
    let clockCallsAfterSyncGet = 0;

    const clock: MonotonicClock = {
      now: () => {
        if (armedAfterSyncGet) {
          clockCallsAfterSyncGet += 1;
          // Call 1 after sync get is authorizeWriteBoundary() (commits wireSent/probe slot/pre-charge);
          // Call 2 after sync get is finalCommitCheck() right before req.end() -> abort("kill") synchronously!
          if (clockCallsAfterSyncGet === 2) {
            armedAfterSyncGet = false;
            turnAbort.abort("kill");
          }
        }
        return nowMs;
      },
    };

    const breakers = new BreakerRegistry(clock, 30_000);
    const bKey = { providerId: "openai", hostKey: host };
    for (let i = 0; i < 5; i += 1) {
      const slot = breakers.tryClaimSendSlot(bKey, 1_000);
      if (slot.ok) breakers.recordFailure(bKey, slot, "http_5xx", 1_000);
    }
    expect(breakers.getState(bKey)).toBe("open");
    expect(breakers.isOpenOrProbeBusy(bKey, nowMs)).toBe(false);

    const sockets: PausedHttpSocket[] = [];
    vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
      const idx = sockets.length;
      const isCount = idx % 2 === 0;
      const sock = new PausedHttpSocket((_req, s) => {
        s.push(isCount ? buildOkCountHttpResponse(45) : buildOkClassifySseHttpResponse());
        s.push(null);
      });
      sockets.push(sock);
      queueMicrotask(() => {
        if (idx === 1) streamHandshakeDone = true;
        sock.completeHandshake();
      });
      return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
    });

    const recordedTurnSpans: Array<Record<string, unknown>> = [];
    const telemetry: Telemetry = {
      startSpan(name) {
        const attrs: Record<string, unknown> = {};
        if (name === "reasoning.turn") recordedTurnSpans.push(attrs);
        return {
          setAttr(k, v) {
            attrs[k] = v;
          },
          recordError() {},
          end() {},
        };
      },
      counter: () => ({ inc() {} }),
      histogram: () => ({ observe() {} }),
      flush: async () => {},
    };

    const secrets: SecretProvider = {
      get: (k) => {
        if (k !== "OPENAI_API_KEY") return undefined;
        if (streamHandshakeDone) {
          streamPostHandshakeGetCalls += 1;
          if (streamPostHandshakeGetCalls === 3) {
            streamHandshakeDone = false;
            armedAfterSyncGet = true;
          }
        }
        return key;
      },
      allValues: () => [key],
    };

    const prov = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: `http://${host}/v1`,
    });
    await prov.start();
    const rt = AgentRuntimeFactory.create("pi", {
      provider: prov.provider,
      goalView: makeGoalView(),
      breakers,
      clock,
      secrets,
      logger: makeLogger(),
      telemetry,
    });
    await rt.start();

    const res1 = await rt.runtime.runTurn({
      ...makeTurnReq("20A1", 60_000),
      signal: turnAbort.signal,
      onEvent: async () => {},
    });

    expect(sockets).toHaveLength(2);
    expect(sockets[0]!.totalWrittenBytes()).toBeGreaterThan(0);
    expect(sockets[1]!.totalWrittenBytes()).toBe(0);
    expect(res1).toEqual({
      kind: "aborted",
      abort_reason: "kill",
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    expect(recordedTurnSpans[0]?.["request_attempts"]).toBe(0);
    expect(recordedTurnSpans[0]?.["logical_steps"]).toBe(0);
    expect(breakers.isOpenOrProbeBusy(bKey, nowMs)).toBe(false);

    // Immediate next turn must probe cleanly and close the breaker.
    const res2 = await rt.runtime.runTurn({
      ...makeTurnReq("20A2", 60_000),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt.dispose();
    await prov.dispose();

    expect(res2.kind).toBe("decision");
    expect(breakers.getState(bKey)).toBe("closed");
  });

  it("never increments shared BreakerRegistry on 5 consecutive provably unsent local CallTimeoutPreSendError turns and lets turn #6 send normally", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const key = "sk-r20-01-local-tmo-22222222";
    const host = "oai-r20-01-local-tmo.local";
    let nowMs = 10_000;
    const clock: MonotonicClock = { now: () => nowMs };
    const breakers = new BreakerRegistry(clock, 30_000);
    const bKey = { providerId: "openai", hostKey: host };

    let triggerLocalTimeout = true;
    let activeStreamHandshake = false;
    let streamGetsSinceHandshake = 0;
    const sockets: PausedHttpSocket[] = [];

    vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
      const idx = sockets.length;
      const isCount = idx % 2 === 0;
      const sock = new PausedHttpSocket((_req, s) => {
        s.push(isCount ? buildOkCountHttpResponse(45) : buildOkClassifySseHttpResponse());
        s.push(null);
      });
      sockets.push(sock);
      queueMicrotask(() => {
        if (!isCount && triggerLocalTimeout) {
          activeStreamHandshake = true;
          streamGetsSinceHandshake = 0;
        }
        sock.completeHandshake();
      });
      return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
    });

    const secrets: SecretProvider = {
      get: (k) => {
        if (k !== "OPENAI_API_KEY") return undefined;
        if (activeStreamHandshake) {
          streamGetsSinceHandshake += 1;
          if (streamGetsSinceHandshake === 3) {
            activeStreamHandshake = false;
            // Cross attemptTimeoutMs (3000ms) locally while turn deadline (60_000ms) is far away.
            nowMs += 3_500;
          }
        }
        return key;
      },
      allValues: () => [key],
    };

    const prov = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: `http://${host}/v1`,
      attempt_timeout_ms: 3_000,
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
        ...makeTurnReq(`20B${i}`, 60_000),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      const streamSock = sockets[i * 2 - 1]!;
      expect(streamSock.totalWrittenBytes(), `turn ${i}`).toBe(0);
      expect(res, `turn ${i}`).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "retries_exhausted",
        invalid_args_preview: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(breakers.getState(bKey), `breaker after turn ${i}`).toBe("closed");
      expect(breakers.isOpenOrProbeBusy(bKey, nowMs), `breaker open check after turn ${i}`).toBe(false);
    }

    // Turn #6 (normal) must NOT be blocked by the shared circuit breaker and must send cleanly.
    triggerLocalTimeout = false;
    const res6 = await rt.runtime.runTurn({
      ...makeTurnReq("20B6", 60_000),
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
});
