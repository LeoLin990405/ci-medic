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
// Host budget stays ~2.5s. The injected sample immediately before the hung lookup leaves 80ms.
const HOST_BUDGET_MS = 2_500;
const REMAINING_MS = 80;
// The bug waits for the original host timer (~2.5s). The fix must resolve well under 1s after the 80ms bound.
const ELAPSED_LIMIT_MS = 1_000;
const CLOCK_START = 50_000;
const LATE_RESULT_MS = 3_000;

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
  return { goal_id: GOAL_A, turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`, phase: "classify", attempt: 1, awaiting_seq: 1, allowed_tools: ["classify", "stop"], context, budget_remaining_tokens: 100000, deadline_ms: HOST_BUDGET_MS };
}
function cleanSnapshot(): { values: string[]; get: () => undefined } {
  return { values: [], get: () => undefined };
}

// Resolves with a usable lookup result only after the abort, and only if the caller keeps waiting.
// The turn must already have returned aborted and must not consume that late value.
function hangThenLateSuccess(signal: AbortSignal, late: { timer?: ReturnType<typeof setTimeout>; resolved: boolean }): Promise<void> {
  return new Promise((resolve) => {
    const arm = (): void => {
      late.timer = setTimeout(() => {
        late.resolved = true;
        resolve();
      }, LATE_RESULT_MS);
    };
    if (signal.aborted) {
      arm();
      return;
    }
    signal.addEventListener("abort", arm, { once: true });
  });
}

function shrinkingClock(): MonotonicClock {
  let samples = 0;
  return {
    now: () => {
      samples += 1;
      if (samples === 1) return CLOCK_START;
      return CLOCK_START + HOST_BUDGET_MS - REMAINING_MS;
    },
  };
}

describe("R47-02 (A2 #2): a shortened injected sample aborts a hung scripted lookup at the earlier deadline", () => {
  it("(a) targetOf() hangs after the injected clock leaves 80ms -> aborted(turn_timeout) inside the 80ms bound and the late target is discarded", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const late = { resolved: false };
    let indexCalls = 0;
    let onEventCalls = 0;
    const clock = shrinkingClock();
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => [],
      getVersion: () => 1,
      snapshotSync: () => cleanSnapshot(),
    };
    const rt = AgentRuntimeFactory.create("scripted", {
      trusted_lock: { async listTrustedScenarios() { return []; } },
      turnIndex: {
        async targetOf(_goalId, signal) {
          await hangThenLateSuccess(signal, late);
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
    const started = performance.now();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("472A"),
        signal: new AbortController().signal,
        onEvent: async () => { onEventCalls += 1; },
      });
      const elapsed = performance.now() - started;
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""} elapsed=${elapsed}`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
      expect(res.kind, "late targetOf() must not become a Decision").not.toBe("decision");
      expect(indexCalls, "index lookup must not run after a discarded targetOf()").toBe(0);
      expect(onEventCalls, "0 events").toBe(0);
      expect(elapsed, `elapsed=${elapsed} waited for the ${HOST_BUDGET_MS}ms host timer`).toBeLessThan(ELAPSED_LIMIT_MS);
      // R48-04: let the late timer resolve and drain a tick before judging consumption.
      await new Promise((resolve) => setTimeout(resolve, LATE_RESULT_MS + 20));
      await new Promise<void>((resolve) => {
        setTimeout(() => {
          queueMicrotask(() => resolve());
        }, 0);
      });
      expect(late.resolved, "late targetOf() timer resolved").toBe(true);
      expect(indexCalls, "late targetOf() must not start an index query").toBe(0);
      expect(onEventCalls, "late targetOf() must not deliver an event").toBe(0);
      expect(res.kind, "late targetOf() must not become a Decision").not.toBe("decision");
    } finally {
      await rt.dispose();
    }
  }, 15_000);

  it("(b) index query hangs after the injected clock leaves 80ms -> aborted(turn_timeout) inside the 80ms bound and the late index is discarded", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const late = { resolved: false };
    let onEventCalls = 0;
    const clock = shrinkingClock();
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => [],
      getVersion: () => 1,
      snapshotSync: () => cleanSnapshot(),
    };
    const rt = AgentRuntimeFactory.create("scripted", {
      script: {
        script_version: 1,
        phases: {
          classify: [{ steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }] }] }],
        },
      },
      turnIndex: {
        async targetOf() {
          return { origin: "fixture", fixture: "fix-math", scenario: "s1" };
        },
        async countTurnsStartedBefore(_goalId, _phase, _turnId, signal) {
          await hangThenLateSuccess(signal, late);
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
    const started = performance.now();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("472B"),
        signal: new AbortController().signal,
        onEvent: async () => { onEventCalls += 1; },
      });
      const elapsed = performance.now() - started;
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""} elapsed=${elapsed}`).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("turn_timeout");
      expect(res.kind, "late index must not become a Decision").not.toBe("decision");
      expect(onEventCalls, "0 events").toBe(0);
      expect(elapsed, `elapsed=${elapsed} waited for the ${HOST_BUDGET_MS}ms host timer`).toBeLessThan(ELAPSED_LIMIT_MS);
      // R48-04: let the late timer resolve and drain a tick before judging consumption.
      await new Promise((resolve) => setTimeout(resolve, LATE_RESULT_MS + 20));
      await new Promise<void>((resolve) => {
        setTimeout(() => {
          queueMicrotask(() => resolve());
        }, 0);
      });
      expect(late.resolved, "late index timer resolved").toBe(true);
      expect(onEventCalls, "late index must not deliver an event").toBe(0);
      expect(res.kind, "late index must not become a Decision").not.toBe("decision");
    } finally {
      await rt.dispose();
    }
  }, 15_000);
});
