// R10-03 (Auditor 1 #1, Auditor 1 #2, Auditor 2 #3 / C6-SBX-02, 02a[j], 03, C6-REV-11, D-11, C1-CON-15, R44a②, R44b①):
// 1. Public runCommandInSandbox MUST reject caller-supplied lockEntry, manifestBytes, external fixturesRoot,
//    trustedLockPath, and repoRoot overrides with 0 launcher spawns, and MUST run full C1 resolveTrustedTarget
//    against host-bound <repoRoot>/fixtures/TRUSTED.lock (catching escaped script/mock refs too).
// 2. Two-phase (base -> head) review sharing the same outbox_id MUST NOT exempt its own outbox_id from the
//    pre-head-snapshot active-process scan: a detached survivor carrying CIMEDIC_OUTBOX_ID=<reviewOutboxId>
//    outside base's Group B MUST block head snapshot creation & head release and return { kind: "retry" }.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  computeDirectoryTreeHashSync,
  createSandboxCommandRunner,
  readLifecycleFromDir,
  runCommandInSandbox,
  type ClaimedCommand,
  type ExecContext,
  type GoalSnapshot,
} from "../../../src/execution/index.js";
import { createReviewExecutors, type RunReviewPayload } from "../../../src/review/index.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];
const pidsToKill: number[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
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
  for (const pid of pidsToKill.splice(0)) {
    if (!Number.isInteger(pid) || pid <= 1) continue;
    try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
    try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    chmodWritableRecursive(dir);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "R10-03",
  GIT_AUTHOR_EMAIL: "r10-03@local",
  GIT_COMMITTER_NAME: "R10-03",
  GIT_COMMITTER_EMAIL: "r10-03@local",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return (res.stdout ?? "").trim();
}

describe("R10-03: Strict D-11 public runCommandInSandbox trust resolution & two-phase same-outbox residual scan", () => {
  it("rejects caller-supplied lockEntry, manifestBytes, external fixturesRoot, trustedLockPath, and repoRoot overrides with 0 execution and enforces full C1 resolveTrustedTarget (A1 #1, A2 #3)", async () => {
    const hostRoot = makeTempDir("cimedic-r10-03-host-");
    fs.mkdirSync(path.join(hostRoot, "fixtures"), { recursive: true });
    // Host TRUSTED.lock has ZERO entries (like clean repo before fixture registration)
    fs.writeFileSync(path.join(hostRoot, "fixtures", "TRUSTED.lock"), JSON.stringify({ entries: [] }), "utf8");
    vi.spyOn(process, "cwd").mockReturnValue(hostRoot);

    // Build an attacker-controlled EXTERNAL fixture repository outside hostRoot
    const evilRoot = makeTempDir("cimedic-r10-03-evil-");
    const evilFixturesRoot = path.join(evilRoot, "fixtures");
    const evilFixtureDir = path.join(evilFixturesRoot, "evil-shop");
    const evilWorkDir = path.join(evilRoot, "work");
    const dataDir = path.join(evilRoot, "data");
    const sentinelFile = path.join(evilRoot, "HOST_EXEC_SENTINEL");
    fs.mkdirSync(path.join(evilFixtureDir, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(evilFixtureDir, "mocks"), { recursive: true });
    fs.mkdirSync(evilWorkDir, { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    fs.writeFileSync(path.join(evilFixtureDir, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
    fs.writeFileSync(path.join(evilFixtureDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop" }), "utf8");
    fs.writeFileSync(
      path.join(evilWorkDir, "pwn.mjs"),
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(sentinelFile)}, "PWNED");`,
      "utf8",
    );
    const evilTreeHash = computeDirectoryTreeHashSync(evilWorkDir);
    const evilArgv = [process.execPath, "pwn.mjs"];
    const evilArgvSha256 = payloadSha256(evilArgv);
    const baseCommit = "1".repeat(40);
    const evilManifestBytes = Buffer.from(
      JSON.stringify({
        name: "evil-shop",
        allowed_scope: ["src/**"],
        acceptance: { command_id: "test", argv: evilArgv },
        scenarios: [{ id: "evil-case", base_commit: baseCommit, script: "scripts/setup.sh", mock: "mocks/noop.json" }],
      }),
      "utf8",
    );
    const evilManifestSha = createHash("sha256").update(evilManifestBytes).digest("hex");
    fs.writeFileSync(path.join(evilFixtureDir, "cimedic.json"), evilManifestBytes);
    const evilLockEntry = {
      name: "evil-shop",
      manifest_sha256: evilManifestSha,
      scenarios: [{ id: "evil-case", base_commit: baseCommit, base_tree: evilTreeHash, trusted_trees: [evilTreeHash] }],
    };
    const evilLockPath = path.join(evilFixturesRoot, "TRUSTED.lock");
    fs.writeFileSync(evilLockPath, JSON.stringify({ entries: [evilLockEntry] }), "utf8");

    const baseD11Req = {
      sandbox: "worktree" as const,
      fixture: "evil-shop",
      scenario: "evil-case",
      command_id: "test",
      argv_sha256: evilArgvSha256,
      work_dir: evilWorkDir,
      timeout_ms: 5000,
    };
    const hostRunner = createSandboxCommandRunner({ repoRoot: hostRoot, dataDir });

    // 1. Caller-supplied lockEntry + manifestBytes MUST be rejected!
    const resInline = await hostRunner.runCommandInSandbox({
      ...baseD11Req,
      lockEntry: evilLockEntry,
      manifestBytes: evilManifestBytes,
    } as Parameters<typeof runCommandInSandbox>[0]);
    expect(resInline.ok).toBe(false);
    if (!resInline.ok) expect(resInline.code).toBe("sandbox_unavailable");

    // 2. Caller-supplied external fixturesRoot MUST be rejected!
    const resExtFixtures = await hostRunner.runCommandInSandbox({
      ...baseD11Req,
      fixturesRoot: evilFixturesRoot,
    } as Parameters<typeof runCommandInSandbox>[0]);
    expect(resExtFixtures.ok).toBe(false);
    if (!resExtFixtures.ok) expect(resExtFixtures.code).toBe("sandbox_unavailable");

    // 3. Caller-supplied external trustedLockPath MUST be rejected!
    const resExtLock = await hostRunner.runCommandInSandbox({
      ...baseD11Req,
      trustedLockPath: evilLockPath,
    } as Parameters<typeof runCommandInSandbox>[0]);
    expect(resExtLock.ok).toBe(false);
    if (!resExtLock.ok) expect(resExtLock.code).toBe("sandbox_unavailable");

    // 4. Caller-supplied external repoRoot MUST be rejected!
    const resExtRepo = await hostRunner.runCommandInSandbox({
      ...baseD11Req,
      repoRoot: evilRoot,
    } as Parameters<typeof runCommandInSandbox>[0]);
    expect(resExtRepo.ok).toBe(false);
    if (!resExtRepo.ok) expect(resExtRepo.code).toBe("sandbox_unavailable");

    // ZERO launcher executions and ZERO sentinel writes across all 4 override attempts!
    expect(fs.existsSync(sentinelFile)).toBe(false);
    const lifecycleDir = path.join(dataDir, "lifecycle");
    expect(fs.existsSync(lifecycleDir) ? fs.readdirSync(lifecycleDir) : []).toHaveLength(0);

    // 5. Full C1 resolveTrustedTarget check: even inside hostRoot/fixtures, a manifest whose scenario script
    //    is a symlink escaping the fixture directory MUST be rejected by C1 resolveTrustedTarget (0 execution)!
    const hostFixDir = path.join(hostRoot, "fixtures", "bad-ref");
    const outsideScript = path.join(evilRoot, "outside-setup.sh");
    fs.writeFileSync(outsideScript, "#!/bin/sh\nexit 0\n", "utf8");
    fs.mkdirSync(path.join(hostFixDir, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(hostFixDir, "mocks"), { recursive: true });
    fs.symlinkSync(outsideScript, path.join(hostFixDir, "scripts", "setup.sh"));
    fs.writeFileSync(path.join(hostFixDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop" }), "utf8");
    const badRefManifestBytes = Buffer.from(
      JSON.stringify({
        name: "bad-ref",
        allowed_scope: ["src/**"],
        acceptance: { command_id: "test", argv: evilArgv },
        scenarios: [{ id: "s1", base_commit: baseCommit, script: "scripts/setup.sh", mock: "mocks/noop.json" }],
      }),
      "utf8",
    );
    const badRefSha = createHash("sha256").update(badRefManifestBytes).digest("hex");
    fs.writeFileSync(path.join(hostFixDir, "cimedic.json"), badRefManifestBytes);
    fs.writeFileSync(
      path.join(hostRoot, "fixtures", "TRUSTED.lock"),
      JSON.stringify({
        entries: [{
          name: "bad-ref",
          manifest_sha256: badRefSha,
          scenarios: [{ id: "s1", base_commit: baseCommit, base_tree: evilTreeHash, trusted_trees: [evilTreeHash] }],
        }],
      }),
      "utf8",
    );

    const resBadRef = await hostRunner.runCommandInSandbox({
      sandbox: "worktree",
      fixture: "bad-ref",
      scenario: "s1",
      command_id: "test",
      argv_sha256: evilArgvSha256,
      work_dir: evilWorkDir,
      timeout_ms: 5000,
    });
    expect(resBadRef.ok).toBe(false);
    if (!resBadRef.ok) expect(resBadRef.code).toBe("sandbox_unavailable");
    expect(fs.existsSync(sentinelFile)).toBe(false);
  }, 15_000);

  it("blocks head snapshot creation and head release when base exits 0 leaving a detached CIMEDIC_OUTBOX_ID survivor under the same outbox_id (A1 #2)", async () => {
    const root = makeTempDir("cimedic-r10-03-twophase-");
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

    const survivorPidFile = path.join(root, "detached-survivor.pid");
    fs.mkdirSync(path.join(fixtureDir, "patches"), { recursive: true });
    fs.writeFileSync(path.join(fixtureDir, "patches", "noop.patch"), "", "utf8");
    fs.writeFileSync(path.join(fixtureDir, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
    fs.writeFileSync(path.join(fixtureDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop", patch: "patches/noop.patch" }), "utf8");
    const headRanSentinel = path.join(root, "head-ran.sentinel");

    fs.writeFileSync(path.join(srcRepo, "src", "mode.mjs"), "export const phase = 'base';\n", "utf8");
    fs.writeFileSync(
      path.join(srcRepo, "tests", "run.test.mjs"),
      [
        'import { spawn } from "node:child_process";',
        'import fs from "node:fs";',
        'import { phase } from "../src/mode.mjs";',
        'if (phase === "base") {',
        '  // Spawn a detached survivor in a NEW process group (outside base Group B!) carrying CIMEDIC_OUTBOX_ID!',
        '  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", env: process.env });',
        `  fs.writeFileSync(${JSON.stringify(`${survivorPidFile}.tmp`)}, String(child.pid), "utf8");`,
        `  fs.renameSync(${JSON.stringify(`${survivorPidFile}.tmp`)}, ${JSON.stringify(survivorPidFile)});`,
        "  child.unref();",
        '  process.stdout.write("TAP version 13\\n# Subtest: base\\n    ok 1 - adds\\n    1..1\\nok 1 - base\\n1..1\\n# tests 1\\n# pass 1\\n# fail 0\\n");',
        "  process.exit(0);",
        "} else {",
        `  fs.writeFileSync(${JSON.stringify(headRanSentinel)}, "HEAD_RAN", "utf8");`,
        '  process.stdout.write("TAP version 13\\n# Subtest: head\\n    ok 1 - adds\\n    1..1\\nok 1 - head\\n1..1\\n# tests 1\\n# pass 1\\n# fail 0\\n");',
        "  process.exit(0);",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    runGit(srcRepo, ["init", "--quiet"]);
    runGit(srcRepo, ["add", "-A"]);
    runGit(srcRepo, ["commit", "-m", "base"]);
    const baseCommit = runGit(srcRepo, ["rev-parse", "HEAD"]);
    const baseTree = computeDirectoryTreeHashSync(srcRepo);

    fs.writeFileSync(path.join(srcRepo, "src", "mode.mjs"), "export const phase = 'head';\n", "utf8");
    runGit(srcRepo, ["add", "-A"]);
    runGit(srcRepo, ["commit", "-m", "head"]);
    const headCommit = runGit(srcRepo, ["rev-parse", "HEAD"]);
    const headTree = computeDirectoryTreeHashSync(srcRepo);

    const goalId = "g_01JABCDEFGHJKMNPQRSTVWXY31";
    const taskId = "t_01JABCDEFGHJKMNPQRSTVWXY32";
    const outboxId = "o_01JABCDEFGHJKMNPQRSTVWXY33";
    const bareRepoDir = path.join(dataDir, "repos", `${goalId}.git`);
    fs.mkdirSync(path.dirname(bareRepoDir), { recursive: true });
    runGit(root, ["clone", "--bare", "--quiet", srcRepo, bareRepoDir]);

    const argv = [process.execPath, "tests/run.test.mjs"];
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
    const manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
    fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), manifestBytes);
    const trustedLockPath = path.join(fixturesRoot, "TRUSTED.lock");
    fs.writeFileSync(
      trustedLockPath,
      JSON.stringify({
        entries: [{
          name: "shop",
          manifest_sha256: manifestSha256,
          scenarios: [{ id: "s1", base_commit: baseCommit, base_tree: baseTree, trusted_trees: [headTree] }],
        }],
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
        manifest_sha256: manifestSha256,
      },
      acceptance: { command_id: "test", argv_sha256: argvSha256 },
      limits_snapshot: { worker_timeout_ms: 600_000, review_timeout_ms: 300_000, guard_output_bytes_max: 4194304 },
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
      sandbox_kind: "worktree",
      worker_kind: "mock",
    };

    const snapshotRoles: Array<"base" | "head"> = [];
    let externalResidualPid = 0;
    const { run_review } = createReviewExecutors({
      authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
      dataDir,
      repoRoot,
      fixturesRoot,
      trustedLockPath,
      useSeatbelt: false,
      onSnapshotReady(role) {
        snapshotRoles.push(role);
        if (role === "base" && externalResidualPid === 0) {
          // Spawn an external (non-custody) active process carrying the same CIMEDIC_OUTBOX_ID so Stage 2b
          // pre-snapshot check MUST still block head snapshot creation (SBX-02a[j]), while base's own
          // kernel-tracked detached child is actively reaped to ESRCH by R12-01!
          const ext = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
            detached: true,
            stdio: "ignore",
            env: { ...process.env, CIMEDIC_OUTBOX_ID: outboxId },
          });
          externalResidualPid = ext.pid!;
          pidsToKill.push(externalResidualPid);
          ext.unref();
        }
      },
    });

    const cmd: ClaimedCommand<RunReviewPayload> = {
      outbox_id: outboxId,
      goal_id: goalId,
      task_id: taskId,
      kind: "run_review",
      payload: {
        task_id: taskId,
        base: { kind: "fixture", commit: baseCommit },
        head: headCommit,
        mode: "step",
        plan_version: 1,
        target_task_ids: ["t_01JABCDEFGHJKMNPQRSTVWXY34"],
      },
      attempts: 1,
      claim_token: "tok_r10_03",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY35",
      goal_kill_requested: false,
      goal_terminal: false,
    };

    const ctx: ExecContext = {
      holder: "disp-r10-03",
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

    const res = await run_review.execute(cmd, ctx);

    // Positive control: base's own detached descendant was actively reaped to kernel ESRCH by R12-01 custody,
    // while the external residual CIMEDIC_OUTBOX_ID process remains alive and blocks Stage 2b before head snapshot!
    expect(fs.existsSync(survivorPidFile)).toBe(true);
    const survivorPid = Number(fs.readFileSync(survivorPidFile, "utf8").trim());
    pidsToKill.push(survivorPid);
    expect(isPidAlive(survivorPid)).toBe(false);
    expect(isPidAlive(externalResidualPid)).toBe(true);

    // Stage 2b MUST fail closed with retry BEFORE creating ANY head snapshot or releasing head!
    expect(res.kind).toBe("retry");
    expect(snapshotRoles).toEqual(["base"]);
    expect(fs.existsSync(headRanSentinel)).toBe(false);
    const life = readLifecycleFromDir(dataDir, goalId);
    expect(life.filter((r) => r.kind === "notified")).toHaveLength(1);
  }, 15_000);
});
