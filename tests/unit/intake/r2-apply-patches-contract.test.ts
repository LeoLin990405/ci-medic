// R2-5 Canon TDD tests for A1 #7 / A2 C8 (R51, C7-FIX-01a patch-contract, C6-MOCK-01):
// - Frozen 2-arg public entry `applyFixturePatches(dir, ["scenarios/two-modules/step-1.diff", "scenarios/two-modules/step-2.diff"])`
//   resolves fixture-relative patch paths against fixtures/TRUSTED.lock, checks base_tree, applies in ascending
//   step order, returns exact trusted_trees, leaves no .git, and cleans up temporary GIT_DIR.
// - On a drifted work dir, the same 2-arg entry throws tree_mismatch, leaves dir byte-identical, and cleans up temp GIT_DIR.
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { applyFixturePatches, copyRegularTree } from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");

function snapshotDirBytes(dir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (abs: string, rel: string) => {
    for (const name of readdirSync(abs, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const childAbs = join(abs, name.name);
      const childRel = rel ? `${rel}/${name.name}` : name.name;
      if (name.isDirectory()) {
        walk(childAbs, childRel);
      } else {
        out[childRel] = readFileSync(childAbs).toString("base64");
      }
    }
  };
  walk(dir, "");
  return out;
}

function withIsolatedTmpdir<T>(fn: (isoTmp: string) => T): T {
  const issuedFixtures = join(getSharedIssuedFixtureRepoRoot(), "fixtures");
  const isoTmp = mkdtempSync(join(tmpdir(), "cimedic-r2-iso-tmp-"));
  const prevTmpdir = process.env["TMPDIR"];
  const prevFixturesRoot = process.env["CIMEDIC_FIXTURES_ROOT"];
  process.env["TMPDIR"] = isoTmp;
  process.env["CIMEDIC_FIXTURES_ROOT"] = issuedFixtures;
  try {
    return fn(isoTmp);
  } finally {
    if (prevTmpdir === undefined) {
      delete process.env["TMPDIR"];
    } else {
      process.env["TMPDIR"] = prevTmpdir;
    }
    if (prevFixturesRoot === undefined) {
      delete process.env["CIMEDIC_FIXTURES_ROOT"];
    } else {
      process.env["CIMEDIC_FIXTURES_ROOT"] = prevFixturesRoot;
    }
    rmSync(isoTmp, { recursive: true, force: true });
  }
}

describe("R2-5 R51 2-arg applyFixturePatches contract (A1 #7 / A2 C8)", () => {
  it("applies frozen 2-arg scenarios/two-modules/step-1..2.diff on clean plain dir, matches TRUSTED.lock trusted_trees, leaves no .git, and cleans up temp GIT_DIR", () => {
    const plainDir = mkdtempSync(join(tmpdir(), "cimedic-r2-r51-ok-"));
    try {
      copyRegularTree(join(REPO_ROOT, "fixtures/ledger/base-tree"), plainDir);
      const overlay = join(REPO_ROOT, "fixtures/ledger/scenarios/two-modules/overlay");
      if (existsSync(overlay)) {
        copyRegularTree(overlay, plainDir);
      }
      expect(existsSync(join(plainDir, ".git"))).toBe(false);

      const lock = JSON.parse(readFileSync(join(REPO_ROOT, "fixtures/TRUSTED.lock"), "utf8")) as {
        entries: Array<{ name: string; scenarios: Array<{ id: string; trusted_trees: string[] }> }>;
      };
      const expectedTrees = lock.entries
        .find((f) => f.name === "ledger")!
        .scenarios.find((s) => s.id === "two-modules")!.trusted_trees;
      expect(expectedTrees.length).toBe(2);

      withIsolatedTmpdir((isoTmp) => {
        // Exact frozen 2-arg call (NO 3rd options arg, NO fixtures/ledger/ prefix; reversed order tests numeric sort)
        const steps = applyFixturePatches(plainDir, [
          "scenarios/two-modules/step-2.diff",
          "scenarios/two-modules/step-1.diff",
        ]);

        expect(steps.map((s) => s.step)).toEqual([1, 2]);
        expect(steps.map((s) => s.diff)).toEqual([
          "scenarios/two-modules/step-1.diff",
          "scenarios/two-modules/step-2.diff",
        ]);
        expect(steps.map((s) => s.tree)).toEqual(expectedTrees);
        expect(existsSync(join(plainDir, ".git"))).toBe(false);
        expect(readdirSync(isoTmp)).toEqual([]);
      });
    } finally {
      rmSync(plainDir, { recursive: true, force: true });
    }
  });

  it("rejects drifted plain dir via frozen 2-arg call with tree_mismatch, leaves dir byte-identical, no .git, and cleans up temp GIT_DIR", () => {
    const plainDir = mkdtempSync(join(tmpdir(), "cimedic-r2-r51-drift-"));
    try {
      copyRegularTree(join(REPO_ROOT, "fixtures/ledger/base-tree"), plainDir);
      const overlay = join(REPO_ROOT, "fixtures/ledger/scenarios/two-modules/overlay");
      if (existsSync(overlay)) {
        copyRegularTree(overlay, plainDir);
      }
      writeFileSync(join(plainDir, "DRIFT.txt"), "untrusted modification\n");
      const beforeBytes = snapshotDirBytes(plainDir);

      withIsolatedTmpdir((isoTmp) => {
        expect(() =>
          applyFixturePatches(plainDir, [
            "scenarios/two-modules/step-1.diff",
            "scenarios/two-modules/step-2.diff",
          ]),
        ).toThrow(/tree_mismatch/i);

        expect(snapshotDirBytes(plainDir)).toEqual(beforeBytes);
        expect(existsSync(join(plainDir, ".git"))).toBe(false);
        expect(readdirSync(isoTmp)).toEqual([]);
      });
    } finally {
      rmSync(plainDir, { recursive: true, force: true });
    }
  });
});
