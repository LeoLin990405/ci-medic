import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type Logger,
  type MonotonicClock,
  type SecretProvider,
  type TurnEvent,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const LEAK = ["sk", "ant", "r39", "emit", "01"].join("-");
const REDACTED = "[REDACTED:known_secret]";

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
  return { goal_id: GOAL_A, turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`, phase: "dispatch", attempt: 1, awaiting_seq: 1, allowed_tools: ["stop"], context, budget_remaining_tokens: 100000, deadline_ms: 15_000 };
}
function stopProvider(summary: string): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r39-01-emit.local",
    model: "claude-test",
    maxOutputTokens: 2048,
    marginPct: 10,
    marginAbs: 512,
    guardTokens: 2048,
    countTimeoutMs: 5000,
    attemptTimeoutMs: 30000,
    requiresApiKey: false,
    countInputTokens: async () => ({ ok: true, input_tokens: 10 }),
    stream: async () => ({
      ok: true,
      text: "",
      tool_calls: [{ id: "s1", name: "stop", raw_arguments: { reason_code: "bad_input", summary } }],
      usage: { input_tokens: 10, output_tokens: 5 },
      usage_present: true,
      stop_reason: "tool_use",
    }),
  };
}

// The first gated delivery is the stop tool_called event. Its caller-side final commit probe
// allValues() read (arm index F) is immediately followed by emitEvent's sink-start clock.now()
// sample, so arming a fault on read F lands that fault INSIDE the sink-start clock call.
// R39-03 consumes the probe directly (no second commit read), shifting F from 13 to 12.
const ARM = 12;

describe("R39-01 (A1 #2 + A2 #1): no injectable clock.now() between final secret commit and req.onEvent", () => {
  it("(a) clock.now() triggering sync kill at the sink-start sample -> 0 req.onEvent calls", async () => {
    const controller = new AbortController();
    let reads = 0;
    let armed = false;
    let readsAtFirstEvent = -1;
    let onEventCalls = 0;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        reads += 1;
        if (reads === ARM) armed = true;
        return [];
      },
    };
    const clock: MonotonicClock = {
      now: () => {
        if (armed) controller.abort("kill");
        return performance.now();
      },
    };
    const rt = AgentRuntimeFactory.create("pi", {
      provider: stopProvider("ok"),
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 1,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("391A"),
        signal: controller.signal,
        onEvent: async () => {
          onEventCalls += 1;
          if (readsAtFirstEvent < 0) readsAtFirstEvent = reads;
        },
      });
      expect(armed, `reads=${reads} arm reached`).toBe(true);
      expect(onEventCalls, `reads=${reads} readsAtFirstEvent=${readsAtFirstEvent} kind=${res.kind}`).toBe(0);
      expect(res.kind).toBe("aborted");
      if (res.kind === "aborted") expect(res.abort_reason).toBe("kill");
    } finally {
      await rt.dispose();
    }
  });

  it("(b) clock.now() rotating secrets at the sink-start sample -> 0 plaintext secret in delivered events", async () => {
    let reads = 0;
    let armed = false;
    let rotated = false;
    const events: TurnEvent[] = [];
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        reads += 1;
        if (reads === ARM) armed = true;
        return rotated ? [LEAK] : [];
      },
    };
    const clock: MonotonicClock = {
      now: () => {
        if (armed) rotated = true;
        return performance.now();
      },
    };
    const rt = AgentRuntimeFactory.create("pi", {
      provider: stopProvider(`saw ${LEAK}`),
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock),
      clock,
      secrets,
      logger: makeLogger(),
      max_steps: 1,
    });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("391B"),
        signal: new AbortController().signal,
        onEvent: async (ev) => { events.push(ev); },
      });
      expect(rotated, `reads=${reads} rotation ran inside clock.now()`).toBe(true);
      const leaked = events.filter((e) => JSON.stringify(e).includes(LEAK));
      expect(leaked.length, `reads=${reads} kind=${res.kind} leaked=${JSON.stringify(leaked)}`).toBe(0);
      expect(JSON.stringify(res).includes(LEAK), `kind=${res.kind}`).toBe(false);
      // R40-05 (A1 #5 + A1/A2 Important): non-vacuous success path — the recoverable rotation must
      // re-sanitize and deliver each required event exactly once plus the Decision, not pass on [].
      const called = events.filter((e) => e.kind === "tool_called" && e.tool === "stop");
      const returned = events.filter((e) => e.kind === "tool_returned" && e.tool === "stop");
      expect(called.length, `reads=${reads} kind=${res.kind} tool_called delivered exactly once`).toBe(1);
      expect(returned.length, `reads=${reads} kind=${res.kind} tool_returned delivered exactly once`).toBe(1);
      expect(JSON.stringify(events)).toContain(REDACTED);
      expect(res.kind, `reads=${reads} kind=${res.kind}`).toBe("decision");
      expect(JSON.stringify(res)).toContain(REDACTED);
    } finally {
      await rt.dispose();
    }
  });
});
