// R23-06: applyFixturePatches reads TRUSTED.lock once per invocation.
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { applyFixturePatches } from "../../../src/intake/index.js";
import { writeIssuedTrustedLock } from "./issued-fixtures-helper.js";

const REPO_ROOT = resolve(process.cwd());
const STEP_1 = "fixtures/shop/scenarios/off-by-one/step-1.diff";

describe("R23-06 single TRUSTED.lock snapshot per applyFixturePatches", () => {
  it("A2 Imp #2: TRUSTED.lock load observer fires exactly once even when lock file swaps mid-apply", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r23-06-lock-"));
    const prevFixturesRoot = process.env["CIMEDIC_FIXTURES_ROOT"];
    process.env["CIMEDIC_FIXTURES_ROOT"] = join(tmp, "fixtures");
    let loadCount = 0;
    try {
      const scratchFixtures = join(tmp, "fixtures");
      mkdirSync(scratchFixtures, { recursive: true });
      cpSync(join(REPO_ROOT, "fixtures", "shop"), join(scratchFixtures, "shop"), { recursive: true });
      writeIssuedTrustedLock(scratchFixtures);

      const workDir = join(tmp, "work");
      cpSync(join(scratchFixtures, "shop", "base-tree"), workDir, { recursive: true });

      const lockPath = join(scratchFixtures, "TRUSTED.lock");

      const steps = applyFixturePatches(workDir, [STEP_1], {
        fixturesRoot: scratchFixtures,
        trustedLockLoadObserver: () => {
          loadCount += 1;
        },
        beforePublishSwapHook: () => {
          // R24-04 (A1/A2 Imp): mutate shop/off-by-one's OWN trusted_trees & base_tree by parsing the
          // lock document, instead of a regex .replace() that hit the first (ledger) trusted_trees.
          const doc = JSON.parse(readFileSync(lockPath, "utf8")) as {
            entries: Array<{
              name: string;
              scenarios: Array<{ id: string; base_tree: string; trusted_trees: string[] }>;
            }>;
          };
          const shop = doc.entries.find((e) => e.name === "shop");
          const sc = shop?.scenarios.find((s) => s.id === "off-by-one");
          if (sc) {
            sc.trusted_trees = ["0000000000000000000000000000000000000000"];
            sc.base_tree = "0000000000000000000000000000000000000000";
          }
          writeFileSync(lockPath, `${JSON.stringify(doc, null, 2)}\n`);
        },
      });
      expect(loadCount).toBe(1);
      expect(steps.length).toBe(1);
    } finally {
      if (prevFixturesRoot === undefined) delete process.env["CIMEDIC_FIXTURES_ROOT"];
      else process.env["CIMEDIC_FIXTURES_ROOT"] = prevFixturesRoot;
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);
});