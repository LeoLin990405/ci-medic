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
function makeTurnReq(suffix: string): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return { goal_id: GOAL_A, turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`, phase: "classify", attempt: 1, awaiting_seq: 1, allowed_tools: ["classify", "stop"], context, budget_remaining_tokens: 100000, deadline_ms: 15_000 };
}
function makeScripted(secrets: SecretProvider, clock: MonotonicClock) {
  return AgentRuntimeFactory.create("scripted", {
    script: { script_version: 1, phases: { classify: [{ steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }] }] }] } },
    turnIndex: { async targetOf() { return { origin: "fixture", fixture: "fix-math", scenario: "s1" }; }, async countTurnsStartedBefore() { return 0; } },
    goalView: makeGoalView(), breakers: new BreakerRegistry(clock), secrets, logger: makeLogger(), clock,
  });
}

// The outer public-boundary allValues() read is the LAST read of a successful scripted turn. A
// calibration pass measures that index (N) and the settled usage; the armed pass triggers kill /
// dispose INSIDE read N so the fault lands in the final outer snapshot read (sync return path).
async function calibrateOuterRead(clock: MonotonicClock): Promise<{ n: number; usage: { input_tokens: number; output_tokens: number } }> {
  let reads = 0;
  const secrets: SecretProvider = { get: () => undefined, allValues: () => { reads += 1; return []; } };
  const rt = makeScripted(secrets, clock);
  await rt.start();
  try {
    const res = await rt.runtime.runTurn({ ...makeTurnReq("392C"), signal: new AbortController().signal, onEvent: async () => {} });
    expect(res.kind, `calibration reads=${reads}`).toBe("decision");
    return { n: reads, usage: res.usage };
  } finally {
    await rt.dispose();
  }
}

describe("R39-02 (A1 #4 + A2 #2): re-adjudicate kill/dispose/deadline AFTER the outer allValues() read", () => {
  it("(a) final outer allValues() triggers sync kill -> aborted(kill), 0 Decision, settled usage kept", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const clock: MonotonicClock = { now: () => performance.now() };
    const { n, usage } = await calibrateOuterRead(clock);
    const controller = new AbortController();
    let reads = 0;
    let fired = false;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        reads += 1;
        if (reads === n) { fired = true; controller.abort("kill"); }
        return [];
      },
    };
    const rt = makeScripted(secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("392A"), signal: controller.signal, onEvent: async () => {} });
      expect(fired, `reads=${reads} n=${n} kill fired inside outer read`).toBe(true);
      expect(res.kind, `reads=${reads} n=${n}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("kill");
        expect(res.usage).toEqual(usage);
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(b) final outer allValues() triggers sync dispose -> aborted(shutdown), 0 Decision, settled usage kept", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const clock: MonotonicClock = { now: () => performance.now() };
    const { n, usage } = await calibrateOuterRead(clock);
    let reads = 0;
    let fired = false;
    let rtRef: ReturnType<typeof makeScripted> | null = null;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        reads += 1;
        if (reads === n && rtRef !== null) { fired = true; void rtRef.dispose(); }
        return [];
      },
    };
    const rt = makeScripted(secrets, clock);
    rtRef = rt;
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("392B"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(fired, `reads=${reads} n=${n} dispose fired inside outer read`).toBe(true);
      expect(res.kind, `reads=${reads} n=${n}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("shutdown");
        expect(res.usage).toEqual(usage);
      }
    } finally {
      await rt.dispose();
    }
  });
});
