// R6-04 Canon TDD tests (A2-5: R51, C7-FIX-01):
// If applyFixturePatches fails mid-step (during git apply --index, git write-tree, or invalid 40-hex
// hash validation), `dir` MUST remain byte-for-byte identical to the last verified step with zero
// leaked edits, zero added/deleted files from the failed step, zero `.git`, and temp GIT_DIR cleaned up.
import {
  chmodSync,
  cpSync,
  existsSync,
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
import {
  applyFixturePatches,
  resolveTrustedGitBinary,
} from "../../../src/intake/index.js";
import { writeIssuedTrustedLock } from "./issued-fixtures-helper.js";

const REPO_ROOT = resolve(process.cwd());

function snapshotTreeBytes(rootDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (absDir: string, relPrefix: string): void => {
    const entries = readdirSync(absDir).sort();
    for (const name of entries) {
      const abs = join(absDir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const st = lstatSync(abs);
      if (st.isDirectory()) {
        out[`${rel}/`] = "<DIR>";
        walk(abs, rel);
      } else if (st.isFile()) {
        out[rel] = readFileSync(abs).toString("hex");
      } else {
        out[rel] = `<SPECIAL>`;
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
  "+  // Step-2 mutation that must roll back on verification failure",
  "   return total;",
  " }",
  "--- /dev/null",
  "+++ b/src/step2-only.mjs",
  "@@ -0,0 +1,2 @@",
  "+export const STEP_2_SENTINEL = true;",
  "+",
  "",
].join("\n");

function makeGitWrapper(
  wrapperDir: string,
  realGit: string,
  counterFile: string,
  failOnWriteTreeCall: number,
  mode: "exit1" | "bad_hash",
): string {
  const binPath = join(wrapperDir, "git-wrap");
  const script = [
    "#!/bin/sh",
    'IS_WT=0',
    'for arg in "$@"; do',
    '  if [ "$arg" = "write-tree" ]; then IS_WT=1; fi',
    "done",
    'if [ "$IS_WT" = "1" ]; then',
    `  CNT=0`,
    `  if [ -f ${JSON.stringify(counterFile)} ]; then CNT=$(cat ${JSON.stringify(counterFile)}); fi`,
    "  CNT=$((CNT + 1))",
    `  echo "$CNT" > ${JSON.stringify(counterFile)}`,
    `  if [ "$CNT" = "${failOnWriteTreeCall}" ]; then`,
    mode === "exit1"
      ? '    echo "simulated write-tree crash" >&2; exit 1'
      : '    echo "not-a-valid-40-hex-tree-hash"; exit 0',
    "  fi",
    "fi",
    `exec ${JSON.stringify(realGit)} "$@"`,
    "",
  ].join("\n");
  writeFileSync(binPath, script, { mode: 0o755 });
  chmodSync(binPath, 0o755);
  return binPath;
}

describe("R6-04 applyFixturePatches atomic rollback on mid-step failure", () => {
  it("A2-5: leaves dir byte-for-byte identical to verified step 1 when step 2 git write-tree fails after git apply --index mutated files", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r6-04-wt-fail-"));
    try {
      const scratchFixtures = join(tmp, "fixtures");
      mkdirSync(scratchFixtures, { recursive: true });
      writeIssuedTrustedLock(scratchFixtures);
      cpSync(join(REPO_ROOT, "fixtures", "shop"), join(scratchFixtures, "shop"), { recursive: true });

      const step1Path = "fixtures/shop/scenarios/off-by-one/step-1.diff";
      const step2Path = "fixtures/shop/scenarios/off-by-one/step-2.diff";
      writeFileSync(join(tmp, step2Path), STEP_2_DIFF);

      // Build expected byte-for-byte reference after step 1 ONLY
      const refDir = join(tmp, "ref-after-step1");
      cpSync(join(scratchFixtures, "shop", "base-tree"), refDir, { recursive: true });
      const step1Only = applyFixturePatches(refDir, [step1Path], {
        repoRoot: tmp,
        fixturesRoot: scratchFixtures,
      });
      expect(step1Only).toHaveLength(1);
      const expectedAfterStep1 = snapshotTreeBytes(refDir);

      // Prepare target dir and inject failure on 3rd write-tree (1=base, 2=step1, 3=step2)
      const workDir = join(tmp, "work-target");
      cpSync(join(scratchFixtures, "shop", "base-tree"), workDir, { recursive: true });
      const realGit = resolveTrustedGitBinary(process.env["PATH"] ?? "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin");
      const wrapDir = join(tmp, "git-wrappers");
      mkdirSync(wrapDir, { recursive: true });
      const counterFile = join(tmp, "wt-count.txt");
      const gitWrap = makeGitWrapper(wrapDir, realGit, counterFile, 3, "exit1");

      let caught = "";
      try {
        applyFixturePatches(workDir, [step1Path, step2Path], {
          repoRoot: tmp,
          fixturesRoot: scratchFixtures,
          gitBin: gitWrap,
        });
      } catch (err) {
        caught = err instanceof Error ? err.message : String(err);
      }

      expect(caught).toMatch(/write-tree failed|step 2/i);
      expect(existsSync(join(workDir, ".git"))).toBe(false);
      expect(existsSync(join(workDir, "src", "step2-only.mjs"))).toBe(false);
      expect(snapshotTreeBytes(workDir)).toEqual(expectedAfterStep1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A2-5: leaves dir byte-for-byte identical to verified step 1 when step 2 returns an invalid non-40-hex tree hash", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r6-04-bad-hash-"));
    try {
      const scratchFixtures = join(tmp, "fixtures");
      mkdirSync(scratchFixtures, { recursive: true });
      writeIssuedTrustedLock(scratchFixtures);
      cpSync(join(REPO_ROOT, "fixtures", "shop"), join(scratchFixtures, "shop"), { recursive: true });

      const step1Path = "fixtures/shop/scenarios/off-by-one/step-1.diff";
      const step2Path = "fixtures/shop/scenarios/off-by-one/step-2.diff";
      writeFileSync(join(tmp, step2Path), STEP_2_DIFF);

      const refDir = join(tmp, "ref-after-step1");
      cpSync(join(scratchFixtures, "shop", "base-tree"), refDir, { recursive: true });
      applyFixturePatches(refDir, [step1Path], { repoRoot: tmp, fixturesRoot: scratchFixtures });
      const expectedAfterStep1 = snapshotTreeBytes(refDir);

      const workDir = join(tmp, "work-target");
      cpSync(join(scratchFixtures, "shop", "base-tree"), workDir, { recursive: true });
      const realGit = resolveTrustedGitBinary(process.env["PATH"] ?? "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin");
      const wrapDir = join(tmp, "git-wrappers");
      mkdirSync(wrapDir, { recursive: true });
      const counterFile = join(tmp, "wt-count.txt");
      const gitWrap = makeGitWrapper(wrapDir, realGit, counterFile, 3, "bad_hash");

      let caught = "";
      try {
        applyFixturePatches(workDir, [step1Path, step2Path], {
          repoRoot: tmp,
          fixturesRoot: scratchFixtures,
          gitBin: gitWrap,
        });
      } catch (err) {
        caught = err instanceof Error ? err.message : String(err);
      }

      expect(caught).toMatch(/invalid git tree hash/i);
      expect(existsSync(join(workDir, ".git"))).toBe(false);
      expect(existsSync(join(workDir, "src", "step2-only.mjs"))).toBe(false);
      expect(snapshotTreeBytes(workDir)).toEqual(expectedAfterStep1);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("A2-5: leaves dir byte-for-byte identical to original base tree when step 1 fails at write-tree", () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r6-04-step1-fail-"));
    try {
      const scratchFixtures = join(tmp, "fixtures");
      mkdirSync(scratchFixtures, { recursive: true });
      writeIssuedTrustedLock(scratchFixtures);
      cpSync(join(REPO_ROOT, "fixtures", "shop"), join(scratchFixtures, "shop"), { recursive: true });

      const step1Path = "fixtures/shop/scenarios/off-by-one/step-1.diff";
      const workDir = join(tmp, "work-target");
      cpSync(join(scratchFixtures, "shop", "base-tree"), workDir, { recursive: true });
      const expectedBase = snapshotTreeBytes(workDir);

      const realGit = resolveTrustedGitBinary(process.env["PATH"] ?? "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin");
      const wrapDir = join(tmp, "git-wrappers");
      mkdirSync(wrapDir, { recursive: true });
      const counterFile = join(tmp, "wt-count.txt");
      // Fail on 2nd write-tree (1=base, 2=step1)
      const gitWrap = makeGitWrapper(wrapDir, realGit, counterFile, 2, "exit1");

      let caught = "";
      try {
        applyFixturePatches(workDir, [step1Path], {
          repoRoot: tmp,
          fixturesRoot: scratchFixtures,
          gitBin: gitWrap,
        });
      } catch (err) {
        caught = err instanceof Error ? err.message : String(err);
      }

      expect(caught).toMatch(/write-tree failed|step 1/i);
      expect(existsSync(join(workDir, ".git"))).toBe(false);
      expect(snapshotTreeBytes(workDir)).toEqual(expectedBase);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);
});
