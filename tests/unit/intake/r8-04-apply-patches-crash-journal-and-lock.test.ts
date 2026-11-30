// R8-04 Canon TDD tests (A1 C3, A2 #3: C7-FIX-01, R51):
// 1. Crash between the two renames (`absDir` missing, recovery journal + backupDir present):
//    next `applyFixturePatches` call atomically restores `backupDir -> absDir`, clears journal,
//    and succeeds cleanly with zero leftover journal/lock/backup siblings.
// 2. Rename #2 fails AND rollback rename ALSO fails (including when an occupant already exists at
//    `absDir`): BOTH errors are surfaced in the thrown error, `backupDir` AND journal remain 100%
//    intact on disk (NEVER deleted in `finally`!), and subsequent calls fail closed without
//    destroying `backupDir`.
// 3. Post-publish `backupDir` removal failure (after rename #2 succeeded): journal is already
//    removed, `applyFixturePatches` STILL succeeds and returns valid `AppliedPatchStep[]` with
//    published new tree in `absDir`.
// 4. Concurrent writer serialization via sibling lock `<parent>/.cimedic-patch-<base>.lock`:
//    active live-PID lock blocks concurrent writer until released (or fails on timeout), while
//    dead-PID stale lock is safely reclaimed.
import { spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as intake from "../../../src/intake/index.js";
import { applyFixturePatches } from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

const REPO_ROOT = resolve(process.cwd());

function snapshotTreeBytes(rootDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (absDir: string, relPrefix: string): void => {
    for (const name of readdirSync(absDir).sort()) {
      const abs = join(absDir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const st = lstatSync(abs);
      if (st.isDirectory()) {
        out[`${rel}/`] = "<DIR>";
        walk(abs, rel);
      } else if (st.isFile()) {
        out[rel] = readFileSync(abs).toString("hex");
      } else {
        out[rel] = "<SPECIAL>";
      }
    }
  };
  walk(rootDir, "");
  return out;
}

describe("R8-04 applyFixturePatches crash-recoverable journaled swap, double-failure preservation, post-publish cleanup resilience, and sibling lock", () => {
  it("A1 C3 / A2 #3: recovers automatically after simulated crash between rename #1 and rename #2 using fsynced recovery journal", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r8-04-crash-"));
    try {
      const parentDir = join(tmp, "p");
      mkdirSync(parentDir, { recursive: true });
      const workDir = join(parentDir, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workDir, { recursive: true });
      const baseBytes = snapshotTreeBytes(workDir);

      // Simulate abrupt crash immediately after rename #1 (workDir -> backupDir) before rename #2:
      // capture controlled txDir (journal + backupDir) written before rename #1, abort before rename #2 and before rollback!
      const txDir = join(parentDir, ".cimedic-patch-tx-work");
      const journalPath = join(txDir, "journal.json");
      let journalExistedAtRename1 = false;
      let capturedBackupDir = "";
      let capturedStageDir = "";
      let renameCalls = 0;

      // Use a custom renameFn that succeeds on rename #1, snapshots the exact crashed filesystem state
      // into a second directory (simulating SIGKILL where finally/rollback never runs!), and lets the first call roll back.
      const crashedParent = join(tmp, "crashed-p");
      mkdirSync(crashedParent, { recursive: true });
      const crashedWork = join(crashedParent, "work");
      const crashedTxDir = join(crashedParent, ".cimedic-patch-tx-work");

      expect(() =>
        applyFixturePatches(workDir, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          renameFn: (oldPath: string, newPath: string) => {
            renameCalls += 1;
            if (renameCalls === 1) {
              journalExistedAtRename1 = existsSync(journalPath);
              capturedBackupDir = newPath;
              renameSync(oldPath, newPath);
              // Snapshot exact post-rename-1 crash state into crashedParent (workDir missing, backup + journal inside txDir!)
              mkdirSync(crashedTxDir, { recursive: true, mode: 0o700 });
              if (existsSync(journalPath)) {
                writeFileSync(join(crashedTxDir, "journal.json"), readFileSync(journalPath), { mode: 0o600 });
              }
              cpSync(newPath, join(crashedTxDir, newPath.slice(txDir.length + 1)), { recursive: true });
              return;
            }
            capturedStageDir = oldPath;
            throw new Error("SIMULATED_CRASH_AFTER_RENAME1");
          },
        } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]),
      ).toThrow(/SIMULATED_CRASH_AFTER_RENAME1/);

      expect(journalExistedAtRename1, "recovery journal MUST be persisted BEFORE rename #1").toBe(true);
      expect(capturedBackupDir).not.toBe("");
      expect(capturedStageDir).not.toBe("");
      expect(existsSync(crashedWork), "crashed workDir is missing between rename #1 and rename #2").toBe(false);
      expect(existsSync(join(crashedTxDir, "journal.json"))).toBe(true);

      // Now call applyFixturePatches on crashedWork (which is currently missing on disk!):
      // MUST automatically restore backupDir -> crashedWork from journal, clear journal, and succeed!
      const steps = applyFixturePatches(crashedWork, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
      });
      expect(steps).toHaveLength(1);
      expect(existsSync(crashedWork)).toBe(true);
      expect(readFileSync(join(crashedWork, "src", "cart.mjs"), "utf8")).toContain("Fixed off-by-one bug");
      expect(readdirSync(crashedParent), "journal, backup, stage, and lock must all be cleaned after recovery").toEqual([
        "work",
      ]);

      // Meanwhile original workDir rolled back cleanly to baseBytes
      expect(snapshotTreeBytes(workDir)).toEqual(baseBytes);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1 C3 / A2 #3: when rename #2 AND rollback BOTH fail (even with an occupant at targetDir), surfaces BOTH errors and preserves backupDir + journal intact", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r8-04-doublefail-"));
    try {
      const parentDir = join(tmp, "p");
      mkdirSync(parentDir, { recursive: true });
      const workDir = join(parentDir, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workDir, { recursive: true });
      const originalBytes = snapshotTreeBytes(workDir);

      let renameCalls = 0;
      let backupDirPath = "";
      let thrownMsg = "";
      try {
        applyFixturePatches(workDir, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          renameFn: (oldPath: string, newPath: string) => {
            renameCalls += 1;
            if (renameCalls === 1) {
              backupDirPath = newPath;
              renameSync(oldPath, newPath);
              // Simulate a concurrent occupant re-creating targetDir right before rename #2!
              mkdirSync(workDir, { recursive: true });
              writeFileSync(join(workDir, "occupant.txt"), "foreign");
              return;
            }
            const err = new Error("ENOSPC_RENAME2_FAIL") as Error & { code: string };
            err.code = "ENOSPC";
            throw err;
          },
          rollbackRenameFn: () => {
            const err = new Error("ENOTEMPTY_ROLLBACK_FAIL") as Error & { code: string };
            err.code = "ENOTEMPTY";
            throw err;
          },
        } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]);
      } catch (err) {
        thrownMsg = err instanceof Error ? err.message : String(err);
      }

      // MUST surface BOTH swap failure AND rollback failure!
      expect(thrownMsg).toContain("ENOSPC_RENAME2_FAIL");
      expect(thrownMsg).toContain("ENOTEMPTY_ROLLBACK_FAIL");

      // CRITICAL (A2 #3): even though targetDir exists (the occupant), finally MUST NOT delete backupDir or journal!
      expect(backupDirPath).not.toBe("");
      expect(existsSync(backupDirPath), "backupDir MUST be preserved when rollback fails").toBe(true);
      expect(snapshotTreeBytes(backupDirPath), "backupDir MUST still hold the intact previous verified tree").toEqual(
        originalBytes,
      );
      const journalPath = join(parentDir, ".cimedic-patch-tx-work", "journal.json");
      expect(existsSync(journalPath), "recovery journal MUST be preserved when rollback fails").toBe(true);

      // Subsequent call seeing an unrecovered double-failure journal (both targetDir and backupDir exist)
      // MUST fail closed and STILL preserve backupDir + journal!
      expect(() =>
        applyFixturePatches(workDir, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
        }),
      ).toThrow(/journal|unrecovered|backup/i);
      expect(existsSync(backupDirPath)).toBe(true);
      expect(existsSync(journalPath)).toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1 C3 / A2 #3 / R11-06: post-publish backup cleanup error NEVER fails an already-published patch and keeps committed journal until backup is confirmed ENOENT", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r8-04-rmfail-"));
    try {
      const parentDir = join(tmp, "p");
      mkdirSync(parentDir, { recursive: true });
      const workDir = join(parentDir, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workDir, { recursive: true });

      const journalPath = join(parentDir, ".cimedic-patch-tx-work", "journal.json");
      let journalExistedDuringBackupRm = false;
      let journalPhaseDuringBackupRm = "";
      let rmCalled = 0;

      const steps = applyFixturePatches(workDir, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        rmBackupFn: () => {
          rmCalled += 1;
          journalExistedDuringBackupRm = existsSync(journalPath);
          if (journalExistedDuringBackupRm) {
            const parsed = JSON.parse(readFileSync(journalPath, "utf8")) as Record<string, unknown>;
            journalPhaseDuringBackupRm = String(parsed["phase"] ?? "");
          }
          const err = new Error("EACCES_BACKUP_CLEANUP") as Error & { code: string };
          err.code = "EACCES";
          throw err;
        },
      } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]);

      expect(rmCalled).toBe(1);
      expect(
        journalExistedDuringBackupRm,
        "durable committed journal MUST remain on disk during backup cleanup until backup is confirmed ENOENT (R11-06)",
      ).toBe(true);
      expect(journalPhaseDuringBackupRm).toBe("committed");
      expect(steps).toHaveLength(1);
      expect(readFileSync(join(workDir, "src", "cart.mjs"), "utf8")).toContain("Fixed off-by-one bug");
      expect(existsSync(journalPath), "committed journal MUST remain when backup cleanup failed so next recovery finishes cleanup").toBe(
        true,
      );
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1 C3 / A2 #3: kernel flock serializes concurrent target writers and auto-releases when holder crashes", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r8-04-lock-"));
    const parentDir = join(tmp, "p");
    mkdirSync(parentDir, { recursive: true });
    const workDir = join(parentDir, "work");
    cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workDir, { recursive: true });

    const resolveLockPath = (intake as Record<string, unknown>)["resolvePatchTargetLockPath"] as
      | ((targetDir: string) => string)
      | undefined;
    expect(typeof resolveLockPath, "resolvePatchTargetLockPath must be exported").toBe("function");
    const lockPath = resolveLockPath!(workDir);

    const liveHolder = spawn(
      "/usr/bin/python3",
      [
        "-I",
        "-S",
        "-c",
        [
          "import fcntl, os, sys, time",
          "fd = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT, 0o600)",
          "fcntl.flock(fd, fcntl.LOCK_EX)",
          "sys.stdout.write('R'); sys.stdout.flush()",
          "time.sleep(15)",
        ].join("\n"),
        lockPath,
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    await new Promise<void>((r) => liveHolder.stdout!.once("data", () => r()));

    try {
      // 1. Live holder holds kernel flock -> concurrent applyFixturePatches MUST refuse (fail closed on lock busy)!
      expect(() =>
        applyFixturePatches(workDir, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          lockTimeoutMs: 120,
        } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]),
      ).toThrow(/lock/i);
      expect(existsSync(lockPath), "fixed kernel lockfile MUST NOT be deleted on timeout").toBe(true);

      // 2. Kill holder -> OS kernel automatically releases flock -> next applyFixturePatches succeeds cleanly!
      liveHolder.kill("SIGKILL");
      await new Promise<void>((r) => liveHolder.once("exit", () => r()));

      const steps = applyFixturePatches(workDir, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        lockTimeoutMs: 500,
      } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]);
      expect(steps).toHaveLength(1);
      expect(readdirSync(parentDir)).toEqual(["work"]);
    } finally {
      try {
        liveHolder.kill("SIGKILL");
      } catch {
        // already dead
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
