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

function makeTurnReq(turnSuffix: string, userText = "ordinary prompt"): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user: userText,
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
    deadline_ms: 30000,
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
    id: "fc_r17_1",
    call_id: "call_r17_1",
    name: "classify",
    arguments: '{"size":"small","reason":"ok"}',
  };
  const sse = [
    `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_r17", status: "in_progress", model: "gpt-test" } })}\n\n`,
    `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\n\n`,
    `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments })}\n\n`,
    `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments })}\n\n`,
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_r17", status: "completed", model: "gpt-test", output: [item], usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 } } })}\n\n`,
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

describe("R17-01 (Auditor 1 #1 & Auditor 2 #2): revocation during allValues() & sync pre-write gate on count and stream", () => {
  it("writes 0 HTTP bytes to the count socket and fails with credential_missing when API key is revoked during async allValues() at the write gate", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const initialKey = "sk-r17-01-cnt-allval-11111111";
    let activeKey: string | undefined = initialKey;
    let inCountWriteGate = false;
    const sockets: PausedHttpSocket[] = [];

    vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
      const sock = new PausedHttpSocket((_req, s) => {
        s.push(buildOkCountHttpResponse(45));
        s.push(null);
      });
      sockets.push(sock);
      queueMicrotask(() => {
        inCountWriteGate = true;
        sock.completeHandshake();
      });
      return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
    });

    const secrets: SecretProvider = {
      get: (k) => (k === "OPENAI_API_KEY" ? activeKey : undefined),
      allValues: async () => {
        if (inCountWriteGate) {
          // Simulate revocation happening WHILE async allValues() is awaiting at the count write gate,
          // even if allValues() still returns the stale snapshot containing initialKey!
          await Promise.resolve();
          activeKey = undefined;
          return [initialKey];
        }
        return activeKey ? [activeKey] : [];
      },
    };

    const prov = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://oai-r17-cnt-interleave.local/v1",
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
      ...makeTurnReq("71A1"),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt.dispose();
    await prov.dispose();

    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.totalWrittenBytes()).toBe(0);
    expect(res).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "credential_missing",
      invalid_args_preview: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
  });

  it("writes 0 HTTP bytes to the completion socket and fails with credential_missing when API key is revoked during async allValues() at the stream write gate", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const initialKey = "sk-r17-01-stm-allval-22222222";
    let activeKey: string | undefined = initialKey;
    let inStreamWriteGate = false;
    const sockets: PausedHttpSocket[] = [];

    vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
      const connIdx = sockets.length;
      const sock = new PausedHttpSocket((_req, s) => {
        if (connIdx === 0) {
          s.push(buildOkCountHttpResponse(45));
        } else {
          s.push(buildOkClassifySseHttpResponse());
        }
        s.push(null);
      });
      sockets.push(sock);
      queueMicrotask(() => {
        if (connIdx === 1) {
          inStreamWriteGate = true;
        }
        sock.completeHandshake();
      });
      return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
    });

    const secrets: SecretProvider = {
      get: (k) => (k === "OPENAI_API_KEY" ? activeKey : undefined),
      allValues: async () => {
        if (inStreamWriteGate) {
          // Simulate revocation happening WHILE async allValues() is awaiting at the stream write gate!
          await Promise.resolve();
          activeKey = undefined;
          return [initialKey];
        }
        return activeKey ? [activeKey] : [];
      },
      version: 1,
    } as SecretProvider;

    const breakers = new BreakerRegistry();
    const prov = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://oai-r17-stm-interleave.local/v1",
    });
    await prov.start();
    const rt = AgentRuntimeFactory.create("pi", {
      provider: prov.provider,
      goalView: makeGoalView(),
      breakers,
      secrets,
      logger: makeLogger(),
    });
    await rt.start();

    const res = await rt.runtime.runTurn({
      ...makeTurnReq("71B2"),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt.dispose();
    await prov.dispose();

    expect(sockets).toHaveLength(2);
    expect(sockets[0]!.totalWrittenBytes()).toBeGreaterThan(0);
    expect(sockets[1]!.totalWrittenBytes()).toBe(0);
    expect(res).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "credential_missing",
      invalid_args_preview: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
  });

  it("writes 0 HTTP bytes to the count socket when API key is revoked immediately before the synchronous socket write boundary", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const initialKey = "sk-r17-01-cnt-sync-33333333";
    let activeKey: string | undefined = initialKey;
    let inCountWriteGate = false;
    let gateGetSawKeyOnce = false;
    const sockets: PausedHttpSocket[] = [];

    vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
      const sock = new PausedHttpSocket((_req, s) => {
        s.push(buildOkCountHttpResponse(45));
        s.push(null);
      });
      sockets.push(sock);
      queueMicrotask(() => {
        inCountWriteGate = true;
        sock.completeHandshake();
      });
      return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
    });

    const secrets: SecretProvider = {
      get: (k) => {
        if (k !== "OPENAI_API_KEY") return undefined;
        const current = activeKey;
        if (inCountWriteGate && !gateGetSawKeyOnce) {
          // Return valid key during async verifyBeforeWrite, then revoke BEFORE sync authorizeWrite/req.end()!
          gateGetSawKeyOnce = true;
          activeKey = undefined;
        }
        return current;
      },
      allValues: () => (activeKey ? [activeKey] : []),
    };

    const prov = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://oai-r17-cnt-syncgate.local/v1",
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
      ...makeTurnReq("71C3"),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt.dispose();
    await prov.dispose();

    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.totalWrittenBytes()).toBe(0);
    expect(res).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "credential_missing",
      invalid_args_preview: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
  });

  it("writes 0 HTTP bytes to the completion socket when API key rotates immediately before the synchronous socket write boundary", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const keyV1 = "sk-r17-01-stm-syncv1-44444444";
    const keyV2 = "sk-r17-01-stm-syncv2-55555555";
    let activeKey = keyV1;
    let inStreamWriteGate = false;
    let gateGetSawV1Once = false;
    const sockets: PausedHttpSocket[] = [];

    vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
      const connIdx = sockets.length;
      const sock = new PausedHttpSocket((_req, s) => {
        if (connIdx === 0) {
          s.push(buildOkCountHttpResponse(45));
        } else {
          s.push(buildOkClassifySseHttpResponse());
        }
        s.push(null);
      });
      sockets.push(sock);
      queueMicrotask(() => {
        if (connIdx === 1) {
          inStreamWriteGate = true;
        }
        sock.completeHandshake();
      });
      return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
    });

    const secrets: SecretProvider = {
      get: (k) => {
        if (k !== "OPENAI_API_KEY") return undefined;
        const current = activeKey;
        if (inStreamWriteGate && !gateGetSawV1Once) {
          // Return v1 during async verifyBeforeWrite, then rotate to v2 BEFORE sync authorizeWrite/req.end()!
          gateGetSawV1Once = true;
          activeKey = keyV2;
        }
        return current;
      },
      allValues: () => [activeKey],
    };

    const prov = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://oai-r17-stm-syncgate.local/v1",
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
      ...makeTurnReq("71D4"),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt.dispose();
    await prov.dispose();

    expect(sockets).toHaveLength(2);
    expect(sockets[0]!.totalWrittenBytes()).toBeGreaterThan(0);
    expect(sockets[1]!.totalWrittenBytes()).toBe(0);
    expect(res).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "adapter_internal_error",
      invalid_args_preview: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
  });
});
