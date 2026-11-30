// R9-01 (Auditor 1 #1 / Auditor 2 #1 / C6-REV-07, 07b, 07c, R47, D-3):
// Public createReviewExecutors bounded kernel reclaim when:
// 1. Launcher (Group A) is frozen by SIGSTOP after release and kill is observed.
// 2. Launcher control pipe disconnects (Group A dies via SIGKILL leaving Group B alive) and kill is observed.
// 3. review.started appendProgress commit hangs while kill is observed.
// 4. Kill is observed BEFORE release (disp.after_os_spawn) while Group A is frozen by SIGSTOP (must abort + confirm Group A ESRCH).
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
  GIT_AUTHOR_NAME: "R9-01",
  GIT_AUTHOR_EMAIL: "r9-01@local",
  GIT_COMMITTER_NAME: "R9-01",
  GIT_COMMITTER_EMAIL: "r9-01@local",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return (res.stdout ?? "").trim();
}

function buildHangingReviewFixture() {
  const root = makeTempDir("cimedic-r9-01-");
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

  const pidRecordFile = path.join(root, "groupb-child.pid");
  fs.writeFileSync(path.join(srcRepo, "src", "cart.mjs"), "export const v = 1;\n", "utf8");
  fs.writeFileSync(
    path.join(srcRepo, "tests", "hang.test.mjs"),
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
  runGit(srcRepo, ["add", "-A"]);
  runGit(srcRepo, ["commit", "-m", "head"]);
  const headCommit = runGit(srcRepo, ["rev-parse", "HEAD"]);
  const headTree = computeDirectoryTreeHashSync(srcRepo);

  const goalId = "g_01JABCDEFGHJKMNPQRSTVWXY01";
  const bareRepoDir = path.join(dataDir, "repos", `${goalId}.git`);
  fs.mkdirSync(path.dirname(bareRepoDir), { recursive: true });
  runGit(root, ["clone", "--bare", "--quiet", srcRepo, bareRepoDir]);

  const argv = [process.execPath, "tests/hang.test.mjs"];
  const argvSha256 = payloadSha256(argv);
  const manifestObj = {
    name: "shop",
    allowed_scope: ["src/**"],
    test_globs: ["tests/**"],
    acceptance: { command_id: "test", argv },
    scenarios: [{ id: "hang-case", base_commit: baseCommit, script: "scripts/setup.sh", mock: "mocks/noop.json" }],
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifestObj, null, 2), "utf8");
  const manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
  fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), manifestBytes);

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
      allowed_scope: ["src/**"],
      manifest_sha256: manifestSha256,
    },
    acceptance: { command_id: "test", argv_sha256: argvSha256 },
    limits_snapshot: { worker_timeout_ms: 600_000, review_timeout_ms: 300_000, guard_output_bytes_max: 4194304 },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };

  return { root, repoRoot, fixturesRoot, trustedLockPath, dataDir, goalId, baseCommit, headCommit, goal, pidRecordFile };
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
    claim_token: "tok_r9_01",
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
    await new Promise((r) => setTimeout(r, 20));
  }
  return fs.existsSync(filePath);
}

async function waitWithCap<T>(promise: Promise<T>, capMs: number): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  return Promise.race([
    promise.then((value) => ({ timedOut: false as const, value })),
    new Promise<{ timedOut: true }>((r) => setTimeout(() => r({ timedOut: true }), capMs)),
  ]);
}

describe("R9-01: Bounded kernel reclaim in public review executor on frozen/disconnected launcher & hung review.started", () => {
  it("reclaims BOTH Group A and Group B to kernel ESRCH within bounded time when launcher is frozen by SIGSTOP after release and kill arrives", async () => {
    const fx = buildHangingReviewFixture();
    const outboxId = "o_01JABCDEFGHJKMNPQRSTVWXY11";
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
    let killTriggeredAt = 0;
    const wakeFns = new Set<() => void>();
    const progress: EventDraft[] = [];
    let launcherPid = 0;
    let childPid = 0;

    const ctx: ExecContext = {
      holder: "disp-r9-01",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: killRequested, goal_terminal: false, stop_requested: killRequested };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress(drafts) {
        progress.push(...drafts);
        if (drafts.some((d) => d.type === "review.started")) {
          const ok = await waitForFile(fx.pidRecordFile, 4500);
          expect(ok).toBe(true);
          childPid = Number(fs.readFileSync(fx.pidRecordFile, "utf8").trim());
          launcherPid = readLauncherPid(fx.dataDir, taskId, outboxId);
          pidsToClean.push(launcherPid, childPid);
          // Freeze launcher (Group A) completely before kill arrives!
          process.kill(launcherPid, "SIGSTOP");
          killRequested = true;
          killTriggeredAt = Date.now();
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
        return { task_id: tid, role: "worker", scope_globs: ["src/**"], has_worker_started: true, has_worker_exited: true, start_command: null };
      },
      artifacts: {
        async putArtifact(_g, _k, bytes) { return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const capped = await waitWithCap(run_review.execute(makeCmd(fx.goalId, outboxId, fx.baseCommit, fx.headCommit), ctx), 9500);
    const doneAt = Date.now();
    expect(capped.timedOut).toBe(false);
    if (capped.timedOut) return;
    expect(killTriggeredAt).toBeGreaterThan(0);
    expect(doneAt - killTriggeredAt).toBeLessThan(2000);
    expect(capped.value.kind).toBe("complete");
    expect(capped.value.drafts?.[0]?.type).toBe("review.rejected");
    expect(capped.value.drafts?.[0]?.payload["outcome"]).toBe("cancelled");
    expect(isPidAlive(launcherPid)).toBe(false);
    expect(isGroupAlive(childPid)).toBe(false);
  }, 15000);

  it("reclaims live Group B to kernel ESRCH when launcher dies abnormally (broken control pipe) while kill is observed", async () => {
    const fx = buildHangingReviewFixture();
    const outboxId = "o_01JABCDEFGHJKMNPQRSTVWXY12";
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
    let killTriggeredAt = 0;
    const wakeFns = new Set<() => void>();
    let launcherPid = 0;
    let childPid = 0;

    const ctx: ExecContext = {
      holder: "disp-r9-01",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: killRequested, goal_terminal: false, stop_requested: killRequested };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress(drafts) {
        if (drafts.some((d) => d.type === "review.started")) {
          const ok = await waitForFile(fx.pidRecordFile, 4500);
          expect(ok).toBe(true);
          childPid = Number(fs.readFileSync(fx.pidRecordFile, "utf8").trim());
          launcherPid = readLauncherPid(fx.dataDir, taskId, outboxId);
          pidsToClean.push(launcherPid, childPid);
          // Kill Group A abruptly (disconnecting control pipe) while Group B stays alive!
          killRequested = true;
          killTriggeredAt = Date.now();
          process.kill(launcherPid, "SIGKILL");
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
        return { task_id: tid, role: "worker", scope_globs: ["src/**"], has_worker_started: true, has_worker_exited: true, start_command: null };
      },
      artifacts: {
        async putArtifact(_g, _k, bytes) { return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const capped = await waitWithCap(run_review.execute(makeCmd(fx.goalId, outboxId, fx.baseCommit, fx.headCommit), ctx), 9500);
    const doneAt = Date.now();
    expect(capped.timedOut).toBe(false);
    if (capped.timedOut) return;
    expect(killTriggeredAt).toBeGreaterThan(0);
    expect(doneAt - killTriggeredAt).toBeLessThan(2000);
    expect(capped.value.kind).toBe("complete");
    expect(capped.value.drafts?.[0]?.type).toBe("review.rejected");
    expect(capped.value.drafts?.[0]?.payload["outcome"]).toBe("cancelled");
    expect(isGroupAlive(childPid)).toBe(false);
  }, 15000);

  it("reclaims Group A and Group B within bounded time when review.started appendProgress hangs and kill is observed", async () => {
    const fx = buildHangingReviewFixture();
    const outboxId = "o_01JABCDEFGHJKMNPQRSTVWXY13";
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
    let killTriggeredAt = 0;
    const wakeFns = new Set<() => void>();
    let launcherPid = 0;
    let childPid = 0;

    const ctx: ExecContext = {
      holder: "disp-r9-01",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: killRequested, goal_terminal: false, stop_requested: killRequested };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress(drafts) {
        if (drafts.some((d) => d.type === "review.started")) {
          const ok = await waitForFile(fx.pidRecordFile, 4500);
          expect(ok).toBe(true);
          childPid = Number(fs.readFileSync(fx.pidRecordFile, "utf8").trim());
          launcherPid = readLauncherPid(fx.dataDir, taskId, outboxId);
          pidsToClean.push(launcherPid, childPid);
          // Freeze launcher AND hang review.started commit forever while kill arrives!
          process.kill(launcherPid, "SIGSTOP");
          killRequested = true;
          killTriggeredAt = Date.now();
          for (const fn of wakeFns) fn();
          await new Promise<void>(() => {});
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
        return { task_id: tid, role: "worker", scope_globs: ["src/**"], has_worker_started: true, has_worker_exited: true, start_command: null };
      },
      artifacts: {
        async putArtifact(_g, _k, bytes) { return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const capped = await waitWithCap(run_review.execute(makeCmd(fx.goalId, outboxId, fx.baseCommit, fx.headCommit), ctx), 9500);
    const doneAt = Date.now();
    expect(capped.timedOut).toBe(false);
    if (capped.timedOut) return;
    expect(killTriggeredAt).toBeGreaterThan(0);
    expect(doneAt - killTriggeredAt).toBeLessThan(2000);
    expect(capped.value.kind).toBe("complete");
    expect(capped.value.drafts?.[0]?.type).toBe("review.rejected");
    expect(capped.value.drafts?.[0]?.payload["outcome"]).toBe("cancelled");
    expect(isPidAlive(launcherPid)).toBe(false);
    expect(isGroupAlive(childPid)).toBe(false);
  }, 15000);

  it("aborts and confirms Group A reaches kernel ESRCH before returning cancelled when kill arrives BEFORE release while launcher is frozen", async () => {
    const fx = buildHangingReviewFixture();
    const outboxId = "o_01JABCDEFGHJKMNPQRSTVWXY14";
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
    let launcherPid = 0;

    const ctx: ExecContext = {
      holder: "disp-r9-01",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: killRequested, goal_terminal: false, stop_requested: killRequested };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause(name) {
        if (name === "disp.after_os_spawn") {
          launcherPid = readLauncherPid(fx.dataDir, taskId, outboxId);
          pidsToClean.push(launcherPid);
          // Freeze Group A BEFORE release while triggering kill before assertLive({ lock: true })!
          process.kill(launcherPid, "SIGSTOP");
          killRequested = true;
        }
      },
      async nowMs() { return Date.now(); },
      async getGoalSnapshot() { return fx.goal; },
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

    const res = await run_review.execute(makeCmd(fx.goalId, outboxId, fx.baseCommit, fx.headCommit), ctx);
    expect(launcherPid).toBeGreaterThan(1);
    expect(res.kind).toBe("complete");
    expect(res.drafts?.[0]?.type).toBe("review.rejected");
    expect(res.drafts?.[0]?.payload["outcome"]).toBe("cancelled");
    // Group A MUST be confirmed kernel ESRCH BEFORE returning cancelled!
    expect(isPidAlive(launcherPid)).toBe(false);
    expect(fs.existsSync(fx.pidRecordFile)).toBe(false);
  }, 12000);
});
