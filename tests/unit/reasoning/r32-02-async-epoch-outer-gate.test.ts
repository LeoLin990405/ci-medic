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
const PTR_A = `artifact:${"r".repeat(64)}`;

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

function makeTurnReq(suffix: string, tools: TurnRequest["allowed_tools"] = ["stop"]): TurnRequest {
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

function makeGoalView(lines = ["line"]): GoalView {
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
      return { source: "ci_log", lines };
    },
    async readEvent() {
      return null;
    },
    async listEvents() {
      return [];
    },
  };
}

describe("R32-02 (A1 #2 + A2 #2..#4): async allValues epoch re-verification and scripted outer gate", () => {
  it("(a) deferred final allValues() rotates secret before tool_called preview delivery — 0 leaked bytes", async () => {
    const base = "R32_BASE_SECRET_A";
    const rotated = "R32_ROTATE_ON_DEFERRED_9";
    let armDeferredRotate = false;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        if (armDeferredRotate) {
          return Promise.resolve([base, rotated]);
        }
        return [base];
      },
    };
    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r32-02-deferred-tool.local",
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
          { id: "tc1", name: "read_evidence", raw_arguments: { pointer: PTR_A } },
          {
            id: "tc2",
            name: "stop",
            raw_arguments: { reason_code: "bad_input", summary: `saw ${rotated} here` },
          },
        ],
        usage: { input_tokens: 10, output_tokens: 5 },
        usage_present: true,
        stop_reason: "tool_use",
      }),
    };
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 2,
    });
    await rt.start();
    const events: TurnEvent[] = [];
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("32A1"),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
          if (ev.kind === "tool_returned" && ev.tool === "read_evidence") {
            armDeferredRotate = true;
          }
        },
      });
      const stopCalled = events.find((e) => e.kind === "tool_called" && e.tool === "stop");
      // R33-06: require the target event to actually exist (a missing event must not vacuously pass).
      expect(stopCalled).toBeDefined();
      expect(stopCalled?.preview ?? "").not.toContain(rotated);
      expect(JSON.stringify(res)).not.toContain(rotated);
      expect(res.kind).toBe("decision");
    } finally {
      await rt.dispose();
    }
  });

  it("(b) 4-pass sync non-convergence on invalid_args_preview fails closed with null preview", async () => {
    let pass = 0;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        pass += 1;
        return [`R32_PASS_${pass}_SECRET`];
      },
    };
    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r32-02-inv-preview.local",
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
        tool_calls: [{ id: "a", name: "classify", raw_arguments: { size: 42, reason: "bad-type" } }],
        usage: { input_tokens: 10, output_tokens: 5 },
        usage_present: true,
        stop_reason: "tool_use",
      }),
    };
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = AgentRuntimeFactory.create("pi", {
      provider,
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
        ...makeTurnReq("32B1", ["classify"]),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res.kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.detail).toBe("adapter_internal_error");
        expect(res.invalid_args_preview).toBeNull();
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(c) scripted secret rotation on final outer clock.now() fails closed", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const rotated = "R32_SCRIPTED_CLOCK_ROTATE";
    let active: string[] = [];
    let innerReturned = false;
    let clockSamples = 0;
    const clock: MonotonicClock = {
      now: () => {
        clockSamples += 1;
        if (innerReturned && clockSamples >= 2) {
          active = [rotated];
        }
        return clockSamples * 50;
      },
    };
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => active,
    };
    const rt = AgentRuntimeFactory.create("scripted", {
      script: {
        script_version: 1,
        phases: {
          classify: [
            {
              steps: [
                {
                  tool_calls: [
                    {
                      name: "classify",
                      arguments: { size: "small", reason: `taint ${rotated}` },
                    },
                  ],
                },
              ],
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
      secrets,
      logger: makeLogger(),
      clock,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("32C1", ["classify", "stop"]),
        phase: "classify",
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          if (ev.kind === "tool_returned" && ev.tool === "classify") {
            innerReturned = true;
          }
        },
      });
      expect(JSON.stringify(res)).not.toContain(rotated);
      if (res.kind === "decision") {
        expect(JSON.stringify(res.decision)).toContain("[REDACTED");
      } else {
        expect(res.kind).toBe("failed");
        if (res.kind === "failed") expect(res.detail).toBe("adapter_internal_error");
      }
    } finally {
      await rt.dispose();
    }
  });
});