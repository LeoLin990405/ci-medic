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
const LEAK = ["sk", "ant", "r40", "chg", "05"].join("-");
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
function stopProvider(): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r40-05-changed.local",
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
      tool_calls: [{ id: "s1", name: "stop", raw_arguments: { reason_code: "bad_input", summary: `saw ${LEAK}` } }],
      usage: { input_tokens: 10, output_tokens: 5 },
      usage_present: true,
      stop_reason: "tool_use",
    }),
  };
}

// A ONE-SHOT recoverable credential rotation lands in emitEvent's final sync secret commit (the
// sink-snapshot read 13 of the first tool_called delivery): the epoch bumps -> verdict "changed".
// The rotation is stable afterwards, so the bounded sanitization loop must re-sanitize and deliver
// each required event exactly once (sanitized) plus the Decision — NOT collapse "changed" into a
// false delivery that the caller records as adapter_internal_error (R31 internal_error).
describe("R40-05 (A1 #5 + A1/A2 Important): recoverable 'changed' rotation re-sanitizes and delivers required tool events", () => {
  it("rotation at the tool_called final commit -> tool_called + tool_returned delivered once each (sanitized), Decision, 0 adapter_internal_error", async () => {
    let reads = 0;
    let rotated = false;
    const events: TurnEvent[] = [];
    const clock: MonotonicClock = { now: () => performance.now() };
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        reads += 1;
        if (reads === 13) rotated = true;
        return rotated ? [LEAK] : [];
      },
    };
    const rt = AgentRuntimeFactory.create("pi", { provider: stopProvider(), goalView: makeGoalView(), breakers: new BreakerRegistry(clock), clock, secrets, logger: makeLogger(), max_steps: 1 });
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("405A"), signal: new AbortController().signal, onEvent: async (ev) => { events.push(ev); } });
      expect(rotated, `reads=${reads} rotation fired at the final commit`).toBe(true);
      const called = events.filter((e) => e.kind === "tool_called" && e.tool === "stop");
      const returned = events.filter((e) => e.kind === "tool_returned" && e.tool === "stop");
      expect(called.length, `reads=${reads} kind=${res.kind} events=${JSON.stringify(events)} tool_called delivered exactly once`).toBe(1);
      expect(returned.length, `reads=${reads} kind=${res.kind} tool_returned delivered exactly once`).toBe(1);
      const leaked = events.filter((e) => JSON.stringify(e).includes(LEAK));
      expect(leaked.length, `leaked=${JSON.stringify(leaked)}`).toBe(0);
      expect(JSON.stringify(events)).toContain(REDACTED);
      expect(res.kind, `reads=${reads} kind=${res.kind} recoverable rotation must not fail the turn`).toBe("decision");
      expect(JSON.stringify(res).includes(LEAK), "result never leaks").toBe(false);
      expect(JSON.stringify(res)).toContain(REDACTED);
    } finally {
      await rt.dispose();
    }
  });
});
