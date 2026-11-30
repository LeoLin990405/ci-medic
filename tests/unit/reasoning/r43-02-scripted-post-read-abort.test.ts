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
function makeTurnReq(suffix: string, deadlineMs = 15_000): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return { goal_id: GOAL_A, turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`, phase: "classify", attempt: 1, awaiting_seq: 1, allowed_tools: ["classify", "stop"], context, budget_remaining_tokens: 100000, deadline_ms: deadlineMs };
}
function makeScripted(secrets: SecretProvider, clock: MonotonicClock) {
  return AgentRuntimeFactory.create("scripted", {
    script: { script_version: 1, phases: { classify: [{ steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }] }] }] } },
    turnIndex: { async targetOf() { return { origin: "fixture", fixture: "fix-math", scenario: "s1" }; }, async countTurnsStartedBefore() { return 0; } },
    goalView: makeGoalView(),
    breakers: new BreakerRegistry(clock),
    secrets,
    logger: makeLogger(),
    clock,
  });
}
function slowClock(): MonotonicClock {
  let s = 0;
  return { now: () => { s += 1; return 40_000 + s; } };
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

type SettledUsage = { input_tokens: number; output_tokens: number };

async function calibrateUsage(): Promise<SettledUsage> {
  const secrets: SecretProvider = {
    get: () => undefined,
    allValues: () => [],
    getVersion: () => 1,
    snapshotSync: () => cleanSnapshot(),
  };
  const rt = makeScripted(secrets, slowClock());
  await rt.start();
  try {
    const res = await rt.runtime.runTurn({
      ...makeTurnReq("432C"),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(res.kind, `calibration kind=${res.kind}`).toBe("decision");
    return res.usage;
  } finally {
    await rt.dispose();
  }
}

describe("R43-02 (A1 #2 + A2 #2): scripted re-checks abort, dispose, and the host deadline after the final secret read", () => {
  it("(a) snapshotSync triggers kill on the outer return boundary -> aborted(kill), 0 Decision, settled usage", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const usage = await calibrateUsage();
    const controller = new AbortController();
    let fired = false;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => [],
      getVersion: () => 1,
      snapshotSync: () => {
        if (outerScriptedFrame()) {
          fired = true;
          controller.abort("kill");
        }
        return cleanSnapshot();
      },
    };
    const rt = makeScripted(secrets, slowClock());
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("432A"),
        signal: controller.signal,
        onEvent: async () => {},
      });
      expect(fired, "outer snapshotSync ran").toBe(true);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("kill");
        expect(res.usage).toEqual(usage);
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(b) snapshotSync triggers dispose on the outer return boundary -> aborted(shutdown), 0 Decision, settled usage", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const usage = await calibrateUsage();
    let fired = false;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => [],
      getVersion: () => 1,
      snapshotSync: () => {
        if (outerScriptedFrame()) {
          fired = true;
          void rt.dispose();
        }
        return cleanSnapshot();
      },
    };
    const rt = makeScripted(secrets, slowClock());
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("432B"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(fired, "outer snapshotSync ran").toBe(true);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("shutdown");
        expect(res.usage).toEqual(usage);
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(c) final getVersion triggers kill and still returns a clean version -> aborted(kill), 0 Decision, settled usage", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const usage = await calibrateUsage();
    const controller = new AbortController();
    let outerVersionReads = 0;
    let fired = false;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => [],
      getVersion: () => {
        if (!outerScriptedFrame()) return 1;
        outerVersionReads += 1;
        // The first outer read binds the version. The read inside the final coherence
        // check is the return-boundary read: kill while handing back a clean version.
        if (outerVersionReads === 2) {
          fired = true;
          controller.abort("kill");
        }
        return 1;
      },
      snapshotSync: () => cleanSnapshot(),
    };
    const rt = makeScripted(secrets, slowClock());
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("432D"),
        signal: controller.signal,
        onEvent: async () => {},
      });
      expect(fired, `outer getVersion reads=${outerVersionReads}`).toBe(true);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("kill");
        expect(res.usage).toEqual(usage);
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(d) snapshotSync blocks past the turn deadline on the outer return boundary -> aborted(turn_timeout), 0 Decision", async () => {
    vi.stubEnv("NODE_ENV", "test");
    let fired = false;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => [],
      getVersion: () => 1,
      snapshotSync: () => {
        if (outerScriptedFrame()) {
          fired = true;
          busyWaitMs(1800);
        }
        return cleanSnapshot();
      },
    };
    const rt = makeScripted(secrets, slowClock());
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("432E", 1500),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(fired, "blocking outer snapshotSync ran").toBe(true);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
    } finally {
      await rt.dispose();
    }
  });

  it("(e) initial getVersion triggers kill AND throws -> aborted(kill) outranks adapter_internal_error, settled usage kept", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const usage = await calibrateUsage();
    const controller = new AbortController();
    let fired = false;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => [],
      getVersion: () => {
        if (!outerScriptedFrame()) return 1;
        fired = true;
        controller.abort("kill");
        throw new Error("r43_initial_version");
      },
      snapshotSync: () => cleanSnapshot(),
    };
    const rt = makeScripted(secrets, slowClock());
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("432F"),
        signal: controller.signal,
        onEvent: async () => {},
      });
      expect(fired, "initial outer getVersion ran").toBe(true);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("kill");
        expect(res.usage).toEqual(usage);
      }
      expect(res.kind === "failed" && res.detail === "adapter_internal_error", "kill must outrank adapter_internal_error").toBe(false);
    } finally {
      await rt.dispose();
    }
  });
});
