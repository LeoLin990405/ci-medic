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
// Outer-frame allValues() on this classify turn: call 6 is the last sync read BEFORE the final
// injected clock sample (postOuterGate). Call 7 is the first read AFTER that sample.
// Each side stays under the remaining budget. Their sum crosses the turn deadline while the
// injected clock stays frozen, because the host baseline is reset at the sample.
const PRE_SAMPLE_ALLVALUES = 6;
const POST_SAMPLE_ALLVALUES = 7;
const SEGMENT_MS = 900;
const DEADLINE_MS = 1500;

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
    deadline_ms: DEADLINE_MS,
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
function makeScripted(secrets: SecretProvider, clock: MonotonicClock) {
  return AgentRuntimeFactory.create("scripted", {
    script: {
      script_version: 1,
      phases: {
        classify: [{ steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }] }] }],
      },
    },
    turnIndex: { async targetOf() { return { origin: "fixture", fixture: "fix-math", scenario: "s1" }; }, async countTurnsStartedBefore() { return 0; } },
    goalView: makeGoalView(),
    breakers: new BreakerRegistry(clock),
    secrets,
    logger: makeLogger(),
    clock,
  });
}

type SettledUsage = { input_tokens: number; output_tokens: number };

async function calibrateUsage(): Promise<SettledUsage> {
  const clock: MonotonicClock = { now: () => 40_000 };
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
      ...makeTurnReq("451U"),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(res.kind, `calibration kind=${res.kind}`).toBe("decision");
    return res.usage;
  } finally {
    await rt.dispose();
  }
}

describe("R45-01 (A1 #1 + A2 #1): one absolute host deadline from turn entry across the final clock sample", () => {
  it("(a) sync work split around the final clock sample, each side under the frozen-clock budget, sum past the turn deadline -> aborted(turn_timeout), 0 Decision, settled usage", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const usage = await calibrateUsage();
    let outerAll = 0;
    let blockedPre = false;
    let blockedPost = false;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        if (!outerScriptedFrame()) return [];
        outerAll += 1;
        if (outerAll === PRE_SAMPLE_ALLVALUES) {
          blockedPre = true;
          busyWaitMs(SEGMENT_MS);
        }
        if (outerAll === POST_SAMPLE_ALLVALUES) {
          blockedPost = true;
          busyWaitMs(SEGMENT_MS);
        }
        return [];
      },
      getVersion: () => 1,
      snapshotSync: () => cleanSnapshot(),
    };
    const rt = makeScripted(secrets, { now: () => 40_000 });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("451A"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(blockedPre, `pre-sample allValues ran; outerAll=${outerAll}`).toBe(true);
      expect(blockedPost, `post-sample allValues ran; outerAll=${outerAll}`).toBe(true);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("turn_timeout");
        expect(res.usage).toEqual(usage);
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(b) final clock sample blocks past the turn deadline and then throws -> aborted(turn_timeout), 0 Decision, settled usage", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const usage = await calibrateUsage();
    let outerAll = 0;
    let threwFinal = false;
    const clock: MonotonicClock = {
      now: () => {
        const stack = new Error().stack ?? "";
        const scripted = stack.includes("adapters/pi/scripted.ts");
        if (scripted && outerAll >= PRE_SAMPLE_ALLVALUES && !threwFinal) {
          threwFinal = true;
          busyWaitMs(DEADLINE_MS + 200);
          throw new Error("r45_final_clock");
        }
        return 40_000;
      },
    };
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        if (!outerScriptedFrame()) return [];
        outerAll += 1;
        return [];
      },
      getVersion: () => 1,
      snapshotSync: () => cleanSnapshot(),
    };
    const rt = makeScripted(secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("451B"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(threwFinal, `final clock threw after the pre-sample read; outerAll=${outerAll}`).toBe(true);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("turn_timeout");
        expect(res.usage).toEqual(usage);
      }
    } finally {
      await rt.dispose();
    }
  });
});
