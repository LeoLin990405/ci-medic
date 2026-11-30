import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  PromptStartupError,
  type GoalView,
  type LLMProvider,
  type Logger,
  type SecretProvider,
} from "../../../src/reasoning/index.js";

const tempDirs: string[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "c5-r31-04-"));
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
        goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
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

const noopSecrets: SecretProvider = {
  get: () => undefined,
  allValues: () => [],
};

const noopProvider: LLMProvider = {
  providerId: "anthropic",
  hostKey: "r31-04.local",
  model: "claude-test",
  maxOutputTokens: 2048,
  marginPct: 10,
  marginAbs: 512,
  guardTokens: 2048,
  countTimeoutMs: 5000,
  attemptTimeoutMs: 30000,
  requiresApiKey: false,
  countInputTokens: async () => ({ ok: true, input_tokens: 1 }),
  stream: async () => ({
    ok: true,
    text: "",
    tool_calls: [],
    usage: { input_tokens: 1, output_tokens: 1 },
    usage_present: true,
    stop_reason: "stop",
  }),
};

describe("R31-04 (A1 #4): AgentRuntimeFactory.start() validates prompt resources (pi & scripted)", () => {
  it("rejects missing prompt directory for pi and scripted factory start()", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const missingDir = makeTempDir();
    const scriptPath = join(import.meta.dirname, "../../../src/reasoning/adapters/pi/resources/example-script.json");
    const pi = AgentRuntimeFactory.create("pi", {
      provider: noopProvider,
      goalView: makeGoalView(),
      secrets: noopSecrets,
      logger: makeLogger(),
      breakers: new BreakerRegistry(),
      prompts_dir: missingDir,
    });
    await expect(pi.start()).rejects.toBeInstanceOf(PromptStartupError);
    await expect(pi.start()).rejects.toMatchObject({ exitCode: 78 });
    await pi.dispose();

    const scripted = AgentRuntimeFactory.create("scripted", {
      script_path: scriptPath,
      turnIndex: {
        async countTurnsStartedBefore() {
          return 0;
        },
        async targetOf() {
          return { origin: "external", fixture: "none", scenario: null };
        },
      },
      goalView: makeGoalView(),
      secrets: noopSecrets,
      logger: makeLogger(),
      prompts_dir: missingDir,
    });
    await expect(scripted.start()).rejects.toBeInstanceOf(PromptStartupError);
    await scripted.dispose();
  });

  it("accepts default shipped prompts on pi and scripted factory start()", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const pi = AgentRuntimeFactory.create("pi", {
      provider: noopProvider,
      goalView: makeGoalView(),
      secrets: noopSecrets,
      logger: makeLogger(),
      breakers: new BreakerRegistry(),
    });
    await expect(pi.start()).resolves.toBeUndefined();
    await pi.dispose();

    const scripted = AgentRuntimeFactory.create("scripted", {
      script: {
        script_version: 1,
        phases: {
          classify: [
            { steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }] }] },
          ],
        },
      },
      turnIndex: {
        async countTurnsStartedBefore() {
          return 0;
        },
        async targetOf() {
          return { origin: "external", fixture: "none", scenario: null };
        },
      },
      goalView: makeGoalView(),
      secrets: noopSecrets,
      logger: makeLogger(),
    });
    await expect(scripted.start()).resolves.toBeUndefined();
    await scripted.dispose();
  });
});