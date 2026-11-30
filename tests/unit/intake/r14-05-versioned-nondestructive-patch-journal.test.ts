// R14-05 / R15-05 Canon TDD regression tests (Auditor 1 #7, Auditor 2 #7: C7-FIX-01 [patch-contract], R51):
// 1. Ambiguous unversioned / v1 `phase: "committed"` without `committed.seal` (cannot distinguish R12 post-commit
//    from R13 pre-seal crash) MUST fail closed leaving `targetDir`, `backupPath`, and `journal.json` completely untouched!
//    And `effectivePhase === "swapping"` with `targetDir === newTree` + verified `backupPath === oldTree` MUST NEVER
//    auto-promote to `committed` — it MUST roll back to verified `oldTree`!
//    Meanwhile `journal_version: 2` `phase: "committed"` WITH valid `committed.seal` cleans backup & preserves `newTree`,
//    and `journal_version: 2` `phase: "committed"` WITHOUT `committed.seal` rolls back to `oldTree`.
// 2. Non-destructive two-slot rollback transition (zero `O_TRUNC` on sole `journal.json`):
//    - `transitionJournalToRollingBack` NEVER opens `journal.json` with `O_TRUNC`; fallback writes to an
//      independent pre-allocated `rolling-back.slot`, so even a truncated/corrupt `rolling-back.slot` leaves
//      `journal.json` 100% parseable and recovery restores `oldTree` cleanly!
// 3. Strict directory `fsync` BEFORE deleting recovery records during rollback & recovery:
//    - If `fsyncDirStrict(canonicalParent)` fails after rollback `renameSync(backupPath, targetDir)`, `journal.json`
//      MUST remain intact on disk and the error MUST propagate so the next recovery call completes durability!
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

describe("R14-05 / R15-05 versioned non-destructive patch journal, strict rollback dir fsync, and fail-closed recovery", () => {
  it("A1 #7 / A2 #7 (R15-05): ambiguous unversioned/v1 committed without seal fails closed preserving target/backup/journal, and swapping NEVER auto-promotes to committed (rolls back to oldTree)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r15-05-patch-recovery-"));
    try {
      // Case 1A: Unversioned (and journal_version: 1) `phase: "committed"` WITHOUT `committed.seal`
      // (ambiguous between R12 post-commit backup-cleanup interruption and R13 pre-seal crash) ->
      // MUST fail closed leaving targetDir, backupPath, and journal.json completely untouched!
      for (const versionMode of ["absent", "v1"] as const) {
        const parentDir = join(tmp, `p-ambig-${versionMode}`);
        mkdirSync(parentDir, { recursive: true });
        const canonicalParent = realpathSync(parentDir);
        const workDir = join(parentDir, "work");
        cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workDir, { recursive: true });
        const baseBytes = snapshotTreeBytes(workDir);
        const txDir = join(parentDir, ".cimedic-patch-tx-work");
        const journalPath = join(txDir, "journal.json");

        // Trigger a commit where backup deletion fails so backupDir + committed journal stay on disk!
        const applied = applyFixturePatches(workDir, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          rmBackupFn: () => {
            throw new Error("EIO_BACKUP_CLEANUP_INTERRUPTED");
          },
        } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]);
        expect(applied).toHaveLength(1);
        const newBytes = snapshotTreeBytes(workDir);
        expect(readFileSync(join(workDir, "src", "cart.mjs"), "utf8")).toContain("Fixed off-by-one bug");
        expect(existsSync(journalPath)).toBe(true);

        // Verify R14+ writes `journal_version: 2`!
        const v2Journal = JSON.parse(readFileSync(journalPath, "utf8")) as Record<string, unknown>;
        expect(v2Journal["journal_version"], "R14+ journals must record journal_version: 2").toBe(2);

        // Construct authentic unversioned/v1 `phase: "committed"` WITHOUT `committed.seal`!
        const ambigJournal = { ...v2Journal };
        if (versionMode === "absent") {
          delete ambigJournal["journal_version"];
        } else {
          ambigJournal["journal_version"] = 1;
        }
        const ambigJournalText = `${JSON.stringify(ambigJournal, null, 2)}\n`;
        writeFileSync(journalPath, ambigJournalText, { mode: 0o600 });
        const sealPath = join(txDir, "committed.seal");
        if (existsSync(sealPath)) rmSync(sealPath, { force: true });
        const slotPath = join(txDir, "rolling-back.slot");
        if (existsSync(slotPath)) rmSync(slotPath, { force: true });
        const backupPath = join(txDir, String(ambigJournal["backup_name"]));
        expect(existsSync(backupPath)).toBe(true);

        // Recovery MUST FAIL CLOSED (NEVER rmSync(backupPath)!) leaving targetDir, backupPath, and journal.json untouched!
        expect(
          () => applyFixturePatches(workDir, [], { repoRoot: getSharedIssuedFixtureRepoRoot() }),
          `ambiguous ${versionMode} unsealed committed journal must fail closed`,
        ).toThrow(/ambiguous|unversioned|committed\.seal|refusing/i);
        expect(snapshotTreeBytes(workDir), "targetDir must remain untouched on ambiguous unsealed journal").toEqual(
          newBytes,
        );
        expect(existsSync(backupPath), "backupPath MUST NEVER be deleted on ambiguous unsealed journal").toBe(true);
        expect(snapshotTreeBytes(backupPath), "backupPath contents must remain intact").toEqual(baseBytes);
        expect(existsSync(journalPath), "journal.json must remain intact on disk").toBe(true);
        expect(readFileSync(journalPath, "utf8")).toBe(ambigJournalText);
        expect(canonicalParent.length).toBeGreaterThan(0);
      }

      // Case 1C: Genuine `journal_version: 2` `phase: "committed"` WITH valid `committed.seal` still preserves
      // `newTree` and cleans `backupPath` + `txDir`!
      {
        const parentSealed = join(tmp, "p-v2-sealed");
        mkdirSync(parentSealed, { recursive: true });
        const workSealed = join(parentSealed, "work");
        cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workSealed, { recursive: true });
        const txDirSealed = join(parentSealed, ".cimedic-patch-tx-work");
        applyFixturePatches(workSealed, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          rmBackupFn: () => {
            throw new Error("EIO_HOLD_BACKUP_FOR_SEALED_TEST");
          },
        } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]);
        const newBytesSealed = snapshotTreeBytes(workSealed);
        expect(existsSync(join(txDirSealed, "committed.seal"))).toBe(true);

        expect(() =>
          applyFixturePatches(workSealed, [], { repoRoot: getSharedIssuedFixtureRepoRoot() }),
        ).toThrow(/invalid patch list/);
        expect(snapshotTreeBytes(workSealed)).toEqual(newBytesSealed);
        expect(existsSync(txDirSealed)).toBe(false);
      }
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1 #7 (R15-05): effectivePhase === 'swapping' with targetDir === newTree and verified backupPath === oldTree NEVER auto-promotes to committed (rolls back to oldTree)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r15-05-swapping-rollback-"));
    try {
      const parentSwap = join(tmp, "p-swapping-no-autopromote");
      mkdirSync(parentSwap, { recursive: true });
      const workSwap = join(parentSwap, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workSwap, { recursive: true });
      const baseBytesSwap = snapshotTreeBytes(workSwap);
      const txDirSwap = join(parentSwap, ".cimedic-patch-tx-work");
      const journalPathSwap = join(txDirSwap, "journal.json");

      // Produce real targetDir=newTree + backupPath=oldTree with matching (dev, ino), then set journal to `swapping`
      // with NO `committed.seal` and NO active `rolling-back.slot`!
      applyFixturePatches(workSwap, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        rmBackupFn: () => {
          throw new Error("EIO_HOLD_BACKUP_FOR_SWAPPING_TEST");
        },
      } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]);
      const jSwap = JSON.parse(readFileSync(journalPathSwap, "utf8")) as Record<string, unknown>;
      writeFileSync(
        journalPathSwap,
        `${JSON.stringify({ ...jSwap, journal_version: 2, phase: "swapping" }, null, 2)}\n`,
        { mode: 0o600 },
      );
      const sealSwap = join(txDirSwap, "committed.seal");
      if (existsSync(sealSwap)) rmSync(sealSwap, { force: true });
      const slotSwap = join(txDirSwap, "rolling-back.slot");
      if (existsSync(slotSwap)) rmSync(slotSwap, { force: true });

      // Recovery MUST roll back workSwap to baseBytesSwap (NEVER auto-promote swapping to committed!)
      expect(() =>
        applyFixturePatches(workSwap, [], { repoRoot: getSharedIssuedFixtureRepoRoot() }),
      ).toThrow(/invalid patch list/);
      expect(
        snapshotTreeBytes(workSwap),
        "effectivePhase === 'swapping' MUST roll back to verified oldTree, NEVER auto-promote to committed",
      ).toEqual(baseBytesSwap);
      expect(existsSync(txDirSwap), "txDir must retire cleanly after rolling back swapping swap").toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1 #7 / A2 #7: transitionJournalToRollingBack NEVER uses O_TRUNC on journal.json; truncated/corrupt rolling-back.slot fallback keeps journal.json intact and restores oldTree", () => {
    // Static guard: NEVER open journal.json with O_TRUNC!
    const src = readFileSync(join(REPO_ROOT, "src/intake/application/apply-patches.ts"), "utf8");
    const fnStart = src.indexOf("function transitionJournalToRollingBack(");
    expect(fnStart).toBeGreaterThan(-1);
    const fnSlice = src.slice(fnStart, fnStart + 1800);
    expect(fnSlice, "transitionJournalToRollingBack must NOT use O_TRUNC on journal.json").not.toMatch(/O_TRUNC/);

    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r14-05-nondestructive-slot-"));
    try {
      const parentDir = join(tmp, "p-slot");
      mkdirSync(parentDir, { recursive: true });
      const workDir = join(parentDir, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workDir, { recursive: true });
      const baseBytes = snapshotTreeBytes(workDir);
      const txDir = join(parentDir, ".cimedic-patch-tx-work");
      const journalPath = join(txDir, "journal.json");
      const slotPath = join(txDir, "rolling-back.slot");

      // Inject persistent ENOSPC on txDir fsync #2+ (forcing atomic rolling_back journal write to fail and fall back
      // to pre-allocated `rolling-back.slot`), AND fail rollback rename #1!
      let txDirSyncs = 0;
      expect(() =>
        applyFixturePatches(workDir, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          fsyncDirFn: (dirPath: string) => {
            if (basename(dirPath) === ".cimedic-patch-tx-work") {
              txDirSyncs += 1;
              if (txDirSyncs >= 2) {
                const err = new Error("ENOSPC_TXDIR_FULL") as Error & { code: string };
                err.code = "ENOSPC";
                throw err;
              }
            }
          },
          rollbackRenameFn: () => {
            throw new Error("EIO_ROLLBACK_RENAME_FAILED");
          },
        } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]),
      ).toThrow(/ENOSPC_TXDIR_FULL/);

      // `journal.json` MUST remain 100% valid parseable JSON, and `rolling-back.slot` MUST exist!
      expect(existsSync(journalPath)).toBe(true);
      expect(existsSync(slotPath), "pre-allocated rolling-back.slot must exist").toBe(true);
      const parsedJournal = JSON.parse(readFileSync(journalPath, "utf8")) as Record<string, unknown>;
      expect(parsedJournal["journal_version"]).toBe(2);

      // Simulate a mid-write crash/short-write corrupting ONLY `rolling-back.slot`!
      writeFileSync(slotPath, '{"partial_short_write', { mode: 0o600 });

      // Recovery MUST NOT throw `corrupt patch recovery journal JSON` — it MUST read intact `journal.json`
      // and restore `workDir` byte-for-byte to `baseBytes`!
      expect(() =>
        applyFixturePatches(workDir, [], { repoRoot: getSharedIssuedFixtureRepoRoot() }),
      ).toThrow(/invalid patch list/);
      expect(snapshotTreeBytes(workDir)).toEqual(baseBytes);
      expect(existsSync(txDir)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A2 #7: fsyncDirStrict(canonicalParent) failure after rollback rename throws while preserving journal.json on disk so retry recovery completes durability", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r14-05-strict-rollback-fsync-"));
    try {
      // Part A: Recovery rollback with parentDir fsync failure -> throws, keeps journal.json on disk, retry succeeds!
      const parentA = join(tmp, "pA");
      mkdirSync(parentA, { recursive: true });
      const canonicalParentA = realpathSync(parentA);
      const workA = join(parentA, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workA, { recursive: true });
      const baseBytesA = snapshotTreeBytes(workA);
      const txDirA = join(parentA, ".cimedic-patch-tx-work");
      const journalPathA = join(txDirA, "journal.json");

      // Leave an interrupted rolling_back transaction on disk
      expect(() =>
        applyFixturePatches(workA, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          writeCommittedJournalFn: () => {
            throw new Error("EIO_PRE_COMMIT");
          },
          rollbackRenameFn: () => {
            throw new Error("EIO_RB_INTERRUPTED");
          },
        } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]),
      ).toThrow(/EIO_PRE_COMMIT/);
      expect(existsSync(journalPathA)).toBe(true);

      // Recovery attempts rollback rename -> then parentDir fsync fails with EIO -> MUST throw AND keep journal.json!
      expect(() =>
        applyFixturePatches(workA, [], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          fsyncDirFn: (dirPath: string) => {
            if (realpathSync(dirPath) === canonicalParentA) {
              const err = new Error("EIO_RECOVERY_PARENT_FSYNC") as Error & { code: string };
              err.code = "EIO";
              throw err;
            }
          },
        } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]),
      ).toThrow(/EIO_RECOVERY_PARENT_FSYNC/);
      expect(
        existsSync(journalPathA),
        "journal.json MUST remain on disk when parentDir fsync fails during recovery rollback",
      ).toBe(true);
      expect(snapshotTreeBytes(workA)).toEqual(baseBytesA);

      // Retry recovery without fsync fault -> completes durability and retires txDir cleanly!
      expect(() =>
        applyFixturePatches(workA, [], { repoRoot: getSharedIssuedFixtureRepoRoot() }),
      ).toThrow(/invalid patch list/);
      expect(snapshotTreeBytes(workA)).toEqual(baseBytesA);
      expect(existsSync(txDirA)).toBe(false);

      // Part B: Inline pre-commit rollback with persistent parentDir fsync failure -> keeps journal.json on disk!
      const parentB = join(tmp, "pB");
      mkdirSync(parentB, { recursive: true });
      const canonicalParentB = realpathSync(parentB);
      const workB = join(parentB, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workB, { recursive: true });
      const baseBytesB = snapshotTreeBytes(workB);
      const txDirB = join(parentB, ".cimedic-patch-tx-work");
      const journalPathB = join(txDirB, "journal.json");

      expect(() =>
        applyFixturePatches(workB, ["fixtures/shop/scenarios/off-by-one/step-1.diff"], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          fsyncDirFn: (dirPath: string) => {
            if (realpathSync(dirPath) === canonicalParentB) {
              const err = new Error("EIO_INLINE_PARENT_FSYNC_PERSISTENT") as Error & { code: string };
              err.code = "EIO";
              throw err;
            }
          },
        } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]),
      ).toThrow(/EIO_INLINE_PARENT_FSYNC_PERSISTENT/);
      expect(snapshotTreeBytes(workB)).toEqual(baseBytesB);
      expect(
        existsSync(journalPathB),
        "journal.json MUST NOT be deleted while inline rollback parentDir fsync failed",
      ).toBe(true);

      // Next clean recovery call completes parentDir fsync and retires txDir!
      expect(() =>
        applyFixturePatches(workB, [], { repoRoot: getSharedIssuedFixtureRepoRoot() }),
      ).toThrow(/invalid patch list/);
      expect(snapshotTreeBytes(workB)).toEqual(baseBytesB);
      expect(existsSync(txDirB)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
