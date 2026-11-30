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
function makeTurnReq(suffix: string, deadlineMs = 15_000): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return { goal_id: GOAL_A, turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`, phase: "dispatch", attempt: 1, awaiting_seq: 1, allowed_tools: ["stop"], context, budget_remaining_tokens: 100000, deadline_ms: deadlineMs };
}
function stopProvider(): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r38-03-sink.local",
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

describe("R38-03 (A1 #3 + A2 #3): paired deadline at delivery + onEvent sink clock at invocation", () => {
  it("(a) slow in-budget final sync secret read + instant onEvent delivers (no event_sink_timeout)", async () => {
    let reads = 0;
    const ARM = 12;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        reads += 1;
        if (reads === ARM) busyWaitMs(1500);
        return [];
      },
    };
    const clock: MonotonicClock = { now: () => 1000 + reads * 10 };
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
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("383A"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res.kind, `reads=${reads} kind=${res.kind}`).toBe("decision");
    } finally {
      await rt.dispose();
    }
  });

  it("(b) pi Decision: request runs & captures Decision, post-capture hook crosses deadline -> aborted(turn_timeout), 0 Decision", async () => {
    // R39-05 (A2 #5): the old 120ms budget aborted at the 1000ms first-call gate before any request
    // ran (vacuous). Give >= 2000ms so the count+stream execute and capture the Decision.
    // R40-05 (A1/A2 Important): arm the deadline-crossing hook from an OBSERVABLE Decision-capture
    // signal — the tool_returned(ok=true) event is emitted only after the Decision is captured —
    // instead of a hardcoded allValues read index, and assert count AND stream each executed.
    const slowClock = (): MonotonicClock => { let s = 0; return { now: () => { s += 1; return 40_000 + s; } }; };
    let reads = 0;
    let hookRan = false;
    let captureObserved = false;
    let countCalls = 0;
    let streamCalls = 0;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        reads += 1;
        if (captureObserved && !hookRan) { hookRan = true; busyWaitMs(2200); }
        return [];
      },
    };
    const provider: LLMProvider = {
      ...stopProvider(),
      countInputTokens: async () => { countCalls += 1; return { ok: true, input_tokens: 10 }; },
      stream: async () => {
        streamCalls += 1;
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "s1", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "ok" } }],
          usage: { input_tokens: 10, output_tokens: 5 },
          usage_present: true,
          stop_reason: "tool_use",
        };
      },
    };
    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(slowClock()),
      clock: slowClock(),
      secrets,
      logger: makeLogger(),
      max_steps: 1,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("383B", 2000),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          if (ev.kind === "tool_returned" && ev.tool === "stop" && ev.ok) captureObserved = true;
        },
      });
      expect(countCalls, `reads=${reads} count request must execute`).toBeGreaterThan(0);
      expect(streamCalls, `reads=${reads} stream request must execute`).toBeGreaterThan(0);
      expect(captureObserved, `reads=${reads} Decision capture observed via tool_returned(ok=true)`).toBe(true);
      expect(hookRan, `reads=${reads} post-capture hook must run`).toBe(true);
      expect(res.kind, `reads=${reads} count=${countCalls} stream=${streamCalls}`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
    } finally {
      await rt.dispose();
    }
  });
});