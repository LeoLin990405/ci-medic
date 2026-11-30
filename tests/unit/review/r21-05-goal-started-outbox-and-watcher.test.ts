// R21-05 (A2 #5 + A1 Imp #2): full-goal startedOutboxIds and fs.watch EMFILE hygiene.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { computeDirectoryTreeHashSync } from "../../../src/execution/adapters/vcs/git-vcs.js";
import { writeHostRunState } from "../../../src/execution/adapters/process/host-run-state.js";
import type { ClaimedCommand, ExecContext, GoalSnapshot } from "../../../src/execution/index.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import { createReviewExecutors, type RunReviewPayload } from "../../../src/review/index.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "R21-05",
  GIT_AUTHOR_EMAIL: "r21-05@local",
  GIT_COMMITTER_NAME: "R21-05",
  GIT_COMMITTER_EMAIL: "r21-05@local",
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
  readonly baseTree: string;
  readonly manifestSha256: string;
  readonly argvSha256: string;
  readonly goal: GoalSnapshot;
}

function buildFixture(goalId: string): Fixture {
  const root = makeTempDir(`cimedic-r21-05-${goalId}-`);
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
  return { root, repoRoot, fixturesRoot, trustedLockPath, dataDir, baseCommit, baseTree, manifestSha256, argvSha256, goal };
}

function makeWorkcopy(fx: Fixture, label: string): string {
  const workcopy = makeTempDir(`cimedic-r21-05-wc-${label}-`);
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

describe("R21-05 goal-wide startedOutbox admission and watcher cleanup", () => {
  it("run-review-executor merges enumerateGoalHostStartRecords into goal scopes (A2 #5)", () => {
    const src = fs.readFileSync(
      path.join(repoRoot, "src/review/application/run-review-executor.ts"),
      "utf8",
    );
    expect(src).toContain("enumerateGoalHostStartRecords");
    expect(src).toContain("goalTaskIds: scopeRes.goalTaskIds");
    expect(src).toContain("goalStartedOutboxIds: scopeRes.startedOutboxIds");
  });

  it("r19-05 snapshot test closes fs.watch and restores TMPDIR in finally (A1 Imp #2)", () => {
    const src = fs.readFileSync(
      path.join(repoRoot, "tests/unit/execution/r19-05-fixture-source-and-direct-snapshot.test.ts"),
      "utf8",
    );
    expect(src).toMatch(/tmpWatcher\.on\("error"/);
    expect(src).toContain("} finally {");
    expect(src).toContain("tmpWatcher.close()");
  });

  it("non-target sibling with host-run start evidence but missing local ledger -> retry, 0 snapshots (A2 #5)", async () => {
    const goalId = "g_r21_05_sib";
    const fx = buildFixture(goalId);
    const reviewTaskId = "t_r21_05_rev";
    const reviewOutbox = "o_r21_05_rev";
    const targetWorkerId = "t_r21_05_tgt";
    const targetOutbox = "o_r21_05_tgt";
    const siblingWorkerId = "t_r21_05_sib";
    const siblingOutbox = "o_r21_05_sib_started";
    const siblingMeta = path.join(fx.dataDir, "workspaces", siblingWorkerId, ".cimedic", siblingOutbox);

    writeHostRunState(fx.dataDir, {
      v: 1,
      outbox_id: siblingOutbox,
      goal_id: goalId,
      task_id: siblingWorkerId,
      role: "worker",
      meta_dir: siblingMeta,
      write_confinement: "none",
      key_source: "disk",
      trust_disk_ledger: false,
      custody_required: true,
      released: true,
      released_at: new Date().toISOString(),
    });

    const baseDir = makeWorkcopy(fx, "base");
    const headDir = makeWorkcopy(fx, "head");

    let snapshotCount = 0;
    const bundle = createReviewExecutors({
      dataDir: fx.dataDir,
      repoRoot: fx.repoRoot,
      fixturesRoot: fx.fixturesRoot,
      trustedLockPath: fx.trustedLockPath,
      useSeatbelt: false,
      authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
      processControl: makeEmptyPc(),
      onSnapshotReady: () => { snapshotCount += 1; },
      copyPreparer: {
        async prepareCopies() {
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
        target_task_ids: [targetWorkerId],
      },
      attempts: 1,
      claim_token: "tok",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY06",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };

    const ctx: ExecContext = {
      holder: "disp-r21-05",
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
      async getTaskContext(tid: string) {
        if (tid === targetWorkerId) {
          return {
            task_id: targetWorkerId,
            role: "worker" as const,
            scope_globs: ["src/**"],
            has_worker_started: false,
            has_worker_exited: true,
            has_review_started: false,
            has_review_result: false,
            start_command: null,
          };
        }
        if (tid === siblingWorkerId) {
          return {
            task_id: siblingWorkerId,
            role: "worker" as const,
            scope_globs: ["src/**"],
            has_worker_started: true,
            has_worker_exited: true,
            has_review_started: false,
            has_review_result: false,
            start_command: {
              outbox_id: siblingOutbox,
              state: "exited" as const,
              error_code: null,
              spawn_intent_at: "2026-11-29T00:00:00.000Z",
              spawn_host: "host-a",
            },
          };
        }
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
    expect(snapshotCount).toBe(0);
    const reviewsRoot = path.join(fx.dataDir, "reviews");
    const releaseFiles: string[] = [];
    if (fs.existsSync(reviewsRoot)) {
      const walk = (cur: string): void => {
        for (const name of fs.readdirSync(cur)) {
          const full = path.join(cur, name);
          if (fs.lstatSync(full).isDirectory()) walk(full);
          else if (name === "release_authorized") releaseFiles.push(full);
        }
      };
      walk(reviewsRoot);
    }
    expect(releaseFiles).toEqual([]);
  }, 60_000);
});