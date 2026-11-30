// R7-07 Canon TDD tests (A1 Imp-1: C7-FIX-02, design D-7):
// 1. resetFixture MUST re-check remaining totalBudgetMs AFTER the final git call (`rev-parse HEAD^{tree}`)
//    and BEFORE publishing via renameSync: if the final git call crosses totalBudgetMs, resetFixture aborts,
//    cleans up `.tmp-*`, never calls beforeRename / renameSync, and publishes 0 directories.
// 2. `.tmp-*` staging directories encode `(pid, proc_start)` (C7-FIX-02), and cleanupStaleTmpDirs checks
//    BOTH `pid` and `proc_start`: a stale `.tmp-*` whose PID is currently alive under a DIFFERENT `proc_start`
//    (PID reuse) is cleaned up, while a live `.tmp-*` with matching `(pid, proc_start)` is preserved.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultGetProcessStartTime, resetFixture } from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

describe("R7-07 resetFixture post-git pre-publish budget check and (pid, proc_start) staging cleanup", () => {
  it("A1 Imp-1: aborts and cleans up staging dir without publishing when final git call crosses totalBudgetMs", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r7-07-postgit-"));
    try {
      const issuedRoot = getSharedIssuedFixtureRepoRoot();
      const dataDir = join(tmp, "data");
      const totalBudgetMs = 8_000;
      let beforeRenameCalled = false;
      let gitStep = 0;

      // Read expected hashes from a quick normal reset first (isolated data dir)
      const refData = join(tmp, "ref-data");
      const ref = resetFixture("shop", "off-by-one", { repoRoot: issuedRoot, dataDir: refData });

      let caught = "";
      try {
        resetFixture("shop", "off-by-one", {
          repoRoot: issuedRoot,
          dataDir,
          totalBudgetMs,
          gitTimeoutMs: 5_000,
          runGit: (args) => {
            gitStep += 1;
            const cmd = args.find((a) => a === "init" || a === "add" || a === "commit" || a === "rev-parse");
            if (cmd === "rev-parse" && args.includes("HEAD")) {
              return { status: 0, stdout: `${ref.base_commit}\n`, stderr: "" };
            }
            if (cmd === "rev-parse" && args.includes("HEAD^{tree}")) {
              // Simulate final git call finishing cleanly AFTER totalBudgetMs has expired!
              const end = Date.now() + totalBudgetMs + 60;
              while (Date.now() < end) {
                // busy wait to exhaust totalBudgetMs synchronously
              }
              return { status: 0, stdout: `${ref.base_tree}\n`, stderr: "" };
            }
            return { status: 0, stdout: "", stderr: "" };
          },
          beforeRename: () => {
            beforeRenameCalled = true;
          },
        });
      } catch (err) {
        caught = err instanceof Error ? err.message : String(err);
      }

      expect(gitStep, "all 5 git calls ran including final rev-parse HEAD^{tree}").toBe(5);
      expect(caught).toMatch(/timed out|budget/i);
      expect(beforeRenameCalled, "must abort BEFORE beforeRename/renameSync when budget expires after final git").toBe(
        false,
      );

      const workRoot = join(dataDir, "fixtures-work", "shop", "off-by-one");
      const leftover = existsSync(workRoot) ? readdirSync(workRoot) : [];
      expect(leftover, "must clean up staging dir and publish 0 run_* dirs").toEqual([]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  it("A1 Imp-1 / C7-FIX-02: encodes (pid, proc_start) on staging dirs and cleans up reused-PID stale dirs while preserving matching live owner dirs", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r7-07-procstart-"));
    try {
      const issuedRoot = getSharedIssuedFixtureRepoRoot();
      const dataDir = join(tmp, "data");
      const myStart = defaultGetProcessStartTime(process.pid);
      expect(typeof myStart && myStart!.length > 0, "current process must have an OS proc_start token").toBe(true);

      const encodedCurrentStart = Buffer.from(myStart!, "utf8").toString("hex");
      const encodedOldStart = Buffer.from("1.000001", "utf8").toString("hex");

      const workRoot = join(dataDir, "fixtures-work", "shop", "off-by-one");
      mkdirSync(workRoot, { recursive: true, mode: 0o700 });

      // 1. Stale dir whose PID equals our CURRENT LIVE PID, but with a DIFFERENT proc_start (PID reuse!)
      const reusedPidTmp = join(workRoot, `.tmp-run_reused-${process.pid}-ps_${encodedOldStart}`);
      // 2. Live dir whose PID AND proc_start BOTH match our current live process
      const liveMatchingTmp = join(workRoot, `.tmp-run_live-${process.pid}-ps_${encodedCurrentStart}`);
      // 3. Dead PID dir
      const deadPidTmp = join(workRoot, `.tmp-run_dead-999999-ps_${encodedOldStart}`);
      mkdirSync(reusedPidTmp, { mode: 0o700 });
      mkdirSync(liveMatchingTmp, { mode: 0o700 });
      mkdirSync(deadPidTmp, { mode: 0o700 });

      let observedTmpName = "";
      const res = resetFixture("shop", "off-by-one", {
        repoRoot: issuedRoot,
        dataDir,
        beforeRename: (tmpDir) => {
          observedTmpName = basename(tmpDir);
        },
      });
      expect(existsSync(res.path)).toBe(true);

      // Staging dir name created by resetFixture MUST encode `(pid, proc_start)` (`-ps_<hex>`)!
      expect(observedTmpName).toContain(`-${process.pid}-ps_${encodedCurrentStart}`);

      // Stale reused-PID dir & dead-PID dir MUST be cleaned up, while matching live dir MUST survive!
      expect(existsSync(reusedPidTmp), "PID-reused stale dir with mismatched proc_start MUST be cleaned up").toBe(
        false,
      );
      expect(existsSync(deadPidTmp), "dead-PID stale dir MUST be cleaned up").toBe(false);
      expect(existsSync(liveMatchingTmp), "live staging dir with matching (pid, proc_start) MUST be preserved").toBe(
        true,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
