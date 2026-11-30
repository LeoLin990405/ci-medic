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
// Standalone Pi. The host budget is 1,500 ms. The first clock.now() blocks 1,600 ms,
// so the read itself crosses the deadline before any count or completion.
const TURN_BUDGET_MS = 1_500;
const FIRST_SAMPLE_BLOCK_MS = 1_600;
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
  return { goal_id: GOAL_A, turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`, phase: "dispatch", attempt: 1, awaiting_seq: 1, allowed_tools: ["stop"], context, budget_remaining_tokens: 100000, deadline_ms: TURN_BUDGET_MS };
}
function busyWaitMs(ms: number): void {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}
function stopProvider(counts: { count: number; completion: number }): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r47-01-initial-clock.local",
    model: "claude-test",
    maxOutputTokens: 2048,
    marginPct: 10,
    marginAbs: 512,
    guardTokens: 2048,
    countTimeoutMs: 5000,
    attemptTimeoutMs: 30000,
    requiresApiKey: false,
    countInputTokens: async () => {
      counts.count += 1;
      return { ok: true, input_tokens: 10 };
    },
    stream: async () => {
      counts.completion += 1;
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
}

type FirstRead = "resolve" | "throw";

function clockBlockingFirstRunTurnRead(after: FirstRead): MonotonicClock {
  let blocked = false;
  return {
    now: () => {
      const inRunTurn = (new Error().stack ?? "").includes("runTurn");
      if (!blocked && inRunTurn) {
        blocked = true;
        busyWaitMs(FIRST_SAMPLE_BLOCK_MS);
        if (after === "throw") throw new Error("r47_initial_clock");
      }
      return FROZEN;
    },
  };
}

async function runCase(suffix: string, after: FirstRead): Promise<void> {
  const counts = { count: 0, completion: 0 };
  let onEventCalls = 0;
  const clock = clockBlockingFirstRunTurnRead(after);
  const secrets: SecretProvider = { get: () => undefined, allValues: () => [] };
  const rt = AgentRuntimeFactory.create("pi", {
    provider: stopProvider(counts),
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
      ...makeTurnReq(suffix),
      signal: new AbortController().signal,
      onEvent: async () => { onEventCalls += 1; },
    });
    expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`).toBe("aborted");
    if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
    expect(res.kind, "0 Decision").not.toBe("decision");
    expect(counts.count, "0 count").toBe(0);
    expect(counts.completion, "0 completion").toBe(0);
    expect(onEventCalls, "0 events").toBe(0);
  } finally {
    await rt.dispose();
  }
}

describe("R47-01 (A2 #1): standalone Pi anchors the host deadline before the first clock.now()", () => {
  it("(a) initial clock.now() blocks past the deadline and then resolves -> aborted(turn_timeout), 0 count, 0 completion, 0 events, 0 Decision", async () => {
    await runCase("471A", "resolve");
  }, 15_000);

  it("(b) initial clock.now() blocks past the deadline and then throws -> aborted(turn_timeout), never adapter_internal_error", async () => {
    await runCase("471B", "throw");
  }, 15_000);
});
