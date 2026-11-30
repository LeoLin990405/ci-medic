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

function makeTurnReq(turnSuffix: string, userText: string): TurnRequest {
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

/**
 * In-memory socket implementing Node's http.ClientRequest socket surface so tests can pause the
 * TCP handshake (`connecting = true`), mutate credentials/secrets before emitting `"connect"`,
 * and record exact raw HTTP wire bytes written to the socket (works in all sandboxes without bind).
 */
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
    id: "fc_1",
    call_id: "call_1",
    name: "classify",
    arguments: '{"size":"small","reason":"ok"}',
  };
  const sse = [
    `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_1", status: "in_progress", model: "gpt-test" } })}\n\n`,
    `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\n\n`,
    `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments })}\n\n`,
    `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments })}\n\n`,
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_1", status: "completed", model: "gpt-test", output: [item], usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 } } })}\n\n`,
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

describe("R16-03 (Auditor 1 #3): final socket write-gate credential & payload secret re-verification", () => {
  it("writes 0 HTTP bytes to the socket and fails with credential_missing when API key is revoked during count TCP handshake", async () => {
    vi.stubEnv("NODE_ENV", "test");

    let activeKey: string | undefined = "sk-r16-03-initial-key-11111111";
    const sockets: PausedHttpSocket[] = [];
    vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
      const sock = new PausedHttpSocket((_req, s) => {
        s.push(buildOkCountHttpResponse(45));
        s.push(null);
      });
      sockets.push(sock);
      queueMicrotask(() => {
        // Revoke credential while socket TCP connect handshake is in flight!
        activeKey = undefined;
        sock.completeHandshake();
      });
      return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
    });

    const secrets: SecretProvider = {
      get: (k) => (k === "OPENAI_API_KEY" ? activeKey : undefined),
      allValues: () => (activeKey ? [activeKey] : []),
    };

    const prov = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://oai-r16-03-count-revoke.local/v1",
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
      ...makeTurnReq("63A1", "ordinary prompt"),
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

  it("writes 0 HTTP bytes to the completion socket and fails with credential_missing when API key is revoked during completion TCP handshake", async () => {
    vi.stubEnv("NODE_ENV", "test");

    let activeKey: string | undefined = "sk-r16-03-stream-key-22222222";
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
          // Revoke credential during completion handshake BEFORE first HTTP byte is written!
          activeKey = undefined;
        }
        sock.completeHandshake();
      });
      return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
    });

    const secrets: SecretProvider = {
      get: (k) => (k === "OPENAI_API_KEY" ? activeKey : undefined),
      allValues: () => (activeKey ? [activeKey] : []),
    };

    const prov = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://oai-r16-03-stream-revoke.local/v1",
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
      ...makeTurnReq("63B2", "ordinary prompt"),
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

  it("writes 0 HTTP bytes to the completion socket and fails closed when a newly rotated secret matches queued payload text during TCP handshake", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const initialKey = "sk-r16-03-rotate-key-33333333";
    const queuedMarker = "ROTATED_NEW_SECRET_TOKEN_99887766";
    let allSecretValues: string[] = [initialKey];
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
          // Rotate a new secret whose fragment already appears in the queued user prompt!
          allSecretValues = [initialKey, queuedMarker];
        }
        sock.completeHandshake();
      });
      return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
    });

    const secrets: SecretProvider = {
      get: (k) => (k === "OPENAI_API_KEY" ? initialKey : undefined),
      allValues: () => allSecretValues,
    };

    const prov = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://oai-r16-03-stream-rotate.local/v1",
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
      ...makeTurnReq("63C3", `check value ${queuedMarker} in queued body`),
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

  it("writes 0 HTTP bytes to the completion socket and fails closed when secrets.allValues() rejects at the socket write gate", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const initialKey = "sk-r16-03-err-key-44444444";
    let failAllValues = false;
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
          // Cause secrets.allValues() to fail right before first HTTP byte is written!
          failAllValues = true;
        }
        sock.completeHandshake();
      });
      return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
    });

    const secrets: SecretProvider = {
      get: (k) => (k === "OPENAI_API_KEY" ? initialKey : undefined),
      allValues: async () => {
        if (failAllValues) {
          throw new Error("vault_unavailable_at_write_gate");
        }
        return [initialKey];
      },
      version: 1,
    } as SecretProvider;

    const prov = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://oai-r16-03-allvalues-err.local/v1",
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
      ...makeTurnReq("63D4", "ordinary prompt"),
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

  it("writes 0 HTTP bytes to the completion socket and fails closed when active API key rotates to a new version during TCP handshake", async () => {
    vi.stubEnv("NODE_ENV", "test");

    let activeKey = "sk-r16-03-version-one-55555555";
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
          // Rotate active API key to v2 while v1 request is waiting for TCP connect!
          activeKey = "sk-r16-03-version-two-66666666";
        }
        sock.completeHandshake();
      });
      return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
    });

    const secrets: SecretProvider = {
      get: (k) => (k === "OPENAI_API_KEY" ? activeKey : undefined),
      allValues: () => [activeKey],
    };

    const prov = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://oai-r16-03-key-version-rotate.local/v1",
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
      ...makeTurnReq("63E5", "ordinary prompt"),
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
