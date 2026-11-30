// R9-03 (Auditor 1 #3 / Auditor 2 #3 / C6-SBX-02a[j], R44b①):
// Tests the DEFAULT pre-snapshot / pre-spawn active-process cross-check (NO mocked boolean overrides!):
// 1. Detached live process carrying CIMEDIC_OUTBOX_ID after supervisor exit still triggers retry (0 beginSpawn, 0 snapshots).
// 2. Persisted launcher.json (before any lifecycle `notified` row exists) with live Group A triggers retry (0 beginSpawn, 0 snapshots).
// 3. Authoritative TaskContext start_command.outbox_id (or running/unexited worker) triggers marker scan & retry (0 beginSpawn, 0 snapshots).
// 4. Corrupt/unreadable lifecycle or hint evidence fails closed with retry (0 beginSpawn, 0 snapshots).
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  appendLifecycleEvent,
  computeDirectoryTreeHashSync,
  type ClaimedCommand,
  type ExecContext,
  type GoalSnapshot,
  type TaskContext,
} from "../../../src/execution/index.js";
import { createReviewExecutors, type RunReviewPayload } from "../../../src/review/index.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];
const pgidsToKill: number[] = [];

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
  for (const pgid of pgidsToKill.splice(0)) {
    if (!Number.isInteger(pgid) || pgid <= 1) continue;
    try { process.kill(-pgid, "SIGKILL"); } catch { /* ignore */ }
    try { process.kill(pgid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    chmodWritableRecursive(dir);
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "R9-03",
  GIT_AUTHOR_EMAIL: "r9-03@local",
  GIT_COMMITTER_NAME: "R9-03",
  GIT_COMMITTER_EMAIL: "r9-03@local",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return (res.stdout ?? "").trim();
}

function buildReviewFixture(goalId: string) {
  const root = makeTempDir("cimedic-r9-03-");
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
  fs.writeFileSync(path.join(srcRepo, "src", "cart.mjs"), "export const v = 1;\n", "utf8");
  fs.writeFileSync(
    path.join(srcRepo, "tests", "cart.test.mjs"),
    'console.log("TAP version 13\\nok 1 - a\\n1..1");\n',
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
    scenarios: [{ id: "s1", base_commit: baseCommit, script: "scripts/setup.sh", mock: "mocks/noop.json" }],
  };
  const manifestBytes = Buffer.from(JSON.stringify(manifestObj, null, 2), "utf8");
  const manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
  fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), manifestBytes);

  const lockEntry = {
    name: "shop",
    manifest_sha256: manifestSha256,
    scenarios: [{ id: "s1", base_commit: baseCommit, base_tree: baseTree, trusted_trees: [headTree] }],
  };
  const trustedLockPath = path.join(fixturesRoot, "TRUSTED.lock");
  fs.writeFileSync(trustedLockPath, JSON.stringify({ entries: [lockEntry] }, null, 2), "utf8");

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
  return { root, repoRoot, fixturesRoot, trustedLockPath, dataDir, goalId, baseCommit, headCommit, goal };
}

function makeCtx(goal: GoalSnapshot, taskCtxOverride?: Partial<TaskContext>) {
  let spawnIntents = 0;
  const ctx: ExecContext = {
    holder: "disp-r9-03",
    host_id: "host-a",
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() {
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() {
      spawnIntents += 1;
      return { ok: true };
    },
    async appendProgress() {},
    onWake() { return () => {}; },
    async pause() {},
    async nowMs() { return Date.now(); },
    async getGoalSnapshot() { return goal; },
    async getTaskContext(tid) {
      return {
        task_id: tid,
        role: "worker",
        scope_globs: ["src/**"],
        has_worker_started: true,
        has_worker_exited: true,
        start_command: null,
        ...taskCtxOverride,
      };
    },
    artifacts: {
      async putArtifact(_g, _k, bytes) { return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
      async getArtifact() { return new Uint8Array(0); },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
  return { ctx, get spawnIntents() { return spawnIntents; } };
}

function makeCmd(goalId: string, outboxId: string, baseCommit: string, headCommit: string): ClaimedCommand<RunReviewPayload> {
  return {
    outbox_id: outboxId,
    goal_id: goalId,
    task_id: "t_rev_r9_03",
    kind: "run_review",
    payload: {
      task_id: "t_rev_r9_03",
      base: { kind: "fixture", commit: baseCommit },
      head: headCommit,
      mode: "step",
      plan_version: 1,
      target_task_ids: ["t_w_r9_03"],
    },
    attempts: 1,
    claim_token: "tok_r9_03",
    claimed_at: new Date().toISOString(),
    enqueued_event_id: "e_r9_03",
    goal_kill_requested: false,
    goal_terminal: false,
    spawn_intent_at: null,
    spawn_host: null,
  };
}

function countSnapshots(dataDir: string): number {
  const snapRoot = path.join(dataDir, "snapshots");
  return fs.existsSync(snapRoot) ? fs.readdirSync(snapRoot).length : 0;
}

describe("R9-03: Default pre-snapshot / pre-spawn active Goal process cross-check (C6-SBX-02a[j], R44b①)", () => {
  it("blocks with retry (0 beginSpawn, 0 snapshots) when a detached process carries CIMEDIC_OUTBOX_ID even AFTER supervisor exit in lifecycle log", async () => {
    const goalId = "g_r9_03_post_exit";
    const prevOutbox = "o_r9_03_prev_escaped";
    const fx = buildReviewFixture(goalId);

    // Record a completed lifecycle pair (notified + supervisor exit) for prevOutbox
    appendLifecycleEvent(fx.dataDir, {
      kind: "notified",
      role: "worker",
      goal_id: goalId,
      task_id: "t_w_r9_03",
      outbox_id: prevOutbox,
      pgid: 999999,
      source: "supervisor",
      monotonic_ms: 100,
      wall_ts: new Date().toISOString(),
    });
    appendLifecycleEvent(fx.dataDir, {
      kind: "exit",
      role: "worker",
      goal_id: goalId,
      task_id: "t_w_r9_03",
      outbox_id: prevOutbox,
      pgid: 999999,
      exit_code: 0,
      signal: null,
      source: "supervisor",
      monotonic_ms: 200,
      wall_ts: new Date().toISOString(),
    });

    // Spawn a real detached survivor outside the original PGID carrying CIMEDIC_OUTBOX_ID=prevOutbox
    const escaped = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, CIMEDIC_OUTBOX_ID: prevOutbox },
    });
    pgidsToKill.push(escaped.pid!);
    await new Promise((r) => setTimeout(r, 80));

    const { run_review } = createReviewExecutors({
      authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
      dataDir: fx.dataDir,
      repoRoot: fx.repoRoot,
      fixturesRoot: fx.fixturesRoot,
      trustedLockPath: fx.trustedLockPath,
      useSeatbelt: false,
    });
    const h = makeCtx(fx.goal);
    const res = await run_review.execute(makeCmd(goalId, "o_rev_check_1", fx.baseCommit, fx.headCommit), h.ctx);

    expect(res.kind).toBe("retry");
    expect(h.spawnIntents).toBe(0);
    expect(countSnapshots(fx.dataDir)).toBe(0);
  }, 15000);

  it("blocks with retry (0 beginSpawn, 0 snapshots) when a sibling Task has ONLY launcher.json on disk (before any notified lifecycle row)", async () => {
    const goalId = "g_r9_03_pre_notified";
    const siblingOutbox = "o_r9_03_sib_launcher";
    const fx = buildReviewFixture(goalId);

    // Spawn a real live process representing Group A launcher before notified is written
    const fakeLauncher = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)", "--", "--outbox", siblingOutbox], {
      detached: true,
      stdio: "ignore",
    });
    const launcherPid = fakeLauncher.pid!;
    pgidsToKill.push(launcherPid);
    await new Promise((r) => setTimeout(r, 80));

    // Write ONLY launcher.json under workspaces/t_w_other/.cimedic/<siblingOutbox> (ZERO lifecycle file!)
    const sibMeta = path.join(fx.dataDir, "workspaces", "t_w_other", ".cimedic", siblingOutbox);
    fs.mkdirSync(sibMeta, { recursive: true });
    fs.writeFileSync(
      path.join(sibMeta, "launcher.json"),
      JSON.stringify({
        goal_id: goalId,
        launcher_pid: launcherPid,
        launcher_start: "1764200000.000100",
        pgid_A: launcherPid,
        outbox_id: siblingOutbox,
      }),
      "utf8",
    );

    const { run_review } = createReviewExecutors({
      authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
      dataDir: fx.dataDir,
      repoRoot: fx.repoRoot,
      fixturesRoot: fx.fixturesRoot,
      trustedLockPath: fx.trustedLockPath,
      useSeatbelt: false,
    });
    const h = makeCtx(fx.goal);
    const res = await run_review.execute(makeCmd(goalId, "o_rev_check_2", fx.baseCommit, fx.headCommit), h.ctx);

    expect(res.kind).toBe("retry");
    expect(h.spawnIntents).toBe(0);
    expect(countSnapshots(fx.dataDir)).toBe(0);
  }, 15000);

  it("blocks with retry (0 beginSpawn, 0 snapshots) when authoritative TaskContext start_command.outbox_id has a live tagged process or worker is unexited, and when evidence is corrupt", async () => {
    // Case A: Authoritative TaskContext start_command.outbox_id has a live tagged process (zero lifecycle file, zero launcher.json!)
    {
      const goalId = "g_r9_03_taskctx";
      const taskOutbox = "o_r9_03_from_taskctx";
      const fx = buildReviewFixture(goalId);
      const liveTagged = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        detached: true,
        stdio: "ignore",
        env: { ...process.env, CIMEDIC_OUTBOX_ID: taskOutbox },
      });
      pgidsToKill.push(liveTagged.pid!);
      await new Promise((r) => setTimeout(r, 80));

      const { run_review } = createReviewExecutors({
        authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
        dataDir: fx.dataDir,
        repoRoot: fx.repoRoot,
        fixturesRoot: fx.fixturesRoot,
        trustedLockPath: fx.trustedLockPath,
        useSeatbelt: false,
      });
      const h = makeCtx(fx.goal, {
        start_command: {
          outbox_id: taskOutbox,
          state: "done",
          error_code: null,
          spawn_intent_at: new Date().toISOString(),
          spawn_host: "host-a",
        },
      });
      const res = await run_review.execute(makeCmd(goalId, "o_rev_check_3a", fx.baseCommit, fx.headCommit), h.ctx);
      expect(res.kind).toBe("retry");
      expect(h.spawnIntents).toBe(0);
      expect(countSnapshots(fx.dataDir)).toBe(0);
    }

    // Case B: Corrupt/unreadable lifecycle file fails closed with retry (0 beginSpawn, 0 snapshots)
    {
      const goalId = "g_r9_03_corrupt_life";
      const fx = buildReviewFixture(goalId);
      const lifeDir = path.join(fx.dataDir, "lifecycle");
      fs.mkdirSync(lifeDir, { recursive: true });
      const outside = path.join(fx.root, "outside.jsonl");
      fs.writeFileSync(outside, "", "utf8");
      fs.symlinkSync(outside, path.join(lifeDir, `${goalId}.jsonl`));

      const { run_review } = createReviewExecutors({
        authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
        dataDir: fx.dataDir,
        repoRoot: fx.repoRoot,
        fixturesRoot: fx.fixturesRoot,
        trustedLockPath: fx.trustedLockPath,
        useSeatbelt: false,
      });
      const h = makeCtx(fx.goal);
      const res = await run_review.execute(makeCmd(goalId, "o_rev_check_3b", fx.baseCommit, fx.headCommit), h.ctx);
      expect(res.kind).toBe("retry");
      expect(h.spawnIntents).toBe(0);
      expect(countSnapshots(fx.dataDir)).toBe(0);
    }
  }, 15000);
});
