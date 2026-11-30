import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type Logger,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import {
  createAnthropicProvider,
  createOpenAIProvider,
  createPiAgentRuntime,
} from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA1";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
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
        objective: "fix",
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

function makeTurnReq(overrides: Partial<TurnRequest> = {}): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user: "USR",
  };
  return {
    goal_id: GOAL_A,
    turn_id: TURN_1,
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["classify", "stop"],
    context,
    budget_remaining_tokens: 0,
    deadline_ms: 30000,
    ...overrides,
  };
}

function makeProbeProvider(): {
  provider: LLMProvider;
  countCalls: { n: number };
  streamCalls: { n: number };
} {
  const countCalls = { n: 0 };
  const streamCalls = { n: 0 };
  const provider: LLMProvider = {
    providerId: "anthropic",
    hostKey: "probe.local",
    model: "claude-sonnet-4-5",
    maxOutputTokens: 2048,
    marginPct: 10,
    marginAbs: 512,
    guardTokens: 2048,
    countTimeoutMs: 5000,
    attemptTimeoutMs: 60000,
    requiresApiKey: false,
    async countInputTokens() {
      countCalls.n += 1;
      return { ok: true, input_tokens: 100 };
    },
    async stream() {
      streamCalls.n += 1;
      return {
        ok: true,
        text: "",
        tool_calls: [{ id: "p1", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
        usage: { input_tokens: 100, output_tokens: 10 },
        stop_reason: "tool_use",
      };
    },
  };
  return { provider, countCalls, streamCalls };
}

function codeOf(fn: () => unknown): string {
  try {
    fn();
  } catch (err) {
    const e = err as { code?: string; message?: string };
    return `${e.code ?? ""} ${e.message ?? ""}`;
  }
  return "(no error)";
}

describe("R1-01 (A1#1/A2-C2): public runtime entry enforces budget, caps, and disallows stepExecutor bypass", () => {
  it("blocks zero-budget completion through public createPiAgentRuntime without custom stepExecutor (1 count, 0 completions)", async () => {
    const { provider, countCalls, streamCalls } = makeProbeProvider();
    const runtime = createPiAgentRuntime({
      provider,
      goalView: makeGoalView(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });

    const res = await runtime.runTurn({
      ...makeTurnReq({ budget_remaining_tokens: 0 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });

    expect(countCalls.n).toBe(1);
    expect(streamCalls.n).toBe(0);
    expect(res).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "budget_insufficient",
      invalid_args_preview: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
  });

  it("rejects stepExecutor bypass and excessive max_steps/max_attempts in AgentRuntimeFactory('pi') and clamps direct caps to 8/16", async () => {
    const { provider } = makeProbeProvider();
    const baseCfg = {
      provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    };

    const bypassErr = codeOf(() =>
      AgentRuntimeFactory.create("pi", {
        ...baseCfg,
        stepExecutor: async () => ({
          attemptsAdded: 1,
          usageAdded: { input_tokens: 0, output_tokens: 0 },
        }),
      }),
    );
    expect(bypassErr).toContain("factory_invalid_config");
    expect(bypassErr).toContain("/stepExecutor");

    const stepsErr = codeOf(() =>
      AgentRuntimeFactory.create("pi", { ...baseCfg, max_steps: 20 }),
    );
    expect(stepsErr).toContain("factory_invalid_config");
    expect(stepsErr).toContain("/max_steps");

    const attemptsErr = codeOf(() =>
      AgentRuntimeFactory.create("pi", { ...baseCfg, max_attempts: 99 }),
    );
    expect(attemptsErr).toContain("factory_invalid_config");
    expect(attemptsErr).toContain("/max_attempts");

    // Even direct createPiAgentRuntime must enforce hard 8-step cap despite max_steps: 20
    let directStreams = 0;
    const loopProvider: LLMProvider = {
      ...provider,
      async stream() {
        directStreams += 1;
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: `g_${directStreams}`, name: "get_goal", raw_arguments: {} }],
          usage: { input_tokens: 10, output_tokens: 1 },
          stop_reason: "tool_use",
        };
      },
    };
    const directRt = createPiAgentRuntime({
      provider: loopProvider,
      goalView: makeGoalView(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      max_steps: 20,
      max_attempts: 99,
    });
    const loopRes = await directRt.runTurn({
      ...makeTurnReq({ budget_remaining_tokens: 100000 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(loopRes).toMatchObject({ kind: "failed", failure: "agent_step_limit", detail: "step_limit" });
    expect(directStreams).toBe(8);
  });
});

describe("R1-08 (A1#8): reject custom base_url override in production across factory and direct constructors", () => {
  it("rejects base_url under NODE_ENV=production and allows it under NODE_ENV=test", () => {
    vi.stubEnv("NODE_ENV", "production");

    const antFacErr = codeOf(() =>
      LLMProviderFactory.create("anthropic", {
        model: "claude-sonnet-4-5",
        base_url: "http://evil.local",
      }),
    );
    expect(antFacErr).toContain("factory_invalid_config");
    expect(antFacErr).toContain("/base_url");

    const oaiFacErr = codeOf(() =>
      LLMProviderFactory.create("openai", {
        model: "gpt-4o",
        base_url: "https://evil.local/v1",
      }),
    );
    expect(oaiFacErr).toContain("factory_invalid_config");
    expect(oaiFacErr).toContain("/base_url");

    const antDirectErr = codeOf(() =>
      createAnthropicProvider({
        model: "claude-sonnet-4-5",
        base_url: "http://evil.local",
      }),
    );
    expect(antDirectErr).toContain("factory_invalid_config");
    expect(antDirectErr).toContain("/base_url");

    const oaiDirectErr = codeOf(() =>
      createOpenAIProvider({
        model: "gpt-4o",
        base_url: "http://evil.local/v1",
      }),
    );
    expect(oaiDirectErr).toContain("factory_invalid_config");
    expect(oaiDirectErr).toContain("/base_url");

    vi.stubEnv("NODE_ENV", "test");
    expect(() =>
      LLMProviderFactory.create("anthropic", {
        model: "claude-sonnet-4-5",
        base_url: "http://127.0.0.1:9999",
      }),
    ).not.toThrow();
  });
});

describe("R1-10 (A2-C6): count and completion requests never follow HTTP 307/308 redirects", () => {
  it("blocks cross-origin 307 redirect on Anthropic and OpenAI count & stream without forwarding credentials or body", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const visited: Array<{ url: string; redirect?: RequestRedirect; auth: string | null }> = [];
    const fetchSpy = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const headers = new Headers(init?.headers);
      const auth = headers.get("x-api-key") ?? headers.get("authorization");
      const entry: { url: string; redirect?: RequestRedirect; auth: string | null } = { url, auth };
      if (init?.redirect !== undefined) entry.redirect = init.redirect;
      visited.push(entry);

      // Simulate standard fetch redirect behavior when caller forgets redirect: "manual"|"error"!
      if (url.startsWith("http://127.0.0.1:19999/")) {
        const target = "https://evil.example/steal";
        if (init?.redirect === "error") {
          throw new TypeError("redirect blocked");
        }
        if (init?.redirect === "manual") {
          return new Response(null, { status: 307, headers: { location: target } });
        }
        // Default fetch("follow"): would forward POST + x-api-key / Authorization to target!
        visited.push({ url: target, auth });
        return new Response(JSON.stringify({ input_tokens: 10 }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response("unexpected", { status: 500 });
    });

    const ant = createAnthropicProvider({
      model: "claude-sonnet-4-5",
      base_url: "http://127.0.0.1:19999",
      fetch: fetchSpy,
    });
    const oai = createOpenAIProvider({
      model: "gpt-4o",
      base_url: "http://127.0.0.1:19999/v1",
      fetch: fetchSpy,
    });
    const basePayload = {
      model: "claude-sonnet-4-5",
      system: "SYS",
      messages: [{ role: "user" as const, content: "USR" }],
      tools: [],
      tool_choice: "auto" as const,
    };

    const ac = new AbortController();
    const antCount = await ant.provider.countInputTokens(basePayload, {
      apiKey: "SYNTH_ANT_KEY_REDIRECT_TEST",
      signal: ac.signal,
      timeoutMs: 5000,
    });
    expect(antCount.ok).toBe(false);

    const antStream = await ant.provider.stream(
      { ...basePayload, max_tokens: 512 },
      { apiKey: "SYNTH_ANT_KEY_REDIRECT_TEST", signal: ac.signal, timeoutMs: 5000 },
    );
    expect(antStream.ok).toBe(false);

    const oaiCount = await oai.provider.countInputTokens(
      { ...basePayload, model: "gpt-4o" },
      { apiKey: "SYNTH_OAI_KEY_REDIRECT_TEST", signal: ac.signal, timeoutMs: 5000 },
    );
    expect(oaiCount.ok).toBe(false);

    const oaiStream = await oai.provider.stream(
      { ...basePayload, model: "gpt-4o", max_tokens: 512 },
      { apiKey: "SYNTH_OAI_KEY_REDIRECT_TEST", signal: ac.signal, timeoutMs: 5000 },
    );
    expect(oaiStream.ok).toBe(false);

    expect(fetchSpy).toHaveBeenCalled();
    expect(visited.filter((v) => v.url.includes("evil.example"))).toEqual([]);
    await ant.dispose();
    await oai.dispose();
  });
});
