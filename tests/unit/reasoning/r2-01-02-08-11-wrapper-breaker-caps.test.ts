import { afterEach, describe, expect, it, vi } from "vitest";
import {
  BreakerRegistry,
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type Logger,
  type MonotonicClock,
  type Telemetry,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import { createPiAgentRuntime, createStepExecutor, setTestSleep } from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FB1";
const TURN_2 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FB2";
const TURN_3 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FB3";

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

describe("R2-01 (A1#1/A2-C1): conservative usage accounting on abort during backoff and in-flight completion", () => {
  it("preserves prior attempt confirmed usage (45/6) and conservative reserve (562/0) when killed during retry backoff", async () => {
    const providerWithUsage: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r2-01-backoff-usage",
      model: "claude",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        return { ok: true, input_tokens: 50 };
      },
      async stream() {
        return {
          ok: false,
          error_kind: "http_5xx",
          http_status: 503,
          usage: { input_tokens: 45, output_tokens: 6 },
        };
      },
    };

    const ac1 = new AbortController();
    const rt1 = createPiAgentRuntime({
      provider: providerWithUsage,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    setTestSleep(rt1, async (_ms, sig) => {
      ac1.abort("kill");
      await new Promise<void>((resolve) => {
        if (sig.aborted) {
          resolve();
          return;
        }
        sig.addEventListener("abort", () => resolve(), { once: true });
      });
    });

    const res1 = await rt1.runTurn({
      ...makeTurnReq({ turn_id: TURN_1 }),
      signal: ac1.signal,
      onEvent: async () => {},
    });
    expect(res1).toEqual({
      kind: "aborted",
      abort_reason: "kill",
      usage: { input_tokens: 45, output_tokens: 6 },
    });

    // Without provider usage on 503, conservative reservedInput (50 + 512 = 562) must survive backoff kill.
    const providerNoUsage: LLMProvider = {
      ...providerWithUsage,
      hostKey: "r2-01-backoff-nousage",
      async stream() {
        return { ok: false, error_kind: "http_5xx", http_status: 503 };
      },
    };
    const ac2 = new AbortController();
    const rt2 = createPiAgentRuntime({
      provider: providerNoUsage,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    setTestSleep(rt2, async (_ms, sig) => {
      ac2.abort("kill");
      await new Promise<void>((resolve) => {
        if (sig.aborted) {
          resolve();
          return;
        }
        sig.addEventListener("abort", () => resolve(), { once: true });
      });
    });

    const res2 = await rt2.runTurn({
      ...makeTurnReq({ turn_id: TURN_2 }),
      signal: ac2.signal,
      onEvent: async () => {},
    });
    expect(res2).toEqual({
      kind: "aborted",
      abort_reason: "kill",
      usage: { input_tokens: 562, output_tokens: 0 },
    });
  });

  it("charges conservative reserve (reservedInput + maxTokens) when killed mid-flight, and 0/0 if killed before send", async () => {
    const hangingStreamProvider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r2-01-inflight",
      model: "claude",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        return { ok: true, input_tokens: 50 };
      },
      async stream() {
        await new Promise((r) => setTimeout(r, 1500));
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "late", name: "classify", raw_arguments: { size: "small", reason: "late" } }],
          usage: { input_tokens: 50, output_tokens: 10 },
          stop_reason: "tool_use",
        };
      },
    };

    const rt1 = createPiAgentRuntime({
      provider: hangingStreamProvider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    const ac1 = new AbortController();
    setTimeout(() => ac1.abort("kill"), 25);
    const t0 = performance.now();
    const res1 = await rt1.runTurn({
      ...makeTurnReq({ turn_id: TURN_1 }),
      signal: ac1.signal,
      onEvent: async () => {},
    });
    expect(performance.now() - t0).toBeLessThan(250);
    expect(res1).toEqual({
      kind: "aborted",
      abort_reason: "kill",
      usage: { input_tokens: 562, output_tokens: 2048 },
    });

    // Also when provider cooperatively resolves { ok: false, error_kind: "aborted" } without usage.
    const coopAbortProvider: LLMProvider = {
      ...hangingStreamProvider,
      hostKey: "r2-01-coop-abort",
      async stream(_payload, opts) {
        await new Promise<void>((resolve) => {
          opts.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        return { ok: false, error_kind: "aborted" };
      },
    };
    const rt2 = createPiAgentRuntime({
      provider: coopAbortProvider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    const ac2 = new AbortController();
    setTimeout(() => ac2.abort("kill"), 25);
    const res2 = await rt2.runTurn({
      ...makeTurnReq({ turn_id: TURN_2 }),
      signal: ac2.signal,
      onEvent: async () => {},
    });
    expect(res2).toEqual({
      kind: "aborted",
      abort_reason: "kill",
      usage: { input_tokens: 562, output_tokens: 2048 },
    });

    // Pre-send abort during countInputTokens must stay 0/0.
    const hangingCountProvider: LLMProvider = {
      ...hangingStreamProvider,
      hostKey: "r2-01-presend",
      async countInputTokens() {
        await new Promise((r) => setTimeout(r, 1500));
        return { ok: true, input_tokens: 50 };
      },
    };
    const rt3 = createPiAgentRuntime({
      provider: hangingCountProvider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    const ac3 = new AbortController();
    setTimeout(() => ac3.abort("kill"), 25);
    const res3 = await rt3.runTurn({
      ...makeTurnReq({ turn_id: TURN_3 }),
      signal: ac3.signal,
      onEvent: async () => {},
    });
    expect(res3).toEqual({
      kind: "aborted",
      abort_reason: "kill",
      usage: { input_tokens: 0, output_tokens: 0 },
    });
  });
});

describe("R2-02 (A1#2): half-open breaker probe slot release & telemetry isolation", () => {
  it("isolates throwing telemetry.startSpan('reasoning.attempt') and never wedges half-open probe slot", async () => {
    const { clock, advance } = makeFakeClock(0);
    const breakers = new BreakerRegistry(clock);
    const key = { providerId: "anthropic", hostKey: "r2-02-telemetry-probe" };

    // Open breaker then expire open duration so next send claims the half-open probe slot.
    for (let i = 0; i < 5; i += 1) {
      const slot = breakers.tryClaimSendSlot(key);
      if (slot.ok) breakers.recordFailure(key, slot, "http_5xx");
    }
    advance(30_000);

    const brokenTelemetry: Telemetry = {
      startSpan(name) {
        if (name === "reasoning.attempt") {
          throw new Error("otel exporter crash");
        }
        return {
          setAttr() {
            throw new Error("setAttr crash");
          },
          recordError() {
            throw new Error("recordError crash");
          },
          end() {
            throw new Error("end crash");
          },
        };
      },
      counter() {
        return { inc() {} };
      },
      histogram() {
        return { observe() {} };
      },
      flush: async () => {},
    };

    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r2-02-telemetry-probe",
      model: "claude",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        return { ok: true, input_tokens: 50 };
      },
      async stream() {
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "c1", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
          usage: { input_tokens: 50, output_tokens: 5 },
          stop_reason: "tool_use",
        };
      },
    };

    const rt = createPiAgentRuntime({
      provider,
      goalView: makeGoalView(),
      breakers,
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      telemetry: brokenTelemetry,
      clock,
    });

    const res1 = await rt.runTurn({
      ...makeTurnReq({ turn_id: TURN_1 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(res1.kind).toBe("decision");
    expect(breakers.getState(key)).toBe("closed");

    // Next turn on healthy telemetry must also succeed (never wedged in circuit_open).
    const rtHealthy = createPiAgentRuntime({
      provider,
      goalView: makeGoalView(),
      breakers,
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      clock,
    });
    const res2 = await rtHealthy.runTurn({
      ...makeTurnReq({ turn_id: TURN_2 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(res2.kind).toBe("decision");
  });
});

describe("R2-08 (A1#8/A2-Imp#1): hard 60s attempt / 5s count timeout caps and real Math.random jitter", () => {
  it("rejects attempt_timeout_ms > 60000 or count_timeout_ms > 5000 or <= 0 in LLMProviderFactory", () => {
    vi.stubEnv("NODE_ENV", "test");
    expect(() =>
      LLMProviderFactory.create("anthropic", { model: "claude", attempt_timeout_ms: 90_000 }),
    ).toThrow(/attempt_timeout_ms/);
    expect(() =>
      LLMProviderFactory.create("anthropic", { model: "claude", count_timeout_ms: 10_000 }),
    ).toThrow(/count_timeout_ms/);
    expect(() =>
      LLMProviderFactory.create("anthropic", { model: "claude", attempt_timeout_ms: 0 }),
    ).toThrow(/attempt_timeout_ms/);
    expect(() =>
      LLMProviderFactory.create("scripted", { attempt_timeout_ms: 60_001 }),
    ).toThrow(/attempt_timeout_ms/);
    expect(() =>
      LLMProviderFactory.create("scripted", { count_timeout_ms: 5_001 }),
    ).toThrow(/count_timeout_ms/);
  });

  it("clamps direct provider countTimeoutMs to <= 5000ms and attemptTimeoutMs to <= 60000ms, and uses Math.random jitter by default", async () => {
    const observedCountTimeouts: number[] = [];
    const observedStreamTimeouts: number[] = [];
    const observedSleeps: number[] = [];
    let attempt = 0;

    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r2-08-caps",
      model: "claude",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 30_000,
      attemptTimeoutMs: 120_000,
      requiresApiKey: false,
      async countInputTokens(_payload, opts) {
        observedCountTimeouts.push(opts.timeoutMs);
        return { ok: true, input_tokens: 50 };
      },
      async stream(_payload, opts) {
        observedStreamTimeouts.push(opts.timeoutMs);
        attempt += 1;
        if (attempt <= 2) {
          return { ok: false, error_kind: "http_5xx", http_status: 503 };
        }
        return {
          ok: true,
          text: "",
          tool_calls: [],
          usage: { input_tokens: 50, output_tokens: 5 },
          stop_reason: "stop",
        };
      },
    };

    const randSpy = vi.spyOn(Math, "random").mockReturnValueOnce(0).mockReturnValueOnce(1);

    const exec = createStepExecutor({
      breakers: new BreakerRegistry(),
      sleep: async (ms) => {
        observedSleeps.push(ms);
      },
    });

    const outcome = await exec({
      provider,
      payload: {
        model: "claude",
        system: "SYS",
        messages: [{ role: "user", content: "USR" }],
        tools: [],
        tool_choice: "auto",
      },
      logicalStep: 1,
      isFirstAttemptOfTurn: true,
      attemptsSoFar: 0,
      maxAttempts: 16,
      budgetRemainingTokens: 100000,
      tokensUsedSoFar: 0,
      deadlineAt: performance.now() + 300_000,
      signal: new AbortController().signal,
      secrets: { get: () => undefined, allValues: () => [] },
      clock: { now: () => performance.now() },
    });

    expect(outcome.response?.ok).toBe(true);
    expect(observedCountTimeouts[0]).toBeLessThanOrEqual(5_000);
    expect(observedStreamTimeouts[0]).toBeLessThanOrEqual(60_000);
    expect(randSpy).toHaveBeenCalledTimes(2);
    // retryIndex=0 with random=0 -> 500 * 0.75 = 375; retryIndex=1 with random=1 -> 1000 * 1.0 = 1000
    expect(observedSleeps).toEqual([375, 1000]);
  });
});

describe("R2-11 (A2-C5): process-shared default BreakerRegistry when breakers is omitted", () => {
  it("shares open breaker state across two independent createPiAgentRuntime instances omitting breakers", async () => {
    let providerACalls = 0;
    let providerBCalls = 0;

    const providerA: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r2-11-shared-default-host",
      model: "claude",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        return { ok: true, input_tokens: 50 };
      },
      async stream() {
        providerACalls += 1;
        return { ok: false, error_kind: "http_5xx", http_status: 503 };
      },
    };

    const providerB: LLMProvider = {
      ...providerA,
      async stream() {
        providerBCalls += 1;
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "b1", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
          usage: { input_tokens: 50, output_tokens: 5 },
          stop_reason: "tool_use",
        };
      },
    };

    const rtA = createPiAgentRuntime({
      provider: providerA,
      goalView: makeGoalView(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    setTestSleep(rtA, async () => {});

    const rtB = createPiAgentRuntime({
      provider: providerB,
      goalView: makeGoalView(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });

    // Turn 1 exhausts 4 attempts; Turn 2's 1st attempt is the 5th consecutive 503 -> trips shared breaker!
    const rA1 = await rtA.runTurn({
      ...makeTurnReq({ turn_id: TURN_1 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(rA1).toMatchObject({ kind: "failed", failure: "llm_unavailable", detail: "retries_exhausted" });

    const rA2 = await rtA.runTurn({
      ...makeTurnReq({ turn_id: TURN_2 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(rA2).toMatchObject({ kind: "failed", failure: "llm_unavailable", detail: "circuit_open" });
    expect(providerACalls).toBe(5);

    // Independent instance rtB omitting breakers MUST immediately observe circuit_open with 0 calls!
    const rB = await rtB.runTurn({
      ...makeTurnReq({ turn_id: TURN_3 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(rB).toMatchObject({ kind: "failed", failure: "llm_unavailable", detail: "circuit_open" });
    expect(providerBCalls).toBe(0);
  });
});
