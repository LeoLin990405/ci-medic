import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BreakerRegistry,
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type Logger,
  type MonotonicClock,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import { createPiAgentRuntime, setTestSleep } from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5R31";
const TURN_2 = "turn_01ARZ3NDEKTSV4RRFFQ69G5R32";
const TURN_3 = "turn_01ARZ3NDEKTSV4RRFFQ69G5R33";
const TURN_4 = "turn_01ARZ3NDEKTSV4RRFFQ69G5R34";
const TURN_5 = "turn_01ARZ3NDEKTSV4RRFFQ69G5R35";
const TURN_6 = "turn_01ARZ3NDEKTSV4RRFFQ69G5R36";
const TURN_7 = "turn_01ARZ3NDEKTSV4RRFFQ69G5R37";

afterEach(() => {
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
    budget_remaining_tokens: 100000,
    deadline_ms: 30000,
    ...overrides,
  };
}

function makeFakeClock(initial = 1000): { clock: MonotonicClock; advance(ms: number): void } {
  let now = initial;
  return {
    clock: { now: () => now },
    advance(ms: number) {
      now += ms;
    },
  };
}

describe("R3-01 (A1#1/A2#1): async secrets.allValues() participates in kill, deadline, and dispose cancellation", () => {
  it("resolves kill, deadline, and dispose within < 300ms with 0 outbound calls and frees turn_id when allValues() never resolves", async () => {
    let outboundCalls = 0;
    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r3-01-hang-secrets",
      model: "claude",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        outboundCalls += 1;
        return { ok: true, input_tokens: 50 };
      },
      async stream() {
        outboundCalls += 1;
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "c1", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
          usage: { input_tokens: 50, output_tokens: 5 },
          stop_reason: "tool_use",
        };
      },
    };

    const hangingSecrets = {
      get: async () => undefined,
      allValues: () => new Promise<string[]>(() => {}),
    };

    const healthyRt = createPiAgentRuntime({
      provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });

    // 1. kill during never-resolving allValues()
    {
      const rt = createPiAgentRuntime({
        provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets: hangingSecrets,
        logger: makeLogger(),
      });
      const ac = new AbortController();
      const t0 = performance.now();
      setTimeout(() => ac.abort("kill"), 25);
      const res = await rt.runTurn(makeTurnReq({ turn_id: TURN_1 }), {
        signal: ac.signal,
        onEvent: async () => {},
      });
      expect(performance.now() - t0).toBeLessThan(250);
      expect(res).toEqual({
        kind: "aborted",
        abort_reason: "kill",
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(outboundCalls).toBe(0);
      await rt.dispose();

      // turn_id must have been freed in finally (reuse succeeds instead of duplicate_turn_id abort).
      const reuse = await healthyRt.runTurn(makeTurnReq({ turn_id: TURN_1 }), {
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(reuse.kind).toBe("decision");
      outboundCalls = 0;
    }

    // 2. deadline_ms during never-resolving allValues()
    {
      const rt = createPiAgentRuntime({
        provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets: hangingSecrets,
        logger: makeLogger(),
      });
      const t0 = performance.now();
      const res = await rt.runTurn(makeTurnReq({ turn_id: TURN_2, deadline_ms: 80 }), {
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(performance.now() - t0).toBeLessThan(300);
      expect(res).toEqual({
        kind: "aborted",
        abort_reason: "turn_timeout",
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(outboundCalls).toBe(0);
      await rt.dispose();

      const reuse = await healthyRt.runTurn(makeTurnReq({ turn_id: TURN_2 }), {
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(reuse.kind).toBe("decision");
      outboundCalls = 0;
    }

    // 3. dispose() during never-resolving allValues()
    {
      const rt = createPiAgentRuntime({
        provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets: hangingSecrets,
        logger: makeLogger(),
      });
      const t0 = performance.now();
      setTimeout(() => void rt.dispose(), 25);
      const res = await rt.runTurn(makeTurnReq({ turn_id: TURN_3 }), {
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(performance.now() - t0).toBeLessThan(250);
      expect(res).toEqual({
        kind: "aborted",
        abort_reason: "shutdown",
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(outboundCalls).toBe(0);

      const reuse = await healthyRt.runTurn(makeTurnReq({ turn_id: TURN_3 }), {
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(reuse.kind).toBe("decision");
    }

    await healthyRt.dispose();
  }, 1500);
});

describe("R3-02 (A1#2/A2#2): re-check abort, dispose, fresh monotonic deadline, and breaker after async credential fetch", () => {
  it("blocks first completion when monotonic clock advances to 50ms/350ms remaining during async secrets.get()", async () => {
    for (const remainingAfterSecret of [50, 350]) {
      const { clock, advance } = makeFakeClock(1000);
      let streamCalls = 0;
      let getCall = 0;

      const provider: LLMProvider = {
        providerId: "anthropic",
        hostKey: `r3-02-deadline-${remainingAfterSecret}`,
        model: "claude",
        maxOutputTokens: 2048,
        marginPct: 10,
        marginAbs: 512,
        guardTokens: 2048,
        countTimeoutMs: 5000,
        attemptTimeoutMs: 60000,
        requiresApiKey: true,
        secretName: "ANTHROPIC_API_KEY",
        async countInputTokens() {
          return { ok: true, input_tokens: 50 };
        },
        async stream() {
          streamCalls += 1;
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: "c1", name: "classify", raw_arguments: { size: "small", reason: "late" } }],
            usage: { input_tokens: 50, output_tokens: 5 },
            stop_reason: "tool_use",
          };
        },
      };

      const rt = createPiAgentRuntime({
        provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(clock),
        clock,
        secrets: {
          async get() {
            getCall += 1;
            // Call 1 = initial pre-count, Call 2 = count, Call 3 = pre-stream attempt 1.
            if (getCall === 3) {
              advance(2000 - remainingAfterSecret);
            }
            return "sk-ant-test";
          },
          async allValues() {
            return ["sk-ant-test"];
          },
        },
        logger: makeLogger(),
      });

      const res = await rt.runTurn(
        makeTurnReq({ turn_id: remainingAfterSecret === 50 ? TURN_4 : TURN_5, deadline_ms: 2000 }),
        {
          signal: new AbortController().signal,
          onEvent: async () => {},
        },
      );
      await rt.dispose();

      expect(res).toEqual({
        kind: "aborted",
        abort_reason: "turn_timeout",
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(streamCalls).toBe(0);
    }
  });

  it("blocks retry when monotonic clock falls below 5s during retry secrets.get(), and blocks count when killed during count secrets.get()", async () => {
    // 1. Retry 5s deadline gate after async secrets.get()
    {
      const { clock, advance } = makeFakeClock(1000);
      let streamCalls = 0;
      let getCall = 0;

      const provider: LLMProvider = {
        providerId: "anthropic",
        hostKey: "r3-02-retry-gate",
        model: "claude",
        maxOutputTokens: 2048,
        marginPct: 10,
        marginAbs: 512,
        guardTokens: 2048,
        countTimeoutMs: 5000,
        attemptTimeoutMs: 60000,
        requiresApiKey: true,
        secretName: "ANTHROPIC_API_KEY",
        async countInputTokens() {
          return { ok: true, input_tokens: 50 };
        },
        async stream() {
          streamCalls += 1;
          return { ok: false, error_kind: "http_5xx", http_status: 503 };
        },
      };

      const rt = createPiAgentRuntime({
        provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(clock),
        clock,
        secrets: {
          async get() {
            getCall += 1;
            // Call 4 = retry attempt 2 credential fetch: advance so only 4000ms (< 5000ms) remain.
            if (getCall === 4) {
              advance(16_000);
            }
            return "sk-ant-test";
          },
          async allValues() {
            return ["sk-ant-test"];
          },
        },
        logger: makeLogger(),
      });
      setTestSleep(rt, async () => {});

      const res = await rt.runTurn(makeTurnReq({ turn_id: TURN_6, deadline_ms: 20_000 }), {
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();

      expect(res).toEqual({
        kind: "aborted",
        abort_reason: "turn_timeout",
        usage: { input_tokens: 562, output_tokens: 0 },
      });
      expect(streamCalls).toBe(1);
    }

    // 2. Kill arriving during count secrets.get() must make 0 countInputTokens calls
    {
      const ac = new AbortController();
      let countCalls = 0;
      let getCall = 0;

      const provider: LLMProvider = {
        providerId: "anthropic",
        hostKey: "r3-02-count-kill",
        model: "claude",
        maxOutputTokens: 2048,
        marginPct: 10,
        marginAbs: 512,
        guardTokens: 2048,
        countTimeoutMs: 5000,
        attemptTimeoutMs: 60000,
        requiresApiKey: true,
        secretName: "ANTHROPIC_API_KEY",
        async countInputTokens() {
          countCalls += 1;
          return { ok: true, input_tokens: 50 };
        },
        async stream() {
          return { ok: false, error_kind: "aborted" };
        },
      };

      const rt = createPiAgentRuntime({
        provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets: {
          async get() {
            getCall += 1;
            if (getCall === 2) {
              ac.abort("kill");
            }
            return "sk-ant-test";
          },
          async allValues() {
            return ["sk-ant-test"];
          },
        },
        logger: makeLogger(),
      });

      const res = await rt.runTurn(makeTurnReq({ turn_id: TURN_7 }), {
        signal: ac.signal,
        onEvent: async () => {},
      });
      await rt.dispose();

      expect(res).toEqual({
        kind: "aborted",
        abort_reason: "kill",
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(countCalls).toBe(0);
    }
  });

  it("never calls fetch in real OpenAI adapter when dispose() completes before async opts.secrets.get() resolves", async () => {
    vi.stubEnv("NODE_ENV", "test");
    let fetchCalls = 0;
    const memFetch: typeof globalThis.fetch = async () => {
      fetchCalls += 1;
      return new Response(JSON.stringify({ input_tokens: 42 }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };

    const created = LLMProviderFactory.create("openai", {
      model: "gpt-test",
      base_url: "http://127.0.0.1:19999",
      fetch: memFetch,
    });
    await created.start();

    let resolveSecret!: (val: string) => void;
    const deferredSecrets = {
      get: () =>
        new Promise<string>((resolve) => {
          resolveSecret = resolve;
        }),
      allValues: async () => [],
    };

    const pendingCount = created.provider.countInputTokens(
      {
        model: "gpt-test",
        system: "SYS",
        messages: [{ role: "user", content: "USR" }],
        tools: [],
        tool_choice: "auto",
      },
      {
        secrets: deferredSecrets,
        signal: new AbortController().signal,
        timeoutMs: 5000,
      },
    );

    // Dispose BEFORE secret arrives, then resolve secret afterwards.
    await created.dispose();
    resolveSecret("sk-oai-late");

    const countRes = await pendingCount;
    expect(countRes).toEqual({ ok: false, error_kind: "aborted" });
    expect(fetchCalls).toBe(0);
  });
});
