// R24-01 (A1 #1 + A2 #1 / C6-SBX-02a[j], R44b①):
// The PUBLIC createReviewExecutors factory must accept authoritativeTaskStarts and feed them through
// the real clearance adapter together with local lifecycle records and the OS process scan.
// A non-target sibling whose ONLY evidence is that authoritative start (zero local files, unmarked
// processes) must block before any copy, snapshot, or beginSpawn. An optional live-check callback
// that reports "clear" must NOT replace that local clearance. An unreadable authoritative source
// returns retry.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { computeDirectoryTreeHashSync } from "../../../src/execution/adapters/vcs/git-vcs.js";
import type { ClaimedCommand, ExecContext, GoalSnapshot } from "../../../src/execution/index.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import { createReviewExecutors, type RunReviewPayload } from "../../../src/review/index.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "R24-01",
  GIT_AUTHOR_EMAIL: "r24-01@local",
  GIT_COMMITTER_NAME: "R24-01",
  GIT_COMMITTER_EMAIL: "r24-01@local",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, env: GIT_ENV, encoding: "utf8" });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return (res.stdout ?? "").trim();
}

function makeEmptyPc(): ProcessControl {
  return {
    async scanGroup() { return []; },
    async scanByOutbox() { return []; },
    async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
    async isGroupEmpty() { return true; },
    async signalGroup() {},
    async isPidAlive() { return false; },
    async readProcIdentity() { return null; },
    async readProcStartTime() { return null; },
    async signalPid() {},
  };
}

interface Fixture {
  readonly root: string;
  readonly repoRoot: string;
  readonly fixturesRoot: string;
  readonly trustedLockPath: string;
  readonly dataDir: string;
  readonly baseCommit: string;
  readonly goal: GoalSnapshot;
}

function buildFixture(goalId: string): Fixture {
  const root = makeTempDir(`cimedic-r24-01-${goalId}-`);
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
  fs.writeFileSync(path.join(srcRepo, "src", "cart.mjs"), "export const v = 1;\n", "utf8");
  fs.writeFileSync(path.join(srcRepo, "tests", "cart.test.mjs"), 'console.log("TAP version 13\\nok 1 - a\\n1..1");\n', "utf8");
  runGit(srcRepo, ["init", "--quiet"]);
  runGit(srcRepo, ["add", "-A"]);
  runGit(srcRepo, ["commit", "-m", "base"]);
  const baseCommit = runGit(srcRepo, ["rev-parse", "HEAD"]);
  const baseTree = computeDirectoryTreeHashSync(srcRepo);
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
    scenarios: [{ id: "s1", base_commit: baseCommit, base_tree: baseTree, trusted_trees: [baseTree] }],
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
    limits_snapshot: { worker_timeout_ms: 600_000, review_timeout_ms: 300_000, guard_output_bytes_max: 4_194_300 },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };
  return { root, repoRoot, fixturesRoot, trustedLockPath, dataDir, baseCommit, goal };
}

function makeWorkcopy(fx: Fixture, label: string): string {
  const workcopy = makeTempDir(`cimedic-r24-01-wc-${label}-`);
  runGit(workcopy, ["clone", "--quiet", path.join(fx.root, "src-repo"), "base"]);
  const dir = path.join(workcopy, "base");
  runGit(dir, ["checkout", "--quiet", fx.baseCommit]);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

type AuthoritativeStart = { readonly taskId: string; readonly outboxId: string; readonly started: boolean };
type AuthoritativeRead =
  | readonly AuthoritativeStart[]
  | { readonly status: "unreadable"; readonly detail?: string };

describe("R24-01: public createReviewExecutors unions authoritative starts into real clearance", () => {
  it("returns retry with zero copy, zero snapshot, and zero beginSpawn when a non-target sibling exists only in authoritativeTaskStarts", async () => {
    const goalId = "g_r24_01_sib";
    const fx = buildFixture(goalId);
    const reviewTaskId = "t_r24_01_rev";
    const reviewOutbox = "o_r24_01_rev";
    const workerTaskId = "t_r24_01_worker";
    const workerOutbox = "o_r24_01_worker_never_started";
    const siblingTaskId = "t_r24_01_sibling";
    const siblingOutbox = "o_r24_01_sibling_auth_only";

    const baseDir = makeWorkcopy(fx, "base");
    const headDir = makeWorkcopy(fx, "head");

    let copyCount = 0;
    let snapshotCount = 0;
    let spawnIntents = 0;
    const bundle = createReviewExecutors({
      dataDir: fx.dataDir,
      repoRoot: fx.repoRoot,
      fixturesRoot: fx.fixturesRoot,
      trustedLockPath: fx.trustedLockPath,
      useSeatbelt: false,
      processControl: makeEmptyPc(),
      // Callback claims the Goal is clear. It may add evidence, never replace local clearance.
      hasActiveGoalProcess: async () => false,
      authoritativeTaskStarts: (): AuthoritativeRead => [
        { taskId: siblingTaskId, outboxId: siblingOutbox, started: true },
      ],
      onSnapshotReady: () => { snapshotCount += 1; },
      copyPreparer: {
        async prepareCopies() {
          copyCount += 1;
          return {
            baseDir,
            headDir,
            changedPaths: [],
            diffSecrets: [],
            headTreeFiles: [],
            testFilesReplacedFromBase: true,
            async dispose() {},
          };
        },
      },
    });

    const cmd: ClaimedCommand<RunReviewPayload> = {
      outbox_id: reviewOutbox,
      goal_id: goalId,
      task_id: reviewTaskId,
      kind: "run_review",
      payload: {
        base: { kind: "fixture", commit: fx.baseCommit },
        head: fx.baseCommit,
        mode: "final",
        plan_version: 1,
        target_task_ids: [workerTaskId],
      },
      attempts: 1,
      claim_token: "tok",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY24",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };

    const ctx: ExecContext = {
      holder: "disp-r24-01",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn() { spawnIntents += 1; return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.now(); },
      async getGoalSnapshot() { return fx.goal; },
      async getTaskContext(tid: string) {
        if (tid === workerTaskId) {
          return {
            task_id: workerTaskId,
            role: "worker" as const,
            scope_globs: ["src/**"],
            has_worker_started: false,
            has_worker_exited: false,
            has_review_started: false,
            has_review_result: false,
            start_command: {
              outbox_id: workerOutbox,
              state: "pending" as const,
              error_code: null,
              spawn_intent_at: null,
              spawn_host: null,
            },
          };
        }
        // Sibling has zero local task context.
        return null;
      },
      artifacts: {
        async putArtifact() { return { sha256: "0".repeat(64), bytes: 0, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const res = await bundle.run_review.execute(cmd, ctx);
    expect(res.kind).toBe("retry");
    expect(copyCount).toBe(0);
    expect(snapshotCount).toBe(0);
    expect(spawnIntents).toBe(0);
    const snapRoot = path.join(fx.dataDir, "snapshots");
    expect(fs.existsSync(snapRoot) ? fs.readdirSync(snapRoot) : []).toHaveLength(0);
  }, 60_000);

  it("returns retry before copy when authoritativeTaskStarts is unreadable", async () => {
    const goalId = "g_r24_01_unreadable";
    const fx = buildFixture(goalId);
    const workerTaskId = "t_r24_01_worker_u";
    const baseDir = makeWorkcopy(fx, "ubase");
    const headDir = makeWorkcopy(fx, "uhead");
    let copyCount = 0;
    let spawnIntents = 0;
    const bundle = createReviewExecutors({
      dataDir: fx.dataDir,
      repoRoot: fx.repoRoot,
      fixturesRoot: fx.fixturesRoot,
      trustedLockPath: fx.trustedLockPath,
      useSeatbelt: false,
      processControl: makeEmptyPc(),
      hasActiveGoalProcess: async () => false,
      authoritativeTaskStarts: (): AuthoritativeRead => ({ status: "unreadable", detail: "store down" }),
      copyPreparer: {
        async prepareCopies() {
          copyCount += 1;
          return {
            baseDir,
            headDir,
            changedPaths: [],
            diffSecrets: [],
            headTreeFiles: [],
            testFilesReplacedFromBase: true,
            async dispose() {},
          };
        },
      },
    });

    const cmd: ClaimedCommand<RunReviewPayload> = {
      outbox_id: "o_r24_01_rev_u",
      goal_id: goalId,
      task_id: "t_r24_01_rev_u",
      kind: "run_review",
      payload: {
        base: { kind: "fixture", commit: fx.baseCommit },
        head: fx.baseCommit,
        mode: "step",
        plan_version: 1,
        target_task_ids: [workerTaskId],
      },
      attempts: 1,
      claim_token: "tok",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY25",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };
    const ctx: ExecContext = {
      holder: "disp-r24-01b",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn() { spawnIntents += 1; return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.now(); },
      async getGoalSnapshot() { return fx.goal; },
      async getTaskContext(tid: string) {
        if (tid !== workerTaskId) return null;
        return {
          task_id: workerTaskId,
          role: "worker" as const,
          scope_globs: ["src/**"],
          has_worker_started: false,
          has_worker_exited: false,
          start_command: {
            outbox_id: "o_r24_01_worker_u",
            state: "pending" as const,
            error_code: null,
            spawn_intent_at: null,
            spawn_host: null,
          },
        };
      },
      artifacts: {
        async putArtifact() { return { sha256: "0".repeat(64), bytes: 0, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const res = await bundle.run_review.execute(cmd, ctx);
    expect(res.kind).toBe("retry");
    expect(copyCount).toBe(0);
    expect(spawnIntents).toBe(0);
  }, 60_000);
});
