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
const SECRET = ["r46", "ver", "bind", "02"].join("-");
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
    hostKey: "r46-02-version.local",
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
function inCoherence(): boolean {
  return (new Error().stack ?? "").includes("final-delivery-secret-coherence.ts");
}
function inOuterScriptedCoherence(): boolean {
  // The outer frame reads the bound version via readSecretVersionSync before assess. Only the
  // assess call itself is the delivery observation; promoting on every coherence-file frame would
  // make that earlier read look like the delivery version.
  const stack = new Error().stack ?? "";
  return stack.includes("assessFinalDeliverySecretCoherence")
    && stack.includes("adapters/pi/scripted.ts")
    && !stack.includes("adapters/pi/runtime.ts");
}

// Rotatable, no snapshotSync. Sanitization observes `initial` (undefined or 1). The delivery
// coherence read is the first one that observes `promoted` (2 or "1") together with SECRET.
function piVersionSecrets(initial: number | undefined, promoted: number | string): SecretProvider {
  let live: number | string | undefined;
  return {
    rotatable: true,
    get: () => undefined,
    getVersion: () => {
      if (live !== undefined) return live;
      if (inCoherence()) {
        live = promoted;
        return live;
      }
      return initial as number;
    },
    // The rotated value is visible only to the delivery coherence probe. A guard that skips
    // that probe because a concrete version appeared (or String(1) === String("1")) never
    // records it, so the already-rendered plaintext is what gets delivered.
    allValues: () => (inCoherence() ? [SECRET] : []),
  } as SecretProvider;
}
function scriptedVersionSecrets(initial: number | undefined, promoted: number | string): SecretProvider {
  return {
    rotatable: true,
    get: () => undefined,
    get version() {
      return inOuterScriptedCoherence() ? promoted : (initial as number);
    },
    allValues: () => (inOuterScriptedCoherence() ? [SECRET] : []),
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
function detailOf(res: { kind: string; detail?: string; abort_reason?: string }): string {
  if (res.kind === "failed") return res.detail ?? "";
  if (res.kind === "aborted") return res.abort_reason ?? "";
  return "";
}

describe("R46-02 (A1 #2 + A2 #3): delivery binds the exact secret version from sanitization", () => {
  it("(a) Pi: undefined -> 2 at delivery re-sanitizes events and Decision, 0 plaintext", async () => {
    const events: TurnEvent[] = [];
    const rt = makePi(stopProvider(`saw ${SECRET}`), piVersionSecrets(undefined, 2));
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("462A", ["stop"], "dispatch"),
        signal: new AbortController().signal,
        onEvent: async (ev) => { events.push(ev); },
      });
      const blob = `${JSON.stringify(res)}\n${JSON.stringify(events)}`;
      expect(blob.includes(SECRET), `kind=${res.kind} events=${events.length} undefined->2 delivered the old sanitization`).toBe(false);
      expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("decision");
      expect(JSON.stringify(res)).toContain(REDACTED);
      expect(JSON.stringify(events)).toContain(REDACTED);
    } finally {
      await rt.dispose();
    }
  });

  it("(b) Pi: undefined -> 2 at delivery re-sanitizes the failure preview, 0 plaintext", async () => {
    const events: TurnEvent[] = [];
    const rt = makePi(stopProvider(`saw ${SECRET}`, true), piVersionSecrets(undefined, 2));
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("462B", ["stop"], "dispatch"),
        signal: new AbortController().signal,
        onEvent: async (ev) => { events.push(ev); },
      });
      const blob = `${JSON.stringify(res)}\n${JSON.stringify(events)}`;
      expect(blob.includes(SECRET), `kind=${res.kind} preview leaked after undefined->2`).toBe(false);
      expect(res.kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.detail).toBe("invalid_arguments");
        expect(res.invalid_args_preview ?? "").toContain(REDACTED);
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(c) Scripted: undefined -> 2 at the outer delivery read refuses, 0 plaintext", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const rt = makeScripted(scriptedVersionSecrets(undefined, 2));
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("462C", ["classify", "stop"], "classify"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(JSON.stringify(res).includes(SECRET), `kind=${res.kind} scripted undefined->2 leaked`).toBe(false);
      expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("failed");
      if (res.kind === "failed") {
        expect(res.detail).toBe("adapter_internal_error");
        expect(res.invalid_args_preview).toBeNull();
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(d) Pi: 1 -> \"1\" type change re-sanitizes events and Decision, 0 plaintext", async () => {
    const events: TurnEvent[] = [];
    const rt = makePi(stopProvider(`saw ${SECRET}`), piVersionSecrets(1, "1"));
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("462D", ["stop"], "dispatch"),
        signal: new AbortController().signal,
        onEvent: async (ev) => { events.push(ev); },
      });
      const blob = `${JSON.stringify(res)}\n${JSON.stringify(events)}`;
      expect(blob.includes(SECRET), `kind=${res.kind} events=${events.length} 1->"1" was treated as the same version`).toBe(false);
      expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("decision");
      expect(JSON.stringify(res)).toContain(REDACTED);
      expect(JSON.stringify(events)).toContain(REDACTED);
    } finally {
      await rt.dispose();
    }
  });

  it("(e) Pi: 1 -> \"1\" type change re-sanitizes the failure preview, 0 plaintext", async () => {
    const events: TurnEvent[] = [];
    const rt = makePi(stopProvider(`saw ${SECRET}`, true), piVersionSecrets(1, "1"));
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("462E", ["stop"], "dispatch"),
        signal: new AbortController().signal,
        onEvent: async (ev) => { events.push(ev); },
      });
      const blob = `${JSON.stringify(res)}\n${JSON.stringify(events)}`;
      expect(blob.includes(SECRET), `kind=${res.kind} preview leaked after 1->"1"`).toBe(false);
      expect(res.kind).toBe("failed");
      if (res.kind === "failed") {
        expect(res.detail).toBe("invalid_arguments");
        expect(res.invalid_args_preview ?? "").toContain(REDACTED);
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(f) Scripted: 1 -> \"1\" at the outer delivery read refuses, 0 plaintext", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const rt = makeScripted(scriptedVersionSecrets(1, "1"));
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("462F", ["classify", "stop"], "classify"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(JSON.stringify(res).includes(SECRET), `kind=${res.kind} scripted 1->"1" leaked`).toBe(false);
      expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("failed");
      if (res.kind === "failed") {
        expect(res.detail).toBe("adapter_internal_error");
        expect(res.invalid_args_preview).toBeNull();
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(g) fixed async provider (rotatable omitted) still delivers a Decision", async () => {
    const secrets: SecretProvider = { get: () => undefined, allValues: () => Promise.resolve([]) };
    const rt = makePi(stopProvider("ok"), secrets);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("462G", ["stop"], "dispatch"),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(res.kind, `kind=${res.kind} detail=${detailOf(res)}`).toBe("decision");
    } finally {
      await rt.dispose();
    }
  });
});
