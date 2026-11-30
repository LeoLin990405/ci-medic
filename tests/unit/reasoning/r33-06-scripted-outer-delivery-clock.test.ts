import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  type GoalView,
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

function makeScriptedRt(secrets: SecretProvider, clock: MonotonicClock) {
  return AgentRuntimeFactory.create("scripted", {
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
}

const turnBase: TurnRequest = {
  goal_id: GOAL_A,
  turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G336A",
  phase: "classify",
  attempt: 1,
  awaiting_seq: 1,
  allowed_tools: ["classify", "stop"],
  context: { prompt_version: "p1", system: "SYS", user: "USR" },
  budget_remaining_tokens: 100000,
  deadline_ms: 15_000,
};

describe("R33-06 (A1 #3): scripted outer delivery re-checks the deadline after the final secret read", () => {
  it("(a) outer final sync allValues() crossing the deadline (timer not yet fired) -> aborted(turn_timeout), usage kept", async () => {
    vi.stubEnv("NODE_ENV", "test");
    let reads = 0;
    let crossed = false;
    let samples = 0;
    const clock: MonotonicClock = {
      now: () => {
        samples += 1;
        return crossed ? 1_000_000_000 : samples * 10;
      },
    };
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        reads += 1;
        // Arm the deadline crossing only once the inner runtime has finished its own reads, i.e. at
        // the outer finalize snapshot read. The outer gate samples BEFORE this read; only a post-read
        // delivery-clock re-check (the R33-06 fix) observes the crossed deadline.
        if (reads > 20) crossed = true;
        return [];
      },
    };
    const rt = makeScriptedRt(secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...turnBase, signal: new AbortController().signal, onEvent: async () => {} });
      expect(res.kind, `reads=${reads} samples=${samples}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("turn_timeout");
        expect(res.usage.input_tokens + res.usage.output_tokens).toBeGreaterThan(0);
      }
    } finally {
      await rt.dispose();
    }
  });
});
