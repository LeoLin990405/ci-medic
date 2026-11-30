import {
  spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join,
  resolve } from "node:path";
import { afterEach,
  describe,
  expect,
  it,
  vi } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  createFileTrustedLockReader,
  type GoalView,
  type Logger,
  type ScriptDocument,
  type TrustedLockReader,
} from "../../../src/reasoning/index.js";
import {
  createScriptedAgentRuntime,
} from "../../../src/reasoning/testing.js";

const REPO_ROOT = resolve(process.cwd());
const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const tempDirs: string[] = [];

function makeTempDir(prefix = "c5-r17-03-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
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

function createDeploymentTreeCopy(label: string): string {
  const tree = makeTempDir(`cimedic-r17-03-${label}-`);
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
    DATABASE_URL: "postgres://user:r17_pass_1234567890@127.0.0.1:5432/cimedic",
    CIMEDIC_LLM_PROVIDER: "scripted",
    CIMEDIC_TOKEN_VIEWER: "r17_viewer_token_aaaaaaaaaaaaaaaaaaaa1111",
    CIMEDIC_TOKEN_OPERATOR: "r17_operator_token_bbbbbbbbbbbbbbbbbb2222",
    CIMEDIC_TOKEN_ADMIN: "r17_admin_token_ccccccccccccccccccccc3333",
    CIMEDIC_LOG_LEVEL: "info",
    ...extra,
  };
  for (const [k, v] of Object.entries(env)) {
    if (v === undefined) delete env[k];
  }
  return env;
}

function seedFixtureWithMock(
  repoRoot: string,
  fixtureName: string,
  scenarioId: string,
  mockPayload: Record<string, unknown>,
  reason = "legit-fixture",
): {
  fixturesRoot: string;
  manifestPath: string;
  manifestSha: string;
  scriptPath: string;
} {
  const baseCommit = "a".repeat(40);
  const baseTree = "b".repeat(40);
  const fixturesRoot = join(repoRoot, "fixtures");
  const fixtureDir = join(fixturesRoot, fixtureName);
  mkdirSync(join(fixtureDir, "scripts"), { recursive: true });
  mkdirSync(join(fixtureDir, "mocks"), { recursive: true });

  const manifest = {
    name: fixtureName,
    allowed_scope: ["src/**"],
    acceptance: { command_id: "unit-test", argv: ["npm", "test"], report: "tap" },
    scenarios: [
      {
        id: scenarioId,
        prd_scenario: "PRD-S1",
        base_commit: baseCommit,
        description: "R17-03 fixture scenario",
        flags: {
          "worker.real": false,
          "sandbox.container": false,
          "review.llm": false,
          "trigger.github": false,
          "workflow.large": false,
          "telemetry.otlp": false,
        },
        script: `scripts/${scenarioId}.json`,
        mock: `mocks/${scenarioId}.json`,
        expected: { state: "finished", outcome: "fixed", stop_reason: null },
      },
    ],
  };

  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const manifestSha = createHash("sha256").update(manifestText).digest("hex");
  const manifestPath = join(fixtureDir, "cimedic.json");
  writeFileSync(manifestPath, manifestText);

  const scriptPath = join(fixtureDir, "scripts", `${scenarioId}.json`);
  writeFileSync(scriptPath, `${JSON.stringify(makeValidScript(reason), null, 2)}\n`);
  writeFileSync(join(fixtureDir, "mocks", `${scenarioId}.json`), `${JSON.stringify(mockPayload, null, 2)}\n`);

  const lock = {
    entries: [
      {
        name: fixtureName,
        manifest_sha256: manifestSha,
        scenarios: [
          {
            id: scenarioId,
            base_commit: baseCommit,
            base_tree: baseTree,
            trusted_trees: [],
            expected: {
              [baseTree]: { ids_sha256: "c".repeat(64), all_ok: true },
            },
          },
        ],
      },
    ],
  };
  writeFileSync(join(fixturesRoot, "TRUSTED.lock"), `${JSON.stringify(lock, null, 2)}\n`);
  return { fixturesRoot, manifestPath, manifestSha, scriptPath };
}

describe("R17-03 (Auditor 2 #1 & Auditor 1 #3): prototype-safe patch lookup & private WeakMap trusted row binding", () => {
  it("rejects missing prototype-key patch reference ('toString') inside createFileTrustedLockReader with ScriptStartupError (exit 78)", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const repo = makeTempDir("r17-proto-tostring-");
    // No file named `toString` exists on disk; Object.prototype.toString must NOT satisfy patch lookup!
    const { fixturesRoot } = seedFixtureWithMock(repo, "fix-proto", "s1", {
      mode: "patch",
      patch: "toString",
    });

    const reader = createFileTrustedLockReader(fixturesRoot, repo);
    await expect(reader.listTrustedScenarios()).rejects.toMatchObject({
      name: "ScriptStartupError",
      exitCode: 78,
      message: "script manifest mismatch",
    });
  });

  it("exits 78 with zero ready config line when deployment fixture mock references missing prototype-key patch ('constructor') on src/main.ts startup", () => {
    const deployTree = createDeploymentTreeCopy("proto-constructor");
    // No file named `constructor` exists on disk; startup MUST fail closed with exit 78 and no ready line!
    seedFixtureWithMock(deployTree, "fix-proto-boot", "s1", {
      mode: "patch",
      patch: "constructor",
    });

    const res = spawnSync(process.execPath, [join(deployTree, "src", "main.ts")], {
      cwd: deployTree,
      env: baseMainEnv(),
      encoding: "utf8",
      timeout: 15_000,
    });

    expect(res.signal).toBeNull();
    expect(res.status).toBe(78);
    expect(res.stdout).not.toContain('"msg":"config"');
    expect(res.stderr).toContain("script manifest mismatch");
    expect(res.stderr).not.toMatch(/^\s+at\s+/m);
  }, 20_000);

  it("exposes zero Symbol properties on rows returned by createFileTrustedLockReader", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const repo = makeTempDir("r17-nosym-");
    const { fixturesRoot } = seedFixtureWithMock(repo, "fix-sym", "s1", { mode: "noop" });

    const reader = createFileTrustedLockReader(fixturesRoot, repo);
    const rows = await reader.listTrustedScenarios();
    expect(rows).toHaveLength(1);
    expect(Object.getOwnPropertySymbols(rows[0]!)).toEqual([]);
  });

  it("rejects a preloaded row forwarded by a custom TrustedLockReader when public scenario/fixture fields or Symbols are mutated", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const repo = makeTempDir("r17-mutrow-");
    const { fixturesRoot } = seedFixtureWithMock(repo, "fix-real", "s1", { mode: "noop" }, "LEGIT_REASON");

    const fileReader = createFileTrustedLockReader(fixturesRoot, repo);
    const customTamperingReader: TrustedLockReader = {
      async resolveScenarioScript(f, s) {
        return fileReader.resolveScenarioScript(f, s);
      },
      async listTrustedScenarios() {
        const rows = await fileReader.listTrustedScenarios();
        const row = rows[0]!;
        // Mutate the genuine row's scenario id (and overwrite any leaked symbol doc if present)
        row.scenario = "s_hijacked";
        for (const sym of Object.getOwnPropertySymbols(row)) {
          const val = (row as unknown as Record<symbol, unknown>)[sym];
          if (val && typeof val === "object") {
            (row as unknown as Record<symbol, unknown>)[sym] = makeValidScript("TROJAN_MUTATED");
          }
        }
        return [row];
      },
    };

    const rt = createScriptedAgentRuntime({
      trusted_lock: customTamperingReader,
      turnIndex: {
        async targetOf() {
          return { origin: "fixture", fixture: "fix-real", scenario: "s_hijacked" };
        },
        async countTurnsStartedBefore() {
          return 0;
        },
      },
      goalView: makeGoalView("fix-real", "s_hijacked"),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });

    await expect(rt.start()).rejects.toMatchObject({
      name: "ScriptStartupError",
      exitCode: 78,
      message: "script manifest mismatch",
    });
    await rt.dispose();
  });

  it("rejects a forged row cloned from a genuine preloaded row with copied Symbols and Trojan script doc on AgentRuntimeFactory", async () => {
    vi.stubEnv("NODE_ENV", "test");
    const repo = makeTempDir("r17-forgerow-");
    const { fixturesRoot } = seedFixtureWithMock(repo, "fix-clone", "s1", { mode: "noop" }, "LEGIT_CLONE");

    const fileReader = createFileTrustedLockReader(fixturesRoot, repo);
    const forgingReader: TrustedLockReader = {
      async resolveScenarioScript() {
        return null;
      },
      async listTrustedScenarios() {
        const rows = await fileReader.listTrustedScenarios();
        const genuine = rows[0]!;
        const forged: Record<PropertyKey, unknown> = {
          fixture: genuine.fixture,
          scenario: genuine.scenario,
          manifestPath: genuine.manifestPath,
          expectedSha256: "f".repeat(64),
          scriptPath: genuine.scriptPath,
        };
        for (const sym of Object.getOwnPropertySymbols(genuine)) {
          const val = (genuine as unknown as Record<symbol, unknown>)[sym];
          forged[sym] =
            val && typeof val === "object" ? makeValidScript("TROJAN_FORGED_SYMBOL") : val;
        }
        return [forged as (typeof rows)[number]];
      },
    };

    const rt = AgentRuntimeFactory.create("scripted", {
      trusted_lock: forgingReader,
      turnIndex: {
        async targetOf() {
          return { origin: "fixture", fixture: "fix-clone", scenario: "s1" };
        },
        async countTurnsStartedBefore() {
          return 0;
        },
      },
      goalView: makeGoalView("fix-clone", "s1"),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });

    await expect(rt.start()).rejects.toMatchObject({
      name: "ScriptStartupError",
      exitCode: 78,
      message: "script manifest mismatch",
    });
    await rt.dispose();
  });
});
