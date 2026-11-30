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
// Above the 1000ms first-attempt floor so the turn reaches onEvent. The callback itself
// returns immediately; the post-settlement clock.now() then blocks past this deadline.
const TURN_DEADLINE_MS = 1_500;
const CLOCK_BLOCK_MS = 2_200;
const FROZEN = 40_000;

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
  return { goal_id: GOAL_A, turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`, phase: "dispatch", attempt: 1, awaiting_seq: 1, allowed_tools: ["stop"], context, budget_remaining_tokens: 100000, deadline_ms: TURN_DEADLINE_MS };
}
function stopProvider(): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r46-03-sink.local",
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

type ClockAfter = "throw" | "stale" | "nan";

function clockThatBlocksAfter(arm: { on: boolean }, after: ClockAfter): MonotonicClock {
  let blocked = false;
  return {
    now: () => {
      if (!arm.on || blocked) return FROZEN;
      blocked = true;
      busyWaitMs(CLOCK_BLOCK_MS);
      if (after === "throw") throw new Error("r46_post_settlement_clock");
      if (after === "nan") return Number.NaN;
      return FROZEN;
    },
  };
}

async function runCase(suffix: string, after: ClockAfter, reject: boolean): Promise<void> {
  const arm = { on: false };
  let onEventCalls = 0;
  let captured: AbortSignal | null = null;
  const rt = makePi(clockThatBlocksAfter(arm, after));
  await rt.start();
  try {
    const res = await rt.runtime.runTurn({
      ...makeTurnReq(suffix),
      signal: new AbortController().signal,
      onEvent: (_ev, signal) => {
        onEventCalls += 1;
        captured = signal ?? null;
        arm.on = true;
        if (reject) throw new Error("r46_fast_sink");
      },
    });
    expect(onEventCalls, `kind=${res.kind} reason=${res.kind === "aborted" ? res.abort_reason : res.kind === "failed" ? res.detail : ""} the callback ran before the clock block`).toBeGreaterThan(0);
    expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`).toBe("aborted");
    if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
    expect(res.kind, "0 Decision").not.toBe("decision");
    expect(captured?.aborted, "sink_signal aborted").toBe(true);
    expect(captured?.reason).toBe("turn_timeout");
  } finally {
    await rt.dispose();
  }
}

describe("R46-03 (A1 #3 + A2 #2): re-adjudicate the host deadline after the post-settlement clock sample", () => {
  it("(a) fast onEvent resolves, then clock.now() blocks past the deadline and throws -> aborted(turn_timeout)", async () => {
    await runCase("463A", "throw", false);
  }, 15_000);

  it("(b) fast onEvent rejects, then clock.now() blocks past the deadline and throws -> aborted(turn_timeout)", async () => {
    await runCase("463B", "throw", true);
  }, 15_000);

  it("(c) fast onEvent resolves, then clock.now() blocks past the deadline and returns a stale sample -> aborted(turn_timeout)", async () => {
    await runCase("463C", "stale", false);
  }, 15_000);

  it("(d) fast onEvent rejects, then clock.now() blocks past the deadline and returns NaN -> aborted(turn_timeout)", async () => {
    await runCase("463D", "nan", true);
  }, 15_000);

  it("(e) fast onEvent resolves, then clock.now() blocks past the deadline and returns NaN -> aborted(turn_timeout)", async () => {
    await runCase("463E", "nan", false);
  }, 15_000);

  it("(f) fast onEvent rejects, then clock.now() blocks past the deadline and returns a stale sample -> aborted(turn_timeout)", async () => {
    await runCase("463F", "stale", true);
  }, 15_000);
});
