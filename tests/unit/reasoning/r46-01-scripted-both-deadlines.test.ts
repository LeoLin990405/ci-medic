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
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
// (a)(b): a short host budget stands in for the 8s turn. The first injected sample eats most of it.
const TURN_BUDGET_MS = 400;
const FIRST_SAMPLE_MS = 300;
// Fix returns inside the original budget. The bug arms a fresh full budget after the sample (~700ms).
const ORIGINAL_BUDGET_LIMIT_MS = 520;
// (c): last injected sample leaves 50ms, then the post-sample sync read burns 100ms.
// The absolute host budget stays far above that 100ms, so only the post-sample injected deadline fires.
const LONG_BUDGET_MS = 10_000;
const REMAINING_MS = 50;
const POST_SAMPLE_SYNC_MS = 100;
const CLOCK_START = 40_000;
// Outer-frame allValues() on this classify turn: call 6 is the last sync read BEFORE the final
// injected clock sample. Call 7 is the first read AFTER that sample.
const PRE_SAMPLE_ALLVALUES = 6;
const POST_SAMPLE_ALLVALUES = 7;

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
    async readPointer() { return null; },
    async readEvent() { return null; },
    async listEvents() { return []; },
  };
}
function makeTurnReq(suffix: string, deadlineMs: number): TurnRequest {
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
    deadline_ms: deadlineMs,
  };
}
function busyWaitMs(ms: number): void {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}
function outerScriptedFrame(): boolean {
  const stack = new Error().stack ?? "";
  return stack.includes("adapters/pi/scripted.ts") && !stack.includes("adapters/pi/runtime.ts");
}
function cleanSnapshot(): { values: string[]; get: () => undefined } {
  return { values: [], get: () => undefined };
}
function hangUntilAbort(signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve();
      return;
    }
    const timer = setTimeout(resolve, 30_000);
    signal.addEventListener("abort", () => {
      clearTimeout(timer);
      resolve();
    }, { once: true });
  });
}

type SettledUsage = { input_tokens: number; output_tokens: number };

function makeScripted(
  secrets: SecretProvider,
  clock: MonotonicClock,
  opts?: {
    // An inline script skips targetOf(). Pass a turnIndex and no script to hang that lookup.
    script?: boolean;
    turnIndex?: {
      targetOf: (goalId: string, signal: AbortSignal) => Promise<{ origin: "fixture"; fixture: string; scenario: string }>;
      countTurnsStartedBefore: () => Promise<number>;
    };
  },
) {
  const useScript = opts?.script !== false;
  return AgentRuntimeFactory.create("scripted", {
    ...(useScript
      ? {
          script: {
            script_version: 1,
            phases: {
              classify: [{ steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }] }] }],
            },
          },
        }
      : { trusted_lock: { async listTrustedScenarios() { return []; } } }),
    turnIndex: opts?.turnIndex ?? {
      async targetOf() { return { origin: "fixture", fixture: "fix-math", scenario: "s1" }; },
      async countTurnsStartedBefore() { return 0; },
    },
    goalView: makeGoalView(),
    breakers: new BreakerRegistry(clock),
    secrets,
    logger: makeLogger(),
    clock,
  });
}

async function calibrateUsage(): Promise<SettledUsage> {
  const clock: MonotonicClock = { now: () => CLOCK_START };
  const secrets: SecretProvider = {
    get: () => undefined,
    allValues: () => [],
    getVersion: () => 1,
    snapshotSync: () => cleanSnapshot(),
  };
  const rt = makeScripted(secrets, clock);
  await rt.start();
  try {
    const res = await rt.runtime.runTurn({
      ...makeTurnReq("461U", LONG_BUDGET_MS),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(res.kind, `calibration kind=${res.kind}`).toBe("decision");
    return res.usage;
  } finally {
    await rt.dispose();
  }
}

describe("R46-01 (A2 #1 + A1 #1): host deadline is armed before the first sample and both deadlines bind the final sync read", () => {
  it("(a) first clock.now() eats most of the budget, then targetOf() hangs -> aborted(turn_timeout) inside the original budget, 0 request/onEvent", async () => {
    vi.stubEnv("NODE_ENV", "test");
    let samples = 0;
    let onEventCalls = 0;
    let laterLookups = 0;
    const clock: MonotonicClock = {
      now: () => {
        samples += 1;
        if (samples === 1) busyWaitMs(FIRST_SAMPLE_MS);
        return 0;
      },
    };
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => [],
      getVersion: () => 1,
      snapshotSync: () => cleanSnapshot(),
    };
    const rt = makeScripted(secrets, clock, {
      script: false,
      turnIndex: {
        async targetOf(_goalId, signal) {
          await hangUntilAbort(signal);
          return { origin: "fixture", fixture: "fix-math", scenario: "s1" };
        },
        async countTurnsStartedBefore() {
          laterLookups += 1;
          return 0;
        },
      },
    });
    await rt.start();
    const started = performance.now();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("461A", TURN_BUDGET_MS),
        signal: new AbortController().signal,
        onEvent: async () => { onEventCalls += 1; },
      });
      const elapsed = performance.now() - started;
      expect(samples, "the first sample ran").toBeGreaterThan(0);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""} elapsed=${elapsed}`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
      expect(onEventCalls, "no onEvent after the hung lookup").toBe(0);
      expect(laterLookups, "no request/lookup after targetOf").toBe(0);
      expect(elapsed, `elapsed=${elapsed} exceeded the original ${TURN_BUDGET_MS}ms budget`).toBeLessThan(ORIGINAL_BUDGET_LIMIT_MS);
    } finally {
      await rt.dispose();
    }
  }, 15_000);

  it("(b) initial clock.now() blocks past the host deadline and then throws -> aborted(turn_timeout)", async () => {
    vi.stubEnv("NODE_ENV", "test");
    let threw = false;
    const clock: MonotonicClock = {
      now: () => {
        if (!threw) {
          threw = true;
          busyWaitMs(TURN_BUDGET_MS + 80);
          throw new Error("r46_initial_clock");
        }
        return 0;
      },
    };
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => [],
      getVersion: () => 1,
      snapshotSync: () => cleanSnapshot(),
    };
    const rt = makeScripted(secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("461B", TURN_BUDGET_MS),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(threw, "initial clock.now() threw").toBe(true);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
    } finally {
      await rt.dispose();
    }
  }, 15_000);

  it("(c) last injected sample leaves 50ms, final sync read takes 100ms -> aborted(turn_timeout), 0 Decision, settled usage", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const usage = await calibrateUsage();
    let outerAll = 0;
    let nearArmed = false;
    let waited = false;
    const near = CLOCK_START + LONG_BUDGET_MS - REMAINING_MS;
    const clock: MonotonicClock = {
      now: () => (nearArmed ? near : CLOCK_START),
    };
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        if (!outerScriptedFrame()) return [];
        outerAll += 1;
        if (outerAll === PRE_SAMPLE_ALLVALUES) nearArmed = true;
        if (outerAll === POST_SAMPLE_ALLVALUES) {
          waited = true;
          busyWaitMs(POST_SAMPLE_SYNC_MS);
        }
        return [];
      },
      getVersion: () => 1,
      snapshotSync: () => cleanSnapshot(),
    };
    const rt = makeScripted(secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("461C", LONG_BUDGET_MS),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(nearArmed, `pre-sample allValues ran; outerAll=${outerAll}`).toBe(true);
      expect(waited, `post-sample sync read ran; outerAll=${outerAll}`).toBe(true);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("turn_timeout");
        expect(res.usage).toEqual(usage);
      }
    } finally {
      await rt.dispose();
    }
  }, 15_000);
});
