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

function makeTurnReq(suffix: string, tools: TurnRequest["allowed_tools"]): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return {
    goal_id: GOAL_A,
    turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`,
    phase: "dispatch",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: tools,
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 15_000,
  };
}

function stopProvider(): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r33-03-exact-promise.local",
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
      tool_calls: [{ id: "s1", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "ok" } }],
      usage: { input_tokens: 10, output_tokens: 5 },
      usage_present: true,
      stop_reason: "tool_use",
    }),
  };
}

describe("R33-03 (A1 #2 + A2 #2 + A1 Imp #1): await the exact in-flight allValues() Promise", () => {
  it("(a) pi: a rejecting first deferred allValues() Promise is not dropped & re-called", async () => {
    let reads = 0;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        reads += 1;
        // The first deferred (post-sanitization) snapshot read rejects; every later read succeeds.
        // Dropping the rejected Promise and re-calling would silently deliver; awaiting the exact
        // Promise must fail closed with adapter_internal_error. R36-02 added a zero-yield final sync
        // read after each delivery fixed point, shifting the decision fp snap1 from read 20 to read 25.
        if (reads === 25) return Promise.reject(new Error("r33_first_promise_reject"));
        return [];
      },
    };
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = AgentRuntimeFactory.create("pi", {
      provider: stopProvider(),
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 1,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("333A", ["stop"]), signal: new AbortController().signal, onEvent: async () => {} });
      expect(res.kind, `reads=${reads}`).toBe("failed");
      if (res.kind === "failed") {
        expect(res.failure).toBe("llm_unavailable");
        expect(res.detail).toBe("adapter_internal_error");
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(b) scripted: a stable async Promise.resolve([]) SecretProvider yields a Decision", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => Promise.resolve([]),
    };
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = AgentRuntimeFactory.create("scripted", {
      script: {
        script_version: 1,
        phases: {
          classify: [
            { steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "r33" } }] }] },
          ],
        },
      },
      turnIndex: {
        async targetOf() {
          return { origin: "fixture", fixture: "fix-math", scenario: "s1" };
        },
        async countTurnsStartedBefore() {
          return 0;
        },
      },
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock),
      secrets,
      logger: makeLogger(),
      clock,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("333B", ["classify", "stop"]),
        phase: "classify",
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res.kind).toBe("decision");
    } finally {
      await rt.dispose();
    }
  });
});
