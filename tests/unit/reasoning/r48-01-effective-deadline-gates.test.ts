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
  type TurnResult,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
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

function makeTurnReq(suffix: string, deadlineMs: number): TurnRequest {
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
    deadline_ms: deadlineMs,
  };
}

function busyWaitMs(ms: number): void {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}

function detailOf(res: TurnResult): string {
  if (res.kind === "failed") return res.detail;
  if (res.kind === "aborted") return res.abort_reason;
  return "";
}

function countingProvider(counts: { count: number; completion: number; bytes: number }): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r48-01-deadline.local",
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
      counts.bytes += 32;
      return { ok: true, input_tokens: 10 };
    },
    stream: async () => {
      counts.completion += 1;
      counts.bytes += 64;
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

describe("R48-01 (A2 #1 + A1 #3): effective absolute deadline gates count, completion, and final failure exits", () => {
  it("(a) initial clock.now() blocks 650ms of a 1500ms budget and leaves < 1s -> 0 count, 0 completion, 0 bytes", async () => {
    const counts = { count: 0, completion: 0, bytes: 0 };
    let blocked = false;
    const clock: MonotonicClock = {
      now: () => {
        const inRunTurn = (new Error().stack ?? "").includes("runTurn");
        if (!blocked && inRunTurn) {
          blocked = true;
          busyWaitMs(650);
        }
        return FROZEN;
      },
    };
    const secrets: SecretProvider = { get: () => undefined, allValues: () => [] };
    const rt = AgentRuntimeFactory.create("pi", {
      provider: countingProvider(counts),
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
        ...makeTurnReq("481A", 1_500),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(counts.count, `kind=${res.kind} detail=${detailOf(res)}`).toBe(0);
      expect(counts.completion, "0 completion").toBe(0);
      expect(counts.bytes, "0 bytes").toBe(0);
      expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
    } finally {
      await rt.dispose();
    }
  }, 20_000);

  it("(b) a completion retry after the first send leaves < 5s of host budget -> no second completion", async () => {
    const counts = { count: 0, completion: 0, bytes: 0 };
    let burned = false;
    const clock: MonotonicClock = {
      now: () => {
        if (counts.completion >= 1 && !burned) {
          burned = true;
          busyWaitMs(4_000);
        }
        return FROZEN;
      },
    };
    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r48-01-later.local",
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
        counts.bytes += 32;
        return { ok: true, input_tokens: 10 };
      },
      stream: async () => {
        counts.completion += 1;
        counts.bytes += 64;
        return {
          ok: false,
          error_kind: "http_429",
          http_status: 429,
          retry_after_ms: 0,
        };
      },
    };
    const secrets: SecretProvider = { get: () => undefined, allValues: () => [] };
    const rt = AgentRuntimeFactory.create("pi", {
      provider,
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
        ...makeTurnReq("481B", 8_000),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(burned, "the post-send clock read burned host time").toBe(true);
      expect(counts.count, `kind=${res.kind} detail=${detailOf(res)} count`).toBe(1);
      expect(counts.completion, `kind=${res.kind} detail=${detailOf(res)} completion`).toBe(1);
      expect(counts.bytes, "no second transmit").toBe(96);
      expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
    } finally {
      await rt.dispose();
    }
  }, 20_000);

  it("(c) initial allValues() blocks 1450ms of a 1300ms budget and returns -> aborted(turn_timeout), 0 calls, 0 bytes", async () => {
    const counts = { count: 0, completion: 0, bytes: 0 };
    let blocked = false;
    const clock: MonotonicClock = { now: () => FROZEN };
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        if (!blocked) {
          blocked = true;
          busyWaitMs(1_450);
        }
        return [];
      },
    };
    const rt = AgentRuntimeFactory.create("pi", {
      provider: countingProvider(counts),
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
        ...makeTurnReq("481C", 1_300),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(blocked, "allValues ran").toBe(true);
      expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
      expect(counts.count, "0 count").toBe(0);
      expect(counts.completion, "0 completion").toBe(0);
      expect(counts.bytes, "0 bytes").toBe(0);
    } finally {
      await rt.dispose();
    }
  }, 20_000);

  it("(c) initial allValues() blocks 1450ms of a 1300ms budget and throws -> aborted(turn_timeout), not adapter_internal_error", async () => {
    const counts = { count: 0, completion: 0, bytes: 0 };
    let blocked = false;
    const clock: MonotonicClock = { now: () => FROZEN };
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        if (!blocked) {
          blocked = true;
          busyWaitMs(1_450);
          throw new Error("r48_all_values");
        }
        return [];
      },
    };
    const rt = AgentRuntimeFactory.create("pi", {
      provider: countingProvider(counts),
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
        ...makeTurnReq("481D", 1_300),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(blocked, "allValues ran").toBe(true);
      expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
      expect(res.kind === "failed" && res.detail === "adapter_internal_error", detailOf(res)).toBe(false);
      expect(counts.count, "0 count").toBe(0);
      expect(counts.completion, "0 completion").toBe(0);
      expect(counts.bytes, "0 bytes").toBe(0);
    } finally {
      await rt.dispose();
    }
  }, 20_000);

  it("(d) provider failure is recorded, telemetry end() crosses the host deadline, clock returns a stale pre-deadline timestamp -> aborted(turn_timeout)", async () => {
    const counts = { count: 0, completion: 0, bytes: 0 };
    let turnEnded = false;
    const clock: MonotonicClock = {
      now: () => {
        if (turnEnded) return FROZEN;
        return FROZEN;
      },
    };
    const secrets: SecretProvider = { get: () => undefined, allValues: () => [] };
    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r48-01-telemetry.local",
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
        counts.bytes += 32;
        throw new Error("r48_provider_fail");
      },
      stream: async () => {
        counts.completion += 1;
        counts.bytes += 64;
        throw new Error("r48_provider_stream");
      },
    };
    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 1,
      telemetry: {
        startSpan(name: string) {
          return {
            setAttr() {},
            recordError() {},
            end() {
              if (name === "reasoning.turn") {
                busyWaitMs(4_500);
                turnEnded = true;
              }
            },
          };
        },
        counter() {
          return { inc() {} };
        },
        histogram() {
          return { observe() {} };
        },
        async flush() {},
      },
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("481E", 4_000),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(counts.count, "provider failure was recorded").toBeGreaterThan(0);
      expect(turnEnded, "turn span ended").toBe(true);
      expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
      expect(res.kind === "failed" && res.detail === "adapter_internal_error", detailOf(res)).toBe(false);
    } finally {
      await rt.dispose();
    }
  }, 20_000);

  it("(e) provider failure is recorded, then the post-telemetry clock.now() blocks past the host deadline and throws -> aborted(turn_timeout)", async () => {
    const counts = { count: 0, completion: 0, bytes: 0 };
    let armClock = false;
    let clockThrew = false;
    const clock: MonotonicClock = {
      now: () => {
        if (armClock && !clockThrew) {
          armClock = false;
          clockThrew = true;
          busyWaitMs(4_500);
          throw new Error("r48_post_telemetry_clock");
        }
        return FROZEN;
      },
    };
    const secrets: SecretProvider = { get: () => undefined, allValues: () => [] };
    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r48-01-telemetry-throw.local",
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
        counts.bytes += 32;
        throw new Error("r48_provider_fail");
      },
      stream: async () => {
        counts.completion += 1;
        counts.bytes += 64;
        throw new Error("r48_provider_stream");
      },
    };
    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 1,
      telemetry: {
        startSpan(name: string) {
          return {
            setAttr() {},
            recordError() {},
            end() {
              if (name === "reasoning.turn") armClock = true;
            },
          };
        },
        counter() {
          return { inc() {} };
        },
        histogram() {
          return { observe() {} };
        },
        async flush() {},
      },
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("481F", 4_000),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(counts.count, "provider failure was recorded").toBeGreaterThan(0);
      expect(clockThrew, "post-telemetry clock threw").toBe(true);
      expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
      expect(res.kind === "failed" && res.detail === "adapter_internal_error", detailOf(res)).toBe(false);
    } finally {
      await rt.dispose();
    }
  }, 20_000);
});
