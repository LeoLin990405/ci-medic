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

function makeTurnReq(turnSuffix: string, deadlineMs = 10_000): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user: "ordinary prompt",
  };
  return {
    goal_id: GOAL_A,
    turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${turnSuffix}`,
    phase: "dispatch",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: deadlineMs,
  };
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
        objective: "inspect",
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
      return { source: "ci_log", lines: ["ok"] };
    },
    async readEvent() {
      return null;
    },
    async listEvents() {
      return [];
    },
  };
}

function makeStopOnlyProvider(): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r30-01-final-verify.local",
    model: "claude-test",
    maxOutputTokens: 2048,
    marginPct: 10,
    marginAbs: 512,
    guardTokens: 2048,
    countTimeoutMs: 5000,
    attemptTimeoutMs: 30000,
    requiresApiKey: false,
    countInputTokens: async () => ({ ok: true, input_tokens: 50 }),
    stream: async () => ({
      ok: true,
      text: "",
      tool_calls: [
        {
          id: "tc_stop",
          name: "stop",
          raw_arguments: { reason_code: "bad_input", summary: "done" },
        },
      ],
      usage: { input_tokens: 50, output_tokens: 20 },
      usage_present: true,
      stop_reason: "tool_use",
    }),
  };
}

function secretsHangingOnFinalFlag(): { secrets: SecretProvider; armHang: () => void } {
  let hangOnFinal = false;
  const secrets: SecretProvider = {
    get: () => undefined,
    allValues: () => {
      if (hangOnFinal) return new Promise<string[]>(() => {});
      return ["INIT_SECRET_R30_01"];
    },
  };
  return {
    secrets,
    armHang: () => {
      hangOnFinal = true;
    },
  };
}

describe("R30-01 (A1 #1 + A2 #1): keep deadline, caller abort, dispose abortTurn, and turn_id lock alive across final pre-delivery SecretProvider.allValues()", () => {
  it("(a) caller kill resolves promptly with aborted(killed) while final allValues() hangs", async () => {
    const { secrets, armHang } = secretsHangingOnFinalFlag();
    const clock: MonotonicClock = { now: () => performance.now() };
    const provider = makeStopOnlyProvider();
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
  const ac = new AbortController();
  try {
      const runPromise = rt.runtime.runTurn({
        ...makeTurnReq("01A"),
        signal: ac.signal,
        onEvent: async (ev) => {
          if (ev.kind === "tool_returned" && ev.tool === "stop") armHang();
        },
      });
      await new Promise((r) => setTimeout(r, 30));
      ac.abort("kill");
      const t0 = performance.now();
      const res = await Promise.race([
        runPromise,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 2000)),
      ]);
      const ms = performance.now() - t0;
      expect(ms).toBeLessThan(1500);
      expect(res.kind).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("kill");
    } finally {
      await rt.dispose();
    }
  });

  it("(b) turn deadline resolves promptly with aborted(turn_timeout) while final allValues() hangs", async () => {
    const { secrets, armHang } = secretsHangingOnFinalFlag();
    let now = 0;
    const clock: MonotonicClock = { now: () => now };
    const provider = makeStopOnlyProvider();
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
      const runPromise = rt.runtime.runTurn({
        ...makeTurnReq("01B", 1500),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          if (ev.kind === "tool_returned" && ev.tool === "stop") {
            armHang();
            now = 500;
          }
        },
      });
      const t0 = performance.now();
      const res = await Promise.race([
        runPromise,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 2000)),
      ]);
      const ms = performance.now() - t0;
      expect(ms).toBeLessThan(2500);
      expect(res.kind).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
    } finally {
      await rt.dispose();
    }
  });

  it("(c) runtime.dispose() resolves promptly with aborted(shutdown) while final allValues() hangs", async () => {
    const { secrets, armHang } = secretsHangingOnFinalFlag();
    const clock: MonotonicClock = { now: () => performance.now() };
    const provider = makeStopOnlyProvider();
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
      const runPromise = rt.runtime.runTurn({
        ...makeTurnReq("01C"),
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          if (ev.kind === "tool_returned" && ev.tool === "stop") armHang();
        },
      });
      await new Promise((r) => setTimeout(r, 30));
      const t0 = performance.now();
      await rt.dispose();
      const res = await Promise.race([
        runPromise,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 2000)),
      ]);
      const ms = performance.now() - t0;
      expect(ms).toBeLessThan(1500);
      expect(res.kind).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("shutdown");
    } finally {
      await rt.dispose();
    }
  });

  it("(d) concurrent same turn_id re-entry fails closed with 0 provider requests while first turn final allValues() hangs", async () => {
    const { secrets, armHang } = secretsHangingOnFinalFlag();
    const clock: MonotonicClock = { now: () => performance.now() };
    let providerCalls = 0;
    const base = makeStopOnlyProvider();
    const provider: LLMProvider = {
      ...base,
      stream: async (...args) => {
        providerCalls += 1;
        return base.stream!(...args);
      },
      countInputTokens: async (...args) => {
        providerCalls += 1;
        return base.countInputTokens!(...args);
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
    });
    await rt.start();
    const turn = makeTurnReq("01D");
    try {
      const first = rt.runtime.runTurn({
        ...turn,
        signal: new AbortController().signal,
        onEvent: async (ev) => {
          if (ev.kind === "tool_returned" && ev.tool === "stop") armHang();
        },
      });
      await new Promise((r) => setTimeout(r, 40));
      const callsBefore = providerCalls;
      const second = await rt.runtime.runTurn({
        ...turn,
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(providerCalls).toBe(callsBefore);
      expect(second.kind).toBe("aborted");
      first.catch(() => {});
      await rt.dispose();
    } finally {
      await rt.dispose();
    }
  });
});