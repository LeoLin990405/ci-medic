// R17-01 Canon TDD regression tests (A1 #3 / A2 #2: C7-FIX-01a [patch-contract], R51):
// 1. Normal post-commit cleanup MUST keep `committed.seal` intact until AFTER `journal.json` is unlinked
//    AND `txDir` is fsynced (`unlink(journal.json)` -> `fsync(txDir)` -> `unlink(committed.seal)` -> `fsync(txDir)`).
//    Faults at `unlink(journal.json)`, post-journal-unlink `fsync(txDir)`, and orphan `committed.seal` (post-journal
//    deletion crash) MUST all allow re-entrant recovery to finish cleanly while preserving `new_tree`.
// 2. Recovery cleanup (both `targetExists && backupExists` committed recovery AND `targetExists && !backupExists`
//    committed recovery) MUST obey the exact same ordering, never deleting `committed.seal` before `journal.json`
//    unlink + `txDir` fsync succeed.
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { applyFixturePatches, removeReadOnlyTree } from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

const REPO_ROOT = resolve(process.cwd());
const PATCH_REL = "fixtures/shop/scenarios/off-by-one/step-1.diff";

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

describe("R17-01 preserve committed.seal until journal.json unlink and txDir fsync complete", () => {
  it("A1 #3 / A2 #2: normal post-commit cleanup retains committed.seal across unlink(journal.json) and fsync(txDir) faults and recovers cleanly", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r17-01-normal-cleanup-"));
    try {
      const issuedRoot = getSharedIssuedFixtureRepoRoot();

      // Case A: `unlink(journal.json)` fails during normal post-commit cleanup.
      const parentA = join(tmp, "case-a");
      mkdirSync(parentA, { recursive: true });
      const workA = join(parentA, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workA, { recursive: true });
      const txDirA = join(parentA, ".cimedic-patch-tx-work");
      const journalA = join(txDirA, "journal.json");
      const sealA = join(txDirA, "committed.seal");

      let sealPresentAtJournalUnlink = false;
      const resA = applyFixturePatches(workA, [PATCH_REL], {
        repoRoot: issuedRoot,
        unlinkJournalFn: (jPath: string) => {
          sealPresentAtJournalUnlink = existsSync(join(dirname(jPath), "committed.seal"));
          const err = new Error("EIO: simulated journal.json unlink failure") as NodeJS.ErrnoException;
          err.code = "EIO";
          throw err;
        },
      });
      expect(resA).toHaveLength(1);
      const newBytesA = snapshotTreeBytes(workA);
      expect(
        sealPresentAtJournalUnlink,
        "committed.seal MUST STILL exist when unlink(journal.json) is invoked",
      ).toBe(true);
      expect(existsSync(journalA), "journal.json still exists after failed unlink").toBe(true);
      expect(
        existsSync(sealA),
        "committed.seal MUST remain on disk when unlink(journal.json) fails",
      ).toBe(true);

      // Re-entrant recovery (calling applyFixturePatches with empty patch list triggers recovery BEFORE patch-list check)
      // MUST validate committed.seal, finish cleanup without throwing recovery wedge error, and preserve `new_tree`!
      expect(() => applyFixturePatches(workA, [], { repoRoot: issuedRoot })).toThrow(
        /invalid patch list: at least one patch is required/,
      );
      expect(existsSync(journalA), "journal.json MUST be removed by re-entrant recovery").toBe(false);
      expect(existsSync(sealA), "committed.seal MUST be removed after journal.json unlink+fsync").toBe(false);
      expect(existsSync(txDirA), "txDir MUST be cleaned up after recovery completes").toBe(false);
      expect(snapshotTreeBytes(workA), "new_tree MUST remain intact").toEqual(newBytesA);

      // Case B: `fsync(txDir)` fails immediately AFTER `unlink(journal.json)` -> `committed.seal` MUST STILL exist
      // at that fsync boundary (so a pre-fsync crash still has seal, and a post-unlink crash has orphan seal cleaned up!).
      const parentB = join(tmp, "case-b");
      mkdirSync(parentB, { recursive: true });
      const workB = join(parentB, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workB, { recursive: true });
      const txDirB = join(parentB, ".cimedic-patch-tx-work");
      const journalB = join(txDirB, "journal.json");
      const sealB = join(txDirB, "committed.seal");

      let sawPostJournalUnlinkTxFsync = false;
      let sealPresentAtPostJournalTxFsync = false;
      const resB = applyFixturePatches(workB, [PATCH_REL], {
        repoRoot: issuedRoot,
        fsyncDirFn: (dirPath: string) => {
          if (
            existsSync(txDirB) &&
            realpathSync(dirPath) === realpathSync(txDirB) &&
            !existsSync(journalB) &&
            !sawPostJournalUnlinkTxFsync
          ) {
            sawPostJournalUnlinkTxFsync = true;
            sealPresentAtPostJournalTxFsync = existsSync(sealB);
            const err = new Error("EIO: simulated post-journal-unlink txDir fsync failure") as NodeJS.ErrnoException;
            err.code = "EIO";
            throw err;
          }
        },
      });
      expect(resB).toHaveLength(1);
      const newBytesB = snapshotTreeBytes(workB);
      expect(sawPostJournalUnlinkTxFsync, "must have fsynced txDir after unlinking journal.json").toBe(true);
      expect(
        sealPresentAtPostJournalTxFsync,
        "committed.seal MUST STILL exist until AFTER post-journal-unlink fsync(txDir) succeeds",
      ).toBe(true);
      expect(existsSync(journalB)).toBe(false);
      expect(existsSync(sealB), "orphan committed.seal remains when post-journal txDir fsync fails").toBe(true);

      // Subsequent run sees orphan committed.seal with no journal.json -> cleans up idempotently & preserves new_tree!
      expect(() => applyFixturePatches(workB, [], { repoRoot: issuedRoot })).toThrow(
        /invalid patch list: at least one patch is required/,
      );
      expect(existsSync(sealB), "orphan committed.seal MUST be cleaned up idempotently").toBe(false);
      expect(existsSync(txDirB), "txDir MUST be cleaned up after orphan seal removal").toBe(false);
      expect(snapshotTreeBytes(workB), "new_tree MUST remain intact after orphan seal cleanup").toEqual(newBytesB);
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 20_000);

  it("A1 #3 / A2 #2: recovery cleanup (both backupExists and !backupExists) preserves committed.seal until journal.json unlink+fsync succeed", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r17-01-recovery-cleanup-"));
    try {
      const issuedRoot = getSharedIssuedFixtureRepoRoot();

      // Case 1: Recovery with `targetExists && backupExists` (interrupted before backup deletion).
      const parent1 = join(tmp, "rec-with-backup");
      mkdirSync(parent1, { recursive: true });
      const work1 = join(parent1, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), work1, { recursive: true });
      const txDir1 = join(parent1, ".cimedic-patch-tx-work");
      const journal1 = join(txDir1, "journal.json");
      const seal1 = join(txDir1, "committed.seal");

      applyFixturePatches(work1, [PATCH_REL], {
        repoRoot: issuedRoot,
        rmBackupFn: () => {
          throw new Error("EIO_STOP_BACKUP_DELETE");
        },
      });
      const newBytes1 = snapshotTreeBytes(work1);
      expect(existsSync(journal1)).toBe(true);
      expect(existsSync(seal1)).toBe(true);

      // Recovery Attempt 1 fails on `unlink(journal.json)`: seal MUST still exist when unlink is called AND after failure!
      let sealPresentInRec1Unlink = false;
      expect(() =>
        applyFixturePatches(work1, [], {
          repoRoot: issuedRoot,
          unlinkJournalFn: (jPath: string) => {
            sealPresentInRec1Unlink = existsSync(join(dirname(jPath), "committed.seal"));
            const err = new Error("EIO: recovery unlink(journal.json) failure") as NodeJS.ErrnoException;
            err.code = "EIO";
            throw err;
          },
        }),
      ).toThrow(/EIO: recovery unlink\(journal\.json\) failure/);
      expect(
        sealPresentInRec1Unlink,
        "recovery cleanup (backupExists) MUST NOT unlink committed.seal before unlink(journal.json)",
      ).toBe(true);
      expect(existsSync(journal1)).toBe(true);
      expect(existsSync(seal1), "committed.seal MUST survive recovery unlink(journal.json) failure").toBe(true);

      // Now we are in `targetExists && !backupExists` with `committed` journal + valid `committed.seal`!
      // Recovery Attempt 2: let `unlink(journal.json)` succeed, then fail `fsync(txDir)` right after -> seal MUST STILL exist!
      let sawRec2PostJournalFsync = false;
      let sealPresentAtRec2Fsync = false;
      expect(() =>
        applyFixturePatches(work1, [], {
          repoRoot: issuedRoot,
          unlinkJournalFn: (jPath: string) => {
            expect(
              existsSync(join(dirname(jPath), "committed.seal")),
              "recovery cleanup (!backupExists) MUST keep committed.seal before unlink(journal.json)",
            ).toBe(true);
            unlinkSync(jPath);
          },
          fsyncDirFn: (dirPath: string) => {
            if (existsSync(txDir1) && realpathSync(dirPath) === realpathSync(txDir1) && !existsSync(journal1)) {
              sawRec2PostJournalFsync = true;
              sealPresentAtRec2Fsync = existsSync(seal1);
              const err = new Error("EIO: recovery post-journal txDir fsync failure") as NodeJS.ErrnoException;
              err.code = "EIO";
              throw err;
            }
          },
        }),
      ).toThrow(/EIO: recovery post-journal txDir fsync failure/);
      expect(sawRec2PostJournalFsync).toBe(true);
      expect(
        sealPresentAtRec2Fsync,
        "recovery cleanup (!backupExists) MUST keep committed.seal until AFTER post-journal fsync(txDir)",
      ).toBe(true);
      expect(existsSync(journal1)).toBe(false);
      expect(existsSync(seal1)).toBe(true);

      // Recovery Attempt 3: clean orphan seal + txDir idempotently, preserving new_tree!
      expect(() => applyFixturePatches(work1, [], { repoRoot: issuedRoot })).toThrow(
        /invalid patch list: at least one patch is required/,
      );
      expect(existsSync(seal1)).toBe(false);
      expect(existsSync(txDir1)).toBe(false);
      expect(snapshotTreeBytes(work1)).toEqual(newBytes1);

      // Case 2: Verify post-seal unlink fsync(txDir) fault also recovers cleanly!
      const parent2 = join(tmp, "rec-post-seal-fsync");
      mkdirSync(parent2, { recursive: true });
      const work2 = join(parent2, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), work2, { recursive: true });
      const txDir2 = join(parent2, ".cimedic-patch-tx-work");
      const journal2 = join(txDir2, "journal.json");
      const seal2 = join(txDir2, "committed.seal");
      applyFixturePatches(work2, [PATCH_REL], {
        repoRoot: issuedRoot,
        rmBackupFn: () => {
          throw new Error("EIO_STOP_BACKUP_DELETE");
        },
      });
      const newBytes2 = snapshotTreeBytes(work2);
      // Remove backup so we enter `!backupExists` recovery directly, then fail the SECOND txDir fsync (after seal unlink).
      const parsed2 = JSON.parse(readFileSync(journal2, "utf8")) as Record<string, unknown>;
      rmSync(join(txDir2, String(parsed2["backup_name"])), { recursive: true, force: true });
      let txFsyncCount = 0;
      expect(() =>
        applyFixturePatches(work2, [], {
          repoRoot: issuedRoot,
          fsyncDirFn: (dirPath: string) => {
            if (existsSync(txDir2) && realpathSync(dirPath) === realpathSync(txDir2)) {
              txFsyncCount += 1;
              if (txFsyncCount === 1) {
                expect(existsSync(journal2), "1st txDir fsync happens after journal unlink").toBe(false);
                expect(existsSync(seal2), "committed.seal MUST still exist at 1st txDir fsync").toBe(true);
              } else if (txFsyncCount === 2) {
                expect(existsSync(seal2), "committed.seal MUST be unlinked before 2nd txDir fsync").toBe(false);
                const err = new Error("EIO: post-seal txDir fsync failure") as NodeJS.ErrnoException;
                err.code = "EIO";
                throw err;
              }
            }
          },
        }),
      ).toThrow(/EIO: post-seal txDir fsync failure/);
      expect(txFsyncCount).toBe(2);
      // Final recovery removes empty txDir cleanly and preserves new_tree!
      expect(() => applyFixturePatches(work2, [], { repoRoot: issuedRoot })).toThrow(
        /invalid patch list: at least one patch is required/,
      );
      expect(existsSync(txDir2)).toBe(false);
      expect(snapshotTreeBytes(work2)).toEqual(newBytes2);
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 20_000);
});
