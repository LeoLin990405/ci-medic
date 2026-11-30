// R5-06 Canon TDD tests (A1 C4 & A1 Imp-4: C1-CON-15, C7-FIX-01, C7-INT-01, R48 hold):
// 1. A1 C4: validateTrustedLockDocument(parsed) defaults to strict C1 `trusted-lock.v1.schema.json`
//    validation (allowHeldEmptyExpected: false), REJECTING empty `expected: {}` with `expected_trees`!
//    Only explicit `{ allowHeldEmptyExpected: true }` accepts R48-held empty `expected: {}`, while
//    explicitly reporting `heldEmptyExpected: true` and `heldScenarios`.
// 2. A1 C4: checkFixturesLock explicitly reports R48 held status (`heldEmptyExpected: true`, 17 held scenarios),
//    and runLocalCi with `requireIssuedExpected: true` fails closed (exit 4, 0 exec, 0 Goals) on unissued empty expected.
// 3. A1 Imp-4: `--repo` routes in-repo fixture paths through C1 `resolveTrustedTarget` (returning
//    `manifest_changed` on drifted manifest and `unknown_scenario` when unmodified because `--repo`
//    forbids `--scenario` per C7-INT-01b [both]), while external `--repo` paths return `manifest_untrusted`
//    (exit 4, 0 reset, 0 exec, 0 Goals).
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkFixturesLock,
  CommandRunnerFactory,
  runLocalCi,
  validateTrustedLockDocument,
  type TrustedLockFile,
} from "../../../src/intake/index.js";
import { writeIssuedTrustedLock } from "./issued-fixtures-helper.js";

const REPO_ROOT = resolve(process.cwd());

describe("R5-06 strict C1 trusted-lock expected_trees validation vs R48 hold & --repo trust routing", () => {
  it("A1 C4: default validateTrustedLockDocument rejects empty expected: {} with C1 expected_trees; explicit allowHeldEmptyExpected reports held status and shipped issued expected passes strict mode", () => {
    const shippedLock = JSON.parse(
      readFileSync(join(REPO_ROOT, "fixtures/TRUSTED.lock"), "utf8"),
    ) as TrustedLockFile;

    // 0. Shipped fixtures/TRUSTED.lock is now strictly issued (H-38 A-1) and passes strict default mode!
    const shippedStrict = validateTrustedLockDocument(shippedLock) as {
      ok: boolean;
      heldEmptyExpected?: boolean;
      heldScenarios?: readonly string[];
      errors?: string[];
    };
    expect(shippedStrict.ok, shippedStrict.ok ? "" : shippedStrict.errors?.join("; ")).toBe(true);
    expect(shippedStrict.heldEmptyExpected).toBe(false);
    expect(shippedStrict.heldScenarios).toEqual([]);

    const unissuedLock: TrustedLockFile = {
      entries: shippedLock.entries.map((fx) => ({
        ...fx,
        scenarios: fx.scenarios.map((sc) => ({ ...sc, expected: {} })),
      })),
    };

    // 1. Default strict mode (allowHeldEmptyExpected omitted / false): MUST reject empty expected: {} with expected_trees!
    const strictDefault = validateTrustedLockDocument(unissuedLock);
    expect(strictDefault.ok).toBe(false);
    if (!strictDefault.ok) {
      expect(strictDefault.errors.some((e) => e.includes("expected_trees"))).toBe(true);
    }

    // 2. Explicit R48-held opt-in: succeeds ONLY for empty expected: {} and explicitly reports held status!
    const heldCheck = (
      validateTrustedLockDocument as unknown as (
        parsed: unknown,
        opts?: { allowHeldEmptyExpected?: boolean },
      ) =>
        | { ok: true; heldEmptyExpected?: boolean; heldScenarios?: readonly string[] }
        | { ok: false; errors: string[] }
    )(unissuedLock, { allowHeldEmptyExpected: true });
    expect(heldCheck.ok, heldCheck.ok ? "" : heldCheck.errors.join("; ")).toBe(true);
    if (heldCheck.ok) {
      expect(heldCheck.heldEmptyExpected).toBe(true);
      expect(heldCheck.heldScenarios?.length).toBe(17);
    }

    // 3. Fully issued lock (non-zero ids_sha256 for base_tree + every trusted_tree): passes strict default mode with heldEmptyExpected === false!
    const issuedLock: TrustedLockFile = {
      entries: shippedLock.entries.map((fx) => ({
        ...fx,
        scenarios: fx.scenarios.map((sc) => {
          const expected: Record<string, { ids_sha256: string; all_ok: boolean }> = {};
          const trees = [sc.base_tree, ...sc.trusted_trees];
          trees.forEach((tree, idx) => {
            expected[tree] = {
              ids_sha256: "a".repeat(64),
              all_ok: idx > 0,
            };
          });
          return { ...sc, expected };
        }),
      })),
    };
    const strictIssued = validateTrustedLockDocument(issuedLock) as {
      ok: boolean;
      heldEmptyExpected?: boolean;
      heldScenarios?: readonly string[];
      errors?: string[];
    };
    expect(strictIssued.ok, strictIssued.ok ? "" : strictIssued.errors?.join("; ")).toBe(true);
    expect(strictIssued.heldEmptyExpected).toBe(false);
    expect(strictIssued.heldScenarios).toEqual([]);
  });

  it("A1 C4: checkFixturesLock reports heldEmptyExpected=false on shipped lock and runLocalCi(requireIssuedExpected: true) fails closed on empty expected copy", async () => {
    const check = checkFixturesLock({ repoRoot: REPO_ROOT }) as ReturnType<typeof checkFixturesLock> & {
      heldEmptyExpected?: boolean;
      heldScenarios?: readonly string[];
    };
    expect(check.ok, check.errors.join("; ")).toBe(true);
    expect(check.heldEmptyExpected).toBe(false);
    expect(check.heldScenarios).toEqual([]);

    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r5-06-strict-lci-"));
    try {
      const unissuedRepo = join(tmp, "unissued-repo");
      cpSync(join(REPO_ROOT, "fixtures"), join(unissuedRepo, "fixtures"), { recursive: true });
      const lock = JSON.parse(readFileSync(join(unissuedRepo, "fixtures/TRUSTED.lock"), "utf8")) as TrustedLockFile;
      for (const fx of lock.entries) {
        for (const sc of fx.scenarios) sc.expected = {};
      }
      writeFileSync(join(unissuedRepo, "fixtures/TRUSTED.lock"), `${JSON.stringify(lock, null, 2)}\n`);

      let runnerCalled = 0;
      let submitted = 0;
      let errOut = "";
      const fakeRunner = CommandRunnerFactory.create("fake", {
        run: async () => {
          runnerCalled += 1;
          return { status: "exited", exitCode: 1, output: "# fail 1\n" };
        },
      }).port;

      const exitCode = await runLocalCi(["--fixture", "shop", "--scenario", "off-by-one"], {
        repoRoot: unissuedRepo,
        env: {
          PATH: process.env["PATH"] ?? "/usr/bin:/bin",
          LANG: "C.UTF-8",
          CIMEDIC_DATA_DIR: join(tmp, "data"),
          CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
        },
        cwd: tmp,
        runner: fakeRunner,
        requireIssuedExpected: true,
        submitGoal: async () => {
          submitted += 1;
          return { created: true, goalId: "g_never" };
        },
        stdout: () => undefined,
        stderr: (s) => {
          errOut += s;
        },
      } as Record<string, unknown> as Parameters<typeof runLocalCi>[1]);

      expect(exitCode, `stderr=${errOut}`).toBe(4);
      expect(errOut).toContain("container sandbox required");
      expect(errOut).toContain("manifest_untrusted");
      expect(runnerCalled).toBe(0);
      expect(submitted).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 60_000);

  it("A1 Imp-4: --repo routes in-repo fixture directories through C1 resolveTrustedTarget while rejecting external repos and --repo+--scenario", async () => {
    const tmp = mkdtempSync(join(tmpdir(), "cimedic-r5-06-repo-flag-"));
    const scratchRepo = join(tmp, "repo");
    const externalRepo = join(tmp, "trap-external");
    mkdirSync(externalRepo, { recursive: true });
    writeFileSync(join(externalRepo, "README.md"), "# external\n");
    cpSync(join(REPO_ROOT, "fixtures"), join(scratchRepo, "fixtures"), { recursive: true });
    writeIssuedTrustedLock(join(scratchRepo, "fixtures"));
    cpSync(join(REPO_ROOT, "contracts"), join(scratchRepo, "contracts"), { recursive: true });

    try {
      let runnerCalled = 0;
      let submitted = 0;
      const fakeRunner = CommandRunnerFactory.create("fake", {
        run: async () => {
          runnerCalled += 1;
          return { status: "exited", exitCode: 1, output: "# fail 1\n" };
        },
      }).port;

      const runWith = async (args: string[], repoRoot = scratchRepo) => {
        let stderr = "";
        const code = await runLocalCi(args, {
          repoRoot,
          env: {
            PATH: process.env["PATH"] ?? "/usr/bin:/bin",
            LANG: "C.UTF-8",
            CIMEDIC_DATA_DIR: join(tmp, "data"),
            CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED: "true",
          },
          cwd: repoRoot,
          runner: fakeRunner,
          submitGoal: async () => {
            submitted += 1;
            return { created: true, goalId: "g_never" };
          },
          stdout: () => undefined,
          stderr: (s) => {
            stderr += s;
          },
        });
        return { code, stderr };
      };

      // 1. External --repo -> exit 4, container sandbox required (manifest_untrusted)
      const extRes = await runWith(["--repo", externalRepo]);
      expect(extRes.code).toBe(4);
      expect(extRes.stderr).toContain("container sandbox required");
      expect(extRes.stderr).toContain("manifest_untrusted");

      // 2. --repo + --scenario together -> exit 2, use either --scenario or --repo (C7-INT-01b [both])
      const bothRes = await runWith(["--repo", join(scratchRepo, "fixtures/shop"), "--scenario", "off-by-one"]);
      expect(bothRes.code).toBe(2);
      expect(bothRes.stderr).toContain("use either --scenario or --repo");

      // 3. Unmodified in-repo fixture dir -> routed through C1 resolveTrustedTarget -> unknown_scenario (exit 4)
      const inRepoClean = await runWith(["--repo", join(scratchRepo, "fixtures/shop")]);
      expect(inRepoClean.code).toBe(4);
      expect(inRepoClean.stderr).toContain("container sandbox required");
      expect(inRepoClean.stderr).toContain("unknown_scenario");

      // 4. Drifted manifest inside in-repo fixture dir -> routed through C1 resolveTrustedTarget -> manifest_changed (exit 4)
      const mPath = join(scratchRepo, "fixtures/shop/cimedic.json");
      writeFileSync(mPath, `${readFileSync(mPath, "utf8")} `);
      const inRepoDrifted = await runWith(["--repo", join(scratchRepo, "fixtures/shop")]);
      expect(inRepoDrifted.code).toBe(4);
      expect(inRepoDrifted.stderr).toContain("container sandbox required");
      expect(inRepoDrifted.stderr).toContain("manifest_changed");

      expect(runnerCalled).toBe(0);
      expect(submitted).toBe(0);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  }, 20_000);
});
