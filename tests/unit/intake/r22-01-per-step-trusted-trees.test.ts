// R22-01 Canon TDD tests (A1 #2: C7-FIX-01a [patch-contract], R51):
// The public 2-arg applyFixturePatches entry MUST verify EVERY step's produced git tree against the
// issued TRUSTED.lock `trusted_trees[i]` BEFORE publishing/swapping workDir:
// 1. Step-1 patch drift (applies cleanly but produces an unregistered tree) throws `tree_mismatch`
//    and leaves workDir byte-for-byte identical to base_tree.
// 2. Step-2 drift after a valid step 1 throws `tree_mismatch` and leaves workDir byte-for-byte
//    identical to step 1's last verified trusted tree.
import {
  cpSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { applyFixturePatches } from "../../../src/intake/index.js";
import { writeIssuedTrustedLock } from "./issued-fixtures-helper.js";

const REPO_ROOT = resolve(process.cwd());
const STEP_1_REL = "fixtures/shop/scenarios/off-by-one/step-1.diff";
const STEP_2_REL = "fixtures/shop/scenarios/off-by-one/step-2.diff";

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

// Extra new-file hunk appended to the real step-1 diff: still applies cleanly, but the resulting
// tree is NOT the registered trusted_trees[0].
const DRIFT_EXTRA_HUNK = [
  "--- /dev/null",
  "+++ b/src/drift-extra.mjs",
  "@@ -0,0 +1,2 @@",
  "+export const DRIFT_EXTRA = true;",
  "+",
  "",
].join("\n");

// Synthetic step-2 patch (same shape as r7-03): applies cleanly on top of step 1, but the issued
// off-by-one lock registers only ONE trusted tree, so step 2 must fail with `(expected none)`.
const STEP_2_DIFF = [
  "--- a/src/cart.mjs",
  "+++ b/src/cart.mjs",
  "@@ -4,5 +4,6 @@",
  "   for (let i = 0; i < items.length; i += 1) {",
  "     total += items[i].price * items[i].qty;",
  "   }",
  "+  // Unregistered step-2 change",
  "   return total;",
  " }",
  "--- /dev/null",
  "+++ b/src/step2-unregistered.mjs",
  "@@ -0,0 +1,2 @@",
  "+export const STEP_2_UNREGISTERED = true;",
  "+",
  "",
].join("\n");

describe("R22-01 public applyFixturePatches per-step trusted_trees verification before publish", () => {
  it("A1 #2: step-1 patch drift throws tree_mismatch BEFORE publish and preserves workDir byte-for-byte at base_tree", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r22-01-step1-drift-"));
    const prevFixturesRoot = process.env["CIMEDIC_FIXTURES_ROOT"];
    process.env["CIMEDIC_FIXTURES_ROOT"] = join(tmp, "fixtures");
    try {
      const scratchFixtures = join(tmp, "fixtures");
      mkdirSync(scratchFixtures, { recursive: true });
      cpSync(join(REPO_ROOT, "fixtures", "shop"), join(scratchFixtures, "shop"), { recursive: true });
      writeIssuedTrustedLock(scratchFixtures);

      const realStep1 = readFileSync(
        join(REPO_ROOT, "fixtures", "shop", "scenarios", "off-by-one", "step-1.diff"),
        "utf8",
      );
      writeFileSync(
        join(scratchFixtures, "shop", "scenarios", "off-by-one", "step-1.diff"),
        (realStep1.endsWith("\n") ? realStep1 : `${realStep1}\n`) + DRIFT_EXTRA_HUNK,
      );

      const workDir = join(tmp, "work");
      cpSync(join(scratchFixtures, "shop", "base-tree"), workDir, { recursive: true });
      const baseSnapshot = snapshotTreeBytes(workDir);

      expect(() => applyFixturePatches(workDir, [STEP_1_REL])).toThrow(
        /tree_mismatch: step 1 produced untrusted tree [0-9a-f]{40} \(expected [0-9a-f]{40}\)/,
      );
      expect(
        snapshotTreeBytes(workDir),
        "workDir MUST remain byte-for-byte identical to base_tree after step-1 drift",
      ).toEqual(baseSnapshot);
      expect(readdirSync(tmp).sort(), "no leftover staging/backup sibling dirs").toEqual(["fixtures", "work"]);
    } finally {
      if (prevFixturesRoot === undefined) {
        delete process.env["CIMEDIC_FIXTURES_ROOT"];
      } else {
        process.env["CIMEDIC_FIXTURES_ROOT"] = prevFixturesRoot;
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1 #2: step-2 drift after valid step 1 throws tree_mismatch and preserves workDir byte-for-byte at step 1's verified tree", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r22-01-step2-drift-"));
    const prevFixturesRoot = process.env["CIMEDIC_FIXTURES_ROOT"];
    process.env["CIMEDIC_FIXTURES_ROOT"] = join(tmp, "fixtures");
    try {
      const scratchFixtures = join(tmp, "fixtures");
      mkdirSync(scratchFixtures, { recursive: true });
      cpSync(join(REPO_ROOT, "fixtures", "shop"), join(scratchFixtures, "shop"), { recursive: true });
      writeIssuedTrustedLock(scratchFixtures);
      writeFileSync(join(tmp, STEP_2_REL), STEP_2_DIFF);

      // Reference: valid step 1 alone publishes the registered trusted_trees[0].
      const refDir = join(tmp, "ref-step1");
      cpSync(join(scratchFixtures, "shop", "base-tree"), refDir, { recursive: true });
      const refSteps = applyFixturePatches(refDir, [STEP_1_REL]);
      expect(refSteps).toHaveLength(1);
      const expectedStep1 = snapshotTreeBytes(refDir);

      const workDir = join(tmp, "work");
      cpSync(join(scratchFixtures, "shop", "base-tree"), workDir, { recursive: true });

      expect(() => applyFixturePatches(workDir, [STEP_1_REL, STEP_2_REL])).toThrow(
        /tree_mismatch: step 2 produced untrusted tree [0-9a-f]{40} \(expected none\)/,
      );
      expect(
        snapshotTreeBytes(workDir),
        "workDir MUST remain byte-for-byte identical to step 1's last verified trusted tree",
      ).toEqual(expectedStep1);
      expect(readdirSync(tmp).sort(), "no leftover staging/backup sibling dirs").toEqual([
        "fixtures",
        "ref-step1",
        "work",
      ]);
    } finally {
      if (prevFixturesRoot === undefined) {
        delete process.env["CIMEDIC_FIXTURES_ROOT"];
      } else {
        process.env["CIMEDIC_FIXTURES_ROOT"] = prevFixturesRoot;
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});