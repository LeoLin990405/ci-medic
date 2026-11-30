// R11-06 (Auditor 1 #6 / Auditor 2 #7 / C6-REV-05, REV-05a/05b, R48):
// 1. Trusted / lock-checked reviews MUST require a complete, consistent TAP summary (# tests, # suites,
//    # pass, # fail, # cancelled, # skipped, # todo): reject completely missing summary, partial counts,
//    truncated summary lines, and unclosed YAML blocks while keeping real Node 26 reporter output passing.
// 2. Snapshot-anchored TAP file identity: propagate actual executed snapshot_dir from runTrustedCommand
//    through runTrustedStage into tapParser.parse({ allowedRoots: [snapshotDir, copyDir] }), and REJECT
//    any absolute file/location path outside allowedRoots (NEVER fall back to directory markers or basename).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeDirectoryTreeHashSync,
  type ClaimedCommand,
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
      // ignore cleanup races
    }
  }
});

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "R11-06",
  GIT_AUTHOR_EMAIL: "r11-06@local",
  GIT_COMMITTER_NAME: "R11-06",
  GIT_COMMITTER_EMAIL: "r11-06@local",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return (res.stdout ?? "").trim();
}

function buildReviewScenarioFixture(opts: {
  readonly label: string;
  readonly tapMode: "real_snapshot_abs_location" | "forged_outside_location" | "missing_summary";
}) {
  const root = makeTempDir(`cimedic-r11-06-${opts.label}-`);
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

  const scriptLines = [
    'import path from "node:path";',
    'import { fixed } from "../src/val.mjs";',
    "const ok = fixed === true;",
    'console.log("TAP version 13");',
    'console.log("# Subtest: adds items");',
    'console.log(ok ? "ok 1 - adds items" : "not ok 1 - adds items");',
    'console.log("  ---");',
    'console.log("  duration_ms: 0.2");',
    "console.log(\"  type: 'test'\");",
    opts.tapMode === "forged_outside_location"
      ? "console.log(\"  location: '/outside/forged/tests/cart.test.mjs:1:1'\");"
      : 'console.log(`  location: \'${path.join(process.cwd(), "tests/cart.test.mjs")}:1:1\'`);',
    'console.log("  ...");',
    'console.log("1..1");',
  ];
  if (opts.tapMode !== "missing_summary") {
    scriptLines.push(
      'console.log("# tests 1");',
      'console.log("# suites 0");',
      'console.log(ok ? "# pass 1" : "# pass 0");',
      'console.log(ok ? "# fail 0" : "# fail 1");',
      'console.log("# cancelled 0");',
      'console.log("# skipped 0");',
      'console.log("# todo 0");',
    );
  }
  scriptLines.push("process.exit(ok ? 0 : 1);", "");

  fs.writeFileSync(path.join(srcRepo, "src", "val.mjs"), "export const fixed = false;\n", "utf8");
  fs.writeFileSync(path.join(srcRepo, "tests", "cart.test.mjs"), scriptLines.join("\n"), "utf8");
  runGit(srcRepo, ["init", "--quiet"]);
  runGit(srcRepo, ["add", "-A"]);
  runGit(srcRepo, ["commit", "-m", "base"]);
  const baseCommit = runGit(srcRepo, ["rev-parse", "HEAD"]);
  const baseTree = computeDirectoryTreeHashSync(srcRepo);

  fs.writeFileSync(path.join(srcRepo, "src", "val.mjs"), "export const fixed = true;\n", "utf8");
  runGit(srcRepo, ["add", "-A"]);
  runGit(srcRepo, ["commit", "-m", "head"]);
  const headCommit = runGit(srcRepo, ["rev-parse", "HEAD"]);
  const headTree = computeDirectoryTreeHashSync(srcRepo);

  const goalId = `g_01JABCDEFGHJKMNPQRSTVWXY${opts.label.slice(0, 2).toUpperCase().padEnd(2, "6")}`;
  const bareRepo = path.join(dataDir, "repos", `${goalId}.git`);
  fs.mkdirSync(path.dirname(bareRepo), { recursive: true });
  runGit(root, ["clone", "--bare", "--quiet", srcRepo, bareRepo]);

  const argv = [process.execPath, "tests/cart.test.mjs"];
  const argvSha256 = payloadSha256(argv);
  const manifestBytes = Buffer.from(
    JSON.stringify({
      name: "shop",
      allowed_scope: ["src/**"],
      test_globs: ["tests/**"],
      acceptance: { command_id: "test", argv },
      scenarios: [{ id: "s1", base_commit: baseCommit, script: "scripts/setup.sh", mock: "mocks/noop.json" }],
    }),
    "utf8",
  );
  const manifestSha = createHash("sha256").update(manifestBytes).digest("hex");
  fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), manifestBytes);

  const baseIdsSha = computeIdsSha256([{ id: "tests/cart.test.mjs :: adds items", status: "not_ok" }]);
  const headIdsSha = computeIdsSha256([{ id: "tests/cart.test.mjs :: adds items", status: "ok" }]);
  const trustedLockPath = path.join(fixturesRoot, "TRUSTED.lock");
  fs.writeFileSync(
    trustedLockPath,
    JSON.stringify({
      entries: [
        {
          name: "shop",
          manifest_sha256: manifestSha,
          scenarios: [
            {
              id: "s1",
              base_commit: baseCommit,
              base_tree: baseTree,
              trusted_trees: [headTree],
              expected: {
                [baseTree]: { ids_sha256: baseIdsSha, all_ok: false },
                [headTree]: { ids_sha256: headIdsSha, all_ok: true },
              },
            },
          ],
        },
      ],
    }),
    "utf8",
  );

  const goal: GoalSnapshot = {
    goal_id: goalId,
    target: {
      kind: "local-fixture",
      origin: "fixture",
      fixture: "shop",
      scenario: "s1",
      base_commit: baseCommit,
      allowed_scope: ["src/**"],
      manifest_sha256: manifestSha,
    },
    acceptance: { command_id: "test", argv_sha256: argvSha256 },
    limits_snapshot: { worker_timeout_ms: 600_000, review_timeout_ms: 300_000, guard_output_bytes_max: 4194304 },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };

  return { root, repoRoot, fixturesRoot, trustedLockPath, dataDir, goalId, baseCommit, headCommit, goal };
}

describe("R11-06: Mandatory complete TAP summary on trusted reviews and snapshot-anchored file identity", () => {
  it("rejects missing, partial, and truncated TAP summaries on lock-checked / requireSummary reviews while keeping real Node 26 reporter output passing (A1 #6, A2 #7)", () => {
    const completeBase = parseTapOutput(
      [
        "TAP version 13",
        "# Subtest: tests/cart.test.mjs",
        "    # Subtest: adds items",
        "    not ok 1 - adds items",
        "    1..1",
        "not ok 1 - tests/cart.test.mjs",
        "  ---",
        "  type: 'suite'",
        "  ...",
        "1..1",
        "# tests 1",
        "# suites 1",
        "# pass 0",
        "# fail 1",
        "# cancelled 0",
        "# skipped 0",
        "# todo 0",
      ].join("\n"),
      1,
    );
    expect((completeBase as { hasCompleteSummary?: boolean }).hasCompleteSummary).toBe(true);
    expect(completeBase.planConsistent).toBe(true);

    // 1a. Completely missing summary block (exact reproduction of A1 #6 & A2 #7!)
    const missingSummaryTap = [
      "TAP version 13",
      "# Subtest: tests/cart.test.mjs",
      "    # Subtest: adds items",
      "    ok 1 - adds items",
      "    1..1",
      "ok 1 - tests/cart.test.mjs",
      "  ---",
      "  type: 'suite'",
      "  ...",
      "1..1",
    ].join("\n");
    const parsedMissing = parseTapOutput(missingSummaryTap, 0);
    expect((parsedMissing as { hasCompleteSummary?: boolean }).hasCompleteSummary).toBe(false);
    const parsedMissingStrict = parseTapOutput(missingSummaryTap, 0, {
      requireSummary: true,
    } as Parameters<typeof parseTapOutput>[2]);
    expect(parsedMissingStrict.planConsistent).toBe(false);

    const baseSha = computeIdsSha256(completeBase.tests);
    const headSha = computeIdsSha256(parsedMissing.tests);
    const cmpMissing = compareBaseAndHeadTests(completeBase, parsedMissing, {
      baseIdsSha256: baseSha,
      headIdsSha256: headSha,
      baseExpected: { ids_sha256: baseSha, all_ok: false },
      headExpected: { ids_sha256: headSha, all_ok: true },
    });
    expect(cmpMissing.freshCloneTests).toEqual({ ok: false, detail: "report_unparsable" });
    expect(cmpMissing.noSkipOnlyOrDeleted).toEqual({ ok: false, detail: "report_unparsable" });

    // 1b. Partial summary (only # tests & # pass, missing # suites/# fail/# cancelled/# skipped/# todo)
    const partialSummaryTap = [
      missingSummaryTap,
      "# tests 1",
      "# pass 1",
    ].join("\n");
    const parsedPartial = parseTapOutput(partialSummaryTap, 0);
    expect(parsedPartial.planConsistent).toBe(false);
    expect((parsedPartial as { hasCompleteSummary?: boolean }).hasCompleteSummary).toBe(false);
    const cmpPartial = compareBaseAndHeadTests(completeBase, parsedPartial, {
      baseIdsSha256: baseSha,
      headIdsSha256: headSha,
      baseExpected: { ids_sha256: baseSha, all_ok: false },
      headExpected: { ids_sha256: headSha, all_ok: true },
    });
    expect(cmpPartial.freshCloneTests).toEqual({ ok: false, detail: "report_unparsable" });

    // 1c. Truncated summary trailing line (`# todo` cut off before number)
    const truncatedSummaryTap = [
      missingSummaryTap,
      "# tests 1",
      "# suites 1",
      "# pass 1",
      "# fail 0",
      "# cancelled 0",
      "# skipped 0",
      "# todo",
    ].join("\n");
    const parsedTrunc = parseTapOutput(truncatedSummaryTap, 0);
    expect(parsedTrunc.planConsistent).toBe(false);
    expect((parsedTrunc as { hasCompleteSummary?: boolean }).hasCompleteSummary).toBe(false);

    // 1d. Unclosed YAML block truncated at EOF
    const unclosedYamlTap = [
      "TAP version 13",
      "# Subtest: tests/cart.test.mjs",
      "    # Subtest: adds items",
      "    ok 1 - adds items",
      "    1..1",
      "ok 1 - tests/cart.test.mjs",
      "1..1",
      "  ---",
      "  type: 'suite'",
    ].join("\n");
    expect(parseTapOutput(unclosedYamlTap, 0).planConsistent).toBe(false);

    // 1e. Positive control: real Node 26 test run with NODE_FILE_TAP_REPORTER_PATH passes complete summary!
    const reporterPath = (reviewPublic as unknown as { NODE_FILE_TAP_REPORTER_PATH?: string }).NODE_FILE_TAP_REPORTER_PATH!;
    const realDir = makeTempDir("cimedic-r11-06-real-");
    fs.mkdirSync(path.join(realDir, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(realDir, "tests", "ok.test.mjs"),
      'import test from "node:test";\nimport assert from "node:assert/strict";\ntest("passes", () => { assert.equal(1, 1); });\n',
      "utf8",
    );
    const realRun = spawnSync(
      process.execPath,
      ["--test", `--test-reporter=${reporterPath}`, "tests/ok.test.mjs"],
      { cwd: realDir, encoding: "utf8" },
    );
    expect(realRun.status).toBe(0);
    const parsedReal = createTapParser().parse(realRun.stdout, 0, {
      allowedRoots: [realDir],
      requireSummary: true,
    } as Parameters<ReturnType<typeof createTapParser>["parse"]>[2]);
    expect(parsedReal.parsable).toBe(true);
    expect(parsedReal.planConsistent).toBe(true);
    expect((parsedReal as { hasCompleteSummary?: boolean }).hasCompleteSummary).toBe(true);
    expect(parsedReal.hasFileIdentity).toBe(true);
  });

  it("anchors absolute TAP file/location paths strictly to allowedRoots/rootDir and rejects out-of-root paths without falling back to markers or basename (A2 #7)", () => {
    const allowedRoot = "/tmp/cimedic-snap-real-123/copy";

    const makeLocationTap = (loc: string) =>
      [
        "TAP version 13",
        "# Subtest: adds items",
        "ok 1 - adds items",
        "  ---",
        "  type: 'test'",
        `  location: '${loc}'`,
        "  ...",
        "1..1",
        "# tests 1",
        "# suites 0",
        "# pass 1",
        "# fail 0",
        "# cancelled 0",
        "# skipped 0",
        "# todo 0",
      ].join("\n");

    // 1. Inside allowedRoot -> resolves cleanly to relative path!
    const inRoot = parseTapOutput(makeLocationTap(`${allowedRoot}/tests/cart.test.mjs:3:1`), 0, {
      allowedRoots: [allowedRoot],
      requireSummary: true,
    } as Parameters<typeof parseTapOutput>[2]);
    expect(inRoot.planConsistent).toBe(true);
    expect(inRoot.hasFileIdentity).toBe(true);
    expect(inRoot.tests).toEqual([{ id: "tests/cart.test.mjs :: adds items", status: "ok" }]);

    // 2. Outside allowedRoot EVEN WITH `/tests/` directory marker -> MUST NOT fall back to KNOWN_TEST_ROOT_MARKERS!
    const outsideWithMarker = parseTapOutput(makeLocationTap("/outside/attacker/tests/cart.test.mjs:3:1"), 0, {
      allowedRoots: [allowedRoot],
      requireSummary: true,
    } as Parameters<typeof parseTapOutput>[2]);
    expect(outsideWithMarker.hasFileIdentity).toBe(false);
    expect(outsideWithMarker.planConsistent).toBe(false);

    // 3. Outside allowedRoot WITHOUT marker -> MUST NOT fall back to basename (`cart.test.mjs`)!
    const outsideNoMarker = parseTapOutput(makeLocationTap("/etc/evil/cart.test.mjs:3:1"), 0, {
      allowedRoots: [allowedRoot],
      requireSummary: true,
    } as Parameters<typeof parseTapOutput>[2]);
    expect(outsideNoMarker.hasFileIdentity).toBe(false);
    expect(outsideNoMarker.planConsistent).toBe(false);

    // 4. Relative path escaping via `..` -> MUST be rejected!
    const traversal = parseTapOutput(makeLocationTap("../outside/cart.test.mjs:3:1"), 0, {
      allowedRoots: [allowedRoot],
      requireSummary: true,
    } as Parameters<typeof parseTapOutput>[2]);
    expect(traversal.hasFileIdentity).toBe(false);
    expect(traversal.planConsistent).toBe(false);
  });

  it("propagates actual executed snapshot_dir through runTrustedCommand -> run_review and rejects forged outside-root locations or summary-less TAP end-to-end (A1 #6, A2 #7)", async () => {
    async function runScenario(tapMode: "real_snapshot_abs_location" | "forged_outside_location" | "missing_summary", label: string) {
      const fx = buildReviewScenarioFixture({ label, tapMode });
      const { run_review } = createReviewExecutors({
        dataDir: fx.dataDir,
        repoRoot: fx.repoRoot,
        fixturesRoot: fx.fixturesRoot,
        trustedLockPath: fx.trustedLockPath,
        useSeatbelt: false,
        authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
      });
      const cmd: ClaimedCommand<RunReviewPayload> = {
        outbox_id: `o_01JABCDEFGHJKMNPQRSTVWXY${label.slice(0, 2).toUpperCase().padEnd(2, "6")}`,
        goal_id: fx.goalId,
        task_id: `t_01JABCDEFGHJKMNPQRSTVWXY${label.slice(0, 2).toUpperCase().padEnd(2, "6")}`,
        kind: "run_review",
        payload: {
          task_id: `t_01JABCDEFGHJKMNPQRSTVWXY${label.slice(0, 2).toUpperCase().padEnd(2, "6")}`,
          base: { kind: "fixture", commit: fx.baseCommit },
          head: fx.headCommit,
          mode: "step",
          plan_version: 1,
          target_task_ids: ["t_01JABCDEFGHJKMNPQRSTVWXY99"],
        },
        attempts: 1,
        claim_token: `tok_${label}`,
        claimed_at: new Date().toISOString(),
        enqueued_event_id: `e_01JABCDEFGHJKMNPQRSTVWXY${label.slice(0, 2).toUpperCase().padEnd(2, "6")}`,
        goal_kill_requested: false,
        goal_terminal: false,
      };
      const ctx: ExecContext = {
        holder: `disp-${label}`,
        host_id: "host-a",
        signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
        async assertLive() {
          return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
        },
        async beginSpawn() { return { ok: true }; },
        async appendProgress() {},
        onWake() { return () => {}; },
        async pause() {},
        async nowMs() { return Date.now(); },
        async getGoalSnapshot() { return fx.goal; },
        async getTaskContext(tid) {
          return {
            task_id: tid,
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
          async getArtifact() { return new Uint8Array(0); },
        },
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        scope: { register() {} },
      };
      return run_review.execute(cmd, ctx);
    }

    // A: Real absolute location inside the ACTUAL executed snapshot_dir + complete summary -> review.passed!
    const resRealSnap = await runScenario("real_snapshot_abs_location", "ok");
    expect(resRealSnap.kind).toBe("complete");
    if (resRealSnap.kind === "complete") {
      expect(resRealSnap.drafts[0]?.type).toBe("review.passed");
    }

    // B: Forged absolute location outside executed snapshot_dir -> review.rejected(report_unparsable)!
    const resForged = await runScenario("forged_outside_location", "fg");
    expect(resForged.kind).toBe("complete");
    if (resForged.kind === "complete") {
      expect(resForged.drafts[0]?.type).toBe("review.rejected");
      const checks = (resForged.drafts[0]?.payload["checks"] ?? []) as Array<{ id: string; ok: boolean; detail: string }>;
      expect(checks.find((c) => c.id === "fresh_clone_tests")).toEqual({
        id: "fresh_clone_tests",
        ok: false,
        detail: "report_unparsable",
      });
    }

    // C: Missing TAP summary block with matching lock ids_sha256 -> review.rejected(report_unparsable)!
    const resMissingSum = await runScenario("missing_summary", "ms");
    expect(resMissingSum.kind).toBe("complete");
    if (resMissingSum.kind === "complete") {
      expect(resMissingSum.drafts[0]?.type).toBe("review.rejected");
      const checks = (resMissingSum.drafts[0]?.payload["checks"] ?? []) as Array<{ id: string; ok: boolean; detail: string }>;
      expect(checks.find((c) => c.id === "fresh_clone_tests")).toEqual({
        id: "fresh_clone_tests",
        ok: false,
        detail: "report_unparsable",
      });
    }
  }, 60_000);
});
