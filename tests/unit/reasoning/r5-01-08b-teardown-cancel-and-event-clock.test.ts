import {
  mkdtempSync,
  rmSync,
  writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach,
  describe,
  expect,
  it } from "vitest";
import {
  BreakerRegistry,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type Logger,
  type MonotonicClock,
  type Telemetry,
  type TurnEvent,
  type TurnRequest,
  } from "../../../src/reasoning/index.js";
import { createPiAgentRuntime,
  createScriptedAgentRuntime,
} from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA1";
const TURN_2 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA2";
const TURN_3 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA3";
const TURN_4 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA4";
const TURN_5 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA5";
const TURN_6 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA6";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "c5-r5-b1-"));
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

function makeClassifyProvider(usage = { input_tokens: 77, output_tokens: 11 }): LLMProvider {
  return {
    providerId: "test-p",
    hostKey: "test-h",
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
        tool_calls: [
          {
            id: "c1",
            name: "classify",
            raw_arguments: { size: "small", reason: "ok" },
          },
        ],
        usage,
        stop_reason: "tool_use",
      };
    },
  };
}

describe("R5-01 (A1-#1/A2-C1): kill or dispose() during teardown overrides captured decision in pi and scripted", () => {
  it("pi runtime returns aborted(kill) and aborted(shutdown) with preserved usage when triggered inside turnSpan.end()", async () => {
    const callerAc1 = new AbortController();
    const telemetryKill: Telemetry = {
      startSpan(name) {
        return {
          setAttr() {},
          end() {
            if (name === "reasoning.turn") {
              callerAc1.abort("kill");
            }
          },
        };
      },
    };
    const rt1 = createPiAgentRuntime({
      provider: makeClassifyProvider({ input_tokens: 77, output_tokens: 11 }),
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      telemetry: telemetryKill,
    });

    const resKill = await rt1.runTurn({
      ...makeTurnReq({ turn_id: TURN_1 }),
      signal: callerAc1.signal,
      onEvent: async () => {},
    });
    await rt1.dispose();

    expect(resKill).toEqual({
      kind: "aborted",
      abort_reason: "kill",
      usage: { input_tokens: 77, output_tokens: 11 },
    });

    // Now test synchronous runtime.dispose() triggered inside turnSpan.end()
    let disposeRef: (() => Promise<void>) | null = null;
    const telemetryDispose: Telemetry = {
      startSpan(name) {
        return {
          setAttr() {},
          end() {
            if (name === "reasoning.turn" && disposeRef) {
              void disposeRef();
            }
          },
        };
      },
    };
    const rt2 = createPiAgentRuntime({
      provider: makeClassifyProvider({ input_tokens: 88, output_tokens: 12 }),
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      telemetry: telemetryDispose,
    });
    disposeRef = () => rt2.dispose();

    const resDispose = await rt2.runTurn({
      ...makeTurnReq({ turn_id: TURN_2 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt2.dispose();

    expect(resDispose).toEqual({
      kind: "aborted",
      abort_reason: "shutdown",
      usage: { input_tokens: 88, output_tokens: 12 },
    });
  });

  it("scripted runtime returns aborted(kill) and aborted(shutdown) with preserved usage when triggered during turnSpan.end() or post-turn teardown", async () => {
    const dir = makeTempDir();
    const scriptPath = join(dir, "script.json");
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
                      tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }],
                      usage: { input: 63, output: 9 },
                    },
                  ],
                },
              ],
            },
          ],
        },
      }),
    );

    // Case 1: kill triggered synchronously inside turnSpan.end()
    const callerAcSync = new AbortController();
    const createdSync = createScriptedAgentRuntime({
      script_path: scriptPath,
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        targetOf: async () => ({ origin: "fixture", fixture: "fix-math", scenario: "s1" }),
      },
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      telemetry: {
        startSpan(name) {
          return {
            setAttr() {},
            end() {
              if (name === "reasoning.turn") {
                callerAcSync.abort("kill");
              }
            },
          };
        },
      },
    });
    await createdSync.start();
    const resSync = await createdSync.runtime.runTurn({
      ...makeTurnReq({ turn_id: TURN_3 }),
      signal: callerAcSync.signal,
      onEvent: async () => {},
    });
    await createdSync.dispose();

    expect(resSync).toEqual({
      kind: "aborted",
      abort_reason: "kill",
      usage: { input_tokens: 63, output_tokens: 9 },
    });

    // Case 2: kill triggered during scripted.ts post-turn finally cleanup (after inner turnRuntime.runTurn already returned decision!)
    const callerAcTeardown = new AbortController();
    const createdTeardown = createScriptedAgentRuntime({
      script_path: scriptPath,
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        targetOf: async () => ({ origin: "fixture", fixture: "fix-math", scenario: "s1" }),
      },
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      telemetry: {
        startSpan(name) {
          return {
            setAttr() {},
            end() {
              if (name === "reasoning.turn") {
                queueMicrotask(() => callerAcTeardown.abort("kill"));
              }
            },
          };
        },
      },
    });
    await createdTeardown.start();
    const resTeardown = await createdTeardown.runtime.runTurn({
      ...makeTurnReq({ turn_id: TURN_4 }),
      signal: callerAcTeardown.signal,
      onEvent: async () => {},
    });
    await createdTeardown.dispose();

    expect(resTeardown).toEqual({
      kind: "aborted",
      abort_reason: "kill",
      usage: { input_tokens: 63, output_tokens: 9 },
    });

    // Case 3: runtime.dispose() triggered during scripted.ts post-turn finally cleanup
    let disposeScriptedRef: (() => Promise<void>) | null = null;
    const createdDispose = createScriptedAgentRuntime({
      script_path: scriptPath,
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        targetOf: async () => ({ origin: "fixture", fixture: "fix-math", scenario: "s1" }),
      },
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      telemetry: {
        startSpan(name) {
          return {
            setAttr() {},
            end() {
              if (name === "reasoning.turn" && disposeScriptedRef) {
                const fn = disposeScriptedRef;
                queueMicrotask(() => {
                  void fn();
                });
              }
            },
          };
        },
      },
    });
    disposeScriptedRef = () => createdDispose.dispose();
    await createdDispose.start();
    const resDispose = await createdDispose.runtime.runTurn({
      ...makeTurnReq({ turn_id: TURN_5 }),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await createdDispose.dispose();

    expect(resDispose).toEqual({
      kind: "aborted",
      abort_reason: "shutdown",
      usage: { input_tokens: 63, output_tokens: 9 },
    });
  });
});

describe("R5-08b (A2-Imp1): direct monotonic clock check enforces single onEvent 2s timeout", () => {
  it("aborts with event_sink_timeout immediately when monotonic clock advances >= event_timeout_ms inside onEvent without waiting for timer", async () => {
    let nowMs = 1000;
    const clock: MonotonicClock = { now: () => nowMs };

    let stepCalls = 0;
    const provider: LLMProvider = {
      providerId: "test-p",
      hostKey: "test-h",
      model: "test-m",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 0,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        return { ok: true, input_tokens: 40 };
      },
      async stream() {
        stepCalls += 1;
        if (stepCalls === 1) {
          return {
            ok: true,
            text: "",
            tool_calls: [{ id: "tc1", name: "list_tasks", raw_arguments: {} }],
            usage: { input_tokens: 40, output_tokens: 5 },
            stop_reason: "tool_use",
          };
        }
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "tc2", name: "classify", raw_arguments: { size: "small", reason: "late" } }],
          usage: { input_tokens: 45, output_tokens: 6 },
          stop_reason: "tool_use",
        };
      },
    };

    const rt = createPiAgentRuntime({
      provider,
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(clock),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
      clock,
      event_timeout_ms: 2000,
    });

    const delivered: TurnEvent[] = [];
    const res = await rt.runTurn({
      ...makeTurnReq({ turn_id: TURN_6, deadline_ms: 30000 }),
      signal: new AbortController().signal,
      onEvent: async (ev) => {
        delivered.push(ev);
        if (delivered.length === 1) {
          // Cross single-event 2000ms limit while whole-turn 30000ms deadline is still far away!
          nowMs += 2100;
        }
      },
    });
    await rt.dispose();

    expect(delivered).toHaveLength(1);
    expect(delivered[0]!.kind).toBe("tool_called");
    expect(stepCalls).toBe(1);
    expect(res).toEqual({
      kind: "aborted",
      abort_reason: "event_sink_timeout",
      usage: { input_tokens: 40, output_tokens: 5 },
    });
  });
});
