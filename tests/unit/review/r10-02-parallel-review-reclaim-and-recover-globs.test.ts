// R10-02 (Auditor 2 #2, Auditor 2 Imp #3 / C6-REV-07, 07b, 07c[b], 08a, R47):
// 1. Frozen (SIGSTOP) review launcher: once kill is observed, parallel independent Group A + Group B reclaim
//    reaches kernel ESRCH in < 1,000 ms (measuring killSubmittedAt, killObservedAt, groupEmptyConfirmedAt).
// 2. Post-release immediate kill re-check runs BEFORE awaiting slow review.started appendProgress.
// 3. recover() preserves Claim 1 persisted manifest test_globs (review-binding.json) so tests_untouched
//    matches execute() even without global deps.testGlobs (and fails closed retry on corrupt binding).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeDirectoryTreeHashSync,
  stopAndConfirmGroupB,
  type ClaimedCommand,
  type EventDraft,
  type ExecContext,
  type GoalSnapshot,
  type ProcessControl,
} from "../../../src/execution/index.js";
import { createReviewExecutors, type RunReviewPayload } from "../../../src/review/index.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];
const pidsToClean: number[] = [];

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

function isGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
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
  for (const pid of pidsToClean.splice(0)) {
    if (!Number.isInteger(pid) || pid <= 1) continue;
    try { process.kill(pid, "SIGCONT"); } catch { /* ignore */ }
    try { process.kill(-pid, "SIGCONT"); } catch { /* ignore */ }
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
  GIT_AUTHOR_NAME: "R10-02",
  GIT_AUTHOR_EMAIL: "r10-02@local",
  GIT_COMMITTER_NAME: "R10-02",
  GIT_COMMITTER_EMAIL: "r10-02@local",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return (res.stdout ?? "").trim();
}

function buildReviewFixture(opts?: { readonly customTestGlobs?: readonly string[]; readonly touchTestsHelperInHead?: boolean }) {
  const root = makeTempDir("cimedic-r10-02-");
  const repoRoot = path.join(root, "repo");
  const fixturesRoot = path.join(repoRoot, "fixtures");
  const fixtureDir = path.join(fixturesRoot, "shop");
  const dataDir = path.join(root, "data");
  const srcRepo = path.join(root, "src-repo");
  const testDirName = opts?.customTestGlobs ? "spec_checks" : "tests";
  fs.mkdirSync(path.join(fixtureDir, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(fixtureDir, "mocks"), { recursive: true });
  fs.mkdirSync(path.join(srcRepo, "src"), { recursive: true });
  fs.mkdirSync(path.join(srcRepo, "tests"), { recursive: true });
  fs.mkdirSync(path.join(srcRepo, testDirName), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  fs.writeFileSync(path.join(fixtureDir, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
  fs.mkdirSync(path.join(fixtureDir, "patches"), { recursive: true });
  fs.writeFileSync(path.join(fixtureDir, "patches", "noop.patch"), "diff --git a/a b/a\n", "utf8");
  fs.writeFileSync(path.join(fixtureDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop", patch: "patches/noop.patch" }), "utf8");

  const pidRecordFile = path.join(root, "groupb-child.pid");
  fs.writeFileSync(path.join(srcRepo, "src", "cart.mjs"), "export const v = 1;\n", "utf8");
  fs.writeFileSync(path.join(srcRepo, "tests", "helper.mjs"), "export const helper = 1;\n", "utf8");
  fs.writeFileSync(
    path.join(srcRepo, testDirName, "hang.test.mjs"),
    [
      'import fs from "node:fs";',
      'process.on("SIGTERM", () => {});',
      `fs.writeFileSync(${JSON.stringify(`${pidRecordFile}.tmp`)}, String(process.pid), "utf8");`,
      `fs.renameSync(${JSON.stringify(`${pidRecordFile}.tmp`)}, ${JSON.stringify(pidRecordFile)});`,
      "setInterval(() => {}, 1000);",
      "",
    ].join("\n"),
    "utf8",
  );

  runGit(srcRepo, ["init", "--quiet"]);
  runGit(srcRepo, ["add", "-A"]);
  runGit(srcRepo, ["commit", "-m", "base"]);
  const baseCommit = runGit(srcRepo, ["rev-parse", "HEAD"]);
  const baseTree = computeDirectoryTreeHashSync(srcRepo);

  fs.writeFileSync(path.join(srcRepo, "src", "cart.mjs"), "export const v = 2;\n", "utf8");
  if (opts?.touchTestsHelperInHead) {
    // Modify tests/helper.mjs (outside custom spec_checks/**, inside default tests/**!)
    fs.writeFileSync(path.join(srcRepo, "tests", "helper.mjs"), "export const helper = 2;\n", "utf8");
  }
  runGit(srcRepo, ["add", "-A"]);
  runGit(srcRepo, ["commit", "-m", "head"]);
  const headCommit = runGit(srcRepo, ["rev-parse", "HEAD"]);
  const headTree = computeDirectoryTreeHashSync(srcRepo);

  const goalId = "g_01JABCDEFGHJKMNPQRSTVWXY01";
  const bareRepoDir = path.join(dataDir, "repos", `${goalId}.git`);
  fs.mkdirSync(path.dirname(bareRepoDir), { recursive: true });
  runGit(root, ["clone", "--bare", "--quiet", srcRepo, bareRepoDir]);

  const argv = [process.execPath, `${testDirName}/hang.test.mjs`];
  const argvSha256 = payloadSha256(argv);
  const allowedScope = opts?.touchTestsHelperInHead ? ["src/**", "tests/**"] : ["src/**"];
  const testGlobs = opts?.customTestGlobs ? [...opts.customTestGlobs] : ["tests/**"];
  const manifestObj = {
    name: "shop",
    allowed_scope: allowedScope,
    test_globs: testGlobs,
    acceptance: { command_id: "test", argv },
    scenarios: [{ id: "hang-case", base_commit: baseCommit, script: "scripts/setup.sh", mock: "mocks/noop.json" }],
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifestObj, null, 2), "utf8");
  const manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
  const manifestPath = path.join(fixtureDir, "cimedic.json");
  fs.writeFileSync(manifestPath, manifestBytes);

  const lockEntry = {
    name: "shop",
    manifest_sha256: manifestSha256,
    scenarios: [{ id: "hang-case", base_commit: baseCommit, base_tree: baseTree, trusted_trees: [headTree] }],
  };
  const trustedLockPath = path.join(fixturesRoot, "TRUSTED.lock");
  fs.writeFileSync(trustedLockPath, JSON.stringify({ entries: [lockEntry] }, null, 2), "utf8");

  const goal: GoalSnapshot = {
    goal_id: goalId,
    target: {
      kind: "local-fixture",
      origin: "fixture",
      fixture: "shop",
      scenario: "hang-case",
      base_commit: baseCommit,
      allowed_scope: allowedScope,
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
    manifestPath,
    dataDir,
    goalId,
    baseCommit,
    headCommit,
    goal,
    pidRecordFile,
    allowedScope,
  };
}

function makeCmd(goalId: string, outboxId: string, baseCommit: string, headCommit: string): ClaimedCommand<RunReviewPayload> {
  return {
    outbox_id: outboxId,
    goal_id: goalId,
    task_id: "t_01JABCDEFGHJKMNPQRSTVWXY02",
    kind: "run_review",
    payload: {
      task_id: "t_01JABCDEFGHJKMNPQRSTVWXY02",
      base: { kind: "fixture", commit: baseCommit },
      head: headCommit,
      mode: "step",
      plan_version: 1,
      target_task_ids: ["t_01JABCDEFGHJKMNPQRSTVWXY03"],
    },
    attempts: 1,
    claim_token: "tok_r10_02",
    claimed_at: new Date().toISOString(),
    enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY04",
    goal_kill_requested: false,
    goal_terminal: false,
  };
}

function readLauncherPid(dataDir: string, taskId: string, outboxId: string): number {
  const p = path.join(dataDir, "reviews", taskId, ".cimedic", outboxId, "launcher.json");
  const raw = JSON.parse(fs.readFileSync(p, "utf8")) as { launcher_pid: number };
  return raw.launcher_pid;
}

async function waitForFile(filePath: string, timeoutMs = 3000): Promise<boolean> {
  const dl = Date.now() + timeoutMs;
  while (Date.now() < dl) {
    if (fs.existsSync(filePath)) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return fs.existsSync(filePath);
}

describe("R10-02: Parallel <1000ms review independent reclaim, immediate post-release check, and recover() test_globs persistence", () => {
  it("reclaims SIGSTOP-frozen review launcher Group A + Group B to kernel ESRCH in < 1000ms from kill observation (A2 #2)", async () => {
    const fx = buildReviewFixture();
    const outboxId = "o_01JABCDEFGHJKMNPQRSTVWXY21";
    const taskId = "t_01JABCDEFGHJKMNPQRSTVWXY02";
    const { run_review } = createReviewExecutors({
      dataDir: fx.dataDir,
      repoRoot: fx.repoRoot,
      fixturesRoot: fx.fixturesRoot,
      trustedLockPath: fx.trustedLockPath,
      useSeatbelt: false,
      authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
      wakePollMs: 40,
    });

    let killRequested = false;
    let killSubmittedAt = 0;
    let killObservedAt = 0;
    let launcherPid = 0;
    let childPid = 0;
    const wakeFns = new Set<() => void>();

    const ctx: ExecContext = {
      holder: "disp-r10-02",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        if (killRequested && killObservedAt === 0) {
          killObservedAt = Date.now();
        }
        return { live: true, kill_requested: killRequested, goal_terminal: false, stop_requested: killRequested };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress(drafts) {
        if (drafts.some((d) => d.type === "review.started")) {
          const ok = await waitForFile(fx.pidRecordFile, 3000);
          expect(ok).toBe(true);
          childPid = Number(fs.readFileSync(fx.pidRecordFile, "utf8").trim());
          launcherPid = readLauncherPid(fx.dataDir, taskId, outboxId);
          pidsToClean.push(launcherPid, childPid);
          expect(isPidAlive(launcherPid)).toBe(true);
          expect(isGroupAlive(childPid)).toBe(true);
          // Freeze launcher completely BEFORE kill arrives!
          process.kill(launcherPid, "SIGSTOP");
          killSubmittedAt = Date.now();
          killRequested = true;
          for (const fn of wakeFns) fn();
        }
      },
      onWake(fn) {
        wakeFns.add(fn);
        return () => wakeFns.delete(fn);
      },
      async pause() {},
      async nowMs() { return Date.now(); },
      async getGoalSnapshot() { return fx.goal; },
      async getTaskContext(tid) {
        return { task_id: tid, role: "worker", scope_globs: fx.allowedScope, has_worker_started: true, has_worker_exited: true, start_command: null };
      },
      artifacts: {
        async putArtifact(_g, _k, bytes) { return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const res = await run_review.execute(makeCmd(fx.goalId, outboxId, fx.baseCommit, fx.headCommit), ctx);
    const groupEmptyConfirmedAt = Date.now();

    expect(res.kind).toBe("complete");
    expect(res.drafts?.[0]?.type).toBe("review.rejected");
    expect(res.drafts?.[0]?.payload["outcome"]).toBe("cancelled");
    expect(isPidAlive(launcherPid)).toBe(false);
    expect(isGroupAlive(childPid)).toBe(false);
    expect(killSubmittedAt).toBeGreaterThan(0);
    expect(killObservedAt).toBeGreaterThanOrEqual(killSubmittedAt);
    // C6-REV-07c[b] / A2 #2: From kill observation to confirmed kernel ESRCH MUST stay strictly < 1,000 ms!
    expect(groupEmptyConfirmedAt - killObservedAt).toBeLessThan(1000);
  }, 12_000);

  it("re-checks kill immediately after release BEFORE awaiting slow review.started appendProgress (A2 #2)", async () => {
    const fx = buildReviewFixture();
    const outboxId = "o_01JABCDEFGHJKMNPQRSTVWXY22";
    const taskId = "t_01JABCDEFGHJKMNPQRSTVWXY02";
    const { run_review } = createReviewExecutors({
      dataDir: fx.dataDir,
      repoRoot: fx.repoRoot,
      fixturesRoot: fx.fixturesRoot,
      trustedLockPath: fx.trustedLockPath,
      useSeatbelt: false,
      authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
      // Long poll interval isolates the immediate post-release kill re-check!
      wakePollMs: 4000,
    });

    let killRequested = false;
    let killSubmittedAt = 0;
    let killObservedAt = 0;
    let groupBPgid = 0;
    let groupBEsrchAt = 0;
    let appendProgressCalled = false;
    let slowAppendTimer: ReturnType<typeof setTimeout> | null = null;
    let launcherPid = 0;
    let esrchSampler: ReturnType<typeof setInterval> | null = null;

    const ctx: ExecContext = {
      holder: "disp-r10-02b",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        if (killRequested && killObservedAt === 0) {
          killObservedAt = Date.now();
          const revPidPath = path.join(fx.dataDir, "reviews", taskId, ".cimedic", outboxId, "review.pid");
          esrchSampler = setInterval(() => {
            if (groupBPgid <= 0 && fs.existsSync(revPidPath)) {
              try {
                const parsed = JSON.parse(fs.readFileSync(revPidPath, "utf8")) as { pgid_B?: number };
                if (typeof parsed.pgid_B === "number" && parsed.pgid_B > 1) {
                  groupBPgid = parsed.pgid_B;
                }
              } catch {
                // ignore mid-write
              }
            }
            if (groupBPgid > 1 && groupBEsrchAt === 0 && !isGroupAlive(groupBPgid)) {
              groupBEsrchAt = Date.now();
              if (esrchSampler) {
                clearInterval(esrchSampler);
                esrchSampler = null;
              }
            }
          }, 10);
        }
        return { live: true, kill_requested: killRequested, goal_terminal: false, stop_requested: killRequested };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress(drafts) {
        if (drafts.some((d) => d.type === "review.started")) {
          appendProgressCalled = true;
          // Simulate slow DB appendProgress (2500ms)
          await new Promise<void>((resolve) => {
            slowAppendTimer = setTimeout(resolve, 2500);
          });
        }
      },
      onWake() { return () => {}; },
      async pause(point) {
        if (point === "disp.between_recheck_and_release") {
          // Kill arrives right in the narrow window after pre-release assertLive and before release completes!
          launcherPid = readLauncherPid(fx.dataDir, taskId, outboxId);
          pidsToClean.push(launcherPid);
          killSubmittedAt = Date.now();
          killRequested = true;
        }
      },
      async nowMs() { return Date.now(); },
      async getGoalSnapshot() { return fx.goal; },
      async getTaskContext(tid) {
        return { task_id: tid, role: "worker", scope_globs: fx.allowedScope, has_worker_started: true, has_worker_exited: true, start_command: null };
      },
      artifacts: {
        async putArtifact(_g, _k, bytes) { return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const res = await run_review.execute(makeCmd(fx.goalId, outboxId, fx.baseCommit, fx.headCommit), ctx);
    const doneAt = Date.now();
    if (slowAppendTimer) clearTimeout(slowAppendTimer);
    if (esrchSampler) clearInterval(esrchSampler);
    if (groupBPgid <= 0) {
      const revPidPath = path.join(fx.dataDir, "reviews", taskId, ".cimedic", outboxId, "review.pid");
      if (fs.existsSync(revPidPath)) {
        try {
          const parsed = JSON.parse(fs.readFileSync(revPidPath, "utf8")) as { pgid_B?: number };
          if (typeof parsed.pgid_B === "number" && parsed.pgid_B > 1) groupBPgid = parsed.pgid_B;
        } catch {
          // ignore
        }
      }
    }
    if (groupBEsrchAt === 0 && (groupBPgid <= 1 || !isGroupAlive(groupBPgid))) {
      groupBEsrchAt = doneAt;
    }

    expect(res.kind).toBe("complete");
    expect(res.drafts?.[0]?.payload["outcome"]).toBe("cancelled");
    expect(killSubmittedAt).toBeGreaterThan(0);
    expect(killObservedAt).toBeGreaterThan(0);
    expect(groupBEsrchAt).toBeGreaterThan(0);
    // Must observe kill immediately after release WITHOUT blocking 2500ms on slow review.started appendProgress!
    expect(appendProgressCalled).toBe(false);
    // Record & assert BOTH Group B kernel ESRCH latency AND executor return latency separately (<1000ms) (A2 #4)!
    expect(groupBEsrchAt - killObservedAt).toBeLessThan(1000);
    expect(doneAt - killObservedAt).toBeLessThan(1000);
    expect(doneAt - killSubmittedAt).toBeLessThan(2000);
    expect(isPidAlive(launcherPid)).toBe(false);
    if (groupBPgid > 1) {
      expect(isGroupAlive(groupBPgid)).toBe(false);
    }
  }, 12_000);

  it("recover() preserves Claim 1 persisted manifest test_globs (spec_checks/**) instead of falling back to global default globs (A2 Imp #3)", async () => {
    const fx = buildReviewFixture({
      customTestGlobs: ["spec_checks/**"],
      touchTestsHelperInHead: true,
    });
    const outboxId = "o_01JABCDEFGHJKMNPQRSTVWXY23";
    const taskId = "t_01JABCDEFGHJKMNPQRSTVWXY02";

    // Claim 1: execute() binds manifest test_globs=["spec_checks/**"], sees tests/helper.mjs is NOT a test file,
    // passes Stage 1, releases Stage 2, and then loses claim mid-run (stale claim on review.started).
    const exec1 = createReviewExecutors({
      dataDir: fx.dataDir,
      repoRoot: fx.repoRoot,
      fixturesRoot: fx.fixturesRoot,
      trustedLockPath: fx.trustedLockPath,
      useSeatbelt: false,
      authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
      wakePollMs: 40,
    }).run_review;

    const claim1Events: EventDraft[] = [];
    const ctx1: ExecContext = {
      holder: "disp-claim-1",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress(drafts) {
        claim1Events.push(...drafts);
        // Simulate Claim 1 losing its lease right after Stage 2 release!
        const staleErr = new Error("lease expired") as Error & { code?: string };
        staleErr.code = "StaleClaim";
        throw staleErr;
      },
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.now(); },
      async getGoalSnapshot() { return fx.goal; },
      async getTaskContext(tid) {
        return { task_id: tid, role: "worker", scope_globs: fx.allowedScope, has_worker_started: true, has_worker_exited: true, start_command: null };
      },
      artifacts: {
        async putArtifact(_g, _k, bytes) { return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const res1 = await exec1.execute(makeCmd(fx.goalId, outboxId, fx.baseCommit, fx.headCommit), ctx1);
    expect(res1.kind).toBe("abandoned");

    // Remove manifest from disk before Claim 2 recover() to prove recover() uses Claim 1's persisted test_globs binding!
    fs.unlinkSync(fx.manifestPath);

    // Claim 2: fresh executor with NO global testGlobs override runs recover()
    const exec2 = createReviewExecutors({
      dataDir: fx.dataDir,
      repoRoot: fx.repoRoot,
      fixturesRoot: fx.fixturesRoot,
      trustedLockPath: fx.trustedLockPath,
      useSeatbelt: false,
      authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
    }).run_review;

    const cmd2 = {
      ...makeCmd(fx.goalId, outboxId, fx.baseCommit, fx.headCommit),
      attempts: 2,
      spawn_host: "host-a",
    };
    const ctx2: ExecContext = {
      ...ctx1,
      holder: "disp-claim-2",
      async appendProgress() {},
    };

    const res2 = await exec2.recover(cmd2, { events_for_outbox: [], spawn_host: "host-a" }, ctx2);
    expect(res2.kind).toBe("complete");
    expect(res2.drafts?.[0]?.type).toBe("review.rejected");
    const checks = res2.drafts?.[0]?.payload["checks"] as Array<{ id: string; ok: boolean; detail: string }>;
    const testsUntouched = checks.find((c) => c.id === "tests_untouched");
    expect(testsUntouched).toBeDefined();
    // Under Claim 1's persisted test_globs=["spec_checks/**"], tests/helper.mjs is NOT a test file -> ok: true!
    expect(testsUntouched?.ok).toBe(true);

    // Also verify corrupt persisted review-binding.json fails closed with retry!
    const bindingPath = path.join(fx.dataDir, "reviews", taskId, ".cimedic", outboxId, "review-binding.json");
    expect(fs.existsSync(bindingPath)).toBe(true);
    fs.writeFileSync(bindingPath, "{corrupt json", "utf8");
    const resCorrupt = await exec2.recover(cmd2, { events_for_outbox: [], spawn_host: "host-a" }, ctx2);
    expect(resCorrupt.kind).toBe("retry");
  }, 15_000);

  it("stopAndConfirmGroupB(directSigkill) verifies and kills Group A, re-reads PID, then Group B in strict frozen R45b ③④ sequential order under one shared deadline (R16-01 / A2 C5)", async () => {
    const outboxId = "o_parallel_ab";
    const pgidA = 41001;
    const pgidB = 41002;
    let aliveA = true;
    let aliveB = true;
    let activeScans = 0;
    let maxConcurrentScans = 0;
    const order: string[] = [];

    const pc: ProcessControl = {
      async scanGroup(pgid) {
        activeScans += 1;
        maxConcurrentScans = Math.max(maxConcurrentScans, activeScans);
        try {
          await new Promise((r) => setTimeout(r, 120));
          if (pgid === pgidA && aliveA) {
            return [{
              pid: pgidA,
              pgid: pgidA,
              startTime: "1700000000.111111",
              cpuSeconds: 0,
              rssMib: 1,
              command: `node launcher.js --outbox ${outboxId}`,
              hasEnvMarker: false,
              envReadable: true,
            }];
          }
          if (pgid === pgidB && aliveB) {
            return [{
              pid: pgidB,
              pgid: pgidB,
              startTime: "1700000000.222222",
              cpuSeconds: 0,
              rssMib: 1,
              command: "node child.js",
              hasEnvMarker: true,
              envReadable: true,
            }];
          }
          return [];
        } finally {
          activeScans -= 1;
        }
      },
      async scanByOutbox() {
        return [];
      },
      async readGroupStats() {
        return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 };
      },
      async isGroupEmpty(pgid) {
        if (pgid === pgidA) return !aliveA;
        if (pgid === pgidB) return !aliveB;
        return true;
      },
      async signalGroup(pgid, sig) {
        order.push(`signal:${pgid}:${sig}`);
        if (sig === "SIGKILL") {
          if (pgid === pgidA) aliveA = false;
          if (pgid === pgidB) aliveB = false;
        }
      },
    };

    const res = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId,
      launcherRecord: {
        launcher_pid: pgidA,
        pgid_A: pgidA,
        launcher_start: "1700000000.111111",
        outbox_id: outboxId,
        written_at: new Date().toISOString(),
      },
      pidRecord: {
        pgid_B: pgidB,
        leader_pid: pgidB,
        leader_start: "1700000000.222222",
        outbox_id: outboxId,
        written_at: new Date().toISOString(),
      },
      rereadPidRecord: () => {
        order.push("reread");
        return {
          status: "ok",
          record: {
            pgid_B: pgidB,
            leader_pid: pgidB,
            leader_start: "1700000000.222222",
            outbox_id: outboxId,
            written_at: new Date().toISOString(),
          },
        };
      },
      hasLauncherOnly: false,
      graceMs: 0,
      directSigkill: true,
      deadlineMs: Date.now() + 900,
    });

    expect(res.confirmedGone).toBe(true);
    // Strict frozen R45b ③④ order (R16-01 / A2 C5): Group A -> re-read PID -> Group B (never concurrent),
    // still completing within the single shared 900ms monotonic deadline!
    expect(maxConcurrentScans).toBe(1);
    expect(order).toEqual([`signal:${pgidA}:SIGKILL`, "reread", `signal:${pgidB}:SIGKILL`]);
  }, 5_000);
});
