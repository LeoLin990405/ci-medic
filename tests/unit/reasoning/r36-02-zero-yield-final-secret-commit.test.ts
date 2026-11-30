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
const LEAK = ["sk", "ant", "r36", "rot", "02"].join("-");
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
function stopProvider(summary = "ok"): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r36-02-commit.local",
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
  const p = stopProvider("ok");
  p.stream = async () => ({
    ok: true,
    text: "",
    tool_calls: [{ id: "s1", name: "stop", raw_arguments: { reason_code: "not_a_valid_code", summary: `saw ${LEAK}` } }],
    usage: { input_tokens: 10, output_tokens: 5 },
    usage_present: true,
    stop_reason: "tool_use",
  });
  return p;
}
function makePiRuntime(provider: LLMProvider, secrets: SecretProvider, clock: MonotonicClock, maxSteps: number) {
  return AgentRuntimeFactory.create("pi", { provider, goalView: makeGoalView(), breakers: new BreakerRegistry(clock), clock, secrets, logger: makeLogger(), max_steps: maxSteps });
}
function makeScriptedRuntime(secrets: SecretProvider, clock: MonotonicClock, reason: string) {
  return AgentRuntimeFactory.create("scripted", {
    script: { script_version: 1, phases: { classify: [{ steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason } }] }] }] } },
    turnIndex: { async targetOf() { return { origin: "fixture", fixture: "fix-math", scenario: "s1" }; }, async countTurnsStartedBefore() { return 0; } },
    goalView: makeGoalView(), breakers: new BreakerRegistry(clock), secrets, logger: makeLogger(), clock,
  });
}

// A SecretProvider that publishes a NEW secret via `queueMicrotask` queued on the `armRead`-th
// allValues() call — i.e. exactly as the FINAL confirmDeliveryFixedPoint / readSnapshot await settles.
// The arming read still returns the old snapshot, so a gate that delivers right after that await
// (without a zero-yield synchronous re-read) leaks content sanitized against the stale secret set.
function rotatingSecrets(armRead: number): { secrets: SecretProvider; armed: () => boolean; reads: () => number } {
  let reads = 0;
  let armed = false;
  const secrets: SecretProvider = {
    get: () => undefined,
    allValues: () => {
      reads += 1;
      if (reads === armRead) queueMicrotask(() => { armed = true; });
      return armed ? [LEAK] : [];
    },
  };
  return { secrets, armed: () => armed, reads: () => reads };
}

describe("R36-02 (A1 #2 + A2 #1): zero-yield synchronous final secret commit before delivery", () => {
  it("(a) pi onEvent: a secret published as the tool_called delivery fixed point settles never leaks unredacted", async () => {
    // Read 11 is the tool_called preview's final confirmDeliveryFixedPoint snap1 read.
    const { secrets, armed } = rotatingSecrets(11);
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = makePiRuntime(stopProvider(`saw ${LEAK}`), secrets, clock, 1);
    await rt.start();
    const events: Array<{ json: string; armed: boolean }> = [];
    try {
      const res = await rt.runtime.runTurn({
        ...makeTurnReq("362A", ["stop"]),
        signal: new AbortController().signal,
        onEvent: async (ev) => { events.push({ json: JSON.stringify(ev), armed: armed() }); },
      });
      expect(armed(), "the rotation microtask executed").toBe(true);
      const leaked = events.filter((e) => e.armed && e.json.includes(LEAK));
      expect(leaked.length, `post-rotation events must be redacted: ${leaked.map((e) => e.json).join(" | ")}`).toBe(0);
      expect(events.some((e) => e.armed), "non-vacuous: a post-rotation event was delivered").toBe(true);
      expect(JSON.stringify(res).includes(LEAK), "result never leaks").toBe(false);
    } finally {
      await rt.dispose();
    }
  });

  it("(b) pi Decision: a secret published as the final decision fixed point settles never leaks unredacted", async () => {
    // Read 23 is the decision delivery's final confirmDeliveryFixedPoint snap1 read.
    const { secrets, armed, reads } = rotatingSecrets(23);
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = makePiRuntime(stopProvider(`saw ${LEAK}`), secrets, clock, 1);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("362B", ["stop"]), signal: new AbortController().signal, onEvent: async () => {} });
      expect(armed(), `reads=${reads()} the rotation microtask executed`).toBe(true);
      expect(JSON.stringify(res).includes(LEAK), `reads=${reads()} kind=${res.kind}`).toBe(false);
      if (res.kind === "decision") {
        expect(JSON.stringify(res)).toContain(REDACTED);
      } else {
        expect(["failed", "aborted"]).toContain(res.kind);
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(c) pi invalid_args_preview: a secret published as the final preview fixed point settles never leaks unredacted", async () => {
    // Read 21 is the invalid_arguments preview delivery's final confirmDeliveryFixedPoint snap1 read.
    const { secrets, armed, reads } = rotatingSecrets(21);
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = makePiRuntime(invalidStopProvider(), secrets, clock, 1);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("362C", ["stop"]), signal: new AbortController().signal, onEvent: async () => {} });
      expect(armed(), `reads=${reads()} the rotation microtask executed`).toBe(true);
      expect(JSON.stringify(res).includes(LEAK), `reads=${reads()} kind=${res.kind}`).toBe(false);
      expect(["failed", "aborted"]).toContain(res.kind);
    } finally {
      await rt.dispose();
    }
  });

  it("(d) scripted Decision: a secret published as the outer readSnapshot fixed point settles never leaks unredacted", async () => {
    vi.stubEnv("NODE_ENV", "test");
    // Read 27 is the outer scripted gate's final postFinal readSnapshot read.
    const { secrets, armed, reads } = rotatingSecrets(27);
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = makeScriptedRuntime(secrets, clock, `saw ${LEAK}`);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("362D", ["classify", "stop"]), phase: "classify", signal: new AbortController().signal, onEvent: async () => {} });
      expect(armed(), `reads=${reads()} the rotation microtask executed`).toBe(true);
      expect(JSON.stringify(res).includes(LEAK), `reads=${reads()} kind=${res.kind}`).toBe(false);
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
