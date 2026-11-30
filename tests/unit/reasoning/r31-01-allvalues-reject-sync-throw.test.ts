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

function makeTurnReq(turnSuffix: string): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user: "ordinary prompt",
  };
  return {
    goal_id: GOAL_A,
    turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${turnSuffix}`,
    phase: "dispatch",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 10_000,
  };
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
        objective: "inspect",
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
      return { source: "ci_log", lines: ["ok"] };
    },
    async readEvent() {
      return null;
    },
    async listEvents() {
      return [];
    },
  };
}

function makeStopOnlyProvider(): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r31-01-allvalues.local",
    model: "claude-test",
    maxOutputTokens: 2048,
    marginPct: 10,
    marginAbs: 512,
    guardTokens: 2048,
    countTimeoutMs: 5000,
    attemptTimeoutMs: 30000,
    requiresApiKey: false,
    countInputTokens: async () => ({ ok: true, input_tokens: 50 }),
    stream: async () => ({
      ok: true,
      text: "",
      tool_calls: [
        {
          id: "tc_stop",
          name: "stop",
          raw_arguments: { reason_code: "bad_input", summary: "done" },
        },
      ],
      usage: { input_tokens: 50, output_tokens: 20 },
      usage_present: true,
      stop_reason: "tool_use",
    }),
  };
}

describe("R31-01 (A1 #1 + A2 #1): fail closed on final SecretProvider.allValues() rejection and sync throw", () => {
  it("(a) rejecting Promise from final allValues() yields 0 unhandledRejections and failed(llm_unavailable) with preserved usage", async () => {
    let sawStopReturned = false;
  const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        if (sawStopReturned) {
          return Promise.reject(new Error("final_allValues_reject"));
        }
        return ["R31_01_OK"];
      },
    };

    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = AgentRuntimeFactory.create("pi", {
      provider: makeStopOnlyProvider(),
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 1,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("01A"),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          if (ev.kind === "tool_returned" && ev.tool === "stop") sawStopReturned = true;
        },
      });
      expect(unhandled).toEqual([]);
      expect(res.kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.failure).toBe("llm_unavailable");
        expect(res.detail).toBe("adapter_internal_error");
        expect(res.usage).toEqual({ input_tokens: 50, output_tokens: 20 });
      }
    } finally {
      process.off("unhandledRejection", onUnhandled);
      await rt.dispose();
    }
  });

  it("(b) synchronous throw from final allValues() yields failed(llm_unavailable) without delivering Decision", async () => {
    let sawStopReturned = false;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        if (sawStopReturned) {
          throw new Error("final_allValues_sync_throw");
        }
        return ["R31_01_OK"];
      },
    };
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = AgentRuntimeFactory.create("pi", {
      provider: makeStopOnlyProvider(),
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 1,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("01B"),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          if (ev.kind === "tool_returned" && ev.tool === "stop") sawStopReturned = true;
        },
      });
      expect(res.kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.failure).toBe("llm_unavailable");
        expect(res.detail).toBe("adapter_internal_error");
        expect(res.usage).toEqual({ input_tokens: 50, output_tokens: 20 });
      }
      expect(JSON.stringify(res)).not.toContain("decision");
    } finally {
      await rt.dispose();
    }
  });
});