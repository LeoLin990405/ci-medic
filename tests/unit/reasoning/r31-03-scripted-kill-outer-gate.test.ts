import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  type GoalView,
  type Logger,
  type MonotonicClock,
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

describe("R31-03 (A1 #3 + A2 #3): scripted kill during final clock.now() never delivers Decision", () => {
  it("returns aborted(killed) with preserved usage when clock.now() synchronously triggers caller kill at outer gate", async () => {
    vi.stubEnv("NODE_ENV", "test");
    let now = 0;
    let gateCalls = 0;
    const ac = new AbortController();
    const clock: MonotonicClock = {
      now: () => {
        gateCalls += 1;
        now += 25;
        if (gateCalls >= 12) {
          ac.abort("kill");
        }
        return now;
      },
    };

    const rt = AgentRuntimeFactory.create("scripted", {
      script: {
        script_version: 1,
        phases: {
          classify: [
            {
              steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "r31" } }] }],
            },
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
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      clock,
    });
    await rt.start();

    const turn: TurnRequest = {
      goal_id: GOAL_A,
      turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G31A",
      phase: "classify",
      attempt: 1,
      awaiting_seq: 1,
      allowed_tools: ["classify", "stop"],
      context: { prompt_version: "p1", system: "SYS", user: "USR" },
      budget_remaining_tokens: 100000,
      deadline_ms: 30_000,
    };

    try {
      const res = await rt.runtime.runTurn({
        ...turn,
        signal: ac.signal,
        onEvent: async () => {},
      });
      expect(res.kind).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("kill");
        expect(res.usage.input_tokens).toBeGreaterThanOrEqual(0);
      }
      expect(JSON.stringify(res)).not.toContain('"kind":"decision"');
    } finally {
      await rt.dispose();
    }
  });
});