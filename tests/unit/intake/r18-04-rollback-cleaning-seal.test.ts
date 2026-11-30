// R18-04 Canon TDD (A1 C3: C7-FIX-01a [patch-contract], R51):
// Before recursively deleting the abandoned failed `new_tree` during rollback recovery, persist
// `rollback-cleaning.seal` binding `(dev, ino)`. Interrupt mid-delete, then re-run recovery: MUST finish
// deleting the bound directory without demanding a full `new_tree` hash match, while preserving restored `base_tree`.
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  unlinkSync,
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
      }
    }
  };
  walk(rootDir, "");
  return out;
}

describe("R18-04 rollback-cleaning.seal binds abandoned new_tree cleanup across interrupt", () => {
  it("A1 C3: partial failed-tree delete + rollback-cleaning.seal allows recovery to finish with base_tree intact", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r18-04-seal-"));
    try {
      const issuedRoot = getSharedIssuedFixtureRepoRoot();
      const parentDir = join(tmp, "p");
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

      let firstCleanup = true;
      expect(() =>
        applyFixturePatches(workDir, [], {
          repoRoot: issuedRoot,
          rmAbandonedNewTreeFn: (failedPath: string, defaultRm: () => void) => {
            if (firstCleanup) {
              firstCleanup = false;
              const children = readdirSync(failedPath);
              for (const c of children.slice(0, Math.max(1, Math.floor(children.length / 2)))) {
                rmSync(join(failedPath, c), { recursive: true, force: true });
              }
              throw new Error("EIO_SIMULATED_MID_FAILED_TREE_DELETE");
            }
            defaultRm();
          },
        }),
      ).toThrow(/EIO_SIMULATED_MID_FAILED_TREE_DELETE/);
      expect(
        existsSync(join(txDir, "rollback-cleaning.seal")),
        "rollback-cleaning.seal MUST exist after partial failed-tree delete",
      ).toBe(true);
      expect(snapshotTreeBytes(workDir)).toEqual(baseBytes);

      expect(() =>
        applyFixturePatches(workDir, [], { repoRoot: issuedRoot }),
      ).toThrow(/invalid patch list: at least one patch is required/);
      expect(existsSync(txDir)).toBe(false);
      expect(snapshotTreeBytes(workDir)).toEqual(baseBytes);
    } finally {
      removeReadOnlyTree(tmp);
    }
  }, 30_000);
});