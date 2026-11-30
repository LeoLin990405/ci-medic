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
// Assembled at runtime. Longer than the 8-byte sensitive fragment and not a built-in key prefix.
const SECRET = ["r44", "ver", "snap", "01"].join("-");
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
    hostKey: "r44-02-version.local",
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

// The first delivery-frame snapshotSync() is a pre-check. The second one gates onEvent:
// it bumps the version and still returns the pre-rotation snapshot. A retry inside that
// same assess call then observes version 2 together with SECRET. A guard that samples
// version only before snapshotSync() delivers the stale snapshot. Scripted's outer frame
// keeps moving the version and must refuse.
const EMIT_GATE_READ = 2;
function rotatingSnapshotSecrets(): SecretProvider {
  let version = 1;
  let coherenceReads = 0;
  return {
    get: () => undefined,
    allValues: () => Promise.resolve([]),
    getVersion: () => version,
    snapshotSync: () => {
      const stack = new Error().stack ?? "";
      const inCoherence = stack.includes("final-delivery-secret-coherence.ts");
      const outer = stack.includes("adapters/pi/scripted.ts") && !stack.includes("adapters/pi/runtime.ts");
      if (!inCoherence) return { values: [], get: () => undefined };
      if (outer) {
        version += 1;
        return { values: [SECRET], get: () => undefined };
      }
      coherenceReads += 1;
      if (coherenceReads < EMIT_GATE_READ) {
        return { values: [], get: () => undefined };
      }
      if (coherenceReads === EMIT_GATE_READ) {
        version += 1;
        return { values: [], get: () => undefined };
      }
      return { values: [SECRET], get: () => undefined };
    },
  };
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

describe("R44-02 (A2 #2 + A1 #2): snapshot version bracket and fail-closed rotatable async providers", () => {
  it("(a) snapshotSync() bumps version mid-read -> Pi re-sanitizes Decision and onEvent, 0 secret bytes", async () => {
    const events: TurnEvent[] = [];
    const rt = makePi(stopProvider(`saw ${SECRET}`), rotatingSnapshotSecrets());
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("442A", ["stop"], "dispatch"),
        signal: new AbortController().signal,
        onEvent: async (ev) => { events.push(ev); },
      });
      const blob = `${JSON.stringify(res)}\n${JSON.stringify(events)}`;
      expect(blob.includes(SECRET), `kind=${res.kind} events=${events.length} version moved during snapshotSync and the stale snapshot was delivered`).toBe(false);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : res.kind === "aborted" ? res.abort_reason : ""}`).toBe("decision");
      expect(JSON.stringify(res)).toContain(REDACTED);
      expect(JSON.stringify(events)).toContain(REDACTED);
    } finally {
      await rt.dispose();
    }
  });

  it("(b) snapshotSync() bumps version mid-read -> Pi failure preview and onEvent contain 0 secret bytes", async () => {
    const events: TurnEvent[] = [];
    const rt = makePi(stopProvider(`saw ${SECRET}`, true), rotatingSnapshotSecrets());
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("442B", ["stop"], "dispatch"),
        signal: new AbortController().signal,
        onEvent: async (ev) => { events.push(ev); },
      });
      const blob = `${JSON.stringify(res)}\n${JSON.stringify(events)}`;
      expect(blob.includes(SECRET), `kind=${res.kind} preview leaked after a mid-snapshot rotation`).toBe(false);
      expect(res.kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.detail).toBe("invalid_arguments");
        expect(res.invalid_args_preview ?? "").toContain(REDACTED);
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(c) snapshotSync() bumps version on the scripted outer return -> refuse, 0 secret bytes in onEvent, Decision, and preview", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const events: TurnEvent[] = [];
    const secrets = rotatingSnapshotSecrets();
    const rt = AgentRuntimeFactory.create("scripted", {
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
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("442C", ["classify", "stop"], "classify"),
        signal: new AbortController().signal,
        onEvent: async (ev) => { events.push(ev); },
      });
      const blob = `${JSON.stringify(res)}\n${JSON.stringify(events)}`;
      expect(blob.includes(SECRET), `kind=${res.kind} scripted outer return leaked after a mid-snapshot rotation`).toBe(false);
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : ""}`).toBe("failed");
      if (res.kind === "failed") expect(res.invalid_args_preview).toBeNull();
    } finally {
      await rt.dispose();
    }
  });

  it("(d) rotatable async provider with no sync version or snapshotSync refuses, 0 plaintext", async () => {
    const events: TurnEvent[] = [];
    const secrets = {
      rotatable: true,
      get: () => undefined,
      allValues: () => Promise.resolve([]),
    } as SecretProvider;
    const rt = makePi(stopProvider(`saw ${SECRET}`), secrets);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("442D", ["stop"], "dispatch"),
        signal: new AbortController().signal,
        onEvent: async (ev) => { events.push(ev); },
      });
      const blob = `${JSON.stringify(res)}\n${JSON.stringify(events)}`;
      expect(blob.includes(SECRET), `kind=${res.kind} rotatable async provider delivered plaintext`).toBe(false);
      expect(res.kind).not.toBe("decision");
    } finally {
      await rt.dispose();
    }
  });

  it("(e) fixed async provider (rotatable omitted) still delivers a Decision", async () => {
    const secrets: SecretProvider = { get: () => undefined, allValues: () => Promise.resolve([]) };
    const rt = makePi(stopProvider("ok"), secrets);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("442E", ["stop"], "dispatch"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res.kind, `kind=${res.kind} detail=${res.kind === "failed" ? res.detail : res.kind === "aborted" ? res.abort_reason : ""}`).toBe("decision");
    } finally {
      await rt.dispose();
    }
  });
});
