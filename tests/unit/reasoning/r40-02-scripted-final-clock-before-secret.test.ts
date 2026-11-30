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
const LEAK = ["sk", "ant", "r40", "scr", "02"].join("-");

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
function makeScripted(secrets: SecretProvider, clock: MonotonicClock, reason: string) {
  return AgentRuntimeFactory.create("scripted", {
    script: { script_version: 1, phases: { classify: [{ steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason } }] }] }] } },
    turnIndex: { async targetOf() { return { origin: "fixture", fixture: "fix-math", scenario: "s1" }; }, async countTurnsStartedBefore() { return 0; } },
    goalView: makeGoalView(), breakers: new BreakerRegistry(clock), secrets, logger: makeLogger(), clock,
  });
}
function busyWaitMs(ms: number): void {
  const shared = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(shared, 0, 0, ms);
}
function slowClock(): MonotonicClock {
  let s = 0;
  return { now: () => { s += 1; return 40_000 + s; } };
}

// A clean scripted turn's LAST injectable clock.now() sample is the outer final gate, and its LAST
// allValues() read is the outer public-boundary snapshot. Calibrate both indices plus settled usage.
async function calibrate(reason = "ok"): Promise<{ samples: number; reads: number; usage: { input_tokens: number; output_tokens: number } }> {
  let samples = 0;
  let reads = 0;
  const clock: MonotonicClock = { now: () => { samples += 1; return 40_000 + samples; } };
  const secrets: SecretProvider = { get: () => undefined, allValues: () => { reads += 1; return []; } };
  const rt = makeScripted(secrets, clock, reason);
  await rt.start();
  try {
    const res = await rt.runtime.runTurn({ ...makeTurnReq("402C"), signal: new AbortController().signal, onEvent: async () => {} });
    expect(res.kind, `calibration samples=${samples} reads=${reads}`).toBe("decision");
    return { samples, reads, usage: res.usage };
  } finally {
    await rt.dispose();
  }
}

describe("R40-02 (A1 #2 + A2 #1/#2): last injectable clock sample BEFORE final secret verification; abort outranks every early exit", () => {
  it("(a) secret rotation INSIDE the last clock sample -> 0 plaintext leak (re-verified against the rotated snapshot)", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const { samples } = await calibrate();
    let s = 0;
    let rotated = false;
    const clock: MonotonicClock = {
      now: () => {
        s += 1;
        if (s === samples) rotated = true;
        return 40_000 + s;
      },
    };
    const secrets: SecretProvider = { get: () => undefined, allValues: () => (rotated ? [LEAK] : []) };
    const rt = makeScripted(secrets, clock, `saw ${LEAK}`);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("402A"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(rotated, `s=${s} samples=${samples} rotation ran inside the final clock sample`).toBe(true);
      expect(JSON.stringify(res).includes(LEAK), `s=${s} kind=${res.kind} rotated secret must not leak`).toBe(false);
    } finally {
      await rt.dispose();
    }
  });

  it("(b) last clock sample blocks past the deadline but returns an in-budget value -> aborted(turn_timeout), 0 late Decision", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const { samples } = await calibrate();
    let s = 0;
    let hookRan = false;
    const clock: MonotonicClock = {
      now: () => {
        s += 1;
        if (s === samples) { hookRan = true; busyWaitMs(1500); }
        return 40_000 + s;
      },
    };
    const secrets: SecretProvider = { get: () => undefined, allValues: () => [] };
    const rt = makeScripted(secrets, clock, "ok");
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("402B", 1200), signal: new AbortController().signal, onEvent: async () => {} });
      expect(hookRan, `s=${s} samples=${samples} blocking final clock sample ran`).toBe(true);
      expect(res.kind, `s=${s} kind=${res.kind} host monotonic must catch the blocked sample`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
    } finally {
      await rt.dispose();
    }
  });

  it("(c) kill + secret-hit in the SAME final outer allValues() read -> aborted(kill), settled usage kept", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const { reads, usage } = await calibrate(`saw ${LEAK}`);
    const controller = new AbortController();
    let r = 0;
    let fired = false;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        r += 1;
        if (r === reads) { fired = true; controller.abort("kill"); return [LEAK]; }
        return [];
      },
    };
    const rt = makeScripted(secrets, slowClock(), `saw ${LEAK}`);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("402D"), signal: controller.signal, onEvent: async () => {} });
      expect(fired, `r=${r} reads=${reads} kill+secret-hit fired inside the outer read`).toBe(true);
      expect(res.kind, `r=${r} kind=${res.kind} recorded kill must outrank the tainted-snapshot failure`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("kill");
        expect(res.usage).toEqual(usage);
      }
      expect(JSON.stringify(res).includes(LEAK), "no leak").toBe(false);
    } finally {
      await rt.dispose();
    }
  });

  it("(d) kill + non-string entry in the SAME final outer allValues() read -> aborted(kill), settled usage kept", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const { reads, usage } = await calibrate();
    const controller = new AbortController();
    let r = 0;
    let fired = false;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        r += 1;
        if (r === reads) { fired = true; controller.abort("kill"); return [42] as unknown as string[]; }
        return [];
      },
    };
    const rt = makeScripted(secrets, slowClock(), "ok");
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("402E"), signal: controller.signal, onEvent: async () => {} });
      expect(fired, `r=${r} reads=${reads} kill+non-string fired inside the outer read`).toBe(true);
      expect(res.kind, `r=${r} kind=${res.kind} recorded kill must outrank the malformed-snapshot failure`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("kill");
        expect(res.usage).toEqual(usage);
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(e) kill + non-finite clock value in the SAME last clock sample -> aborted(kill), settled usage kept", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const { samples, usage } = await calibrate();
    const controller = new AbortController();
    let s = 0;
    let fired = false;
    const clock: MonotonicClock = {
      now: () => {
        s += 1;
        if (s === samples) { fired = true; controller.abort("kill"); return Number.NaN; }
        return 40_000 + s;
      },
    };
    const secrets: SecretProvider = { get: () => undefined, allValues: () => [] };
    const rt = makeScripted(secrets, clock, "ok");
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("402F"), signal: controller.signal, onEvent: async () => {} });
      expect(fired, `s=${s} samples=${samples} kill+bad-clock fired inside the final sample`).toBe(true);
      expect(res.kind, `s=${s} kind=${res.kind} recorded kill must outrank the clock fault`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("kill");
        expect(res.usage).toEqual(usage);
      }
    } finally {
      await rt.dispose();
    }
  });
});
