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
// Synthetic credentials are assembled at runtime so no secret-like literal enters the git object scan.
const LEAK = ["sk", "ant", "r41", "snap", "01"].join("-");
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
    hostKey: "r41-01-snapshot.local",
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
    hostKey: "r41-01-snapshot.local",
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

// R41-01 (A2 #1): the final-commit PROBE read returns a clean deferred snapshot ([]), so the deferred
// commit helper confirms "deliver". The delivery-boundary RE-READ (the very next allValues() call,
// consumed by reverifyDeferredCommitSync) itself returns a NEW Promise. The buggy path only attaches a
// rejection sink to that re-read Promise and still returns "deliver", so a rotation published in that
// re-read snapshot (LEAK) or a rejection never blocks delivery. The fix must resolve the re-read Promise
// cleanly AND bind/confirm it at the exact delivery frame (rotation -> re-sanitize; rejection -> fail closed).
function deferredProbeAndReRead(
  probeRead: number,
  reReadMode: "rotate" | "reject",
): { secrets: SecretProvider; reads: () => number; probeHits: () => number; reReadHits: () => number } {
  let reads = 0;
  let probeHits = 0;
  let reReadHits = 0;
  const secrets: SecretProvider = {
    get: () => undefined,
    allValues: () => {
      reads += 1;
      if (reads === probeRead) {
        probeHits += 1;
        return Promise.resolve([]);
      }
      if (reads === probeRead + 1) {
        reReadHits += 1;
        return reReadMode === "rotate"
          ? Promise.resolve([LEAK])
          : Promise.reject(new Error("r41_re_read_reject"));
      }
      return [];
    },
  };
  return { secrets, reads: () => reads, probeHits: () => probeHits, reReadHits: () => reReadHits };
}

describe("R41-01 (A2 #1): fail-closed async allValues() secret snapshot verification at final delivery", () => {
  it("(a) pi Decision: deferred delivery re-read rotates to a new secret -> 0 plaintext leak (re-sanitized)", async () => {
    const { secrets, reads, probeHits, reReadHits } = deferredProbeAndReRead(28, "rotate");
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = makePi(stopProvider(`saw ${LEAK}`), secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("411A", ["stop"]), signal: new AbortController().signal, onEvent: async () => {} });
      expect(probeHits(), `reads=${reads()} deferred probe reached`).toBeGreaterThan(0);
      expect(reReadHits(), `reads=${reads()} deferred delivery re-read reached`).toBeGreaterThan(0);
      expect(JSON.stringify(res).includes(LEAK), `reads=${reads()} kind=${res.kind} rotated re-read must not leak`).toBe(false);
      expect(res.kind, `reads=${reads()} kind=${res.kind} re-sanitized Decision delivered`).toBe("decision");
      expect(JSON.stringify(res)).toContain(REDACTED);
    } finally {
      await rt.dispose();
    }
  });

  it("(b) pi onEvent: deferred delivery re-read rotates to a new secret -> 0 plaintext secret in events", async () => {
    const { secrets, reads, probeHits, reReadHits } = deferredProbeAndReRead(12, "rotate");
    const clock: MonotonicClock = { now: () => performance.now() };
    const events: TurnEvent[] = [];
    const rt = makePi(stopProvider(`saw ${LEAK}`), secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("411B", ["stop"]), signal: new AbortController().signal, onEvent: async (ev) => { events.push(ev); } });
      expect(probeHits(), `reads=${reads()} deferred probe reached`).toBeGreaterThan(0);
      expect(reReadHits(), `reads=${reads()} deferred delivery re-read reached`).toBeGreaterThan(0);
      const leaked = events.filter((e) => JSON.stringify(e).includes(LEAK));
      expect(leaked.length, `reads=${reads()} kind=${res.kind} leaked=${JSON.stringify(leaked)}`).toBe(0);
      const called = events.filter((e) => e.kind === "tool_called" && e.tool === "stop");
      const returned = events.filter((e) => e.kind === "tool_returned" && e.tool === "stop");
      expect(called.length, `reads=${reads()} kind=${res.kind} tool_called delivered exactly once`).toBe(1);
      expect(returned.length, `reads=${reads()} kind=${res.kind} tool_returned delivered exactly once`).toBe(1);
      expect(JSON.stringify(events)).toContain(REDACTED);
    } finally {
      await rt.dispose();
    }
  });

  it("(c) pi failure preview: deferred delivery re-read rotates to a new secret -> 0 plaintext secret in preview", async () => {
    const { secrets, reads, probeHits, reReadHits } = deferredProbeAndReRead(20, "rotate");
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = makePi(invalidStopProvider(), secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("411C", ["stop"]), signal: new AbortController().signal, onEvent: async () => {} });
      expect(probeHits(), `reads=${reads()} deferred probe reached`).toBeGreaterThan(0);
      expect(reReadHits(), `reads=${reads()} deferred delivery re-read reached`).toBeGreaterThan(0);
      expect(JSON.stringify(res).includes(LEAK), `reads=${reads()} kind=${res.kind} rotated re-read preview must not leak`).toBe(false);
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

  it("(d) pi Decision: deferred delivery re-read rejects -> fail closed, 0 Decision delivered", async () => {
    const { secrets, reads, probeHits, reReadHits } = deferredProbeAndReRead(28, "reject");
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = makePi(stopProvider("ok"), secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("411D", ["stop"]), signal: new AbortController().signal, onEvent: async () => {} });
      expect(probeHits(), `reads=${reads()} deferred probe reached`).toBeGreaterThan(0);
      expect(reReadHits(), `reads=${reads()} rejecting delivery re-read reached`).toBeGreaterThan(0);
      expect(res.kind, `reads=${reads()} kind=${res.kind} rejecting re-read must fail closed`).not.toBe("decision");
      expect(res.kind, `reads=${reads()} kind=${res.kind}`).toBe("failed");
      if (res.kind === "failed") {
        expect(res.failure).toBe("llm_unavailable");
        expect(res.detail).toBe("adapter_internal_error");
      }
    } finally {
      await rt.dispose();
    }
  });
});

// Scripted outer public boundary: the final allValues() read returns a deferred snapshot that resolves
// cleanly to [], but a rotation publishes LEAK during resolution. The buggy path awaits the Promise and
// then uses that stale [] snapshot directly at the return point WITHOUT a synchronous re-confirmation, so
// the inner Decision (sanitized against []) ships LEAK plaintext. The fix re-confirms synchronously at the
// exact delivery frame: a changed snapshot fails closed.
function makeScripted(secrets: SecretProvider, clock: MonotonicClock) {
  return AgentRuntimeFactory.create("scripted", {
    script: { script_version: 1, phases: { classify: [{ steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: `saw ${LEAK}` } }] }] }] } },
    turnIndex: { async targetOf() { return { origin: "fixture", fixture: "fix-math", scenario: "s1" }; }, async countTurnsStartedBefore() { return 0; } },
    goalView: makeGoalView(), breakers: new BreakerRegistry(clock), secrets, logger: makeLogger(), clock,
  });
}
function scriptedReq(suffix: string): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return { goal_id: GOAL_A, turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`, phase: "classify", attempt: 1, awaiting_seq: 1, allowed_tools: ["classify", "stop"], context, budget_remaining_tokens: 100000, deadline_ms: 15_000 };
}
async function calibrateScriptedFinalRead(clock: MonotonicClock): Promise<number> {
  let reads = 0;
  const secrets: SecretProvider = { get: () => undefined, allValues: () => { reads += 1; return []; } };
  const rt = makeScripted(secrets, clock);
  await rt.start();
  try {
    const res = await rt.runtime.runTurn({ ...scriptedReq("411CAL"), signal: new AbortController().signal, onEvent: async () => {} });
    expect(res.kind, `calibration reads=${reads}`).toBe("decision");
    return reads;
  } finally {
    await rt.dispose();
  }
}

describe("R41-01 (A2 #1): scripted outer async final snapshot re-confirmed at the delivery point", () => {
  it("(e) scripted Decision: async final snapshot rotates during resolution -> 0 plaintext leak (fail closed)", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const clock: MonotonicClock = { now: () => performance.now() };
    const n = await calibrateScriptedFinalRead(clock);
    let reads = 0;
    let finalHits = 0;
    let rotated = false;
    const secrets: SecretProvider = {
      get: () => undefined,
      allValues: () => {
        reads += 1;
        if (reads === n) {
          finalHits += 1;
          rotated = true;
          return Promise.resolve([]);
        }
        return rotated ? [LEAK] : [];
      },
    };
    const rt = makeScripted(secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...scriptedReq("411E"), signal: new AbortController().signal, onEvent: async () => {} });
      expect(finalHits, `reads=${reads} n=${n} async final read reached`).toBeGreaterThan(0);
      expect(JSON.stringify(res).includes(LEAK), `reads=${reads} n=${n} kind=${res.kind} rotated async final snapshot must not leak`).toBe(false);
      expect(res.kind, `reads=${reads} n=${n} kind=${res.kind} stale async snapshot fails closed`).not.toBe("decision");
    } finally {
      await rt.dispose();
    }
  });
});
