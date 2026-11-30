// R16-04 Canon TDD regression tests (A1 #4 / A2 #6: C7-FIX-01 [patch-contract], R51):
// 1. When `phase === "swapping"` and `backupPath` is missing while `targetDir === new_tree` (no `committed.seal`),
//    recovery MUST fail closed preserving BOTH `targetDir` and `journal.json` (NEVER accept unsealed `new_tree`
//    as committed or unlink `journal.json`).
// 2. When rolling back an unsealed v2 `committed` (or `swapping`) journal, recovery MUST persist and fsync
//    explicit `phase: "rolling_back"` intent (with `old_tree` and `new_tree`) in `journal.json` BEFORE moving
//    directories, so if `fsync(canonicalParent)` fails after restoring `old_tree -> targetDir`, a subsequent
//    re-entrant recovery recognizes `targetDir === old_tree`, fsyncs `canonicalParent`, and finalizes cleanly!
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
      } else {
        out[rel] = "<SPECIAL>";
      }
    }
  };
  walk(rootDir, "");
  return out;
}

describe("R16-04 crash-safe re-entrant patch journal recovery", () => {
  it("A1 #4 / A2 #6: phase === 'swapping' with missing backup and targetDir === new_tree fails closed preserving BOTH targetDir and journal.json", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r16-04-swapping-nobackup-"));
    try {
      const parentDir = join(tmp, "p-swap-nobackup");
      mkdirSync(parentDir, { recursive: true });
      const workDir = join(parentDir, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workDir, { recursive: true });
      const txDir = join(parentDir, ".cimedic-patch-tx-work");
      const journalPath = join(txDir, "journal.json");

      // Produce a real v2 journal + `newTree` in `workDir` + `backupDir`
      const applied = applyFixturePatches(workDir, [PATCH_REL], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        rmBackupFn: () => {
          throw new Error("EIO_STOP_BEFORE_BACKUP_DELETE");
        },
      } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]);
      expect(applied).toHaveLength(1);
      const newBytes = snapshotTreeBytes(workDir);
      const v2Journal = JSON.parse(readFileSync(journalPath, "utf8")) as Record<string, unknown>;

      // Construct `phase: "swapping"`, NO `committed.seal`, NO `rolling-back.slot`, and MISSING `backupPath`!
      const swapJournal = { ...v2Journal, phase: "swapping" };
      writeFileSync(journalPath, `${JSON.stringify(swapJournal, null, 2)}\n`, { mode: 0o600 });
      const sealPath = join(txDir, "committed.seal");
      if (existsSync(sealPath)) rmSync(sealPath, { force: true });
      const slotPath = join(txDir, "rolling-back.slot");
      if (existsSync(slotPath)) rmSync(slotPath, { force: true });
      const backupPath = join(txDir, String(v2Journal["backup_name"]));
      rmSync(backupPath, { recursive: true, force: true });
      expect(existsSync(backupPath)).toBe(false);

      // Recovery MUST fail closed (NOT accept unsealed newTree and NOT unlink journal.json)!
      expect(
        () => applyFixturePatches(workDir, [], { repoRoot: getSharedIssuedFixtureRepoRoot() }),
        "swapping with missing backup and targetDir === new_tree MUST fail closed",
      ).toThrow(/swapping|unsealed|backup|refusing|mismatch/i);
      expect(existsSync(journalPath), "journal.json MUST remain intact on disk").toBe(true);
      expect(snapshotTreeBytes(workDir), "targetDir MUST remain intact on disk").toEqual(newBytes);
    } finally {
      removeReadOnlyTree(tmp);
    }
  });

  it("A2 #6: rolling back unsealed v2 committed journal persists rolling_back intent before rename so parent-dir fsync failure mid-rollback recovers cleanly on retry", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r16-04-reentrant-rollback-"));
    try {
      const parentDir = join(tmp, "p-reentrant");
      mkdirSync(parentDir, { recursive: true });
      const canonicalParent = realpathSync(parentDir);
      const workDir = join(parentDir, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workDir, { recursive: true });
      const baseBytes = snapshotTreeBytes(workDir);
      const txDir = join(parentDir, ".cimedic-patch-tx-work");
      const journalPath = join(txDir, "journal.json");

      // Produce a real v2 journal + `newTree` in `workDir` + verified `oldTree` in `backupPath`
      const applied = applyFixturePatches(workDir, [PATCH_REL], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        rmBackupFn: () => {
          throw new Error("EIO_STOP_BEFORE_BACKUP_DELETE");
        },
      } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]);
      expect(applied).toHaveLength(1);
      const v2Journal = JSON.parse(readFileSync(journalPath, "utf8")) as Record<string, unknown>;
      const oldTree = String(v2Journal["old_tree"]);
      const newTree = String(v2Journal["new_tree"]);
      const backupPath = join(txDir, String(v2Journal["backup_name"]));
      expect(existsSync(backupPath)).toBe(true);

      // Remove `committed.seal` & `rolling-back.slot` -> unsealed v2 `phase: "committed"`!
      const sealPath = join(txDir, "committed.seal");
      if (existsSync(sealPath)) rmSync(sealPath, { force: true });
      const slotPath = join(txDir, "rolling-back.slot");
      if (existsSync(slotPath)) rmSync(slotPath, { force: true });

      // Attempt 1: Fail `fsyncDir(canonicalParent)` right AFTER `backupPath -> workDir` rename completes!
      let parentSyncFailed = false;
      expect(() =>
        applyFixturePatches(workDir, [PATCH_REL], {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          fsyncDirFn: (dirPath: string) => {
            if (realpathSync(dirPath) === canonicalParent && !existsSync(backupPath)) {
              parentSyncFailed = true;
              const err = new Error("EIO: simulated parent dir fsync failure mid-rollback") as NodeJS.ErrnoException;
              err.code = "EIO";
              throw err;
            }
          },
        } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]),
      ).toThrow(/EIO/);
      expect(parentSyncFailed, "must have reached post-rename parent dir fsync").toBe(true);

      // After Attempt 1 failed at parent fsync:
      // - `workDir` holds `oldTree`, `backupPath` is gone
      // - `journal.json` MUST STILL exist AND have persisted `phase: "rolling_back"` + `old_tree`/`new_tree` BEFORE rename!
      expect(existsSync(backupPath)).toBe(false);
      expect(existsSync(journalPath), "journal.json MUST be retained when parent fsync fails").toBe(true);
      const midJournal = JSON.parse(readFileSync(journalPath, "utf8")) as Record<string, unknown>;
      expect(
        midJournal["phase"],
        `journal.json MUST persist phase='rolling_back' BEFORE renaming directories; got=${JSON.stringify(midJournal)}`,
      ).toBe("rolling_back");
      expect(midJournal["old_tree"]).toBe(oldTree);
      expect(midJournal["new_tree"]).toBe(newTree);
      expect(snapshotTreeBytes(workDir)).toEqual(baseBytes);

      // Attempt 2: Re-entrant recovery with healthy `fsyncDirFn` MUST recognize `workDir === oldTree`,
      // fsync `canonicalParent`, clean up `journal.json`, and apply `[PATCH_REL]` cleanly!
      const syncedOnRetry: string[] = [];
      const retryRes = applyFixturePatches(workDir, [PATCH_REL], {
        repoRoot: getSharedIssuedFixtureRepoRoot(),
        fsyncDirFn: (dirPath: string) => {
          syncedOnRetry.push(realpathSync(dirPath));
        },
      } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]);
      expect(retryRes).toHaveLength(1);
      expect(syncedOnRetry.includes(canonicalParent), "re-entrant recovery MUST fsync canonicalParent").toBe(true);
      expect(existsSync(journalPath), "journal.json MUST be cleaned up after re-entrant recovery finishes").toBe(false);
      expect(readFileSync(join(workDir, "src", "cart.mjs"), "utf8")).toContain("Fixed off-by-one bug");
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 60_000);
});
