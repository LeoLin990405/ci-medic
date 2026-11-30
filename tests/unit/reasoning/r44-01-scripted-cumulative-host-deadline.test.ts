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
// Probe of this scripted classify turn: the outer frame calls allValues() 7 times.
// Call 7 is scripted.ts finalLive, the first secret read after the last injected clock sample.
// snapshotSync() in assessFinalDeliverySecretCoherence is the next segment. Each segment below
// stays under the remaining budget; their sum does not.
const FINAL_OUTER_ALLVALUES = 7;
const SEGMENT_MS = 900;
const DEADLINE_MS = 1500;
const SECRET = ["r44", "seg", "match", "01"].join("-");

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
function frozenClock(): MonotonicClock {
  return { now: () => 40_000 };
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
function makeScripted(secrets: SecretProvider, reason = "ok") {
  return AgentRuntimeFactory.create("scripted", {
    script: {
      script_version: 1,
      phases: {
        classify: [{ steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason } }] }] }],
      },
    },
    turnIndex: { async targetOf() { return { origin: "fixture", fixture: "fix-math", scenario: "s1" }; }, async countTurnsStartedBefore() { return 0; } },
    goalView: makeGoalView(),
    breakers: new BreakerRegistry(frozenClock()),
    secrets,
    logger: makeLogger(),
    clock: frozenClock(),
  });
}

type SettledUsage = { input_tokens: number; output_tokens: number };

async function calibrateUsage(reason = "ok"): Promise<SettledUsage> {
  const secrets: SecretProvider = {
    get: () => undefined,
    allValues: () => [],
    getVersion: () => 1,
    snapshotSync: () => cleanSnapshot(),
  };
  const rt = makeScripted(secrets, reason);
  await rt.start();
  try {
    const res = await rt.runtime.runTurn({
      ...makeTurnReq("441U"),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(res.kind, `calibration kind=${res.kind}`).toBe("decision");
    return res.usage;
  } finally {
    await rt.dispose();
  }
}

describe("R44-01 (A1 #1 + A2 #1): cumulative host-monotonic deadline across consecutive outer segments", () => {
  it("(a) allValues() and snapshotSync() each stay under the frozen-clock budget, but their sum crosses it -> aborted(turn_timeout), 0 Decision, settled usage", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const usage = await calibrateUsage();
    let outerAll = 0;
    let blockedAll = false;
    let blockedSnap = false;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        if (!outerScriptedFrame()) return [];
        outerAll += 1;
        if (outerAll === FINAL_OUTER_ALLVALUES) {
          blockedAll = true;
          busyWaitMs(SEGMENT_MS);
        }
        return [];
      },
      getVersion: () => 1,
      snapshotSync: () => {
        if (outerScriptedFrame()) {
          blockedSnap = true;
          busyWaitMs(SEGMENT_MS);
        }
        return cleanSnapshot();
      },
    };
    const rt = makeScripted(secrets);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("441A"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(blockedAll, `final outer allValues ran; outerAll=${outerAll}`).toBe(true);
      expect(blockedSnap, "outer snapshotSync ran").toBe(true);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("turn_timeout");
        expect(res.usage).toEqual(usage);
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(b) cumulative deadline already crossed when the next read fails -> aborted(turn_timeout), 0 Decision, settled usage", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const usage = await calibrateUsage();
    let outerAll = 0;
    let blockedSnap = false;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        if (!outerScriptedFrame()) return [];
        outerAll += 1;
        if (outerAll === FINAL_OUTER_ALLVALUES) busyWaitMs(SEGMENT_MS);
        return [];
      },
      getVersion: () => 1,
      snapshotSync: () => {
        if (outerScriptedFrame()) {
          blockedSnap = true;
          busyWaitMs(SEGMENT_MS);
          throw new Error("r44_post_deadline_read");
        }
        return cleanSnapshot();
      },
    };
    const rt = makeScripted(secrets);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("441B"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(blockedSnap, `outer snapshot threw after the cumulative cross; outerAll=${outerAll}`).toBe(true);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("turn_timeout");
        expect(res.usage).toEqual(usage);
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(c) cumulative deadline already crossed when the next read hits a secret -> aborted(turn_timeout), 0 Decision, settled usage", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const reason = `saw ${SECRET}`;
    const usage = await calibrateUsage(reason);
    let outerAll = 0;
    let blockedSnap = false;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        if (!outerScriptedFrame()) return [];
        outerAll += 1;
        if (outerAll === FINAL_OUTER_ALLVALUES) busyWaitMs(SEGMENT_MS);
        return [];
      },
      getVersion: () => 1,
      snapshotSync: () => {
        if (outerScriptedFrame()) {
          blockedSnap = true;
          busyWaitMs(SEGMENT_MS);
          return { values: [SECRET], get: () => undefined };
        }
        return cleanSnapshot();
      },
    };
    const rt = makeScripted(secrets, reason);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("441C"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(blockedSnap, `outer snapshot matched after the cumulative cross; outerAll=${outerAll}`).toBe(true);
      expect(JSON.stringify(res).includes(SECRET), "timed-out return must not carry the secret").toBe(false);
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
