import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  type BuiltContext,
  type GoalView,
  type Logger,
  type MonotonicClock,
  type SecretProvider,
  type TurnRequest,
  type TurnResult,
} from "../../../src/reasoning/index.js";
import { attachScriptedObserver } from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
// Outer host budget stays long. A Scripted sample tightens the effective deadline to 1,400ms.
// The inner Pi's first clock read then blocks and returns that same stale timestamp.
const HOST_BUDGET_MS = 20_000;
const TIGHT_REMAINING_MS = 1_400;
const CLOCK_START = 50_000;
const TIGHT = CLOCK_START + HOST_BUDGET_MS - TIGHT_REMAINING_MS;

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
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["classify", "stop"],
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

function inInnerPi(stack: string): boolean {
  return stack.includes("adapters/pi/runtime.ts") || stack.includes("adapters/pi/runtime.js");
}

function clockForInnerBlock(blockMs: number): MonotonicClock {
  let samples = 0;
  let blocked = false;
  return {
    now: () => {
      const stack = new Error().stack ?? "";
      if (inInnerPi(stack)) {
        if (!blocked) {
          blocked = true;
          busyWaitMs(blockMs);
        }
        return TIGHT;
      }
      samples += 1;
      if (samples === 1) return CLOCK_START;
      return TIGHT;
    },
  };
}

async function runHandoff(suffix: string, blockMs: number): Promise<void> {
  vi.stubEnv("NODE_ENV", "test");
  const counts = { count: 0, completion: 0, events: 0 };
  const clock = clockForInnerBlock(blockMs);
  const secrets: SecretProvider = {
    get: () => undefined,
    allValues: () => [],
    getVersion: () => 1,
    snapshotSync: () => ({ values: [], get: () => undefined }),
  };
  const rt = AgentRuntimeFactory.create("scripted", {
    script: {
      script_version: 1,
      phases: {
        classify: [
          { steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }] }] },
        ],
      },
    },
    turnIndex: {
      async targetOf() {
        return { origin: "fixture", fixture: "fix-math", scenario: "s1" };
      },
      async countTurnsStartedBefore() {
        return 0;
      },
    },
    goalView: makeGoalView(),
    breakers: new BreakerRegistry(clock),
    secrets,
    logger: makeLogger(),
    clock,
    max_steps: 1,
  });
  await rt.start();
  attachScriptedObserver(rt.runtime, {
    onCount() {
      counts.count += 1;
    },
    onStream() {
      counts.completion += 1;
    },
  });
  try {
    const res = await rt.runtime.runTurn({
      ...makeTurnReq(suffix),
      signal: new AbortController().signal,
      onEvent: async () => {
        counts.events += 1;
      },
    });
    expect(counts.count, `kind=${res.kind} detail=${detailOf(res)} count`).toBe(0);
    expect(counts.completion, "0 completion").toBe(0);
    expect(counts.events, "0 onEvent").toBe(0);
    expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).not.toBe("decision");
    expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("aborted");
    if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
  } finally {
    await rt.dispose();
  }
}

describe("R49-01 (A1 #1 + A2 #2): Scripted hands the tightened effective deadline to inner Pi", () => {
  it("(a) inner first clock blocks 650ms after a 1,400ms handoff and leaves < 1s -> aborted(turn_timeout), 0 count, 0 completion, 0 onEvent, 0 Decision", async () => {
    await runHandoff("491A", 650);
  }, 20_000);

  it("(b) inner first clock blocks 1,600ms after a 1,400ms handoff and the deadline is already crossed -> aborted(turn_timeout), 0 count, 0 completion, 0 onEvent, 0 Decision", async () => {
    await runHandoff("491B", 1_600);
  }, 20_000);
});
