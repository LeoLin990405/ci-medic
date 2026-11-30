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

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
// Host budget stays long. Sample 2 leaves 80ms. After targetOf() returns, the next
// clock.now() blocks 140ms, past that tightened deadline.
const HOST_BUDGET_MS = 10_000;
const REMAINING_MS = 80;
const BLOCK_MS = 140;
const CLOCK_START = 50_000;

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

type AfterBlock = "stale" | "throw" | "nan";

function clockAfterTarget(after: AfterBlock, targetDone: { current: boolean }): MonotonicClock {
  let samples = 0;
  let blocked = false;
  const tightened = CLOCK_START + HOST_BUDGET_MS - REMAINING_MS;
  return {
    now: () => {
      if (targetDone.current && !blocked) {
        blocked = true;
        busyWaitMs(BLOCK_MS);
        if (after === "throw") throw new Error("r48_scripted_clock");
        if (after === "nan") return Number.NaN;
        return tightened;
      }
      samples += 1;
      if (samples === 1) return CLOCK_START;
      return tightened;
    },
  };
}

async function runCase(suffix: string, after: AfterBlock): Promise<void> {
  vi.stubEnv("NODE_ENV", "test");
  const targetDone = { current: false };
  let indexCalls = 0;
  const clock = clockAfterTarget(after, targetDone);
  const secrets: SecretProvider = {
    get: () => undefined,
    allValues: () => [],
    getVersion: () => 1,
    snapshotSync: () => ({ values: [], get: () => undefined }),
  };
  const rt = AgentRuntimeFactory.create("scripted", {
    trusted_lock: { async listTrustedScenarios() { return []; } },
    turnIndex: {
      async targetOf() {
        targetDone.current = true;
        return { origin: "fixture", fixture: "fix-math", scenario: "s1" };
      },
      async countTurnsStartedBefore() {
        indexCalls += 1;
        return 0;
      },
    },
    goalView: makeGoalView(),
    breakers: new BreakerRegistry(clock),
    secrets,
    logger: makeLogger(),
    clock,
  });
  await rt.start();
  try {
    const res = await rt.runtime.runTurn({
      ...makeTurnReq(suffix),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(targetDone.current, "targetOf() completed").toBe(true);
    expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("aborted");
    if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
    expect(indexCalls, "0 countTurnsStartedBefore").toBe(0);
    expect(res.kind === "failed" && res.detail === "adapter_internal_error", detailOf(res)).toBe(false);
    expect(res.kind === "failed" && res.detail === "script_exhausted", detailOf(res)).toBe(false);
  } finally {
    await rt.dispose();
  }
}

describe("R48-03 (A1 #2 + A2 #3): a tightened Scripted deadline is never extended by a later clock.now()", () => {
  it("(a) sample leaves 80ms, targetOf() returns, next clock.now() blocks 140ms and returns the same timestamp -> aborted(turn_timeout), 0 index queries", async () => {
    await runCase("483A", "stale");
  }, 15_000);

  it("(b) sample leaves 80ms, targetOf() returns, next clock.now() blocks 140ms and throws -> aborted(turn_timeout), 0 index queries", async () => {
    await runCase("483B", "throw");
  }, 15_000);

  it("(c) sample leaves 80ms, targetOf() returns, next clock.now() blocks 140ms and returns NaN -> aborted(turn_timeout), 0 index queries", async () => {
    await runCase("483C", "nan");
  }, 15_000);
});
