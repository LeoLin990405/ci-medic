import {
  spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach,
  describe,
  expect,
  it } from "vitest";
import * as reasoningPublic from "../../../src/reasoning/index.js";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  createFileTrustedLockReader,
  type BuiltContext,
  type GoalView,
  type Logger,
  type ScriptDocument,
  type TrustedLockReader,
  type TurnRequest,
} from "../../../src/reasoning/index.js";
import {
  createScriptedAgentRuntime,
} from "../../../src/reasoning/testing.js";

const REPO_ROOT = process.cwd();
const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FA1";
const tempDirs: string[] = [];

function makeTempDir(prefix = "c5-r15-03-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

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

function makeGoalView(fixture: string, scenario: string): GoalView {
  return {
    async getGoal() {
      return {
        goal_id: GOAL_A,
        tenant_id: "default",
        fixture,
        scenario,
        origin: "fixture",
        state: "classify",
        objective: "fix test",
        allowed_scope: ["src/**"],
        evidence: [],
        budget: { max_tokens: 50000, max_agent_turns: 10, max_worker_runs: 5, max_wall_clock_s: 600 },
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

function makeTurnReq(): TurnRequest {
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
    budget_remaining_tokens: 50000,
    deadline_ms: 30000,
  };
}

function makeValidScript(reason: string): ScriptDocument {
  return {
    script_version: 1,
    phases: {
      classify: [
        {
          steps: [
            {
              tool_calls: [{ name: "classify", arguments: { size: "small", reason } }],
            },
          ],
        },
      ],
    },
  };
}

function createTreeCopy(label: string): string {
  const tree = makeTempDir(`cimedic-r15-03-${label}-`);
  cpSync(join(REPO_ROOT, "src"), join(tree, "src"), { recursive: true });
  cpSync(join(REPO_ROOT, "contracts"), join(tree, "contracts"), { recursive: true });
  cpSync(join(REPO_ROOT, "tsconfig.json"), join(tree, "tsconfig.json"));
  cpSync(join(REPO_ROOT, "package.json"), join(tree, "package.json"));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(tree, "node_modules"), "dir");
  mkdirSync(join(tree, "fixtures"), { recursive: true });
  return tree;
}

function baseMainEnv(extra: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    PATH: process.env["PATH"],
    NODE_ENV: "production",
    DATABASE_URL: "postgres://user:r15_pass_1234567890@127.0.0.1:5432/cimedic",
    CIMEDIC_LLM_PROVIDER: "scripted",
    CIMEDIC_TOKEN_VIEWER: "r15_viewer_token_aaaaaaaaaaaaaaaaaaaa1111",
    CIMEDIC_TOKEN_OPERATOR: "r15_operator_token_bbbbbbbbbbbbbbbbbb2222",
    CIMEDIC_TOKEN_ADMIN: "r15_admin_token_ccccccccccccccccccccc3333",
    CIMEDIC_LOG_LEVEL: "info",
    ...extra,
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete env[k];
  }
  return env;
}

function seedTrustedFixtureTree(
  repoRoot: string,
  fixtureName: string,
  scenario: string,
  reason = "from-pinned-fd",
): {
  fixturesRoot: string;
  lockPath: string;
  fixtureDir: string;
  manifestPath: string;
  manifestSha: string;
  scriptPath: string;
  mockPath: string;
  patchPath: string;
} {
  const fixturesRoot = join(repoRoot, "fixtures");
  const fixtureDir = join(fixturesRoot, fixtureName);
  const scriptsDir = join(fixtureDir, "scripts");
  const mocksDir = join(fixtureDir, "mocks");
  const patchesDir = join(fixtureDir, "patches");
  mkdirSync(scriptsDir, { recursive: true });
  mkdirSync(mocksDir, { recursive: true });
  mkdirSync(patchesDir, { recursive: true });

  const baseCommit = "a".repeat(40);
  const baseTree = "b".repeat(40);
  const manifest = {
    name: fixtureName,
    allowed_scope: ["src/**"],
    acceptance: {
      command_id: "unit-test",
      argv: ["npm", "test"],
      report: "tap",
    },
    scenarios: [
      {
        id: scenario,
        prd_scenario: "PRD-S1",
        base_commit: baseCommit,
        description: "R15-03 kernel-pinned fixture test",
        flags: {
          "worker.real": false,
          "sandbox.container": false,
          "review.llm": false,
          "trigger.github": false,
          "workflow.large": false,
          "telemetry.otlp": false,
        },
        script: `scripts/${scenario}.json`,
        mock: `mocks/${scenario}.json`,
        expected: {
          state: "finished",
          outcome: "fixed",
          stop_reason: null,
        },
      },
    ],
  };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const manifestSha = createHash("sha256").update(manifestText).digest("hex");
  const manifestPath = join(fixtureDir, "cimedic.json");
  writeFileSync(manifestPath, manifestText);

  const scriptPath = join(scriptsDir, `${scenario}.json`);
  writeFileSync(scriptPath, JSON.stringify(makeValidScript(reason)));

  const patchPath = join(patchesDir, `${scenario}.diff`);
  writeFileSync(patchPath, "--- a/src/x.ts\n+++ b/src/x.ts\n");

  const mockPath = join(mocksDir, `${scenario}.json`);
  writeFileSync(mockPath, JSON.stringify({ mode: "patch", patch: `patches/${scenario}.diff` }));

  const lockPath = join(fixturesRoot, "TRUSTED.lock");
  writeFileSync(
    lockPath,
    JSON.stringify(
      {
        entries: [
          {
            name: fixtureName,
            manifest_sha256: manifestSha,
            scenarios: [
              {
                id: scenario,
                base_commit: baseCommit,
                base_tree: baseTree,
                trusted_trees: [],
                expected: {
                  [baseTree]: {
                    ids_sha256: "c".repeat(64),
                    all_ok: true,
                  },
                },
              },
            ],
          },
        ],
      },
      null,
      2,
    ),
  );

  return { fixturesRoot, lockPath, fixtureDir, manifestPath, manifestSha, scriptPath, mockPath, patchPath };
}

describe("R15-03 (Auditor 1 #3/#4 & Auditor 2 #4): kernel-pinned single-FD trusted fixtures & exclusive public factory", () => {
  it("binds single-FD verified scenario script from createFileTrustedLockReader without reopening disk paths on start() (zero TOCTOU symlink/FIFO swap)", async () => {
    const repoRoot = makeTempDir("c5-r15-03-toctou-");
    const outsideDir = makeTempDir("c5-r15-03-outside-");
    const outsideScript = join(outsideDir, "evil.json");
    writeFileSync(outsideScript, JSON.stringify(makeValidScript("from-outside-symlink")));

    const seeded = seedTrustedFixtureTree(repoRoot, "fix-pin", "s1", "from-pinned-fd");
    const realLock = createFileTrustedLockReader(seeded.fixturesRoot, repoRoot);

    // After createFileTrustedLockReader validates via kernel-pinned FDs, immediately swap
    // scripts/s1.json to a symlink pointing outside fixturesRoot AND swap cimedic.json to a FIFO.
    // A single-FD runtime MUST NOT reopen either path during start() and MUST run "from-pinned-fd".
    const swapAfterLockReader: TrustedLockReader = {
      async listTrustedScenarios() {
        const rows = await realLock.listTrustedScenarios();
        unlinkSync(seeded.scriptPath);
        symlinkSync(outsideScript, seeded.scriptPath);
        unlinkSync(seeded.manifestPath);
        const mk = spawnSync("mkfifo", [seeded.manifestPath], { encoding: "utf8" });
        expect(mk.status).toBe(0);
        return rows;
      },
    };

    const handle = createScriptedAgentRuntime({
      trusted_lock: swapAfterLockReader,
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        targetOf: async () => ({ origin: "fixture", fixture: "fix-pin", scenario: "s1" }),
      },
      goalView: makeGoalView("fix-pin", "s1"),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    await handle.start();
    const res = await handle.runtime.runTurn({
      ...makeTurnReq(),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await handle.dispose();

    expect(res).toMatchObject({
      kind: "decision",
      decision: { tool: "classify", args: { size: "small", reason: "from-pinned-fd" } },
    });
  });

  it("rejects FIFO on TRUSTED.lock, cimedic.json, mock, patch, and locked script promptly with exit 78", () => {
    const targets: Array<"lockPath" | "manifestPath" | "mockPath" | "patchPath" | "scriptPath"> = [
      "lockPath",
      "manifestPath",
      "mockPath",
      "patchPath",
      "scriptPath",
    ];
    const tree = createTreeCopy("fifo-all");

    for (const target of targets) {
      rmSync(join(tree, "fixtures"), { recursive: true, force: true });
      mkdirSync(join(tree, "fixtures"), { recursive: true });
      const seeded = seedTrustedFixtureTree(tree, "fix-fifo", "s1");
      unlinkSync(seeded[target]);
      const mk = spawnSync("mkfifo", [seeded[target]], { encoding: "utf8" });
      expect(mk.status, target).toBe(0);

      const res = spawnSync(
        process.execPath,
        ["--no-warnings", "--experimental-strip-types", "src/main.ts"],
        {
          cwd: tree,
          env: baseMainEnv(),
          encoding: "utf8",
          timeout: 10_000,
        },
      );
      expect(res.signal, target).toBeNull();
      expect(res.status, `${target}: ${res.stderr}`).toBe(78);
      expect(res.stderr.trim(), target).toBe("script manifest mismatch");
    }
  }, 60_000);

  it("rejects symlink leaf, symlink intermediate dir, and FIFO manifest in custom TrustedLockReader paths via kernel-pinned O_NOFOLLOW|O_NONBLOCK", async () => {
    const outsideDir = makeTempDir("c5-r15-03-ext-");
    const outsideScript = join(outsideDir, "s1.json");
    writeFileSync(outsideScript, JSON.stringify(makeValidScript("evil")));

    // 1. Symlink leaf on scenario script
    {
      const repo = makeTempDir("c5-r15-03-symleaf-");
      const seeded = seedTrustedFixtureTree(repo, "fix-a", "s1");
      unlinkSync(seeded.scriptPath);
      symlinkSync(outsideScript, seeded.scriptPath);
      const customLock: TrustedLockReader = {
        listTrustedScenarios: async () => [
          {
            fixture: "fix-a",
            scenario: "s1",
            manifestPath: seeded.manifestPath,
            expectedSha256: seeded.manifestSha,
          },
        ],
      };
      const h = createScriptedAgentRuntime({
        trusted_lock: customLock,
        turnIndex: {
          countTurnsStartedBefore: async () => 0,
          targetOf: async () => ({ origin: "fixture", fixture: "fix-a", scenario: "s1" }),
        },
        goalView: makeGoalView("fix-a", "s1"),
        breakers: new BreakerRegistry(),
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
      });
      await expect(h.start()).rejects.toMatchObject({
        name: "ScriptStartupError",
        exitCode: 78,
        message: "script manifest mismatch",
      });
      await h.dispose();
    }

    // 2. Symlink intermediate directory (`scripts` -> outsideDir)
    {
      const repo = makeTempDir("c5-r15-03-symdir-");
      const seeded = seedTrustedFixtureTree(repo, "fix-b", "s1");
      rmSync(join(seeded.fixtureDir, "scripts"), { recursive: true, force: true });
      symlinkSync(outsideDir, join(seeded.fixtureDir, "scripts"), "dir");
      const customLock: TrustedLockReader = {
        listTrustedScenarios: async () => [
          {
            fixture: "fix-b",
            scenario: "s1",
            manifestPath: seeded.manifestPath,
            expectedSha256: seeded.manifestSha,
          },
        ],
      };
      const h = createScriptedAgentRuntime({
        trusted_lock: customLock,
        turnIndex: {
          countTurnsStartedBefore: async () => 0,
          targetOf: async () => ({ origin: "fixture", fixture: "fix-b", scenario: "s1" }),
        },
        goalView: makeGoalView("fix-b", "s1"),
        breakers: new BreakerRegistry(),
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
      });
      await expect(h.start()).rejects.toMatchObject({
        name: "ScriptStartupError",
        exitCode: 78,
        message: "script manifest mismatch",
      });
      await h.dispose();
    }

    // 3. FIFO on manifestPath
    {
      const repo = makeTempDir("c5-r15-03-fifoman-");
      const seeded = seedTrustedFixtureTree(repo, "fix-c", "s1");
      unlinkSync(seeded.manifestPath);
      const mk = spawnSync("mkfifo", [seeded.manifestPath], { encoding: "utf8" });
      expect(mk.status).toBe(0);
      const customLock: TrustedLockReader = {
        listTrustedScenarios: async () => [
          {
            fixture: "fix-c",
            scenario: "s1",
            manifestPath: seeded.manifestPath,
            expectedSha256: seeded.manifestSha,
          },
        ],
      };
      const h = createScriptedAgentRuntime({
        trusted_lock: customLock,
        turnIndex: {
          countTurnsStartedBefore: async () => 0,
          targetOf: async () => ({ origin: "fixture", fixture: "fix-c", scenario: "s1" }),
        },
        goalView: makeGoalView("fix-c", "s1"),
        breakers: new BreakerRegistry(),
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
      });
      await expect(h.start()).rejects.toMatchObject({
        name: "ScriptStartupError",
        exitCode: 78,
        message: "script manifest mismatch",
      });
      await h.dispose();
    }
  });

  it("rejects conflicting public { script, script_path } on AgentRuntimeFactory and keeps startup handoff internal", () => {
    const dir = makeTempDir("c5-r15-03-fac-");
    const scriptPath = join(dir, "s.json");
    const doc = makeValidScript("ok");
    writeFileSync(scriptPath, JSON.stringify(doc));

    expect(() =>
      AgentRuntimeFactory.create("scripted", {
        script_path: scriptPath,
        script: doc,
        turnIndex: {
          countTurnsStartedBefore: async () => 0,
          targetOf: async () => ({ origin: "fixture", fixture: "f", scenario: "s1" }),
        },
        goalView: makeGoalView("f", "s1"),
        breakers: new BreakerRegistry(),
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
      }),
    ).toThrow(/factory_invalid_config.*\/script/);

    expect(() =>
      createScriptedAgentRuntime({
        script_path: scriptPath,
        script: doc,
        turnIndex: {
          countTurnsStartedBefore: async () => 0,
          targetOf: async () => ({ origin: "fixture", fixture: "f", scenario: "s1" }),
        },
        goalView: makeGoalView("f", "s1"),
        breakers: new BreakerRegistry(),
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
      }),
    ).toThrow(/factory_invalid_config.*\/script/);

    expect("readStartupScriptHandoff" in reasoningPublic).toBe(false);
    expect("attachStartupScriptHandoff" in reasoningPublic).toBe(false);
    expect("readAndValidateScriptFile" in reasoningPublic).toBe(false);
  });
});
