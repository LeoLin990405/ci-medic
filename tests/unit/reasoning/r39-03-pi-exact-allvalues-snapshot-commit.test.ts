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
const LEAK = ["sk", "ant", "r39", "snap", "03"].join("-");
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
function makeTurnReq(suffix: string, tools: TurnRequest["allowed_tools"]): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return { goal_id: GOAL_A, turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`, phase: "dispatch", attempt: 1, awaiting_seq: 1, allowed_tools: tools, context, budget_remaining_tokens: 100000, deadline_ms: 15_000 };
}
function stopProvider(summary: string): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r39-03-snapshot.local",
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
function invalidStopProvider(): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r39-03-snapshot.local",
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
      tool_calls: [{ id: "s1", name: "stop", raw_arguments: { reason_code: "bad_input", summary: `saw ${LEAK}`, extra: 42 } }],
      usage: { input_tokens: 10, output_tokens: 5 },
      usage_present: true,
      stop_reason: "tool_use",
    }),
  };
}
function makePi(provider: LLMProvider, secrets: SecretProvider, clock: MonotonicClock) {
  return AgentRuntimeFactory.create("pi", { provider, goalView: makeGoalView(), breakers: new BreakerRegistry(clock), clock, secrets, logger: makeLogger(), max_steps: 1 });
}

// The final-commit probe read returns a deferred snapshot; every other read returns []. In the buggy
// path the probe Promise is discarded and a second [] read commits against the stale local epoch, so a
// secret present ONLY in the probe Promise leaks. The fix awaits & binds the exact probe snapshot.
function deferredAt(probeRead: number, value: string[]): { secrets: SecretProvider; reads: () => number; deferredHits: () => number } {
  let reads = 0;
  let deferredHits = 0;
  const secrets: SecretProvider = {
    get: () => undefined,
    allValues: () => {
      reads += 1;
      if (reads === probeRead) {
        deferredHits += 1;
        return Promise.resolve(value);
      }
      return [];
    },
  };
  return { secrets, reads: () => reads, deferredHits: () => deferredHits };
}

describe("R39-03 (A1 #3 + A2 #3): consume & await the exact allValues() snapshot at Pi final commit", () => {
  it("(a) Decision: final probe Promise returns a new secret -> 0 plaintext leak (re-sanitized)", async () => {
    const { secrets, reads, deferredHits } = deferredAt(28, [LEAK]);
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = makePi(stopProvider(`saw ${LEAK}`), secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("393A", ["stop"]), signal: new AbortController().signal, onEvent: async () => {} });
      expect(deferredHits(), `reads=${reads()} probe deferred read reached`).toBeGreaterThan(0);
      expect(JSON.stringify(res).includes(LEAK), `reads=${reads()} kind=${res.kind}`).toBe(false);
      // R40-05 (A1/A2 Important): non-vacuous success path — the re-sanitized Decision must actually
      // be delivered (an early failure no longer passes this test).
      expect(res.kind, `reads=${reads()} kind=${res.kind}`).toBe("decision");
      expect(JSON.stringify(res)).toContain(REDACTED);
    } finally {
      await rt.dispose();
    }
  });

  it("(b) onEvent: final probe Promise returns a new secret -> 0 plaintext secret in delivered events", async () => {
    const { secrets, reads, deferredHits } = deferredAt(12, [LEAK]);
    const clock: MonotonicClock = { now: () => performance.now() };
    const events: TurnEvent[] = [];
    const rt = makePi(stopProvider(`saw ${LEAK}`), secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("393B", ["stop"]), signal: new AbortController().signal, onEvent: async (ev) => { events.push(ev); } });
      expect(deferredHits(), `reads=${reads()} probe deferred read reached`).toBeGreaterThan(0);
      const leaked = events.filter((e) => JSON.stringify(e).includes(LEAK));
      expect(leaked.length, `reads=${reads()} kind=${res.kind} leaked=${JSON.stringify(leaked)}`).toBe(0);
      // R40-05 (A1/A2 Important): non-vacuous success path — the sanitized tool_called and
      // tool_returned events must actually be delivered (an empty event array no longer passes).
      const called = events.filter((e) => e.kind === "tool_called" && e.tool === "stop");
      const returned = events.filter((e) => e.kind === "tool_returned" && e.tool === "stop");
      expect(called.length, `reads=${reads()} kind=${res.kind} tool_called delivered exactly once`).toBe(1);
      expect(returned.length, `reads=${reads()} kind=${res.kind} tool_returned delivered exactly once`).toBe(1);
      expect(JSON.stringify(events)).toContain(REDACTED);
    } finally {
      await rt.dispose();
    }
  });

  it("(c) failure preview: final probe Promise returns a new secret -> 0 plaintext secret in preview", async () => {
    const { secrets, reads, deferredHits } = deferredAt(20, [LEAK]);
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = makePi(invalidStopProvider(), secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("393C", ["stop"]), signal: new AbortController().signal, onEvent: async () => {} });
      expect(deferredHits(), `reads=${reads()} probe deferred read reached`).toBeGreaterThan(0);
      expect(JSON.stringify(res).includes(LEAK), `reads=${reads()} kind=${res.kind}`).toBe(false);
      // R40-05 (A1/A2 Important): non-vacuous success path — the sanitized failure preview must
      // actually be delivered as invalid_arguments (an early adapter failure no longer passes).
      expect(res.kind, `reads=${reads()} kind=${res.kind}`).toBe("failed");
      if (res.kind === "failed") {
        expect(res.detail).toBe("invalid_arguments");
        expect(res.invalid_args_preview, "sanitized preview delivered").not.toBeNull();
        expect(res.invalid_args_preview ?? "").toContain(REDACTED);
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(d) Decision: final probe Promise rejects -> fail closed, 0 Decision delivered", async () => {
    let reads = 0;
    let hits = 0;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        reads += 1;
        if (reads === 28) { hits += 1; return Promise.reject(new Error("snapshot_refresh_failed")); }
        return [];
      },
    };
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = makePi(stopProvider("ok"), secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("393D", ["stop"]), signal: new AbortController().signal, onEvent: async () => {} });
      expect(hits, `reads=${reads} rejecting probe reached`).toBeGreaterThan(0);
      expect(res.kind, `reads=${reads} kind=${res.kind}`).not.toBe("decision");
    } finally {
      await rt.dispose();
    }
  });
});
