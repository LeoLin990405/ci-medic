// R8-05 Canon TDD tests (A1 C4, A2 Imp #2: C7-FIX-01, R51, C1-CON-15a [schema], H-18 R48):
// 1. Public `ApplyFixturePatchesOptions` / `applyFixturePatches` MUST NOT accept or honor caller-supplied
//    `expectedBaseTree` to bypass `TRUSTED.lock` lookup or strict C1 lock validation — even when `patchBaseDir`
//    is explicitly supplied.
// 2. Passing `{ expectedBaseTree: realBaseTree, patchBaseDir }` (via runtime cast) against:
//    (a) a fixtures root missing `TRUSTED.lock` -> fails closed (`tree_mismatch`), 0 mutations to workDir.
//    (b) the repo's default unissued `expected: {}` `TRUSTED.lock` -> fails closed (`tree_mismatch`), 0 mutations.
// 3. Static lock calculation (`checkFixturesLock` / `computeAllFixturesStatic`) stays on an internal
//    non-exported helper (NOT exported from `src/intake/index.ts`) and continues to work cleanly.
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import * as intake from "../../../src/intake/index.js";
import { applyFixturePatches, checkFixturesLock, computeAllFixturesStatic } from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

const REPO_ROOT = resolve(process.cwd());

describe("R8-05 remove expectedBaseTree lock bypass from public applyFixturePatches", () => {
  it("A1 C4 / A2 Imp #2: public applyFixturePatches cannot bypass missing or unissued TRUSTED.lock via expectedBaseTree + patchBaseDir", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r8-05-nolockbypass-"));
    try {
      const lock = JSON.parse(readFileSync(join(REPO_ROOT, "fixtures", "TRUSTED.lock"), "utf8")) as {
        entries: Array<{ name: string; scenarios: Array<{ id: string; base_tree: string }> }>;
      };
      const shopOffByOne = lock.entries
        .find((f) => f.name === "shop")!
        .scenarios.find((s) => s.id === "off-by-one")!;
      const realBaseTree = shopOffByOne.base_tree;

      // Case 1: Fixtures root with NO TRUSTED.lock at all -> passing expectedBaseTree + patchBaseDir MUST FAIL!
      const noLockFixtures = join(tmp, "nolock-fixtures");
      mkdirSync(noLockFixtures, { recursive: true });
      cpSync(join(REPO_ROOT, "fixtures", "shop"), join(noLockFixtures, "shop"), { recursive: true });
      const work1 = join(tmp, "work1");
      cpSync(join(noLockFixtures, "shop", "base-tree"), work1, { recursive: true });
      const before1 = readFileSync(join(work1, "src", "cart.mjs"), "utf8");

      expect(() =>
        applyFixturePatches(work1, ["scenarios/off-by-one/step-1.diff"], {
          fixturesRoot: noLockFixtures,
          patchBaseDir: join(noLockFixtures, "shop"),
          expectedBaseTree: realBaseTree,
        } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]),
      ).toThrow(/tree_mismatch|TRUSTED\.lock/i);
      expect(readFileSync(join(work1, "src", "cart.mjs"), "utf8"), "work1 MUST remain untouched").toBe(before1);

      // Case 2: Unissued TRUSTED.lock (expected: {}) -> passing expectedBaseTree + patchBaseDir MUST FAIL!
      const unissuedFixtures = join(tmp, "unissued-fixtures");
      mkdirSync(unissuedFixtures, { recursive: true });
      cpSync(join(REPO_ROOT, "fixtures", "shop"), join(unissuedFixtures, "shop"), { recursive: true });
      const unissuedLock = JSON.parse(readFileSync(join(REPO_ROOT, "fixtures", "TRUSTED.lock"), "utf8")) as {
        entries: Array<{ scenarios: Array<{ expected: Record<string, unknown> }> }>;
      };
      for (const e of unissuedLock.entries) {
        for (const sc of e.scenarios) sc.expected = {};
      }
      writeFileSync(join(unissuedFixtures, "TRUSTED.lock"), `${JSON.stringify(unissuedLock, null, 2)}\n`);

      const work2 = join(tmp, "work2");
      cpSync(join(unissuedFixtures, "shop", "base-tree"), work2, { recursive: true });
      const before2 = readFileSync(join(work2, "src", "cart.mjs"), "utf8");

      expect(() =>
        applyFixturePatches(work2, ["scenarios/off-by-one/step-1.diff"], {
          fixturesRoot: unissuedFixtures,
          patchBaseDir: join(unissuedFixtures, "shop"),
          expectedBaseTree: realBaseTree,
        } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]),
      ).toThrow(/tree_mismatch|TRUSTED\.lock/i);
      expect(readFileSync(join(work2, "src", "cart.mjs"), "utf8"), "work2 MUST remain untouched").toBe(before2);

      // Case 3: Issued TRUSTED.lock succeeds strictly via TRUSTED.lock even if a caller passes a bogus expectedBaseTree
      const issuedRoot = getSharedIssuedFixtureRepoRoot();
      const work3 = join(tmp, "work3");
      cpSync(join(issuedRoot, "fixtures", "shop", "base-tree"), work3, { recursive: true });
      const steps = applyFixturePatches(work3, ["scenarios/off-by-one/step-1.diff"], {
        repoRoot: issuedRoot,
        patchBaseDir: join(issuedRoot, "fixtures", "shop"),
        expectedBaseTree: "0".repeat(40),
      } as Record<string, unknown> as Parameters<typeof applyFixturePatches>[2]);
      expect(steps).toHaveLength(1);
      expect(existsSync(join(work3, ".git"))).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A1 C4 / A2 Imp #2: public ApplyFixturePatchesOptions omits expectedBaseTree, internal static helper is not exported from intake index, and checkFixturesLock still passes", () => {
    const applyPatchesSrc = readFileSync(
      join(REPO_ROOT, "src", "intake", "application", "apply-patches.ts"),
      "utf8",
    );
    const publicOptsMatch = /export interface ApplyFixturePatchesOptions \{[\s\S]*?\}/.exec(applyPatchesSrc);
    expect(publicOptsMatch, "ApplyFixturePatchesOptions interface must exist").not.toBeNull();
    expect(
      publicOptsMatch![0],
      "public ApplyFixturePatchesOptions MUST NOT expose expectedBaseTree",
    ).not.toContain("expectedBaseTree");

    // Static candidate-tree helper MUST NOT be exported from the public intake entrypoint
    expect((intake as Record<string, unknown>)["applyFixturePatchesForStaticLock"]).toBeUndefined();

    // Static lock computation & verification still work end-to-end via the internal helper
    const computed = computeAllFixturesStatic({ repoRoot: REPO_ROOT });
    expect(computed.lock.entries.length).toBeGreaterThanOrEqual(2);
    expect(computed.scenarioCount).toBe(17);
    const checked = checkFixturesLock({ repoRoot: REPO_ROOT });
    expect(checked.ok, checked.errors.join("; ")).toBe(true);
    expect(checked.scenarioCount).toBe(17);
  }, 60_000);
});
