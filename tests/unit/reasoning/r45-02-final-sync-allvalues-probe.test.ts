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
const SECRET = ["r45", "rot", "sync", "01"].join("-");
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
function makeTurnReq(suffix: string, tools: TurnRequest["allowed_tools"], phase: TurnRequest["phase"]): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return { goal_id: GOAL_A, turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`, phase, attempt: 1, awaiting_seq: 1, allowed_tools: tools, context, budget_remaining_tokens: 100000, deadline_ms: 15_000 };
}
function clock(): MonotonicClock {
  return { now: () => performance.now() };
}
function stopProvider(summary: string, invalid = false): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r45-02-probe.local",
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
      tool_calls: [{
        id: "s1",
        name: "stop",
        raw_arguments: invalid
          ? { reason_code: "bad_input", summary, extra: 42 }
          : { reason_code: "bad_input", summary },
      }],
      usage: { input_tokens: 10, output_tokens: 5 },
      usage_present: true,
      stop_reason: "tool_use",
    }),
  };
}
function inCoherenceProbe(): boolean {
  return (new Error().stack ?? "").includes("final-delivery-secret-coherence.ts");
}
function inOuterScriptedProbe(): boolean {
  const stack = new Error().stack ?? "";
  return inCoherenceProbe()
    && stack.includes("adapters/pi/scripted.ts")
    && !stack.includes("adapters/pi/runtime.ts");
}

// rotatable, no snapshotSync, no synchronous version. The coherence probe is the only read that
// sees the rotated secret or the throw. Earlier runtime reads stay empty so delivery reaches that probe.
function probeSecrets(onProbe: () => string[]): SecretProvider {
  return {
    rotatable: true,
    get: () => undefined,
    allValues: () => {
      if (inCoherenceProbe()) return onProbe();
      return [];
    },
  } as SecretProvider;
}
function outerProbeSecrets(onProbe: () => string[]): SecretProvider {
  return {
    rotatable: true,
    get: () => undefined,
    allValues: () => {
      if (inOuterScriptedProbe()) return onProbe();
      return [];
    },
  } as SecretProvider;
}
function makePi(provider: LLMProvider, secrets: SecretProvider) {
  return AgentRuntimeFactory.create("pi", {
    provider,
    goalView: makeGoalView(),
    breakers: new BreakerRegistry(clock()),
    clock: clock(),
    secrets,
    logger: makeLogger(),
    max_steps: 1,
  });
}
function makeScripted(secrets: SecretProvider) {
  return AgentRuntimeFactory.create("scripted", {
    script: {
      script_version: 1,
      phases: {
        classify: [{ steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: `saw ${SECRET}` } }] }] }],
      },
    },
    turnIndex: { async targetOf() { return { origin: "fixture", fixture: "fix-math", scenario: "s1" }; }, async countTurnsStartedBefore() { return 0; } },
    goalView: makeGoalView(),
    breakers: new BreakerRegistry(clock()),
    secrets,
    logger: makeLogger(),
    clock: clock(),
  });
}

describe("R45-02 (A1 #2 + A2 #2): final sync allValues() probe is the delivery authority", () => {
  it("(a) Pi: final sync allValues() adds a rotated secret -> events and Decision are re-scrubbed, 0 plaintext", async () => {
    const events: TurnEvent[] = [];
    let probes = 0;
    const rt = makePi(stopProvider(`saw ${SECRET}`), probeSecrets(() => {
      probes += 1;
      return [SECRET];
    }));
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("452A", ["stop"], "dispatch"),
        signal: new AbortController().signal,
        onEvent: async (ev) => { events.push(ev); },
      });
      const blob = `${JSON.stringify(res)}\n${JSON.stringify(events)}`;
      expect(probes, "coherence probe ran").toBeGreaterThan(0);
      expect(blob.includes(SECRET), `kind=${res.kind} events=${events.length} final sync secret was discarded`).toBe(false);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : res.kind === "aborted" ? res.abort_reason : ""}`).toBe("decision");
      expect(JSON.stringify(res)).toContain(REDACTED);
      expect(JSON.stringify(events)).toContain(REDACTED);
    } finally {
      await rt.dispose();
    }
  });

  it("(b) Pi: final sync allValues() adds a rotated secret -> failure preview is re-scrubbed, 0 plaintext", async () => {
    const events: TurnEvent[] = [];
    const rt = makePi(stopProvider(`saw ${SECRET}`, true), probeSecrets(() => [SECRET]));
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("452B", ["stop"], "dispatch"),
        signal: new AbortController().signal,
        onEvent: async (ev) => { events.push(ev); },
      });
      const blob = `${JSON.stringify(res)}\n${JSON.stringify(events)}`;
      expect(blob.includes(SECRET), `kind=${res.kind} preview leaked after the final sync read`).toBe(false);
      expect(res.kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.detail).toBe("invalid_arguments");
        expect(res.invalid_args_preview ?? "").toContain(REDACTED);
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(c) Scripted: final sync allValues() adds a rotated secret -> outer exit refuses, 0 plaintext", async () => {
    vi.stubEnv("NODE_ENV", "test");
    let outerProbes = 0;
    const rt = makeScripted(outerProbeSecrets(() => {
      outerProbes += 1;
      return [SECRET];
    }));
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("452C", ["classify", "stop"], "classify"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(outerProbes, "outer coherence probe ran").toBeGreaterThan(0);
      expect(JSON.stringify(res).includes(SECRET), `kind=${res.kind} scripted final exit leaked the rotated secret`).toBe(false);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`).toBe("failed");
      if (res.kind === "failed") {
        expect(res.detail).toBe("adapter_internal_error");
        expect(res.invalid_args_preview).toBeNull();
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(d) Pi: final sync allValues() throws -> refuse, 0 plaintext Decision", async () => {
    const events: TurnEvent[] = [];
    const rt = makePi(stopProvider(`saw ${SECRET}`), probeSecrets(() => {
      throw new Error("r45_final_allvalues");
    }));
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("452D", ["stop"], "dispatch"),
        signal: new AbortController().signal,
        onEvent: async (ev) => { events.push(ev); },
      });
      const blob = `${JSON.stringify(res)}\n${JSON.stringify(events)}`;
      expect(blob.includes(SECRET), `kind=${res.kind} a throwing final read still delivered`).toBe(false);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`).toBe("failed");
      if (res.kind === "failed") {
        expect(res.detail).toBe("adapter_internal_error");
        expect(res.invalid_args_preview).toBeNull();
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(e) Scripted: final sync allValues() throws -> outer exit refuses, 0 plaintext", async () => {
    vi.stubEnv("NODE_ENV", "test");
    let outerProbes = 0;
    const rt = makeScripted(outerProbeSecrets(() => {
      outerProbes += 1;
      throw new Error("r45_final_allvalues");
    }));
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("452E", ["classify", "stop"], "classify"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(outerProbes, "outer coherence probe ran").toBeGreaterThan(0);
      expect(JSON.stringify(res).includes(SECRET), `kind=${res.kind} throwing outer read still delivered`).toBe(false);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`).toBe("failed");
      if (res.kind === "failed") {
        expect(res.detail).toBe("adapter_internal_error");
        expect(res.invalid_args_preview).toBeNull();
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(f) fixed async provider (rotatable omitted) still delivers a Decision", async () => {
    const secrets: SecretProvider = { get: () => undefined, allValues: () => Promise.resolve([]) };
    const rt = makePi(stopProvider("ok"), secrets);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("452F", ["stop"], "dispatch"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : res.kind === "aborted" ? res.abort_reason : ""}`).toBe("decision");
    } finally {
      await rt.dispose();
    }
  });
});
