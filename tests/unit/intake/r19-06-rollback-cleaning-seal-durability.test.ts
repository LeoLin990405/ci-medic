// R19-06 Canon TDD regression tests (A2 Imp #1: C7-FIX-01a [patch-contract], R51):
// 1. `writeRollbackCleaningSeal` MUST fsync the temporary seal file descriptor (`fsyncFileFn`) BEFORE
//    atomic rename + parent directory `fsync`, and strictly BEFORE obsolete tree deletion starts.
//    If `fsyncFileFn` fails on the temp seal, `rollback-cleaning.seal` is NOT published, temp seal is
//    cleaned up, `failedDir` is NOT deleted, and retry recovers cleanly.
// 2. `rollback-cleaning.seal` MUST NOT be removed inside obsolete-tree deletion BEFORE `journal.json`
//    is retired AND `txDir` is fsynced!
// 3. Crash recovery BEFORE journal retirement (`unlink(journal.json)` throws EIO) AND AFTER journal
//    retirement (`fsync(txDir)` throws EIO leaving orphan `rollback-cleaning.seal` with ENOENT journal)
//    both recover cleanly and remove `txDir` while preserving restored `base_tree`.
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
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
      }
    }
  };
  walk(rootDir, "");
  return out;
}

function seedRollingBackFailedTree(parentDir: string, issuedRoot: string) {
  mkdirSync(parentDir, { recursive: true });
  const workDir = join(parentDir, "work");
  cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workDir, { recursive: true });
  const baseBytes = snapshotTreeBytes(workDir);
  const txDir = join(parentDir, ".cimedic-patch-tx-work");
  const journalPath = join(txDir, "journal.json");

  expect(() =>
    applyFixturePatches(workDir, [PATCH_REL], {
      repoRoot: issuedRoot,
      writeCommittedJournalFn: () => {
        throw new Error("EIO_SIMULATED_COMMIT_CRASH");
      },
      rollbackRenameFn: () => {
        throw new Error("EIO_ROLLBACK_INTERRUPTED");
      },
    }),
  ).toThrow(/EIO_SIMULATED_COMMIT_CRASH/);

  const journal = JSON.parse(readFileSync(journalPath, "utf8")) as Record<string, unknown>;
  expect(journal["phase"]).toBe("rolling_back");
  const failedDir = join(txDir, `failed-${String(journal["tx_id"])}`);
  return { workDir, baseBytes, txDir, journalPath, failedDir };
}

describe("R19-06 rollback-cleaning.seal file fsync durability and post-retirement removal", () => {
  it("A2 Imp #1: fsyncs temp rollback-cleaning.seal fd BEFORE rename and obsolete-tree deletion, aborting cleanly on seal fsync EIO", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r19-06-seal-fsync-"));
    try {
      const issuedRoot = getSharedIssuedFixtureRepoRoot();
      const { workDir, baseBytes, txDir, failedDir } = seedRollingBackFailedTree(join(tmp, "p1"), issuedRoot);
      const sealPath = join(txDir, "rollback-cleaning.seal");

      // Attempt 1: Inject EIO on temp seal file fsync -> seal must NOT be published, temp must be cleaned, failedDir NOT deleted!
      let sawSealTmpFsyncFail = false;
      let rmCalledOnFail = false;
      expect(() =>
        applyFixturePatches(workDir, [], {
          repoRoot: issuedRoot,
          fsyncFileFn: (_fd: number, filePath: string) => {
            if (filePath.includes("rollback-cleaning.seal.tmp-")) {
              sawSealTmpFsyncFail = true;
              const err = new Error("EIO_SIMULATED_SEAL_FSYNC") as NodeJS.ErrnoException;
              err.code = "EIO";
              throw err;
            }
          },
          rmAbandonedNewTreeFn: (_failedPath: string, defaultRm: () => void) => {
            rmCalledOnFail = true;
            defaultRm();
          },
        }),
      ).toThrow(/EIO_SIMULATED_SEAL_FSYNC/);
      expect(sawSealTmpFsyncFail, "writeRollbackCleaningSeal MUST call fsyncFileFn on temp seal fd").toBe(true);
      expect(rmCalledOnFail, "obsolete tree deletion MUST NOT run when seal fsync fails").toBe(false);
      expect(existsSync(sealPath), "seal must not be published after failed temp fsync").toBe(false);
      expect(readdirSync(txDir).filter((n) => n.startsWith("rollback-cleaning.seal.tmp-"))).toEqual([]);
      expect(existsSync(failedDir), "failedDir must remain intact until seal is durable").toBe(true);

      // Attempt 2: Observe strict ordering: fsync(seal.tmp) -> fsyncDir(txDir) -> rmAbandonedNewTree -> ...
      const events: string[] = [];
      expect(() =>
        applyFixturePatches(workDir, [], {
          repoRoot: issuedRoot,
          fsyncFileFn: (_fd: number, filePath: string) => {
            if (filePath.includes("rollback-cleaning.seal.tmp-")) {
              expect(existsSync(sealPath), "seal temp fsync must happen BEFORE rename to sealPath").toBe(false);
              events.push("fsync_seal_tmp");
            }
          },
          fsyncDirFn: (dirPath: string) => {
            if (existsSync(txDir) && realpathSync(dirPath) === realpathSync(txDir) && existsSync(sealPath)) {
              events.push("fsync_txdir_with_seal");
            }
          },
          rmAbandonedNewTreeFn: (_failedPath: string, defaultRm: () => void) => {
            expect(existsSync(sealPath), "seal must exist before obsolete tree deletion").toBe(true);
            events.push("rm_failed_tree");
            defaultRm();
          },
        }),
      ).toThrow(/invalid patch list: at least one patch is required/);

      const idxFsyncFile = events.indexOf("fsync_seal_tmp");
      const idxFsyncDir = events.indexOf("fsync_txdir_with_seal");
      const idxRm = events.indexOf("rm_failed_tree");
      expect(idxFsyncFile, `events=${JSON.stringify(events)}`).toBeGreaterThan(-1);
      expect(idxFsyncDir, `events=${JSON.stringify(events)}`).toBeGreaterThan(idxFsyncFile);
      expect(idxRm, `events=${JSON.stringify(events)}`).toBeGreaterThan(idxFsyncDir);
      expect(existsSync(txDir)).toBe(false);
      expect(snapshotTreeBytes(workDir)).toEqual(baseBytes);
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 30_000);

  it("A2 Imp #1: keeps rollback-cleaning.seal until AFTER obsolete tree deletion AND retired journal persistence, recovering cleanly from crashes before and after journal retirement", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r19-06-seal-retire-"));
    try {
      const issuedRoot = getSharedIssuedFixtureRepoRoot();
      const { workDir, baseBytes, txDir, journalPath, failedDir } = seedRollingBackFailedTree(join(tmp, "p2"), issuedRoot);
      const sealPath = join(txDir, "rollback-cleaning.seal");

      // Crash 1: BEFORE journal retirement (`unlink(journal.json)` throws EIO AFTER `failedDir` is deleted!)
      // -> `rollback-cleaning.seal` MUST STILL EXIST at `unlinkJournalFn` AND remain on disk after the failure!
      let sealPresentAtJournalUnlink = false;
      let failedAbsentAtJournalUnlink = false;
      expect(() =>
        applyFixturePatches(workDir, [], {
          repoRoot: issuedRoot,
          unlinkJournalFn: (jPath: string) => {
            sealPresentAtJournalUnlink = existsSync(join(dirname(jPath), "rollback-cleaning.seal"));
            failedAbsentAtJournalUnlink = !existsSync(failedDir);
            const err = new Error("EIO_BEFORE_JOURNAL_RETIRE") as NodeJS.ErrnoException;
            err.code = "EIO";
            throw err;
          },
        }),
      ).toThrow(/EIO_BEFORE_JOURNAL_RETIRE/);
      expect(failedAbsentAtJournalUnlink, "obsolete tree must be deleted before journal retirement").toBe(true);
      expect(
        sealPresentAtJournalUnlink,
        "rollback-cleaning.seal MUST STILL EXIST when journal.json unlink is invoked",
      ).toBe(true);
      expect(existsSync(journalPath)).toBe(true);
      expect(existsSync(sealPath), "rollback-cleaning.seal MUST remain on disk when journal retirement fails").toBe(true);

      // Crash 2: AFTER journal retirement (`unlink(journal.json)` succeeds, post-journal `fsync(txDir)` throws EIO!)
      // -> `rollback-cleaning.seal` MUST STILL EXIST at post-journal `fsync(txDir)` and remain as orphan seal!
      let sawPostJournalTxFsync = false;
      let sealPresentAtPostJournalTxFsync = false;
      expect(() =>
        applyFixturePatches(workDir, [], {
          repoRoot: issuedRoot,
          unlinkJournalFn: (jPath: string) => {
            expect(
              existsSync(join(dirname(jPath), "rollback-cleaning.seal")),
              "rollback-cleaning.seal MUST still exist before journal.json unlink on retry",
            ).toBe(true);
            unlinkSync(jPath);
          },
          fsyncDirFn: (dirPath: string) => {
            if (existsSync(txDir) && realpathSync(dirPath) === realpathSync(txDir) && !existsSync(journalPath)) {
              sawPostJournalTxFsync = true;
              sealPresentAtPostJournalTxFsync = existsSync(sealPath);
              const err = new Error("EIO_AFTER_JOURNAL_RETIRE_BEFORE_SEAL_UNLINK") as NodeJS.ErrnoException;
              err.code = "EIO";
              throw err;
            }
          },
        }),
      ).toThrow(/EIO_AFTER_JOURNAL_RETIRE_BEFORE_SEAL_UNLINK/);
      expect(sawPostJournalTxFsync, "must fsync txDir after unlinking journal.json").toBe(true);
      expect(
        sealPresentAtPostJournalTxFsync,
        "rollback-cleaning.seal MUST STILL EXIST until AFTER post-journal-unlink fsync(txDir)",
      ).toBe(true);
      expect(existsSync(journalPath)).toBe(false);
      expect(existsSync(sealPath), "orphan rollback-cleaning.seal remains after post-journal crash").toBe(true);

      // Final recovery: orphan `rollback-cleaning.seal` with absent `journal.json` cleans up idempotently!
      expect(() => applyFixturePatches(workDir, [], { repoRoot: issuedRoot })).toThrow(
        /invalid patch list: at least one patch is required/,
      );
      expect(existsSync(sealPath), "orphan rollback-cleaning.seal MUST be cleaned up").toBe(false);
      expect(existsSync(txDir), "txDir MUST be removed after orphan seal cleanup").toBe(false);
      expect(snapshotTreeBytes(workDir), "restored base_tree MUST remain byte-for-byte intact").toEqual(baseBytes);
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 30_000);
});
