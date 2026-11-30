// R7-05 Canon TDD tests (A1 C6, A2 #5: C1-CON-15a [schema], R48, Q-C7-D-14/15):
// 1. Default runLocalCi (without requireIssuedExpected opt-in), default resetFixture, default
//    applyFixturePatches, and real src/cli-main.ts ALL enforce strict C1 TRUSTED.lock validation
//    (`allowHeldEmptyExpected: false`) and refuse `expected: {}` fail-closed (exit 4 / error,
//    0 reset, 0 exec, 0 Goals).
// 2. Against a strictly issued TRUSTED.lock (valid `expected` for base_tree & trusted_trees),
//    resetFixture, applyFixturePatches, and runLocalCi succeed cleanly.
// 3. Static non-executing checkFixturesLock(REPO_ROOT) still reports R48 heldEmptyExpected status.
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyFixturePatches,
  checkFixturesLock,
  CommandRunnerFactory,
  removeReadOnlyTree,
  resetFixture,
  runLocalCi,
} from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

const REPO_ROOT = resolve(process.cwd());
const NODE_BIN = (process as unknown as { execPath: string }).execPath;

function makeUnissuedRepoCopy(parentDir: string): string {
  const repoDir = join(parentDir, "unissued-repo");
  cpSync(join(REPO_ROOT, "fixtures"), join(repoDir, "fixtures"), { recursive: true });
  const lockPath = join(repoDir, "fixtures", "TRUSTED.lock");
  const lock = JSON.parse(readFileSync(lockPath, "utf8")) as {
    entries: Array<{ scenarios: Array<{ expected: Record<string, unknown> }> }>;
  };
  for (const entry of lock.entries) {
    for (const sc of entry.scenarios) {
      sc.expected = {};
    }
  }
  writeFileSync(lockPath, `${JSON.stringify(lock, null, 2)}\n`);
  return repoDir;
}

describe("R7-05 default strict TRUSTED.lock expected_trees enforcement on all runtime/reset paths", () => {
  it("A1 C6 / A2 #5: default runLocalCi refuses unissued expected:{} lock with exit 4 (manifest_untrusted), 0 exec, 0 Goals", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r7-05-lci-"));
    try {
      const unissuedRepo = makeUnissuedRepoCopy(tmp);
      const dataDir = join(tmp, "data");
      let runnerCalled = 0;
      let submitted = 0;
      let errOut = "";

      // Note: NO requireIssuedExpected flag passed — strict mode MUST be the default!
      const exitCode = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: unissuedRepo,
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          LANG: "C",
          CIMEDIC_DATA_DIR: dataDir,
          CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
        },
        cwd: tmp,
        runner: CommandRunnerFactory.create("fake", {
          run: async () => {
            runnerCalled += 1;
            return { status: "exited", exitCode: 1, output: "# fail 1\n" };
          },
        }).port,
        submitGoal: async () => {
          submitted += 1;
          return { created: true, goalId: "g_never" };
        },
        stdout: () => undefined,
        stderr: (s) => {
          errOut += s;
        },
      });

      expect(exitCode, `stderr=${errOut}`).toBe(4);
      expect(errOut).toContain("manifest_untrusted");
      expect(runnerCalled).toBe(0);
      expect(submitted).toBe(0);
      expect(existsSync(join(dataDir, "fixtures-work"))).toBe(false);
    } finally {
      removeReadOnlyTree(tmp);
    }
  });

  it("A1 C6 / A2 #5: default resetFixture and default applyFixturePatches refuse expected:{} lock with 0 side effects", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r7-05-reset-patch-"));
    try {
      const unissuedRepo = makeUnissuedRepoCopy(tmp);
      const dataDir = join(tmp, "data");
      let resetErr = "";
      try {
        resetFixture("shop", "off-by-one", { repoRoot: unissuedRepo, dataDir });
      } catch (err) {
        resetErr = err instanceof Error ? err.message : String(err);
      }
      expect(resetErr).toMatch(/TRUSTED\.lock|expected_trees|schema/i);
      expect(existsSync(join(dataDir, "fixtures-work"))).toBe(false);

      const workDir = join(tmp, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workDir, { recursive: true });
      const beforeCart = readFileSync(join(workDir, "src", "cart.mjs"), "utf8");

      let patchErr = "";
      try {
        applyFixturePatches(workDir, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: unissuedRepo,
        });
      } catch (err) {
        patchErr = err instanceof Error ? err.message : String(err);
      }
      expect(patchErr).toMatch(/TRUSTED\.lock|expected_trees|schema/i);
      expect(readFileSync(join(workDir, "src", "cart.mjs"), "utf8")).toBe(beforeCart);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("A1 C6 / A2 #5: real src/cli-main.ts local-ci with shipped issued TRUSTED.lock reaches API submission while strictly issued TRUSTED.lock succeeds across reset, patch, and local-ci", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r7-05-cli-"));
    try {
      // Shipped repo fixtures/TRUSTED.lock is now issued -> real cli-main local-ci passes trust gate and reaches API URL (unreachable -> exit 7), NEVER manifest_untrusted (exit 4)!
      const dataDir = join(tmp, "data-cli");
      const cliRes = spawnSync(
        NODE_BIN,
        [join(REPO_ROOT, "src/cli-main.ts"), "local-ci", "--fixture", "shop", "--scenario", "off-by-one"],
        {
          cwd: REPO_ROOT,
          env: {
            PATH: process.env["PATH"] ?? "/usr/bin:/bin",
            LANG: "C",
            CIMEDIC_DATA_DIR: dataDir,
            CIMEDIC_API_URL: "http://127.0.0.1:1",
            CIMEDIC_TOKEN_OPERATOR: "op-token-0123456789abcdef01234567",
            CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
          },
          encoding: "utf8",
          timeout: 15_000,
        },
      );
      expect(cliRes.status, `stderr=${cliRes.stderr}`).toBe(7);
      expect(cliRes.stderr).toContain("api unreachable");

      // Against a strictly issued lock (expected populated for base_tree + trusted_trees), all 3 paths succeed!
      const issuedRoot = getSharedIssuedFixtureRepoRoot();
      const issuedDataDir = join(tmp, "data-issued");
      const wc = resetFixture("shop", "off-by-one", { repoRoot: issuedRoot, dataDir: issuedDataDir });
      expect(existsSync(wc.path)).toBe(true);

      const workDir = join(tmp, "work-issued");
      cpSync(join(issuedRoot, "fixtures", "shop", "base-tree"), workDir, { recursive: true });
      const steps = applyFixturePatches(workDir, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
        repoRoot: issuedRoot,
      });
      expect(steps).toHaveLength(1);

      let submitted = 0;
      const okExit = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: issuedRoot,
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          LANG: "C",
          CIMEDIC_DATA_DIR: issuedDataDir,
          CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
        },
        cwd: tmp,
        runner: CommandRunnerFactory.create("fake", {
          run: async () => ({ status: "exited", exitCode: 1, output: "# fail 1\n" }),
        }).port,
        submitGoal: async () => {
          submitted += 1;
          return { created: true, goalId: "g_01JD00000000000000000000G1" };
        },
        stdout: () => undefined,
        stderr: () => undefined,
      });
      expect(okExit).toBe(0);
      expect(submitted).toBe(1);

      // Static non-executing checkFixturesLock inspects the shipped issued lock and reports heldEmptyExpected=false.
      const checkRes = checkFixturesLock({ repoRoot: REPO_ROOT });
      expect(checkRes.ok).toBe(true);
      expect(checkRes.heldEmptyExpected).toBe(false);
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 90_000);
});
