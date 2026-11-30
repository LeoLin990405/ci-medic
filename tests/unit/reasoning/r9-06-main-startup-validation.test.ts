import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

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
  const root = makeTempDir(`cimedic-r9-main-${label}-`);
  const tree = join(root, "repo");
  mkdirSync(tree, { recursive: true });
  cpSync(join(REPO_ROOT, "src"), join(tree, "src"), { recursive: true });
  cpSync(join(REPO_ROOT, "contracts"), join(tree, "contracts"), { recursive: true });
  cpSync(join(REPO_ROOT, "fixtures"), join(tree, "fixtures"), { recursive: true });
  cpSync(join(REPO_ROOT, "package.json"), join(tree, "package.json"));
  symlinkSync(join(REPO_ROOT, "node_modules"), join(tree, "node_modules"));
  return tree;
}

function makeBaseHostEnv(overrides: Record<string, string | undefined> = {}): Record<string, string> {
  const viewer = "r9_viewer_token_aaaaaaaaaaaaaaaaaaaa1111";
  const operator = "r9_operator_token_bbbbbbbbbbbbbbbbbb2222";
  const admin = "r9_admin_token_ccccccccccccccccccccc3333";
  const dbPass = "r9_db_password_dddddddddddddd4444";
  const dataDir = makeTempDir("cimedic-r9-data-");
  const base: Record<string, string | undefined> = {
    PATH: process.env["PATH"] ?? "/usr/bin:/bin",
    HOME: makeTempDir("cimedic-r9-home-"),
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
): Promise<{
  code: number | null;
  signal: NodeJS.Signals | null;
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

    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      rejectDone(new Error(`timed out waiting for config line; stdout=${stdout} stderr=${stderr}`));
    }, 15_000);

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
      resolveDone({ code, signal, stdout, stderr });
    });
  });
}

function writeValidScript(dir: string): string {
  const path = join(dir, "valid-script.json");
  writeFileSync(
    path,
    JSON.stringify({
      script_version: 1,
      phases: {
        classify: [
          {
            steps: [
              {
                tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }],
              },
            ],
          },
        ],
      },
    }),
  );
  return path;
}

describe("R9-06 (A1 #5): src/main.ts startup validation for prompt resources, scripts, and TRUSTED.lock", () => {
  it("exits 78 with sanitized stderr when prompt resource is missing or has invalid prompt_version (C5-CTX-02b)", () => {
    const scriptDir = makeTempDir("cimedic-r9-script-");
    const scriptPath = writeValidScript(scriptDir);

    // Case 1: missing prompt resource
    const treeMissing = createTreeCopy("prompt-missing");
    rmSync(join(treeMissing, "src", "reasoning", "prompts", "p1.md"));
    const envMissing = makeBaseHostEnv({ CIMEDIC_SCRIPT_PATH: scriptPath });
    const rMissing = runMainExpectExit(treeMissing, envMissing);

    expect(rMissing.error).toBeUndefined();
    expect(rMissing.signal).toBeNull();
    expect(rMissing.code, rMissing.stderr).toBe(78);
    expect(rMissing.stderr).toContain("prompt resource missing");
    expect(hasAbsoluteFilePath(rMissing.stderr)).toBe(false);
    expect(hasStack(rMissing.stderr)).toBe(false);
    expect(rMissing.stderr).not.toContain(treeMissing);
    expect(`${rMissing.stdout}${rMissing.stderr}`).not.toContain(scriptPath);
    expect(rMissing.stderr).not.toContain(envMissing["CIMEDIC_TOKEN_ADMIN"]!);

    // Case 2: invalid prompt_version (`v1`)
    const treeBadVer = createTreeCopy("prompt-badver");
    const promptPath = join(treeBadVer, "src", "reasoning", "prompts", "p1.md");
    writeFileSync(promptPath, "prompt_version: v1\nYou only propose decisions; you cannot execute anything.\n");
    const envBadVer = makeBaseHostEnv({ CIMEDIC_SCRIPT_PATH: scriptPath });
    const rBadVer = runMainExpectExit(treeBadVer, envBadVer);

    expect(rBadVer.error).toBeUndefined();
    expect(rBadVer.signal).toBeNull();
    expect(rBadVer.code, rBadVer.stderr).toBe(78);
    expect(rBadVer.stderr).toContain("prompt version invalid");
    expect(hasAbsoluteFilePath(rBadVer.stderr)).toBe(false);
    expect(hasStack(rBadVer.stderr)).toBe(false);
    expect(rBadVer.stderr).not.toContain(treeBadVer);
    expect(`${rBadVer.stdout}${rBadVer.stderr}`).not.toContain(scriptPath);
  }, 30_000);

  it("exits 78 with exact C5 messages and sanitized stderr when CIMEDIC_SCRIPT_PATH is missing or schema-invalid (C5-SCR-02a / C5-FAC-01a)", () => {
    const dir = makeTempDir("cimedic-r9-scr-");

    // Case 1: missing script file -> "script unreadable"
    const missingPath = join(dir, "does-not-exist.json");
    const envMissing = makeBaseHostEnv({ CIMEDIC_SCRIPT_PATH: missingPath });
    const rMissing = runMainExpectExit(REPO_ROOT, envMissing);

    expect(rMissing.error).toBeUndefined();
    expect(rMissing.signal).toBeNull();
    expect(rMissing.code, rMissing.stderr).toBe(78);
    expect(rMissing.stderr).toContain("script unreadable");
    expect(hasAbsoluteFilePath(rMissing.stderr)).toBe(false);
    expect(hasStack(rMissing.stderr)).toBe(false);
    expect(rMissing.stderr).not.toContain(dir);
    expect(rMissing.stderr).not.toContain(missingPath);

    // Case 2: invalid script (`http_418`) -> "invalid script" + JSON pointer path `/phases/...`
    const badPath = join(dir, "bad-script.json");
    writeFileSync(
      badPath,
      JSON.stringify({
        script_version: 1,
        phases: {
          classify: [
            {
              steps: [{ attempts: [{ error: "http_418" }] }],
            },
          ],
        },
      }),
    );
    const envBad = makeBaseHostEnv({ CIMEDIC_SCRIPT_PATH: badPath });
    const rBad = runMainExpectExit(REPO_ROOT, envBad);

    expect(rBad.error).toBeUndefined();
    expect(rBad.signal).toBeNull();
    expect(rBad.code, rBad.stderr).toBe(78);
    expect(rBad.stderr).toContain("invalid script");
    expect(rBad.stderr).toMatch(/(\/|\b)phases(\/|\.|\[)/);
    expect(hasAbsoluteFilePath(rBad.stderr)).toBe(false);
    expect(hasStack(rBad.stderr)).toBe(false);
    expect(rBad.stderr).not.toContain(dir);
    expect(rBad.stderr).not.toContain(badPath);
  }, 30_000);

  it("exits 78 on tampered TRUSTED.lock manifest or invalid locked scenario script when CIMEDIC_SCRIPT_PATH is unset (C5-SCR-02a)", () => {
    const seedLock = (tree: string, scenario: string, tamperManifest: boolean, scriptText: string) => {
      const baseCommit = "a".repeat(40);
      const baseTree = "b".repeat(40);
      const fixtureDir = join(tree, "fixtures", "c5-probe");
      const scriptsDir = join(fixtureDir, "scripts");
      const mocksDir = join(fixtureDir, "mocks");
      mkdirSync(scriptsDir, { recursive: true });
      mkdirSync(mocksDir, { recursive: true });
      const manifest = {
        name: "c5-probe",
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
            description: "probe fixture",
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
      writeFileSync(
        join(tree, "fixtures", "TRUSTED.lock"),
        JSON.stringify(
          {
            entries: [
              {
                name: "c5-probe",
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
      if (tamperManifest) {
        const tampered = {
          ...manifest,
          allowed_scope: ["lib/**"],
        };
        writeFileSync(join(fixtureDir, "cimedic.json"), `${JSON.stringify(tampered, null, 2)}\n`);
      } else {
        writeFileSync(join(fixtureDir, "cimedic.json"), manifestText);
      }
      writeFileSync(join(scriptsDir, `${scenario}.json`), scriptText);
      writeFileSync(join(mocksDir, `${scenario}.json`), JSON.stringify({ mode: "noop" }));
    };

    // Case 1: manifest sha256 mismatch
    const treeMismatch = createTreeCopy("lock-mismatch");
    seedLock(
      treeMismatch,
      "c5-r9-lock-mismatch",
      true,
      JSON.stringify({
        script_version: 1,
        phases: {
          classify: [{ steps: [{ tool_calls: [{ name: "classify", arguments: { size: "small", reason: "ok" } }] }] }],
        },
      }),
    );
    const rMismatch = runMainExpectExit(treeMismatch, makeBaseHostEnv());
    expect(rMismatch.error).toBeUndefined();
    expect(rMismatch.signal).toBeNull();
    expect(rMismatch.code, rMismatch.stderr).toBe(78);
    expect(rMismatch.stderr).toContain("script manifest mismatch");
    expect(hasAbsoluteFilePath(rMismatch.stderr)).toBe(false);
    expect(hasStack(rMismatch.stderr)).toBe(false);
    expect(rMismatch.stderr).not.toContain(treeMismatch);

    // Case 2: valid manifest + invalid scenario script
    const treeBadScript = createTreeCopy("lock-bad-script");
    seedLock(
      treeBadScript,
      "c5-r9-lock-bad-script",
      false,
      '{"script_version":1,"phases":{"classify":[{"steps":[{"attempts":[{"error":"http_418"}]}]}]}}',
    );
    const rBadScript = runMainExpectExit(treeBadScript, makeBaseHostEnv());
    expect(rBadScript.error).toBeUndefined();
    expect(rBadScript.signal).toBeNull();
    expect(rBadScript.code, rBadScript.stderr).toBe(78);
    expect(rBadScript.stderr).toContain("invalid script");
    expect(rBadScript.stderr).toContain("c5-r9-lock-bad-script");
    expect(rBadScript.stderr).toMatch(/(\/|\b)phases(\/|\.|\[)/);
    expect(hasAbsoluteFilePath(rBadScript.stderr)).toBe(false);
    expect(hasStack(rBadScript.stderr)).toBe(false);
    expect(rBadScript.stderr).not.toContain(treeBadScript);
  }, 30_000);

  it("emits config line and shuts down cleanly on SIGTERM for valid scripted (with/without script_path) and openai configurations without network IO", async () => {
    const dir = makeTempDir("cimedic-r9-valid-");
    const validScript = writeValidScript(dir);

    // 1. Scripted with valid script_path
    const r1 = await runMainUntilConfigLine(REPO_ROOT, makeBaseHostEnv({ CIMEDIC_SCRIPT_PATH: validScript }));
    expect(r1.code, r1.stderr).toBe(0);
    expect(r1.signal).toBeNull();
    expect(r1.stdout).toContain('"msg":"config"');

    // 2. Scripted without script_path (clean TRUSTED.lock)
    const r2 = await runMainUntilConfigLine(REPO_ROOT, makeBaseHostEnv());
    expect(r2.code, r2.stderr).toBe(0);
    expect(r2.signal).toBeNull();
    expect(r2.stdout).toContain('"msg":"config"');

    // 3. OpenAI provider with valid model + key (zero network IO at startup, no key leak)
    const apiKey = "sk-r9-main-startup-valid-1111222233334444";
    const r3 = await runMainUntilConfigLine(
      REPO_ROOT,
      makeBaseHostEnv({
        CIMEDIC_LLM_PROVIDER: "openai",
        CIMEDIC_LLM_MODEL: "gpt-4.1-mini",
        OPENAI_API_KEY: apiKey,
      }),
    );
    expect(r3.code, r3.stderr).toBe(0);
    expect(r3.signal).toBeNull();
    expect(r3.stdout).toContain('"msg":"config"');
    expect(`${r3.stdout}${r3.stderr}`).not.toContain(apiKey);
  }, 30_000);
});
