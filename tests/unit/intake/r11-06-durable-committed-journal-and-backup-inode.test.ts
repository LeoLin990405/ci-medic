// R11-06 Canon TDD regression tests (Auditor 1 C5, Auditor 2 #6: C7-FIX-01, R51):
// 1. After rename #2 (stage -> target), `writePatchJournalAtomic(..., phase: "committed")` failure MUST NOT
//    be swallowed: `rmBackupFn` and `unlinkJournalFn` are NOT called, `journal.json` stays `phase: "swapping"`,
//    `backupDir` stays 100% byte-for-byte intact, and the next call cleanly recovers the committed swap.
// 2. Normal commit MUST verify backup `(dev, ino)` BEFORE deleting `backupDir`, MUST delete `backupDir`
//    and confirm `ENOENT` BEFORE unlinking `journal.json`, and MUST refuse fail-closed on `(dev, ino)`
//    mismatch without deleting the foreign directory.
// 3. Recovery MUST refuse fail-closed when `phase === "swapping"` meets a partial backup, AND when
//    `phase === "committed"` meets a swapped-inode backup or missing `(target_dev, target_ino)` metadata,
//    while cleanly finishing partial-backup cleanup when `(dev, ino)` matches the original target directory.
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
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

describe("R11-06 durable committed journal, backup (dev,ino) verification, and delete-before-unlink ordering", () => {
  it("A1 C5 / A2 #6: committed journal write failure is NOT swallowed, rolls back workDir to pre-step baseBytes with 0 backup deletes, and retry applies cleanly", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r11-06-commit-fail-"));
    try {
      const parentDir = join(tmp, "p");
      mkdirSync(parentDir, { recursive: true });
      const workDir = join(parentDir, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workDir, { recursive: true });
      const baseBytes = snapshotTreeBytes(workDir);
      const txDir = join(parentDir, ".cimedic-patch-tx-work");

      let rmBackupCalls = 0;
      let unlinkJournalCalls = 0;

      expect(() =>
        applyFixturePatches(workDir, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          writeCommittedJournalFn: () => {
            const err = new Error("ENOSPC_COMMITTED_JOURNAL_WRITE") as Error & { code: string };
            err.code = "ENOSPC";
            throw err;
          },
          rmBackupFn: () => {
            rmBackupCalls += 1;
          },
          unlinkJournalFn: () => {
            unlinkJournalCalls += 1;
          },
        } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]),
      ).toThrow(/ENOSPC_COMMITTED_JOURNAL_WRITE/);

      expect(rmBackupCalls, "backup MUST NOT be deleted when committed journal persistence failed").toBe(0);
      expect(unlinkJournalCalls, "post-commit journal unlink MUST NOT run when committed journal persistence failed").toBe(0);
      expect(
        snapshotTreeBytes(workDir),
        "workDir MUST be rolled back byte-for-byte to pre-step baseBytes when pre-commit journal persistence fails (C7-FIX-01 / R51)",
      ).toEqual(baseBytes);

      // Subsequent call after IO recovers MUST apply step-1.diff cleanly from intact baseBytes!
      const applied = applyFixturePatches(workDir, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
      });
      expect(applied).toHaveLength(1);
      expect(readFileSync(join(workDir, "src", "cart.mjs"), "utf8")).toContain("Fixed off-by-one bug");
      expect(existsSync(txDir), "txDir must be retired cleanly after retry").toBe(false);
      expect(readdirSync(parentDir)).toEqual(["work"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1 C5 / A2 #6: deletes verified backup and confirms ENOENT BEFORE unlinking journal, retains journal on incomplete backup delete, and refuses backup (dev,ino) mismatch before delete", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r11-06-order-and-inode-"));
    try {
      // Part A: Strict ordering — backup deleted & confirmed ENOENT BEFORE journal unlink.
      const parentA = join(tmp, "pA");
      mkdirSync(parentA, { recursive: true });
      const workA = join(parentA, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workA, { recursive: true });
      const txDirA = join(parentA, ".cimedic-patch-tx-work");
      const journalA = join(txDirA, "journal.json");
      const order: string[] = [];
      let capturedBackupA = "";

      const stepsA = applyFixturePatches(workA, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        rmBackupFn: (backupDir: string) => {
          capturedBackupA = backupDir;
          const jExists = existsSync(journalA);
          const jPhase = jExists
            ? String((JSON.parse(readFileSync(journalA, "utf8")) as Record<string, unknown>)["phase"] ?? "")
            : "missing";
          order.push(`rmBackup(journalExists=${String(jExists)},phase=${jPhase})`);
          rmSync(backupDir, { recursive: true, force: true });
        },
        unlinkJournalFn: (jp: string) => {
          const bExists = capturedBackupA.length > 0 ? existsSync(capturedBackupA) : true;
          order.push(`unlinkJournal(backupExists=${String(bExists)})`);
          unlinkSync(jp);
        },
      } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]);

      expect(stepsA).toHaveLength(1);
      expect(order).toEqual([
        "rmBackup(journalExists=true,phase=committed)",
        "unlinkJournal(backupExists=false)",
      ]);
      expect(readdirSync(parentA)).toEqual(["work"]);

      // Part B: If rmBackupFn leaves backupDir present (even without throwing), journal MUST NOT be unlinked!
      const parentB = join(tmp, "pB");
      mkdirSync(parentB, { recursive: true });
      const workB = join(parentB, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workB, { recursive: true });
      const txDirB = join(parentB, ".cimedic-patch-tx-work");
      const journalB = join(txDirB, "journal.json");
      let unlinkCallsB = 0;

      const stepsB = applyFixturePatches(workB, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        rmBackupFn: (backupDir: string) => {
          // Partial deletion without throwing: backupDir still exists (not ENOENT)!
          const victim = join(backupDir, "src", "cart.mjs");
          if (existsSync(victim)) {
            chmodSync(join(backupDir, "src"), 0o700);
            unlinkSync(victim);
          }
        },
        unlinkJournalFn: () => {
          unlinkCallsB += 1;
        },
      } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]);

      expect(stepsB).toHaveLength(1);
      expect(unlinkCallsB, "journal MUST NOT be unlinked before backupDir is confirmed ENOENT").toBe(0);
      expect(existsSync(journalB), "committed journal must remain while backupDir still exists").toBe(true);

      // Part C: Normal commit backup (dev, ino) mismatch BEFORE delete MUST refuse fail-closed with 0 deletes!
      const parentC = join(tmp, "pC");
      mkdirSync(parentC, { recursive: true });
      const workC = join(parentC, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workC, { recursive: true });
      const txDirC = join(parentC, ".cimedic-patch-tx-work");
      const displacedDir = join(tmp, "displaced-real-backup");
      let swappedBackupPath = "";
      let rmCallsC = 0;
      let unlinkCallsC = 0;

      expect(() =>
        applyFixturePatches(workC, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          writeCommittedJournalFn: (
            _txDir: string,
            _jp: string,
            payload: Record<string, unknown>,
            defaultWrite: () => void,
          ) => {
            // Persist committed journal cleanly, then swap backupDir to a brand-new directory (different inode)!
            defaultWrite();
            swappedBackupPath = join(txDirC, String(payload["backup_name"]));
            renameSync(swappedBackupPath, displacedDir);
            mkdirSync(swappedBackupPath, { mode: 0o700 });
            writeFileSync(join(swappedBackupPath, "foreign-precious.txt"), "do-not-delete");
          },
          rmBackupFn: () => {
            rmCallsC += 1;
          },
          unlinkJournalFn: () => {
            unlinkCallsC += 1;
          },
        } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]),
      ).toThrow(/identity|inode|mismatch|backup/i);

      expect(rmCallsC, "rmBackupFn MUST NOT be invoked on mismatched backup (dev, ino)").toBe(0);
      expect(unlinkCallsC, "unlinkJournalFn MUST NOT be invoked when backup identity check fails").toBe(0);
      expect(
        existsSync(join(swappedBackupPath, "foreign-precious.txt")),
        "mismatched directory at backupPath MUST remain untouched",
      ).toBe(true);
      expect(existsSync(join(txDirC, "journal.json")), "committed journal MUST remain on identity mismatch").toBe(true);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1 C5 / A2 #6: crash recovery refuses swapping+partial backup, refuses committed backup (dev,ino) mismatch or missing metadata, and completes cleanup only when (dev,ino) matches", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r11-06-recovery-inode-"));
    try {
      // Part A: committed write failure + rollback rename failure (double fault / crash window) + externally
      // corrupted/partial backup under swapping journal -> fail closed without deleting backup or journal!
      const parentA = join(tmp, "pA");
      mkdirSync(parentA, { recursive: true });
      const workA = join(parentA, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workA, { recursive: true });
      const txDirA = join(parentA, ".cimedic-patch-tx-work");
      const journalPathA = join(txDirA, "journal.json");

      expect(() =>
        applyFixturePatches(workA, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          writeCommittedJournalFn: () => {
            throw new Error("EIO_COMMIT_WRITE");
          },
          rollbackRenameFn: () => {
            throw new Error("EIO_ROLLBACK_CRASH");
          },
        } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]),
      ).toThrow(/EIO_COMMIT_WRITE/);

      const jA = JSON.parse(readFileSync(journalPathA, "utf8")) as Record<string, unknown>;
      expect(jA["phase"]).toBe("rolling_back");
      const backupA = join(txDirA, String(jA["backup_name"]));
      chmodSync(join(backupA, "src"), 0o700);
      unlinkSync(join(backupA, "src", "cart.mjs"));

      expect(() =>
        applyFixturePatches(workA, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
        }),
      ).toThrow(/unrecovered|backup|refusing|mismatch/i);
      expect(existsSync(backupA), "partial backup under rolling_back journal MUST NOT be deleted").toBe(true);
      expect(existsSync(journalPathA), "rolling_back journal MUST be preserved").toBe(true);

      // Also verify swapping journal with partial backup still refuses fail-closed!
      writeFileSync(journalPathA, JSON.stringify({ ...jA, phase: "swapping" }), { mode: 0o600 });
      expect(() =>
        applyFixturePatches(workA, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
        }),
      ).toThrow(/unrecovered|backup|refusing/i);
      expect(existsSync(backupA), "partial backup under swapping journal MUST NOT be deleted").toBe(true);
      expect(existsSync(journalPathA), "swapping journal MUST be preserved").toBe(true);

      // Part B: committed crash recovery verifies backup (dev, ino) & required metadata before deleting!
      const parentB = join(tmp, "pB");
      mkdirSync(parentB, { recursive: true });
      const workB = join(parentB, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workB, { recursive: true });
      const txDirB = join(parentB, ".cimedic-patch-tx-work");
      const journalPathB = join(txDirB, "journal.json");
      let realBackupB = "";

      const appliedB = applyFixturePatches(workB, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        rmBackupFn: (backupDir: string) => {
          realBackupB = backupDir;
          chmodSync(join(backupDir, "src"), 0o700);
          unlinkSync(join(backupDir, "src", "cart.mjs"));
          throw new Error("EACCES_PARTIAL_BACKUP");
        },
      } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]);
      expect(appliedB).toHaveLength(1);
      const originalCommittedJournalRaw = readFileSync(journalPathB, "utf8");
      const committedBytesB = snapshotTreeBytes(workB);

      // B1: Replace realBackupB with a brand-new directory (different inode!) containing a precious sentinel file.
      const stashedRealBackup = join(tmp, "stashed-real-backup-b");
      renameSync(realBackupB, stashedRealBackup);
      mkdirSync(realBackupB, { mode: 0o700 });
      writeFileSync(join(realBackupB, "wrong-inode-precious.txt"), "must-survive");

      expect(() =>
        applyFixturePatches(workB, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
        }),
      ).toThrow(/identity|inode|mismatch|backup/i);
      expect(
        existsSync(join(realBackupB, "wrong-inode-precious.txt")),
        "committed recovery MUST refuse to delete a directory whose (dev, ino) does not match journal target_dev/target_ino",
      ).toBe(true);
      expect(existsSync(journalPathB), "committed journal MUST remain after inode-mismatch refusal").toBe(true);

      // B2: Restore the real original backup inode, but strip target_dev/target_ino from journal -> MUST refuse fail-closed!
      rmSync(realBackupB, { recursive: true, force: true });
      renameSync(stashedRealBackup, realBackupB);
      const strippedJournal = JSON.parse(originalCommittedJournalRaw) as Record<string, unknown>;
      delete strippedJournal["target_dev"];
      delete strippedJournal["target_ino"];
      writeFileSync(journalPathB, JSON.stringify(strippedJournal), { mode: 0o600 });

      expect(() =>
        applyFixturePatches(workB, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
        }),
      ).toThrow(/identity|metadata|inode|backup|journal/i);
      expect(existsSync(realBackupB), "committed recovery MUST NOT delete backup when target_dev/target_ino metadata is missing").toBe(
        true,
      );

      // B3: Restore original complete committed journal with matching (dev, ino) -> recovery completes cleanly!
      writeFileSync(journalPathB, originalCommittedJournalRaw, { mode: 0o600 });
      let finalErr = "";
      try {
        applyFixturePatches(workB, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
        });
      } catch (err) {
        finalErr = err instanceof Error ? err.message : String(err);
      }
      expect(finalErr).toContain("tree_mismatch");
      expect(finalErr).not.toMatch(/identity|inode|unrecovered/i);
      expect(snapshotTreeBytes(workB)).toEqual(committedBytesB);
      expect(existsSync(txDirB), "txDir must be fully retired once matching-inode backup is deleted").toBe(false);
      expect(readdirSync(parentB)).toEqual(["work"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
