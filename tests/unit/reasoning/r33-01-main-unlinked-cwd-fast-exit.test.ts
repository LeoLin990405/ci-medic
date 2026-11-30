import { spawnSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

function baseMainEnv(): NodeJS.ProcessEnv {
  return {
    PATH: process.env["PATH"],
    NODE_ENV: "production",
    DATABASE_URL: "postgres://user:r33_pass_1234567890@127.0.0.1:5432/cimedic",
    CIMEDIC_LLM_PROVIDER: "scripted",
    CIMEDIC_TOKEN_VIEWER: "r33_viewer_token_aaaaaaaaaaaaaaaaaaaa1111",
    CIMEDIC_TOKEN_OPERATOR: "r33_operator_token_bbbbbbbbbbbbbbbbbb2222",
    CIMEDIC_TOKEN_ADMIN: "r33_admin_token_ccccccccccccccccccccc3333",
    CIMEDIC_LOG_LEVEL: "info",
  };
}

// Deployment copy whose node_modules contains ONLY a `yaml` package that hangs forever on import.
// If `src/main.ts` resolves `yaml` statically BEFORE the unlinked-cwd guard, module loading blocks
// on this poison and the process can never self-exit 78 (it is SIGTERM'd at the spawn timeout).
// With the dynamic post-guard import, the guard exits 78 before `yaml` is ever resolved.
function createPoisonedYamlDeployment(label: string): string {
  const tree = makeTempDir(`cimedic-r33-01-${label}-`);
  // Copy ONLY the entrypoint plus manifests: `src/main.ts` has no static relative value imports
  // (only erased `import type`), so the unlinked-cwd guard runs before any relative module resolves.
  // Copying the whole `src/` + `contracts/` tree triggered macOS directory-scan delays near the 15s
  // spawn timeout; the minimal deployment keeps the fast-exit proof well inside budget.
  mkdirSync(join(tree, "src"), { recursive: true });
  cpSync(join(REPO_ROOT, "src", "main.ts"), join(tree, "src", "main.ts"));
  cpSync(join(REPO_ROOT, "tsconfig.json"), join(tree, "tsconfig.json"));
  cpSync(join(REPO_ROOT, "package.json"), join(tree, "package.json"));
  const yamlDir = join(tree, "node_modules", "yaml");
  mkdirSync(yamlDir, { recursive: true });
  writeFileSync(
    join(yamlDir, "package.json"),
    JSON.stringify({ name: "yaml", version: "0.0.0-poison", type: "module", main: "index.js" }),
  );
  writeFileSync(join(yamlDir, "index.js"), "await new Promise(() => {});\nexport const parse = () => ({});\n");
  return tree;
}

function launchWithUnlinkedCwd(deployTree: string, timeoutMs: number): {
  status: number | null;
  signal: string | null;
  stdout: string;
  stderr: string;
  elapsedMs: number;
} {
  const ephemeralCwd = makeTempDir("c5-r33-01-unlinked-");
  // R37-04 (A1 Imp #1 + A2 #4): the child bootstraps Node with a VALID cwd (an inherited unlinked cwd
  // makes macOS Node startup block for ~10s before any user code runs), then a tiny launcher chdir's
  // into the ephemeral dir, unlinks it, and dynamically imports main.ts. The guard still faces a real
  // unlinked cwd and must self-exit 78 before the poisoned `yaml` is ever resolved. PWD records the
  // cwd path so the guard can fail closed via a fast lstat instead of a blocking macOS getcwd.
  const launcherPath = join(deployTree, "r33-launcher.mjs");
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
  const t0 = Date.now();
  const r = spawnSync(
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
      timeout: timeoutMs,
    },
  );
  return {
    status: r.status,
    signal: r.signal,
    stdout: r.stdout ?? "",
    stderr: r.stderr ?? "",
    elapsedMs: Date.now() - t0,
  };
}

describe("R33-01 (A2 #4): no non-builtin static import resolves before the unlinked-cwd fail-closed guard", () => {
  it("(a) poisoned pre-guard `yaml` cannot block self-exit 78 when caller cwd is unlinked", () => {
    const deployTree = createPoisonedYamlDeployment("poison-yaml");
    const out = launchWithUnlinkedCwd(deployTree, 10_000);
    // The guard must self-exit 78 (signal null) before the hanging `yaml` module is ever resolved.
    expect(out.signal, `stderr=${out.stderr}`).toBeNull();
    expect(out.status, `stderr=${out.stderr}`).toBe(78);
    expect(out.stderr).toContain("working directory unavailable");
    expect(out.stdout).not.toContain('"msg":"config"');
    expect(out.stderr).not.toMatch(/\bat\s+/);
    // R37-04: the guard self-exits 78 RAPIDLY (< 5s) — neither the macOS unlinked-cwd Node bootstrap nor
    // a blocking getcwd may push it toward the spawn timeout (the poisoned yaml would hang forever).
    expect(out.elapsedMs, `elapsed=${out.elapsedMs}ms`).toBeLessThan(5_000);
  }, 20_000);
});
