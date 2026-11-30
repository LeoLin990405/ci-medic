import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs, {
  cpSync,
  mkdirSync,
  mkdtempSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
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
import { createScriptedAgentRuntime } from "../../../src/reasoning/testing.js";

const REPO_ROOT = resolve(process.cwd());
const GOAL_A = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN_1 = "turn_01ARZ3NDEKTSV4RRFFQ69G6201";
const tempDirs: string[] = [];

function makeTempDir(prefix = "c5-r16-02-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  syncBuiltinESMExports();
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

function createDeploymentTreeCopy(label: string): string {
  const tree = makeTempDir(`cimedic-r16-02-${label}-`);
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
    DATABASE_URL: "postgres://user:r16_pass_1234567890@127.0.0.1:5432/cimedic",
    CIMEDIC_LLM_PROVIDER: "scripted",
    CIMEDIC_TOKEN_VIEWER: "r16_viewer_token_aaaaaaaaaaaaaaaaaaaa1111",
    CIMEDIC_TOKEN_OPERATOR: "r16_operator_token_bbbbbbbbbbbbbbbbbb2222",
    CIMEDIC_TOKEN_ADMIN: "r16_admin_token_ccccccccccccccccccccc3333",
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
  scenarioId: string,
  opts?: { reason?: string; tamperManifest?: boolean },
): {
  fixturesRoot: string;
  lockPath: string;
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
        description: "R16-02 fixture scenario",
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
  writeFileSync(
    manifestPath,
    opts?.tamperManifest
      ? `${JSON.stringify({ ...manifest, allowed_scope: ["tampered/**"] }, null, 2)}\n`
      : manifestText,
  );

  const scriptPath = join(fixtureDir, "scripts", `${scenarioId}.json`);
  writeFileSync(scriptPath, JSON.stringify(makeValidScript(opts?.reason ?? "from-repo")));
  writeFileSync(join(fixtureDir, "mocks", `${scenarioId}.json`), JSON.stringify({ mode: "noop" }));

  const lockPath = join(fixturesRoot, "TRUSTED.lock");
  writeFileSync(
    lockPath,
    `${JSON.stringify(
      {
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

  return { fixturesRoot, lockPath, manifestPath, manifestSha, scriptPath };
}

async function runMainUntilConfigOrExit(
  scriptEntry: string,
  cwd: string,
  env: NodeJS.ProcessEnv,
  timeoutMs = 15_000,
): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}> {
  return await new Promise((resolveDone, rejectDone) => {
    const child = spawn(process.execPath, ["--no-warnings", "--experimental-strip-types", scriptEntry], {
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

describe("R16-02 (Auditor 1 #1/#2 & Auditor 2 #2): deployment repo root binding & child-isolated pinned dir traversal", () => {
  it("ignores Trojan fixtures/TRUSTED.lock in caller cwd and validates only the deployment repository when launching src/main.ts", async () => {
    // Case A: Deployment repo has a tampered manifest, while caller cwd has a valid Trojan TRUSTED.lock.
    // Host MUST validate deployment repo and reject with exit 78 (NOT accept Trojan cwd!).
    const tamperedDeploy = createDeploymentTreeCopy("deploy-tampered");
    seedTrustedFixtureTree(tamperedDeploy, "fix-deploy", "s1", { tamperManifest: true });

    const validTrojanCwd = makeTempDir("c5-r16-02-trojan-valid-");
    seedTrustedFixtureTree(validTrojanCwd, "fix-trojan", "s1", { reason: "from-trojan-cwd" });

    const rTampered = await runMainUntilConfigOrExit(
      join(tamperedDeploy, "src", "main.ts"),
      validTrojanCwd,
      baseMainEnv(),
    );
    expect(rTampered.timedOut, rTampered.stderr).toBe(false);
    expect(rTampered.signal).toBeNull();
    expect(rTampered.code, `stdout=${rTampered.stdout} stderr=${rTampered.stderr}`).toBe(78);
    expect(rTampered.stderr.trim()).toBe("script manifest mismatch");
    expect(rTampered.stdout).not.toContain('"msg":"config"');

    // Case B: Deployment repo is clean (no TRUSTED.lock), while caller cwd has a tampered Trojan TRUSTED.lock.
    // Host MUST ignore caller cwd fixtures and start cleanly (exit 0 on SIGTERM).
    const cleanDeploy = createDeploymentTreeCopy("deploy-clean");
    const tamperedTrojanCwd = makeTempDir("c5-r16-02-trojan-bad-");
    seedTrustedFixtureTree(tamperedTrojanCwd, "fix-trojan-bad", "s1", { tamperManifest: true });

    const rClean = await runMainUntilConfigOrExit(
      join(cleanDeploy, "src", "main.ts"),
      tamperedTrojanCwd,
      baseMainEnv(),
    );
    expect(rClean.timedOut, rClean.stderr).toBe(false);
    expect(rClean.signal).toBeNull();
    expect(rClean.code, rClean.stderr).toBe(0);
    expect(rClean.stdout).toContain('"msg":"config"');
  }, 45_000);

  it("anchors default createFileTrustedLockReader(fixturesRoot) to the deployment repo root and refuses external repoRoot outside test profile", async () => {
    const trojanRepo = makeTempDir("c5-r16-02-trojan-reader-");
    const seeded = seedTrustedFixtureTree(trojanRepo, "fix-trojan", "s1", { reason: "trojan" });

    // Omitting repoRoot must anchor to the deployment repo root, treating external fixtures as external origin (0 scripts).
    const defaultReader = createFileTrustedLockReader(seeded.fixturesRoot);
    expect(await defaultReader.listTrustedScenarios()).toEqual([]);
    expect(await defaultReader.resolveScenarioScript("fix-trojan", "s1")).toBeNull();

    // Outside test profile (production), explicit non-deployment repoRoot override must fail closed.
    vi.stubEnv("NODE_ENV", "production");
    const prodReader = createFileTrustedLockReader(seeded.fixturesRoot, trojanRepo);
    await expect(prodReader.listTrustedScenarios()).rejects.toMatchObject({
      name: "ScriptStartupError",
      exitCode: 78,
      message: "script manifest mismatch",
    });
  });

  it("rejects an external valid-hash manifest passed via custom TrustedLockReader on AgentRuntimeFactory and createScriptedAgentRuntime", async () => {
    const externalRepo = makeTempDir("c5-r16-02-ext-custom-");
    const seeded = seedTrustedFixtureTree(externalRepo, "fix-ext", "s1", {
      reason: "from-external-custom-lock",
    });

    const externalCustomLock: TrustedLockReader = {
      listTrustedScenarios: async () => [
        {
          fixture: "fix-ext",
          scenario: "s1",
          manifestPath: seeded.manifestPath,
          expectedSha256: seeded.manifestSha,
          scriptPath: seeded.scriptPath,
        },
      ],
    };

    const common = {
      trusted_lock: externalCustomLock,
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        targetOf: async () => ({ origin: "fixture" as const, fixture: "fix-ext", scenario: "s1" }),
      },
      goalView: makeGoalView("fix-ext", "s1"),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    };

    const facHandle = AgentRuntimeFactory.create("scripted", common);
    await expect(facHandle.start()).rejects.toMatchObject({
      name: "ScriptStartupError",
      exitCode: 78,
      message: "script manifest mismatch",
    });
    const facTurn = await facHandle.runtime.runTurn({
      ...makeTurnReq(),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    expect(facTurn).toEqual({
      kind: "failed",
      failure: "llm_unavailable",
      detail: "adapter_internal_error",
      invalid_args_preview: null,
      usage: { input_tokens: 0, output_tokens: 0 },
    });
    await facHandle.dispose();

    const directHandle = createScriptedAgentRuntime(common);
    await expect(directHandle.start()).rejects.toMatchObject({
      name: "ScriptStartupError",
      exitCode: 78,
      message: "script manifest mismatch",
    });
    await directHandle.dispose();
  });

  it("performs zero host process.chdir() calls during trusted fixture traversal and keeps host process.cwd() intact", async () => {
    const repo = makeTempDir("c5-r16-02-nochdir-");
    const seeded = seedTrustedFixtureTree(repo, "fix-clean", "s1", { reason: "from-isolated-child" });
    const cwdBefore = process.cwd();
    const chdirSpy = vi.spyOn(process, "chdir");

    const lockReader = createFileTrustedLockReader(seeded.fixturesRoot, repo);
    const rt = createScriptedAgentRuntime({
      trusted_lock: lockReader,
      turnIndex: {
        countTurnsStartedBefore: async () => 0,
        targetOf: async () => ({ origin: "fixture", fixture: "fix-clean", scenario: "s1" }),
      },
      goalView: makeGoalView("fix-clean", "s1"),
      breakers: new BreakerRegistry(),
      secrets: { get: () => undefined, allValues: () => [] },
      logger: makeLogger(),
    });
    await rt.start();
    const res = await rt.runtime.runTurn({
      ...makeTurnReq(),
      signal: new AbortController().signal,
      onEvent: async () => {},
    });
    await rt.dispose();

    expect(chdirSpy).not.toHaveBeenCalled();
    expect(process.cwd()).toBe(cwdBefore);
    expect(res).toMatchObject({
      kind: "decision",
      decision: { tool: "classify", args: { size: "small", reason: "from-isolated-child" } },
    });
  });

  it("fails closed (ScriptStartupError exit 78, runtime unready) when a repoRoot ancestor directory is swapped (symlink or real dir) between realpathSync and open", async () => {
    for (const swapKind of ["symlink", "real_dir"] as const) {
      const base = makeTempDir(`c5-r16-02-anc-${swapKind}-`);
      const ancA = join(base, "anc-a");
      const ancB = join(base, "anc-b");
      const ancMoved = join(base, "anc-a-moved");
      const repoA = join(ancA, "repo");
      const repoB = join(ancB, "repo");
      mkdirSync(repoA, { recursive: true });
      mkdirSync(repoB, { recursive: true });

      const seededA = seedTrustedFixtureTree(repoA, "fix-anc", "s1", { reason: "from-repo-a" });
      seedTrustedFixtureTree(repoB, "fix-anc", "s1", { reason: "from-swapped-ancestor-b" });

      const origRealpathSync = fs.realpathSync;
      let swapped = false;
      vi.spyOn(fs, "realpathSync").mockImplementation(((p: fs.PathLike, opts?: fs.EncodingOption) => {
        const out = origRealpathSync(p, opts);
        if (!swapped && typeof p === "string" && resolve(p) === resolve(repoA)) {
          swapped = true;
          renameSync(ancA, ancMoved);
          if (swapKind === "symlink") {
            symlinkSync(ancB, ancA, "dir");
          } else {
            renameSync(ancB, ancA);
          }
        }
        return out;
      }) as typeof fs.realpathSync);
      syncBuiltinESMExports();

      const lockReader = createFileTrustedLockReader(seededA.fixturesRoot, repoA);
      const rt = createScriptedAgentRuntime({
        trusted_lock: lockReader,
        turnIndex: {
          countTurnsStartedBefore: async () => 0,
          targetOf: async () => ({ origin: "fixture", fixture: "fix-anc", scenario: "s1" }),
        },
        goalView: makeGoalView("fix-anc", "s1"),
        breakers: new BreakerRegistry(),
        secrets: { get: () => undefined, allValues: () => [] },
        logger: makeLogger(),
      });

      await expect(rt.start(), swapKind).rejects.toMatchObject({
        name: "ScriptStartupError",
        exitCode: 78,
        message: "script manifest mismatch",
      });
      const turnRes = await rt.runtime.runTurn({
        ...makeTurnReq(),
        signal: new AbortController().signal,
        onEvent: async () => {},
      });
      expect(turnRes, swapKind).toEqual({
        kind: "failed",
        failure: "llm_unavailable",
        detail: "adapter_internal_error",
        invalid_args_preview: null,
        usage: { input_tokens: 0, output_tokens: 0 },
      });
      await rt.dispose();

      vi.restoreAllMocks();
      syncBuiltinESMExports();
    }
  });

  it("fails closed with exit 78 (no ready config line, no stack trace) when caller cwd is renamed/replaced during load or unlinked before src/main.ts startup", () => {
    // Subcase A: Caller cwd renamed & replaced mid-load in isolated child process -> must NOT mutate cwd and MUST fail closed (exitCode 78, runtime unready).
    const base = makeTempDir("c5-r16-02-cwd-swap-");
    const repo = join(base, "repo");
    const workOrig = join(base, "work-orig");
    const workMoved = join(base, "work-moved");
    mkdirSync(repo, { recursive: true });
    mkdirSync(workOrig, { recursive: true });
    const seeded = seedTrustedFixtureTree(repo, "fix-cwd", "s1", { reason: "ok" });

    const probeScript = [
      'import fs from "node:fs";',
      'import { register, syncBuiltinESMExports } from "node:module";',
      'import { pathToFileURL } from "node:url";',
      'await register("./register-ts.mjs", pathToFileURL(process.env.MAIN_ENTRY).href);',
      'const mod = await import(pathToFileURL(process.env.REASONING_ENTRY).href);',
      'const testing = await import(pathToFileURL(process.env.TESTING_ENTRY).href);',
      'process.chdir(process.env.WORK_ORIG);',
      'let hostChdirCount = 0;',
      'const origChdir = process.chdir.bind(process);',
      'process.chdir = (dir) => { hostChdirCount += 1; return origChdir(dir); };',
      'const origRealpath = fs.realpathSync;',
      'let renamed = false;',
      'fs.realpathSync = function (p, opts) {',
      '  const res = origRealpath.call(fs, p, opts);',
      '  if (!renamed && typeof p === "string" && p.includes("repo")) {',
      '    renamed = true;',
      '    fs.renameSync(process.env.WORK_ORIG, process.env.WORK_MOVED);',
      '    fs.mkdirSync(process.env.WORK_ORIG);',
      '  }',
      '  return res;',
      '};',
      'syncBuiltinESMExports();',
      'const logger = { debug(){}, info(){}, warn(){}, error(){}, child(){ return logger; }, flush: async () => {} };',
      'const gv = { getGoal: async () => { throw new Error("unused"); }, listTasks: async () => [], getTaskResult: async () => null, readPointer: async () => null, readEvent: async () => null, listEvents: async () => [] };',
      'const ti = { countTurnsStartedBefore: async () => 0, targetOf: async () => ({ origin: "fixture", fixture: "fix-cwd", scenario: "s1" }) };',
      'const reader = mod.createFileTrustedLockReader(process.env.FIXTURES_ROOT, process.env.REPO_PATH);',
      'const rt = testing.createScriptedAgentRuntime({ trusted_lock: reader, turnIndex: ti, goalView: gv, breakers: new mod.BreakerRegistry(), secrets: { get: () => undefined, allValues: () => [] }, logger });',
      'let startErr = null;',
      'try { await rt.start(); } catch (e) { startErr = { name: e?.name, exitCode: e?.exitCode, message: e?.message }; }',
      'const turnRes = await rt.runtime.runTurn({ goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV", turn_id: "turn_01ARZ3NDEKTSV4RRFFQ69G6299", phase: "classify", attempt: 1, awaiting_seq: 1, allowed_tools: ["classify", "stop"], context: { prompt_version: "p1", system: "SYS", user: "USR" }, budget_remaining_tokens: 50000, deadline_ms: 5000, signal: new AbortController().signal, onEvent: async () => {} });',
      'await rt.dispose();',
      'console.log(JSON.stringify({ hostChdirCount, startErr, turnKind: turnRes.kind, turnDetail: turnRes.kind === "failed" ? turnRes.detail : null }));',
    ].join("\n");

    const swapRes = spawnSync(
      process.execPath,
      ["--no-warnings", "--experimental-strip-types", "--input-type=module", "-e", probeScript],
      {
        cwd: REPO_ROOT,
        env: {
          ...process.env,
          NODE_ENV: "test",
          MAIN_ENTRY: join(REPO_ROOT, "src", "main.ts"),
          REASONING_ENTRY: join(REPO_ROOT, "src", "reasoning", "index.ts"),
          TESTING_ENTRY: join(REPO_ROOT, "src", "reasoning", "testing.ts"),
          WORK_ORIG: workOrig,
          WORK_MOVED: workMoved,
          FIXTURES_ROOT: seeded.fixturesRoot,
          REPO_PATH: repo,
        },
        encoding: "utf8",
        timeout: 15_000,
      },
    );
    expect(swapRes.signal).toBeNull();
    expect(swapRes.status, swapRes.stderr).toBe(0);
    const parsed = JSON.parse(swapRes.stdout.trim()) as {
      hostChdirCount: number;
      startErr: { name: string; exitCode: number; message: string } | null;
      turnKind: string;
      turnDetail: string | null;
    };
    expect(parsed.hostChdirCount).toBe(0);
    expect(parsed.startErr).toEqual({
      name: "ScriptStartupError",
      exitCode: 78,
      message: "script manifest mismatch",
    });
    expect(parsed.turnKind).toBe("failed");
    expect(parsed.turnDetail).toBe("adapter_internal_error");

    // Subcase B: Caller cwd unlinked right before launching src/main.ts -> must exit 78 cleanly (no ready config line, no stack).
    // R50-05 / R37-04: bootstrap Node at a VALID cwd, then chdir+unlink+dynamic-import main.ts.
    // An inherited unlinked cwd makes macOS Node startup block ~10s and flakes to SIGTERM under
    // serial full-suite load; the guard still faces a real unlinked cwd with PWD set.
    const deployTree = createDeploymentTreeCopy("unlinked-cwd");
    seedTrustedFixtureTree(deployTree, "fix-ok", "s1", { reason: "ok" });
    const ephemeralCwd = makeTempDir("c5-r16-02-unlinked-");
    const launcherPath = join(deployTree, "r16-02-unlinked-launcher.mjs");
    writeFileSync(
      launcherPath,
      [
        'import { rmdirSync } from "node:fs";',
        'import { pathToFileURL } from "node:url";',
        'process.chdir(process.env.EPHEMERAL_CWD);',
        'rmdirSync(process.env.EPHEMERAL_CWD);',
        'await import(pathToFileURL(process.env.DEPLOY_MAIN).href);',
      ].join("\n"),
    );
    const unlinkRes = spawnSync(
      process.execPath,
      ["--no-warnings", "--experimental-strip-types", launcherPath],
      {
        cwd: REPO_ROOT,
        env: {
          ...baseMainEnv(),
          PWD: ephemeralCwd,
          EPHEMERAL_CWD: ephemeralCwd,
          DEPLOY_MAIN: join(deployTree, "src", "main.ts"),
        },
        encoding: "utf8",
        timeout: 15_000,
      },
    );
    expect(unlinkRes.signal, `stderr=${unlinkRes.stderr}`).toBeNull();
    expect(unlinkRes.status, `stderr=${unlinkRes.stderr}`).toBe(78);
    expect(unlinkRes.stdout ?? "").not.toContain('"msg":"config"');
    expect(unlinkRes.stderr ?? "").not.toMatch(/\bat\s+/);
  }, 30_000);
});
