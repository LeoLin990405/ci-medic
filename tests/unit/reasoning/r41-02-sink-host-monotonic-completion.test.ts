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
    hostKey: "r41-02-sink.local",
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
function makePi(clock: MonotonicClock, secrets: SecretProvider) {
  return AgentRuntimeFactory.create("pi", { provider: stopProvider(), goalView: makeGoalView(), breakers: new BreakerRegistry(clock), clock, secrets, logger: makeLogger(), max_steps: 1 });
}

// R41-02 (A2 #2): the injected clock FREEZES (constant reading) while onEvent synchronously blocks the
// event loop for 2.2s (> the 2s single-onEvent budget). The wall timer cannot fire during the sync stall
// and the injected clock did not advance inside the callback, so the completion path's injected delta
// (endNow - sinkStartMs - preCallHostElapsed) is ~0 and the buggy code delivers a second event + Decision.
// The fix must charge the HOST monotonic elapsed since the actual req.onEvent call point on BOTH the
// resolve and reject completion paths: exactly 1 onEvent call, sink_signal aborted, NO Decision.
describe("R41-02 (A2 #2): host monotonic elapsed on onEvent sink completion & rejection (frozen injected clock)", () => {
  it("(a) resolve: 2.2s sync onEvent stall with a frozen injected clock -> 1 call, sink_signal aborted, event_sink_timeout, 0 Decision", async () => {
    const clock: MonotonicClock = { now: () => 40_000 };
    const secrets: SecretProvider = { get: () => undefined, allValues: () => [] };
    let onEventCalls = 0;
    let capturedSignal: AbortSignal | null = null;
    const rt = makePi(clock, secrets);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("412A", 15_000),
        signal: new AbortController().signal,
        onEvent: async (_ev, signal) => {
          onEventCalls += 1;
          capturedSignal = signal ?? null;
          busyWaitMs(2200);
        },
      });
      expect(onEventCalls, `kind=${res.kind} the slow sink was invoked exactly once`).toBe(1);
      expect(capturedSignal, "sink signal captured").not.toBeNull();
      expect(capturedSignal?.aborted, `kind=${res.kind} sink_signal must be aborted on the 2s breach`).toBe(true);
      expect(res.kind, `kind=${res.kind} no Decision after the sink budget breach`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("event_sink_timeout");
    } finally {
      await rt.dispose();
    }
  });

  it("(b) reject: 2.2s sync onEvent stall then throw with a frozen injected clock -> 1 call, sink_signal aborted, event_sink_timeout, 0 Decision", async () => {
    const clock: MonotonicClock = { now: () => 40_000 };
    const secrets: SecretProvider = { get: () => undefined, allValues: () => [] };
    let onEventCalls = 0;
    let capturedSignal: AbortSignal | null = null;
    const rt = makePi(clock, secrets);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("412B", 15_000),
        signal: new AbortController().signal,
        onEvent: async (_ev, signal) => {
          onEventCalls += 1;
          capturedSignal = signal ?? null;
          busyWaitMs(2200);
          throw new Error("r41_sink_reject");
        },
      });
      expect(onEventCalls, `kind=${res.kind} the slow rejecting sink was invoked exactly once`).toBe(1);
      expect(capturedSignal, "sink signal captured").not.toBeNull();
      expect(capturedSignal?.aborted, `kind=${res.kind} sink_signal must be aborted on the 2s breach`).toBe(true);
      expect(res.kind, `kind=${res.kind} no Decision after the sink budget breach`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("event_sink_timeout");
    } finally {
      await rt.dispose();
    }
  });
});
