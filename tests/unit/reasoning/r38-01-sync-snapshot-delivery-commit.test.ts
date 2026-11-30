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
const LEAK = ["sk", "ant", "r38", "rot", "01"].join("-");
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
function stopProvider(summary = "ok"): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r38-01-commit.local",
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
function makePiRuntime(provider: LLMProvider, secrets: SecretProvider, clock: MonotonicClock) {
  return AgentRuntimeFactory.create("pi", { provider, goalView: makeGoalView(), breakers: new BreakerRegistry(clock), clock, secrets, logger: makeLogger(), max_steps: 1 });
}
function makeScriptedRuntime(secrets: SecretProvider, clock: MonotonicClock, reason: string) {
  return AgentRuntimeFactory.create("scripted", {
    script: { script_version: 1, phases: { classify: [{ steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason } }] }] }] } },
    turnIndex: { async targetOf() { return { origin: "fixture", fixture: "fix-math", scenario: "s1" }; }, async countTurnsStartedBefore() { return 0; } },
    goalView: makeGoalView(), breakers: new BreakerRegistry(clock), secrets, logger: makeLogger(), clock,
  });
}

function rotatingOnFinalCommit(armRead: number): { secrets: SecretProvider; armed: () => boolean; reads: () => number } {
  let reads = 0;
  let armed = false;
  const secrets: SecretProvider = {
    get: () => undefined,
    epoch: 1,
    allValues: () => {
      reads += 1;
      if (reads === armRead) queueMicrotask(() => { armed = true; });
      return armed ? [LEAK] : [];
    },
  };
  return { secrets, armed: () => armed, reads: () => reads };
}

function versionBumpOnFinalCommit(armRead: number): { secrets: SecretProvider } {
  let reads = 0;
  let ver = 1;
  const secrets: SecretProvider = {
    get: () => undefined,
    getVersion: () => ver,
    allValues: () => {
      reads += 1;
      if (reads === armRead) {
        ver += 1;
        return [LEAK];
      }
      return [];
    },
  };
  return { secrets };
}

describe("R38-01 (A1 #1 + A2 #1): zero-yield sync snapshot commit at delivery — no microtask window before emit/return", () => {
  it("(a) pi Decision: secret rotation microtask on the final sync commit read never leaks unredacted", async () => {
    const { secrets, armed, reads } = rotatingOnFinalCommit(27);
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = makePiRuntime(stopProvider(`saw ${LEAK}`), secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("381A", ["stop"]), signal: new AbortController().signal, onEvent: async () => {} });
      expect(armed(), `reads=${reads()} rotation microtask ran`).toBe(true);
      expect(JSON.stringify(res).includes(LEAK), `reads=${reads()} kind=${res.kind}`).toBe(false);
      if (res.kind === "decision") expect(JSON.stringify(res)).toContain(REDACTED);
    } finally {
      await rt.dispose();
    }
  });

  it("(b) scripted Decision: outer-boundary sync commit after inner await blocks microtask rotation", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const { secrets, armed, reads } = rotatingOnFinalCommit(32);
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = makeScriptedRuntime(secrets, clock, `saw ${LEAK}`);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("381B", ["classify", "stop"]), phase: "classify", signal: new AbortController().signal, onEvent: async () => {} });
      expect(armed(), `reads=${reads()}`).toBe(true);
      expect(JSON.stringify(res).includes(LEAK), `reads=${reads()} kind=${res.kind}`).toBe(false);
    } finally {
      await rt.dispose();
    }
  });

  it("(c) authoritative provider version bump on the final sync commit -> re-sanitize (0 leak)", async () => {
    const { secrets } = versionBumpOnFinalCommit(27);
    const clock: MonotonicClock = { now: () => performance.now() };
    const rt = makePiRuntime(stopProvider(`saw ${LEAK}`), secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("381C", ["stop"]), signal: new AbortController().signal, onEvent: async () => {} });
      expect(JSON.stringify(res).includes(LEAK), `kind=${res.kind}`).toBe(false);
    } finally {
      await rt.dispose();
    }
  });
});