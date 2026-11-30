import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentRuntimeFactory,
  BreakerRegistry,
  createFileTrustedLockReader,
  type GoalView,
  type Logger,
} from "../../../src/reasoning/index.js";

const REPO_ROOT = resolve(process.cwd());
const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createTreeCopy(label: string): string {
  const root = makeTempDir(`cimedic-r11-02-${label}-`);
  const tree = join(root, "repo");
  mkdirSync(tree, { recursive: true });
  cpSync(join(REPO_ROOT, "src"), join(tree, "src"), { recursive: true });
  cpSync(join(REPO_ROOT, "contracts"), join(tree, "contracts"), { recursive: true });
  cpSync(join(REPO_ROOT, "fixtures"), join(tree, "fixtures"), { recursive: true });
  cpSync(join(REPO_ROOT, "package.json"), join(tree, "package.json"));
  cpSync(join(REPO_ROOT, "tsconfig.json"), join(tree, "tsconfig.json"));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(tree, "node_modules"));
  return tree;
}

function makeBaseHostEnv(overrides: Record<string, string | undefined> = {}): Record<string, string> {
  const viewer = "r11_viewer_token_aaaaaaaaaaaaaaaaaaaa1111";
  const operator = "r11_operator_token_bbbbbbbbbbbbbbbbbb2222";
  const admin = "r11_admin_token_ccccccccccccccccccccc3333";
  const dbPass = "r11_db_password_dddddddddddddd4444";
  const dataDir = makeTempDir("cimedic-r11-data-");
  const base: Record<string, string | undefined> = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: makeTempDir("cimedic-r11-home-"),
    DATABASE_URL: `postgres://app:${dbPass}@127.0.0.1:5432/cimedic`,
    CIMEDIC_LLM_PROVIDER: "scripted",
    CIMEDIC_TOKEN_VIEWER: viewer,
    CIMEDIC_TOKEN_OPERATOR: operator,
    CIMEDIC_TOKEN_ADMIN: admin,
    CIMEDIC_DATA_DIR: dataDir,
    ...overrides,
  };
  const clean: Record<string, string> = {};
  for (const [k, v] of Object.entries(base)) {
    if (v !== undefined) clean[k] = v;
  }
  return clean;
}

function runMainExpectExit(cwd: string, env: Record<string, string>): {
  code: number | null;
  signal: NodeJS.Signals | null;
  error: Error | undefined;
  stdout: string;
  stderr: string;
} {
  const res = spawnSync(process.execPath, ["--experimental-strip-types", "src/main.ts"], {
    cwd,
    env,
    encoding: "utf8",
    timeout: 15_000,
  });
  return {
    code: res.status,
    signal: res.signal,
    error: res.error,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
  };
}

async function runMainUntilConfigLine(
  cwd: string,
  env: Record<string, string>,
  timeoutMs = 15_000,
): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}> {
  return await new Promise((resolveDone, rejectDone) => {
    const child = spawn(process.execPath, ["--experimental-strip-types", "src/main.ts"], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let sentTerm = false;
    let timedOut = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (!sentTerm && stdout.includes('"msg":"config"')) {
        sentTerm = true;
        child.kill("SIGTERM");
      }
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      rejectDone(err);
    });
    child.on("exit", (code, signal) => {
      clearTimeout(timer);
      resolveDone({ code, signal, timedOut, stdout, stderr });
    });
  });
}

function validScriptJson(): string {
  return JSON.stringify({
    script_version: 1,
    phases: {
      classify: [
        {
          steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "override-ok" } }] }],
        },
      ],
    },
  });
}

function seedFixtureTree(fixturesRoot: string, name: string, scenario: string, tamperManifest = false): void {
  const baseCommit = "a".repeat(40);
  const baseTree = "b".repeat(40);
  const fixtureDir = join(fixturesRoot, name);
  mkdirSync(join(fixtureDir, "scripts"), { recursive: true });
  mkdirSync(join(fixtureDir, "mocks"), { recursive: true });

  const manifest = {
    name,
    allowed_scope: ["src/**"],
    acceptance: { command_id: "unit-test", argv: ["npm", "test"], report: "tap" },
    scenarios: [
      {
        id: scenario,
        prd_scenario: "PRD-S1",
        base_commit: baseCommit,
        description: "Valid C1 fixture scenario",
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
        expected: { state: "finished", outcome: "fixed", stop_reason: null },
      },
    ],
  };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const manifestSha = createHash("sha256").update(manifestText).digest("hex");
  writeFileSync(
    join(fixtureDir, "cimedic.json"),
    tamperManifest ? `${JSON.stringify({ ...manifest, allowed_scope: ["evil/**"] }, null, 2)}\n` : manifestText,
  );
  writeFileSync(join(fixtureDir, "scripts", `${scenario}.json`), validScriptJson());
  writeFileSync(join(fixtureDir, "mocks", `${scenario}.json`), JSON.stringify({ mode: "noop" }));
  writeFileSync(
    join(fixturesRoot, "TRUSTED.lock"),
    `${JSON.stringify(
      {
        entries: [
          {
            name,
            manifest_sha256: manifestSha,
            scenarios: [
              {
                id: scenario,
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
        fixture: "c5-ext",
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

describe("R11-02 (Auditor 1 #2): non-canonical fixtures_root yields external origin (0 trusted scripts) without blocking startup", () => {
  it("loads 0 trusted scripts from external or non-canonical workspace fixtures_root, starts cleanly with/without valid script_path override, and exits 0 on SIGTERM", async () => {
    const scriptDir = makeTempDir("cimedic-r11-02-script-");
    const validScript = join(scriptDir, "override.json");
    writeFileSync(validScript, validScriptJson());

    // 1. External temp directory as CIMEDIC_FIXTURES_ROOT with valid C1 lock+manifest inside
    {
      const tree = createTreeCopy("ext-with-override");
      const extFixtures = makeTempDir("cimedic-r11-02-ext-");
      seedFixtureTree(extFixtures, "c5-ext", "s1");

      // Reader MUST treat non-canonical root as external origin: 0 trusted scenarios, null resolution.
      const reader = createFileTrustedLockReader(extFixtures, tree);
      expect(await reader.listTrustedScenarios()).toEqual([]);
      expect(await reader.resolveScenarioScript("c5-ext", "s1")).toBeNull();

      // Host with valid process-level script_path override starts cleanly and exits 0 on SIGTERM!
      const rWithOverride = await runMainUntilConfigLine(
        tree,
        makeBaseHostEnv({ CIMEDIC_FIXTURES_ROOT: extFixtures, CIMEDIC_SCRIPT_PATH: validScript }),
      );
      expect(rWithOverride.timedOut, rWithOverride.stderr).toBe(false);
      expect(rWithOverride.code, rWithOverride.stderr).toBe(0);
      expect(rWithOverride.signal).toBeNull();
      expect(rWithOverride.stdout).toContain('"msg":"config"');

      // Host without script_path override also starts cleanly (external semantics, 0 trusted scripts loaded).
      const rNoOverride = await runMainUntilConfigLine(
        tree,
        makeBaseHostEnv({ CIMEDIC_FIXTURES_ROOT: extFixtures }),
      );
      expect(rNoOverride.timedOut, rNoOverride.stderr).toBe(false);
      expect(rNoOverride.code, rNoOverride.stderr).toBe(0);
      expect(rNoOverride.signal).toBeNull();
      expect(rNoOverride.stdout).toContain('"msg":"config"');

      // Scripted runtime using the non-canonical reader without override MUST NEVER run external fixture scripts!
      const rt = AgentRuntimeFactory.create("scripted", {
        trusted_lock: reader,
        goalView: makeGoalView(),
        turnIndex: {
          countTurnsStartedBefore: async () => 0,
          targetOf: async () => ({ origin: "fixture", fixture: "c5-ext", scenario: "s1" }),
        },
        breakers: new BreakerRegistry(),
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
      });
      await rt.start();
      const turnRes = await rt.runtime.runTurn({
        goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69GK01",
        phase: "classify",
        attempt: 1,
        awaiting_seq: 1,
        allowed_tools: ["classify", "stop"],
        context: { prompt_version: "p1", system: "sys", user: "usr" },
        budget_remaining_tokens: 100000,
        deadline_ms: 10_000,
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      await rt.dispose();
      expect(turnRes).toMatchObject({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "script_exhausted",
      });
    }

    // 2. Non-canonical workspace subdirectory (`./alt-fixtures`) with valid script_path override -> clean startup & exit 0
    {
      const tree = createTreeCopy("workspace-alt-root");
      const altFixtures = join(tree, "alt-fixtures");
      mkdirSync(altFixtures, { recursive: true });
      seedFixtureTree(altFixtures, "c5-alt", "s1");

      const r = await runMainUntilConfigLine(
        tree,
        makeBaseHostEnv({ CIMEDIC_FIXTURES_ROOT: "./alt-fixtures", CIMEDIC_SCRIPT_PATH: validScript }),
      );
      expect(r.timedOut, r.stderr).toBe(false);
      expect(r.code, r.stderr).toBe(0);
      expect(r.signal).toBeNull();
      expect(r.stdout).toContain('"msg":"config"');
    }
  }, 45_000);

  it("still rejects invalid/unreadable explicit script_path under non-canonical fixtures_root AND rejects tampered canonical <repoRoot>/fixtures even when valid script_path is set", () => {
    const scriptDir = makeTempDir("cimedic-r11-02-bad-");
    const validScript = join(scriptDir, "valid.json");
    writeFileSync(validScript, validScriptJson());
    const badScript = join(scriptDir, "bad.json");
    writeFileSync(
      badScript,
      JSON.stringify({
        script_version: 1,
        phases: { classify: [{ steps: [{ attempts: [{ error: "http_418" }] }] }] },
      }),
    );

    // 1. Non-canonical fixtures_root + unreadable script_path -> exit 78 "script unreadable"
    {
      const tree = createTreeCopy("ext-missing-script");
      const extFixtures = makeTempDir("cimedic-r11-02-ext-missing-");
      const r = runMainExpectExit(
        tree,
        makeBaseHostEnv({
          CIMEDIC_FIXTURES_ROOT: extFixtures,
          CIMEDIC_SCRIPT_PATH: join(scriptDir, "missing.json"),
        }),
      );
      expect(r.error).toBeUndefined();
      expect(r.signal).toBeNull();
      expect(r.code, r.stderr).toBe(78);
      expect(r.stderr).toContain("script unreadable");
    }

    // 2. Non-canonical fixtures_root + invalid script_path -> exit 78 "invalid script /phases/..."
    {
      const tree = createTreeCopy("ext-bad-script");
      const extFixtures = makeTempDir("cimedic-r11-02-ext-bad-");
      const r = runMainExpectExit(
        tree,
        makeBaseHostEnv({ CIMEDIC_FIXTURES_ROOT: extFixtures, CIMEDIC_SCRIPT_PATH: badScript }),
      );
      expect(r.error).toBeUndefined();
      expect(r.signal).toBeNull();
      expect(r.code, r.stderr).toBe(78);
      expect(r.stderr).toContain("invalid script");
      expect(r.stderr).toMatch(/\/phases\//);
    }

    // 3. Canonical <repoRoot>/fixtures tampered + valid script_path override -> STILL exit 78 "script manifest mismatch"!
    {
      const tree = createTreeCopy("canonical-tampered-with-override");
      seedFixtureTree(join(tree, "fixtures"), "c5-tampered", "s1", true);
      const r = runMainExpectExit(tree, makeBaseHostEnv({ CIMEDIC_SCRIPT_PATH: validScript }));
      expect(r.error).toBeUndefined();
      expect(r.signal).toBeNull();
      expect(r.code, r.stderr).toBe(78);
      expect(r.stderr).toContain("script manifest mismatch");
    }
  }, 45_000);
});
