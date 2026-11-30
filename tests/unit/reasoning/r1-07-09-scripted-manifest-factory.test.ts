import {
  createHash } from "node:crypto";
import { mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach,
  describe,
  expect,
  it } from "vitest";
import {
  BreakerRegistry,
  LLMProviderFactory,
  createFileTrustedLockReader,
  type BuiltContext,
  type GoalView,
  type Logger,
  type MonotonicClock,
  type ScriptDocument,
  type TrustedLockReader,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import {
  createScriptedAgentRuntime,
} from "../../../src/reasoning/testing.js";

const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA1";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "c5-r1-07-"));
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

function makeClock(now = 1000): MonotonicClock {
  return { now: () => now };
}

function validScriptJson(reason: string): string {
  return JSON.stringify({
    script_version: 1,
    phases: {
      classify: [{ steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason } }] }] }],
    },
  });
}

describe("R1-07 (A1#7/A2-C7): scripted manifest parsing, path/symlink boundary, and zero unverified runtime fallback", () => {
  it("rejects manifest without matching scenario/script instead of loading arbitrary external scriptPath", async () => {
    const dir = makeTempDir();
    const manifestPath = join(dir, "manifest.json");
    // Manifest has only name and no scenarios!
    const manifestBytes = '{"name":"fix-math"}';
    writeFileSync(manifestPath, manifestBytes);
    const sha = createHash("sha256").update(manifestBytes).digest("hex");

    const strayScript = join(dir, "unreferenced.json");
    writeFileSync(strayScript, validScriptJson("stray"));

    const badLock: TrustedLockReader = {
      resolveScenarioScript: async () => ({ scriptPath: strayScript, manifestSha256: sha }),
      listTrustedScenarios: async () => [
        { fixture: "fix-math", scenario: "s1", manifestPath, expectedSha256: sha, scriptPath: strayScript },
      ],
    };

    const rt = createScriptedAgentRuntime({
      trusted_lock: badLock,
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        targetOf: async () => ({ origin: "fixture", fixture: "fix-math", scenario: "s1" }),
      },
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(makeClock()),
      clock: makeClock(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });

    await expect(rt.start()).rejects.toThrow(/script manifest mismatch/);
  });

  it("rejects symlink and parent-traversal (../) script paths declared inside a verified manifest", async () => {
    const outerDir = makeTempDir();
    const fixtureDir = mkdtempSync(join(outerDir, "fix-"));
    const outsideScript = join(outerDir, "outside.json");
    writeFileSync(outsideScript, validScriptJson("escaped"));

    // 1. Parent traversal "../outside.json"
    {
      const manifestPath = join(fixtureDir, "manifest-trav.json");
      const content = JSON.stringify({
        name: "fix-math",
        scenarios: [{ id: "s1", script: "../outside.json" }],
      });
      writeFileSync(manifestPath, content);
      const sha = createHash("sha256").update(content).digest("hex");

      const rt = createScriptedAgentRuntime({
        trusted_lock: {
          resolveScenarioScript: async () => null,
          listTrustedScenarios: async () => [
            { fixture: "fix-math", scenario: "s1", manifestPath, expectedSha256: sha, scriptPath: outsideScript },
          ],
        },
        turnIndex: {
          countTurnsStartedBefore: async () => 0,
          targetOf: async () => ({ origin: "fixture", fixture: "fix-math", scenario: "s1" }),
        },
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(makeClock()),
        clock: makeClock(),
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
      });
      await expect(rt.start()).rejects.toThrow(/script manifest mismatch/);
    }

    // 2. Symlink inside fixtureDir pointing outside
    {
      const symlinkPath = join(fixtureDir, "link.json");
      symlinkSync(outsideScript, symlinkPath);
      const manifestPath = join(fixtureDir, "manifest-sym.json");
      const content = JSON.stringify({
        name: "fix-math",
        scenarios: [{ id: "s1", script: "link.json" }],
      });
      writeFileSync(manifestPath, content);
      const sha = createHash("sha256").update(content).digest("hex");

      const rt = createScriptedAgentRuntime({
        trusted_lock: {
          resolveScenarioScript: async () => null,
          listTrustedScenarios: async () => [
            { fixture: "fix-math", scenario: "s1", manifestPath, expectedSha256: sha, scriptPath: symlinkPath },
          ],
        },
        turnIndex: {
          countTurnsStartedBefore: async () => 0,
          targetOf: async () => ({ origin: "fixture", fixture: "fix-math", scenario: "s1" }),
        },
        goalView: makeGoalView(),
        breakers: new BreakerRegistry(makeClock()),
        clock: makeClock(),
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
      });
      await expect(rt.start()).rejects.toThrow(/script manifest mismatch/);
    }
  });

  it("never falls back to unverified runtime resolveScenarioScript on cache miss and returns script_exhausted", async () => {
    const repo = makeTempDir();
    const fixturesRoot = join(repo, "fixtures");
    const fixtureDir = join(fixturesRoot, "fix-math");
    mkdirSync(join(fixtureDir, "scripts"), { recursive: true });
    mkdirSync(join(fixtureDir, "mocks"), { recursive: true });
    const baseCommit = "a".repeat(40);
    const baseTree = "b".repeat(40);

    const okScript = join(fixtureDir, "scripts", "s1.json");
    writeFileSync(okScript, validScriptJson("verified"));
    writeFileSync(join(fixtureDir, "mocks", "s1.json"), JSON.stringify({ mode: "noop" }));
    const unverifiedScript = join(repo, "unlisted.json");
    writeFileSync(unverifiedScript, validScriptJson("sneaky"));

    const manifestPath = join(fixtureDir, "cimedic.json");
    const manifestContent = `${JSON.stringify(
      {
        name: "fix-math",
        allowed_scope: ["src/**"],
        acceptance: { command_id: "unit-test", argv: ["npm", "test"], report: "tap" },
        scenarios: [
          {
            id: "s1",
            prd_scenario: "PRD-S1",
            base_commit: baseCommit,
            description: "verified scenario",
            flags: {
              "worker.real": false,
              "sandbox.container": false,
              "review.llm": false,
              "trigger.github": false,
              "workflow.large": false,
              "telemetry.otlp": false,
            },
            script: "scripts/s1.json",
            mock: "mocks/s1.json",
            expected: { state: "finished", outcome: "fixed", stop_reason: null },
          },
        ],
      },
      null,
      2,
    )}\n`;
    writeFileSync(manifestPath, manifestContent);
    const sha = createHash("sha256").update(manifestContent).digest("hex");
    writeFileSync(
      join(fixturesRoot, "TRUSTED.lock"),
      `${JSON.stringify(
        {
          entries: [
            {
              name: "fix-math",
              manifest_sha256: sha,
              scenarios: [
                {
                  id: "s1",
                  base_commit: baseCommit,
                  base_tree: baseTree,
                  trusted_trees: [],
                  expected: { [baseTree]: { ids_sha256: "c".repeat(64), all_ok: true } },
                },
              ],
            },
          ],
        },
        null,
        2,
      )}\n`,
    );

    const fileReader = createFileTrustedLockReader(fixturesRoot, repo);
    let fallbackCalled = false;
    const rt = createScriptedAgentRuntime({
      trusted_lock: {
        async resolveScenarioScript() {
          fallbackCalled = true;
          return { scriptPath: unverifiedScript, manifestSha256: "0".repeat(64) };
        },
        async listTrustedScenarios() {
          return fileReader.listTrustedScenarios();
        },
      },
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        targetOf: async () => ({ origin: "fixture", fixture: "fix-math", scenario: "unlisted" }),
      },
      goalView: makeGoalView(),
      breakers: new BreakerRegistry(makeClock()),
      clock: makeClock(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    await rt.start();

    const res = await rt.runtime.runTurn({
      ...makeTurnReq(),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });

    expect(fallbackCalled).toBe(false);
    expect(res).toMatchObject({ kind: "failed", failure: "llm_unavailable", detail: "script_exhausted" });
    await rt.dispose();
  });
});

describe("R1-09 (A1#9): LLMProviderFactory('scripted') runs real scripts and honors dispose()", () => {
  it("executes non-empty scripted tool calls through LLMProviderFactory.create('scripted') and aborts after dispose()", async () => {
    const script: ScriptDocument = {
      script_version: 1,
      phases: {
        classify: [
          {
            steps: [
              {
                tool_calls: [{ name: "classify", arguments: { size: "small", reason: "from-factory" } }],
              },
            ],
          },
        ],
      },
    };
    const entry = script.phases.classify![0]!;

    const created = LLMProviderFactory.create("scripted", { script, entry });
    await created.start();

    const payload = {
      model: created.provider.model,
      system: "SYS",
      messages: [{ role: "user" as const, content: "USR" }],
      tools: [],
      tool_choice: "auto" as const,
      max_tokens: 512,
    };
    const countRes = await created.provider.countInputTokens(payload, {
      signal: new AbortController().signal,
      timeoutMs: 5000,
    });
    expect(countRes.ok).toBe(true);

    const streamRes = await created.provider.stream(payload, {
      signal: new AbortController().signal,
      timeoutMs: 5000,
    });
    expect(streamRes.ok).toBe(true);
    if (streamRes.ok) {
      expect(streamRes.tool_calls).toHaveLength(1);
      expect(streamRes.tool_calls[0]!.name).toBe("classify");
      expect(streamRes.tool_calls[0]!.raw_arguments).toEqual({ size: "small", reason: "from-factory" });
    }

    await created.dispose();

    const afterDisposeCount = await created.provider.countInputTokens(payload, {
      signal: new AbortController().signal,
      timeoutMs: 5000,
    });
    expect(afterDisposeCount).toEqual({ ok: false, error_kind: "aborted" });

    const afterDisposeStream = await created.provider.stream(payload, {
      signal: new AbortController().signal,
      timeoutMs: 5000,
    });
    expect(afterDisposeStream).toEqual({ ok: false, error_kind: "aborted" });
  });
});
