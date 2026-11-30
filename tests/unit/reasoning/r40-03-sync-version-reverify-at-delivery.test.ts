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
const LEAK = ["sk", "ant", "r40", "ver", "03"].join("-");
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
    hostKey: "r40-03-version.local",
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
    hostKey: "r40-03-version.local",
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

// The final-commit probe read (index probeRead) returns a DEFERRED snapshot. The authoritative
// provider version is bumped by a microtask queued from the FIRST getVersion() call after the probe
// is armed — i.e. the version check INSIDE finalDeferredSecretCommitCheck. That microtask runs after
// the helper's confirmation but BEFORE the caller resumes from its await, so a caller that delivers
// on the stale "deliver" verdict ships content approved against the old credential version. The
// rotated snapshot (published with the bump) carries LEAK, which the pre-rotation sanitization never
// saw; only a synchronous version re-verification at the exact delivery point catches it.
function versionGapSecrets(probeRead: number): { secrets: SecretProvider; reads: () => number; bumpRan: () => boolean; rotated: () => boolean } {
  let reads = 0;
  let ver = 1;
  let probeArmed = false;
  let bumpQueued = false;
  let bumpRan = false;
  let rotated = false;
  const secrets: SecretProvider = {
    get: () => undefined,
    getVersion: () => {
      if (probeArmed && !bumpQueued) {
        bumpQueued = true;
        queueMicrotask(() => { ver += 1; rotated = true; bumpRan = true; });
      }
      return ver;
    },
    allValues: () => {
      reads += 1;
      if (reads === probeRead) {
        probeArmed = true;
        return Promise.resolve(rotated ? [LEAK] : []);
      }
      return rotated ? [LEAK] : [];
    },
  };
  return { secrets, reads: () => reads, bumpRan: () => bumpRan, rotated: () => rotated };
}

describe("R40-03 (A1 #3 + A2 #3): synchronous credential-version re-verification at the exact delivery point", () => {
  it("(a) Decision: version changes between async confirmation and the caller's sync delivery -> 0 plaintext leak", async () => {
    const { secrets, reads, bumpRan, rotated } = versionGapSecrets(28);
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = makePi(stopProvider(`saw ${LEAK}`), secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("403A"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(bumpRan(), `reads=${reads()} version bump ran in the confirmation->delivery gap`).toBe(true);
      expect(rotated(), `reads=${reads()} rotated snapshot published`).toBe(true);
      expect(JSON.stringify(res).includes(LEAK), `reads=${reads()} kind=${res.kind} stale-version Decision must not leak`).toBe(false);
      if (res.kind === "decision") expect(JSON.stringify(res)).toContain(REDACTED);
    } finally {
      await rt.dispose();
    }
  });

  it("(b) onEvent: version changes between async confirmation and the caller's sync delivery -> 0 plaintext secret in events", async () => {
    const { secrets, reads, bumpRan, rotated } = versionGapSecrets(13);
    const clock: MonotonicClock = { now: () => performance.now() };
    const events: TurnEvent[] = [];
    const rt = makePi(stopProvider(`saw ${LEAK}`), secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("403B"), signal: new AbortController().signal, onEvent: async (ev) => { events.push(ev); } });
      expect(bumpRan(), `reads=${reads()} version bump ran in the confirmation->delivery gap`).toBe(true);
      expect(rotated(), `reads=${reads()} rotated snapshot published`).toBe(true);
      const leaked = events.filter((e) => JSON.stringify(e).includes(LEAK));
      expect(leaked.length, `reads=${reads()} kind=${res.kind} leaked=${JSON.stringify(leaked)}`).toBe(0);
      expect(JSON.stringify(res).includes(LEAK), `kind=${res.kind}`).toBe(false);
    } finally {
      await rt.dispose();
    }
  });

  it("(c) failure preview: version changes between async confirmation and the caller's sync delivery -> 0 plaintext secret in preview", async () => {
    const { secrets, reads, bumpRan, rotated } = versionGapSecrets(26);
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = makePi(invalidStopProvider(), secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("403C"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(bumpRan(), `reads=${reads()} version bump ran in the confirmation->delivery gap`).toBe(true);
      expect(rotated(), `reads=${reads()} rotated snapshot published`).toBe(true);
      expect(JSON.stringify(res).includes(LEAK), `reads=${reads()} kind=${res.kind} stale-version preview must not leak`).toBe(false);
      expect(res.kind, `reads=${reads()} kind=${res.kind}`).toBe("failed");
      if (res.kind === "failed") {
        expect(res.detail).toBe("invalid_arguments");
        expect(res.invalid_args_preview, "sanitized preview delivered").not.toBeNull();
      }
    } finally {
      await rt.dispose();
    }
  });
});
