import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type Logger,
  type MonotonicClock,
  type TurnEvent,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const PTR_M = `artifact:${"m".repeat(64)}`;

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

function makeTurnReq(suffix: string, deadlineMs: number): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return {
    goal_id: GOAL_A,
    turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`,
    phase: "dispatch",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["stop", "read_evidence"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: deadlineMs,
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
      return { source: "ci_log", lines: ["artifact body"] };
    },
    async readEvent() {
      return null;
    },
    async listEvents() {
      return [];
    },
  };
}

function makeTwoStepProvider(extraStops = 0): LLMProvider {
  let step = 0;
  return {
    providerId: "anthropic",
    hostKey: "r32-03-sink-clock.local",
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
      if (step === 1) {
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "tc_re", name: "read_evidence", raw_arguments: { pointer: PTR_M } }],
          usage: { input_tokens: 10, output_tokens: 5 },
          usage_present: true,
          stop_reason: "tool_use",
        };
      }
      const calls =
        extraStops > 0
          ? [
              { id: "s1", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "a" } },
              { id: "s2", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "b" } },
            ]
          : [{ id: "s1", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "done" } }];
      return {
        ok: true,
        text: "",
        tool_calls: calls,
        usage: { input_tokens: 12, output_tokens: 6 },
        usage_present: true,
        stop_reason: "tool_use",
      };
    },
  };
}

describe("R32-03 (A1 #3 + A2 #3): sinkStartMs from post-preparation deliveryNow", () => {
  it("(a) +1500ms prep and +700ms onEvent succeeds without event_sink_timeout", async () => {
    let t = 1000;
    let phase: "none" | "prep" | "sink" = "none";
    let armDeferredPrep = false;
    const clock: MonotonicClock = {
      now: () => {
        if (phase === "prep") {
          t += 1500;
          phase = "none";
        } else if (phase === "sink") {
          t += 700;
          phase = "none";
        }
        return t;
      },
    };
    const secrets = {
      get: () => undefined,
      allValues: () => {
        if (armDeferredPrep) {
          armDeferredPrep = false;
          phase = "prep";
          return new Promise<string[]>((r) => setTimeout(() => r([]), 0));
        }
        return [];
      },
    };
    const rt = AgentRuntimeFactory.create("pi", {
      provider: makeTwoStepProvider(),
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 2,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("33A1", 60_000),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          if (ev.kind === "tool_returned" && ev.tool === "read_evidence") {
            armDeferredPrep = true;
          }
          if (ev.kind === "tool_called" && ev.tool === "stop") {
            phase = "sink";
            await Promise.resolve();
          }
        },
      });
      expect(res.kind).toBe("decision");
    } finally {
      await rt.dispose();
    }
  });

  it("(b) preparation crossing deadline emits 0 onEvent and aborted(turn_timeout)", async () => {
    let t = 0;
    const clock: MonotonicClock = {
      now: () => {
        t += 500;
        return t;
      },
    };
    const rt = AgentRuntimeFactory.create("pi", {
      provider: makeTwoStepProvider(),
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets: {
        get: () => undefined,
        allValues: () => new Promise<string[]>((r) => setTimeout(() => r([]), 5)),
      },
      logger: makeLogger(),
      max_steps: 2,
    });
    await rt.start();
    const events: TurnEvent[] = [];
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("33B1", 1200),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
        },
      });
      expect(events.length).toBe(0);
      expect(res.kind).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
    } finally {
      await rt.dispose();
    }
  });

  it("(c) onEvent monotonic +2100ms aborts event_sink_timeout", async () => {
    let t = 0;
    let inSink = false;
    const clock: MonotonicClock = {
      now: () => {
        if (inSink) {
          t += 2100;
          inSink = false;
        }
        return t;
      },
    };
    const rt = AgentRuntimeFactory.create("pi", {
      provider: makeTwoStepProvider(),
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      max_steps: 2,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("33C1", 60_000),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          if (ev.kind === "tool_called") {
            inSink = true;
            await Promise.resolve();
          }
        },
      });
      expect(res.kind).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("event_sink_timeout");
    } finally {
      await rt.dispose();
    }
  });

  it("(d) multiple_decisions tool_called survives +1500/+700 sink timing", async () => {
    let t = 1000;
    let phase: "none" | "prep" | "sink" = "none";
    let armDeferredPrep = false;
    const clock: MonotonicClock = {
      now: () => {
        if (phase === "prep") {
          t += 1500;
          phase = "none";
        } else if (phase === "sink") {
          t += 700;
          phase = "none";
        }
        return t;
      },
    };
    const secrets = {
      get: () => undefined,
      allValues: () => {
        if (armDeferredPrep) {
          armDeferredPrep = false;
          phase = "prep";
          return new Promise<string[]>((r) => setTimeout(() => r([]), 0));
        }
        return [];
      },
    };
    const rt = AgentRuntimeFactory.create("pi", {
      provider: makeTwoStepProvider(1),
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
      // R33-06: the two-decision reply is produced at step 2, so max_steps must be >= 2 for the
      // multiple_decisions branch to be reachable at all.
      max_steps: 2,
    });
    await rt.start();
    const events: TurnEvent[] = [];
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("33D1", 60_000),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          events.push(ev);
          if (ev.kind === "tool_called") {
            armDeferredPrep = true;
            phase = "sink";
            await Promise.resolve();
          }
        },
      });
      expect(res.kind).not.toBe("aborted");
      expect(res.kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.detail).not.toBe("event_sink_timeout");
        expect(res.detail).toBe("multiple_decisions");
      }
      // R33-06: assert the multiple_decisions path actually emitted its batch events.
      expect(events.some((e) => e.kind === "tool_returned" && e.preview === "multiple_decisions")).toBe(true);
    } finally {
      await rt.dispose();
    }
  });
});