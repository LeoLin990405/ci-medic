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
        state: "classify",
        objective: "fix test",
        allowed_scope: ["classify", "stop"],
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

function makeTurnReq(turnSuffix: string): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user: "ordinary prompt",
  };
  return {
    goal_id: GOAL_A,
    turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${turnSuffix}`,
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["classify", "stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 30_000,
  };
}

async function flushMicrotasksAndTimer(): Promise<void> {
  await new Promise<void>((r) => setTimeout(r, 25));
}

describe("R24-01 (A1 #1 & A2 #1): zero unhandledRejection from step cleanup on sync/async backoff failures and post-kill rejections", () => {
  it("contains synchronous clock.sleep() throw after 503 count backoff as adapter_internal_error with 0 unhandledRejections", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    const provider: LLMProvider = {
      providerId: "openai",
      hostKey: "r24-01-backoff.local",
      model: "gpt-test",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 30000,
      requiresApiKey: false,
      countInputTokens: async () => ({ ok: false, error_kind: "http_5xx", http_status: 503 }),
      stream: async () => {
        throw new Error("stream must not be called when count fails");
      },
    };

    const throwingSleepClock: MonotonicClock = {
      now: () => 50_000,
      sleep: () => {
        throw new Error("synthetic clock.sleep sync boom");
      },
    };

    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(throwingSleepClock),
      clock: throwingSleepClock,
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    await rt.start();

    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("41A1"),
        signal: new AbortController().signal,
      });
      await flushMicrotasksAndTimer();

      expect(res).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "adapter_internal_error",
        invalid_args_preview: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      expect(unhandled).toEqual([]);
    } finally {
      await rt.dispose();
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("produces 0 unhandledRejections when step backoff rejects after kill OR rejects asynchronously on 503 stream/count retry", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      // Subcase A: kill fires and stepExecutor rejects during post-kill backoff cleanup
      {
        const ac = new AbortController();
        const provider: LLMProvider = {
          providerId: "openai",
          hostKey: "r24-01-postkill.local",
          model: "gpt-test",
          maxOutputTokens: 2048,
          marginPct: 10,
          marginAbs: 512,
          guardTokens: 2048,
          countTimeoutMs: 5000,
          attemptTimeoutMs: 30000,
          requiresApiKey: false,
          countInputTokens: async () => ({ ok: false, error_kind: "http_5xx", http_status: 503 }),
          stream: async () => ({ ok: false, error_kind: "aborted" }),
        };
        const killAndThrowClock: MonotonicClock = {
          now: () => 50_000,
          sleep: () => {
            ac.abort("kill");
            throw new Error("synthetic post-kill backoff throw");
          },
        };
        const rt = AgentRuntimeFactory.create("pi", {
          provider,
          goalView: makeGoalView(),
          breakers: new BreakerRegistry(killAndThrowClock),
          clock: killAndThrowClock,
          secrets: { get: () => undefined, allValues: () => [] },
          logger: makeLogger(),
        });
        await rt.start();
        try {
          const res = await rt.runtime.runTurn({
            ...makeTurnReq("41B1"),
            signal: ac.signal,
          });
          await flushMicrotasksAndTimer();
          expect(res).toEqual({
            kind: "aborted",
            abort_reason: "kill",
            usage: { input_tokens: 0, output_tokens: 0 },
          });
        } finally {
          await rt.dispose();
        }
      }

      // Subcase B: async rejection from clock.sleep() during stream 503 retry must fail closed
      // with adapter_internal_error (not silently retry immediately) and 0 unhandledRejections.
      {
        let streamCalls = 0;
        const provider: LLMProvider = {
          providerId: "openai",
          hostKey: "r24-01-stream503.local",
          model: "gpt-test",
          maxOutputTokens: 2048,
          marginPct: 10,
          marginAbs: 512,
          guardTokens: 2048,
          countTimeoutMs: 5000,
          attemptTimeoutMs: 30000,
          requiresApiKey: false,
          countInputTokens: async () => ({ ok: true, input_tokens: 45 }),
          stream: async () => {
            streamCalls += 1;
            return { ok: false, error_kind: "http_5xx", http_status: 503 };
          },
        };
        const asyncRejectSleepClock: MonotonicClock = {
          now: () => 50_000,
          sleep: () => Promise.reject(new Error("synthetic async sleep rejection")),
        };
        const rt = AgentRuntimeFactory.create("pi", {
          provider,
          goalView: makeGoalView(),
          breakers: new BreakerRegistry(asyncRejectSleepClock),
          clock: asyncRejectSleepClock,
          secrets: { get: () => undefined, allValues: () => [] },
          logger: makeLogger(),
        });
        await rt.start();
        try {
          const res = await rt.runtime.runTurn({
            ...makeTurnReq("41B2"),
            signal: new AbortController().signal,
          });
          await flushMicrotasksAndTimer();
          expect(streamCalls).toBe(1);
          expect(res).toEqual({
            kind: "failed",
            failure: "llm_unavailable",
            detail: "adapter_internal_error",
            invalid_args_preview: null,
            usage: { input_tokens: 557, output_tokens: 0 },
          });
        } finally {
          await rt.dispose();
        }
      }

      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
