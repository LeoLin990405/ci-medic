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
  type SecretProvider,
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
    id: "fc_r18_1",
    call_id: "call_r18_1",
    name: "classify",
    arguments: '{"size":"small","reason":"ok"}',
  };
  const sse = [
    `event: response.created\ndata: ${JSON.stringify({ type: "response.created", response: { id: "resp_r18", status: "in_progress", model: "gpt-test" } })}\n\n`,
    `event: response.output_item.added\ndata: ${JSON.stringify({ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } })}\n\n`,
    `event: response.function_call_arguments.delta\ndata: ${JSON.stringify({ type: "response.function_call_arguments.delta", item_id: item.id, output_index: 0, delta: item.arguments })}\n\n`,
    `event: response.function_call_arguments.done\ndata: ${JSON.stringify({ type: "response.function_call_arguments.done", item_id: item.id, output_index: 0, arguments: item.arguments })}\n\n`,
    `event: response.output_item.done\ndata: ${JSON.stringify({ type: "response.output_item.done", output_index: 0, item })}\n\n`,
    `event: response.completed\ndata: ${JSON.stringify({ type: "response.completed", response: { id: "resp_r18", status: "completed", model: "gpt-test", output: [item], usage: { input_tokens: 45, output_tokens: 12, total_tokens: 57 } } })}\n\n`,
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

describe("R18-01 (Auditor 1 #1 & Auditor 2 #1): fail-closed sync write gate for async/unversioned SecretProvider", () => {
  it("fails closed with 0 HTTP bytes on countInputTokens when both get() and allValues() are async without a version or snapshotSync", async () => {
    vi.stubEnv("NODE_ENV", "test");

    let activeKey: string | undefined = "sk-r18-01-async-cnt-11111111";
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
      get: async (k) => {
        if (k !== "OPENAI_API_KEY") return undefined;
        const current = activeKey;
        if (inCountWriteGate) {
          // Revoke right after async verifyBeforeWrite resolves, before sync authorizeWrite!
          activeKey = undefined;
        }
        return current;
      },
      allValues: async () => (activeKey ? [activeKey] : []),
    };

    const prov = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://oai-r18-async-cnt.local/v1",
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
      ...makeTurnReq("81A1"),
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
      detail: "adapter_internal_error",
      invalid_args_preview: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
  });

  it("fails closed with 0 HTTP bytes on completion stream when both get() and allValues() are async without a version or snapshotSync", async () => {
    vi.stubEnv("NODE_ENV", "test");

    let activeKey: string | undefined = "sk-r18-01-async-stm-22222222";
    let inStreamWriteGate = false;
    const sockets: PausedHttpSocket[] = [];

    vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
      const sock = new PausedHttpSocket((_req, s) => {
        s.push(buildOkClassifySseHttpResponse());
        s.push(null);
      });
      sockets.push(sock);
      queueMicrotask(() => {
        inStreamWriteGate = true;
        sock.completeHandshake();
      });
      return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
    });

    const prov = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://oai-r18-async-stm.local/v1",
    });
    await prov.start();

    // Bypass count network call only so we directly exercise the real OpenAI stream socket write gate
    // with a purely async, unversioned SecretProvider.
    const realProv = prov.provider;
    const streamFocusedProvider: LLMProvider = {
      ...realProv,
      countInputTokens: async () => ({ ok: true, input_tokens: 45 }),
      stream: (payload, opts) => {
        const { expectedCountPayloadHash: _ignoredHash, ...restOpts } = opts;
        void _ignoredHash;
        return realProv.stream(payload, restOpts);
      },
    };

    const secrets: SecretProvider = {
      get: async (k) => {
        if (k !== "OPENAI_API_KEY") return undefined;
        const current = activeKey;
        if (inStreamWriteGate) {
          // Revoke right after async verifyBeforeWrite resolves, before sync authorizeWrite!
          activeKey = undefined;
        }
        return current;
      },
      allValues: async () => (activeKey ? [activeKey] : []),
    };

    const exec = createStepExecutor({ breakers: new BreakerRegistry() });
    const out = await exec({
      provider: streamFocusedProvider,
      payload: {
        model: "gpt-test",
        system: "SYS",
        messages: [{ role: "user", content: "ordinary prompt" }],
        tools: [],
        tool_choice: "auto",
      },
      logicalStep: 1,
      attemptsSoFar: 0,
      maxAttempts: 16,
      budgetRemainingTokens: 100000,
      tokensUsedSoFar: 0,
      deadlineAt: Date.now() + 30000,
      isFirstAttemptOfTurn: true,
      clock: { now: () => Date.now() },
      secrets,
      signal: new AbortController().signal,
    });
    await prov.dispose();

    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.totalWrittenBytes()).toBe(0);
    expect(out.terminalFailure).toEqual({
      failure: "llm_unavailable",
      detail: "adapter_internal_error",
    });
  });

  it("fails closed with 0 HTTP bytes on countInputTokens when get() is sync but allValues() is async without a version or snapshotSync", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const key = "sk-r18-01-mix-async-33333333";
    const sockets: PausedHttpSocket[] = [];

    vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
      const sock = new PausedHttpSocket((_req, s) => {
        s.push(buildOkCountHttpResponse(45));
        s.push(null);
      });
      sockets.push(sock);
      queueMicrotask(() => {
        sock.completeHandshake();
      });
      return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
    });

    const secrets: SecretProvider = {
      get: (k) => (k === "OPENAI_API_KEY" ? key : undefined),
      allValues: async () => [key],
    };

    const prov = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://oai-r18-mix-async.local/v1",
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
      ...makeTurnReq("81C3"),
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
      detail: "adapter_internal_error",
      invalid_args_preview: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
  });

  it("enforces snapshotSync() at the synchronous write boundary for async SecretProvider (0 bytes on revocation/rotation, succeeds when unchanged)", async () => {
    vi.stubEnv("NODE_ENV", "test");

    // Subcase A: Revocation visible to snapshotSync() right before count authorizeWrite -> 0 HTTP bytes, credential_missing.
    {
      let activeKey: string | undefined = "sk-r18-01-snap-rev-44444444";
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

      const secrets = {
        get: async (k: string) => {
          if (k !== "OPENAI_API_KEY") return undefined;
          const current = activeKey;
          if (inCountWriteGate) {
            // Revoke after async verifyBeforeWrite resolves so only snapshotSync() at write boundary catches it!
            activeKey = undefined;
          }
          return current;
        },
        allValues: async () => (activeKey ? [activeKey] : []),
        snapshotSync: () => ({
          values: activeKey ? [activeKey] : [],
          get: (k: string) => (k === "OPENAI_API_KEY" ? activeKey : undefined),
        }),
      } as SecretProvider;

      const prov = LLMProviderFactory.create("openai", {
        model: "gpt-test",
        base_url: "http://oai-r18-snap-rev.local/v1",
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
        ...makeTurnReq("81D1"),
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
    }

    vi.restoreAllMocks();

    // Subcase B: Unchanged async provider with snapshotSync() succeeds across count + stream!
    {
      const stableKey = "sk-r18-01-snap-ok-55555555";
      const sockets: PausedHttpSocket[] = [];
      vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
        const idx = sockets.length;
        const sock = new PausedHttpSocket((_req, s) => {
          s.push(idx === 0 ? buildOkCountHttpResponse(45) : buildOkClassifySseHttpResponse());
          s.push(null);
        });
        sockets.push(sock);
        queueMicrotask(() => {
          sock.completeHandshake();
        });
        return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
      });

      const secrets = {
        get: async (k: string) => (k === "OPENAI_API_KEY" ? stableKey : undefined),
        allValues: async () => [stableKey],
        snapshotSync: () => ({
          values: [stableKey],
          get: (k: string) => (k === "OPENAI_API_KEY" ? stableKey : undefined),
        }),
      } as SecretProvider;

      const prov = LLMProviderFactory.create("openai", {
        model: "gpt-test",
        base_url: "http://oai-r18-snap-ok.local/v1",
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
        ...makeTurnReq("81D2"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      await prov.dispose();

      expect(sockets).toHaveLength(2);
      expect(sockets[0]!.totalWrittenBytes()).toBeGreaterThan(0);
      expect(sockets[1]!.totalWrittenBytes()).toBeGreaterThan(0);
      expect(res.kind).toBe("decision");
    }
  });

  it("rejects undefined version property on stream even after versioned count, while accepting concrete matching version", async () => {
    vi.stubEnv("NODE_ENV", "test");

    const key = "sk-r18-01-ver-drop-66666666";
    const sockets: PausedHttpSocket[] = [];
    const secretsObj: {
      version: number | undefined;
      get: (k: string) => Promise<string | undefined>;
      allValues: () => Promise<string[]>;
    } = {
      version: 1,
      get: async (k) => (k === "OPENAI_API_KEY" ? key : undefined),
      allValues: async () => [key],
    };

    vi.spyOn(http.Agent.prototype, "createConnection").mockImplementation(() => {
      const idx = sockets.length;
      const sock = new PausedHttpSocket((_req, s) => {
        s.push(idx === 0 ? buildOkCountHttpResponse(45) : buildOkClassifySseHttpResponse());
        s.push(null);
      });
      sockets.push(sock);
      queueMicrotask(() => {
        if (idx === 1) {
          // Drop version to undefined before stream write gate -> undefined === undefined MUST NOT bypass!
          secretsObj.version = undefined;
        }
        sock.completeHandshake();
      });
      return sock as unknown as ReturnType<typeof http.Agent.prototype.createConnection>;
    });

    const prov = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://oai-r18-ver-drop.local/v1",
    });
    await prov.start();
    const rt = AgentRuntimeFactory.create("pi", {
      provider: prov.provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: secretsObj as SecretProvider,
      logger: makeLogger(),
    });
    await rt.start();

    const res = await rt.runtime.runTurn({
      ...makeTurnReq("81E5"),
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
