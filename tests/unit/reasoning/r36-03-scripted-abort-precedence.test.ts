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
function makeScriptedRuntime(secrets: SecretProvider, clock: MonotonicClock) {
  return AgentRuntimeFactory.create("scripted", {
    script: { script_version: 1, phases: { classify: [{ steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }] }] }] } },
    turnIndex: { async targetOf() { return { origin: "fixture", fixture: "fix-math", scenario: "s1" }; }, async countTurnsStartedBefore() { return 0; } },
    goalView: makeGoalView(), breakers: new BreakerRegistry(clock), secrets, logger: makeLogger(), clock,
  });
}

describe("R36-03 (A1 #3): aborted(kill) precedence over secret-read errors in scripted", () => {
  it("(a) kill settled inside the final synchronous allValues() that then throws -> aborted(kill), exact settled usage, 0 Decisions", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const clock: MonotonicClock = { now: () => performance.now() };
    // Baseline clean turn establishes the exact settled usage the aborted turn must preserve.
    const baselineRt = makeScriptedRuntime({ get: () => undefined, allValues: () => [] }, clock);
    await baselineRt.start();
    const baseline = await baselineRt.runtime.runTurn({ ...makeTurnReq("363B"), signal: new AbortController().signal, onEvent: async () => {} });
    await baselineRt.dispose();
    expect(baseline.kind, "baseline delivers a decision").toBe("decision");
    const expectedUsage = baseline.usage;

    let reads = 0;
    const controller = new AbortController();
    // Read 27 is the outer gate's final postFinal readSnapshot allValues() call.
    const ARM_READ = 27;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        reads += 1;
        if (reads === ARM_READ) {
          controller.abort("kill");
          throw new Error("secret store fault");
        }
        return [];
      },
    };
    const rt = makeScriptedRuntime(secrets, clock);
    await rt.start();
    const eventKinds: string[] = [];
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("363A"),
        signal: controller.signal,
        onEvent: async (ev) => { eventKinds.push(ev.kind); },
      });
      expect(reads, "the faulting final read executed").toBeGreaterThanOrEqual(ARM_READ);
      expect(res.kind, `reads=${reads} kind=${res.kind}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("kill");
      }
      expect(res.usage, "exact settled usage preserved").toEqual(expectedUsage);
      // R37-05 (A2 Imp #2): a Decision is a TurnResult, never a TurnEvent — TurnEvent only carries
      // tool_called / tool_returned. The aborted TurnResult above proves 0 late Decisions; here we
      // assert every delivered event is a valid tool event (no decision-shaped event ever exists).
      expect(eventKinds.length, "non-empty tool event stream").toBeGreaterThan(0);
      expect(eventKinds.every((k) => k === "tool_called" || k === "tool_returned"), "only valid tool events delivered").toBe(true);
    } finally {
      await rt.dispose();
    }
  });

  it("(b) regression: a secret-store fault WITHOUT a settled abort still fails closed (adapter_internal_error)", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const clock: MonotonicClock = { now: () => performance.now() };
    let reads = 0;
    const ARM_READ = 27;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        reads += 1;
        if (reads === ARM_READ) throw new Error("secret store fault");
        return [];
      },
    };
    const rt = makeScriptedRuntime(secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("363C"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(reads).toBeGreaterThanOrEqual(ARM_READ);
      expect(res.kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.failure).toBe("llm_unavailable");
        expect(res.detail).toBe("adapter_internal_error");
      }
    } finally {
      await rt.dispose();
    }
  });
});
