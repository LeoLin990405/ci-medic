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

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Error.stackTraceLimit = 10;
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
    deadline_ms: 3_000,
  };
}

function detailOf(res: TurnResult): string {
  if (res.kind === "failed") return `${res.failure}/${res.detail}`;
  if (res.kind === "aborted") return res.abort_reason;
  return "";
}

function inWrapper(stack: string): boolean {
  return stack.includes("request-wrapper.ts") || stack.includes("request-wrapper.js");
}

describe("R53-04: count preparation is an outbound-send preparation phase", () => {
  it("pre-send clock throw inside count prep with the 1s reserve consumed is aborted(turn_timeout) with 0 sends", async () => {
    vi.stubEnv("NODE_ENV", "test");
    Error.stackTraceLimit = 50;
    let countCalls = 0;
    let streamCalls = 0;
    let wrapperGuardCalls = 0;
    let armed = false;
    let armedReads = 0;
    let clockThrew = false;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        if (inWrapper(new Error().stack ?? "")) {
          wrapperGuardCalls += 1;
          // guardPayloadBeforeCount calls allValues once via collectActiveSecrets: call #1 is
          // the initial pre-count guard, call #2 is the count-loop guard. Arm right after the
          // count guard so the next wrapper clock reads are the count pre-send breaker/deadline gates.
          if (wrapperGuardCalls >= 2) armed = true;
        }
        return [];
      },
    };
    const clock: MonotonicClock = {
      now: () => {
        const stack = new Error().stack ?? "";
        if (inWrapper(stack) && armed) {
          armedReads += 1;
          if (armedReads === 1) {
            // Tighten the host deadline to ~500ms left: past the 1s first-send reserve,
            // but the absolute turn deadline has NOT been crossed yet.
            return performance.now() + 2_500;
          }
          clockThrew = true;
          throw new Error("r53_count_prep_clock_fault");
        }
        return performance.now();
      },
    };
    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r53-04-countprep.local",
      model: "claude-test",
      maxOutputTokens: 2048,
      marginPct: 0,
      marginAbs: 512,
      guardTokens: 0,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 30000,
      requiresApiKey: false,
      countInputTokens: async () => {
        countCalls += 1;
        return { ok: true, input_tokens: 40 };
      },
      stream: async () => {
        streamCalls += 1;
        return { ok: false, error_kind: "aborted" };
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
      max_attempts: 4,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("5341"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(clockThrew, "the injected clock must actually have thrown inside count prep").toBe(true);
      expect(countCalls, "0 count sends").toBe(0);
      expect(streamCalls, "0 completion sends").toBe(0);
      expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("turn_timeout");
        expect(res.usage.input_tokens).toBe(0);
        expect(res.usage.output_tokens).toBe(0);
      }
    } finally {
      await rt.dispose();
    }
  });
});

async function runTerminal4xx(input: {
  suffix: string;
  errorKind: "http_auth" | "http_other_4xx";
  status: number;
}): Promise<void> {
  vi.stubEnv("NODE_ENV", "test");
  Error.stackTraceLimit = 50;
  let streamCalls = 0;
  let armBreakerThrow = false;
  const clock: MonotonicClock = {
    now: () => {
      const stack = new Error().stack ?? "";
      if (armBreakerThrow && inWrapper(stack)) {
        throw new Error("r53_breaker_clock_fault");
      }
      return performance.now();
    },
  };
  const provider: LLMProvider = {
    providerId: "anthropic",
    hostKey: "r53-04-terminal.local",
    model: "claude-test",
    maxOutputTokens: 2048,
    marginPct: 0,
    marginAbs: 512,
    guardTokens: 0,
    countTimeoutMs: 5000,
    attemptTimeoutMs: 30000,
    requiresApiKey: false,
    countInputTokens: async () => ({ ok: true, input_tokens: 40 }),
    stream: async () => {
      streamCalls += 1;
      armBreakerThrow = true;
      return {
        ok: false,
        error_kind: input.errorKind,
        http_status: input.status,
        usage: { input_tokens: 40, output_tokens: 7 },
      };
    },
  };
  const rt = AgentRuntimeFactory.create("pi", {
    provider,
    goalView: makeGoalView(),
    breakers: new BreakerRegistry(clock),
    clock,
    secrets: { get: () => undefined, allValues: () => [] } satisfies SecretProvider,
    logger: makeLogger(),
    max_steps: 1,
    max_attempts: 4,
  });
  await rt.start();
  try {
    const res = await rt.runtime.runTurn({
      ...makeTurnReq(input.suffix),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(streamCalls, "0 follow-up provider requests").toBe(1);
    expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("failed");
    if (res.kind === "failed") {
      expect(res.failure).toBe("llm_unavailable");
      expect(res.detail).toBe("adapter_internal_error");
      expect(res.usage.input_tokens).toBe(40);
      expect(res.usage.output_tokens).toBe(7);
    }
  } finally {
    await rt.dispose();
  }
}

describe("R53-04: settled terminal 4xx plus post-settlement clock throw stays adapter_internal_error", () => {
  it("HTTP 401 with ~3s left settles (40, 7) as stopped internal_error and does not open a retry", async () => {
    await runTerminal4xx({ suffix: "5342", errorKind: "http_auth", status: 401 });
  });

  it("HTTP 400 with ~3s left settles (40, 7) as stopped internal_error and does not open a retry", async () => {
    await runTerminal4xx({ suffix: "5343", errorKind: "http_other_4xx", status: 400 });
  });
});