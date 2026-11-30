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
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
// Synthetic credential assembled at runtime so no secret-like literal enters the git object scan.
const LEAK = ["sk", "ant", "r37", "rot", "02"].join("-");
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
function makeTurnReq(suffix: string, tools: TurnRequest["allowed_tools"], phase: TurnRequest["phase"] = "dispatch"): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return { goal_id: GOAL_A, turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`, phase, attempt: 1, awaiting_seq: 1, allowed_tools: tools, context, budget_remaining_tokens: 100000, deadline_ms: 15_000 };
}
function stopProvider(): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r37-02-epoch.local",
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
function makePiRuntime(provider: LLMProvider, secrets: SecretProvider, clock: MonotonicClock) {
  return AgentRuntimeFactory.create("pi", { provider, goalView: makeGoalView(), breakers: new BreakerRegistry(clock), clock, secrets, logger: makeLogger(), max_steps: 1 });
}
function makeScriptedRuntime(secrets: SecretProvider, clock: MonotonicClock) {
  return AgentRuntimeFactory.create("scripted", {
    script: { script_version: 1, phases: { classify: [{ steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: `saw ${LEAK}` } }] }] }] } },
    turnIndex: { async targetOf() { return { origin: "fixture", fixture: "fix-math", scenario: "s1" }; }, async countTurnsStartedBefore() { return 0; } },
    goalView: makeGoalView(), breakers: new BreakerRegistry(clock), secrets, logger: makeLogger(), clock,
  });
}

// Returns the old snapshot until the `armRead`-th allValues() call, then a DELAYED Promise carrying the
// newly rotated secret. A commit gate that attaches `.then` and delivers immediately against the stale
// epoch leaks the raw secret; the pending snapshot must be awaited and bound to the sanitized epoch.
function delayedRotationSecrets(armRead: number): { secrets: SecretProvider; reads: () => number; rotated: () => boolean } {
  let reads = 0;
  let rotated = false;
  const secrets: SecretProvider = {
    get: () => undefined,
    allValues: () => {
      reads += 1;
      if (reads >= armRead) {
        rotated = true;
        return Promise.resolve([LEAK]);
      }
      return [];
    },
  };
  return { secrets, reads: () => reads, rotated: () => rotated };
}

// Returns the old snapshot until the `armRead`-th allValues() call, then a Promise that REJECTS. The
// final snapshot cannot be confirmed -> fail closed with a sanitized/empty preview (zero leaked secret).
function rejectingSecrets(armRead: number): { secrets: SecretProvider; reads: () => number; rejected: () => boolean } {
  let reads = 0;
  let rejected = false;
  const secrets: SecretProvider = {
    get: () => undefined,
    allValues: () => {
      reads += 1;
      if (reads >= armRead) {
        rejected = true;
        return Promise.reject(new Error("secret store fault"));
      }
      return [];
    },
  };
  return { secrets, reads: () => reads, rejected: () => rejected };
}

describe("R37-02 (A1 #2 + A2 #3): epoch-bound confirmed secret snapshot before any event/Decision/preview", () => {
  it("(a) pi Decision: a delayed final Promise carrying a newly rotated secret is confirmed before delivery (no raw leak)", async () => {
    const clock: MonotonicClock = { now: () => performance.now() };
    // Read 26 is the decision delivery's final commit allValues() read.
    const { secrets, reads, rotated } = delayedRotationSecrets(26);
    const rt = makePiRuntime(stopProvider(), secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("372A", ["stop"]), signal: new AbortController().signal, onEvent: async () => {} });
      expect(rotated(), `reads=${reads()} the delayed rotation Promise was returned`).toBe(true);
      expect(JSON.stringify(res).includes(LEAK), `reads=${reads()} kind=${res.kind} result never leaks the rotated secret`).toBe(false);
      if (res.kind === "decision") {
        expect(JSON.stringify(res)).toContain(REDACTED);
      } else {
        expect(["failed", "aborted"]).toContain(res.kind);
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(b) pi Decision: a rejecting final snapshot fails closed (adapter_internal_error, empty preview, zero leak)", async () => {
    const clock: MonotonicClock = { now: () => performance.now() };
    const { secrets, reads, rejected } = rejectingSecrets(26);
    const rt = makePiRuntime(stopProvider(), secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("372B", ["stop"]), signal: new AbortController().signal, onEvent: async () => {} });
      expect(rejected(), `reads=${reads()} the final snapshot rejected`).toBe(true);
      expect(res.kind, `reads=${reads()} kind=${res.kind}`).toBe("failed");
      if (res.kind === "failed") {
        expect(res.detail).toBe("adapter_internal_error");
        expect(res.invalid_args_preview ?? null).toBeNull();
      }
      expect(JSON.stringify(res).includes(LEAK), "failed result never leaks the secret").toBe(false);
    } finally {
      await rt.dispose();
    }
  });

  it("(c) pi onEvent: a delayed final Promise carrying a newly rotated secret is confirmed before the tool_called event (no raw leak)", async () => {
    const clock: MonotonicClock = { now: () => performance.now() };
    // Read 12 is the first tool_called event delivery's final commit allValues() read.
    const { secrets, reads, rotated } = delayedRotationSecrets(12);
    const rt = makePiRuntime(stopProvider(), secrets, clock);
    await rt.start();
    const events: string[] = [];
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("372C", ["stop"]), signal: new AbortController().signal, onEvent: async (ev) => { events.push(JSON.stringify(ev)); } });
      expect(rotated(), `reads=${reads()} the delayed rotation Promise was returned`).toBe(true);
      const leaked = events.filter((e) => e.includes(LEAK));
      expect(leaked.length, `post-rotation events must be redacted: ${leaked.join(" | ")}`).toBe(0);
      expect(JSON.stringify(res).includes(LEAK), "result never leaks").toBe(false);
    } finally {
      await rt.dispose();
    }
  });

  it("(d) scripted Decision: a delayed final Promise carrying a newly rotated secret in the outer await window is confirmed before delivery (no raw leak)", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const clock: MonotonicClock = { now: () => performance.now() };
    // Read 31 is the outer scripted gate's final synchronous commit allValues() read.
    const { secrets, reads, rotated } = delayedRotationSecrets(31);
    const rt = makeScriptedRuntime(secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("372D", ["classify", "stop"], "classify"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(rotated(), `reads=${reads()} the delayed rotation Promise was returned`).toBe(true);
      expect(JSON.stringify(res).includes(LEAK), `reads=${reads()} kind=${res.kind} result never leaks the rotated secret`).toBe(false);
      if (res.kind === "decision") {
        expect(JSON.stringify(res)).toContain(REDACTED);
      } else {
        expect(["failed", "aborted"]).toContain(res.kind);
      }
    } finally {
      await rt.dispose();
    }
  });
});
