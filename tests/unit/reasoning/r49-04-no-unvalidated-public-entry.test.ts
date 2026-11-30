import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as publicApi from "../../../src/reasoning/index.js";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  PromptStartupError,
  type BuiltContext,
  type GoalView,
  type LLMProvider,
  type Logger,
  type SecretProvider,
  type TurnRequest,
} from "../../../src/reasoning/index.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const tempDirs: string[] = [];

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "c5-r49-04-"));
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
    async getGoal() {
      return {
        goal_id: GOAL_A,
        tenant_id: "default",
        fixture: "fix-math",
        scenario: "s1",
        origin: "fixture",
        state: "dispatch",
        objective: "o",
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

function countingProvider(counts: { calls: number }): LLMProvider {
  return {
    providerId: "anthropic",
    hostKey: "r49-04.local",
    model: "claude-test",
    maxOutputTokens: 2048,
    marginPct: 10,
    marginAbs: 512,
    guardTokens: 2048,
    countTimeoutMs: 5000,
    attemptTimeoutMs: 30000,
    requiresApiKey: false,
    countInputTokens: async () => {
      counts.calls += 1;
      return { ok: true, input_tokens: 10 };
    },
    stream: async () => {
      counts.calls += 1;
      return {
        ok: true,
        text: "",
        tool_calls: [{ id: "s1", name: "stop", raw_arguments: { reason_code: "bad_input", summary: "ok" } }],
        usage: { input_tokens: 10, output_tokens: 5 },
        usage_present: true,
        stop_reason: "tool_use",
      };
    },
  };
}

function makeTurnReq(suffix: string): TurnRequest {
  const context: BuiltContext = { prompt_version: "p1", system: "SYS", user: "u" };
  return {
    goal_id: GOAL_A,
    turn_id: `turn_01ARZ3NDEKTSV4RRFFQ69G${suffix}`,
    phase: "dispatch",
    attempt: 1,
    awaiting_seq: 1,
    allowed_tools: ["stop"],
    context,
    budget_remaining_tokens: 100000,
    deadline_ms: 20_000,
  };
}

const RAW_CONSTRUCTORS = [
  "createPiAgentRuntime",
  "createStepExecutor",
  "createAnthropicProvider",
  "createOpenAIProvider",
] as const;

describe("R49-04 (A2 #3): public entry cannot skip factory startup prompt validation", () => {
  it("(a) src/reasoning/index.ts does not export raw constructors that skip startup validation", () => {
    for (const name of RAW_CONSTRUCTORS) {
      expect(name in publicApi, name).toBe(false);
    }
  });

  it("(b) a missing prompt resource fails start() and cannot run an unvalidated turn", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const counts = { calls: 0 };
    const missingDir = makeTempDir();
    const rt = AgentRuntimeFactory.create("pi", {
      provider: countingProvider(counts),
      goalView: makeGoalView(),
      secrets: { get: () => undefined, allValues: () => [] } satisfies SecretProvider,
      logger: makeLogger(),
      breakers: new BreakerRegistry(),
      prompts_dir: missingDir,
      max_steps: 1,
    });
    await expect(rt.start()).rejects.toBeInstanceOf(PromptStartupError);
    const res = await rt.runtime.runTurn({
      ...makeTurnReq("494B"),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(counts.calls, "unvalidated turn called the provider").toBe(0);
    expect(res.kind).not.toBe("decision");
    await rt.dispose();
  });

  it("(c) a corrupt prompt resource fails start() and cannot run an unvalidated turn", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const counts = { calls: 0 };
    const dir = makeTempDir();
    writeFileSync(join(dir, "p1.md"), "this is not a prompt resource\n", "utf8");
    const rt = AgentRuntimeFactory.create("pi", {
      provider: countingProvider(counts),
      goalView: makeGoalView(),
      secrets: { get: () => undefined, allValues: () => [] } satisfies SecretProvider,
      logger: makeLogger(),
      breakers: new BreakerRegistry(),
      prompts_dir: dir,
      max_steps: 1,
    });
    await expect(rt.start()).rejects.toBeInstanceOf(PromptStartupError);
    const res = await rt.runtime.runTurn({
      ...makeTurnReq("494C"),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(counts.calls, "unvalidated turn called the provider").toBe(0);
    expect(res.kind).not.toBe("decision");
    await rt.dispose();
  });
});
