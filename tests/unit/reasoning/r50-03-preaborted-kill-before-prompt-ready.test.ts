import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type Logger,
  type SecretProvider,
  type TurnRequest,
  type TurnResult,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";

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

function makeTurnReq(suffix: string): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return {
    goal_id: GOAL_A,
    turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`,
    phase: "dispatch",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 20_000,
  };
}

function detailOf(res: TurnResult): string {
  if (res.kind === "failed") return res.detail;
  if (res.kind === "aborted") return res.abort_reason;
  return "";
}

function countingProvider(counts: { calls: number; events: number }): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r50-03.local",
    model: "claude-test",
    maxOutputTokens: 2048,
    marginPct: 10,
    marginAbs: 512,
    guardTokens: 2048,
    countTimeoutMs: 5000,
    attemptTimeoutMs: 30000,
    requiresApiKey: false,
    countInputTokens: async () => {
      counts.calls += 1;
      return { ok: true, input_tokens: 10 };
    },
    stream: async () => {
      counts.calls += 1;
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

describe("R50-03 (A2 #3): factory runTurn preserves caller abort reason before !promptReady", () => {
  it("(a) pre-aborted kill on an unstarted runtime returns aborted(kill), 0 provider calls, 0 events", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const counts = { calls: 0, events: 0 };
    const rt = AgentRuntimeFactory.create("pi", {
      provider: countingProvider(counts),
      goalView: makeGoalView(),
      secrets: { get: () => undefined, allValues: () => [] } satisfies SecretProvider,
      logger: makeLogger(),
      breakers: new BreakerRegistry(),
      max_steps: 1,
    });
    // Do NOT call start() — promptReady stays false. Caller signal is already aborted with kill.
    const ac = new AbortController();
    ac.abort("kill");
    const res = await rt.runtime.runTurn({
      ...makeTurnReq("503A"),
      signal: ac.signal,
      onEvent: async () => {
        counts.events += 1;
      },
    });
    expect(counts.calls, "0 provider calls").toBe(0);
    expect(counts.events, "0 events").toBe(0);
    expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("aborted");
    if (res.kind === "aborted") {
      expect(res.abort_reason, "caller kill must not become shutdown").toBe("kill");
    }
    await rt.dispose();
  });

  it("(b) pre-aborted kill via (req, opts) signature on an unstarted runtime returns aborted(kill)", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const counts = { calls: 0, events: 0 };
    const rt = AgentRuntimeFactory.create("pi", {
      provider: countingProvider(counts),
      goalView: makeGoalView(),
      secrets: { get: () => undefined, allValues: () => [] } satisfies SecretProvider,
      logger: makeLogger(),
      breakers: new BreakerRegistry(),
      max_steps: 1,
    });
    const ac = new AbortController();
    ac.abort("kill");
    const res = await rt.runtime.runTurn(makeTurnReq("503B"), {
      signal: ac.signal,
      onEvent: async () => {
        counts.events += 1;
      },
    });
    expect(counts.calls, "0 provider calls").toBe(0);
    expect(counts.events, "0 events").toBe(0);
    expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("aborted");
    if (res.kind === "aborted") {
      expect(res.abort_reason, "caller kill must not become shutdown").toBe("kill");
    }
    await rt.dispose();
  });

  it("(c) pre-aborted turn_timeout on an unstarted runtime returns aborted(turn_timeout), not shutdown", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const counts = { calls: 0, events: 0 };
    const rt = AgentRuntimeFactory.create("pi", {
      provider: countingProvider(counts),
      goalView: makeGoalView(),
      secrets: { get: () => undefined, allValues: () => [] } satisfies SecretProvider,
      logger: makeLogger(),
      breakers: new BreakerRegistry(),
      max_steps: 1,
    });
    const ac = new AbortController();
    ac.abort("turn_timeout");
    const res = await rt.runtime.runTurn({
      ...makeTurnReq("503C"),
      signal: ac.signal,
      onEvent: async () => {
        counts.events += 1;
      },
    });
    expect(counts.calls, "0 provider calls").toBe(0);
    expect(counts.events, "0 events").toBe(0);
    expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("aborted");
    if (res.kind === "aborted") {
      expect(res.abort_reason).toBe("turn_timeout");
    }
    await rt.dispose();
  });
});
