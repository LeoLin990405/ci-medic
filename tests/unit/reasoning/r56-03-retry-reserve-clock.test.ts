import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  type BuiltContext,
  type GoalView,
  type LLMCallOptions,
  type LLMProvider,
  type Logger,
  type MonotonicClock,
  type SecretProvider,
  type TurnRequest,
  type TurnResult,
} from "../../../src/reasoning/index.js";

const GOAL = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const HOST_KEY = "r56-03-retry.local";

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
        goal_id: GOAL,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "fixture",
        state: "dispatch",
        objective: "o",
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

function makeTurnReq(suffix: string): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return {
    goal_id: GOAL,
    turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`,
    phase: "dispatch",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 7_000,
  };
}

/**
 * A deferred-send-gate provider double that drives the REAL StepExecutor wrapper:
 *  - attempt 1 fails pre-send on connection before any byte is flushed and before the send slot is
 *    claimed, so attemptsAdded stays 0 while the cap count advances (the retry is a "later" attempt
 *    whose send gate uses the 5s LATER reserve);
 *  - attempt 2 claims the gate, then its final pre-wire clock sample burns host headroom down to
 *    ~4.5s and throws. The double rolls back via onAbortBeforeFlush and returns clock_error with
 *    wire_sent:false (0 bytes flushed).
 * `wireFlushes` counts actual outbound flushes (always 0 here), proving zero completion wire bytes.
 */
function retryFaultProvider(state: {
  armFault: boolean;
  busyWaitMs: number;
  faults: number;
  streamCalls: number;
  wireFlushes: number;
}): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: HOST_KEY,
    model: "claude-test",
    maxOutputTokens: 2048,
    marginPct: 10,
    marginAbs: 512,
    guardTokens: 2048,
    countTimeoutMs: 5000,
    attemptTimeoutMs: 30000,
    requiresApiKey: false,
    supportsDeferredSendGate: true,
    countInputTokens: async () => ({ ok: true, input_tokens: 40 }),
    stream: async (_payload, opts) => {
      const callOpts = opts as LLMCallOptions;
      state.streamCalls += 1;
      const gate = callOpts.useDeferredSendGate?.();
      if (state.streamCalls === 1) {
        // Connection fails before any byte is flushed and before the send slot is claimed:
        // attemptsAdded stays 0 while the cap count advances, so the retry is a "later" attempt.
        gate?.preCheck();
        return { ok: false, error_kind: "pre_send_connection", wire_sent: false };
      }
      // Retry: claim the send boundary (5s LATER reserve), then fault the final pre-wire clock sample.
      gate?.preCheck();
      gate?.authorizeWrite();
      state.armFault = true;
      try {
        callOpts.clock?.now();
      } catch {
        state.faults += 1;
        gate?.onAbortBeforeFlush?.();
        return { ok: false, error_kind: "clock_error", wire_sent: false };
      }
      // Unreached: the armed clock always throws before any flush.
      state.wireFlushes += 1;
      return { ok: false, error_kind: "unknown_outcome" };
    },
  };
}

function faultClock(state: { armFault: boolean; busyWaitMs: number }): MonotonicClock {
  return {
    now: () => {
      if (state.armFault) {
        state.armFault = false;
        const end = performance.now() + state.busyWaitMs;
        while (performance.now() < end) {
          // Burn real host monotonic time so the retry's 5s send reserve is consumed pre-wire.
        }
        throw new Error("r56_retry_commit_clock_fault");
      }
      return performance.now();
    },
  };
}

async function runRetryFault(suffix: string): Promise<{
  res: TurnResult;
  state: { faults: number; streamCalls: number; wireFlushes: number };
  breakers: BreakerRegistry;
}> {
  vi.stubEnv("NODE_ENV", "test");
  const state = { armFault: false, busyWaitMs: 2_000, faults: 0, streamCalls: 0, wireFlushes: 0 };
  const clock = faultClock(state);
  const breakers = new BreakerRegistry(clock);
  const secrets: SecretProvider = { get: () => undefined, allValues: () => [] };
  const rt = AgentRuntimeFactory.create("pi", {
    provider: retryFaultProvider(state),
    goalView: makeGoalView(),
    breakers,
    clock,
    secrets,
    logger: makeLogger(),
    max_steps: 1,
  });
  await rt.start();
  try {
    const res = await rt.runtime.runTurn({
      ...makeTurnReq(suffix),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    return { res, state, breakers };
  } finally {
    await rt.dispose();
  }
}

describe("R56-03: a retry's pre-wire clock fault reuses the attempt's 5s reserve threshold", () => {
  it("first attempt fails pre-send on connection; retry burns the 5s reserve to ~4.5s -> aborted(turn_timeout)", async () => {
    const { res, state, breakers } = await runRetryFault("5631");
    expect(state.streamCalls, "the completion retry must have been attempted").toBe(2);
    expect(state.faults, "the retry's final pre-wire clock sample must have faulted").toBe(1);
    expect(state.wireFlushes, "0 completion wire bytes flushed").toBe(0);
    expect(res.kind, `kind=${res.kind}`).toBe("aborted");
    if (res.kind === "aborted") {
      expect(
        res.abort_reason,
        "reserve-consuming pre-wire retry clock fault is turn_timeout, not internal_error",
      ).toBe("turn_timeout");
      expect(res.usage.input_tokens, "0 billed input usage (rolled back)").toBe(0);
      expect(res.usage.output_tokens, "0 billed output usage (rolled back)").toBe(0);
    }
    expect(
      breakers.isOpenOrProbeBusy({ providerId: "anthropic", hostKey: HOST_KEY }, performance.now()),
      "the probe/send slot is released cleanly (breaker neither open nor probe-busy)",
    ).toBe(false);
  }, 15_000);
});
