import {
  mkdtempSync,
  rmSync,
  writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach,
  describe,
  expect,
  it,
  vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type Logger,
  type MonotonicClock,
  type TurnRequest,
  } from "../../../src/reasoning/index.js";
import { attachScriptedObserver,
  createScriptedAgentRuntime,
  createScriptedProvider,
} from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA1";
const TURN_2 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA2";
const TURN_3 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA3";

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "c5-r5-b4-"));
  tempDirs.push(dir);
  return dir;
}

function makeLogger(): Logger {
  const logger: Logger = {
    debug() {},
    info() {},
    warn() {},
    error() {},
    child() {
      return logger;
    },
    flush: async () => {},
  };
  return logger;
}

function makeGoalView(): GoalView {
  return {
    async getGoal(goal_id) {
      return {
        goal_id,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "fixture",
        state: "classify",
        objective: "fix bug",
        allowed_scope: ["src/**"],
        evidence: [],
        budget: { max_tokens: 100000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
        spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
      };
    },
    async listTasks() {
      return [];
    },
    async getTaskResult() {
      return null;
    },
    async readPointer() {
      return null;
    },
    async readEvent() {
      return null;
    },
    async listEvents() {
      return [];
    },
  };
}

function makeTurnReq(overrides: Partial<TurnRequest> = {}): TurnRequest {
  const context: BuiltContext = {
    prompt_version: "p1",
    system: "SYS",
    user: "USR",
  };
  return {
    goal_id: GOAL_A,
    turn_id: TURN_1,
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["classify", "stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 30000,
    ...overrides,
  };
}

describe("R5-07 (A2-C5): scripted step and attempt sequence exhaustion returns script_exhausted without forging ok:true or repeating attempts", () => {
  it("fails with script_exhausted preserving step-1 usage and leaving prior breaker failures intact when steps run out", async () => {
    const dir = makeTempDir();
    const scriptPath = join(dir, "one-step-only.json");
    writeFileSync(
      scriptPath,
      JSON.stringify({
        script_version: 1,
        phases: {
          classify: [
            {
              steps: [
                {
                  attempts: [
                    {
                      tool_calls: [{ name: "list_tasks", arguments: {} }],
                      usage: { input: 42, output: 8 },
                    },
                  ],
                },
              ],
            },
          ],
        },
      }),
    );

    const clock: MonotonicClock = { now: () => 1000 };
    const breakers = new BreakerRegistry(clock);
    const key = { providerId: "scripted", hostKey: "scripted" };

    // Seed 3 prior consecutive failures on scripted breaker (threshold = 5).
    for (let i = 0; i < 3; i += 1) {
      const slot = breakers.tryClaimSendSlot(key, 1000);
      if (slot.ok) breakers.recordFailure(key, slot, "http_5xx", 1000);
    }

    const created = createScriptedAgentRuntime({
      script_path: scriptPath,
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        targetOf: async () => ({ origin: "fixture", fixture: "fix-math", scenario: "s1" }),
      },
      goalView: makeGoalView(),
      breakers,
      clock,
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      sleep: async () => {},
    });
    await created.start();

    const res = await created.runtime.runTurn({
      ...makeTurnReq({ turn_id: TURN_1 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await created.dispose();

    // Must explicitly report script_exhausted with exact step-1 usage (42/8), NOT step_limit with forged 0/0 steps!
    expect(res).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "script_exhausted",
      invalid_args_preview: null,
      usage: { input_tokens: 42, output_tokens: 8 },
    });

    // Step 1 succeeded (which legally resets breaker to 0), then step 2 hit script_exhausted:
    // verify script_exhausted itself did NOT trip or corrupt breaker state.
    expect(breakers.getState(key)).toBe("closed");

    // Also test direct step-0 exhaustion after 3 prior failures: MUST NOT forge ok:true and reset breaker!
    for (let i = 0; i < 3; i += 1) {
      const slot = breakers.tryClaimSendSlot(key, 1000);
      if (slot.ok) breakers.recordFailure(key, slot, "http_5xx", 1000);
    }
    const emptyStepProv = createScriptedProvider({
      script: { script_version: 1, phases: { classify: [{ steps: [] }] } },
      entry: { steps: [] },
    });
    const probeOut = await emptyStepProv.provider.stream(
      {
        model: "scripted",
        system: "S",
        messages: [{ role: "user", content: "U" }],
        tools: [],
        tool_choice: "auto",
        max_tokens: 256,
      },
      new AbortController().signal,
    );
    await emptyStepProv.dispose();
    expect(probeOut).toEqual({ ok: false, error_kind: "script_exhausted" });
    // 2 more failures MUST open the breaker (proving prior 3 failures were NOT reset).
    for (let i = 0; i < 2; i += 1) {
      const slot = breakers.tryClaimSendSlot(key, 1000);
      if (slot.ok) breakers.recordFailure(key, slot, "http_5xx", 1000);
    }
    expect(breakers.getState(key)).toBe("open");
  });

  it("fails with script_exhausted on retry attempt sequence exhaustion instead of repeating the last error entry", async () => {
    const dir = makeTempDir();
    const scriptPath = join(dir, "single-error-attempt.json");
    writeFileSync(
      scriptPath,
      JSON.stringify({
        script_version: 1,
        phases: {
          classify: [
            {
              steps: [
                {
                  attempts: [
                    {
                      error: "http_503",
                      usage: { input: 30, output: 0 },
                    },
                  ],
                },
              ],
            },
          ],
        },
      }),
    );

    const clock: MonotonicClock = { now: () => 1000 };
    const breakers = new BreakerRegistry(clock);
    const key = { providerId: "scripted", hostKey: "scripted" };

    // Pre-seed 3 failures so:
    // - If attempt 1 counts as 1 failure and retry 2 returns script_exhausted (no extra failure): total = 4 -> breaker stays CLOSED!
    // - If retries repeated http_503: failure #5 would immediately OPEN the breaker!
    for (let i = 0; i < 3; i += 1) {
      const slot = breakers.tryClaimSendSlot(key, 1000);
      if (slot.ok) breakers.recordFailure(key, slot, "http_5xx", 1000);
    }

    const created = createScriptedAgentRuntime({
      script_path: scriptPath,
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        targetOf: async () => ({ origin: "fixture", fixture: "fix-math", scenario: "s1" }),
      },
      goalView: makeGoalView(),
      breakers,
      clock,
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      sleep: async () => {},
    });
    await created.start();

    let observedStreams = 0;
    attachScriptedObserver(created.runtime, {
      onStream() {
        observedStreams += 1;
      },
    });

    const res = await created.runtime.runTurn({
      ...makeTurnReq({ turn_id: TURN_2 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await created.dispose();

    // Exactly 1 consumed 503 attempt (usage 30/0) + 1 exhausted check -> script_exhausted (NOT 4x repeated 503)!
    expect(observedStreams).toBe(2);
    expect(res).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "script_exhausted",
      invalid_args_preview: null,
      usage: { input_tokens: 30, output_tokens: 0 },
    });
    // Breaker received only 1 real failure (3 + 1 = 4 < 5), so it MUST still be closed!
    expect(breakers.getState(key)).toBe("closed");
  });
});

describe("R5-08c (A2-Imp2): guardedDelegate deduplicates concurrent Promise.all invocations", () => {
  it("consumes inner scripted step only once when test recording wrapper calls delegate concurrently via Promise.all", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const dir = makeTempDir();
    const scriptPath = join(dir, "two-step-delayed.json");
    writeFileSync(
      scriptPath,
      JSON.stringify({
        script_version: 1,
        phases: {
          classify: [
            {
              steps: [
                {
                  attempts: [
                    {
                      delay_ms: 25,
                      tool_calls: [{ name: "list_tasks", arguments: {} }],
                      usage: { input: 20, output: 4 },
                    },
                  ],
                },
                {
                  attempts: [
                    {
                      delay_ms: 10,
                      tool_calls: [{ name: "classify", arguments: { size: "small", reason: "step2-ok" } }],
                      usage: { input: 35, output: 6 },
                    },
                  ],
                },
              ],
            },
          ],
        },
      }),
    );

    const inner = createScriptedProvider({
      script: { script_version: 1, phases: {} },
      entry: { steps: [] },
    });
    let concurrentPairs = 0;
    const observedCountPairs: Array<{ a: unknown; b: unknown }> = [];
    const observedStreamPairs: Array<{ aOk: boolean; bOk: boolean; bUsageInput: number | null }> = [];
    const concurrentWrapper: LLMProvider = {
      ...inner.provider,
      async countInputTokens(payload, opts) {
        const [a, b] = await Promise.all([
          inner.provider.countInputTokens(payload, opts),
          inner.provider.countInputTokens(payload, opts),
        ]);
        observedCountPairs.push({ a, b });
        return a;
      },
      async stream(payload, opts) {
        concurrentPairs += 1;
        const [a, b] = await Promise.all([
          inner.provider.stream(payload, opts),
          inner.provider.stream(payload, opts),
        ]);
        // Mutating one snapshot must NOT affect the other or internal authRes!
        if (a.ok) {
          a.usage.input_tokens = 999999;
        }
        observedStreamPairs.push({
          aOk: a.ok,
          bOk: b.ok,
          bUsageInput: b.ok ? b.usage.input_tokens : null,
        });
        return b;
      },
    };

    const created = AgentRuntimeFactory.create("scripted", {
      script_path: scriptPath,
      provider: concurrentWrapper,
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        targetOf: async () => ({ origin: "fixture", fixture: "fix-math", scenario: "s1" }),
      },
      goalView: makeGoalView(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    await created.start();

    const res = await created.runtime.runTurn({
      ...makeTurnReq({ turn_id: TURN_3 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await created.dispose();
    await inner.dispose();

    // R6-07 (A1-Imp1): Perform all assertions outside the observer callback (never inside try/catch-swallowed wrapper).
    expect(concurrentPairs).toBe(2);
    expect(observedCountPairs).toHaveLength(2);
    for (const pair of observedCountPairs) {
      expect(pair.a).toEqual(pair.b);
    }
    expect(observedStreamPairs).toEqual([
      { aOk: true, bOk: true, bUsageInput: 20 },
      { aOk: true, bOk: true, bUsageInput: 35 },
    ]);
    expect(res).toEqual({
      kind: "decision",
      decision: { tool: "classify", args: { size: "small", reason: "step2-ok" } },
      prompt_version: "p1",
      usage: { input_tokens: 55, output_tokens: 10 },
    });
  });
});
