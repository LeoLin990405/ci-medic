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
function makeTurnReq(suffix: string): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return { goal_id: GOAL_A, turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`, phase: "dispatch", attempt: 1, awaiting_seq: 1, allowed_tools: ["stop"], context, budget_remaining_tokens: 100000, deadline_ms: 15_000 };
}
function stopProvider(): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r42-02-sink.local",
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

// The injected clock stays healthy until onEvent settles, then the NEXT now() throws, returns a
// non-finite value, or blocks. Sink elapsed must be closed at onEvent settlement, before that read.
type PostSinkFault = "throw" | "nan" | "infinity" | "stall";
function postSinkClock(fault: PostSinkFault): { clock: MonotonicClock; arm: { on: boolean }; hits: () => number } {
  const arm = { on: false };
  let hits = 0;
  let stalled = false;
  const clock: MonotonicClock = {
    now: () => {
      if (!arm.on) return 40_000;
      hits += 1;
      if (fault === "throw") throw new Error("r42_post_sink_clock");
      if (fault === "nan") return Number.NaN;
      if (fault === "infinity") return Number.POSITIVE_INFINITY;
      // One post-settlement read blocks. Later samples stay finite and in-budget so a
      // repeated stall cannot be mistaken for the turn deadline.
      if (!stalled) {
        stalled = true;
        busyWaitMs(2200);
      }
      return 40_000;
    },
  };
  return { clock, arm, hits: () => hits };
}

describe("R42-02 (A1 #2 + A2 #2): host sink timer ends at onEvent settlement, before the injected clock", () => {
  async function runSlow(suffix: string, fault: "throw" | "nan" | "infinity", reject: boolean): Promise<void> {
    const { clock, arm } = postSinkClock(fault);
    let onEventCalls = 0;
    let captured: AbortSignal | null = null;
    const rt = makePi(clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(suffix),
        signal: new AbortController().signal,
        onEvent: async (_ev, signal) => {
          onEventCalls += 1;
          captured = signal ?? null;
          busyWaitMs(2200);
          arm.on = true;
          if (reject) throw new Error("r42_sink_reject");
        },
      });
      expect(onEventCalls, `kind=${res.kind} one onEvent call`).toBe(1);
      expect(captured, "sink signal captured").not.toBeNull();
      expect(captured?.aborted, `kind=${res.kind} reason=${res.kind === "aborted" ? res.abort_reason : res.kind === "failed" ? res.detail : ""} sink_signal aborted`).toBe(true);
      expect(res.kind, `kind=${res.kind}`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("event_sink_timeout");
    } finally {
      await rt.dispose();
    }
  }

  it("(a) resolve: onEvent stalls >2s then injected clock throws -> sink aborted, event_sink_timeout, 0 Decision", async () => {
    await runSlow("422A", "throw", false);
  });

  it("(b) resolve: onEvent stalls >2s then injected clock is NaN -> sink aborted, event_sink_timeout, 0 Decision", async () => {
    await runSlow("422B", "nan", false);
  });

  it("(c) reject: onEvent stalls >2s then injected clock throws -> sink aborted, event_sink_timeout, 0 Decision", async () => {
    await runSlow("422C", "throw", true);
  });

  it("(d) reject: onEvent stalls >2s then injected clock is Infinity -> sink aborted, event_sink_timeout, 0 Decision", async () => {
    await runSlow("422D", "infinity", true);
  });

  it("(e) onEvent returns in 0ms then injected clock stalls 2.2s -> not event_sink_timeout", async () => {
    const { clock, arm, hits } = postSinkClock("stall");
    let onEventCalls = 0;
    const rt = makePi(clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("422E"),
        signal: new AbortController().signal,
        onEvent: async () => {
          onEventCalls += 1;
          arm.on = true;
        },
      });
      expect(hits(), "post-sink clock read happened").toBeGreaterThan(0);
      expect(onEventCalls, `kind=${res.kind} tool_called and tool_returned both deliver`).toBe(2);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "aborted" ? res.abort_reason : res.kind === "failed" ? res.detail : ""} a post-callback clock stall is not a sink timeout`).toBe("decision");
    } finally {
      await rt.dispose();
    }
  });
});
