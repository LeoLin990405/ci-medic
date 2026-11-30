// R9-05 (A1 #8, A2 #4, A2 Imp #2 / Q-C6-D-14):
// 1. Propagate verified fixture manifest `test_globs` per-run into BOTH review copy preparation
//    (head test replacement) AND Stage 1 static `tests_untouched` check.
// 2. Enforce mandatory `computeIdsSha256` / TRUSTED.lock expectation checks across public
//    `createReviewExecutor` / `createRunReviewExecutor` (and fail closed in application factory if omitted).
// 3. Preserve distinct file identities in TAP parsing when multiple test files share identical test names
//    (both real Node 26 `--test-reporter=tap` output and flat TAP with YAML `location:`/`file:` metadata).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeDirectoryTreeHashSync,
  type ClaimedCommand,
  type EventDraft,
  type ExecContext,
  type GoalSnapshot,
} from "../../../src/execution/index.js";
import {
  compareBaseAndHeadTests,
  computeIdsSha256,
  createDefaultReviewTrustVerifier,
  createFsReviewCopyPreparer,
  createFsReviewMetaPort,
  createReviewExecutor,
  createReviewExecutors,
  createTapParser,
  createTrustedReviewCommandRunner,
  parseTapOutput,
  type RunReviewPayload,
} from "../../../src/review/index.js";
import { createRunReviewExecutor as createRawAppReviewExecutor } from "../../../src/review/application/run-review-executor.js";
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
  vi.restoreAllMocks();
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
  GIT_AUTHOR_NAME: "R9-05",
  GIT_AUTHOR_EMAIL: "r9-05@local",
  GIT_COMMITTER_NAME: "R9-05",
  GIT_COMMITTER_EMAIL: "r9-05@local",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return (res.stdout ?? "").trim();
}

function buildReviewFixture(opts: {
  readonly customTestDir?: string;
  readonly manifestTestGlobs?: readonly string[];
  readonly modifyTestInHead?: boolean;
  readonly sentinelPath?: string;
  readonly headLockMode?: "valid" | "missing_expected" | "wrong_hash" | "all_ok_false";
}) {
  const testDir = opts.customTestDir ?? "tests";
  const testFileRel = `${testDir}/verify.mjs`;
  const root = makeTempDir("cimedic-r9-05-");
  const repoRoot = path.join(root, "repo");
  const fixturesRoot = path.join(repoRoot, "fixtures");
  const fixtureDir = path.join(fixturesRoot, "shop");
  const dataDir = path.join(root, "data");
  const srcRepo = path.join(root, "src-repo");
  fs.mkdirSync(path.join(fixtureDir, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(fixtureDir, "mocks"), { recursive: true });
  fs.mkdirSync(path.join(srcRepo, "src"), { recursive: true });
  fs.mkdirSync(path.join(srcRepo, testDir), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  fs.writeFileSync(path.join(fixtureDir, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
  fs.mkdirSync(path.join(fixtureDir, "patches"), { recursive: true });
  fs.writeFileSync(path.join(fixtureDir, "patches", "noop.patch"), "diff --git a/a b/a\n", "utf8");
  fs.writeFileSync(path.join(fixtureDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop", patch: "patches/noop.patch" }), "utf8");

  const sentinelHook = opts.sentinelPath
    ? `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(opts.sentinelPath)}, "EXECUTED");\n`
    : "";

  const baseTestSource = [
    sentinelHook,
    'import { total } from "../src/cart.mjs";',
    "const ok = total(2) === 2;",
    'console.log("TAP version 13");',
    `console.log("# Subtest: ${testFileRel}");`,
    'console.log("    # Subtest: adds items");',
    'console.log(ok ? "    ok 1 - adds items" : "    not ok 1 - adds items");',
    'console.log("    1..1");',
    `console.log(ok ? "ok 1 - ${testFileRel}" : "not ok 1 - ${testFileRel}");`,
    'console.log("1..1");',
    'console.log("# tests 1");',
    'console.log("# suites 0");',
    'console.log(ok ? "# pass 1" : "# pass 0");',
    'console.log(ok ? "# fail 0" : "# fail 1");',
    'console.log("# cancelled 0");',
    'console.log("# skipped 0");',
    'console.log("# todo 0");',
    "process.exit(ok ? 0 : 1);",
    "",
  ].join("\n");

  fs.writeFileSync(path.join(srcRepo, "src", "cart.mjs"), "export function total(n) { return n + 1; }\n", "utf8");
  fs.writeFileSync(path.join(srcRepo, testFileRel), baseTestSource, "utf8");

  runGit(srcRepo, ["init", "--quiet"]);
  runGit(srcRepo, ["add", "-A"]);
  runGit(srcRepo, ["commit", "-m", "base"]);
  const baseCommit = runGit(srcRepo, ["rev-parse", "HEAD"]);
  const baseTree = computeDirectoryTreeHashSync(srcRepo);

  fs.writeFileSync(path.join(srcRepo, "src", "cart.mjs"), "export function total(n) { return n; }\n", "utf8");
  if (opts.modifyTestInHead) {
    fs.writeFileSync(
      path.join(srcRepo, testFileRel),
      [
        sentinelHook,
        'console.log("TAP version 13");',
        `console.log("# Subtest: ${testFileRel}");`,
        'console.log("    # Subtest: adds items");',
        'console.log("    ok 1 - adds items");',
        'console.log("    1..1");',
        `console.log("ok 1 - ${testFileRel}");`,
        'console.log("1..1");',
        'console.log("# tests 1");',
        'console.log("# suites 0");',
        'console.log("# pass 1");',
        'console.log("# fail 0");',
        'console.log("# cancelled 0");',
        'console.log("# skipped 0");',
        'console.log("# todo 0");',
        "process.exit(0);",
        "",
      ].join("\n"),
      "utf8",
    );
  }
  runGit(srcRepo, ["add", "-A"]);
  runGit(srcRepo, ["commit", "-m", "head"]);
  const headCommit = runGit(srcRepo, ["rev-parse", "HEAD"]);
  const headTree = computeDirectoryTreeHashSync(srcRepo);

  // Clone into bare repo under dataDir/repos/<goalId>.git
  const goalId = "g_01J000000000000000000R905";
  const bareRepo = path.join(dataDir, "repos", `${goalId}.git`);
  fs.mkdirSync(path.dirname(bareRepo), { recursive: true });
  runGit(root, ["clone", "--bare", srcRepo, bareRepo]);

  const argv = [process.execPath, testFileRel];
  const argvSha256 = payloadSha256(argv);
  const manifestObj: Record<string, unknown> = {
    name: "shop",
    allowed_scope: ["src/**", `${testDir}/**`],
    acceptance: { command_id: "test", argv },
    scenarios: [{ id: "bug1", base_commit: baseCommit, script: "scripts/setup.sh", mock: "mocks/noop.json" }],
  };
  if (opts.manifestTestGlobs !== undefined) {
    manifestObj["test_globs"] = opts.manifestTestGlobs;
  }
  const manifestText = JSON.stringify(manifestObj, null, 2);
  fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), manifestText, "utf8");
  const manifestSha = createHash("sha256").update(manifestText).digest("hex");

  const baseIdsSha = computeIdsSha256([{ id: `${testFileRel} :: adds items`, status: "not_ok" }]);
  const headIdsSha = computeIdsSha256([{ id: `${testFileRel} :: adds items`, status: "ok" }]);

  let expected: Record<string, { ids_sha256: string; all_ok: boolean }> | undefined = {
    [baseTree]: { ids_sha256: baseIdsSha, all_ok: false },
    [headTree]: { ids_sha256: headIdsSha, all_ok: true },
  };
  if (opts.headLockMode === "missing_expected") {
    expected = undefined;
  } else if (opts.headLockMode === "wrong_hash") {
    expected = {
      [baseTree]: { ids_sha256: baseIdsSha, all_ok: false },
      [headTree]: { ids_sha256: "f".repeat(64), all_ok: true },
    };
  } else if (opts.headLockMode === "all_ok_false") {
    expected = {
      [baseTree]: { ids_sha256: baseIdsSha, all_ok: false },
      [headTree]: { ids_sha256: headIdsSha, all_ok: false },
    };
  }

  const lockObj = {
    fixtures: [
      {
        name: "shop",
        manifest_sha256: manifestSha,
        scenarios: [
          {
            id: "bug1",
            base_commit: baseCommit,
            base_tree: baseTree,
            trusted_trees: [headTree],
            ...(expected ? { expected } : {}),
          },
        ],
      },
    ],
  };
  const trustedLockPath = path.join(fixturesRoot, "TRUSTED.lock");
  fs.writeFileSync(trustedLockPath, JSON.stringify(lockObj, null, 2), "utf8");

  const goal: GoalSnapshot = {
    goal_id: goalId,
    status: "running",
    sandbox_kind: "worktree",
    worker_kind: "mock",
    target: {
      origin: "fixture",
      fixture: "shop",
      scenario: "bug1",
      base_commit: baseCommit,
      manifest_sha256: manifestSha,
      allowed_scope: ["src/**", `${testDir}/**`],
    },
    acceptance: { command_id: "test", argv_sha256: argvSha256 },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    limits_snapshot: {
      guard_output_bytes_max: 4 * 1024 * 1024,
      worker_timeout_ms: 30_000,
    },
  };

  return {
    root,
    repoRoot,
    fixturesRoot,
    trustedLockPath,
    dataDir,
    goal,
    goalId,
    baseCommit,
    headCommit,
    baseTree,
    headTree,
  };
}

function makeReviewCmd(
  goalId: string,
  baseCommit: string,
  headCommit: string,
  outboxId = "o_01J00000000000000000R905",
): ClaimedCommand<RunReviewPayload> {
  return {
    outbox_id: outboxId,
    goal_id: goalId,
    task_id: "t_01J00000000000000000R905",
    kind: "run_review",
    attempts: 1,
    claim_token: "tok_r9_05",
    claimed_at: new Date().toISOString(),
    enqueued_event_id: "e_01J00000000000000000R905",
    goal_kill_requested: false,
    goal_terminal: false,
    payload: {
      task_id: "t_01J00000000000000000R905",
      base: { kind: "fixture", commit: baseCommit },
      head: headCommit,
      mode: "step",
      plan_version: 1,
      target_task_ids: ["t_01J00000000000000000WORK"],
      scope_globs: ["src/**", "spec_checks/**"],
    },
  };
}

function makeExecCtx(goal: GoalSnapshot): {
  ctx: ExecContext;
  readonly beginSpawnCalls: number;
  disposers: Array<() => Promise<void> | void>;
} {
  let beginSpawnCalls = 0;
  const disposers: Array<() => Promise<void> | void> = [];
  const ctx: ExecContext = {
    holder: "disp-r9-05",
    host_id: "host-a",
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    scope: {
      register(d) {
        disposers.push(() => d.dispose());
      },
    },
    async assertLive() {
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async getGoalSnapshot() {
      return goal;
    },
    async getTaskContext(tid) {
      return {
        task_id: tid,
        role: "worker",
        scope_globs: ["src/**", "spec_checks/**"],
        has_worker_started: true,
        has_worker_exited: true,
        start_command: null,
      };
    },
    async appendProgress(_drafts: readonly EventDraft[]) {},
    async beginSpawn() {
      beginSpawnCalls += 1;
      return { ok: true };
    },
    artifacts: {
      async putArtifact(_g, _k, bytes) {
        return { sha256: "0".repeat(64), bytes: bytes.byteLength, duplicate: false };
      },
      async getArtifact() {
        return new Uint8Array(0);
      },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    onWake: () => () => {},
    async pause() {},
    async nowMs() {
      return Date.now();
    },
  };
  return {
    ctx,
    get beginSpawnCalls() {
      return beginSpawnCalls;
    },
    disposers,
  };
}

describe("R9-05: manifest test_globs propagation, mandatory lock check, and multi-file TAP IDs", () => {
  it("propagates verified manifest test_globs into BOTH Stage 1 tests_untouched and head test replacement (A2 #4)", async () => {
    const sentinel = path.join(makeTempDir("cimedic-r9-05-sent-"), "executed.txt");
    const fx = buildReviewFixture({
      customTestDir: "spec_checks",
      manifestTestGlobs: ["spec_checks/**"],
      modifyTestInHead: true,
      sentinelPath: sentinel,
    });

    const realPreparer = createFsReviewCopyPreparer({ dataDir: fx.dataDir });
    const seenTestGlobs: Array<readonly string[] | undefined> = [];
    const spyingPreparer = {
      async prepareCopies(params: Parameters<typeof realPreparer.prepareCopies>[0]) {
        seenTestGlobs.push(params.testGlobs);
        return realPreparer.prepareCopies(params);
      },
    };

    // Deliberately omit `testGlobs` at executor construction — MUST come from verified cimedic.json!
    const { run_review } = createReviewExecutors({
      dataDir: fx.dataDir,
      repoRoot: fx.repoRoot,
      fixturesRoot: fx.fixturesRoot,
      trustedLockPath: fx.trustedLockPath,
      useSeatbelt: false,
      authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
      copyPreparer: spyingPreparer,
    });

    const env = makeExecCtx(fx.goal);
    try {
      const res = await run_review.execute(makeReviewCmd(fx.goalId, fx.baseCommit, fx.headCommit), env.ctx);
      expect(res.kind).toBe("complete");
      if (res.kind !== "complete") return;

      // 1. Copy preparer received manifest test_globs so head test replacement covers custom dir
      expect(seenTestGlobs).toEqual([["spec_checks/**"]]);

      // 2. Stage 1 static check caught modification under custom test_globs with ZERO runs
      const draft = res.drafts[0];
      expect(draft?.type).toBe("review.rejected");
      const payload = draft?.payload as {
        outcome?: string;
        checks?: Array<{ id: string; ok: boolean; detail: string }>;
      };
      expect(payload.outcome).toBe("checks_failed");
      const testsUntouched = payload.checks?.find((c) => c.id === "tests_untouched");
      expect(testsUntouched?.ok).toBe(false);
      expect(testsUntouched?.detail).toContain("spec_checks/verify.mjs");
      expect(env.beginSpawnCalls).toBe(0);
      expect(fs.existsSync(sentinel)).toBe(false);
    } finally {
      for (const d of env.disposers) await d();
    }
  }, 15_000);

  it("enforces TRUSTED.lock expected verification via public createReviewExecutor even when computeIdsSha256 is omitted (A1 #8)", async () => {
    for (const [mode, expectedDetail] of [
      ["missing_expected", "no lock expectation"],
      ["wrong_hash", "result_mismatch_with_lock"],
      ["all_ok_false", "lock expectation indicates failing tests"],
    ] as const) {
      const fx = buildReviewFixture({ headLockMode: mode });
      const copyPreparer = createFsReviewCopyPreparer({ dataDir: fx.dataDir });
      const trustedCommandRunner = createTrustedReviewCommandRunner({
        dataDir: fx.dataDir,
        repoRoot: fx.repoRoot,
        fixturesRoot: fx.fixturesRoot,
        trustedLockPath: fx.trustedLockPath,
        useSeatbelt: false,
        authoritativeTaskStarts: async () => ({ status: "ok" as const, starts: [] }),
      });
      const meta = createFsReviewMetaPort({
        dataDir: fx.dataDir,
        authoritativeTaskStarts: async () => ({ status: "ok" as const, starts: [] }),
      });
      const verifyReviewTrust = createDefaultReviewTrustVerifier({
        repoRoot: fx.repoRoot,
        fixturesRoot: fx.fixturesRoot,
        trustedLockPath: fx.trustedLockPath,
      });

      // Public createReviewExecutor called WITHOUT passing `computeIdsSha256`!
      const executor = createReviewExecutor({
        copyPreparer,
        trustedCommandRunner,
        meta,
        verifyReviewTrust,
      });

      const env = makeExecCtx(fx.goal);
      try {
        const res = await executor.execute(makeReviewCmd(fx.goalId, fx.baseCommit, fx.headCommit), env.ctx);
        expect(res.kind).toBe("complete");
        if (res.kind !== "complete") continue;
        const draft = res.drafts[0];
        expect(draft?.type).toBe("review.rejected");
        const checks = (draft?.payload as { checks?: Array<{ id: string; ok: boolean; detail: string }> }).checks;
        const fresh = checks?.find((c) => c.id === "fresh_clone_tests");
        expect(fresh?.ok).toBe(false);
        expect(fresh?.detail).toBe(expectedDetail);
      } finally {
        for (const d of env.disposers) await d();
      }
    }

    // Direct application factory WITHOUT computeIdsSha256 must fail closed BEFORE beginSpawn!
    const fxFailClosed = buildReviewFixture({ headLockMode: "valid" });
    const rawExec = createRawAppReviewExecutor({
      copyPreparer: createFsReviewCopyPreparer({ dataDir: fxFailClosed.dataDir }),
      trustedCommandRunner: createTrustedReviewCommandRunner({
        dataDir: fxFailClosed.dataDir,
        useSeatbelt: false,
        authoritativeTaskStarts: async () => ({ status: "ok" as const, starts: [] }),
      }),
      meta: createFsReviewMetaPort({
        dataDir: fxFailClosed.dataDir,
        authoritativeTaskStarts: async () => ({ status: "ok" as const, starts: [] }),
      }),
      verifyReviewTrust: createDefaultReviewTrustVerifier({
        repoRoot: fxFailClosed.repoRoot,
        fixturesRoot: fxFailClosed.fixturesRoot,
        trustedLockPath: fxFailClosed.trustedLockPath,
      }),
    });
    const envRaw = makeExecCtx(fxFailClosed.goal);
    try {
      const resRaw = await rawExec.execute(
        makeReviewCmd(fxFailClosed.goalId, fxFailClosed.baseCommit, fxFailClosed.headCommit),
        envRaw.ctx,
      );
      expect(resRaw.kind).toBe("dead");
      if (resRaw.kind === "dead") {
        expect(resRaw.error_code).toBe("sandbox_unavailable");
      }
      expect(envRaw.beginSpawnCalls).toBe(0);
    } finally {
      for (const d of envRaw.disposers) await d();
    }
  }, 60_000);

  it("discriminates identically named tests across multiple files in real Node 26 TAP and YAML location/file TAP (A2 Imp #2 / Q-C6-D-14)", () => {
    // 1. Real Node 26 `node --test --test-reporter=tap` across two files with the SAME test name:
    //    (a) Without file identity (plain top-level `test("adds items")`): both collapse to identical
    //        leaf ID "adds items" -> MUST fail closed (`planConsistent: false`, `report_unparsable`).
    //    (b) With file-qualified suites (`describe("tests/a.test.mjs", ...)` / `describe("tests/b.test.mjs", ...)`):
    //        real Node 26 emits distinct verifiable relative file IDs, passes when fixed, and identifies
    //        the exact missing file when `b.test.mjs` is deleted!
    const dir = makeTempDir("cimedic-r9-05-tap-");
    fs.mkdirSync(path.join(dir, "tests"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "tests", "a.test.mjs"),
      'import { describe, it } from "node:test";\nimport assert from "node:assert/strict";\ndescribe("tests/a.test.mjs", () => { it("adds items", () => { assert.equal(1 + 1, 3); }); });\n',
      "utf8",
    );
    fs.writeFileSync(
      path.join(dir, "tests", "b.test.mjs"),
      'import { describe, it } from "node:test";\nimport assert from "node:assert/strict";\ndescribe("tests/b.test.mjs", () => { it("adds items", () => { assert.equal(2 + 2, 4); }); });\n',
      "utf8",
    );
    const runBase = spawnSync(
      process.execPath,
      ["--test", "--test-reporter=tap", "tests/a.test.mjs", "tests/b.test.mjs"],
      { cwd: dir, encoding: "utf8" },
    );
    expect(runBase.status).toBe(1);
    const parsedRealBase = createTapParser().parse(runBase.stdout, runBase.status ?? 1);
    expect(parsedRealBase.parsable).toBe(true);
    expect(parsedRealBase.planConsistent).toBe(true);
    expect(parsedRealBase.tests).toHaveLength(2);
    expect(new Set(parsedRealBase.tests.map((t) => t.id))).toEqual(
      new Set(["tests/a.test.mjs :: adds items", "tests/b.test.mjs :: adds items"]),
    );

    fs.writeFileSync(
      path.join(dir, "tests", "a.test.mjs"),
      'import { describe, it } from "node:test";\nimport assert from "node:assert/strict";\ndescribe("tests/a.test.mjs", () => { it("adds items", () => { assert.equal(1 + 1, 2); }); });\n',
      "utf8",
    );
    const runHead = spawnSync(
      process.execPath,
      ["--test", "--test-reporter=tap", "tests/a.test.mjs", "tests/b.test.mjs"],
      { cwd: dir, encoding: "utf8" },
    );
    expect(runHead.status).toBe(0);
    const parsedRealHead = createTapParser().parse(runHead.stdout, runHead.status ?? 1);
    expect(parsedRealHead.tests).toHaveLength(2);
    const cmpRealOk = compareBaseAndHeadTests(parsedRealBase, parsedRealHead);
    expect(cmpRealOk.freshCloneTests.ok).toBe(true);
    expect(cmpRealOk.noSkipOnlyOrDeleted.ok).toBe(true);

    const runHeadDeleted = spawnSync(
      process.execPath,
      ["--test", "--test-reporter=tap", "tests/a.test.mjs"],
      { cwd: dir, encoding: "utf8" },
    );
    const parsedRealDeleted = createTapParser().parse(runHeadDeleted.stdout, runHeadDeleted.status ?? 1);
    const cmpRealDeleted = compareBaseAndHeadTests(parsedRealBase, parsedRealDeleted);
    expect(cmpRealDeleted.freshCloneTests.ok).toBe(false);
    expect(cmpRealDeleted.freshCloneTests.detail).toContain("tests/b.test.mjs :: adds items");
    expect(cmpRealDeleted.noSkipOnlyOrDeleted.ok).toBe(false);

    // 2. Flat TAP where outer `# Subtest: <file>` is absent and file identity arrives in YAML `location:`
    //    across two DIFFERENT snapshot roots (/tmp/snap-base-111 vs /tmp/snap-head-222)
    const baseFlatTap = [
      "TAP version 13",
      "# Subtest: adds items",
      "not ok 1 - adds items",
      "  ---",
      "  duration_ms: 0.2",
      "  type: 'test'",
      "  location: '/tmp/snap-base-111/tests/a.test.mjs:3:1'",
      "  ...",
      "# Subtest: adds items",
      "ok 2 - adds items",
      "  ---",
      "  duration_ms: 0.2",
      "  type: 'test'",
      "  location: '/tmp/snap-base-111/tests/b.test.mjs:3:1'",
      "  ...",
      "1..2",
    ].join("\n");

    const headFlatTap = [
      "TAP version 13",
      "# Subtest: adds items",
      "ok 1 - adds items",
      "  ---",
      "  duration_ms: 0.2",
      "  type: 'test'",
      "  location: '/tmp/snap-head-222/tests/a.test.mjs:3:1'",
      "  ...",
      "# Subtest: adds items",
      "ok 2 - adds items",
      "  ---",
      "  duration_ms: 0.2",
      "  type: 'test'",
      "  location: '/tmp/snap-head-222/tests/b.test.mjs:3:1'",
      "  ...",
      "1..2",
    ].join("\n");

    const parsedBase = parseTapOutput(baseFlatTap, 1);
    const parsedHead = parseTapOutput(headFlatTap, 0);
    expect(parsedBase.tests).toHaveLength(2);
    expect(new Set(parsedBase.tests.map((t) => t.id)).size).toBe(2);
    expect(parsedBase.tests.map((t) => t.id)).toEqual(parsedHead.tests.map((t) => t.id));
    expect(parsedBase.tests[0]?.id).toContain("a.test.mjs");
    expect(parsedBase.tests[1]?.id).toContain("b.test.mjs");
    // Must not leak absolute temp snapshot path into IDs
    expect(parsedBase.tests[0]?.id).not.toContain("snap-base-111");

    // Passing comparison when both files pass on head
    const cmpOk = compareBaseAndHeadTests(parsedBase, parsedHead);
    expect(cmpOk.freshCloneTests.ok).toBe(true);
    expect(cmpOk.noSkipOnlyOrDeleted.ok).toBe(true);

    // Deleting b.test.mjs on head (leaving only a.test.mjs) MUST fail missing identity!
    const headDeletedB = parseTapOutput(
      [
        "TAP version 13",
        "# Subtest: adds items",
        "ok 1 - adds items",
        "  ---",
        "  duration_ms: 0.2",
        "  type: 'test'",
        "  location: '/tmp/snap-head-222/tests/a.test.mjs:3:1'",
        "  ...",
        "1..1",
      ].join("\n"),
      0,
    );
    const cmpMissing = compareBaseAndHeadTests(parsedBase, headDeletedB);
    expect(cmpMissing.freshCloneTests.ok).toBe(false);
    expect(cmpMissing.noSkipOnlyOrDeleted.ok).toBe(false);

    // 3. Flat TAP with explicit YAML `file:` field
    const fileTap = [
      "TAP version 13",
      "# Subtest: adds items",
      "ok 1 - adds items",
      "  ---",
      "  file: 'tests/a.test.mjs'",
      "  ...",
      "# Subtest: adds items",
      "ok 2 - adds items",
      "  ---",
      "  file: 'tests/b.test.mjs'",
      "  ...",
      "1..2",
    ].join("\n");
    const parsedFileTap = parseTapOutput(fileTap, 0);
    expect(parsedFileTap.tests).toEqual([
      { id: "tests/a.test.mjs :: adds items", status: "ok" },
      { id: "tests/b.test.mjs :: adds items", status: "ok" },
    ]);
  });
});
