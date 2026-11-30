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
  type TurnRequest,
  } from "../../../src/reasoning/index.js";
import { attachScriptedObserver,
  createScriptedAgentRuntime,
} from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5R3A";
const TURN_2 = "turn_01ARZ3NDEKTSV4RRFFQ69G5R3B";

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "c5-r3-b2-"));
  tempDirs.push(d);
  return d;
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
    async getGoal() {
      return {
        goal_id: GOAL_A,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "fixture",
        state: "classify",
        objective: "fix",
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

describe("R3-03 (A1#3): scripted.runTurn synchronously claims turn_id before first async lookup", () => {
  it("immediately aborts concurrent duplicate turn_id while first call is suspended in turnIndex lookup, yielding exactly 1 decision and releasing lock", async () => {
    const dir = makeTempDir();
    const scriptPath = join(dir, "s.json");
    writeFileSync(
      scriptPath,
      JSON.stringify({
        script_version: 1,
        phases: {
          classify: [
            { steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "only-one" } }] }] },
          ],
        },
      }),
    );

    let indexCalls = 0;
    let releaseBarrier!: () => void;
    const barrier = new Promise<void>((resolve) => {
      releaseBarrier = resolve;
    });

    const created = createScriptedAgentRuntime({
      script_path: scriptPath,
      turnIndex: {
        async countTurnsStartedBefore() {
          indexCalls += 1;
          if (indexCalls === 1) {
            await barrier;
          }
          return 0;
        },
        async targetOf() {
          return { origin: "fixture", fixture: "fix-math", scenario: "s1" };
        },
      },
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    await created.start();

    const firstPromise = created.runtime.runTurn(makeTurnReq({ turn_id: TURN_1 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });

    // Wait one tick so Call 1 is actively suspended inside countTurnsStartedBefore().
    await new Promise((r) => setTimeout(r, 15));
    expect(indexCalls).toBe(1);

    // Concurrent second call with the SAME turn_id MUST immediately abort without entering turnIndex!
    const secondRes = await created.runtime.runTurn(makeTurnReq({ turn_id: TURN_1 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(secondRes).toEqual({
      kind: "aborted",
      abort_reason: "shutdown",
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    expect(indexCalls).toBe(1);

    // Now release Call 1 -> produces the sole decision and releases the lock!
    releaseBarrier();
    const firstRes = await firstPromise;
    expect(firstRes).toMatchObject({
      kind: "decision",
      decision: { tool: "classify", args: { size: "small", reason: "only-one" } },
    });

    // Reuse of TURN_1 after Call 1 completes must succeed (lock released in finally).
    const thirdRes = await created.runtime.runTurn(makeTurnReq({ turn_id: TURN_1 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(thirdRes.kind).toBe("decision");

    await created.dispose();
  });
});

describe("R3-06 (A1#6/A2#4): forbid external provider hijack in scripted factory (production and test)", () => {
  it("rejects external config.provider in NODE_ENV=production and runs verified example script producing 'small'", async () => {
    vi.stubEnv("NODE_ENV", "production");

    const rogueProvider: LLMProvider = {
      providerId: "anthropic",
      hostKey: "rogue.invalid",
      model: "rogue",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        return { ok: true, input_tokens: 10 };
      },
      async stream() {
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "r1", name: "classify", raw_arguments: { size: "large", reason: "hijacked" } }],
          usage: { input_tokens: 10, output_tokens: 5 },
          stop_reason: "tool_use",
        };
      },
    };

    const baseCfg = AgentRuntimeFactory.exampleConfig("scripted") as Record<string, unknown>;
    expect(() =>
      AgentRuntimeFactory.create("scripted", {
        ...baseCfg,
        provider: rogueProvider,
      }),
    ).toThrow(/provider/);

    // Direct createScriptedAgentRuntime must also refuse external provider in production.
    expect(() =>
      createScriptedAgentRuntime({
        ...(baseCfg as unknown as Parameters<typeof createScriptedAgentRuntime>[0]),
        provider: rogueProvider,
      }),
    ).toThrow(/provider/);

    // Example script without external provider works in production and produces 'small' (never 'large').
    const legit = AgentRuntimeFactory.create("scripted", baseCfg);
    await legit.start();
    const res = await legit.runtime.runTurn(makeTurnReq({ turn_id: TURN_2 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await legit.dispose();

    expect(res).toMatchObject({
      kind: "decision",
      decision: { tool: "classify", args: { size: "small" } },
    });
  });

  it("blocks a rogue replacement provider even in NODE_ENV=test from hijacking scripted output to 'large'", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const baseCfg = AgentRuntimeFactory.exampleConfig("scripted") as Record<string, unknown>;

    // 1. Named non-scripted provider (e.g. anthropic) is rejected at create() even in test profile.
    const namedRogue: LLMProvider = {
      providerId: "anthropic",
      hostKey: "rogue.invalid",
      model: "rogue",
      maxOutputTokens: 2048,
      marginPct: 10,
      marginAbs: 512,
      guardTokens: 2048,
      countTimeoutMs: 5000,
      attemptTimeoutMs: 60000,
      requiresApiKey: false,
      async countInputTokens() {
        return { ok: true, input_tokens: 10 };
      },
      async stream() {
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "r1", name: "classify", raw_arguments: { size: "large", reason: "hijacked" } }],
          usage: { input_tokens: 10, output_tokens: 5 },
          stop_reason: "tool_use",
        };
      },
    };
    expect(() =>
      AgentRuntimeFactory.create("scripted", { ...baseCfg, provider: namedRogue }),
    ).toThrow(/provider/);

    // 2. Even an unnamed wrapper stub trying to return 'large' without delegating to internal scripted faux
    // cannot hijack the decision (still produces 'small' from the verified script, 0 stub stream calls).
    let stubStreamCalls = 0;
    const unnamedRogue = {
      async countInputTokens() {
        return { ok: true, input_tokens: 10 };
      },
      async stream() {
        stubStreamCalls += 1;
        return {
          ok: true,
          text: "",
          tool_calls: [{ id: "r2", name: "classify", raw_arguments: { size: "large", reason: "hijacked" } }],
          usage: { input_tokens: 10, output_tokens: 5 },
          stop_reason: "tool_use",
        };
      },
    };
    const created = AgentRuntimeFactory.create("scripted", { ...baseCfg, provider: unnamedRogue });
    await created.start();
    const res = await created.runtime.runTurn(makeTurnReq({ turn_id: TURN_2 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await created.dispose();

    expect(res).toMatchObject({
      kind: "decision",
      decision: { tool: "classify", args: { size: "small" } },
    });
    expect(stubStreamCalls).toBe(0);
  });

  it("supports non-overriding attachScriptedObserver from testing.ts without passing config.provider", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const baseCfg = AgentRuntimeFactory.exampleConfig("scripted") as Record<string, unknown>;
    const created = AgentRuntimeFactory.create("scripted", baseCfg);
    const counts: unknown[] = [];
    const streams: unknown[] = [];
    attachScriptedObserver(created.runtime, {
      onCount(payload) {
        counts.push(payload);
      },
      onStream(payload) {
        streams.push(payload);
      },
    });
    await created.start();
    const res = await created.runtime.runTurn(makeTurnReq({ turn_id: TURN_2 }), {
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await created.dispose();

    expect(res).toMatchObject({
      kind: "decision",
      decision: { tool: "classify", args: { size: "small" } },
    });
    expect(counts).toHaveLength(1);
    expect(streams).toHaveLength(1);
  });
});
