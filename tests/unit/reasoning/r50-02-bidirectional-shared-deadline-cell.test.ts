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
const HOST_BUDGET_MS = 60_000;
const CLOCK_START = 70_000;
// preRunTerminal (9th outer clock.now) projects 2,000ms left — still above the 1s first-send
// reserve. The handoff copy still carries the full host budget from the earlier loose samples.
// Inner's first clock then blocks 2,100ms past that outer cell and returns the same timestamp.
const PRE_RUN_REMAINING_MS = 2_000;
const PRE_RUN_TIGHT = CLOCK_START + HOST_BUDGET_MS - PRE_RUN_REMAINING_MS;
const INNER_BLOCK_MS = 2_100;
// Inner Pi/wrapper tightens to 5,000ms (above 1s so count can finish). Outer final secret
// commit then burns 5,100ms past that shared cell before delivering the Decision.
const INNER_REMAINING_MS = 3_000;
const INNER_TIGHT = CLOCK_START + HOST_BUDGET_MS - INNER_REMAINING_MS;
const OUTER_FINAL_BURN_MS = 3_200;

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  Error.stackTraceLimit = 10;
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

function inScripted(stack: string): boolean {
  return stack.includes("adapters/pi/scripted.ts") || stack.includes("adapters/pi/scripted.js");
}

function inInnerPi(stack: string): boolean {
  return stack.includes("adapters/pi/runtime.ts") || stack.includes("adapters/pi/runtime.js");
}

function inWrapper(stack: string): boolean {
  return stack.includes("request-wrapper.ts") || stack.includes("request-wrapper.js");
}

describe("R50-02 (A1 #2 + A2 #2): Scripted, Pi, and wrapper share one mutable monotonic deadline cell", () => {
  it("(a) outer preRunTerminal final sample tightens after the handoff copy; inner first clock blocks past it -> aborted(turn_timeout), 0 requests, 0 Decision", async () => {
    vi.stubEnv("NODE_ENV", "test");
    Error.stackTraceLimit = 50;
    const counts = { count: 0, completion: 0, events: 0 };
    let outerSamples = 0;
    let preRunTightened = false;
    let innerBlocked = false;
    const clock: MonotonicClock = {
      now: () => {
        const stack = new Error().stack ?? "";
        if (inInnerPi(stack)) {
          // Same timestamp as the preRun sample (minClockNow allows equal). The block crosses
          // the outer-tightened host cell; without a shared cell the inner seed is still loose.
          if (!innerBlocked) {
            innerBlocked = true;
            busyWaitMs(INNER_BLOCK_MS);
          }
          return PRE_RUN_TIGHT;
        }
        if (inScripted(stack)) {
          outerSamples += 1;
          // Samples 1..8 cover startNow through handoffTerminal. Sample 9 is preRunTerminal,
          // after createPiAgentRuntimeInternal already copied the loose handoff value.
          if (outerSamples >= 9) {
            preRunTightened = true;
            return PRE_RUN_TIGHT;
          }
          return CLOCK_START;
        }
        return CLOCK_START;
      },
    };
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
            {
              steps: [
                { tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }] },
              ],
            },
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
        ...makeTurnReq("502A"),
        signal: new AbortController().signal,
        onEvent: async () => {
          counts.events += 1;
        },
      });
      expect(preRunTightened, "preRunTerminal sampled the tightened deadline").toBe(true);
      expect(innerBlocked, "inner first clock blocked past the outer cell").toBe(true);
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

  it("(b) inner Pi tightens the shared cell then outer final delivery crosses it -> aborted(turn_timeout), settled usage preserved, 0 Decision", async () => {
    vi.stubEnv("NODE_ENV", "test");
    Error.stackTraceLimit = 50;
    const counts = { count: 0, completion: 0, events: 0 };
    let innerTightened = false;
    let outerFinalBurned = false;
    const clock: MonotonicClock = {
      now: () => {
        const stack = new Error().stack ?? "";
        // Outer Scripted samples stay on CLOCK_START so the outer-owned locals never tighten.
        // Inner Pi / wrapper samples project 5,000ms left onto the shared cell.
        if (inWrapper(stack) || inInnerPi(stack)) {
          innerTightened = true;
          return INNER_TIGHT;
        }
        return CLOCK_START;
      },
    };
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        const stack = new Error().stack ?? "";
        // After the inner turn has already settled usage, the outer final secret commit burns
        // past the shared (inner-tightened) deadline. Without a shared cell the outer still
        // delivers the Decision against its own loose deadline.
        if (
          !outerFinalBurned &&
          innerTightened &&
          counts.count > 0 &&
          counts.completion > 0 &&
          (stack.includes("scripted.ts") || stack.includes("scripted.js")) &&
          stack.includes("finalizeInnerForOuterDelivery")
        ) {
          outerFinalBurned = true;
          busyWaitMs(OUTER_FINAL_BURN_MS);
        }
        return [];
      },
      getVersion: () => 1,
      snapshotSync: () => ({ values: [], get: () => undefined }),
    };
    const rt = AgentRuntimeFactory.create("scripted", {
      script: {
        script_version: 1,
        phases: {
          classify: [
            {
              steps: [
                { tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }] },
              ],
            },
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
        ...makeTurnReq("502B"),
        signal: new AbortController().signal,
        onEvent: async () => {
          counts.events += 1;
        },
      });
      expect(innerTightened, "inner Pi tightened the shared deadline").toBe(true);
      expect(outerFinalBurned, "outer final secret commit burned past the shared cell").toBe(true);
      expect(counts.count, "inner count settled before outer crossed").toBeGreaterThan(0);
      expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).not.toBe("decision");
      expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
      // Settled usage from the completed inner turn must be preserved on the abort.
      expect(res.usage.input_tokens + res.usage.output_tokens, "settled usage preserved").toBeGreaterThan(
        0,
      );
    } finally {
      await rt.dispose();
    }
  }, 20_000);
});
