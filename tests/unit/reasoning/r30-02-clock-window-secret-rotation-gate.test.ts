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
  type TurnEvent,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const PTR_A = `artifact:${"a".repeat(64)}`;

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
    allowed_tools: ["stop", "read_evidence"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 10_000,
  };
}

function makeGoalView(readLines: () => Promise<string[]>): GoalView {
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
      return { source: "ci_log", lines: await readLines() };
    },
    async readEvent() {
      return null;
    },
    async listEvents() {
      return [];
    },
  };
}

describe("R30-02 (A1 #2 + A2 #2): block SecretProvider rotation inside clock.now() before onEvent and final Decision delivery", () => {
  it("re-sanitizes tool_called.preview when a new secret appears inside clock.now() immediately before onEvent", async () => {
    const initialSecret = "R30_BASE_SECRET_1001";
    const rotatedSecret = "R30_ROTATED_IN_CLOCK_9009";
    let activeSecrets = [initialSecret];
    let rotateInClock = false;
    let clockSamples = 0;

    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r30-02-clock-onevent.local",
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
          { id: "tc_re", name: "read_evidence", raw_arguments: { pointer: PTR_A } },
          {
            id: "tc_stop",
            name: "stop",
            raw_arguments: {
              reason_code: "bad_input",
              summary: `observed ${rotatedSecret} in summary`,
            },
          },
        ],
        usage: { input_tokens: 50, output_tokens: 20 },
        usage_present: true,
        stop_reason: "tool_use",
      }),
    };

    const clock: MonotonicClock = {
      now: () => {
        clockSamples += 1;
        if (rotateInClock && clockSamples >= 2) {
          activeSecrets = [rotatedSecret];
        }
        return performance.now();
      },
    };
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => activeSecrets,
    };

    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView: makeGoalView(async () => ["plain artifact line"]),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 2,
    });
    await rt.start();
    const events: TurnEvent[] = [];
    try {
      rotateInClock = true;
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("02A"),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });

      const stopCalled = events.find((e) => e.kind === "tool_called" && e.tool === "stop");
      expect(stopCalled).toBeDefined();
      const blob = JSON.stringify(events) + JSON.stringify(res);
      expect(blob).not.toContain(rotatedSecret);
      expect(stopCalled!.preview).toContain("[REDACTED:known_secret]");
    } finally {
      await rt.dispose();
    }
  });

  it("blocks rotated secret in final Decision when clock.now() runs between last allValues() and return", async () => {
    const initialSecret = "R30_FINAL_BASE_2002";
    const rotatedSecret = "R30_FINAL_ROTATED_8008";
    let activeSecrets = [initialSecret];
    let rotateOnPostLoopClock = false;
    let sawStopReturned = false;

    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r30-02-clock-decision.local",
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
            raw_arguments: {
              reason_code: "bad_input",
              summary: `final ${rotatedSecret} marker`,
            },
          },
        ],
        usage: { input_tokens: 50, output_tokens: 20 },
        usage_present: true,
        stop_reason: "tool_use",
      }),
    };

    const clock: MonotonicClock = {
      now: () => {
        if (rotateOnPostLoopClock && sawStopReturned) {
          activeSecrets = [rotatedSecret];
        }
        return performance.now();
      },
    };
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => activeSecrets,
    };

    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView: makeGoalView(async () => ["ok"]),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 1,
    });
    await rt.start();
    try {
      rotateOnPostLoopClock = true;
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("02B"),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          if (ev.kind === "tool_returned" && ev.tool === "stop") sawStopReturned = true;
        },
      });
      const blob = JSON.stringify(res);
      expect(blob).not.toContain(rotatedSecret);
      expect(res.kind).toBe("decision");
      expect(JSON.stringify(res.decision)).not.toContain(rotatedSecret);
      expect(JSON.stringify(res.decision)).toContain("[REDACTED:known_secret]");
    } finally {
      await rt.dispose();
    }
  });
});