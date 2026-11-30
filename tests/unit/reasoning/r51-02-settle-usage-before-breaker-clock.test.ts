import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type Logger,
  type MonotonicClock,
  type SecretProvider,
  type TurnRequest,
  type TurnResult,
} from "../../../src/reasoning/index.js";
import { createAnthropicProvider } from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const API_KEY = "sk-ant-r51-02-settle-key";
const BASE_URL = "http://127.0.0.1:9";
const HOST_KEY = "127.0.0.1:9";
const CLOCK_START = 90_000;
const HOST_BUDGET_MS = 30_000;
const AUTH_REMAINING_MS = 1_400;
const FINAL_BURN_MS = 1_000;
// Half-open probe claim skips some closed-breaker pre-checks, so fewer early
// wrapper samples fire before authorizeWrite. Keep only one loose sample.
const EARLY_WRAPPER_SAMPLES = 1;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Error.stackTraceLimit = 10;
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
        state: "dispatch",
        objective: "o",
        allowed_scope: ["src/**"],
        evidence: [],
        budget: {
          max_tokens: 100000,
          max_agent_turns: 10,
          max_worker_runs: 5,
          max_wall_clock_s: 600,
        },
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

function makeTurnReq(suffix: string, deadlineMs = HOST_BUDGET_MS): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return {
    goal_id: GOAL_A,
    turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`,
    phase: "dispatch",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: deadlineMs,
  };
}

function detailOf(res: TurnResult): string {
  if (res.kind === "failed") return res.detail;
  if (res.kind === "aborted") return res.abort_reason;
  return "";
}

function busyWaitMs(ms: number): void {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}

function inProvider(stack: string): boolean {
  return stack.includes("providers.ts") || stack.includes("providers.js");
}

function inWrapper(stack: string): boolean {
  return stack.includes("request-wrapper.ts") || stack.includes("request-wrapper.js");
}

function urlOf(input: RequestInfo | URL): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

function bodyBytes(init: RequestInit | undefined): number {
  const body = init?.body;
  if (typeof body === "string") return Buffer.byteLength(body);
  if (body instanceof Uint8Array) return body.byteLength;
  return 0;
}

function jsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });
}

function openBreaker(breakers: BreakerRegistry, key: { providerId: string; hostKey: string }, nowMs: number): void {
  for (let i = 0; i < 5; i += 1) {
    const slot = breakers.tryClaimSendSlot(key, nowMs);
    if (slot.ok) breakers.recordFailure(key, slot, "http_5xx", nowMs);
  }
}

describe("R51-02 (A2 #2 + Imp #1/#3): settle confirmed usage before clock-dependent breaker accounting; release claimed half-open probe", () => {
  it("(a) HTTP 503 with actual usage (40, 7) then clock throw on breaker update -> settles (40, 7), adapter_internal_error, 0 further fetches", async () => {
    vi.stubEnv("NODE_ENV", "test");
    Error.stackTraceLimit = 50;
    let streamCalls = 0;
    let armBreakerThrow = false;
    const clock: MonotonicClock = {
      now: () => {
        const stack = new Error().stack ?? "";
        // Only fault the post-response breaker accounting read (recordFailure path).
        if (
          armBreakerThrow &&
          inWrapper(stack) &&
          (stack.includes("recordFailure") || stack.includes("readFiniteClockNow"))
        ) {
          throw new Error("r51_breaker_clock_fault");
        }
        if (armBreakerThrow && inWrapper(stack)) {
          // Broader: any wrapper clock after the 503 response is armed.
          throw new Error("r51_breaker_clock_fault");
        }
        return performance.now();
      },
    };
    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r51-02-settle.local",
      model: "claude-test",
      maxOutputTokens: 2048,
      marginPct: 0,
      marginAbs: 512,
      guardTokens: 0,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 30000,
      requiresApiKey: false,
      countInputTokens: async () => ({ ok: true, input_tokens: 40 }),
      stream: async () => {
        streamCalls += 1;
        armBreakerThrow = true;
        return {
          ok: false,
          error_kind: "http_5xx",
          http_status: 503,
          usage: { input_tokens: 40, output_tokens: 7 },
        };
      },
    };
    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets: { get: () => undefined, allValues: () => [] } satisfies SecretProvider,
      logger: makeLogger(),
      max_steps: 1,
      max_attempts: 4,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("520A"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(streamCalls, "exactly one completion attempt (0 retries)").toBe(1);
      expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("failed");
      if (res.kind === "failed") {
        expect(res.failure).toBe("llm_unavailable");
        expect(res.detail).toBe("adapter_internal_error");
        expect(res.usage.input_tokens, "confirmed input settled (not pre-charge 522)").toBe(40);
        expect(res.usage.output_tokens, "confirmed output settled (not pre-charge 2048)").toBe(7);
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(b) half-open probe already claimed: R50-01 pre-send rejection releases probeBusy cleanly", async () => {
    vi.stubEnv("NODE_ENV", "test");
    Error.stackTraceLimit = 50;
    const hits: Array<{ url: string; bytes: number }> = [];
    const key = { providerId: "anthropic", hostKey: HOST_KEY };
    const tightened = { current: false };
    const burned = { current: false };
    let probeBusySeen = false;
    let wrapperSamples = 0;
    // Shared injected clock domain for breaker + wrapper (R50-01 style).
    let breakerNow = CLOCK_START;
    const breakers = new BreakerRegistry({ now: () => breakerNow });
    openBreaker(breakers, key, breakerNow);
    expect(breakers.getState(key)).toBe("open");
    breakerNow = CLOCK_START + 30_000;
    const authSample = breakerNow + HOST_BUDGET_MS - AUTH_REMAINING_MS;

    const clock: MonotonicClock = {
      now: () => {
        const stack = new Error().stack ?? "";
        if (inProvider(stack)) return breakerNow;
        if (inWrapper(stack)) {
          wrapperSamples += 1;
          if (wrapperSamples <= EARLY_WRAPPER_SAMPLES) return breakerNow;
          tightened.current = true;
          return authSample;
        }
        return breakerNow;
      },
    };
    const readSecrets = (): string[] => {
      const stack = new Error().stack ?? "";
      if (!burned.current && stack.includes("confirmCredentialAtCommit")) {
        if (breakers.getState(key) === "half_open" && breakers.isOpenOrProbeBusy(key, breakerNow)) {
          probeBusySeen = true;
          burned.current = true;
          busyWaitMs(FINAL_BURN_MS);
        }
      }
      return [API_KEY];
    };
    const secrets: SecretProvider = {
      get: (name: string) => {
        readSecrets();
        return name === "ANTHROPIC_API_KEY" ? API_KEY : undefined;
      },
      allValues: () => readSecrets(),
      getVersion: () => 1,
      snapshotSync: () => ({
        values: readSecrets(),
        get: (name: string) => (name === "ANTHROPIC_API_KEY" ? API_KEY : undefined),
      }),
    };

    const fetchImpl: typeof globalThis.fetch = async (input, init) => {
      hits.push({ url: urlOf(input), bytes: bodyBytes(init) });
      return jsonResponse({ input_tokens: 10 });
    };
    const provider = createAnthropicProvider({
      model: "claude-test",
      base_url: BASE_URL,
      fetch: fetchImpl,
      margin_abs: 512,
      margin_pct: 0,
      max_output_tokens: 256,
      guard_tokens: 0,
      count_timeout_ms: 5000,
      attempt_timeout_ms: 30000,
    });
    const rt = AgentRuntimeFactory.create("pi", {
      provider: provider.provider,
      goalView: makeGoalView(),
      breakers,
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 1,
      max_attempts: 1,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("520B"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      // Count is read-only vs the breaker (no probe claim). The completion authorizeWrite
      // claims the half-open probe; R50-01 rejection must release it with 0 completion bytes.
      const counts = hits.filter((h) => h.url.includes("count_tokens"));
      const completions = hits.filter((h) => !h.url.includes("count_tokens"));
      const completionBytes = completions.reduce((sum, h) => sum + h.bytes, 0);
      expect(tightened.current, "wrapper tightened live host deadline").toBe(true);
      expect(burned.current, "final credential confirm burned host time while probeBusy").toBe(true);
      expect(probeBusySeen, "half-open probe was claimed before pre-send rejection").toBe(true);
      expect(counts.length, "count may proceed without claiming the probe").toBeGreaterThanOrEqual(1);
      expect(completions.length, `kind=${res.kind} detail=${detailOf(res)} completion fetches`).toBe(0);
      expect(completionBytes, "0 completion socket bytes").toBe(0);
      expect(res.usage.output_tokens, "completion pre-charge rolled back").toBe(0);
      expect(breakers.isOpenOrProbeBusy(key, breakerNow), "probeBusy released after rejection").toBe(
        false,
      );
      const reclaim = breakers.tryClaimSendSlot(key, breakerNow);
      expect(reclaim, "half-open probe immediately re-claimable").toMatchObject({
        ok: true,
        isProbe: true,
      });
      if (reclaim.ok) breakers.releaseUnsentSlot(key, reclaim, breakerNow);
    } finally {
      await rt.dispose();
      await provider.dispose();
    }
  }, 20_000);
});
