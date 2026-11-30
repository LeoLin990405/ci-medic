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
// Host budget stays far above the sink. Only the latest injected sample, which leaves 80ms,
// can fire the turn deadline while onEvent is still pending.
const TURN_BUDGET_MS = 10_000;
const REMAINING_MS = 80;
const ELAPSED_LIMIT_MS = 500;
const FROZEN = 40_000;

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

function makeTurnReq(): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return {
    goal_id: GOAL_A,
    turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G482A",
    phase: "dispatch",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: TURN_BUDGET_MS,
  };
}

function stopProvider(): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r48-02-hung-onevent.local",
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

describe("R48-02 (A1 #1 + A2 #2): a hung onEvent aborts at the earlier turn deadline", () => {
  it("(a) latest clock sample leaves 80ms and onEvent never resolves -> aborted(turn_timeout) well under 500ms, sink reason turn_timeout, 0 follow-up events, 0 Decision", async () => {
    let onEventCalls = 0;
    let captured: AbortSignal | null = null;
    let sinkSamples = 0;
    const clock: MonotonicClock = {
      now: () => {
        const stack = new Error().stack ?? "";
        if (onEventCalls === 0 && stack.includes("emitEvent")) {
          sinkSamples += 1;
          if (sinkSamples === 1) return FROZEN + TURN_BUDGET_MS - REMAINING_MS;
        }
        return FROZEN;
      },
    };
    const secrets: SecretProvider = { get: () => undefined, allValues: () => [] };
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
    const started = performance.now();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(),
        signal: new AbortController().signal,
        onEvent: (_ev, signal) => {
          onEventCalls += 1;
          if (captured === null) captured = signal ?? null;
          return new Promise(() => {});
        },
      });
      const elapsed = performance.now() - started;
      expect(sinkSamples, "the sink sample ran").toBeGreaterThan(0);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""} elapsed=${elapsed}`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
      expect(res.kind, "0 Decision").not.toBe("decision");
      expect(onEventCalls, "0 follow-up events").toBe(1);
      expect(captured?.aborted, "sink_signal aborted").toBe(true);
      expect(captured?.reason, `sink reason=${String(captured?.reason)}`).toBe("turn_timeout");
      expect(elapsed, `elapsed=${elapsed} waited for the 2s sink timer`).toBeLessThan(ELAPSED_LIMIT_MS);
    } finally {
      await rt.dispose();
    }
  }, 15_000);
});
