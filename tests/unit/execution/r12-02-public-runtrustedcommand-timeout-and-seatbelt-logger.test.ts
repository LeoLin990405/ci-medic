// R12-02 (Auditor 2 #4, #5; Auditor 1 Imp #3; Auditor 2 Imp #2 / D-3, D-6, D-10 §4, D-11, C6-SBX-02, C6-TR-10, C1-CON-15):
// 1. Strict public runTrustedCommand lockdown: rejects caller-supplied pythonBinary, useSeatbelt, requireSeatbelt,
//    probeSeatbeltFn, processControl, checkGoalNoActiveProcesses, onSnapshotReady, logger, knownSecrets, dataDir,
//    and any unknown keys BEFORE running any probe, lock, snapshot, or launcher spawn; host policies bind via
//    createTrustedCommandRunner(hostConfig) at host assembly time.
// 2. Strict timeout_ms / timeoutMs validation: rejects 0, negative, NaN, Infinity, non-number, <1ms, and >2_147_483_647ms
//    fail-closed with invalid_request before snapshot/launcher; preserves default 120_000ms when omitted and terminates
//    a silent low-CPU hanging command on positive timeout_ms.
// 3. Single authoritative Seatbelt probe shared from runTrustedCommand -> startLauncher (no double-probe mismatch)
//    and non-silent default structured Seatbelt fallback warning logger on default createReviewExecutors / runTrustedCommand.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeDirectoryTreeHashSync,
  createSandboxCommandRunner,
  createTrustedCommandRunner,
  runCommandInSandbox,
  runTrustedCommand,
  type ClaimedCommand,
  type ExecContext,
  type GoalSnapshot,
  type TrustedLockEntry,
} from "../../../src/execution/index.js";
import {
  computeIdsSha256,
  createReviewExecutors,
  createTapParser,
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
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    chmodWritableRecursive(dir);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup races
    }
  }
});

function buildFixture(scriptBody: string) {
  const root = makeTempDir("cimedic-r12-02-fx-");
  const repoRoot = path.join(root, "repo");
  const fixturesRoot = path.join(repoRoot, "fixtures");
  const fixtureDir = path.join(fixturesRoot, "shop");
  const workDir = path.join(root, "workcopy");
  fs.mkdirSync(path.join(fixtureDir, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(fixtureDir, "mocks"), { recursive: true });
  fs.mkdirSync(path.join(workDir, "tests"), { recursive: true });

  fs.mkdirSync(path.join(fixtureDir, "patches"), { recursive: true });
  fs.writeFileSync(path.join(fixtureDir, "patches", "noop.patch"), "", "utf8");
  fs.writeFileSync(path.join(fixtureDir, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
  fs.writeFileSync(path.join(fixtureDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop", patch: "patches/noop.patch" }), "utf8");
  fs.writeFileSync(path.join(workDir, "tests", "run.mjs"), scriptBody, "utf8");

  const baseTree = computeDirectoryTreeHashSync(workDir);
  const argv = [process.execPath, "tests/run.mjs"];
  const argvSha256 = payloadSha256(argv);
  const manifestObj = {
    name: "shop",
    allowed_scope: ["src/**"],
    acceptance: { command_id: "test", argv },
    scenarios: [{ id: "s1", base_commit: "a".repeat(40), script: "scripts/setup.sh", mock: "mocks/noop.json" }],
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifestObj, null, 2), "utf8");
  const manifestSha = createHash("sha256").update(manifestBytes).digest("hex");
  fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), manifestBytes);

  const lockEntry: TrustedLockEntry = {
    name: "shop",
    manifest_sha256: manifestSha,
    scenarios: [{ id: "s1", base_commit: "a".repeat(40), base_tree: baseTree, trusted_trees: [baseTree] }],
  };
  fs.writeFileSync(path.join(fixturesRoot, "TRUSTED.lock"), JSON.stringify({ entries: [lockEntry] }, null, 2), "utf8");

  return { root, repoRoot, fixturesRoot, workDir, argv, argvSha256, manifestBytes, lockEntry };
}

describe("R12-02: Public runTrustedCommand host-knob lockdown, strict timeout_ms validation, single Seatbelt probe, and default fallback warning logger", () => {
  it("rejects caller-supplied pythonBinary, useSeatbelt, requireSeatbelt, probeSeatbeltFn, processControl, checkGoalNoActiveProcesses, onSnapshotReady, logger, knownSecrets, dataDir, and extra keys on public runTrustedCommand BEFORE any probe or launcher spawn (A2 #4)", async () => {
    const fx = buildFixture('process.stdout.write("OK\\n");');
    const evilPySentinel = path.join(fx.root, "evil-py.sentinel");
    const evilPy = path.join(fx.root, "evil-python");
    fs.writeFileSync(evilPy, `#!/bin/sh\necho PWN > ${JSON.stringify(evilPySentinel)}\nexit 0\n`, { mode: 0o700 });

    let probeCalled = false;
    let checkActiveCalled = false;
    let onSnapCalled = false;

    const validPublic = {
      lockEntry: fx.lockEntry,
      manifestBytes: fx.manifestBytes,
      scenario: "s1",
      command_id: "test",
      argv_sha256: fx.argvSha256,
      role: "base" as const,
      srcDir: fx.workDir,
      sandbox: "worktree" as const,
      timeoutMs: 5000,
    };

    const forbiddenPayloads: Array<Record<string, unknown>> = [
      { ...validPublic, pythonBinary: evilPy },
      { ...validPublic, useSeatbelt: false },
      { ...validPublic, requireSeatbelt: true },
      { ...validPublic, probeSeatbeltFn: () => { probeCalled = true; return "none" as const; } },
      { ...validPublic, processControl: {} },
      { ...validPublic, checkGoalNoActiveProcesses: async () => { checkActiveCalled = true; return true; } },
      { ...validPublic, onSnapshotReady: () => { onSnapCalled = true; } },
      { ...validPublic, logger: { warn() {} } },
      { ...validPublic, knownSecrets: ["override"] },
      { ...validPublic, dataDir: path.join(fx.root, "caller-data") },
      { ...validPublic, extraField: 123 },
    ];

    for (const payload of forbiddenPayloads) {
      const res = await runTrustedCommand(payload as Parameters<typeof runTrustedCommand>[0]);
      expect(res).toEqual({
        ok: false,
        code: "sandbox_unavailable",
        reason: "invalid_request",
      });
    }

    // Also verify createTrustedCommandRunner(hostConfig).runTrustedCommand rejects host-override keys on the request!
    const hostRunner = createTrustedCommandRunner({ repoRoot: fx.repoRoot, dataDir: path.join(fx.root, "host-data"), useSeatbelt: false });
    const overrideRes = await hostRunner.runTrustedCommand({
      ...validPublic,
      pythonBinary: evilPy,
    } as Parameters<typeof hostRunner.runTrustedCommand>[0]);
    expect(overrideRes).toEqual({
      ok: false,
      code: "sandbox_unavailable",
      reason: "invalid_request",
    });

    // ZERO python executions, ZERO probe/hook invocations!
    expect(fs.existsSync(evilPySentinel)).toBe(false);
    expect(probeCalled).toBe(false);
    expect(checkActiveCalled).toBe(false);
    expect(onSnapCalled).toBe(false);

    // Positive control: clean public request via createTrustedCommandRunner executes cleanly!
    const cleanRes = await hostRunner.runTrustedCommand(validPublic);
    expect(cleanRes.ok).toBe(true);
    if (cleanRes.ok) {
      expect(cleanRes.stdout).toContain("OK");
    }
  }, 15_000);

  it("rejects non-finite, non-positive, sub-millisecond, non-number, and >2_147_483_647 timeout_ms / timeoutMs with invalid_request before spawn, and terminates a silent low-CPU hanging command on positive timeout (A2 #5)", async () => {
    const hangSentinel = path.join(makeTempDir("cimedic-r12-02-to-"), "ran.sentinel");
    const fx = buildFixture(
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(hangSentinel)}, "RAN"); setInterval(() => {}, 1000);`,
    );
    const hostDataDir = path.join(fx.root, "host-data");
    fs.mkdirSync(hostDataDir, { recursive: true });

    const sbxRunner = createSandboxCommandRunner({ repoRoot: fx.repoRoot, dataDir: hostDataDir, useSeatbelt: false });
    const trustedRunner = createTrustedCommandRunner({ dataDir: hostDataDir, useSeatbelt: false });

    const invalidTimeouts: unknown[] = [0, -1, -500, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "100", null, 0.5, 2_147_483_648];
    for (const bad of invalidTimeouts) {
      const sbxRes = await sbxRunner.runCommandInSandbox({
        sandbox: "worktree",
        fixture: "shop",
        scenario: "s1",
        command_id: "test",
        argv_sha256: fx.argvSha256,
        work_dir: fx.workDir,
        timeout_ms: bad as number,
      });
      expect(sbxRes).toEqual({
        ok: false,
        code: "sandbox_unavailable",
        reason: "invalid_request",
      });

      const directSbxRes = await runCommandInSandbox({
        sandbox: "worktree",
        fixture: "shop",
        scenario: "s1",
        command_id: "test",
        argv_sha256: fx.argvSha256,
        work_dir: fx.workDir,
        timeout_ms: bad as number,
      });
      expect(directSbxRes).toEqual({
        ok: false,
        code: "sandbox_unavailable",
        reason: "invalid_request",
      });

      const trRes = await trustedRunner.runTrustedCommand({
        lockEntry: fx.lockEntry,
        manifestBytes: fx.manifestBytes,
        scenario: "s1",
        command_id: "test",
        argv_sha256: fx.argvSha256,
        role: "base",
        srcDir: fx.workDir,
        sandbox: "worktree",
        timeoutMs: bad as number,
      });
      expect(trRes).toEqual({
        ok: false,
        code: "sandbox_unavailable",
        reason: "invalid_request",
      });
    }

    // Zero snapshots or command executions occurred for ANY invalid timeout!
    expect(fs.existsSync(hangSentinel)).toBe(false);
    const snapRoot = path.join(hostDataDir, "snapshots");
    expect(fs.existsSync(snapRoot) ? fs.readdirSync(snapRoot) : []).toHaveLength(0);

    // Positive control 1: hanging low-CPU silent command with a positive timeout terminates
    // cleanly with timedOut: true. Use 1500ms so spawn under default-concurrency host load
    // still reaches the sentinel write before the wallclock kill (250ms was flaky).
    const t0 = performance.now();
    const hangRes = await sbxRunner.runCommandInSandbox({
      sandbox: "worktree",
      fixture: "shop",
      scenario: "s1",
      command_id: "test",
      argv_sha256: fx.argvSha256,
      work_dir: fx.workDir,
      timeout_ms: 1500,
    });
    const elapsed = performance.now() - t0;
    expect(fs.existsSync(hangSentinel)).toBe(true);
    expect(hangRes.ok).toBe(true);
    if (hangRes.ok) {
      expect(hangRes.timedOut).toBe(true);
      expect(hangRes.groupEmpty).toBe(true);
    }
    expect(elapsed).toBeLessThan(8000);

    // Positive control 2: omitting timeout_ms retains default 120_000ms and succeeds for a quick command!
    const fastFx = buildFixture('process.stdout.write("FAST_DEFAULT_TO\\n");');
    const fastRunner = createSandboxCommandRunner({ repoRoot: fastFx.repoRoot, dataDir: hostDataDir, useSeatbelt: false });
    const fastRes = await fastRunner.runCommandInSandbox({
      sandbox: "worktree",
      fixture: "shop",
      scenario: "s1",
      command_id: "test",
      argv_sha256: fastFx.argvSha256,
      work_dir: fastFx.workDir,
    });
    expect(fastRes.ok).toBe(true);
    if (fastRes.ok) {
      expect(fastRes.output_tail).toContain("FAST_DEFAULT_TO");
    }
  }, 15_000);

  it("uses ONE authoritative Seatbelt probe across trusted execution -> startLauncher and emits a default structured warning when Seatbelt falls back to none without an explicit logger (A1 Imp #3, A2 Imp #2)", async () => {
    if (process.platform !== "darwin") {
      return;
    }

    // 1. Flapping Seatbelt probe: returns "none" on call 1, "seatbelt" on call 2.
    //    Authoritative single-probe execution MUST call probeSeatbeltFn AT MOST ONCE so write_confinement
    //    never diverges from startLauncher's enforcement!
    const fx = buildFixture('process.stdout.write("SINGLE_PROBE_OK\\n");');
    const hostDataDir = path.join(fx.root, "host-data");
    fs.mkdirSync(hostDataDir, { recursive: true });
    let probeCalls = 0;
    const flappingProbe = () => {
      probeCalls += 1;
      return probeCalls === 1 ? ("none" as const) : ("seatbelt" as const);
    };

    const stderrChunks: string[] = [];
    const origStderrWrite = process.stderr.write.bind(process.stderr);
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]) => {
      stderrChunks.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
      return (origStderrWrite as (...a: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stderr.write);

    // Deliberately omit `logger` -> MUST emit default structured warning on stderr!
    const trustedRunner = createTrustedCommandRunner({
      repoRoot: fx.repoRoot,
      dataDir: hostDataDir,
      useSeatbelt: true,
      probeSeatbeltFn: flappingProbe,
    });
    const res = await trustedRunner.runTrustedCommand({
      lockEntry: fx.lockEntry,
      manifestBytes: fx.manifestBytes,
      scenario: "s1",
      command_id: "test",
      argv_sha256: fx.argvSha256,
      role: "base",
      srcDir: fx.workDir,
      sandbox: "worktree",
      timeoutMs: 8000,
    });
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.write_confinement).toBe("none");
      expect(res.stdout).toContain("SINGLE_PROBE_OK");
    }
    expect(probeCalls).toBe(1);
    expect(stderrChunks.join("")).toContain("seatbelt_unavailable_fallback_none");

    // 2. Default createReviewExecutors (with NO explicit logger) MUST also emit Seatbelt fallback warning
    //    when Seatbelt probe returns "none" on darwin!
    stderrChunks.length = 0;
    let reviewProbeCalls = 0;
    const reviewRoot = makeTempDir("cimedic-r12-02-rev-");
    const repoRoot = path.join(reviewRoot, "repo");
    const fixturesRoot = path.join(repoRoot, "fixtures");
    const fixtureDir = path.join(fixturesRoot, "shop");
    const reviewDataDir = path.join(reviewRoot, "data");
    const srcRepo = path.join(reviewRoot, "src-repo");
    fs.mkdirSync(path.join(fixtureDir, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(fixtureDir, "mocks"), { recursive: true });
    fs.mkdirSync(path.join(srcRepo, "src"), { recursive: true });
    fs.mkdirSync(path.join(srcRepo, "tests"), { recursive: true });
    fs.mkdirSync(reviewDataDir, { recursive: true });
    fs.mkdirSync(path.join(fixtureDir, "patches"), { recursive: true });
    fs.writeFileSync(path.join(fixtureDir, "patches", "noop.patch"), "", "utf8");
    fs.writeFileSync(path.join(fixtureDir, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
    fs.writeFileSync(path.join(fixtureDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop", patch: "patches/noop.patch" }), "utf8");
    fs.writeFileSync(path.join(srcRepo, "src", "v.mjs"), "export const v = false;\n", "utf8");
    fs.writeFileSync(
      path.join(srcRepo, "tests", "v.test.mjs"),
      [
        'import { v } from "../src/v.mjs";',
        'console.log("TAP version 13");',
        'console.log("# Subtest: tests/v.test.mjs");',
        'console.log(v ? "    ok 1 - check" : "    not ok 1 - check");',
        'console.log("    1..1");',
        'console.log(v ? "ok 1 - tests/v.test.mjs" : "not ok 1 - tests/v.test.mjs");',
        'console.log("1..1");',
        'console.log("# tests 1");',
        'console.log("# suites 0");',
        'console.log(v ? "# pass 1" : "# pass 0");',
        'console.log(v ? "# fail 0" : "# fail 1");',
        'console.log("# cancelled 0");',
        'console.log("# skipped 0");',
        'console.log("# todo 0");',
        "process.exit(v ? 0 : 1);",
        "",
      ].join("\n"),
      "utf8",
    );
    const gitEnv = {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "R12-02",
      GIT_AUTHOR_EMAIL: "r12-02@local",
      GIT_COMMITTER_NAME: "R12-02",
      GIT_COMMITTER_EMAIL: "r12-02@local",
      PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    };
    const git = (cwd: string, args: string[]) => spawnSync("git", args, { cwd, env: gitEnv, encoding: "utf8" }).stdout.trim();
    git(srcRepo, ["init", "--quiet"]);
    git(srcRepo, ["add", "-A"]);
    git(srcRepo, ["commit", "-m", "base"]);
    const baseCommit = git(srcRepo, ["rev-parse", "HEAD"]);
    const baseTree = computeDirectoryTreeHashSync(srcRepo);
    fs.writeFileSync(path.join(srcRepo, "src", "v.mjs"), "export const v = true;\n", "utf8");
    git(srcRepo, ["add", "-A"]);
    git(srcRepo, ["commit", "-m", "head"]);
    const headCommit = git(srcRepo, ["rev-parse", "HEAD"]);
    const headTree = computeDirectoryTreeHashSync(srcRepo);

    const goalId = "g_01JABCDEFGHJKMNPQRSTVWXY72";
    const bareRepo = path.join(reviewDataDir, "repos", `${goalId}.git`);
    fs.mkdirSync(path.dirname(bareRepo), { recursive: true });
    git(reviewRoot, ["clone", "--bare", "--quiet", srcRepo, bareRepo]);

    const tap = createTapParser();
    const baseSha = computeIdsSha256(
      tap.parse("TAP version 13\n# Subtest: tests/v.test.mjs\n    not ok 1 - check\n    1..1\nnot ok 1 - tests/v.test.mjs\n1..1\n# tests 1\n# suites 0\n# pass 0\n# fail 1\n# cancelled 0\n# skipped 0\n# todo 0\n", 1).tests,
    );
    const headSha = computeIdsSha256(
      tap.parse("TAP version 13\n# Subtest: tests/v.test.mjs\n    ok 1 - check\n    1..1\nok 1 - tests/v.test.mjs\n1..1\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n", 0).tests,
    );
    const revArgv = [process.execPath, "tests/v.test.mjs"];
    const revManifestBytes = Buffer.from(
      JSON.stringify({
        name: "shop",
        allowed_scope: ["src/**"],
        test_globs: ["tests/**"],
        acceptance: { command_id: "test", argv: revArgv },
        scenarios: [{ id: "s1", base_commit: baseCommit, script: "scripts/setup.sh", mock: "mocks/noop.json" }],
      }),
      "utf8",
    );
    const revManifestSha = createHash("sha256").update(revManifestBytes).digest("hex");
    fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), revManifestBytes);
    const revLockPath = path.join(fixturesRoot, "TRUSTED.lock");
    fs.writeFileSync(
      revLockPath,
      JSON.stringify({
        entries: [
          {
            name: "shop",
            manifest_sha256: revManifestSha,
            scenarios: [
              {
                id: "s1",
                base_commit: baseCommit,
                base_tree: baseTree,
                trusted_trees: [headTree],
                expected: {
                  [baseTree]: { ids_sha256: baseSha, all_ok: false },
                  [headTree]: { ids_sha256: headSha, all_ok: true },
                },
              },
            ],
          },
        ],
      }),
      "utf8",
    );

    const { run_review } = createReviewExecutors({
      authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
      dataDir: reviewDataDir,
      repoRoot,
      fixturesRoot,
      trustedLockPath: revLockPath,
      useSeatbelt: true,
      probeSeatbeltFn: () => {
        reviewProbeCalls += 1;
        return "none";
      },
    } as Parameters<typeof createReviewExecutors>[0]);

    const goal: GoalSnapshot = {
      goal_id: goalId,
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "s1",
        base_commit: baseCommit,
        allowed_scope: ["src/**"],
        manifest_sha256: revManifestSha,
      },
      acceptance: { command_id: "test", argv_sha256: payloadSha256(revArgv) },
      limits_snapshot: { worker_timeout_ms: 600_000, review_timeout_ms: 300_000, guard_output_bytes_max: 4194304 },
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
      sandbox_kind: "worktree",
      worker_kind: "mock",
    };
    const cmd: ClaimedCommand<RunReviewPayload> = {
      outbox_id: "o_01JABCDEFGHJKMNPQRSTVWXY72",
      goal_id: goalId,
      task_id: "t_01JABCDEFGHJKMNPQRSTVWXY72",
      kind: "run_review",
      payload: {
        task_id: "t_01JABCDEFGHJKMNPQRSTVWXY72",
        base: { kind: "fixture", commit: baseCommit },
        head: headCommit,
        mode: "step",
        plan_version: 1,
        target_task_ids: ["t_01JABCDEFGHJKMNPQRSTVWXY99"],
      },
      attempts: 1,
      claim_token: "tok_r12_02",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY72",
      goal_kill_requested: false,
      goal_terminal: false,
    };
    const ctx: ExecContext = {
      holder: "disp-r12-02",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() { return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }; },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.now(); },
      async getGoalSnapshot() { return goal; },
      async getTaskContext(tid) {
        return { task_id: tid, role: "worker", scope_globs: ["src/**"], has_worker_started: true, has_worker_exited: true, start_command: null };
      },
      artifacts: {
        async putArtifact(_g, _k, bytes) { return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const revRes = await run_review.execute(cmd, ctx);
    expect(revRes.kind).toBe("complete");
    if (revRes.kind === "complete") {
      expect(revRes.drafts[0]?.type).toBe("review.passed");
    }
    // Two review stages (base + head) -> exactly 2 single probes (NOT 4!), and stderr emitted fallback warning!
    expect(reviewProbeCalls).toBe(2);
    expect(stderrChunks.join("")).toContain("seatbelt_unavailable_fallback_none");
  }, 20_000);
});
