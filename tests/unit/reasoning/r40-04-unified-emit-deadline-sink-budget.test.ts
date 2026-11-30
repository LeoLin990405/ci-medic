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
    hostKey: "r40-04-emit.local",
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

describe("R40-04 (A1 #4 + A2 #4): unified latest-sample turn deadline at onEvent + sink 2s budget from the actual call", () => {
  it("(a) injected jump at the probe + slow final confirm crosses deadlineAt -> 0 onEvent calls, aborted(turn_timeout)", async () => {
    // The caller-side fixed point (fp) samples BEFORE the probe read; arming a persistent jump at
    // probe read 12 makes emitEvent's sink-start sample land 100ms under deadlineAt while fp stays
    // far below. The final secret confirm (read 13) then busy-waits 300ms: the stale fp-anchored
    // projection still passes, but the unified sink-start + host-monotonic projection crosses.
    const D = 2400;
    const deadlineAt = 40_010 + D;
    let samples = 0;
    let reads = 0;
    let armed = false;
    let consumed = false;
    let waited = false;
    let sinkStartVal = -1;
    let onEventCalls = 0;
    const clock: MonotonicClock = {
      now: () => {
        samples += 1;
        if (armed && !consumed) { consumed = true; sinkStartVal = deadlineAt - 100; return sinkStartVal; }
        return 40_000 + samples * 10;
      },
    };
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        reads += 1;
        if (reads === 12) armed = true;
        if (reads === 13) { waited = true; busyWaitMs(300); }
        return [];
      },
    };
    const rt = makePi(clock, secrets);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("404A", D), signal: new AbortController().signal, onEvent: async () => { onEventCalls += 1; } });
      expect(consumed, `reads=${reads} samples=${samples} jump consumed at sink start`).toBe(true);
      expect(waited, `reads=${reads} slow final confirm ran`).toBe(true);
      expect(onEventCalls, `sinkStart=${sinkStartVal} deadlineAt=${deadlineAt} reads=${reads} kind=${res.kind} 0 onEvent after deadline`).toBe(0);
      expect(res.kind, `kind=${res.kind}`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
    } finally {
      await rt.dispose();
    }
  });

  it("(b) slow (>2s) final secret snapshot + immediate onEvent -> decision (NOT event_sink_timeout)", async () => {
    let reads = 0;
    let waited = false;
    let onEventCalls = 0;
    const clock: MonotonicClock = { now: () => performance.now() };
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        reads += 1;
        if (reads === 13) { waited = true; busyWaitMs(2200); }
        return [];
      },
    };
    const rt = makePi(clock, secrets);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("404B", 15_000), signal: new AbortController().signal, onEvent: async () => { onEventCalls += 1; } });
      expect(waited, `reads=${reads} slow snapshot ran`).toBe(true);
      expect(onEventCalls, `reads=${reads} kind=${res.kind} events delivered`).toBeGreaterThan(0);
      expect(res.kind, `reads=${reads} kind=${res.kind} pre-call confirmation must not charge the sink budget`).toBe("decision");
    } finally {
      await rt.dispose();
    }
  });

  it("(c) fast snapshot + slow (>2s) onEvent -> aborted(event_sink_timeout)", async () => {
    let onEventCalls = 0;
    const clock: MonotonicClock = { now: () => performance.now() };
    const secrets: SecretProvider = { get: () => undefined, allValues: () => [] };
    const rt = makePi(clock, secrets);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("404C", 15_000),
        signal: new AbortController().signal,
        onEvent: async () => { onEventCalls += 1; busyWaitMs(2200); },
      });
      expect(onEventCalls, "the slow sink was invoked exactly once").toBe(1);
      expect(res.kind, `kind=${res.kind}`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("event_sink_timeout");
    } finally {
      await rt.dispose();
    }
  });
});
