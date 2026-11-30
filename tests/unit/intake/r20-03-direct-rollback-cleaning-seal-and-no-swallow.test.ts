// R20-03 Canon TDD regression tests (A2 #2 + A1 Imp #2: C7-FIX-01a [patch-contract], R51):
// Direct in-process post-publish rollback MUST route through the EXACT same durable sealed-cleaning
// procedure as journal restart recovery:
// 1. Write & fsync `rollback-cleaning.seal` + parent `txDir` BEFORE recursively deleting `failed-<txId>`.
// 2. Remove `journal.json` + fsync `txDir` ONLY AFTER `failed-<txId>` is confirmed absent (`ENOENT`),
//    removing `rollback-cleaning.seal` only AFTER retired journal persistence.
// 3. If deletion throws or leaves partial entries, NEVER swallow the error or remove `journal.json`.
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
import { join, resolve } from "node:path";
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

function deleteOneLeafFile(dir: string): string | null {
  for (const name of readdirSync(dir).sort()) {
    const abs = join(dir, name);
    const st = lstatSync(abs);
    if (st.isFile()) {
      unlinkSync(abs);
      return abs;
    }
    if (st.isDirectory()) {
      const removed = deleteOneLeafFile(abs);
      if (removed !== null) return removed;
    }
  }
  return null;
}

describe("R20-03 direct post-publish rollback durable cleaning seal and non-swallowed delete errors", () => {
  it("A2 #2 / A1 Imp #2: interrupting direct post-publish rollback mid-deletion of failed-<txId> leaves durable cleaning seal + journal intact, and next recovery finishes cleanup and applies subsequent patch", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r20-03-mid-delete-"));
    try {
      const issuedRoot = getSharedIssuedFixtureRepoRoot();
      const parentDir = join(tmp, "p1");
      mkdirSync(parentDir, { recursive: true });
      const workDir = join(parentDir, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workDir, { recursive: true });
      const baseBytes = snapshotTreeBytes(workDir);
      const txDir = join(parentDir, ".cimedic-patch-tx-work");
      const journalPath = join(txDir, "journal.json");
      const sealPath = join(txDir, "rollback-cleaning.seal");

      const events: string[] = [];
      let capturedFailedDir = "";
      let unlinkJournalCalls = 0;

      let thrownMsg = "";
      try {
        applyFixturePatches(workDir, [PATCH_REL], {
          repoRoot: issuedRoot,
          writeCommittedJournalFn: () => {
            const err = new Error("EIO_SIMULATED_POST_PUBLISH_COMMIT_FAIL") as NodeJS.ErrnoException;
            err.code = "EIO";
            throw err;
          },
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
          rmAbandonedNewTreeFn: (failedPath: string) => {
            capturedFailedDir = failedPath;
            expect(existsSync(sealPath), "rollback-cleaning.seal MUST exist before direct rollback deletes failed-<txId>").toBe(
              true,
            );
            events.push("rm_failed_mid_interrupt");
            // Simulate partial deletion before crash/interruption!
            const removedLeaf = deleteOneLeafFile(failedPath);
            expect(removedLeaf, "failed-<txId> must contain a file to simulate partial deletion").not.toBeNull();
            const err = new Error("EIO_DIRECT_ROLLBACK_MID_DELETE") as NodeJS.ErrnoException;
            err.code = "EIO";
            throw err;
          },
          unlinkJournalFn: (jPath: string) => {
            unlinkJournalCalls += 1;
            unlinkSync(jPath);
          },
        });
      } catch (err) {
        thrownMsg = err instanceof Error ? err.message : String(err);
      }

      expect(thrownMsg).toMatch(/EIO_SIMULATED_POST_PUBLISH_COMMIT_FAIL/);
      expect(thrownMsg, "mid-delete error MUST propagate and NEVER be swallowed").toMatch(/EIO_DIRECT_ROLLBACK_MID_DELETE/);
      expect(events.indexOf("fsync_seal_tmp"), `events=${JSON.stringify(events)}`).toBeGreaterThan(-1);
      expect(events.indexOf("fsync_txdir_with_seal"), `events=${JSON.stringify(events)}`).toBeGreaterThan(
        events.indexOf("fsync_seal_tmp"),
      );
      expect(events.indexOf("rm_failed_mid_interrupt"), `events=${JSON.stringify(events)}`).toBeGreaterThan(
        events.indexOf("fsync_txdir_with_seal"),
      );
      expect(unlinkJournalCalls, "journal MUST NOT be unlinked when failed-<txId> deletion was interrupted").toBe(0);
      expect(existsSync(journalPath), "journal.json MUST stay intact after mid-delete interruption").toBe(true);
      expect(existsSync(sealPath), "rollback-cleaning.seal MUST stay intact after mid-delete interruption").toBe(true);
      expect(capturedFailedDir).not.toBe("");
      expect(existsSync(capturedFailedDir), "partial failed-<txId> remains on disk after interruption").toBe(true);
      expect(snapshotTreeBytes(workDir), "workDir MUST remain restored to byte-exact base_tree").toEqual(baseBytes);

      // Next call MUST see durable cleaning seal, finish deleting partial failed-<txId> + journal + seal cleanly,
      // and apply the subsequent patch without blocking!
      const applied = applyFixturePatches(workDir, [PATCH_REL], { repoRoot: issuedRoot });
      expect(applied).toHaveLength(1);
      expect(existsSync(capturedFailedDir), "partial failed-<txId> MUST be cleaned by recovery").toBe(false);
      expect(existsSync(journalPath), "journal.json MUST be retired after recovery").toBe(false);
      expect(existsSync(sealPath), "rollback-cleaning.seal MUST be removed after journal retirement").toBe(false);
      expect(existsSync(txDir), "txDir MUST be removed cleanly").toBe(false);
      expect(readFileSync(join(workDir, "src", "cart.mjs"), "utf8")).toContain("Fixed off-by-one bug");
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 30_000);

  it("A2 #2 / A1 Imp #2: direct post-publish rollback propagates delete errors AND refuses journal removal when partial entries remain, keeping seal & journal intact", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r20-03-delete-error-"));
    try {
      const issuedRoot = getSharedIssuedFixtureRepoRoot();

      // Case 1: Deletion throws EACCES immediately -> error propagates, journal & seal stay intact!
      const parent1 = join(tmp, "p-err");
      mkdirSync(parent1, { recursive: true });
      const work1 = join(parent1, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), work1, { recursive: true });
      const baseBytes1 = snapshotTreeBytes(work1);
      const txDir1 = join(parent1, ".cimedic-patch-tx-work");
      const journal1 = join(txDir1, "journal.json");
      const seal1 = join(txDir1, "rollback-cleaning.seal");
      let unlinkCalls1 = 0;

      let errMsg1 = "";
      try {
        applyFixturePatches(work1, [PATCH_REL], {
          repoRoot: issuedRoot,
          writeCommittedJournalFn: () => {
            throw new Error("EIO_COMMIT_FAIL_CASE1");
          },
          rmAbandonedNewTreeFn: () => {
            const err = new Error("EACCES_FAILED_TREE_DELETE") as NodeJS.ErrnoException;
            err.code = "EACCES";
            throw err;
          },
          unlinkJournalFn: (jPath: string) => {
            unlinkCalls1 += 1;
            unlinkSync(jPath);
          },
        });
      } catch (err) {
        errMsg1 = err instanceof Error ? err.message : String(err);
      }
      expect(errMsg1).toMatch(/EIO_COMMIT_FAIL_CASE1/);
      expect(errMsg1, "delete error MUST propagate and NEVER be swallowed").toMatch(/EACCES_FAILED_TREE_DELETE/);
      expect(unlinkCalls1, "journal.json MUST NOT be unlinked after delete error").toBe(0);
      expect(existsSync(journal1), "journal.json MUST stay intact").toBe(true);
      expect(existsSync(seal1), "rollback-cleaning.seal MUST stay intact").toBe(true);
      expect(snapshotTreeBytes(work1)).toEqual(baseBytes1);

      // Recovery on next call cleans up cleanly
      expect(() => applyFixturePatches(work1, [], { repoRoot: issuedRoot })).toThrow(/invalid patch list/);
      expect(existsSync(txDir1)).toBe(false);
      expect(snapshotTreeBytes(work1)).toEqual(baseBytes1);

      // Case 2: Deletion returns without throwing yet leaves failed-<txId> present -> MUST throw ENOENT check & keep journal + seal!
      const parent2 = join(tmp, "p-partial-silent");
      mkdirSync(parent2, { recursive: true });
      const work2 = join(parent2, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), work2, { recursive: true });
      const baseBytes2 = snapshotTreeBytes(work2);
      const txDir2 = join(parent2, ".cimedic-patch-tx-work");
      const journal2 = join(txDir2, "journal.json");
      const seal2 = join(txDir2, "rollback-cleaning.seal");
      let unlinkCalls2 = 0;

      let errMsg2 = "";
      try {
        applyFixturePatches(work2, [PATCH_REL], {
          repoRoot: issuedRoot,
          writeCommittedJournalFn: () => {
            throw new Error("EIO_COMMIT_FAIL_CASE2");
          },
          rmAbandonedNewTreeFn: (failedPath: string) => {
            // Silently remove only one leaf and leave failedPath non-absent!
            deleteOneLeafFile(failedPath);
          },
          unlinkJournalFn: (jPath: string) => {
            unlinkCalls2 += 1;
            unlinkSync(jPath);
          },
        });
      } catch (err) {
        errMsg2 = err instanceof Error ? err.message : String(err);
      }
      expect(errMsg2).toMatch(/EIO_COMMIT_FAIL_CASE2/);
      expect(errMsg2, "incomplete deletion MUST fail ENOENT confirmation").toMatch(/failed to confirm abandoned tree ENOENT/);
      expect(unlinkCalls2, "journal.json MUST NOT be unlinked when failed-<txId> still exists").toBe(0);
      expect(existsSync(journal2)).toBe(true);
      expect(existsSync(seal2)).toBe(true);

      // Next call recovers cleanly!
      expect(() => applyFixturePatches(work2, [], { repoRoot: issuedRoot })).toThrow(/invalid patch list/);
      expect(existsSync(txDir2)).toBe(false);
      expect(snapshotTreeBytes(work2)).toEqual(baseBytes2);
    } finally {
      if (existsSync(tmp)) {
        rmSync(tmp, { recursive: true, force: true });
      }
    }
  }, 30_000);

  it("R21-01: successful pre-commit rollback after writeCommittedJournalFn failure retires journal.json via direct unlinkSync only (unlinkJournalFn MUST NOT run)", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r21-01-precommit-rollback-journal-"));
    try {
      const issuedRoot = getSharedIssuedFixtureRepoRoot();
      const parentDir = join(tmp, "p1");
      mkdirSync(parentDir, { recursive: true });
      const workDir = join(parentDir, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workDir, { recursive: true });
      const baseBytes = snapshotTreeBytes(workDir);
      const txDir = join(parentDir, ".cimedic-patch-tx-work");
      const journalPath = join(txDir, "journal.json");
      const sealPath = join(txDir, "rollback-cleaning.seal");
      let unlinkJournalCalls = 0;

      expect(() =>
        applyFixturePatches(workDir, [PATCH_REL], {
          repoRoot: issuedRoot,
          writeCommittedJournalFn: () => {
            const err = new Error("EIO_SIMULATED_PRECOMMIT_COMMIT_FAIL") as NodeJS.ErrnoException;
            err.code = "EIO";
            throw err;
          },
          unlinkJournalFn: () => {
            unlinkJournalCalls += 1;
          },
        }),
      ).toThrow(/EIO_SIMULATED_PRECOMMIT_COMMIT_FAIL/);

      expect(
        unlinkJournalCalls,
        "post-commit unlinkJournalFn seam MUST NOT run during pre-commit rollback journal retirement (R21-01)",
      ).toBe(0);
      expect(existsSync(journalPath), "journal.json MUST be unlinked from disk after successful sealed pre-commit rollback").toBe(
        false,
      );
      expect(existsSync(sealPath), "rollback-cleaning.seal MUST be removed after journal retirement").toBe(false);
      expect(existsSync(txDir), "txDir MUST be removed after successful pre-commit rollback cleanup").toBe(false);
      expect(snapshotTreeBytes(workDir), "workDir MUST roll back byte-for-byte to base_tree").toEqual(baseBytes);
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 30_000);
});
