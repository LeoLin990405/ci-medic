import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { listenLoopbackOrSkip } from "./loopback-listen-helper.js";

const REPO_ROOT = resolve(process.cwd());
const LOG_FIELDS = ["ts", "level", "msg", "goal_id", "task_id", "trace_id", "request_id", "detail"];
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

function hasAbsoluteFilePath(text: string): boolean {
  return (
    /(^|[\s"'(=:])\/(Users|private|tmp|var|home|etc|opt|usr|Volumes)\//.test(text) ||
    /[A-Z]:\\/.test(text)
  );
}

function hasStack(text: string): boolean {
  return /\n\s+at\s+\S+/.test(text) || /\.(ts|js|mjs):\d+:\d+/.test(text);
}

function createTreeCopy(label: string): string {
  const root = makeTempDir(`cimedic-r10-main-${label}-`);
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
  const viewer = "r10_viewer_token_aaaaaaaaaaaaaaaaaaaa1111";
  const operator = "r10_operator_token_bbbbbbbbbbbbbbbbbb2222";
  const admin = "r10_admin_token_ccccccccccccccccccccc3333";
  const dbPass = "r10_db_password_dddddddddddddd4444";
  const dataDir = makeTempDir("cimedic-r10-data-");
  const base: Record<string, string | undefined> = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: makeTempDir("cimedic-r10-home-"),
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
          steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }] }],
        },
      ],
    },
  });
}

function buildValidFixtureManifest(name: string, scenario: string, baseCommit: string): Record<string, unknown> {
  return {
    name,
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
        description: "Valid C1 schema fixture scenario",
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
}

function buildValidTrustedLock(
  name: string,
  manifestSha256: string,
  scenario: string,
  baseCommit: string,
): Record<string, unknown> {
  const baseTree = "b".repeat(40);
  return {
    entries: [
      {
        name,
        manifest_sha256: manifestSha256,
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
  };
}

function seedValidC1Fixture(
  fixturesRoot: string,
  name: string,
  scenario: string,
  opts?: {
    scriptText?: string;
    mockObj?: Record<string, unknown>;
    patchText?: string;
  },
): {
  fixtureDir: string;
  manifestPath: string;
  manifestSha: string;
  scriptPath: string;
  mockPath: string;
  patchPath?: string;
} {
  const baseCommit = "a".repeat(40);
  const fixtureDir = join(fixturesRoot, name);
  const scriptsDir = join(fixtureDir, "scripts");
  const mocksDir = join(fixtureDir, "mocks");
  mkdirSync(scriptsDir, { recursive: true });
  mkdirSync(mocksDir, { recursive: true });

  const manifest = buildValidFixtureManifest(name, scenario, baseCommit);
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  const manifestSha = createHash("sha256").update(manifestText).digest("hex");
  const manifestPath = join(fixtureDir, "cimedic.json");
  writeFileSync(manifestPath, manifestText);

  const scriptPath = join(scriptsDir, `${scenario}.json`);
  writeFileSync(scriptPath, opts?.scriptText ?? validScriptJson());

  const mockPath = join(mocksDir, `${scenario}.json`);
  let patchPath: string | undefined;
  if (opts?.patchText !== undefined) {
    const patchesDir = join(fixtureDir, "patches");
    mkdirSync(patchesDir, { recursive: true });
    patchPath = join(patchesDir, `${scenario}.diff`);
    writeFileSync(patchPath, opts.patchText);
    writeFileSync(mockPath, JSON.stringify(opts.mockObj ?? { mode: "patch", patch: `patches/${scenario}.diff` }));
  } else {
    writeFileSync(mockPath, JSON.stringify(opts?.mockObj ?? { mode: "noop" }));
  }

  writeFileSync(
    join(fixturesRoot, "TRUSTED.lock"),
    `${JSON.stringify(buildValidTrustedLock(name, manifestSha, scenario, baseCommit), null, 2)}\n`,
  );

  return {
    fixtureDir,
    manifestPath,
    manifestSha,
    scriptPath,
    mockPath,
    ...(patchPath !== undefined ? { patchPath } : {}),
  };
}

describe("R10-03 (A1 #3 / A2 #3): canonical trusted fixture root, symlink ancestor/leaf rejection, and full C1 lock/manifest schema validation", () => {
  it("rejects symlinked canonical fixtures root / fixture dir / script dir / mock / patch with exit 78 script manifest mismatch while treating external CIMEDIC_FIXTURES_ROOT as untrusted external origin", async () => {
    // 1. External CIMEDIC_FIXTURES_ROOT confers external origin (0 trusted scripts loaded) without blocking startup
    {
      const tree = createTreeCopy("ext-root");
      const externalFixtures = makeTempDir("cimedic-r10-ext-fixtures-");
      seedValidC1Fixture(externalFixtures, "c5-ext", "s1");
      const r = await runMainUntilConfigLine(tree, makeBaseHostEnv({ CIMEDIC_FIXTURES_ROOT: externalFixtures }));
      expect(r.timedOut, r.stderr).toBe(false);
      expect(r.code, r.stderr).toBe(0);
      expect(r.signal).toBeNull();
      expect(r.stdout).toContain('"msg":"config"');
    }

    // 2. Symlinked `<repoRoot>/fixtures` directory pointing to external fixtures
    {
      const tree = createTreeCopy("sym-fixtures-root");
      const externalFixtures = makeTempDir("cimedic-r10-sym-root-target-");
      seedValidC1Fixture(externalFixtures, "c5-sym", "s1");
      rmSync(join(tree, "fixtures"), { recursive: true, force: true });
      symlinkSync(externalFixtures, join(tree, "fixtures"));
      const r = runMainExpectExit(tree, makeBaseHostEnv());
      expect(r.error).toBeUndefined();
      expect(r.signal).toBeNull();
      expect(r.code, r.stderr).toBe(78);
      expect(r.stderr).toContain("script manifest mismatch");
    }

    // 3. Symlinked fixture directory `fixtures/c5-symdir` -> external dir
    {
      const tree = createTreeCopy("sym-fixture-dir");
      const outside = makeTempDir("cimedic-r10-outside-fixdir-");
      seedValidC1Fixture(join(tree, "fixtures"), "c5-symdir", "s1");
      cpSync(join(tree, "fixtures", "c5-symdir"), join(outside, "c5-symdir"), { recursive: true });
      rmSync(join(tree, "fixtures", "c5-symdir"), { recursive: true, force: true });
      symlinkSync(join(outside, "c5-symdir"), join(tree, "fixtures", "c5-symdir"));
      const r = runMainExpectExit(tree, makeBaseHostEnv());
      expect(r.error).toBeUndefined();
      expect(r.signal).toBeNull();
      expect(r.code, r.stderr).toBe(78);
      expect(r.stderr).toContain("script manifest mismatch");
    }

    // 4. Symlinked parent directory `fixtures/c5-symscripts/scripts` -> external dir
    {
      const tree = createTreeCopy("sym-scripts-dir");
      const outside = makeTempDir("cimedic-r10-outside-scripts-");
      seedValidC1Fixture(join(tree, "fixtures"), "c5-symscripts", "s1");
      cpSync(join(tree, "fixtures", "c5-symscripts", "scripts"), join(outside, "scripts"), { recursive: true });
      rmSync(join(tree, "fixtures", "c5-symscripts", "scripts"), { recursive: true, force: true });
      symlinkSync(join(outside, "scripts"), join(tree, "fixtures", "c5-symscripts", "scripts"));
      const r = runMainExpectExit(tree, makeBaseHostEnv());
      expect(r.error).toBeUndefined();
      expect(r.signal).toBeNull();
      expect(r.code, r.stderr).toBe(78);
      expect(r.stderr).toContain("script manifest mismatch");
    }

    // 5. Symlinked patch file referenced by patch-mode mock
    {
      const tree = createTreeCopy("sym-patch");
      const outside = makeTempDir("cimedic-r10-outside-patch-");
      const outsidePatch = join(outside, "evil.diff");
      writeFileSync(outsidePatch, "--- a/x\n+++ b/x\n");
      const seeded = seedValidC1Fixture(join(tree, "fixtures"), "c5-sympatch", "s1", {
        patchText: "--- a/x\n+++ b/x\n",
      });
      rmSync(seeded.patchPath!);
      symlinkSync(outsidePatch, seeded.patchPath!);
      const r = runMainExpectExit(tree, makeBaseHostEnv());
      expect(r.error).toBeUndefined();
      expect(r.signal).toBeNull();
      expect(r.code, r.stderr).toBe(78);
      expect(r.stderr).toContain("script manifest mismatch");
    }
  }, 60_000);

  it("rejects schema-invalid TRUSTED.lock (including expected: {}) and schema-invalid fixture manifests, while accepting valid C1 lock+manifest+patch+script", async () => {
    // 1. Schema-invalid TRUSTED.lock with `{ expected: {} }` and extra `version: 1`
    {
      const tree = createTreeCopy("invalid-lock-schema");
      const seeded = seedValidC1Fixture(join(tree, "fixtures"), "c5-badlock", "s1");
      writeFileSync(
        join(tree, "fixtures", "TRUSTED.lock"),
        JSON.stringify({
          version: 1,
          entries: [
            {
              name: "c5-badlock",
              manifest_sha256: seeded.manifestSha,
              scenarios: [
                { id: "s1", base_commit: "a".repeat(40), base_tree: "b".repeat(40), trusted_trees: [], expected: {} },
              ],
            },
          ],
        }),
      );
      const r = runMainExpectExit(tree, makeBaseHostEnv());
      expect(r.error).toBeUndefined();
      expect(r.signal).toBeNull();
      expect(r.code, r.stderr).toBe(78);
      expect(r.stderr).toContain("script manifest mismatch");
    }

    // 2. Schema-invalid fixture manifest (missing required C1 fields) even when sha256 matches lock
    {
      const tree = createTreeCopy("invalid-manifest-schema");
      const fixtureDir = join(tree, "fixtures", "c5-badman");
      mkdirSync(join(fixtureDir, "scripts"), { recursive: true });
      const badManifestText = `${JSON.stringify({
        name: "c5-badman",
        scenarios: [{ id: "s1", script: "scripts/s1.json" }],
      })}\n`;
      const badSha = createHash("sha256").update(badManifestText).digest("hex");
      writeFileSync(join(fixtureDir, "cimedic.json"), badManifestText);
      writeFileSync(join(fixtureDir, "scripts", "s1.json"), validScriptJson());
      writeFileSync(
        join(tree, "fixtures", "TRUSTED.lock"),
        JSON.stringify(buildValidTrustedLock("c5-badman", badSha, "s1", "a".repeat(40))),
      );
      const r = runMainExpectExit(tree, makeBaseHostEnv());
      expect(r.error).toBeUndefined();
      expect(r.signal).toBeNull();
      expect(r.code, r.stderr).toBe(78);
      expect(r.stderr).toContain("script manifest mismatch");
    }

    // 3. Valid C1 schema TRUSTED.lock + valid manifest + regular mock + patch + valid script -> starts cleanly!
    {
      const tree = createTreeCopy("valid-c1-fixture");
      seedValidC1Fixture(join(tree, "fixtures"), "c5-good", "s1", {
        patchText: "--- a/src/a.ts\n+++ b/src/a.ts\n",
      });
      const r = await runMainUntilConfigLine(tree, makeBaseHostEnv());
      expect(r.timedOut, r.stderr).toBe(false);
      expect(r.code, r.stderr).toBe(0);
      expect(r.signal).toBeNull();
      expect(r.stdout).toContain('"msg":"config"');
    }
  }, 60_000);
});

describe("R10-05 (A1 #4/#5/Imp#1/#2 & A2 #5/Imp#1/#3): startup config log on all levels, uncorrupted structured errors, clean SIGTERM, and 0 network IO", () => {
  it("emits exactly one C1-redacted config JSON line for debug, info, warn, and error CIMEDIC_LOG_LEVEL and exits cleanly (code 0, signal null) on SIGTERM", async () => {
    for (const level of ["debug", "info", "warn", "error"] as const) {
      const apiKey = `sk-r10-level-${level}-secret-1111222233334444`;
      const env = makeBaseHostEnv({
        CIMEDIC_LOG_LEVEL: level,
        OPENAI_API_KEY: apiKey,
      });
      const r = await runMainUntilConfigLine(REPO_ROOT, env, 5_000);
      expect(r.timedOut, `level=${level} timed out waiting for config line; stderr=${r.stderr}`).toBe(false);
      expect(r.code, `level=${level} exit code; stderr=${r.stderr}`).toBe(0);
      expect(r.signal, `level=${level} exit signal`).toBeNull();

      const lines = r.stdout
        .split("\n")
        .map((l) => l.trim())
        .filter((l) => l.length > 0)
        .map((l) => JSON.parse(l) as Record<string, unknown>);
      const configLines = lines.filter((l) => l["msg"] === "config");
      expect(configLines, `level=${level} must emit exactly 1 config line`).toHaveLength(1);
      expect(Object.keys(configLines[0]!).sort()).toEqual([...LOG_FIELDS].sort());

      const combined = `${r.stdout}${r.stderr}`;
      expect(combined).not.toContain(apiKey);
      expect(combined).not.toContain(env["CIMEDIC_TOKEN_ADMIN"]!);
      expect(combined).not.toContain(env["CIMEDIC_TOKEN_OPERATOR"]!);
      expect(combined).not.toContain(env["CIMEDIC_TOKEN_VIEWER"]!);
    }
  }, 45_000);

  it("preserves exact structured error messages when CIMEDIC_SCRIPT_PATH is literally 'script' or 'phases'", () => {
    const tree = createTreeCopy("keyword-script-names");

    // 1. Missing relative file literally named "script" -> must emit "script unreadable", NOT "<path> unreadable"
    const rMissing = runMainExpectExit(tree, makeBaseHostEnv({ CIMEDIC_SCRIPT_PATH: "script" }));
    expect(rMissing.error).toBeUndefined();
    expect(rMissing.signal).toBeNull();
    expect(rMissing.code, rMissing.stderr).toBe(78);
    expect(rMissing.stderr.trim()).toBe("script unreadable");
    expect(rMissing.stderr).not.toContain("<path>");
    expect(hasAbsoluteFilePath(rMissing.stderr)).toBe(false);
    expect(hasStack(rMissing.stderr)).toBe(false);

    // 2. Invalid relative file literally named "phases" -> must emit "invalid script /phases/...", NOT "/<path>/..."
    writeFileSync(
      join(tree, "phases"),
      JSON.stringify({
        script_version: 1,
        phases: {
          classify: [{ steps: [{ attempts: [{ error: "http_418" }] }] }],
        },
      }),
    );
    const rBad = runMainExpectExit(tree, makeBaseHostEnv({ CIMEDIC_SCRIPT_PATH: "phases" }));
    expect(rBad.error).toBeUndefined();
    expect(rBad.signal).toBeNull();
    expect(rBad.code, rBad.stderr).toBe(78);
    expect(rBad.stderr).toContain("invalid script");
    expect(rBad.stderr).toContain("/phases/classify/0/steps/0/attempts/0");
    expect(rBad.stderr).not.toContain("<path>");
    expect(hasAbsoluteFilePath(rBad.stderr)).toBe(false);
    expect(hasStack(rBad.stderr)).toBe(false);
  }, 30_000);

  it("performs zero outbound network requests during openai provider startup and shuts down cleanly on immediate SIGTERM", async (ctx) => {
    let requestCount = 0;
    const server = createServer((_req, res) => {
      requestCount += 1;
      res.statusCode = 500;
      res.end("unexpected startup network call");
    });
    await listenLoopbackOrSkip(server, () => ctx.skip());
    const addr = server.address();
    const port = typeof addr === "object" && addr ? addr.port : 0;

    try {
      const apiKey = "sk-r10-zero-net-startup-1111222233334444";
      const r = await runMainUntilConfigLine(
        REPO_ROOT,
        makeBaseHostEnv({
          NODE_ENV: "test",
          CIMEDIC_LLM_PROVIDER: "openai",
          CIMEDIC_LLM_MODEL: "gpt-4.1-mini",
          OPENAI_API_KEY: apiKey,
          CIMEDIC_TEST_LLM_BASE_URL: `http://127.0.0.1:${port}`,
        }),
        10_000,
      );
      expect(r.timedOut, r.stderr).toBe(false);
      expect(r.code, r.stderr).toBe(0);
      expect(r.signal).toBeNull();
      expect(r.stdout).toContain('"msg":"config"');
      expect(`${r.stdout}${r.stderr}`).not.toContain(apiKey);
      expect(requestCount).toBe(0);
    } finally {
      await new Promise<void>((resolveClose) => server.close(() => resolveClose()));
    }
  }, 20_000);
});
