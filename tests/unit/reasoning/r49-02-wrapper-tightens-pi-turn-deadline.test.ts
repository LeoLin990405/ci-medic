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
  type Span,
  type Telemetry,
  type TurnRequest,
  type TurnResult,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
// Pi's own samples keep a long host budget. The wrapper's first sample projects only 1,400ms.
// The count span's synchronous start then blocks 1,600ms and the clock stays stale.
const HOST_BUDGET_MS = 20_000;
const WRAPPER_REMAINING_MS = 1_400;
const SPAN_BLOCK_MS = 1_600;
const CLOCK_START = 60_000;
const WRAPPER_SAMPLE = CLOCK_START + HOST_BUDGET_MS - WRAPPER_REMAINING_MS;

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
    deadline_ms: HOST_BUDGET_MS,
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

function inWrapper(stack: string): boolean {
  return stack.includes("request-wrapper.ts") || stack.includes("request-wrapper.js");
}

describe("R49-02 (A1 #2): a wrapper deadline sample tightens Pi's turn deadline and timer", () => {
  it("(a) wrapper sample leaves 1,400ms, count span start blocks 1,600ms, stale clock -> aborted(turn_timeout), 0 count, 0 completion, 0 onEvent, 0 Decision", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const counts = { count: 0, completion: 0, events: 0 };
    let spanBlocked = false;
    const clock: MonotonicClock = {
      now: () => {
        const stack = new Error().stack ?? "";
        if (inWrapper(stack)) return WRAPPER_SAMPLE;
        return CLOCK_START;
      },
    };
    const telemetry: Telemetry = {
      startSpan(name: string): Span {
        if (name === "reasoning.count_tokens" && !spanBlocked) {
          spanBlocked = true;
          busyWaitMs(SPAN_BLOCK_MS);
        }
        return {
          setAttr() {},
          recordError() {},
          end() {},
        };
      },
      counter() {
        return { inc() {} };
      },
      histogram() {
        return { observe() {} };
      },
      async flush() {},
    };
    const provider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "r49-02-deadline.local",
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
    const secrets: SecretProvider = { get: () => undefined, allValues: () => [] };
    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
      telemetry,
      max_steps: 1,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("492A"),
        signal: new AbortController().signal,
        onEvent: async () => {
          counts.events += 1;
        },
      });
      expect(spanBlocked, "count span start ran").toBe(true);
      expect(counts.count, `kind=${res.kind} detail=${detailOf(res)} count`).toBe(0);
      expect(counts.completion, "0 completion").toBe(0);
      expect(counts.events, "0 onEvent").toBe(0);
      expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).not.toBe("decision");
      expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
    } finally {
      await rt.dispose();
    }
  }, 20_000);
});
