import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type Logger,
  type MonotonicClock,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const PTR = `artifact:${"u".repeat(64)}`;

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
    async readPointer() { return { source: "ci_log", lines: ["body"] }; },
    async readEvent() { return null; },
    async listEvents() { return []; },
  };
}
function makeReq(suffix: string): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return { goal_id: GOAL_A, turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`, phase: "dispatch", attempt: 1, awaiting_seq: 1, allowed_tools: ["stop"], context, budget_remaining_tokens: Number.MAX_SAFE_INTEGER, deadline_ms: 15_000 };
}

// Step 1 reads evidence (read-only, always advertised) with a large confirmed usage; every later call
// returns a failed HTTP response carrying confirmed usage. `overflowOutput` swaps which component
// overflows on the second response. `onCall` counts completion requests so retries are observable.
function errorAfterBigProvider(
  errorKind: "http_auth" | "http_other_4xx" | "http_5xx",
  httpStatus: number,
  overflowOutput: boolean,
  onCall: () => void,
): LLMProvider {
  let calls = 0;
  const firstIn = 10;
  const firstOut = 5;
  const errIn = overflowOutput ? 10 : Number.MAX_SAFE_INTEGER;
  const errOut = overflowOutput ? Number.MAX_SAFE_INTEGER : 6;
  return {
    providerId: "anthropic",
    hostKey: "r35-03-usage-reversal.local",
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
      calls += 1;
      onCall();
      if (calls === 1) {
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "re", name: "read_evidence", raw_arguments: { pointer: PTR } }],
          usage: { input_tokens: firstIn, output_tokens: firstOut },
          usage_present: true,
          stop_reason: "tool_use",
        };
      }
      return {
        ok: false,
        error_kind: errorKind,
        http_status: httpStatus,
        usage: { input_tokens: errIn, output_tokens: errOut },
      };
    },
  };
}

function makeRuntime(provider: LLMProvider) {
  const clock: MonotonicClock = { now: () => performance.now() };
  return AgentRuntimeFactory.create("pi", {
    provider,
    goalView: makeGoalView(),
    breakers: new BreakerRegistry(clock),
    clock,
    secrets: { get: () => undefined, allValues: () => [] },
    logger: makeLogger(),
    max_steps: 2,
  });
}

async function run(provider: LLMProvider, suffix: string) {
  const rt = makeRuntime(provider);
  await rt.start();
  try {
    return await rt.runtime.runTurn({ ...makeReq(suffix), signal: new AbortController().signal, onEvent: async () => {} });
  } finally {
    await rt.dispose();
  }
}

describe("R35-03 (A1 #3 + A2 #4): unified confirmed-usage reserve reversal + immediate stop on overflow", () => {
  it("(a) 401 input overflow: exact prior confirmed input (0 leaked reserve), representable output settled, adapter_internal_error", async () => {
    let calls = 0;
    const res = await run(errorAfterBigProvider("http_auth", 401, false, () => { calls += 1; }), "353A");
    expect(calls, "exactly two completion requests").toBe(2);
    expect(res.kind).toBe("failed");
    if (res.kind === "failed") {
      expect(res.failure).toBe("llm_unavailable");
      expect(res.detail).toBe("adapter_internal_error");
      expect(res.usage.input_tokens, "overflowing input preserves exact prior confirmed (no reserve)").toBe(10);
      expect(res.usage.output_tokens, "representable output settled exactly (5+6)").toBe(11);
    }
  });

  it("(b) 422 input overflow: exact prior confirmed input, representable output settled, adapter_internal_error", async () => {
    let calls = 0;
    const res = await run(errorAfterBigProvider("http_other_4xx", 422, false, () => { calls += 1; }), "353B");
    expect(calls).toBe(2);
    expect(res.kind).toBe("failed");
    if (res.kind === "failed") {
      expect(res.detail).toBe("adapter_internal_error");
      expect(res.usage.input_tokens).toBe(10);
      expect(res.usage.output_tokens).toBe(11);
    }
  });

  it("(c) retryable 503 input overflow: ZERO retries after the overflowing response, exact prior input, adapter_internal_error", async () => {
    let calls = 0;
    const res = await run(errorAfterBigProvider("http_5xx", 503, false, () => { calls += 1; }), "353C");
    expect(calls, "0 retry requests after the overflowing 503").toBe(2);
    expect(res.kind).toBe("failed");
    if (res.kind === "failed") {
      expect(res.detail).toBe("adapter_internal_error");
      expect(res.usage.input_tokens).toBe(10);
      expect(res.usage.output_tokens).toBe(11);
    }
  });

  it("(d) retryable 503 output overflow: ZERO retries, exact prior confirmed output, representable input settled (10+10)", async () => {
    let calls = 0;
    const res = await run(errorAfterBigProvider("http_5xx", 503, true, () => { calls += 1; }), "353D");
    expect(calls, "0 retry requests after the overflowing 503").toBe(2);
    expect(res.kind).toBe("failed");
    if (res.kind === "failed") {
      expect(res.detail).toBe("adapter_internal_error");
      expect(res.usage.output_tokens, "overflowing output preserves exact prior confirmed (no reserve)").toBe(5);
      expect(res.usage.input_tokens, "representable input settled exactly (10+10)").toBe(20);
    }
  });
});
