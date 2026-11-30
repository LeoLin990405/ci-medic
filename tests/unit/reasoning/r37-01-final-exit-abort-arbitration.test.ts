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
    hostKey: "r37-01-exit.local",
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
      tool_calls: [{ id: "s1", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "ok" } }],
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
    script: { script_version: 1, phases: { classify: [{ steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }] }] }] } },
    turnIndex: { async targetOf() { return { origin: "fixture", fixture: "fix-math", scenario: "s1" }; }, async countTurnsStartedBefore() { return 0; } },
    goalView: makeGoalView(), breakers: new BreakerRegistry(clock), secrets, logger: makeLogger(), clock,
  });
}

// A SecretProvider that settles `kill` SYNCHRONOUSLY inside the `armRead`-th allValues() call and then
// returns the SAME old snapshot. A commit gate that checks abort only BEFORE the read still delivers the
// Decision / preview because the epoch is unchanged; the kill must be re-arbitrated AFTER the read.
function syncKillSecrets(armRead: number, controller: AbortController): { secrets: SecretProvider; reads: () => number } {
  let reads = 0;
  const secrets: SecretProvider = {
    get: () => undefined,
    allValues: () => {
      reads += 1;
      if (reads === armRead) controller.abort("kill");
      return [];
    },
  };
  return { secrets, reads: () => reads };
}

// A SecretProvider that QUEUES a kill microtask on the `armRead`-th allValues() call (the inner final
// synchronous commit read). The microtask runs after the inner helper returns but before the outer
// `await finalizeInnerForOuterDelivery` continuation resumes, so the outer public exit must re-arbitrate.
function queuedKillSecrets(armRead: number, controller: AbortController): { secrets: SecretProvider; reads: () => number } {
  let reads = 0;
  const secrets: SecretProvider = {
    get: () => undefined,
    allValues: () => {
      reads += 1;
      if (reads === armRead) queueMicrotask(() => controller.abort("kill"));
      return [];
    },
  };
  return { secrets, reads: () => reads };
}

describe("R37-01 (A1 #1 + A2 #1): kill/dispose arbitration after the final read/await before every public runTurn exit", () => {
  it("(a) pi Decision: a kill settled INSIDE the final synchronous allValues() commit read -> aborted(kill), exact usage, 0 Decision", async () => {
    const clock: MonotonicClock = { now: () => performance.now() };
    // Baseline clean turn establishes the exact settled usage the aborted turn must preserve.
    const baselineRt = makePiRuntime(stopProvider(), { get: () => undefined, allValues: () => [] }, clock);
    await baselineRt.start();
    const baseline = await baselineRt.runtime.runTurn({ ...makeTurnReq("371B", ["stop"]), signal: new AbortController().signal, onEvent: async () => {} });
    await baselineRt.dispose();
    expect(baseline.kind, "baseline delivers a decision").toBe("decision");
    const expectedUsage = baseline.usage;

    const controller = new AbortController();
    // Read 26 is the decision delivery's finalSyncSecretCommitCheck allValues() read (the final read
    // before the Decision return). The kill lands inside that final commit read and returns the old set.
    const ARM_READ = 26;
    const { secrets, reads } = syncKillSecrets(ARM_READ, controller);
    const rt = makePiRuntime(stopProvider(), secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("371A", ["stop"]), signal: controller.signal, onEvent: async () => {} });
      expect(reads(), "the final commit read executed").toBeGreaterThanOrEqual(ARM_READ);
      expect(res.kind, `reads=${reads()} kind=${res.kind}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("kill");
        expect(res.usage, "exact settled usage preserved").toEqual(expectedUsage);
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(b) pi invalid_args_preview: a kill settled INSIDE the final preview commit read -> aborted(kill), 0 leaked preview", async () => {
    const clock: MonotonicClock = { now: () => performance.now() };
    const controller = new AbortController();
    const invalidProvider = stopProvider();
    invalidProvider.stream = async () => ({
      ok: true,
      text: "",
      tool_calls: [{ id: "s1", name: "stop", raw_arguments: { reason_code: "not_a_valid_code", summary: "ok" } }],
      usage: { input_tokens: 10, output_tokens: 5 },
      usage_present: true,
      stop_reason: "tool_use",
    });
    // Read 24 is the preview delivery's finalSyncSecretCommitCheck allValues() read (the final read
    // before the invalid_arguments preview return).
    const ARM_READ = 24;
    const { secrets, reads } = syncKillSecrets(ARM_READ, controller);
    const rt = makePiRuntime(invalidProvider, secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("371C", ["stop"]), signal: controller.signal, onEvent: async () => {} });
      expect(reads(), "the final preview commit read executed").toBeGreaterThanOrEqual(ARM_READ);
      expect(res.kind, `reads=${reads()} kind=${res.kind}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("kill");
      }
    } finally {
      await rt.dispose();
    }
  });

  it("(c) scripted Decision: a kill microtask queued on the inner final commit read settles before the outer await resumes -> aborted(kill), exact usage, 0 Decision", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const clock: MonotonicClock = { now: () => performance.now() };
    const baselineRt = makeScriptedRuntime({ get: () => undefined, allValues: () => [] }, clock);
    await baselineRt.start();
    const baseline = await baselineRt.runtime.runTurn({ ...makeTurnReq("371E", ["classify", "stop"], "classify"), signal: new AbortController().signal, onEvent: async () => {} });
    await baselineRt.dispose();
    expect(baseline.kind, "baseline delivers a decision").toBe("decision");
    const expectedUsage = baseline.usage;

    const controller = new AbortController();
    // Read 31 is the outer scripted gate's final zero-yield synchronous commit allValues() read (the
    // last read before the inner helper returns). The queued kill fires after the inner helper returns
    // but before the outer `await finalizeInnerForOuterDelivery` continuation resumes.
    const ARM_READ = 31;
    const { secrets, reads } = queuedKillSecrets(ARM_READ, controller);
    const rt = makeScriptedRuntime(secrets, clock);
    await rt.start();
    try {
      const res = await rt.runtime.runTurn({ ...makeTurnReq("371D", ["classify", "stop"], "classify"), signal: controller.signal, onEvent: async () => {} });
      expect(reads(), "the inner final commit read executed").toBeGreaterThanOrEqual(ARM_READ);
      expect(res.kind, `reads=${reads()} kind=${res.kind}`).toBe("aborted");
      if (res.kind === "aborted") {
        expect(res.abort_reason).toBe("kill");
        expect(res.usage, "exact settled usage preserved").toEqual(expectedUsage);
      }
    } finally {
      await rt.dispose();
    }
  });
});
