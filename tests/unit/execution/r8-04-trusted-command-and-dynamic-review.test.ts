// R8-04 (Auditor 1 Imp #2 / Auditor 2 C6, Imp #3 / C6-SBX-02, C6-REV-05/07/08/11, R44b, R44c, C1-CON-15):
// 1. fixture-trust.ts rejects external fixturesRoot BEFORE reading any external manifest bytes;
//    runCommandInSandbox uses FD-bounded regular-file reads (zero fs.readFileSync).
// 2. Public runTrustedCommand wires full snapshotWorkCopy (0500/0400 in <dataDir>/snapshots/<random>/),
//    Goal-wide zero-active-process precondition (C6-SBX-02a[j]), pre-exec shim verification (C6-SBX-02a[g]),
//    and post-run re-verification after Group B empty (C6-SBX-02a[i]).
// 3. Public review executor (createReviewExecutors / createRunReviewExecutor) executes Stage 2 dynamically
//    via runTrustedCommand with TRUSTED.lock expected verdict coupling (C6-REV-05/05a/05b), dual-role
//    Step-2/empty-diff trees (C6-SBX-02a[e,f]), and snapshot-fail / precondition / untrusted rejections.
// 4. Both shims (exec-shim.js and launcher.js EXEC_SHIM_PROBE_PY) resolve executable & chdir strictly
//    BEFORE authoritative pre-execve tree verification (R44c / C1-CON-15).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeDirectoryTreeHashSync,
  createTrustedCommandRunner,
  readLifecycle,
  runCommandInSandbox,
  type ClaimedCommand,
  type EventDraft,
  type ExecContext,
  type GoalSnapshot,
} from "../../../src/execution/index.js";
import { createDefaultTrustVerifier } from "../../../src/execution/adapters/runtime/fixture-trust.js";
import { computeIdsSha256, createTapParser, type RunReviewPayload } from "../../../src/review/index.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";
import { importOrFail } from "../../helpers/importOrFail.js";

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
  GIT_AUTHOR_NAME: "R8-04",
  GIT_AUTHOR_EMAIL: "r8-04@local",
  GIT_COMMITTER_NAME: "R8-04",
  GIT_COMMITTER_EMAIL: "r8-04@local",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return (res.stdout ?? "").trim();
}

function buildRealReviewFixture(opts?: {
  readonly baseTapFail?: boolean;
  readonly headTapPass?: boolean;
  readonly sentinelPath?: string;
  readonly headLocksOverride?: "none" | "wrong_hash" | "all_ok_false" | "missing_expected";
}) {
  const root = makeTempDir("cimedic-r8-04-rev-");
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

  fs.mkdirSync(path.join(fixtureDir, "patches"), { recursive: true });
  fs.writeFileSync(path.join(fixtureDir, "patches", "noop.patch"), "", "utf8");
  fs.writeFileSync(path.join(fixtureDir, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
  fs.writeFileSync(path.join(fixtureDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop", patch: "patches/noop.patch" }), "utf8");

  const sentinelHook = opts?.sentinelPath
    ? `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(opts.sentinelPath)}, "EXECUTED");\n`
    : "";

  // Base commit: src/cart.mjs has off-by-one bug -> test fails
  fs.writeFileSync(path.join(srcRepo, "src", "cart.mjs"), "export function total(n) { return n + 1; }\n", "utf8");
  fs.writeFileSync(
    path.join(srcRepo, "tests", "cart.test.mjs"),
    [
      sentinelHook,
      'import { total } from "../src/cart.mjs";',
      "const ok = total(2) === 2;",
      'console.log("TAP version 13");',
      'console.log("# Subtest: tests/cart.test.mjs");',
      'console.log("    # Subtest: adds items");',
      'console.log(ok ? "    ok 1 - adds items" : "    not ok 1 - adds items");',
      'console.log("    1..1");',
      'console.log(ok ? "ok 1 - tests/cart.test.mjs" : "not ok 1 - tests/cart.test.mjs");',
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
    ].join("\n"),
    "utf8",
  );

  runGit(srcRepo, ["init", "--quiet"]);
  runGit(srcRepo, ["add", "-A"]);
  runGit(srcRepo, ["commit", "-m", "base"]);
  const baseCommit = runGit(srcRepo, ["rev-parse", "HEAD"]);
  const baseTree = computeDirectoryTreeHashSync(srcRepo);

  // Head commit: fixes off-by-one bug (or keeps bug if headTapPass === false)
  const headCode =
    opts?.headTapPass === false
      ? "export function total(n) { return n + 2; }\n"
      : "export function total(n) { return n; }\n";
  fs.writeFileSync(path.join(srcRepo, "src", "cart.mjs"), headCode, "utf8");
  runGit(srcRepo, ["add", "-A"]);
  runGit(srcRepo, ["commit", "-m", "fix"]);
  const headCommit = runGit(srcRepo, ["rev-parse", "HEAD"]);
  const headTree = computeDirectoryTreeHashSync(srcRepo);

  // Step 2 commit: another registered tree
  fs.writeFileSync(path.join(srcRepo, "src", "cart.mjs"), "export function total(n) { return n * 1; }\n", "utf8");
  runGit(srcRepo, ["add", "-A"]);
  runGit(srcRepo, ["commit", "-m", "step2"]);
  const step2Commit = runGit(srcRepo, ["rev-parse", "HEAD"]);
  const step2Tree = computeDirectoryTreeHashSync(srcRepo);

  // Unregistered head commit (not in trusted_trees)
  fs.writeFileSync(path.join(srcRepo, "src", "cart.mjs"), "export function total(n) { return n + 999; }\n", "utf8");
  runGit(srcRepo, ["add", "-A"]);
  runGit(srcRepo, ["commit", "-m", "unregistered"]);
  const unregisteredHeadCommit = runGit(srcRepo, ["rev-parse", "HEAD"]);

  // Bare integration repo at <dataDir>/repos/<goalId>.git
  const goalId = "g_r8_04_rev";
  const bareRepoDir = path.join(dataDir, "repos", `${goalId}.git`);
  fs.mkdirSync(path.dirname(bareRepoDir), { recursive: true });
  runGit(root, ["clone", "--bare", "--quiet", srcRepo, bareRepoDir]);

  const argv = [process.execPath, "tests/cart.test.mjs"];
  const argvSha256 = payloadSha256(argv);
  const manifestObj = {
    name: "shop",
    allowed_scope: ["src/**"],
    test_globs: ["tests/**"],
    acceptance: { command_id: "test", argv },
    scenarios: [
      {
        id: "off-by-one",
        base_commit: baseCommit,
        script: "scripts/setup.sh",
        mock: "mocks/noop.json",
      },
    ],
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifestObj, null, 2), "utf8");
  const manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
  fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), manifestBytes);

  const tapParser = createTapParser();
  const baseTap = [
    "TAP version 13",
    "# Subtest: tests/cart.test.mjs",
    "    # Subtest: adds items",
    opts?.baseTapFail === false ? "    ok 1 - adds items" : "    not ok 1 - adds items",
    "    1..1",
    opts?.baseTapFail === false ? "ok 1 - tests/cart.test.mjs" : "not ok 1 - tests/cart.test.mjs",
    "1..1",
  ].join("\n");
  const headTap = [
    "TAP version 13",
    "# Subtest: tests/cart.test.mjs",
    "    # Subtest: adds items",
    opts?.headTapPass === false ? "    not ok 1 - adds items" : "    ok 1 - adds items",
    "    1..1",
    opts?.headTapPass === false ? "not ok 1 - tests/cart.test.mjs" : "ok 1 - tests/cart.test.mjs",
    "1..1",
  ].join("\n");
  const baseIdsSha = computeIdsSha256(tapParser.parse(baseTap, opts?.baseTapFail === false ? 0 : 1).tests);
  const headIdsSha = computeIdsSha256(tapParser.parse(headTap, opts?.headTapPass === false ? 1 : 0).tests);

  const expectedMap: Record<string, { ids_sha256: string; all_ok: boolean }> = {
    [baseTree]: { ids_sha256: baseIdsSha, all_ok: opts?.baseTapFail === false },
    [step2Tree]: { ids_sha256: headIdsSha, all_ok: true },
  };
  if (opts?.headLocksOverride === "wrong_hash") {
    expectedMap[headTree] = { ids_sha256: "0".repeat(64), all_ok: true };
  } else if (opts?.headLocksOverride === "all_ok_false") {
    expectedMap[headTree] = { ids_sha256: headIdsSha, all_ok: false };
  } else if (opts?.headLocksOverride !== "missing_expected") {
    expectedMap[headTree] = { ids_sha256: headIdsSha, all_ok: opts?.headTapPass !== false };
  }

  const lockEntry = {
    name: "shop",
    manifest_sha256: manifestSha256,
    scenarios: [
      {
        id: "off-by-one",
        base_commit: baseCommit,
        base_tree: baseTree,
        trusted_trees: [headTree, step2Tree],
        expected: expectedMap,
      },
    ],
  };
  const trustedLockPath = path.join(fixturesRoot, "TRUSTED.lock");
  fs.writeFileSync(trustedLockPath, JSON.stringify({ entries: [lockEntry] }, null, 2), "utf8");

  const goal: GoalSnapshot = {
    goal_id: goalId,
    target: {
      kind: "local-fixture",
      origin: "fixture",
      fixture: "shop",
      scenario: "off-by-one",
      base_commit: baseCommit,
      allowed_scope: ["src/**"],
      manifest_sha256: manifestSha256,
    },
    acceptance: { command_id: "test", argv_sha256: argvSha256 },
    limits_snapshot: { worker_timeout_ms: 600_000, review_timeout_ms: 300_000, guard_output_bytes_max: 4194304 },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };

  return {
    root,
    repoRoot,
    fixturesRoot,
    trustedLockPath,
    dataDir,
    goalId,
    baseCommit,
    headCommit,
    step2Commit,
    unregisteredHeadCommit,
    baseTree,
    headTree,
    step2Tree,
    argv,
    argvSha256,
    manifestBytes,
    manifestSha256,
    lockEntry,
    goal,
  };
}

describe("R8-04: Public runTrustedCommand, dynamic run_review, lock-before-manifest confinement, and R44c shim ordering", () => {
  it("rejects external fixturesRoot BEFORE opening/reading external manifest in fixture-trust.ts, and runCommandInSandbox uses FD-bounded reads with zero readFileSync", async () => {
    const root = makeTempDir("cimedic-r8-04-ext-");
    const repoRoot = path.join(root, "repo");
    const repoFixtures = path.join(repoRoot, "fixtures");
    const extFixtures = path.join(root, "external-fixtures");
    const extShop = path.join(extFixtures, "shop");
    fs.mkdirSync(repoFixtures, { recursive: true });
    fs.mkdirSync(extShop, { recursive: true });

    const extManifestPath = path.join(extShop, "cimedic.json");
    const manifestBytes = Buffer.from(JSON.stringify({ name: "shop", scenarios: [] }), "utf8");
    const manifestSha = createHash("sha256").update(manifestBytes).digest("hex");
    fs.writeFileSync(extManifestPath, manifestBytes);

    const lockPath = path.join(repoFixtures, "TRUSTED.lock");
    fs.writeFileSync(
      lockPath,
      JSON.stringify({
        entries: [{ name: "shop", manifest_sha256: manifestSha, scenarios: [{ id: "off-by-one", base_commit: "a".repeat(40), base_tree: "b".repeat(40), trusted_trees: [] }] }],
      }),
      "utf8",
    );

    const openedTargets: string[] = [];
    const origOpenSync = fs.openSync;
    const origReadFileSync = fs.readFileSync;
    vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      openedTargets.push(String(args[0]));
      return origOpenSync(...args);
    });
    const readFileTargets: string[] = [];
    vi.spyOn(fs, "readFileSync").mockImplementation((...args: Parameters<typeof fs.readFileSync>) => {
      readFileTargets.push(String(args[0]));
      return origReadFileSync(...args);
    });

    const verifier = createDefaultTrustVerifier({
      repoRoot,
      fixturesRoot: extFixtures,
      trustedLockPath: lockPath,
    });
    const goal: GoalSnapshot = {
      goal_id: "g_ext",
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "off-by-one",
        base_commit: "a".repeat(40),
        allowed_scope: ["src/**"],
        manifest_sha256: manifestSha,
      },
      acceptance: { command_id: "test", argv_sha256: "c".repeat(64) },
      limits_snapshot: {},
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
      sandbox_kind: "worktree",
      worker_kind: "mock",
    };

    const trustRes = await verifier(goal, "a".repeat(40), path.join(root, "tree"));
    expect(trustRes.ok).toBe(false);
    // MUST reject external fixturesRoot BEFORE touching external cimedic.json!
    expect(openedTargets.some((p) => p.includes("external-fixtures"))).toBe(false);
    expect(readFileTargets.some((p) => p.includes("external-fixtures"))).toBe(false);

    // runCommandInSandbox MUST NOT use unbounded fs.readFileSync even on valid/oversized lock or manifest
    readFileTargets.length = 0;
    const oversizedDir = path.join(repoFixtures, "bigfx");
    fs.mkdirSync(oversizedDir, { recursive: true });
    fs.writeFileSync(path.join(oversizedDir, "cimedic.json"), Buffer.alloc(1024 * 1024 + 128, 0x20));
    vi.spyOn(process, "cwd").mockReturnValue(repoRoot);
    const sbxRes = await runCommandInSandbox({
      sandbox: "worktree",
      fixture: "bigfx",
      scenario: "off-by-one",
      command_id: "test",
      argv_sha256: "c".repeat(64),
      work_dir: oversizedDir,
    });
    expect(sbxRes.ok).toBe(false);
    expect(readFileTargets.some((p) => p.includes("TRUSTED.lock") || p.includes("cimedic.json"))).toBe(false);
  });

  it("public runTrustedCommand wires 0500/0400 snapshots in <dataDir>/snapshots/, active-Goal retry precondition (SBX-02a[j]), pre-exec tamper refusal (SBX-02a[g]), and post-run tamper discard (SBX-02a[i])", async () => {
    const root = makeTempDir("cimedic-r8-04-trusted-");
    const dataDir = path.join(root, "data");
    const workcopy = path.join(root, "workcopy");
    const sentinel = path.join(root, "host-sentinel.txt");
    fs.mkdirSync(path.join(workcopy, "src"), { recursive: true });
    fs.mkdirSync(path.join(workcopy, "tests"), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    fs.writeFileSync(path.join(workcopy, "src", "val.txt"), "trusted-v1\n", "utf8");
    fs.writeFileSync(
      path.join(workcopy, "tests", "run.mjs"),
      [
        'import fs from "node:fs";',
        'import path from "node:path";',
        `fs.writeFileSync(${JSON.stringify(sentinel)}, "RAN:" + process.cwd());`,
        "let roOk = false;",
        'try { fs.writeFileSync(path.join(process.cwd(), "src", "mut.txt"), "bad"); } catch { roOk = true; }',
        'console.log("RO_OK=" + roOk);',
        "await new Promise((r) => setTimeout(r, 120));",
      ].join("\n"),
      "utf8",
    );

    const treeHash = computeDirectoryTreeHashSync(workcopy);
    const argv = [process.execPath, "tests/run.mjs"];
    const argvSha256 = payloadSha256(argv);
    const manifestObj = {
      name: "shop",
      allowed_scope: ["src/**"],
      acceptance: { command_id: "test", argv },
      scenarios: [{ id: "off-by-one", base_commit: "a".repeat(40), script: "scripts/s.sh", mock: "mocks/m.json" }],
    };
    const manifestBytes = Buffer.from(JSON.stringify(manifestObj), "utf8");
    const manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
    const lockEntry = {
      name: "shop",
      manifest_sha256: manifestSha256,
      scenarios: [{ id: "off-by-one", base_commit: "a".repeat(40), base_tree: treeHash, trusted_trees: [] }],
    };
    const hostRepoRoot = path.join(root, "host-repo");
    const hostFixtureDir = path.join(hostRepoRoot, "fixtures", "shop");
    fs.mkdirSync(path.join(hostFixtureDir, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(hostFixtureDir, "mocks"), { recursive: true });
    fs.writeFileSync(path.join(hostFixtureDir, "scripts", "s.sh"), "#!/bin/sh\nexit 0\n", "utf8");
    fs.writeFileSync(path.join(hostFixtureDir, "mocks", "m.json"), JSON.stringify({ mode: "noop" }), "utf8");
    fs.writeFileSync(path.join(hostFixtureDir, "cimedic.json"), manifestBytes);
    fs.writeFileSync(
      path.join(hostRepoRoot, "fixtures", "TRUSTED.lock"),
      JSON.stringify({ entries: [lockEntry] }, null, 2),
      "utf8",
    );

    // 1. Precondition SBX-02a[j]: active Goal task process -> retry with ZERO snapshots created!
    const precondRunner = createTrustedCommandRunner({
      repoRoot: hostRepoRoot,
      dataDir,
      useSeatbelt: false,
      checkGoalNoActiveProcesses: async () => false,
    });
    const precondRes = await precondRunner.runTrustedCommand({
      lockEntry,
      manifestBytes,
      scenario: "off-by-one",
      command_id: "test",
      argv_sha256: argvSha256,
      role: "base",
      srcDir: workcopy,
      sandbox: "worktree",
      goalId: "g_precond",
      taskId: "t_rev",
      outboxId: "o_precond",
    });
    expect(precondRes.ok).toBe(false);
    expect((precondRes as { code?: string }).code).toBe("retry");
    const snapRoot = path.join(dataDir, "snapshots");
    expect(fs.existsSync(snapRoot) ? fs.readdirSync(snapRoot) : []).toHaveLength(0);
    expect(fs.existsSync(sentinel)).toBe(false);

    // 2. Clean run: executes in 0500/0400 snapshot under <dataDir>/snapshots/<random>/ (writes inside snapshot fail!)
    const okRunner = createTrustedCommandRunner({ repoRoot: hostRepoRoot, dataDir, useSeatbelt: false });
    const okRes = await okRunner.runTrustedCommand({
      lockEntry,
      manifestBytes,
      scenario: "off-by-one",
      command_id: "test",
      argv_sha256: argvSha256,
      role: "base",
      srcDir: workcopy,
      sandbox: "worktree",
      goalId: "g_ok",
      taskId: "t_rev",
      outboxId: "o_ok",
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.exit_code).toBe(0);
      expect(okRes.output_tail).toContain("RO_OK=true");
    }
    expect(fs.existsSync(sentinel)).toBe(true);
    expect(fs.readFileSync(sentinel, "utf8")).toContain(path.join(dataDir, "snapshots"));
    fs.unlinkSync(sentinel);

    // 3. SBX-02a[g] pre-exec tamper: chmod u+w + tamper snapshot BEFORE release -> 0 execs, refused{snapshot_mismatch}!
    const preExecRunner = createTrustedCommandRunner({
      repoRoot: hostRepoRoot,
      dataDir,
      useSeatbelt: false,
      onSnapshotReady(snapshotDir: string) {
        const srcDir = path.join(snapshotDir, "src");
        const target = path.join(srcDir, "val.txt");
        fs.chmodSync(snapshotDir, 0o700);
        fs.chmodSync(srcDir, 0o700);
        fs.chmodSync(target, 0o600);
        fs.writeFileSync(target, "TAMPERED_BEFORE_EXEC\n", "utf8");
      },
    });
    const preExecRes = await preExecRunner.runTrustedCommand({
      lockEntry,
      manifestBytes,
      scenario: "off-by-one",
      command_id: "test",
      argv_sha256: argvSha256,
      role: "base",
      srcDir: workcopy,
      sandbox: "worktree",
      goalId: "g_preexec",
      taskId: "t_rev",
      outboxId: "o_preexec",
    });
    expect(preExecRes).toMatchObject({
      ok: false,
      code: "sandbox_unavailable",
      reason: "snapshot_mismatch",
    });
    expect(fs.existsSync(sentinel)).toBe(false); // 0 executions!
    const preExecRows = readLifecycle("g_preexec", { dataDir });
    expect(preExecRows.some((r) => r.kind === "refused" && r.reason === "snapshot_mismatch")).toBe(true);

    // 4. SBX-02a[i] post-run tamper: chmod u+w + tamper snapshot DURING run -> 1 exec, result discarded, refused{snapshot_mismatch} AFTER exit!
    const postRunRes = await okRunner.runTrustedCommand({
      lockEntry,
      manifestBytes,
      scenario: "off-by-one",
      command_id: "test",
      argv_sha256: argvSha256,
      role: "base",
      srcDir: workcopy,
      sandbox: "worktree",
      goalId: "g_postrun",
      taskId: "t_rev",
      outboxId: "o_postrun",
      afterStarted({ snapshotDir }: { snapshotDir: string }) {
        const srcDir = path.join(snapshotDir, "src");
        const target = path.join(srcDir, "val.txt");
        fs.chmodSync(snapshotDir, 0o700);
        fs.chmodSync(srcDir, 0o700);
        fs.chmodSync(target, 0o600);
        fs.writeFileSync(target, "TAMPERED_DURING_RUN\n", "utf8");
      },
    });
    expect(postRunRes).toMatchObject({
      ok: false,
      code: "sandbox_unavailable",
      reason: "snapshot_mismatch",
    });
    expect(fs.existsSync(sentinel)).toBe(true); // Executed once, then discarded!
    const postRunRows = readLifecycle("g_postrun", { dataDir });
    const exitIdx = postRunRows.findIndex((r) => r.kind === "exit" && r.source === "supervisor");
    const refusedIdx = postRunRows.findIndex((r) => r.kind === "refused" && r.reason === "snapshot_mismatch");
    expect(exitIdx).toBeGreaterThanOrEqual(0);
    expect(refusedIdx).toBeGreaterThan(exitIdx);
  }, 15000);

  it("public createReviewExecutors runs Stage 2 dynamically with TRUSTED.lock expected verdict coupling (REV-05/05a/05b) and enforces SBX-02a[c,d,e,f,g,i,j]", async () => {
    const createReviewExecutors = await importOrFail<
      (cfg: Record<string, unknown>) => {
        run_review: {
          kind: "run_review";
          execute(cmd: ClaimedCommand<RunReviewPayload>, ctx: ExecContext): Promise<{
            kind: "complete" | "retry" | "dead" | "abandoned";
            drafts?: EventDraft[];
            error?: string;
            error_code?: string;
          }>;
        };
      }
    >("src/review/index.ts", "createReviewExecutors");

    function makeReviewCtxFor(goal: GoalSnapshot): { ctx: ExecContext; progress: EventDraft[]; spawnIntents: number } {
      const progress: EventDraft[] = [];
      let spawnIntents = 0;
      const ctx: ExecContext = {
        holder: "disp-r8-04",
        host_id: "host-a",
        signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
        async assertLive() {
          return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
        },
        async beginSpawn() {
          spawnIntents += 1;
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
      return {
        ctx,
        progress,
        get spawnIntents() {
          return spawnIntents;
        },
      };
    }

    function makeReviewCmd(
      goalId: string,
      outboxId: string,
      baseCommit: string,
      headCommit: string,
    ): ClaimedCommand<RunReviewPayload> {
      return {
        outbox_id: outboxId,
        goal_id: goalId,
        task_id: "t_rev_1",
        kind: "run_review",
        payload: {
          task_id: "t_rev_1",
          base: { kind: "fixture", commit: baseCommit },
          head: headCommit,
          mode: "step",
          plan_version: 1,
          target_task_ids: ["t_w_1"],
        },
        attempts: 1,
        claim_token: "tok_r8_04",
        claimed_at: new Date().toISOString(),
        enqueued_event_id: "e_r8_04",
        goal_kill_requested: false,
        goal_terminal: false,
      };
    }

    // 1. Happy path (REV-02a / REV-05b[a]): real base (failing) + real head (passing) matching TRUSTED.lock expected -> review.passed!
    {
      const fx = buildRealReviewFixture();
      const { run_review } = createReviewExecutors({
        authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
        dataDir: fx.dataDir,
        repoRoot: fx.repoRoot,
        fixturesRoot: fx.fixturesRoot,
        trustedLockPath: fx.trustedLockPath,
        useSeatbelt: false,
      });
      const harness = makeReviewCtxFor(fx.goal);
      const res = await run_review.execute(makeReviewCmd(fx.goalId, "o_rev_pass", fx.baseCommit, fx.headCommit), harness.ctx);
      expect(res.kind).toBe("complete");
      expect(harness.progress.some((d) => d.type === "review.started")).toBe(true);
      expect(res.drafts?.[0]?.type).toBe("review.passed");
      const checks = res.drafts?.[0]?.payload["checks"] as Array<{ id: string; ok: boolean }>;
      expect(checks).toHaveLength(7);
      expect(checks.every((c) => c.ok)).toBe(true);

      // SBX-02a[e]: Step 2 review where base is Step 1's trusted tree (in trusted_trees) and head is step2Tree -> runs!
      const hStep2 = makeReviewCtxFor(fx.goal);
      const step2Cmd = {
        ...makeReviewCmd(fx.goalId, "o_rev_step2", fx.headCommit, fx.step2Commit),
        payload: {
          task_id: "t_rev_1",
          base: { kind: "integration", commit: fx.headCommit },
          head: fx.step2Commit,
          mode: "step",
          plan_version: 2,
          target_task_ids: ["t_w_2"],
        },
      };
      // R23-06: clearance can transiently retry while Step 1's review subprocesses finish exiting under
      // parallel host load (--maxWorkers=2). Retry the admission deterministically within a bounded budget;
      // if it still retries, surface the preserved diagnostic context (which clearance stage blocked).
      let resStep2 = await run_review.execute(step2Cmd, hStep2.ctx);
      const step2Deadline = Date.now() + 8000;
      while (resStep2.kind === "retry" && Date.now() < step2Deadline) {
        await new Promise((r) => setTimeout(r, 50));
        resStep2 = await run_review.execute(step2Cmd, hStep2.ctx);
      }
      expect(resStep2.kind, resStep2.kind === "retry" ? resStep2.error : "").toBe("complete");
      expect(resStep2.drafts?.[0]?.type).toBe("review.passed");

      // SBX-02a[c]: Unregistered head tree -> dead{sandbox_unavailable}, 0 beginSpawn!
      // R28-06: clearance (hasActiveGoalProcess) runs before head-tree verifyCopy, so a brief
      // residual from Step 1/2 under serial/parallel host load can return retry first. Retry the
      // admission within a bounded budget; the terminal outcome must still be dead with 0 beginSpawn.
      const hUnreg = makeReviewCtxFor(fx.goal);
      const unregCmd = makeReviewCmd(fx.goalId, "o_rev_unreg", fx.baseCommit, fx.unregisteredHeadCommit);
      let resUnreg = await run_review.execute(unregCmd, hUnreg.ctx);
      const unregDeadline = Date.now() + 8000;
      while (resUnreg.kind === "retry" && Date.now() < unregDeadline) {
        await new Promise((r) => setTimeout(r, 50));
        resUnreg = await run_review.execute(unregCmd, hUnreg.ctx);
      }
      expect(resUnreg.kind, resUnreg.kind === "retry" ? resUnreg.error : "").toBe("dead");
      expect(resUnreg.error_code).toBe("sandbox_unavailable");
      expect(hUnreg.spawnIntents).toBe(0);
    }

    // 2. REV-05b[b]: Lock ids_sha256 mismatch -> review.rejected(checks_failed), detail === "result_mismatch_with_lock"
    {
      const fx = buildRealReviewFixture({ headLocksOverride: "wrong_hash" });
      const { run_review } = createReviewExecutors({
        authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
        dataDir: fx.dataDir,
        repoRoot: fx.repoRoot,
        fixturesRoot: fx.fixturesRoot,
        trustedLockPath: fx.trustedLockPath,
        useSeatbelt: false,
      });
      const harness = makeReviewCtxFor(fx.goal);
      const res = await run_review.execute(makeReviewCmd(fx.goalId, "o_rev_mismatch", fx.baseCommit, fx.headCommit), harness.ctx);
      expect(res.kind).toBe("complete");
      expect(res.drafts?.[0]?.type).toBe("review.rejected");
      const checks = res.drafts?.[0]?.payload["checks"] as Array<{ id: string; ok: boolean; detail: string }>;
      expect(checks.find((c) => c.id === "fresh_clone_tests")).toMatchObject({
        ok: false,
        detail: "result_mismatch_with_lock",
      });
    }

    // 3. REV-05b[c]: Missing expected entry in TRUSTED.lock -> detail === "no lock expectation"
    {
      const fx = buildRealReviewFixture({ headLocksOverride: "missing_expected" });
      const { run_review } = createReviewExecutors({
        authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
        dataDir: fx.dataDir,
        repoRoot: fx.repoRoot,
        fixturesRoot: fx.fixturesRoot,
        trustedLockPath: fx.trustedLockPath,
        useSeatbelt: false,
      });
      const harness = makeReviewCtxFor(fx.goal);
      const res = await run_review.execute(makeReviewCmd(fx.goalId, "o_rev_noexp", fx.baseCommit, fx.headCommit), harness.ctx);
      expect(res.kind).toBe("complete");
      expect(res.drafts?.[0]?.type).toBe("review.rejected");
      const checks = res.drafts?.[0]?.payload["checks"] as Array<{ id: string; ok: boolean; detail: string }>;
      expect(checks.find((c) => c.id === "fresh_clone_tests")).toMatchObject({
        ok: false,
        detail: "no lock expectation",
      });
    }

    // 4. REV-05a[a]: Lock expected.all_ok === false -> rejected even if candidate TAP exited 0 matching ids_sha256!
    {
      const fx = buildRealReviewFixture({ headLocksOverride: "all_ok_false" });
      const { run_review } = createReviewExecutors({
        authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
        dataDir: fx.dataDir,
        repoRoot: fx.repoRoot,
        fixturesRoot: fx.fixturesRoot,
        trustedLockPath: fx.trustedLockPath,
        useSeatbelt: false,
      });
      const harness = makeReviewCtxFor(fx.goal);
      const res = await run_review.execute(makeReviewCmd(fx.goalId, "o_rev_allokfalse", fx.baseCommit, fx.headCommit), harness.ctx);
      expect(res.kind).toBe("complete");
      expect(res.drafts?.[0]?.type).toBe("review.rejected");
      const checks = res.drafts?.[0]?.payload["checks"] as Array<{ id: string; ok: boolean }>;
      expect(checks.find((c) => c.id === "fresh_clone_tests")?.ok).toBe(false);
    }

    // 5. SBX-02a[g]: Pre-exec snapshot tamper on head -> review.rejected in exact C1-CON-05 snapshot-fail shape (all 7 failed)
    {
      const fx = buildRealReviewFixture();
      const { run_review } = createReviewExecutors({
        authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
        dataDir: fx.dataDir,
        repoRoot: fx.repoRoot,
        fixturesRoot: fx.fixturesRoot,
        trustedLockPath: fx.trustedLockPath,
        useSeatbelt: false,
        onSnapshotReady(role: "base" | "head", snapshotDir: string) {
          if (role !== "head") return;
          const srcDir = path.join(snapshotDir, "src");
          const target = path.join(srcDir, "cart.mjs");
          fs.chmodSync(snapshotDir, 0o700);
          fs.chmodSync(srcDir, 0o700);
          fs.chmodSync(target, 0o600);
          fs.writeFileSync(target, "export function total(n) { return -1; }\n", "utf8");
        },
      });
      const harness = makeReviewCtxFor(fx.goal);
      const res = await run_review.execute(makeReviewCmd(fx.goalId, "o_rev_tamper", fx.baseCommit, fx.headCommit), harness.ctx);
      expect(res.kind).toBe("complete");
      expect(res.drafts?.[0]?.type).toBe("review.rejected");
      expect(res.drafts?.[0]?.payload["outcome"]).toBe("checks_failed");
      const checks = res.drafts?.[0]?.payload["checks"] as Array<{ id: string; ok: boolean; detail: string }>;
      expect(checks.find((c) => c.id === "fresh_clone_tests")).toMatchObject({
        ok: false,
        detail: "snapshot verification failed",
      });
      for (const c of checks.filter((x) => x.id !== "fresh_clone_tests")) {
        expect(c).toMatchObject({ ok: false, detail: "not run (checks_failed)" });
      }
      expect((res.drafts?.[0]?.payload["failed"] as string[])).toHaveLength(7);
    }

    // 6. SBX-02a[j]: Active Goal task process blocks review -> retry with 0 beginSpawn and 0 snapshots!
    {
      const fx = buildRealReviewFixture();
      const { run_review } = createReviewExecutors({
        authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
        dataDir: fx.dataDir,
        repoRoot: fx.repoRoot,
        fixturesRoot: fx.fixturesRoot,
        trustedLockPath: fx.trustedLockPath,
        useSeatbelt: false,
        hasActiveGoalProcess: async () => true,
      });
      const harness = makeReviewCtxFor(fx.goal);
      const res = await run_review.execute(makeReviewCmd(fx.goalId, "o_rev_busy", fx.baseCommit, fx.headCommit), harness.ctx);
      expect(res.kind).toBe("retry");
      expect(harness.spawnIntents).toBe(0);
      const snapRoot = path.join(fx.dataDir, "snapshots");
      expect(fs.existsSync(snapRoot) ? fs.readdirSync(snapRoot) : []).toHaveLength(0);
    }
  }, 90_000);

  it("R44c / C1-CON-15: both exec-shim.js and launcher.js EXEC_SHIM_PROBE_PY resolve executable & chdir strictly BEFORE authoritative verify immediately preceding execve", () => {
    const repoRoot = path.resolve(path.dirname(new URL(import.meta.url).pathname), "../../..");
    const shimFull = fs.readFileSync(path.join(repoRoot, "src/execution/exec-shim.js"), "utf8");
    const shimGate = shimFull.slice(shimFull.indexOf("function handleGateLine("));
    const resolveIdx = shimGate.indexOf("resolveExecutablePath(");
    const chdirIdx = shimGate.indexOf("process.chdir(");
    const verifyIdx = shimGate.indexOf("verifySnapshotSync(");
    const execveIdx = shimGate.indexOf("process.execve(");
    expect(resolveIdx).toBeGreaterThan(0);
    expect(chdirIdx).toBeGreaterThan(resolveIdx);
    expect(verifyIdx).toBeGreaterThan(chdirIdx);
    expect(execveIdx).toBeGreaterThan(verifyIdx);

    const launcherSrc = fs.readFileSync(path.join(repoRoot, "src/execution/launcher.js"), "utf8");
    const probeStart = launcherSrc.indexOf("const EXEC_SHIM_PROBE_PY =");
    const probeEnd = launcherSrc.indexOf("`;", probeStart);
    const probeBody = launcherSrc.slice(probeStart, probeEnd);
    const probeMain = probeBody.slice(probeBody.indexOf('if not write_status("R"):'));
    const pyResolveIdx = probeMain.indexOf("resolve_exec(");
    const pyChdirIdx = probeMain.indexOf("os.chdir(");
    const pyVerifyIdx = probeMain.indexOf("verify_snapshot(");
    const pyExecveIdx = probeMain.indexOf("os.execve(");
    expect(pyResolveIdx).toBeGreaterThan(0);
    expect(pyChdirIdx).toBeGreaterThan(pyResolveIdx);
    expect(pyVerifyIdx).toBeGreaterThan(pyChdirIdx);
    expect(pyExecveIdx).toBeGreaterThan(pyVerifyIdx);
  });
});
