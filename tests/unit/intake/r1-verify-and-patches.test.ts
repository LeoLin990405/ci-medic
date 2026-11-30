// R1-5 RED/GREEN tests: post-exec verifyWorkCopy (S4/R44b tamper-during-run -> exit 4, 0 Goals, 0 --out),
// launcher reuse of C1 verifyWorkCopy, mandatory base_tree + patch-root enforcement on 2-arg applyFixturePatches,
// and bidirectional TRUSTED.lock drift detection + expected preservation.
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { REPO_ROOT } from "../../helpers/repo.js";
import {
  applyFixturePatches,
  checkFixturesLock,
  CommandRunnerFactory,
  runLocalCi,
  writeStaticFixturesLock,
} from "../../../src/intake/index.js";
import { getSharedIssuedFixtureRepoRoot } from "./issued-fixtures-helper.js";
import { nestedCustodyHostConfig } from "./nested-custody-harness.js";

describe("R1-5 post-exec verifyWorkCopy, C1 launcher reuse, mandatory applyFixturePatches checks, and lock drift", () => {
  it("S4/R44b tamper-during-run: post-exec verifyWorkCopy failure discards output, submits 0 Goals, writes 0 files, exits 4", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "c7-r1-tamper-run-"));
    const dataDir = join(tmp, "data");
    const outFile = join(tmp, "should-not-exist.json");
    let submitted = 0;
    let stderr = "";

    try {
      const hostRunner = CommandRunnerFactory.create("host", {
        allowUnconfined: true,
        timeoutMs: 15_000,
        ...nestedCustodyHostConfig(),
      }).port;

      const exit = await runLocalCi(
        ["--fixture", "shop", "--scenario", "off-by-one", "--prepare-only", "--out", outFile],
        {
          repoRoot: getSharedIssuedFixtureRepoRoot(),
          env: {
            CIMEDIC_DATA_DIR: dataDir,
            NODE_ENV: "test",
            CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
          },
          cwd: tmp,
          runner: hostRunner,
          beforePostExecVerifyHook: (snapshotDir: string) => {
            // Simulate out-of-band tamper inside snapshot during/after test run before post-exec check
            const targetFile = join(snapshotDir, "src/cart.mjs");
            chmodSync(snapshotDir, 0o700);
            chmodSync(join(snapshotDir, "src"), 0o700);
            chmodSync(targetFile, 0o600);
            writeFileSync(targetFile, "// tampered during run\n");
          },
          submitGoal: async () => {
            submitted += 1;
            return { created: true, goalId: "g_01JD00000000000000000000G1" };
          },
          stdout: () => {},
          stderr: (s) => {
            stderr += s;
          },
        } as Parameters<typeof runLocalCi>[1] & { beforePostExecVerifyHook: (dir: string) => void },
      );

      expect(exit).toBe(4);
      expect(stderr).toContain("container sandbox required");
      expect(stderr).toContain("snapshot_mismatch");
      expect(submitted).toBe(0);
      expect(existsSync(outFile)).toBe(false);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 15_000);

  it("launcher.mjs reuses C1 verifyWorkCopy and requestHash instead of private tree-hash reimplementation", () => {
    const src = readFileSync(join(REPO_ROOT, "src/intake/adapters/local-ci/launcher.mjs"), "utf8");
    expect(src).toContain("verifyWorkCopy");
    expect(src).toContain("requestHash");
    expect(src).not.toContain("function computeTreeHash");
  });

  it("applyFixturePatches(dir, patchPaths) enforces mandatory TRUSTED.lock base_tree and patch-root confinement even without options", () => {
    const tmp = mkdtempSync(join(tmpdir(), "c7-r1-patch-sec-"));
    const prevFixturesRoot = process.env["CIMEDIC_FIXTURES_ROOT"];
    process.env["CIMEDIC_FIXTURES_ROOT"] = join(getSharedIssuedFixtureRepoRoot(), "fixtures");
    try {
      // 1. 2-arg call on a drifted work dir MUST fail with tree_mismatch and leave files untouched
      const drifted = join(tmp, "drifted-ledger");
      cpSync(join(REPO_ROOT, "fixtures/ledger/base-tree"), drifted, { recursive: true });
      writeFileSync(join(drifted, "src/parse.mjs"), "// drifted base\n");
      const before = readFileSync(join(drifted, "src/parse.mjs"), "utf8");

      expect(() =>
        applyFixturePatches(drifted, ["fixtures/ledger/scenarios/two-modules/step-1.diff"]),
      ).toThrow(/tree_mismatch/);
      expect(readFileSync(join(drifted, "src/parse.mjs"), "utf8")).toBe(before);

      // 2. Patch path outside fixtures/<fixture>/scenarios/<scenario>/ or symlinked patch MUST be rejected
      const clean = join(tmp, "clean-ledger");
      cpSync(join(REPO_ROOT, "fixtures/ledger/base-tree"), clean, { recursive: true });
      const outsideDiff = join(tmp, "step-1.diff");
      cpSync(join(REPO_ROOT, "fixtures/ledger/scenarios/two-modules/step-1.diff"), outsideDiff);
      expect(() => applyFixturePatches(clean, [outsideDiff])).toThrow(/outside|untrusted|invalid/i);

      const symDiff = join(tmp, "sym-step-1.diff");
      symlinkSync(join(REPO_ROOT, "fixtures/ledger/scenarios/two-modules/step-1.diff"), symDiff);
      expect(() => applyFixturePatches(clean, [symDiff])).toThrow(/symlink|outside|untrusted|invalid/i);
    } finally {
      if (prevFixturesRoot === undefined) {
        delete process.env["CIMEDIC_FIXTURES_ROOT"];
      } else {
        process.env["CIMEDIC_FIXTURES_ROOT"] = prevFixturesRoot;
      }
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 30_000);

  it("checkFixturesLock detects extra/duplicate fixtures and scenarios in TRUSTED.lock, and writeStaticFixturesLock preserves expected", () => {
    const tmp = mkdtempSync(join(tmpdir(), "c7-r1-lock-bidir-"));
    try {
      const repoCopy = join(tmp, "repo");
      cpSync(join(REPO_ROOT, "fixtures"), join(repoCopy, "fixtures"), { recursive: true });
      const lockPath = join(repoCopy, "fixtures/TRUSTED.lock");

      // Extra scenario in TRUSTED.lock MUST fail --check
      const lockWithExtra = JSON.parse(readFileSync(lockPath, "utf8")) as {
        entries: Array<{ name: string; manifest_sha256: string; scenarios: Array<Record<string, unknown>> }>;
      };
      lockWithExtra.entries[0]!.scenarios.push({
        id: "ghost-scenario",
        base_commit: "0".repeat(40),
        base_tree: "0".repeat(40),
        trusted_trees: [],
        expected: {},
      });
      writeFileSync(lockPath, JSON.stringify(lockWithExtra, null, 2));

      const checkExtra = checkFixturesLock({ repoRoot: repoCopy });
      expect(checkExtra.ok).toBe(false);
      expect(checkExtra.errors.join("\n")).toMatch(/extra|unknown|unexpected/i);

      // Extra fixture in TRUSTED.lock MUST also fail --check
      const lockWithExtraFx = JSON.parse(readFileSync(join(REPO_ROOT, "fixtures/TRUSTED.lock"), "utf8")) as {
        entries: Array<Record<string, unknown>>;
      };
      lockWithExtraFx.entries.push({
        name: "ghost-fixture",
        manifest_sha256: "0".repeat(64),
        scenarios: [],
      });
      writeFileSync(lockPath, JSON.stringify(lockWithExtraFx, null, 2));
      const checkExtraFx = checkFixturesLock({ repoRoot: repoCopy });
      expect(checkExtraFx.ok).toBe(false);
      expect(checkExtraFx.errors.join("\n")).toMatch(/extra|unknown|unexpected/i);

      // writeStaticFixturesLock preserves existing schema-valid `expected` entries per tree
      const lockWithExpected = JSON.parse(readFileSync(join(REPO_ROOT, "fixtures/TRUSTED.lock"), "utf8")) as {
        entries: Array<{
          name: string;
          scenarios: Array<{
            base_tree: string;
            trusted_trees: string[];
            expected: Record<string, { ids_sha256: string; all_ok: boolean }>;
          }>;
        }>;
      };
      const firstScenario = lockWithExpected.entries[0]!.scenarios[0]!;
      firstScenario.expected[firstScenario.base_tree] = { ids_sha256: "a".repeat(64), all_ok: false };
      for (const tree of firstScenario.trusted_trees) {
        firstScenario.expected[tree] = { ids_sha256: "b".repeat(64), all_ok: true };
      }
      writeFileSync(lockPath, JSON.stringify(lockWithExpected, null, 2));

      const candidateLockPath = join(repoCopy, "fixtures/TRUSTED.lock.candidate");
      writeStaticFixturesLock({ repoRoot: repoCopy });
      const written = JSON.parse(readFileSync(candidateLockPath, "utf8")) as {
        entries: Array<{
          scenarios: Array<{
            base_tree: string;
            expected: Record<string, { ids_sha256: string; all_ok: boolean }>;
          }>;
        }>;
      };
      expect(written.entries[0]!.scenarios[0]!.expected[firstScenario.base_tree]).toEqual({
        ids_sha256: "a".repeat(64),
        all_ok: false,
      });
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});
