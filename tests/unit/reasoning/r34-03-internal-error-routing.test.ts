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
    goal_id: GOAL_A,
    turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`,
    phase: "dispatch",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 15_000,
  };
}

function twoDecisionProvider(): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r34-03-internal-routing.local",
    model: "claude-test",
    maxOutputTokens: 2048,
    marginPct: 10,
    marginAbs: 512,
    guardTokens: 2048,
    countTimeoutMs: 5000,
    attemptTimeoutMs: 30000,
    requiresApiKey: false,
    countInputTokens: async () => ({ ok: true, input_tokens: 10 }),
    stream: async () => ({
      ok: true,
      text: "",
      tool_calls: [
        { id: "s1", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "a" } },
        { id: "s2", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "b" } },
      ],
      usage: { input_tokens: 10, output_tokens: 5 },
      usage_present: true,
      stop_reason: "tool_use",
    }),
  };
}

// A clock that becomes faulty (throw / NaN) starting at monotonic sample #faultAtSample, i.e. during
// the multiple_decisions preview delivery AFTER the batch already recorded invalid_decision.
function faultyClock(faultAtSample: number, mode: "throw" | "nan"): { clock: MonotonicClock; samples: () => number } {
  let samples = 0;
  const clock: MonotonicClock = {
    now: () => {
      samples += 1;
      if (samples >= faultAtSample) {
        if (mode === "throw") throw new Error("r34_clock_hardware_fault");
        return Number.NaN;
      }
      return samples * 10;
    },
  };
  return { clock, samples: () => samples };
}

function makeRuntime(provider: LLMProvider, secrets: SecretProvider, clock: MonotonicClock) {
  return AgentRuntimeFactory.create("pi", {
    provider,
    goalView: makeGoalView(),
    breakers: new BreakerRegistry(clock),
    clock,
    secrets,
    logger: makeLogger(),
    max_steps: 1,
  });
}

const stableSecrets: SecretProvider = { get: () => undefined, allValues: () => [] };

describe("R34-03 (A1 #3 + A2 #3): clock & sanitization/convergence faults override prior invalid_decision", () => {
  it("(a) multiple_decisions then delivery clock.now() throws -> adapter_internal_error (not masked)", async () => {
    const { clock, samples } = faultyClock(20, "throw");
    const rt = makeRuntime(twoDecisionProvider(), stableSecrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("343A"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(res.kind, `samples=${samples()}`).toBe("failed");
      if (res.kind === "failed") {
        expect(res.failure).toBe("llm_unavailable");
        expect(res.detail, `samples=${samples()} detail=${res.detail}`).toBe("adapter_internal_error");
        expect(res.invalid_args_preview).toBeNull();
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(b) multiple_decisions then delivery clock.now() returns NaN -> adapter_internal_error (not masked)", async () => {
    const { clock, samples } = faultyClock(20, "nan");
    const rt = makeRuntime(twoDecisionProvider(), stableSecrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("343B"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(res.kind, `samples=${samples()}`).toBe("failed");
      if (res.kind === "failed") {
        expect(res.failure).toBe("llm_unavailable");
        expect(res.detail, `samples=${samples()} detail=${res.detail}`).toBe("adapter_internal_error");
        expect(res.invalid_args_preview).toBeNull();
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(c) multiple_decisions previews delivered, then teardown clock.now() throws -> adapter_internal_error (not masked)", async () => {
    // The batch records invalid_decision and delivers its previews with a healthy clock; the fault
    // strikes only at the final teardown deadline re-check, which must still outrank invalid_decision.
    const { clock, samples } = faultyClock(37, "throw");
    const rt = makeRuntime(twoDecisionProvider(), stableSecrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("343C"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(res.kind, `samples=${samples()}`).toBe("failed");
      if (res.kind === "failed") {
        expect(res.failure).toBe("llm_unavailable");
        expect(res.detail, `samples=${samples()} detail=${res.detail}`).toBe("adapter_internal_error");
        expect(res.invalid_args_preview).toBeNull();
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(d) multiple_decisions then secret convergence error during preview delivery -> adapter_internal_error (regression guard)", async () => {
    let reads = 0;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        reads += 1;
        if (reads >= 12) return Promise.reject(new Error("r34_vault_unavailable"));
        return [];
      },
    };
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = makeRuntime(twoDecisionProvider(), secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("343D"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(res.kind, `reads=${reads}`).toBe("failed");
      if (res.kind === "failed") {
        expect(res.failure).toBe("llm_unavailable");
        expect(res.detail, `reads=${reads} detail=${res.detail}`).toBe("adapter_internal_error");
        expect(res.invalid_args_preview).toBeNull();
      }
    } finally {
      await rt.dispose();
    }
  });
});
