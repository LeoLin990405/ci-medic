import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type Logger,
  type MonotonicClock,
  type TurnEvent,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";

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
        objective: "fix test",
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

function makeTurnReq(turnSuffix: string): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user: "ordinary prompt",
  };
  return {
    goal_id: GOAL_A,
    turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${turnSuffix}`,
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["get_goal", "classify", "stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 60_000,
  };
}

describe("R20-04 (Auditor 2 #3): re-check turn cancellation after sampleMonotonicClock() before invoking req.onEvent", () => {
  it("invokes req.onEvent 0 times and returns aborted(kill) when kill fires synchronously inside clock.now() during emitEvent", async () => {
    const turnAbort = new AbortController();
    let streamReturned = false;
    let clockCallsAfterStream = 0;

    const clock: MonotonicClock = {
      now: () => {
        if (streamReturned) {
          clockCallsAfterStream += 1;
          // After stream() resolves, request-wrapper settles breaker (call 1) and pi runtime enters
          // emitEvent(tool_called) -> sampleMonotonicClock() (call 2). Trigger kill synchronously here!
          if (clockCallsAfterStream === 2) {
            streamReturned = false;
            turnAbort.abort("kill");
          }
        }
        return 10_000;
      },
    };

    const provider: LLMProvider = {
      providerId: "mock-r20-04",
      hostKey: "mock-r20-04.local",
      model: "mock-model",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 5000,
      requiresApiKey: false,
      countsLocally: true,
      async countInputTokens() {
        return { ok: true, input_tokens: 45 };
      },
      async stream() {
        streamReturned = true;
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "tc_r20_04_1", name: "get_goal", raw_arguments: {} }],
          usage: { input_tokens: 45, output_tokens: 12 },
          stop_reason: "tool_use",
        };
      },
    };

    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    await rt.start();

    const receivedEvents: Array<{ event: TurnEvent; sinkAborted: boolean }> = [];
    const res = await rt.runtime.runTurn({
      ...makeTurnReq("20K1"),
      signal: turnAbort.signal,
      onEvent: async (ev, sinkSignal) => {
        receivedEvents.push({ event: ev, sinkAborted: sinkSignal.aborted });
      },
    });
    await rt.dispose();

    expect(receivedEvents).toHaveLength(0);
    expect(res).toEqual({
      kind: "aborted",
      abort_reason: "kill",
      usage: { input_tokens: 45, output_tokens: 12 },
    });
  });

  it("never delivers tool_returned to req.onEvent (nor commits Decision) when kill fires synchronously inside emitEvent(tool_returned)'s clock.now()", async () => {
    const turnAbort = new AbortController();
    let afterToolCalled = false;
    let clockCallsAfterToolCalled = 0;

    const clock: MonotonicClock = {
      now: () => {
        if (afterToolCalled) {
          clockCallsAfterToolCalled += 1;
          // Call 1 after onEvent(tool_called) is emitEvent(tool_called)'s endNow check;
          // Call 2 is beforeToolCall's checkDeadlineExpired();
          // Call 3 is emitEvent(tool_returned)'s eventStartMs = sampleMonotonicClock() -> fire kill!
          if (clockCallsAfterToolCalled === 3) {
            afterToolCalled = false;
            turnAbort.abort("kill");
          }
        }
        return 20_000;
      },
    };

    const provider: LLMProvider = {
      providerId: "mock-r20-04-b",
      hostKey: "mock-r20-04-b.local",
      model: "mock-model",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 5000,
      requiresApiKey: false,
      countsLocally: true,
      async countInputTokens() {
        return { ok: true, input_tokens: 45 };
      },
      async stream() {
        return {
          ok: true,
          text: "",
          tool_calls: [
            { id: "tc_r20_04_2", name: "classify", raw_arguments: { size: "small", reason: "ok" } },
          ],
          usage: { input_tokens: 45, output_tokens: 12 },
          stop_reason: "tool_use",
        };
      },
    };

    const rt = AgentRuntimeFactory.create("pi", {
      provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    await rt.start();

    const receivedKinds: string[] = [];
    const res = await rt.runtime.runTurn({
      ...makeTurnReq("20K2"),
      signal: turnAbort.signal,
      onEvent: async (ev) => {
        receivedKinds.push(ev.kind);
        if (ev.kind === "tool_called") {
          afterToolCalled = true;
        }
      },
    });
    await rt.dispose();

    expect(receivedKinds).toEqual(["tool_called"]);
    expect(res).toEqual({
      kind: "aborted",
      abort_reason: "kill",
      usage: { input_tokens: 45, output_tokens: 12 },
    });
  });
});
