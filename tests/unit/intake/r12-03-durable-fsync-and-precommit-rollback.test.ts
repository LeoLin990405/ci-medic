// R12-03 Canon TDD regression tests (Auditor 1 C5, Auditor 2 #5: R51, C7-FIX-01):
// 1. Every materialized staged file is fsynced before close, every staged directory & txDir & parentDir
//    is strictly fsynced (never swallowed via best-effort), and all durability syncs complete BEFORE rmBackup.
// 2. Injecting fsyncFile or staging fsyncDir failures aborts BEFORE rename #1 leaving workDir byte-for-byte unchanged.
// 3. Injecting parentDir fsync failure OR committed-journal txDir fsync failure is NEVER swallowed, rolls back
//    workDir to pre-step baseBytes (C7-FIX-01 / R51), and NEVER calls rmBackup or unlinkJournal.
// 4. Double fault (commit sync/journal failure + rollback rename failure) surfaces BOTH errors while preserving
//    the swapping journal + intact backupDir on disk with 0 backup deletions, and recovers cleanly on next call.
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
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

describe("R12-03 durable file/dir fsync ordering and pre-commit rollback on applyFixturePatches", () => {
  it("A1 C5 / A2 #5: fsyncs every staged file and critical directory before rmBackup, and aborts before rename #1 on file/stage fsync errors", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r12-03-fsync-pre-rename-"));
    try {
      // Part A: Normal run records strict file + directory fsyncs BEFORE rmBackupFn is ever called.
      const parentA = join(tmp, "pA");
      mkdirSync(parentA, { recursive: true });
      const canonicalParentA = realpathSync(parentA);
      const workA = join(parentA, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workA, { recursive: true });

      const syncedFilesBeforeRm: string[] = [];
      const syncedDirsBeforeRm: string[] = [];
      let sawRmBackup = false;

      const appliedA = applyFixturePatches(workA, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        fsyncFileFn: (_fd: number, filePath: string) => {
          if (!sawRmBackup) syncedFilesBeforeRm.push(basename(filePath));
        },
        fsyncDirFn: (dirPath: string) => {
          if (!sawRmBackup) syncedDirsBeforeRm.push(realpathSync(dirPath));
        },
        rmBackupFn: (backupDir: string) => {
          sawRmBackup = true;
          rmSync(backupDir, { recursive: true, force: true });
        },
      } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]);

      expect(appliedA).toHaveLength(1);
      expect(sawRmBackup).toBe(true);
      expect(
        syncedFilesBeforeRm.some((name) => name === "cart.mjs"),
        `staged files MUST be fsynced before close & rmBackup (got: ${syncedFilesBeforeRm.join(", ")})`,
      ).toBe(true);
      expect(
        syncedDirsBeforeRm.some((d) => d === canonicalParentA),
        `parentDir MUST be fsynced BEFORE rmBackup (got: ${syncedDirsBeforeRm.join(", ")})`,
      ).toBe(true);
      expect(
        syncedDirsBeforeRm.some((d) => basename(d).startsWith("stage-")),
        `stagePublishDir MUST be fsynced BEFORE rename/rmBackup (got: ${syncedDirsBeforeRm.join(", ")})`,
      ).toBe(true);
      expect(
        syncedDirsBeforeRm.filter((d) => basename(d) === ".cimedic-patch-tx-work").length,
        "txDir MUST be fsynced for both swapping and committed journal writes BEFORE rmBackup",
      ).toBeGreaterThanOrEqual(2);

      // Part B: File fsync failure aborts BEFORE rename #1 with workDir untouched.
      const parentB = join(tmp, "pB");
      mkdirSync(parentB, { recursive: true });
      const workB = join(parentB, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workB, { recursive: true });
      const baseBytesB = snapshotTreeBytes(workB);
      let renameCallsB = 0;
      let rmBackupCallsB = 0;

      expect(() =>
        applyFixturePatches(workB, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          fsyncFileFn: (_fd: number, filePath: string) => {
            if (basename(filePath) === "cart.mjs") {
              const err = new Error("EIO_STAGE_FILE_FSYNC") as Error & { code: string };
              err.code = "EIO";
              throw err;
            }
          },
          renameFn: (oldP: string, newP: string) => {
            renameCallsB += 1;
            renameSync(oldP, newP);
          },
          rmBackupFn: () => {
            rmBackupCallsB += 1;
          },
        } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]),
      ).toThrow(/EIO_STAGE_FILE_FSYNC/);

      expect(renameCallsB, "rename #1 MUST NOT execute when staged file fsync fails").toBe(0);
      expect(rmBackupCallsB, "backup MUST NOT be deleted on staged file fsync failure").toBe(0);
      expect(snapshotTreeBytes(workB)).toEqual(baseBytesB);

      // Part C: stagePublishDir fsync failure aborts BEFORE rename #1 with workDir untouched.
      const parentC = join(tmp, "pC");
      mkdirSync(parentC, { recursive: true });
      const workC = join(parentC, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workC, { recursive: true });
      const baseBytesC = snapshotTreeBytes(workC);
      let renameCallsC = 0;
      let rmBackupCallsC = 0;

      expect(() =>
        applyFixturePatches(workC, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          fsyncDirFn: (dirPath: string) => {
            if (basename(dirPath).startsWith("stage-")) {
              const err = new Error("EIO_STAGE_DIR_FSYNC") as Error & { code: string };
              err.code = "EIO";
              throw err;
            }
          },
          renameFn: (oldP: string, newP: string) => {
            renameCallsC += 1;
            renameSync(oldP, newP);
          },
          rmBackupFn: () => {
            rmBackupCallsC += 1;
          },
        } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]),
      ).toThrow(/EIO_STAGE_DIR_FSYNC/);

      expect(renameCallsC, "rename #1 MUST NOT execute when stagePublishDir fsync fails").toBe(0);
      expect(rmBackupCallsC).toBe(0);
      expect(snapshotTreeBytes(workC)).toEqual(baseBytesC);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1 C5 / A2 #5: parentDir or committed-journal txDir fsync errors are NOT swallowed, roll back workDir to pre-step baseBytes, and NEVER delete backup", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r12-03-dir-fsync-rollback-"));
    try {
      // Part A: parentDir fsync failure after rename #2 MUST throw, roll back workDir to baseBytes, and NEVER delete backup.
      const parentA = join(tmp, "pA");
      mkdirSync(parentA, { recursive: true });
      const canonicalParentA = realpathSync(parentA);
      const workA = join(parentA, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workA, { recursive: true });
      const baseBytesA = snapshotTreeBytes(workA);
      let parentSyncFailedOnce = false;
      let rmBackupCallsA = 0;
      let unlinkJournalCallsA = 0;

      expect(() =>
        applyFixturePatches(workA, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          fsyncDirFn: (dirPath: string) => {
            if (realpathSync(dirPath) === canonicalParentA && !parentSyncFailedOnce) {
              parentSyncFailedOnce = true;
              const err = new Error("EIO_PARENT_DIR_FSYNC") as Error & { code: string };
              err.code = "EIO";
              throw err;
            }
          },
          rmBackupFn: () => {
            rmBackupCallsA += 1;
          },
          unlinkJournalFn: () => {
            unlinkJournalCallsA += 1;
          },
        } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]),
      ).toThrow(/EIO_PARENT_DIR_FSYNC/);

      expect(rmBackupCallsA, "backup MUST NOT be deleted when parentDir fsync fails").toBe(0);
      expect(unlinkJournalCallsA, "post-commit journal unlink MUST NOT run when parentDir fsync fails").toBe(0);
      expect(
        snapshotTreeBytes(workA),
        "workDir MUST be rolled back byte-for-byte to pre-step baseBytes when parentDir fsync fails",
      ).toEqual(baseBytesA);

      // Retrying after IO recovers MUST cleanly apply step-1.diff!
      const retryA = applyFixturePatches(workA, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
      });
      expect(retryA).toHaveLength(1);
      expect(readFileSync(join(workA, "src", "cart.mjs"), "utf8")).toContain("Fixed off-by-one bug");

      // Part B: txDir fsync failure on the 2nd journal write (phase="committed") MUST throw, roll back workDir, 0 backup deletes!
      const parentB = join(tmp, "pB");
      mkdirSync(parentB, { recursive: true });
      const workB = join(parentB, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workB, { recursive: true });
      const baseBytesB = snapshotTreeBytes(workB);
      let txDirSyncCount = 0;
      let rmBackupCallsB = 0;
      let unlinkJournalCallsB = 0;

      expect(() =>
        applyFixturePatches(workB, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          fsyncDirFn: (dirPath: string) => {
            if (basename(dirPath) === ".cimedic-patch-tx-work") {
              txDirSyncCount += 1;
              if (txDirSyncCount === 2) {
                const err = new Error("ENOSPC_TXDIR_COMMIT_FSYNC") as Error & { code: string };
                err.code = "ENOSPC";
                throw err;
              }
            }
          },
          rmBackupFn: () => {
            rmBackupCallsB += 1;
          },
          unlinkJournalFn: () => {
            unlinkJournalCallsB += 1;
          },
        } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]),
      ).toThrow(/ENOSPC_TXDIR_COMMIT_FSYNC/);

      expect(rmBackupCallsB, "backup MUST NOT be deleted when committed-journal txDir fsync fails").toBe(0);
      expect(unlinkJournalCallsB).toBe(0);
      expect(
        snapshotTreeBytes(workB),
        "workDir MUST be rolled back byte-for-byte to pre-step baseBytes when committed-journal txDir fsync fails",
      ).toEqual(baseBytesB);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1 C5 / A2 #5: double fault (pre-commit sync/journal failure + rollback rename failure) surfaces BOTH errors, preserves swapping journal + intact backupDir, and recovers on next call", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r12-03-double-fault-"));
    try {
      const parentDir = join(tmp, "p");
      mkdirSync(parentDir, { recursive: true });
      const workDir = join(parentDir, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workDir, { recursive: true });
      const baseBytes = snapshotTreeBytes(workDir);
      const txDir = join(parentDir, ".cimedic-patch-tx-work");
      const journalPath = join(txDir, "journal.json");

      let rmBackupCalls = 0;
      let unlinkJournalCalls = 0;

      let thrownMsg = "";
      try {
        applyFixturePatches(workDir, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          writeCommittedJournalFn: () => {
            const err = new Error("ENOSPC_COMMIT_DOUBLE_FAULT") as Error & { code: string };
            err.code = "ENOSPC";
            throw err;
          },
          rollbackRenameFn: () => {
            const err = new Error("EIO_ROLLBACK_RENAME_FAILED") as Error & { code: string };
            err.code = "EIO";
            throw err;
          },
          rmBackupFn: () => {
            rmBackupCalls += 1;
          },
          unlinkJournalFn: () => {
            unlinkJournalCalls += 1;
          },
        } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]);
      } catch (err) {
        thrownMsg = err instanceof Error ? err.message : String(err);
      }

      expect(thrownMsg).toMatch(/ENOSPC_COMMIT_DOUBLE_FAULT/);
      expect(thrownMsg).toMatch(/EIO_ROLLBACK_RENAME_FAILED/);
      expect(rmBackupCalls, "backup MUST NOT be deleted on double fault").toBe(0);
      expect(unlinkJournalCalls, "journal MUST NOT be unlinked on double fault").toBe(0);
      expect(existsSync(journalPath), "rolling_back journal MUST remain on disk after double fault").toBe(true);
      const j = JSON.parse(readFileSync(journalPath, "utf8")) as Record<string, unknown>;
      expect(j["phase"]).toBe("rolling_back");
      const backupDir = join(txDir, String(j["backup_name"]));
      expect(existsSync(backupDir), "backupDir MUST remain intact on disk after double fault").toBe(true);
      expect(snapshotTreeBytes(backupDir)).toEqual(baseBytes);

      // Next call after IO recovers cleanly rolls back to oldTree and applies step-1.diff without losing data.
      const recoveredApplied = applyFixturePatches(workDir, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
      });
      expect(recoveredApplied).toHaveLength(1);
      expect(readFileSync(join(workDir, "src", "cart.mjs"), "utf8")).toContain("Fixed off-by-one bug");
      expect(existsSync(txDir), "txDir MUST retire cleanly after recovery").toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
