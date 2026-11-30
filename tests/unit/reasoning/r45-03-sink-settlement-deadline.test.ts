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
  const logger: Logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return logger; }, flush: async () => {} };
  return logger;
}
function makeGoalView(): GoalView {
  return {
    async getGoal() {
      return { goal_id: GOAL_A, tenant_id: "default", fixture: "fix-math", scenario: "s1", origin: "fixture", state: "dispatch", objective: "o", allowed_scope: ["src/**"], evidence: [], budget: { max_tokens: 100000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 }, spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 } };
    },
    async listTasks() { return []; },
    async getTaskResult() { return null; },
    async readPointer() { return null; },
    async readEvent() { return null; },
    async listEvents() { return []; },
  };
}
function makeTurnReq(suffix: string, deadlineMs: number): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return { goal_id: GOAL_A, turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`, phase: "dispatch", attempt: 1, awaiting_seq: 1, allowed_tools: ["stop"], context, budget_remaining_tokens: 100000, deadline_ms: deadlineMs };
}
function stopProvider(): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r45-03-sink.local",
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
function busyWaitMs(ms: number): void {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}
function makePi(clock: MonotonicClock) {
  const secrets: SecretProvider = { get: () => undefined, allValues: () => [] };
  return AgentRuntimeFactory.create("pi", {
    provider: stopProvider(),
    goalView: makeGoalView(),
    breakers: new BreakerRegistry(clock),
    clock,
    secrets,
    logger: makeLogger(),
    max_steps: 1,
  });
}
function frozenClock(): MonotonicClock {
  return { now: () => 40_000 };
}

describe("R45-03 (A1 #3 + A2 #3 + Imp #1): settlement adjudicates the turn deadline before the sink latch", () => {
  it("(a) onEvent blocks past the turn deadline and throws inside the 2s sink budget -> aborted(turn_timeout), not event_sink_failed", async () => {
    let onEventCalls = 0;
    let captured: AbortSignal | null = null;
    const rt = makePi(frozenClock());
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("453A", 1_200),
        signal: new AbortController().signal,
        onEvent: (_ev, signal) => {
          onEventCalls += 1;
          captured = signal ?? null;
          busyWaitMs(1_600);
          throw new Error("r45_slow_sink");
        },
      });
      expect(onEventCalls, `kind=${res.kind} the callback ran`).toBe(1);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
      expect(captured?.aborted, "sink_signal aborted").toBe(true);
      expect(captured?.reason).toBe("turn_timeout");
    } finally {
      await rt.dispose();
    }
  });

  it("(b) onEvent exceeds the 2s sink budget before the turn deadline and throws -> aborted(event_sink_timeout)", async () => {
    let onEventCalls = 0;
    let captured: AbortSignal | null = null;
    const rt = makePi(frozenClock());
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("453B", 20_000),
        signal: new AbortController().signal,
        onEvent: (_ev, signal) => {
          onEventCalls += 1;
          captured = signal ?? null;
          busyWaitMs(2_100);
          throw new Error("r45_sink_budget");
        },
      });
      expect(onEventCalls).toBe(1);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("event_sink_timeout");
      expect(captured?.aborted).toBe(true);
      expect(captured?.reason).toBe("event_sink_timeout");
    } finally {
      await rt.dispose();
    }
  });

  it("(c) fast onEvent throw before the turn deadline, then clock.now() throws -> aborted(event_sink_failed), not adapter_internal_error", async () => {
    const arm = { on: false };
    const clock: MonotonicClock = {
      now: () => {
        if (arm.on) throw new Error("r45_post_sink_clock");
        return 40_000;
      },
    };
    let onEventCalls = 0;
    let captured: AbortSignal | null = null;
    const rt = makePi(clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("453C", 15_000),
        signal: new AbortController().signal,
        onEvent: (_ev, signal) => {
          onEventCalls += 1;
          captured = signal ?? null;
          arm.on = true;
          throw new Error("r45_fast_sink");
        },
      });
      expect(onEventCalls).toBe(1);
      expect(captured?.aborted, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""} sink_signal aborted`).toBe(true);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("event_sink_failed");
      expect(captured?.reason).toBe("event_sink_failed");
    } finally {
      await rt.dispose();
    }
  });

  it("(d) fast onEvent, then clock.now() blocks 20ms and jumps 3000ms -> Decision, not event_sink_timeout", async () => {
    const arm = { on: false };
    let jumped = false;
    const clock: MonotonicClock = {
      now: () => {
        if (!arm.on) return 40_000;
        if (!jumped) {
          jumped = true;
          busyWaitMs(20);
          return 43_000;
        }
        return 43_000;
      },
    };
    let onEventCalls = 0;
    const rt = makePi(clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("453D", 15_000),
        signal: new AbortController().signal,
        onEvent: () => {
          onEventCalls += 1;
          arm.on = true;
        },
      });
      expect(jumped, "post-settlement clock read ran").toBe(true);
      expect(onEventCalls, `kind=${res.kind} tool_called and tool_returned both deliver`).toBe(2);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "aborted" ? res.abort_reason : res.kind === "failed" ? res.detail : ""} a fast post-settlement jump is not sink time`).toBe("decision");
    } finally {
      await rt.dispose();
    }
  });

  it("(e) fast onEvent, then clock.now() blocks 120ms and jumps 3000ms -> Decision, not event_sink_timeout", async () => {
    const arm = { on: false };
    let jumped = false;
    const clock: MonotonicClock = {
      now: () => {
        if (!arm.on) return 40_000;
        if (!jumped) {
          jumped = true;
          busyWaitMs(120);
          return 43_000;
        }
        return 43_000;
      },
    };
    let onEventCalls = 0;
    const rt = makePi(clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("453E", 15_000),
        signal: new AbortController().signal,
        onEvent: () => {
          onEventCalls += 1;
          arm.on = true;
        },
      });
      expect(jumped, "slow post-settlement clock read ran").toBe(true);
      expect(onEventCalls, `kind=${res.kind} tool_called and tool_returned both deliver`).toBe(2);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "aborted" ? res.abort_reason : res.kind === "failed" ? res.detail : ""} a slow post-settlement jump is not sink time`).toBe("decision");
    } finally {
      await rt.dispose();
    }
  });
});
