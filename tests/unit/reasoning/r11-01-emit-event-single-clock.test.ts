import { describe, expect, it } from "vitest";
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

function turnId(n: number): string {
  return `turn_01ARZ3NDEKTSV4RRFFQ69GJ${String(n).padStart(2, "0")}`;
}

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
    async getGoal(goal_id) {
      return {
        goal_id,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "fixture",
        state: "classify",
        objective: "fix bug",
        allowed_scope: ["src/**"],
        evidence: [],
        budget: { max_tokens: 200000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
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

function makeContext(): BuiltContext {
  return {
    prompt_version: "p1",
    system: "prompt_version: p1\nYou are CI Medic.",
    user: "state: classify",
  };
}

function makeTurnReq(idNum: number, overrides: Partial<TurnRequest> = {}): TurnRequest {
  return {
    goal_id: GOAL_A,
    turn_id: turnId(idNum),
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["classify", "stop"],
    context: makeContext(),
    budget_remaining_tokens: 100000,
    deadline_ms: 12_000,
    ...overrides,
  };
}

function makeInstantDecisionProvider(onStreamDone: () => void): LLMProvider {
  return {
    providerId: "openai",
    hostKey: "r11-emit-clock.local",
    model: "gpt-test",
    maxOutputTokens: 512,
    marginPct: 0,
    marginAbs: 0,
    guardTokens: 0,
    countTimeoutMs: 5000,
    attemptTimeoutMs: 5000,
    requiresApiKey: false,
    countsLocally: true,
    async countInputTokens() {
      return { ok: true, input_tokens: 25 };
    },
    async stream() {
      onStreamDone();
      return {
        ok: true,
        text: "",
        tool_calls: [{ id: "call_1", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
        usage: { input_tokens: 25, output_tokens: 10 },
        stop_reason: "tool_use",
      };
    },
  };
}

describe("R11-01 (Auditor 1 #1): single monotonic clock sample in emitEvent aborts before invoking onEvent", () => {
  it("invokes onEvent 0 times and aborts immediately with turn_timeout when clock hits now === deadlineAt or now > deadlineAt on emitEvent entry", async () => {
    for (const [idx, boundaryValue] of ([12_000, 12_001] as const).entries()) {
      let streamDone = false;
      let postStreamRead = 0;
      const clock: MonotonicClock = {
        now() {
          if (!streamDone) return 0;
          postStreamRead += 1;
          // Read 1: streamFn post-step check; Read 2: emitEvent entry!
          if (postStreamRead === 1) return 11_990;
          return boundaryValue;
        },
      };

      const provider = makeInstantDecisionProvider(() => {
        streamDone = true;
      });
      const rt = AgentRuntimeFactory.create("pi", {
        provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(clock),
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
        clock,
      });
      await rt.start();

      let onEventCalls = 0;
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(1 + idx, { deadline_ms: 12_000 }),
        signal: new AbortController().signal,
        onEvent: async () => {
          onEventCalls += 1;
        },
      });
      await rt.dispose();

      expect(onEventCalls, `boundary=${boundaryValue}: onEvent must not be invoked`).toBe(0);
      expect(res.kind).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("turn_timeout");
      }
    }
  });

  it("uses a single clock read in emitEvent so a clock crossing deadlineAt on consecutive reads NEVER invokes onEvent after deadlineAt (both 12000 and 12001)", async () => {
    for (const [idx, crossedValue] of ([12_000, 12_001] as const).entries()) {
      // Reproduces Auditor 1 #1 directly: deadlineAt=12000;
      // Read 1 (streamFn:948) = 11990;
      // Read 2 (emitEvent read #1) = 11999 (< 12000);
      // Read 3 (emitEvent read #2 in buggy R10 / post-event sample in fixed R11) = crossedValue (>= 12000).
      let streamDone = false;
      let postStreamRead = 0;
      let lastObservedNow = 0;
      const clock: MonotonicClock = {
        now() {
          if (!streamDone) {
            lastObservedNow = 0;
            return 0;
          }
          postStreamRead += 1;
          if (postStreamRead === 1) lastObservedNow = 11_990;
          else if (postStreamRead === 2) lastObservedNow = 11_999;
          else lastObservedNow = crossedValue;
          return lastObservedNow;
        },
      };

      const provider = makeInstantDecisionProvider(() => {
        streamDone = true;
      });
      const rt = AgentRuntimeFactory.create("pi", {
        provider,
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(clock),
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
        clock,
      });
      await rt.start();

      const observedAtCallbacks: Array<{ kind: TurnEvent["kind"]; clockAtInvoke: number; aborted: boolean }> = [];
      const res = await rt.runtime.runTurn({
        ...makeTurnReq(10 + idx, { deadline_ms: 12_000 }),
        signal: new AbortController().signal,
        onEvent: async (ev, sinkSignal) => {
          observedAtCallbacks.push({
            kind: ev.kind,
            clockAtInvoke: lastObservedNow,
            aborted: sinkSignal.aborted,
          });
        },
      });
      await rt.dispose();

      expect(res.kind).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("turn_timeout");
      }
      // Every callback that actually ran MUST have been authorized by a clock reading strictly < 12000!
      // In buggy R10, observedAtCallbacks[0].clockAtInvoke was 12000/12001 with aborted=false.
      for (const obs of observedAtCallbacks) {
        expect(obs.clockAtInvoke, `crossed=${crossedValue}: onEvent(${obs.kind}) invoked after deadlineAt`).toBeLessThan(12_000);
      }
      expect(observedAtCallbacks.some((o) => o.kind === "tool_returned")).toBe(false);
    }
  });
});
