// R10-04 TDD regression tests (Auditor 1 C3, Auditor 2 #4: C7-FIX-01, R51):
// 1. Crash journal is published atomically via temp file + fsync + rename inside a controlled `0o700`
//    tx directory (`.cimedic-patch-tx-<targetBase>/`); an interrupted/truncated `journal.tmp-*` never
//    deadlocks subsequent `applyFixturePatches` calls.
// 2. Two targets (`workA`, `workB`) sharing the same parent directory: cross-referenced, missing-hash,
//    wrong-target, or foreign-content journals are rejected BEFORE any move or delete (0 moves, 0 deletes
//    of the other target's directories!).
// 3. Post-2nd-rename committed phase: when journal unlink fails AND backup removal partially deletes
//    files inside `backupDir`, subsequent recovery recognizes `phase: "committed"` + `target === new_tree`,
//    retries backup cleanup to completion without demanding an intact `old_tree` backup, removes the tx dir,
//    and preserves the committed target tree untouched.
import {
  chmodSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { applyFixturePatches } from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

const REPO_ROOT = resolve(process.cwd());

function snapshotTreeBytes(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (cur: string, relPrefix: string) => {
    for (const name of readdirSync(cur).sort()) {
      const abs = join(cur, name);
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
  walk(dir, "");
  return out;
}

describe("R10-04 atomic patch journal, controlled tx directory bounds, and post-commit partial backup recovery", () => {
  it("A2 #4: controlled 0o700 tx directory publishes journal atomically and orphaned truncated journal.tmp-* never deadlocks recovery", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r10-04-atomic-journal-"));
    try {
      const parentDir = join(tmp, "p");
      mkdirSync(parentDir, { recursive: true });
      const workDir = join(parentDir, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workDir, { recursive: true });

      // Simulate an abrupt mid-write interruption leaving a truncated temp journal inside `.cimedic-patch-tx-work/`
      const txDir = join(parentDir, ".cimedic-patch-tx-work");
      mkdirSync(txDir, { recursive: true, mode: 0o700 });
      const truncatedTmp = join(txDir, "journal.tmp-01INTERRUPTED00000000000000");
      writeFileSync(truncatedTmp, '{"tx_id":"01INTERRUPTED', { mode: 0o600 });

      let observedTxDirMode = 0;
      let observedJournalPhase = "";
      const steps = applyFixturePatches(workDir, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        unlinkJournalFn: (jp: string) => {
          // Verify journal lives inside controlled 0o700 txDir and was transitioned to phase="committed"!
          expect(jp).toBe(join(txDir, "journal.json"));
          observedTxDirMode = lstatSync(txDir).mode & 0o777;
          const j = JSON.parse(readFileSync(jp, "utf8")) as Record<string, unknown>;
          observedJournalPhase = String(j["phase"] ?? "");
          expect(typeof j["tx_id"]).toBe("string");
          unlinkSync(jp);
        },
      } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]);

      expect(steps).toHaveLength(1);
      expect(observedTxDirMode).toBe(0o700);
      expect(observedJournalPhase).toBe("committed");
      expect(existsSync(truncatedTmp), "orphaned journal.tmp-* must be cleaned up").toBe(false);
      expect(readdirSync(parentDir)).toEqual(["work"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1 C3: two targets sharing a parent directory refuse cross-referenced, missing-hash, or foreign-tree journals with ZERO moves and ZERO deletes", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r10-04-cross-tx-"));
    try {
      const parentDir = join(tmp, "shared-parent");
      mkdirSync(parentDir, { recursive: true });
      const workA = join(parentDir, "workA");
      const workB = join(parentDir, "workB");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workA, { recursive: true });
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workB, { recursive: true });

      // Plant a sibling staging directory belonging to workB (or another transaction)
      const foreignStage = join(parentDir, ".cimedic-patch-stage-01FOREIGNTX0000000000000000");
      mkdirSync(foreignStage, { recursive: true });
      writeFileSync(join(foreignStage, "precious.txt"), "do-not-delete");

      // Case 1: Cross-referenced journal for workA (target exists, backup absent) pointing stage_name at foreignStage
      // and lacking valid old_tree/new_tree -> MUST reject with 0 deletions!
      const txDirA = join(parentDir, ".cimedic-patch-tx-workA");
      mkdirSync(txDirA, { recursive: true, mode: 0o700 });
      writeFileSync(
        join(txDirA, "journal.json"),
        JSON.stringify({
          tx_id: "01FOREIGNTX0000000000000000",
          target_name: "workA",
          backup_name: "backup-01FOREIGNTX0000000000000000",
          stage_name: "../.cimedic-patch-stage-01FOREIGNTX0000000000000000",
          phase: "swapping",
        }),
        { mode: 0o600 },
      );

      expect(() =>
        applyFixturePatches(workA, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
        }),
      ).toThrow(/journal|invalid|unsafe/i);
      expect(existsSync(join(foreignStage, "precious.txt")), "foreign stage dir MUST NOT be deleted").toBe(true);

      // Case 2: workA missing, journal inside txDirA points to a backup whose tree hash does NOT match old_tree
      // (and also test a symlinked backup) -> MUST reject with 0 moves and 0 deletes!
      rmSync(txDirA, { recursive: true, force: true });
      rmSync(workA, { recursive: true, force: true });
      mkdirSync(txDirA, { recursive: true, mode: 0o700 });
      const wrongBackup = join(txDirA, "backup-01WRONGTREE0000000000000000");
      mkdirSync(wrongBackup, { recursive: true });
      writeFileSync(join(wrongBackup, "tampered.txt"), "foreign-tree-content");
      writeFileSync(
        join(txDirA, "journal.json"),
        JSON.stringify({
          tx_id: "01WRONGTREE0000000000000000",
          target_name: "workA",
          backup_name: "backup-01WRONGTREE0000000000000000",
          stage_name: "stage-01WRONGTREE0000000000000000",
          old_tree: "a".repeat(40),
          new_tree: "b".repeat(40),
          phase: "swapping",
        }),
        { mode: 0o600 },
      );

      expect(() =>
        applyFixturePatches(workA, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
        }),
      ).toThrow(/tree|mismatch|journal|backup/i);
      expect(existsSync(workA), "tampered backup MUST NOT be moved into workA").toBe(false);
      expect(existsSync(join(wrongBackup, "tampered.txt")), "tampered backup MUST be preserved for inspection").toBe(true);

      // Case 3: Symlinked txDirA -> MUST reject cleanly
      rmSync(txDirA, { recursive: true, force: true });
      symlinkSync(foreignStage, txDirA);
      expect(() =>
        applyFixturePatches(workA, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
        }),
      ).toThrow(/unsafe|symlink|journal/i);
      expect(existsSync(join(foreignStage, "precious.txt"))).toBe(true);

      // Clean up tampered workA artifacts; workB in the exact same parentDir MUST still apply cleanly!
      unlinkSync(txDirA);
      rmSync(foreignStage, { recursive: true, force: true });
      const stepsB = applyFixturePatches(workB, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
      });
      expect(stepsB).toHaveLength(1);
      expect(readdirSync(parentDir)).toEqual(["workB"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A2 #4: post-2nd-rename journal unlink failure + partial backup deletion recovers cleanly on next call without demanding intact old_tree backup", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r10-04-partial-backup-"));
    try {
      const parentDir = join(tmp, "p");
      mkdirSync(parentDir, { recursive: true });
      const workDir = join(parentDir, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workDir, { recursive: true });

      const txDir = join(parentDir, ".cimedic-patch-tx-work");
      let capturedBackupDir = "";
      const applied = applyFixturePatches(workDir, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        unlinkJournalFn: () => {
          // Simulate EIO when unlinking journal after 2nd rename + committed marker!
          const err = new Error("EIO_JOURNAL_UNLINK") as Error & { code: string };
          err.code = "EIO";
          throw err;
        },
        rmBackupFn: (backupDir: string) => {
          capturedBackupDir = backupDir;
          // Simulate PARTIAL backup deletion: delete src/cart.mjs inside backupDir, then fail with EACCES!
          // Now backupDir exists on disk, but its git tree NO LONGER matches old_tree!
          const victim = join(backupDir, "src", "cart.mjs");
          if (existsSync(victim)) {
            chmodSync(join(backupDir, "src"), 0o700);
            unlinkSync(victim);
          }
          const err = new Error("EACCES_PARTIAL_BACKUP_RM") as Error & { code: string };
          err.code = "EACCES";
          throw err;
        },
      } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]);

      expect(applied).toHaveLength(1);
      const committedBytes = snapshotTreeBytes(workDir);
      expect(capturedBackupDir).not.toBe("");
      expect(existsSync(join(txDir, "journal.json")), "journal remains after unlink failure").toBe(true);
      expect(existsSync(capturedBackupDir), "partially-deleted backup remains on disk").toBe(true);
      expect(existsSync(join(capturedBackupDir, "src", "cart.mjs")), "backup is genuinely partial").toBe(false);

      // Next call MUST recognize phase==="committed" + workDir===new_tree, finish deleting the partial
      // backup & txDir without rolling back workDir, and proceed cleanly to base-tree check (tree_mismatch)!
      let nextErr = "";
      try {
        applyFixturePatches(workDir, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
        });
      } catch (err) {
        nextErr = err instanceof Error ? err.message : String(err);
      }
      expect(nextErr).toContain("tree_mismatch");
      expect(nextErr).not.toMatch(/unrecovered|refusing to destroy backup/i);
      expect(snapshotTreeBytes(workDir), "committed target tree must stay intact").toEqual(committedBytes);
      expect(existsSync(txDir), "controlled txDir must be fully retired after committed recovery").toBe(false);
      expect(readdirSync(parentDir)).toEqual(["work"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
