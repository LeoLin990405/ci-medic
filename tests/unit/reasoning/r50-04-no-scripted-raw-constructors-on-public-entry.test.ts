import { afterEach, describe, expect, it, vi } from "vitest";
import * as publicApi from "../../../src/reasoning/index.js";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  type GoalView,
  type Logger,
  type SecretProvider,
  type TurnIndexReader,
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

function makeTurnIndex(): TurnIndexReader {
  return {
    async targetOf() {
      return { origin: "fixture", fixture: "fix-math", scenario: "s1" };
    },
    async countTurnsStartedBefore() {
      return 0;
    },
  };
}

const RAW_CONSTRUCTORS = [
  "createPiAgentRuntime",
  "createStepExecutor",
  "createAnthropicProvider",
  "createOpenAIProvider",
  "createScriptedAgentRuntime",
  "createScriptedProvider",
] as const;

describe("R50-04 (A1 #3 + A2 #4): public entry exports none of the six raw constructors; factory rejects missing script sources", () => {
  it("(a) src/reasoning/index.ts does not export any of the six raw constructors", () => {
    for (const name of RAW_CONSTRUCTORS) {
      expect(name in publicApi, name).toBe(false);
    }
  });

  it("(b) AgentRuntimeFactory rejects scripted config missing script, script_path, and trusted_lock", () => {
    vi.stubEnv("NODE_ENV", "test");
    expect(() =>
      AgentRuntimeFactory.create("scripted", {
        turnIndex: makeTurnIndex(),
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets: { get: () => undefined, allValues: () => [] } satisfies SecretProvider,
        logger: makeLogger(),
      }),
    ).toThrow();
  });

  it("(c) AgentRuntimeFactory rejects scripted config with empty script_path and no script/trusted_lock", () => {
    vi.stubEnv("NODE_ENV", "test");
    expect(() =>
      AgentRuntimeFactory.create("scripted", {
        script_path: "   ",
        turnIndex: makeTurnIndex(),
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(),
        secrets: { get: () => undefined, allValues: () => [] } satisfies SecretProvider,
        logger: makeLogger(),
      }),
    ).toThrow();
  });
});
