// R10-06 (A1 #5, A2 #8 / C6-REV-05, 05a, 05b, R19, R48, Q-C6-D-14):
// 1. Reject nested subtest plan mismatches, missing nested plans, duplicate assertion numbers, and Bail out!.
// 2. Cross-check TAP summary (# tests, # pass, # fail, # cancelled, # skipped, # todo, # suites) against
//    actual parsed assertions while keeping real Node 26 nested TAP (suites + non-suite test parents) passing.
// 3. Reject duplicate plain leaf IDs (no multiset fallback) and reject TRUSTED.lock reviews whose TAP lacks
//    verifiable relative file identity (even if lock hash matches bare names).
// 4. Verify real 2-file Node 26 identically-named tests end-to-end through NODE_FILE_TAP_REPORTER_PATH,
//    TRUSTED.lock expected.ids_sha256, and public createReviewExecutors.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeDirectoryTreeHashSync,
  type ClaimedCommand,
  type EventDraft,
  type ExecContext,
  type GoalSnapshot,
} from "../../../src/execution/index.js";
import * as reviewPublic from "../../../src/review/index.js";
import {
  compareBaseAndHeadTests,
  computeIdsSha256,
  createReviewExecutors,
  createTapParser,
  parseTapOutput,
  type RunReviewPayload,
} from "../../../src/review/index.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function chmodWritableRecursive(dir: string): void {
  try {
    const st = fs.lstatSync(dir);
    if (st.isSymbolicLink()) return;
    if (st.isDirectory()) {
      fs.chmodSync(dir, 0o700);
      for (const name of fs.readdirSync(dir)) {
        chmodWritableRecursive(path.join(dir, name));
      }
    } else if (st.isFile()) {
      fs.chmodSync(dir, 0o600);
    }
  } catch {
    // ignore cleanup races
  }
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    chmodWritableRecursive(dir);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "R10-06",
  GIT_AUTHOR_EMAIL: "r10-06@local",
  GIT_COMMITTER_NAME: "R10-06",
  GIT_COMMITTER_EMAIL: "r10-06@local",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return (res.stdout ?? "").trim();
}

describe("R10-06: TAP nested plan/summary cross-check and verifiable multi-file identity", () => {
  it("rejects nested subtest plan mismatches, missing nested plans, duplicate assertion numbers, and Bail out! as planConsistent=false -> report_unparsable (A1 #5, A2 #8)", () => {
    const goodBase = parseTapOutput(
      [
        "TAP version 13",
        "# Subtest: tests/cart.test.mjs",
        "    # Subtest: a",
        "    not ok 1 - a",
        "    # Subtest: b",
        "    ok 2 - b",
        "    1..2",
        "not ok 1 - tests/cart.test.mjs",
        "1..1",
      ].join("\n"),
      1,
    );
    expect(goodBase.parsable).toBe(true);
    expect(goodBase.planConsistent).toBe(true);

    // 1a. Nested subtest declares 1..3 while only 2 child assertions exist!
    const nestedUnder = parseTapOutput(
      [
        "TAP version 13",
        "# Subtest: tests/cart.test.mjs",
        "    # Subtest: a",
        "    ok 1 - a",
        "    # Subtest: b",
        "    ok 2 - b",
        "    1..3",
        "ok 1 - tests/cart.test.mjs",
        "1..1",
      ].join("\n"),
      0,
    );
    expect(nestedUnder.parsable).toBe(true);
    expect(nestedUnder.planConsistent).toBe(false);
    const cmpUnder = compareBaseAndHeadTests(goodBase, nestedUnder);
    expect(cmpUnder.freshCloneTests).toEqual({ ok: false, detail: "report_unparsable" });
    expect(cmpUnder.noSkipOnlyOrDeleted).toEqual({ ok: false, detail: "report_unparsable" });

    // 1b. Nested subtest declares 1..1 while 2 child assertions exist!
    const nestedOver = parseTapOutput(
      [
        "TAP version 13",
        "# Subtest: tests/cart.test.mjs",
        "    # Subtest: a",
        "    ok 1 - a",
        "    # Subtest: b",
        "    ok 2 - b",
        "    1..1",
        "ok 1 - tests/cart.test.mjs",
        "1..1",
      ].join("\n"),
      0,
    );
    expect(nestedOver.planConsistent).toBe(false);

    // 1c. Nested subtest emits child assertions with NO nested 1..N plan!
    const nestedMissingPlan = parseTapOutput(
      [
        "TAP version 13",
        "# Subtest: tests/cart.test.mjs",
        "    # Subtest: a",
        "    ok 1 - a",
        "    # Subtest: b",
        "    ok 2 - b",
        "ok 1 - tests/cart.test.mjs",
        "1..1",
      ].join("\n"),
      0,
    );
    expect(nestedMissingPlan.planConsistent).toBe(false);

    // 1d. Duplicate assertion numbers (ok 1 + ok 1 under 1..2)
    const dupNumbers = parseTapOutput(
      [
        "TAP version 13",
        "# Subtest: tests/cart.test.mjs",
        "    # Subtest: a",
        "    ok 1 - a",
        "    # Subtest: b",
        "    ok 1 - b",
        "    1..2",
        "ok 1 - tests/cart.test.mjs",
        "1..1",
      ].join("\n"),
      0,
    );
    expect(dupNumbers.planConsistent).toBe(false);

    // 1e. Bail out! aborts the TAP stream -> planConsistent=false
    const bailedOut = parseTapOutput(
      [
        "TAP version 13",
        "# Subtest: tests/cart.test.mjs",
        "    # Subtest: a",
        "    ok 1 - a",
        "    1..1",
        "ok 1 - tests/cart.test.mjs",
        "Bail out! fatal harness error",
        "1..1",
      ].join("\n"),
      0,
    );
    expect(bailedOut.planConsistent).toBe(false);
  });

  it("cross-checks TAP summary (# tests, # pass, # fail, # skipped, # todo, # suites) against actual parsed assertions while accepting real Node 26 nested TAP (A1 #5, A2 #8)", () => {
    const goodBase = parseTapOutput(
      [
        "TAP version 13",
        "# Subtest: tests/cart.test.mjs",
        "    # Subtest: a",
        "    not ok 1 - a",
        "    # Subtest: b",
        "    ok 2 - b",
        "    1..2",
        "not ok 1 - tests/cart.test.mjs",
        "  ---",
        "  type: 'suite'",
        "  ...",
        "1..1",
        "# tests 2",
        "# suites 1",
        "# pass 1",
        "# fail 1",
        "# cancelled 0",
        "# skipped 0",
        "# todo 0",
      ].join("\n"),
      1,
    );
    expect(goodBase.parsable).toBe(true);
    expect(goodBase.planConsistent).toBe(true);

    // 2a. Internally consistent summary (# tests 5 = 5+0+0+0+0) that CONTRADICTS actual 2 assertions (1 ok, 1 not_ok)!
    const fabricatedCount = parseTapOutput(
      [
        "TAP version 13",
        "# Subtest: tests/cart.test.mjs",
        "    # Subtest: a",
        "    ok 1 - a",
        "    # Subtest: b",
        "    not ok 2 - b",
        "    1..2",
        "not ok 1 - tests/cart.test.mjs",
        "  ---",
        "  type: 'suite'",
        "  ...",
        "1..1",
        "# tests 5",
        "# suites 1",
        "# pass 5",
        "# fail 0",
        "# cancelled 0",
        "# skipped 0",
        "# todo 0",
      ].join("\n"),
      0,
    );
    expect(fabricatedCount.planConsistent).toBe(false);
    const cmpFab = compareBaseAndHeadTests(goodBase, fabricatedCount);
    expect(cmpFab.freshCloneTests).toEqual({ ok: false, detail: "report_unparsable" });
    expect(cmpFab.noSkipOnlyOrDeleted).toEqual({ ok: false, detail: "report_unparsable" });

    // 2b. Matching total (# tests 2) but fabricated # pass 2 / # fail 0 when 1 assertion is not_ok!
    const fabricatedPassFail = parseTapOutput(
      [
        "TAP version 13",
        "# Subtest: tests/cart.test.mjs",
        "    # Subtest: a",
        "    ok 1 - a",
        "    # Subtest: b",
        "    not ok 2 - b",
        "    1..2",
        "not ok 1 - tests/cart.test.mjs",
        "  ---",
        "  type: 'suite'",
        "  ...",
        "1..1",
        "# tests 2",
        "# suites 1",
        "# pass 2",
        "# fail 0",
        "# cancelled 0",
        "# skipped 0",
        "# todo 0",
      ].join("\n"),
      0,
    );
    expect(fabricatedPassFail.planConsistent).toBe(false);

    // 2c. Fabricated summary hiding a SKIP assertion (# skipped 0 while 1 leaf is SKIP)!
    const fabricatedSkip = parseTapOutput(
      [
        "TAP version 13",
        "# Subtest: tests/cart.test.mjs",
        "    # Subtest: a",
        "    ok 1 - a",
        "    # Subtest: b",
        "    ok 2 - b # SKIP skipped test",
        "    1..2",
        "ok 1 - tests/cart.test.mjs",
        "  ---",
        "  type: 'suite'",
        "  ...",
        "1..1",
        "# tests 2",
        "# suites 1",
        "# pass 2",
        "# fail 0",
        "# cancelled 0",
        "# skipped 0",
        "# todo 0",
      ].join("\n"),
      0,
    );
    expect(fabricatedSkip.planConsistent).toBe(false);

    // 2d. Standalone # pass 9 without # tests line still contradicts actual assertions!
    const standalonePass = parseTapOutput(
      [
        "TAP version 13",
        "# Subtest: tests/cart.test.mjs",
        "    # Subtest: a",
        "    ok 1 - a",
        "    1..1",
        "ok 1 - tests/cart.test.mjs",
        "1..1",
        "# pass 9",
      ].join("\n"),
      0,
    );
    expect(standalonePass.planConsistent).toBe(false);

    // 2e. Positive control: Real Node v26.13.1 nested TAP (2 suites + 1 non-suite test parent + 5 leaves -> # tests 6, # suites 2)
    const realNode26Nested = parseTapOutput(
      [
        "TAP version 13",
        "# Subtest: cart",
        "    # Subtest: totals",
        "        # Subtest: adds items",
        "        ok 1 - adds items",
        "          ---",
        "          type: 'test'",
        "          ...",
        "        # Subtest: handles empty",
        "        ok 2 - handles empty",
        "          ---",
        "          type: 'test'",
        "          ...",
        "        1..2",
        "    ok 1 - totals",
        "      ---",
        "      type: 'suite'",
        "      ...",
        "    1..1",
        "ok 1 - cart",
        "  ---",
        "  type: 'suite'",
        "  ...",
        "# Subtest: top-level",
        "    # Subtest: nested-pass",
        "    ok 1 - nested-pass",
        "      ---",
        "      type: 'test'",
        "      ...",
        "    # Subtest: nested-skip",
        "    ok 2 - nested-skip # SKIP demo",
        "      ---",
        "      type: 'test'",
        "      ...",
        "    1..2",
        "ok 2 - top-level",
        "  ---",
        "  type: 'test'",
        "  ...",
        "# Subtest: fails deliberately",
        "not ok 3 - fails deliberately",
        "  ---",
        "  type: 'test'",
        "  ...",
        "1..3",
        "# tests 6",
        "# suites 2",
        "# pass 4",
        "# fail 1",
        "# cancelled 0",
        "# skipped 1",
        "# todo 0",
      ].join("\n"),
      1,
    );
    expect(realNode26Nested.parsable).toBe(true);
    expect(realNode26Nested.planConsistent).toBe(true);
  });

  it("fails closed (report_unparsable) on duplicate plain leaf IDs from real 2-file Node 26 TAP without file metadata AND rejects lock-checked TAP lacking verifiable relative file identity even when lock hash matches (A1 #5, A2 #8)", () => {
    // 3a. Real Node 26 plain `--test-reporter=tap` across 2 files with identical test name "adds items":
    //     Node's built-in TAP reporter omits file paths on passing tests -> both collapse to identical "adds items".
    //     MUST FAIL CLOSED (report_unparsable) instead of silently passing by multiset count!
    const dir = makeTempDir("cimedic-r10-06-plain-");
    fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "tests", "a.test.mjs"),
      'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("adds items", () => { assert.equal(1 + 1, 3); });\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(dir, "tests", "b.test.mjs"),
      'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("adds items", () => { assert.equal(2 + 2, 4); });\n',
      "utf8",
    );
    const runBase = spawnSync(
      process.execPath,
      ["--test", "--test-reporter=tap", "tests/a.test.mjs", "tests/b.test.mjs"],
      { cwd: dir, encoding: "utf8" },
    );
    expect(runBase.status).toBe(1);
    const parsedBase = createTapParser().parse(runBase.stdout, runBase.status ?? 1);
    expect(parsedBase.planConsistent).toBe(false);

    fs.writeFileSync(
      path.join(dir, "tests", "a.test.mjs"),
      'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("adds items", () => { assert.equal(1 + 1, 2); });\n',
      "utf8",
    );
    const runHead = spawnSync(
      process.execPath,
      ["--test", "--test-reporter=tap", "tests/a.test.mjs", "tests/b.test.mjs"],
      { cwd: dir, encoding: "utf8" },
    );
    expect(runHead.status).toBe(0);
    const parsedHead = createTapParser().parse(runHead.stdout, runHead.status ?? 1);
    expect(parsedHead.planConsistent).toBe(false);

    const cmpPlain = compareBaseAndHeadTests(parsedBase, parsedHead);
    expect(cmpPlain.freshCloneTests).toEqual({ ok: false, detail: "report_unparsable" });
    expect(cmpPlain.noSkipOnlyOrDeleted).toEqual({ ok: false, detail: "report_unparsable" });

    // 3b. Even a single unique test WITHOUT verifiable relative file identity MUST fail closed
    //     when TRUSTED.lock verification (lockCheck) is active, EVEN IF ids_sha256 matches!
    const bareBase = parseTapOutput(
      [
        "TAP version 13",
        "# Subtest: cart",
        "    # Subtest: adds items",
        "    not ok 1 - adds items",
        "    1..1",
        "not ok 1 - cart",
        "1..1",
      ].join("\n"),
      1,
    );
    const bareHead = parseTapOutput(
      [
        "TAP version 13",
        "# Subtest: cart",
        "    # Subtest: adds items",
        "    ok 1 - adds items",
        "    1..1",
        "ok 1 - cart",
        "1..1",
      ].join("\n"),
      0,
    );
    const baseSha = computeIdsSha256(bareBase.tests);
    const headSha = computeIdsSha256(bareHead.tests);
    const cmpBareWithMatchingLock = compareBaseAndHeadTests(bareBase, bareHead, {
      baseIdsSha256: baseSha,
      headIdsSha256: headSha,
      baseExpected: { ids_sha256: baseSha, all_ok: false },
      headExpected: { ids_sha256: headSha, all_ok: true },
    });
    expect(cmpBareWithMatchingLock.freshCloneTests).toEqual({ ok: false, detail: "report_unparsable" });
    expect(cmpBareWithMatchingLock.noSkipOnlyOrDeleted).toEqual({ ok: false, detail: "report_unparsable" });
  });

  it("verifies real 2-file Node 26 identically-named tests end-to-end via NODE_FILE_TAP_REPORTER_PATH + TRUSTED.lock + createReviewExecutors with exact relative file IDs (A1 #5, A2 #8)", async () => {
    const reporterPath = (reviewPublic as unknown as { NODE_FILE_TAP_REPORTER_PATH?: string })
      .NODE_FILE_TAP_REPORTER_PATH;
    expect(typeof reporterPath).toBe("string");
    expect(reporterPath && fs.existsSync(reporterPath)).toBe(true);

    const root = makeTempDir("cimedic-r10-06-e2e-");
    const repoRoot = path.join(root, "repo");
    const fixturesRoot = path.join(repoRoot, "fixtures");
    const fixtureDir = path.join(fixturesRoot, "shop");
    const dataDir = path.join(root, "data");
    const srcRepo = path.join(root, "src-repo");
    fs.mkdirSync(path.join(fixtureDir, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(fixtureDir, "mocks"), { recursive: true });
    fs.mkdirSync(path.join(srcRepo, "src"), { recursive: true });
    fs.mkdirSync(path.join(srcRepo, "tests"), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    fs.writeFileSync(path.join(fixtureDir, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
    fs.mkdirSync(path.join(fixtureDir, "patches"), { recursive: true });
    fs.writeFileSync(path.join(fixtureDir, "patches", "noop.patch"), "diff --git a/a b/a\n", "utf8");
    fs.writeFileSync(path.join(fixtureDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop", patch: "patches/noop.patch" }), "utf8");

    // Two distinct test files BOTH defining unmodified `test("adds items", ...)`!
    fs.writeFileSync(path.join(srcRepo, "src", "a.mjs"), "export function calcA(n) { return n + 1; }\n", "utf8");
    fs.writeFileSync(path.join(srcRepo, "src", "b.mjs"), "export function calcB(n) { return n * 2; }\n", "utf8");
    fs.writeFileSync(
      path.join(srcRepo, "tests", "a.test.mjs"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { calcA } from "../src/a.mjs";',
        'test("adds items", () => { assert.equal(calcA(2), 2); });',
        "",
      ].join("\n"),
      "utf8",
    );
    fs.writeFileSync(
      path.join(srcRepo, "tests", "b.test.mjs"),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { calcB } from "../src/b.mjs";',
        'test("adds items", () => { assert.equal(calcB(2), 4); });',
        "",
      ].join("\n"),
      "utf8",
    );

    runGit(srcRepo, ["init", "--quiet"]);
    runGit(srcRepo, ["add", "-A"]);
    runGit(srcRepo, ["commit", "-m", "base"]);
    const baseCommit = runGit(srcRepo, ["rev-parse", "HEAD"]);
    const baseTree = computeDirectoryTreeHashSync(srcRepo);

    // Direct check on base using real Node 26 + NODE_FILE_TAP_REPORTER_PATH
    const directBaseRun = spawnSync(
      process.execPath,
      ["--test", "--test-reporter", reporterPath!, "tests/a.test.mjs", "tests/b.test.mjs"],
      { cwd: srcRepo, encoding: "utf8" },
    );
    expect(directBaseRun.status).toBe(1);
    const parsedDirectBase = createTapParser().parse(directBaseRun.stdout, directBaseRun.status ?? 1);
    expect(parsedDirectBase.parsable).toBe(true);
    expect(parsedDirectBase.planConsistent).toBe(true);
    expect(parsedDirectBase.tests).toEqual([
      { id: "tests/a.test.mjs :: adds items", status: "not_ok" },
      { id: "tests/b.test.mjs :: adds items", status: "ok" },
    ]);
    expect(directBaseRun.stdout).not.toContain(srcRepo);

    // Fix src/a.mjs on head
    fs.writeFileSync(path.join(srcRepo, "src", "a.mjs"), "export function calcA(n) { return n; }\n", "utf8");
    runGit(srcRepo, ["add", "-A"]);
    runGit(srcRepo, ["commit", "-m", "fix-a"]);
    const headCommit = runGit(srcRepo, ["rev-parse", "HEAD"]);
    const headTree = computeDirectoryTreeHashSync(srcRepo);

    // Direct check on head: both pass with distinct verifiable relative file IDs; dropping b.test.mjs fails specifically on tests/b.test.mjs :: adds items!
    const directHeadRun = spawnSync(
      process.execPath,
      ["--test", "--test-reporter", reporterPath!, "tests/a.test.mjs", "tests/b.test.mjs"],
      { cwd: srcRepo, encoding: "utf8" },
    );
    expect(directHeadRun.status).toBe(0);
    const parsedDirectHead = createTapParser().parse(directHeadRun.stdout, directHeadRun.status ?? 1);
    expect(parsedDirectHead.parsable).toBe(true);
    expect(parsedDirectHead.planConsistent).toBe(true);
    expect(parsedDirectHead.tests).toEqual([
      { id: "tests/a.test.mjs :: adds items", status: "ok" },
      { id: "tests/b.test.mjs :: adds items", status: "ok" },
    ]);

    const directMissingB = spawnSync(
      process.execPath,
      ["--test", "--test-reporter", reporterPath!, "tests/a.test.mjs"],
      { cwd: srcRepo, encoding: "utf8" },
    );
    const parsedMissingB = createTapParser().parse(directMissingB.stdout, directMissingB.status ?? 1);
    const cmpMissingB = compareBaseAndHeadTests(parsedDirectBase, parsedMissingB);
    expect(cmpMissingB.freshCloneTests.ok).toBe(false);
    expect(cmpMissingB.freshCloneTests.detail).toContain("tests/b.test.mjs :: adds items");
    expect(cmpMissingB.noSkipOnlyOrDeleted.ok).toBe(false);
    expect(cmpMissingB.noSkipOnlyOrDeleted.detail).toContain("tests/b.test.mjs :: adds items");

    // End-to-end public createReviewExecutors with real TRUSTED.lock using the exact file-qualified IDs!
    const goalId = "g_01J000000000000000R1006";
    const bareRepo = path.join(dataDir, "repos", `${goalId}.git`);
    fs.mkdirSync(path.dirname(bareRepo), { recursive: true });
    runGit(root, ["clone", "--bare", "--quiet", srcRepo, bareRepo]);

    const argv = [
      process.execPath,
      "--test",
      "--test-reporter",
      reporterPath!,
      "tests/a.test.mjs",
      "tests/b.test.mjs",
    ];
    const argvSha256 = payloadSha256(argv);
    const manifestObj = {
      name: "shop",
      allowed_scope: ["src/**"],
      test_globs: ["tests/**"],
      acceptance: { command_id: "test", argv },
      scenarios: [{ id: "bug1", base_commit: baseCommit, script: "scripts/setup.sh", mock: "mocks/noop.json" }],
    };
    const manifestText = JSON.stringify(manifestObj, null, 2);
    fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), manifestText, "utf8");
    const manifestSha = createHash("sha256").update(manifestText).digest("hex");

    const expectedBaseSha = computeIdsSha256([
      { id: "tests/a.test.mjs :: adds items", status: "not_ok" },
      { id: "tests/b.test.mjs :: adds items", status: "ok" },
    ]);
    const expectedHeadSha = computeIdsSha256([
      { id: "tests/a.test.mjs :: adds items", status: "ok" },
      { id: "tests/b.test.mjs :: adds items", status: "ok" },
    ]);

    const trustedLockPath = path.join(fixturesRoot, "TRUSTED.lock");
    fs.writeFileSync(
      trustedLockPath,
      JSON.stringify(
        {
          entries: [
            {
              name: "shop",
              manifest_sha256: manifestSha,
              scenarios: [
                {
                  id: "bug1",
                  base_commit: baseCommit,
                  base_tree: baseTree,
                  trusted_trees: [headTree],
                  expected: {
                    [baseTree]: { ids_sha256: expectedBaseSha, all_ok: false },
                    [headTree]: { ids_sha256: expectedHeadSha, all_ok: true },
                  },
                },
              ],
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    const goal: GoalSnapshot = {
      goal_id: goalId,
      sandbox_kind: "worktree",
      worker_kind: "mock",
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "bug1",
        base_commit: baseCommit,
        manifest_sha256: manifestSha,
        allowed_scope: ["src/**"],
      },
      acceptance: { command_id: "test", argv_sha256: argvSha256 },
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
      limits_snapshot: {
        guard_output_bytes_max: 4 * 1024 * 1024,
        worker_timeout_ms: 30_000,
        review_timeout_ms: 60_000,
      },
    };

    const { run_review } = createReviewExecutors({
      dataDir,
      repoRoot,
      fixturesRoot,
      trustedLockPath,
      useSeatbelt: false,
      authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
    });
    const progress: EventDraft[] = [];
    const ctx: ExecContext = {
      holder: "disp-r10-06",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn() {
        return { ok: true };
      },
      async appendProgress(drafts) {
        progress.push(...drafts);
      },
      onWake() {
        return () => {};
      },
      async pause() {},
      async nowMs() {
        return Date.now();
      },
      async getGoalSnapshot() {
        return goal;
      },
      async getTaskContext(taskId) {
        return {
          task_id: taskId,
          role: "worker",
          scope_globs: ["src/**"],
          has_worker_started: true,
          has_worker_exited: true,
          start_command: null,
        };
      },
      artifacts: {
        async putArtifact(_g, _k, bytes) {
          return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false };
        },
        async getArtifact() {
          return new Uint8Array(0);
        },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const cmd: ClaimedCommand<RunReviewPayload> = {
      outbox_id: "o_r10_06_rev",
      goal_id: goalId,
      task_id: "t_rev_r10_06",
      kind: "run_review",
      payload: {
        task_id: "t_rev_r10_06",
        base: { kind: "fixture", commit: baseCommit },
        head: headCommit,
        mode: "step",
        plan_version: 1,
        target_task_ids: ["t_w_1"],
      },
      attempts: 1,
      claim_token: "tok_r10_06",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_r10_06",
      goal_kill_requested: false,
      goal_terminal: false,
    };

    const res = await run_review.execute(cmd, ctx);
    expect(res.kind).toBe("complete");
    if (res.kind === "complete") {
      expect(res.drafts[0]?.type).toBe("review.passed");
      const checks = res.drafts[0]?.payload["checks"] as Array<{ id: string; ok: boolean }>;
      expect(checks).toHaveLength(7);
      expect(checks.every((c) => c.ok)).toBe(true);
    }
  }, 25_000);
});
