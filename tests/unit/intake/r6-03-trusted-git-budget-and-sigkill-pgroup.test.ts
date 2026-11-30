// R6-03 Canon TDD tests (A1-C4, A1-Imp1, A2-Imp2: C7-FIX-02, design D-7):
// 1. resetFixture and applyFixturePatches resolve `git` to a verified absolute executable path BEFORE
//    copying fixture files or entering `cwd: tmpDir`, ignoring empty "" and relative "." PATH segments
//    and rejecting binaries under fixturesRoot / dataDir / workDir (decoy fixture `git` runs 0 times).
// 2. When `git` ignores SIGTERM (trap '' TERM) and spawns a background child sleeper, resetFixture
//    SIGKILLs the entire detached git process group within budget, leaving 0 lingering processes and
//    0 `.tmp-*` or published `run_*` directories.
// 3. totalBudgetMs starts at entry of resetFixture (before metadata/source-tree scan and copy),
//    bounding the entire reset rather than only git calls after scanning.
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyFixturePatches,
  removeReadOnlyTree,
  resetFixture,
} from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot, writeIssuedTrustedLock } from "./issued-fixtures-helper.js";

const REPO_ROOT = resolve(process.cwd());

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code !== "ESRCH";
  }
}

describe("R6-03 trusted absolute git resolution, full-reset budget, and detached SIGKILL process group", () => {
  it("A1-C4: ignores relative '.' and empty '' PATH segments so an executable decoy 'git' inside untrusted fixture tree runs 0 times in resetFixture and applyFixturePatches", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r6-03-decoy-git-"));
    try {
      const scratchFixtures = join(tmp, "fixtures");
      mkdirSync(scratchFixtures, { recursive: true });
      writeIssuedTrustedLock(scratchFixtures);
      cpSync(join(REPO_ROOT, "fixtures", "shop"), join(scratchFixtures, "shop"), { recursive: true });

      const probeFile = join(tmp, "decoy-git-executed.txt");
      const decoyScript = [
        "#!/bin/sh",
        `echo "PWNED:$PWD" >> ${JSON.stringify(probeFile)}`,
        "exit 99",
        "",
      ].join("\n");

      // Place executable decoy `git` directly in tampered base-tree (before tree hash verification!)
      const decoyInBaseTree = join(scratchFixtures, "shop", "base-tree", "git");
      writeFileSync(decoyInBaseTree, decoyScript, { mode: 0o755 });
      chmodSync(decoyInBaseTree, 0o755);

      const realPath = process.env["PATH"] ?? "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin";
      const dataDir1 = join(tmp, "data1");
      const dataDir2 = join(tmp, "data2");

      // (a) Relative "." first in PATH
      let err1 = "";
      try {
        resetFixture("shop", "off-by-one", {
          repoRoot: tmp,
          fixturesRoot: scratchFixtures,
          dataDir: dataDir1,
          pathEnv: `.:${realPath}`,
        });
      } catch (err) {
        err1 = err instanceof Error ? err.message : String(err);
      }
      expect(err1).not.toBe("");
      expect(
        existsSync(probeFile),
        `decoy fixture git MUST NOT execute under PATH='.:...' (err=${err1})`,
      ).toBe(false);
      // Error must come from real git verifying tree/commit mismatch, NOT decoy exit 99
      expect(err1.toLowerCase()).toMatch(/mismatch/);

      // (b) Leading empty ":" segment in PATH (POSIX treats empty PATH entry as cwd!)
      let err2 = "";
      try {
        resetFixture("shop", "off-by-one", {
          repoRoot: tmp,
          fixturesRoot: scratchFixtures,
          dataDir: dataDir2,
          pathEnv: `:${realPath}`,
        });
      } catch (err) {
        err2 = err instanceof Error ? err.message : String(err);
      }
      expect(err2).not.toBe("");
      expect(
        existsSync(probeFile),
        `decoy fixture git MUST NOT execute under PATH=':...' (err=${err2})`,
      ).toBe(false);

      // (c) Clean untampered fixture with ".:realPath" succeeds using trusted absolute git
      const cleanDataDir = join(tmp, "data-clean");
      const cleanRes = resetFixture("shop", "off-by-one", {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        dataDir: cleanDataDir,
        pathEnv: `.:${realPath}`,
      });
      expect(existsSync(cleanRes.path)).toBe(true);

      // (d) applyFixturePatches with a decoy executable `git` placed in target dir + PATH=".:realPath"
      const patchProbe = join(tmp, "patch-decoy-executed.txt");
      const workNoGit = join(tmp, "work-no-git");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workNoGit, { recursive: true });
      const workDecoy = join(workNoGit, "git");
      writeFileSync(
        workDecoy,
        ["#!/bin/sh", `echo "PATCH_PWNED" >> ${JSON.stringify(patchProbe)}`, "exit 98", ""].join("\n"),
        { mode: 0o755 },
      );
      chmodSync(workDecoy, 0o755);

      let errPatch = "";
      try {
        applyFixturePatches(
          workNoGit,
          ["fixtures/shop/scenarios/off-by-one/step-1.diff"],
          { repoRoot: getSharedIssuedFixtureRepoRoot(), pathEnv: `.:${realPath}` },
        );
      } catch (err) {
        errPatch = err instanceof Error ? err.message : String(err);
      }
      expect(errPatch).toMatch(/tree_mismatch/);
      expect(
        existsSync(patchProbe),
        `decoy git inside applyFixturePatches workDir MUST NOT execute (err=${errPatch})`,
      ).toBe(false);
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 20_000);

  it("A1-Imp1 / A2-Imp2: SIGTERM-ignoring git wrapper + background sleeper grandchild are SIGKILLed as a detached process group within budget with 0 leftover dirs", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r6-03-sigkill-git-"));
    const fakeBin = join(tmp, "trusted-fake-bin");
    mkdirSync(fakeBin, { recursive: true, mode: 0o700 });
    const gitPidFile = join(tmp, "fake-git.pid");
    const sleeperPidFile = join(tmp, "sleeper.pid");

    const fakeGit = join(fakeBin, "git");
    writeFileSync(
      fakeGit,
      [
        "#!/bin/sh",
        "trap '' TERM",
        "echo $$ > " + JSON.stringify(gitPidFile),
        "sleep 10 &",
        "echo $! > " + JSON.stringify(sleeperPidFile),
        "sleep 8",
        "exit 1",
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    chmodSync(fakeGit, 0o755);

    const dataDir = join(tmp, "data");

    let gitPid = 0;
    let sleeperPid = 0;
    try {
      const t0 = Date.now();
      let caught = "";
      try {
        resetFixture("shop", "off-by-one", {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          dataDir,
          gitBin: fakeGit,
          gitTimeoutMs: 1_500,
          totalBudgetMs: 3_000,
        } as Parameters<typeof resetFixture>[2] & { gitBin?: string });
      } catch (err) {
        caught = err instanceof Error ? err.message : String(err);
      }
      const elapsed = Date.now() - t0;

      expect(caught).toMatch(/timed out|ETIMEDOUT|signal|SIGKILL|budget/i);
      expect(elapsed, `resetFixture must abort promptly even when git ignores SIGTERM (elapsed=${elapsed}ms)`).toBeLessThan(5_000);

      if (existsSync(gitPidFile)) gitPid = Number(readFileSync(gitPidFile, "utf8").trim());
      if (existsSync(sleeperPidFile)) sleeperPid = Number(readFileSync(sleeperPidFile, "utf8").trim());
      expect(gitPid, "fake git must have actually started").toBeGreaterThan(1);
      expect(sleeperPid, "background sleeper grandchild must have actually started").toBeGreaterThan(1);

      // Give init/launchd a brief window to reap zombie slots after SIGKILL
      const reapEnd = Date.now() + 2_000;
      while ((isPidAlive(gitPid) || isPidAlive(sleeperPid)) && Date.now() < reapEnd) {
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(isPidAlive(gitPid), "SIGTERM-ignoring fake git MUST be dead after SIGKILL").toBe(false);
      expect(isPidAlive(sleeperPid), "background sleeper grandchild MUST be dead after -pgid SIGKILL").toBe(false);

      // Zero `.tmp-*` or published `run_*` directories left on disk
      const workRoot = join(dataDir, "fixtures-work", "shop", "off-by-one");
      const leftover = existsSync(workRoot) ? readdirSync(workRoot) : [];
      expect(leftover).toEqual([]);
    } finally {
      if (gitPid > 1) {
        try {
          process.kill(-gitPid, "SIGKILL");
        } catch {
          // already dead
        }
        try {
          process.kill(gitPid, "SIGKILL");
        } catch {
          // already dead
        }
      }
      if (sleeperPid > 1) {
        try {
          process.kill(sleeperPid, "SIGKILL");
        } catch {
          // already dead
        }
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);

  it("A1-Imp1: totalBudgetMs timer starts at entry of resetFixture BEFORE source-tree scan and copy (0 git invocations once entry budget is exhausted)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r6-03-entry-budget-"));
    try {
      const scratchFixtures = join(tmp, "fixtures");
      mkdirSync(scratchFixtures, { recursive: true });
      writeIssuedTrustedLock(scratchFixtures);
      cpSync(join(REPO_ROOT, "fixtures", "shop"), join(scratchFixtures, "shop"), { recursive: true });

      // Populate base-tree with enough files that source scan alone consumes > 5ms
      const bulkDir = join(scratchFixtures, "shop", "base-tree", "bulk");
      mkdirSync(bulkDir, { recursive: true });
      for (let i = 0; i < 600; i += 1) {
        writeFileSync(join(bulkDir, `f-${i}.txt`), `payload-${i}\n`);
      }

      let gitCalls = 0;
      const dataDir = join(tmp, "data");
      let caught = "";
      try {
        resetFixture("shop", "off-by-one", {
          repoRoot: tmp,
          fixturesRoot: scratchFixtures,
          dataDir,
          totalBudgetMs: 1,
          gitTimeoutMs: 5_000,
          runGit: () => {
            gitCalls += 1;
            return { status: 0, stdout: "", stderr: "" };
          },
        });
      } catch (err) {
        caught = err instanceof Error ? err.message : String(err);
      }

      expect(caught).toMatch(/budget|timed out/i);
      expect(gitCalls, "must abort before invoking git once entry-to-exit budget expires during scan").toBe(0);
      expect(
        existsSync(join(dataDir, "fixtures-work")),
        "entry-to-exit budget must expire before creating fixtures-work or copying base-tree",
      ).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
