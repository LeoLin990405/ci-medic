import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type Logger,
  type MonotonicClock,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const PTR = `artifact:${"u".repeat(64)}`;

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
      return { source: "ci_log", lines: ["body"] };
    },
    async readEvent() {
      return null;
    },
    async listEvents() {
      return [];
    },
  };
}

describe("R33-05 (A1 #5): checked safe-integer usage accumulation preserves prior usage on overflow", () => {
  it("(a) cumulative input_tokens overflow fails closed and keeps the last confirmed safe usage (not 0)", async () => {
    let step = 0;
    let streamCalls = 0;
    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r33-05-usage-overflow.local",
      model: "claude-test",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 30000,
      requiresApiKey: false,
      countInputTokens: async () => ({ ok: true, input_tokens: 10 }),
      stream: async () => {
        step += 1;
        streamCalls += 1;
        if (step === 1) {
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: "re", name: "read_evidence", raw_arguments: { pointer: PTR } }],
            usage: { input_tokens: 10, output_tokens: 5 },
            usage_present: true,
            stop_reason: "tool_use",
          };
        }
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "s1", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "done" } }],
          usage: { input_tokens: Number.MAX_SAFE_INTEGER, output_tokens: 6 },
          usage_present: true,
          stop_reason: "tool_use",
        };
      },
    };
    const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
    const req: TurnRequest = {
      goal_id: GOAL_A,
      turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G335A",
      phase: "dispatch",
      attempt: 1,
      awaiting_seq: 1,
      allowed_tools: ["classify", "stop"],
      context,
      budget_remaining_tokens: Number.MAX_SAFE_INTEGER,
      deadline_ms: 15_000,
    };
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      max_steps: 2,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...req, signal: new AbortController().signal, onEvent: async () => {} });
      expect(streamCalls, "exactly two completion requests").toBe(2);
      expect(res.kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.failure).toBe("llm_unavailable");
        expect(res.detail).toBe("adapter_internal_error");
      }
      // The second individually safe input overflows the cumulative component; preserve the prior 10.
      expect(res.usage.input_tokens).toBe(10);
      expect(Number.isSafeInteger(res.usage.input_tokens)).toBe(true);
      // R34-04/R34-05: the representable output component settles exactly (5 + 6 = 11), never the 2048 reserve.
      expect(res.usage.output_tokens).toBe(11);
    } finally {
      await rt.dispose();
    }
  });
});
