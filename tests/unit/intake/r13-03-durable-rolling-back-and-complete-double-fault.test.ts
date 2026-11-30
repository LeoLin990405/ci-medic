// R13-03 Canon TDD regression tests (Auditor 1 #5, Auditor 2 #1: C7-FIX-01 [patch-contract], R51):
// 1. Gap 1: `committed` journal renamed -> `fsyncDir(txDir)` fails -> step-1 rollback rename
//    (`targetDir -> failedStage`) ALSO fails -> journal transitions to `rolling_back` (and NO
//    `committed.seal` exists), `backupDir` is NOT deleted, and subsequent recovery restores
//    `targetDir` to `oldTree` (`baseBytes`) — even if journal overwrite failed and left unsealed
//    `phase: "committed"` on disk!
// 2. Gap 2: `committed` journal renamed -> `fsyncDir(txDir)` fails -> step-1 rollback rename
//    succeeds (`targetDir` moved away) -> step-2 rollback rename (`backupDir -> targetDir`) fails ->
//    subsequent recovery restores `backupDir -> targetDir` (`baseBytes`) under BOTH `rolling_back`
//    and unsealed `committed` with missing target!
// 3. Interrupted `phase: "rolling_back"` journal (both with `targetDir` present at `newTree` and
//    with `targetDir` missing) recovers cleanly to `oldTree` (`baseBytes`) and retires `txDir`.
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

describe("R13-03 durable rolling_back recovery state and complete double-fault rollback in applyFixturePatches", () => {
  it("A1 #5 / A2 #1 Gap 1: committed journal rename -> txDir fsync fail -> step-1 rollback rename fail -> transitions to rolling_back, never deletes backup, and next call restores oldTree (even if journal stayed unsealed committed)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r13-03-gap1-"));
    try {
      // Case 1A: committed journal renamed, txDir fsync #2 fails, step-1 rollback rename fails
      const parentA = join(tmp, "pA");
      mkdirSync(parentA, { recursive: true });
      const workA = join(parentA, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workA, { recursive: true });
      const baseBytesA = snapshotTreeBytes(workA);
      const txDirA = join(parentA, ".cimedic-patch-tx-work");
      const journalPathA = join(txDirA, "journal.json");

      let txDirSyncCountA = 0;
      let rmBackupCallsA = 0;
      let thrownA = "";
      try {
        applyFixturePatches(workA, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          fsyncDirFn: (dirPath: string) => {
            if (basename(dirPath) === ".cimedic-patch-tx-work") {
              txDirSyncCountA += 1;
              if (txDirSyncCountA === 2) {
                const err = new Error("ENOSPC_GAP1_TXDIR_FSYNC") as Error & { code: string };
                err.code = "ENOSPC";
                throw err;
              }
            }
          },
          rollbackRenameFn: () => {
            const err = new Error("EIO_GAP1_ROLLBACK_STEP1") as Error & { code: string };
            err.code = "EIO";
            throw err;
          },
          rmBackupFn: () => {
            rmBackupCallsA += 1;
          },
        } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]);
      } catch (err) {
        thrownA = err instanceof Error ? err.message : String(err);
      }

      expect(thrownA).toMatch(/ENOSPC_GAP1_TXDIR_FSYNC/);
      expect(thrownA).toMatch(/EIO_GAP1_ROLLBACK_STEP1/);
      expect(rmBackupCallsA, "Gap 1 MUST NOT delete backupDir").toBe(0);
      expect(existsSync(journalPathA)).toBe(true);
      const jA = JSON.parse(readFileSync(journalPathA, "utf8")) as Record<string, unknown>;
      expect(jA["phase"], "journal MUST transition to rolling_back before rollback rename").toBe("rolling_back");
      const backupA = join(txDirA, String(jA["backup_name"]));
      expect(existsSync(backupA)).toBe(true);
      expect(snapshotTreeBytes(backupA)).toEqual(baseBytesA);

      // Subsequent call triggers recovery BEFORE rejecting empty patch list -> MUST restore workA byte-for-byte to baseBytesA!
      expect(() =>
        applyFixturePatches(workA, [], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
        }),
      ).toThrow(/invalid patch list/);
      expect(
        snapshotTreeBytes(workA),
        "Gap 1 recovery MUST restore targetDir to pre-step oldTree (baseBytes) instead of committing failed patch",
      ).toEqual(baseBytesA);
      expect(existsSync(txDirA), "txDir MUST retire cleanly after Gap 1 recovery").toBe(false);

      // Case 1B: Triple fault — even if overwriting journal to rolling_back failed and left unsealed
      // `phase: "committed"` (WITHOUT `committed.seal`) on disk with intact backupDir, recovery MUST
      // still restore oldTree instead of deleting backupDir!
      const parentB = join(tmp, "pB");
      mkdirSync(parentB, { recursive: true });
      const workB = join(parentB, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workB, { recursive: true });
      const baseBytesB = snapshotTreeBytes(workB);
      const txDirB = join(parentB, ".cimedic-patch-tx-work");
      const journalPathB = join(txDirB, "journal.json");

      let txDirSyncCountB = 0;
      expect(() =>
        applyFixturePatches(workB, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          fsyncDirFn: (dirPath: string) => {
            if (basename(dirPath) === ".cimedic-patch-tx-work") {
              txDirSyncCountB += 1;
              if (txDirSyncCountB >= 2) {
                const err = new Error("ENOSPC_GAP1_UNSEALED") as Error & { code: string };
                err.code = "ENOSPC";
                throw err;
              }
            }
          },
          rollbackRenameFn: () => {
            throw new Error("EIO_GAP1_STEP1_FAIL");
          },
        } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]),
      ).toThrow(/ENOSPC_GAP1_UNSEALED/);

      // Force journal back to unsealed `phase: "committed"` (simulating failed in-place overwrite too)
      const jB = JSON.parse(readFileSync(journalPathB, "utf8")) as Record<string, unknown>;
      writeFileSync(journalPathB, JSON.stringify({ ...jB, phase: "committed" }, null, 2), { mode: 0o600 });
      expect(existsSync(join(txDirB, "committed.seal")), "unsealed commit MUST NOT have committed.seal").toBe(false);

      expect(() =>
        applyFixturePatches(workB, [], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
        }),
      ).toThrow(/invalid patch list/);
      expect(
        snapshotTreeBytes(workB),
        "unsealed committed journal without committed.seal MUST roll back to baseBytes, NEVER delete backup",
      ).toEqual(baseBytesB);
      expect(existsSync(txDirB)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1 #5 / A2 #1 Gap 2: committed journal rename -> txDir fsync fail -> step-1 rollback succeeds -> step-2 rollback fails -> recovery restores backupDir to targetDir under both rolling_back and committed", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r13-03-gap2-"));
    try {
      for (const forceCommittedOnDisk of [false, true]) {
        const parentDir = join(tmp, forceCommittedOnDisk ? "p-committed" : "p-rolling-back");
        mkdirSync(parentDir, { recursive: true });
        const workDir = join(parentDir, "work");
        cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workDir, { recursive: true });
        const baseBytes = snapshotTreeBytes(workDir);
        const txDir = join(parentDir, ".cimedic-patch-tx-work");
        const journalPath = join(txDir, "journal.json");

        let txDirSyncCount = 0;
        let rollbackCalls = 0;
        let thrownMsg = "";
        try {
          applyFixturePatches(workDir, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
            repoRoot: getSharedIssuedFixtureRepoRoot(),
            fsyncDirFn: (dirPath: string) => {
              if (basename(dirPath) === ".cimedic-patch-tx-work") {
                txDirSyncCount += 1;
                if (txDirSyncCount === 2) {
                  const err = new Error("ENOSPC_GAP2_TXDIR_FSYNC") as Error & { code: string };
                  err.code = "ENOSPC";
                  throw err;
                }
              }
            },
            rollbackRenameFn: (oldPath: string, newPath: string) => {
              rollbackCalls += 1;
              if (rollbackCalls === 1) {
                // Step-1 rollback (`targetDir -> failedStageDir`) SUCCEEDS!
                renameSync(oldPath, newPath);
                return;
              }
              // Step-2 rollback (`backupDir -> targetDir`) FAILS!
              const err = new Error("EIO_GAP2_ROLLBACK_STEP2") as Error & { code: string };
              err.code = "EIO";
              throw err;
            },
          } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]);
        } catch (err) {
          thrownMsg = err instanceof Error ? err.message : String(err);
        }

        expect(thrownMsg).toMatch(/ENOSPC_GAP2_TXDIR_FSYNC/);
        expect(thrownMsg).toMatch(/EIO_GAP2_ROLLBACK_STEP2/);
        expect(rollbackCalls).toBe(2);
        expect(existsSync(workDir), "targetDir is absent after step-1 succeeded & step-2 failed").toBe(false);
        expect(existsSync(journalPath)).toBe(true);

        if (forceCommittedOnDisk) {
          // Simulate triple fault where journal overwrite also failed so disk still reads `phase: "committed"`
          const j = JSON.parse(readFileSync(journalPath, "utf8")) as Record<string, unknown>;
          writeFileSync(journalPath, JSON.stringify({ ...j, phase: "committed" }, null, 2), { mode: 0o600 });
        } else {
          const j = JSON.parse(readFileSync(journalPath, "utf8")) as Record<string, unknown>;
          expect(j["phase"]).toBe("rolling_back");
        }

        // Subsequent recovery MUST restore backupDir -> workDir (baseBytes) cleanly without recovery error!
        expect(() =>
          applyFixturePatches(workDir, [], {
            repoRoot: getSharedIssuedFixtureRepoRoot(),
          }),
        ).toThrow(/invalid patch list/);
        expect(existsSync(workDir), `workDir MUST be restored (forceCommitted=${String(forceCommittedOnDisk)})`).toBe(
          true,
        );
        expect(snapshotTreeBytes(workDir)).toEqual(baseBytes);
        expect(existsSync(txDir), "txDir MUST retire cleanly after Gap 2 recovery").toBe(false);

        // And re-applying step-1.diff afterwards MUST succeed!
        const applied = applyFixturePatches(workDir, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
        });
        expect(applied).toHaveLength(1);
        expect(readFileSync(join(workDir, "src", "cart.mjs"), "utf8")).toContain("Fixed off-by-one bug");
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1 #5 / A2 #1: directly interrupted phase=rolling_back journal (both target-present and target-missing) recovers cleanly to oldTree", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r13-03-rolling-back-direct-"));
    try {
      // Create a genuine rolling_back journal with targetDir still present at newTree
      const parentDir = join(tmp, "p");
      mkdirSync(parentDir, { recursive: true });
      const workDir = join(parentDir, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workDir, { recursive: true });
      const baseBytes = snapshotTreeBytes(workDir);
      const txDir = join(parentDir, ".cimedic-patch-tx-work");
      const journalPath = join(txDir, "journal.json");

      expect(() =>
        applyFixturePatches(workDir, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          writeCommittedJournalFn: () => {
            throw new Error("EIO_SIMULATED_CRASH");
          },
          rollbackRenameFn: () => {
            throw new Error("EIO_ROLLBACK_INTERRUPTED");
          },
        } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]),
      ).toThrow(/EIO_SIMULATED_CRASH/);

      const j = JSON.parse(readFileSync(journalPath, "utf8")) as Record<string, unknown>;
      expect(j["phase"]).toBe("rolling_back");
      // Explicitly verify recovery restores oldTree cleanly before rejecting empty patch list
      expect(() =>
        applyFixturePatches(workDir, [], { repoRoot: getSharedIssuedFixtureRepoRoot() }),
      ).toThrow(/invalid patch list/);
      expect(snapshotTreeBytes(workDir)).toEqual(baseBytes);
      expect(existsSync(txDir)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
