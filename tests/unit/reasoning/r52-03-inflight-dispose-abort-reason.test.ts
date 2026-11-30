import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  type BuiltContext,
  type GoalView,
  type LLMCallOptions,
  type LLMProvider,
  type Logger,
  type SecretProvider,
  type TurnEvent,
  type TurnIndexReader,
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
        budget: {
          max_tokens: 100000,
          max_agent_turns: 10,
          max_worker_runs: 5,
          max_wall_clock_s: 600,
        },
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

function makeTurnIndex(): TurnIndexReader {
  return {
    async targetOf() {
      return { origin: "fixture", fixture: "fix-math", scenario: "s1" };
    },
    async countTurnsStartedBefore() {
      return 0;
    },
  };
}

function makeTurnReq(suffix: string, phase: TurnRequest["phase"]): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return {
    goal_id: GOAL_A,
    turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`,
    phase,
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: phase === "classify" ? ["classify", "stop"] : ["stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 20_000,
  };
}

function detailOf(res: TurnResult): string {
  if (res.kind === "failed") return res.detail;
  if (res.kind === "aborted") return res.abort_reason;
  if (res.kind === "decision") return "decision";
  return "";
}

function signalOf(opts: LLMCallOptions | AbortSignal): AbortSignal | undefined {
  if (opts instanceof AbortSignal) return opts;
  return opts.signal;
}

function hangingProvider(kind: "pi" | "scripted"): {
  provider: LLMProvider;
  entered: Promise<void>;
  callsAfterAbort: () => number;
  markAborted: () => void;
} {
  let resolveEntered: () => void = () => {};
  const entered = new Promise<void>((resolve) => {
    resolveEntered = resolve;
  });
  let aborted = false;
  let after = 0;
  const note = (): void => {
    if (aborted) after += 1;
  };
  const wait = async (opts: LLMCallOptions | AbortSignal): Promise<void> => {
    const signal = signalOf(opts);
    if (signal === undefined) return;
    await new Promise<void>((resolve) => {
      if (signal.aborted) {
        resolve();
        return;
      }
      signal.addEventListener("abort", () => resolve(), { once: true });
    });
  };
  const provider: LLMProvider = {
    providerId: kind === "scripted" ? "scripted" : "anthropic",
    hostKey: "r52-03-inflight.local",
    model: kind === "scripted" ? "scripted-test" : "claude-test",
    maxOutputTokens: 2048,
    marginPct: 0,
    marginAbs: 512,
    guardTokens: 0,
    countTimeoutMs: 5000,
    attemptTimeoutMs: 30000,
    requiresApiKey: false,
    countInputTokens: async (_payload, opts) => {
      note();
      resolveEntered();
      await wait(opts);
      return { ok: true, input_tokens: 10 };
    },
    stream: async (_payload, opts) => {
      note();
      resolveEntered();
      await wait(opts);
      return { ok: false, error_kind: "aborted" };
    },
  };
  return {
    provider,
    entered,
    callsAfterAbort: () => after,
    markAborted: () => {
      aborted = true;
    },
  };
}

async function raceTurn(pending: Promise<TurnResult>): Promise<TurnResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pending,
      new Promise<TurnResult>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("in-flight turn did not settle")), 1_000);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function runInFlight(input: {
  kind: "pi" | "scripted";
  suffix: string;
  reason: "kill" | "turn_timeout";
}): Promise<void> {
  vi.stubEnv("NODE_ENV", "test");
  const hang = hangingProvider(input.kind);
  const eventsAfter: TurnEvent[] = [];
  let abortStarted = false;
  const base = AgentRuntimeFactory.exampleConfig(input.kind) as Record<string, unknown>;
  const rt = AgentRuntimeFactory.create(input.kind, {
    ...base,
    ...(input.kind === "scripted" ? { turnIndex: makeTurnIndex() } : {}),
    provider: hang.provider,
    goalView: makeGoalView(),
    breakers: new BreakerRegistry(),
    secrets: { get: () => undefined, allValues: () => [] } satisfies SecretProvider,
    logger: makeLogger(),
    max_steps: 1,
  });
  await rt.start();
  const ac = new AbortController();
  ac.signal.addEventListener(
    "abort",
    () => {
      hang.markAborted();
      abortStarted = true;
      void rt.dispose();
    },
    { once: true },
  );
  const pending = rt.runtime.runTurn({
    ...makeTurnReq(input.suffix, input.kind === "scripted" ? "classify" : "dispatch"),
    signal: ac.signal,
    onEvent: async (ev) => {
      if (abortStarted) eventsAfter.push(ev);
    },
  });
  let enterTimer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      hang.entered,
      new Promise<void>((_resolve, reject) => {
        enterTimer = setTimeout(() => reject(new Error("provider call did not start")), 1_000);
        enterTimer.unref?.();
      }),
    ]);
    ac.abort(input.reason);
    const res = await raceTurn(pending);
    expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("aborted");
    if (res.kind === "aborted") {
      expect(res.abort_reason).toBe(input.reason);
    }
    expect(res.kind === "decision", "in-flight dispose must not deliver a Decision").toBe(false);
    expect(eventsAfter, "0 events after the abort listener").toEqual([]);
    expect(hang.callsAfterAbort(), "0 provider calls after abort").toBe(0);
  } finally {
    if (enterTimer !== undefined) clearTimeout(enterTimer);
    await rt.dispose();
  }
}

describe("R52-03: in-flight dispose reads req.signal before latching shutdown", () => {
  it("Pi: first abort listener calls dispose on kill", async () => {
    await runInFlight({ kind: "pi", suffix: "5231", reason: "kill" });
  });

  it("Pi: first abort listener calls dispose on turn_timeout", async () => {
    await runInFlight({ kind: "pi", suffix: "5232", reason: "turn_timeout" });
  });

  it("Scripted: first abort listener calls dispose on kill and the mock provider is wired", async () => {
    await runInFlight({ kind: "scripted", suffix: "5233", reason: "kill" });
  });

  it("Scripted: first abort listener calls dispose on turn_timeout and the mock provider is wired", async () => {
    await runInFlight({ kind: "scripted", suffix: "5234", reason: "turn_timeout" });
  });
});
