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
  LLMProviderFactory,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type Logger,
  type MonotonicClock,
  type Telemetry,
  type TurnRequest,
  } from "../../../src/reasoning/index.js";
import { createPiAgentRuntime,
  setTestSleep,
  createScriptedAgentRuntime,
} from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";

function turnId(n: number): string {
  return `turn_01ARZ3NDEKTSV4RRFFQ69G9${String(n).padStart(2, "0")}`;
}

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "c5-r7-b2-"));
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
        budget: { max_tokens: 200000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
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

function makeContext(): BuiltContext {
  return {
    prompt_version: "p1",
    system: "prompt_version: p1\nYou are CI Medic.",
    user: "state: classify",
  };
}

function makeTurnReq(idNum: number, overrides: Partial<TurnRequest> = {}): TurnRequest {
  return {
    goal_id: GOAL_A,
    turn_id: turnId(idNum),
    phase: "classify",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["classify", "stop"],
    context: makeContext(),
    budget_remaining_tokens: 100000,
    deadline_ms: 60_000,
    ...overrides,
  };
}

describe("R7-03 (A2-C3): enforce 16-attempt per-turn cap across pre_send_connection retries while keeping D-3 span counts strictly to transmitted requests", () => {
  it("stops at attempt #16 across 5 steps each doing 3 pre_send_connection + 1 OK (attempt #17 never starts, D-3 span reports 4 sent requests)", async () => {
    let totalStreamCalls = 0;
    let stepIndex = 0;
    let attemptInStep = 0;

    const provider: LLMProvider = {
      providerId: "r7-cap-prov",
      hostKey: "r7-cap-host",
      model: "test-m",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 0,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        stepIndex += 1;
        attemptInStep = 0;
        return { ok: true, input_tokens: 50 };
      },
      async stream() {
        totalStreamCalls += 1;
        attemptInStep += 1;
        if (attemptInStep <= 3) {
          return { ok: false, error_kind: "pre_send_connection" };
        }
        if (stepIndex < 5) {
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: `g_${stepIndex}`, name: "get_goal", raw_arguments: {} }],
            usage: { input_tokens: 50, output_tokens: 10 },
            stop_reason: "tool_use",
          };
        }
        return {
          ok: true,
          text: "",
          tool_calls: [
            { id: "dec_5", name: "classify", raw_arguments: { size: "small", reason: "step5" } },
          ],
          usage: { input_tokens: 50, output_tokens: 10 },
          stop_reason: "tool_use",
        };
      },
    };

    const spanAttrs: Record<string, unknown> = {};
    const telemetry: Telemetry = {
      startSpan(name) {
        return {
          setAttr(k, v) {
            if (name === "reasoning.turn") spanAttrs[k] = v;
          },
          end() {},
        };
      },
    };

    const created = AgentRuntimeFactory.create("pi", {
      provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      telemetry,
    });
    await created.start();
    setTestSleep(created.runtime, async () => {});

    const res = await created.runtime.runTurn({
      ...makeTurnReq(1),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await created.dispose();

    // 4 steps * (3 pre_send_connection + 1 OK) = 16 attempts; step 5 attempt #17 MUST NOT start!
    expect(totalStreamCalls).toBe(16);
    expect(res).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "attempt_cap",
      invalid_args_preview: null,
      usage: { input_tokens: 200, output_tokens: 40 },
    });
    // D-3: turnSpan records strictly the 4 transmitted wire requests & 4 logical steps.
    expect(spanAttrs["request_attempts"]).toBe(4);
    expect(spanAttrs["logical_steps"]).toBe(4);
  });

  it("stops mid-step without extra backoff when pre_send_connection retries exhaust max_attempts", async () => {
    let totalStreamCalls = 0;
    let attemptInStep = 0;
    let sleepCalls = 0;

    const provider: LLMProvider = {
      providerId: "r7-cap-mid",
      hostKey: "r7-cap-mid-host",
      model: "test-m",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 0,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        attemptInStep = 0;
        return { ok: true, input_tokens: 40 };
      },
      async stream() {
        totalStreamCalls += 1;
        attemptInStep += 1;
        if (attemptInStep <= 3) {
          return { ok: false, error_kind: "pre_send_connection" };
        }
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "g_1", name: "get_goal", raw_arguments: {} }],
          usage: { input_tokens: 40, output_tokens: 5 },
          stop_reason: "tool_use",
        };
      },
    };

    const spanAttrs: Record<string, unknown> = {};
    const created = AgentRuntimeFactory.create("pi", {
      provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      max_attempts: 6,
      telemetry: {
        startSpan(name) {
          return {
            setAttr(k, v) {
              if (name === "reasoning.turn") spanAttrs[k] = v;
            },
            end() {},
          };
        },
      },
    });
    await created.start();
    setTestSleep(created.runtime, async () => {
      sleepCalls += 1;
    });

    const res = await created.runtime.runTurn({
      ...makeTurnReq(2),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await created.dispose();

    // Step 1: 3 connect fails + 1 OK (4 attempts, 3 sleeps). Step 2: 2 connect fails (6 attempts total, 1 sleep).
    expect(totalStreamCalls).toBe(6);
    expect(sleepCalls).toBe(4);
    expect(res).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "attempt_cap",
      invalid_args_preview: null,
      usage: { input_tokens: 40, output_tokens: 5 },
    });
    expect(spanAttrs["request_attempts"]).toBe(1);
    expect(spanAttrs["logical_steps"]).toBe(1);
  });
});

describe("R7-04 (A1-C3/A2-C4): enforce 2000ms hard ceiling on event_timeout_ms across factories, pi runtime, and scripted runtime", () => {
  it("rejects event_timeout_ms > 2000 or invalid values in AgentRuntimeFactory (pi & scripted) under NODE_ENV=production", () => {
    vi.stubEnv("NODE_ENV", "production");
    const prov = LLMProviderFactory.create("scripted", {});
    const dir = makeTempDir();
    const scriptPath = join(dir, "s.json");
    writeFileSync(
      scriptPath,
      JSON.stringify({
        script_version: 1,
        phases: {
          classify: [
            {
              steps: [
                {
                  tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }],
                },
              ],
            },
          ],
        },
      }),
    );

    const basePi = {
      provider: prov.provider,
      goalView: makeGoalView(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    };
    const baseScripted = {
      script_path: scriptPath,
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        targetOf: async () => ({ origin: "fixture" as const, fixture: "fix-math", scenario: "s1" }),
      },
      goalView: makeGoalView(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    };

    for (const bad of [3000, 4000, 0, -1, 1.5, Number.NaN]) {
      expect(() => AgentRuntimeFactory.create("pi", { ...basePi, event_timeout_ms: bad })).toThrow(
        /factory_invalid_config.*\/event_timeout_ms/,
      );
      expect(() =>
        AgentRuntimeFactory.create("scripted", { ...baseScripted, event_timeout_ms: bad }),
      ).toThrow(/factory_invalid_config.*\/event_timeout_ms/);
    }

    // Valid values <= 2000 (including short test timeouts and exact 2000) MUST still be accepted.
    const okPiShort = AgentRuntimeFactory.create("pi", { ...basePi, event_timeout_ms: 100 });
    const okPiMax = AgentRuntimeFactory.create("pi", { ...basePi, event_timeout_ms: 2000 });
    const okScripted = AgentRuntimeFactory.create("scripted", {
      ...baseScripted,
      event_timeout_ms: 2000,
    });
    expect(okPiShort.runtime).toBeDefined();
    expect(okPiMax.runtime).toBeDefined();
    expect(okScripted.runtime).toBeDefined();
  });

  it("clamps event_timeout_ms to 2000ms hard ceiling on direct pi/scripted runtimes and aborts sink_signal on monotonic clock advance >= 2000ms under NODE_ENV=production", async () => {
    vi.stubEnv("NODE_ENV", "production");

    const makeDecisionProvider = (): LLMProvider => ({
      providerId: "r7-ev-prov",
      hostKey: "r7-ev-host",
      model: "test-m",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 0,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        return { ok: true, input_tokens: 50 };
      },
      async stream() {
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "c1", name: "classify", raw_arguments: { size: "small", reason: "ok" } }],
          usage: { input_tokens: 50, output_tokens: 8 },
          stop_reason: "tool_use",
        };
      },
    });

    // 1. Public AgentRuntimeFactory (default 2000ms) under NODE_ENV=production
    let now1 = 0;
    const clock1: MonotonicClock = { now: () => now1 };
    const created = AgentRuntimeFactory.create("pi", {
      provider: makeDecisionProvider(),
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      clock: clock1,
    });
    await created.start();

    let eventCount1 = 0;
    let firstSinkSignal1: AbortSignal | null = null;
    const res1 = await created.runtime.runTurn({
      ...makeTurnReq(3),
      signal: new AbortController().signal,
      onEvent: async (_ev, sinkSignal) => {
        eventCount1 += 1;
        if (firstSinkSignal1 === null) firstSinkSignal1 = sinkSignal;
        now1 += 2500;
      },
    });
    await created.dispose();

    expect(eventCount1).toBe(1);
    expect(firstSinkSignal1?.aborted).toBe(true);
    expect(firstSinkSignal1?.reason).toBe("event_sink_timeout");
    expect(res1).toEqual({
      kind: "aborted",
      abort_reason: "event_sink_timeout",
      usage: { input_tokens: 50, output_tokens: 8 },
    });

    // 2. Direct createPiAgentRuntime with event_timeout_ms: 4000 MUST clamp to 2000ms
    let now2 = 0;
    const clock2: MonotonicClock = { now: () => now2 };
    const directPi = createPiAgentRuntime({
      provider: makeDecisionProvider(),
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      clock: clock2,
      event_timeout_ms: 4000,
    });

    let eventCount2 = 0;
    let firstSinkSignal2: AbortSignal | null = null;
    const res2 = await directPi.runTurn({
      ...makeTurnReq(4),
      signal: new AbortController().signal,
      onEvent: async (_ev, sinkSignal) => {
        eventCount2 += 1;
        if (firstSinkSignal2 === null) firstSinkSignal2 = sinkSignal;
        now2 += 2500;
      },
    });
    await directPi.dispose();

    expect(eventCount2).toBe(1);
    expect(firstSinkSignal2?.aborted).toBe(true);
    expect(firstSinkSignal2?.reason).toBe("event_sink_timeout");
    expect(res2).toEqual({
      kind: "aborted",
      abort_reason: "event_sink_timeout",
      usage: { input_tokens: 50, output_tokens: 8 },
    });

    // 3. Direct createScriptedAgentRuntime with event_timeout_ms: 4000 MUST also clamp to 2000ms
    const dir = makeTempDir();
    const scriptPath = join(dir, "s-clamp.json");
    writeFileSync(
      scriptPath,
      JSON.stringify({
        script_version: 1,
        phases: {
          classify: [
            {
              steps: [
                {
                  tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }],
                },
              ],
            },
          ],
        },
      }),
    );
    let now3 = 0;
    const clock3: MonotonicClock = { now: () => now3 };
    const directScripted = createScriptedAgentRuntime({
      script_path: scriptPath,
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        targetOf: async () => ({ origin: "fixture", fixture: "fix-math", scenario: "s1" }),
      },
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      clock: clock3,
      event_timeout_ms: 4000,
    });
    await directScripted.start();

    let eventCount3 = 0;
    let firstSinkSignal3: AbortSignal | null = null;
    const res3 = await directScripted.runtime.runTurn({
      ...makeTurnReq(5),
      signal: new AbortController().signal,
      onEvent: async (_ev, sinkSignal) => {
        eventCount3 += 1;
        if (firstSinkSignal3 === null) firstSinkSignal3 = sinkSignal;
        now3 += 2500;
      },
    });
    await directScripted.dispose();

    expect(eventCount3).toBe(1);
    expect(firstSinkSignal3?.aborted).toBe(true);
    expect(firstSinkSignal3?.reason).toBe("event_sink_timeout");
    expect(res3.kind).toBe("aborted");
    if (res3.kind === "aborted") {
      expect(res3.abort_reason).toBe("event_sink_timeout");
    }
  });
});
