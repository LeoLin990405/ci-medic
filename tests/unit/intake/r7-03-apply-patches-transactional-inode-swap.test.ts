// R7-03 Canon TDD tests (A1 C4, A2 #3: C7-FIX-01a [patch-contract], R51):
// 1. Hardlink isolation: when a regular file inside `dir` shares an inode (hardlink, nlink > 1) with an
//    external sentinel file, applyFixturePatches MUST build a fresh directory of brand-new inodes and swap
//    atomically so the external sentinel's contents, mode, and inode remain 100% untouched.
// 2. Transactional publish rollback: failure during publish materialization (e.g. byte cap exceeded) OR
//    on the 2nd rename of the directory swap MUST leave `dir` 100% byte-for-byte identical to the last
//    verified step with zero partial writes/deletions and zero leftover staging/backup sibling directories.
import {
  chmodSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { applyFixturePatches } from "../../../src/intake/index.js";
import { applyFixturePatchesForStaticLock } from "../../../src/intake/application/apply-patches.js";
import { getSharedIssuedFixtureRepoRoot, writeIssuedTrustedLock } from "./issued-fixtures-helper.js";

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

const STEP_2_DIFF = [
  "--- a/src/cart.mjs",
  "+++ b/src/cart.mjs",
  "@@ -4,5 +4,6 @@",
  "   for (let i = 0; i < items.length; i += 1) {",
  "     total += items[i].price * items[i].qty;",
  "   }",
  "+  // Step-2 change",
  "   return total;",
  " }",
  "--- /dev/null",
  "+++ b/src/z-large-step2.mjs",
  "@@ -0,0 +1,2 @@",
  `+export const PAYLOAD = "${"X".repeat(2048)}";`,
  "+",
  "",
].join("\n");

describe("R7-03 applyFixturePatches transactional new-inode tree swap and hardlink isolation", () => {
  it("A1 C4 / A2 #3: hardlinked file in dir pointing to an external sentinel leaves external sentinel bytes, mode, and inode 100% untouched", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r7-03-hardlink-"));
    try {
      const workDir = join(tmp, "work");
      cpSync(join(REPO_ROOT, "fixtures", "shop", "base-tree"), workDir, { recursive: true });

      const cartPath = join(workDir, "src", "cart.mjs");
      const originalBytes = readFileSync(cartPath);

      // Replace workDir/src/cart.mjs with a hardlink to an external sentinel file (mode 0o600)!
      const externalSentinel = join(tmp, "external-sentinel.mjs");
      writeFileSync(externalSentinel, originalBytes, { mode: 0o600 });
      chmodSync(externalSentinel, 0o600);
      unlinkSync(cartPath);
      linkSync(externalSentinel, cartPath);

      const sentinelBefore = statSync(externalSentinel);
      expect(sentinelBefore.nlink).toBe(2);

      const steps = applyFixturePatches(
        workDir,
        ["fixtures/shop/scenarios/off-by-one/step-1.diff"],
        { repoRoot: getSharedIssuedFixtureRepoRoot() },
      );
      expect(steps).toHaveLength(1);

      // Patched file in workDir must have the patched contents on a BRAND-NEW inode!
      const patchedStat = statSync(join(workDir, "src", "cart.mjs"));
      expect(readFileSync(join(workDir, "src", "cart.mjs"), "utf8")).toContain("Fixed off-by-one bug");
      expect(patchedStat.ino, "published file must be a fresh inode, never overwritten in place").not.toBe(
        sentinelBefore.ino,
      );

      // External sentinel file MUST remain 100% untouched (original bytes, mode 0o600, same inode)!
      const sentinelAfter = statSync(externalSentinel);
      expect(readFileSync(externalSentinel)).toEqual(originalBytes);
      expect(sentinelAfter.ino).toBe(sentinelBefore.ino);
      expect(sentinelAfter.mode & 0o777).toBe(0o600);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1 C4 / A2 #3: publish-phase failure (byte cap mid-publish AND 2nd-rename swap error) leaves dir 100% identical to verified step 1 with 0 leftover sibling dirs", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r7-03-publish-fail-"));
    try {
      const scratchFixtures = join(tmp, "fixtures");
      mkdirSync(scratchFixtures, { recursive: true });
      cpSync(join(REPO_ROOT, "fixtures", "shop"), join(scratchFixtures, "shop"), { recursive: true });

      const step1Path = "fixtures/shop/scenarios/off-by-one/step-1.diff";
      const step2Path = "fixtures/shop/scenarios/off-by-one/step-2.diff";
      writeFileSync(join(tmp, step2Path), STEP_2_DIFF);

      // R22-01: the public entry verifies every step against trusted_trees, so register the synthetic
      // step-2 tree in the scratch lock (computed via the internal static-lock helper BEFORE issuance).
      const rawLock = JSON.parse(readFileSync(join(REPO_ROOT, "fixtures", "TRUSTED.lock"), "utf8")) as {
        entries: Array<{
          name: string;
          scenarios: Array<{ id: string; base_tree: string; trusted_trees: string[] }>;
        }>;
      };
      const offByOne = rawLock.entries
        .find((e) => e.name === "shop")!
        .scenarios.find((s) => s.id === "off-by-one")!;
      const calcDir = join(tmp, "calc-step2-tree");
      cpSync(join(scratchFixtures, "shop", "base-tree"), calcDir, { recursive: true });
      const calcSteps = applyFixturePatchesForStaticLock(calcDir, [step1Path, step2Path], {
        repoRoot: tmp,
        fixturesRoot: scratchFixtures,
        expectedBaseTree: offByOne.base_tree,
      });
      offByOne.trusted_trees = calcSteps.map((s) => s.tree);
      writeIssuedTrustedLock(scratchFixtures, rawLock);

      // Build reference after step 1
      const refDir = join(tmp, "ref-step1");
      cpSync(join(scratchFixtures, "shop", "base-tree"), refDir, { recursive: true });
      applyFixturePatches(refDir, [step1Path], { repoRoot: tmp, fixturesRoot: scratchFixtures });
      const expectedStep1 = snapshotTreeBytes(refDir);

      // Subcase (a): Publish fails mid-tree on step 2 because z-large-step2.mjs exceeds maxFileBytes (1024)
      // (Notice src/cart.mjs sorts BEFORE src/z-large-step2.mjs, so in-place publish would already have corrupted src/cart.mjs!)
      const parentA = join(tmp, "parent-a");
      mkdirSync(parentA, { recursive: true });
      const workA = join(parentA, "work");
      cpSync(join(scratchFixtures, "shop", "base-tree"), workA, { recursive: true });

      let errA = "";
      try {
        applyFixturePatches(workA, [step1Path, step2Path], {
          repoRoot: tmp,
          fixturesRoot: scratchFixtures,
          maxFileBytes: 1024,
        } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]);
      } catch (err) {
        errA = err instanceof Error ? err.message : String(err);
      }
      expect(errA).not.toBe("");
      expect(snapshotTreeBytes(workA), "workA must remain 100% identical to verified step 1 after mid-publish byte-cap failure").toEqual(
        expectedStep1,
      );
      expect(readdirSync(parentA)).toEqual(["work"]);

      // Subcase (b): Swap fails on the 2nd rename (after moving workB -> backup) -> rollback MUST restore workB!
      const parentB = join(tmp, "parent-b");
      mkdirSync(parentB, { recursive: true });
      const workB = join(parentB, "work");
      cpSync(join(scratchFixtures, "shop", "base-tree"), workB, { recursive: true });

      // Step 1 uses 2 renames (work->backup, stage->work); fail on the 4th rename (step 2's 2nd rename!)
      let renameCount = 0;
      let errB = "";
      try {
        applyFixturePatches(workB, [step1Path, step2Path], {
          repoRoot: tmp,
          fixturesRoot: scratchFixtures,
          renameFn: (oldPath: string, newPath: string) => {
            renameCount += 1;
            if (renameCount === 4) {
              const e = new Error("ENOSPC simulated on publish swap") as Error & { code: string };
              e.code = "ENOSPC";
              throw e;
            }
            renameSync(oldPath, newPath);
          },
        } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]);
      } catch (err) {
        errB = err instanceof Error ? err.message : String(err);
      }
      expect(renameCount, "transactional directory swap must execute renameFn").toBe(4);
      expect(errB).toContain("ENOSPC");
      expect(existsSync(workB), "rollback must restore original workB directory").toBe(true);
      expect(snapshotTreeBytes(workB)).toEqual(expectedStep1);
      expect(readdirSync(parentB)).toEqual(["work"]);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
