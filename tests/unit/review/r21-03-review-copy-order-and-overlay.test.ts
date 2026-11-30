// R21-03 (A1 #3 + A2 #3 / C6-REV-01, C6-REV-05, R44b①):
// Active Goal process checks MUST run before review copy prep; head test overlay MUST use pinned safe-fs I/O.
//
// R32-01 (A2 step Critical #1): this file restores the REAL behavioral coverage from 1e9669ef that
// bad53407 downgraded into fs.readFileSync(...) source-text assertions. The production guard already
// exists at d2315bfa (run-review-executor.ts hasActiveGoalProcess early-return), so these tests pass
// immediately against the baseline — they are a coverage restoration, not a RED for a missing guard.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createGitVcs,
  type ClaimedCommand,
  type ExecContext,
  type GoalSnapshot,
  type Vcs,
} from "../../../src/execution/index.js";
import { createFsReviewCopyPreparer } from "../../../src/review/adapters/runtime/fs-review-copy.js";
import { createRunReviewExecutorForTesting } from "../../../src/review/testing.js";
import type { RunReviewPayload } from "../../../src/review/application/run-review-executor.js";
import type { ReviewCopyPreparer, ReviewMetaPort } from "../../../src/review/index.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

const gitEnv = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@local",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@local",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", env: gitEnv });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

function reviewCmd(): ClaimedCommand<RunReviewPayload> {
  return {
    outbox_id: "o_r21_03",
    goal_id: "g_r21_03",
    task_id: "t_r21_03",
    kind: "run_review",
    payload: {
      base: { kind: "fixture", commit: "a".repeat(40) },
      head: "b".repeat(40),
      mode: "final",
      plan_version: 1,
      target_task_ids: ["tw"],
    },
    attempts: 1,
    claim_token: "tok",
    claimed_at: new Date().toISOString(),
    enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY12",
    goal_kill_requested: false,
    goal_terminal: false,
    spawn_intent_at: null,
    spawn_host: null,
  };
}

function reviewCtx(): ExecContext {
  return {
    holder: "disp",
    host_id: "host-a",
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() { return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }; },
    async beginSpawn() { return { ok: true }; },
    async appendProgress() {},
    onWake() { return () => {}; },
    async pause() {},
    async nowMs() { return Date.now(); },
    async getGoalSnapshot(): Promise<GoalSnapshot> {
      return {
        goal_id: "g_r21_03",
        target: { kind: "local-fixture", origin: "fixture", fixture: "f", scenario: null, base_commit: "a".repeat(40), allowed_scope: ["src/**"], manifest_sha256: null },
        acceptance: { command_id: "c", argv_sha256: createHash("sha256").update("argv").digest("hex") },
        limits_snapshot: {},
        flags_snapshot: { "worker.real": false, "sandbox.container": false },
        sandbox_kind: "worktree",
        worker_kind: "mock",
      };
    },
    async getTaskContext() {
      return {
        task_id: "tw",
        role: "worker",
        scope_globs: ["src/**"],
        has_worker_started: false,
        has_worker_exited: false,
        start_command: null,
      };
    },
    artifacts: { async putArtifact() { return { sha256: "0".repeat(64), bytes: 0, duplicate: false }; }, async getArtifact() { return new Uint8Array(0); } },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
}

function stubMeta(root: string, active: boolean): ReviewMetaPort {
  return {
    writeReleaseAuth() {},
    hasReleaseAuth() { return false; },
    hasLifecycleStart() { return false; },
    async hasActiveGoalProcess() { return active; },
    async stopReviewGroupB() { return { confirmedGone: true }; },
    metaDirForReview(tid, oid) { return path.join(root, "reviews", tid, ".cimedic", oid); },
  };
}

describe("R21-03 review copy prep ordering and pinned overlay", () => {
  it("returns retry before copy prep when hasActiveGoalProcess is true (A1 #3)", async () => {
    const root = makeTempDir("cimedic-r21-03-guard-");
    let prepCalled = false;
    const copyPreparer: ReviewCopyPreparer = {
      async prepareCopies() {
        prepCalled = true;
        throw new Error("prepareCopies should not run");
      },
    };
    const exec = createRunReviewExecutorForTesting({
      copyPreparer,
      meta: stubMeta(root, true),
      verifyReviewTrust: async () => ({ ok: true }),
    });

    const res = await exec.execute(reviewCmd(), reviewCtx());
    expect(res.kind).toBe("retry");
    expect(prepCalled, "prepareCopies must NEVER run while an active Goal process is reported").toBe(false);
    if (res.kind === "retry") {
      expect(res.error).toContain("goal process scan");
    }
  });

  it("positive control: invokes prepareCopies when hasActiveGoalProcess is false (A1 #3)", async () => {
    const root = makeTempDir("cimedic-r21-03-positive-");
    let prepCalled = false;
    const copyPreparer: ReviewCopyPreparer = {
      async prepareCopies() {
        prepCalled = true;
        return {
          baseDir: path.join(root, "base"),
          headDir: path.join(root, "head"),
          // A protected-path change fails static checks deterministically AFTER prep, proving the
          // executor consumed real prepareCopies output instead of short-circuiting at clearance.
          changedPaths: ["package.json"],
          diffSecrets: [],
          headTreeFiles: [],
          testFilesReplacedFromBase: true,
          async dispose() {},
        };
      },
    };
    const exec = createRunReviewExecutorForTesting({
      copyPreparer,
      meta: stubMeta(root, false),
      verifyReviewTrust: async () => ({ ok: true }),
    });

    const res = await exec.execute(reviewCmd(), reviewCtx());
    expect(prepCalled, "prepareCopies MUST run once clearance confirms zero active Goal processes").toBe(true);
    expect(res.kind).toBe("complete");
    if (res.kind === "complete") {
      expect(res.drafts[0]?.type).toBe("review.rejected");
    }
  });

  function buildOverlayFixture(): { root: string; dataDir: string; baseCommit: string; headCommit: string } {
    const root = makeTempDir("cimedic-r21-03-overlay-");
    const dataDir = path.join(root, "data");
    const srcDir = path.join(root, "src-repo");
    fs.mkdirSync(path.join(srcDir, "src"), { recursive: true });
    fs.mkdirSync(path.join(srcDir, "tests"), { recursive: true });
    fs.mkdirSync(dataDir, { recursive: true });

    fs.writeFileSync(path.join(srcDir, "src", "app.ts"), "export const v = 1;\n", "utf8");
    fs.writeFileSync(path.join(srcDir, "tests", "a.test.ts"), "BASE_TEST_CONTENT\n", "utf8");
    fs.writeFileSync(path.join(srcDir, "tests", "base-only.test.ts"), "BASE_ONLY_TEST\n", "utf8");
    runGit(srcDir, ["init", "--quiet"]);
    runGit(srcDir, ["add", "-A"]);
    runGit(srcDir, ["commit", "-m", "base"]);
    const baseCommit = runGit(srcDir, ["rev-parse", "HEAD"]);

    fs.writeFileSync(path.join(srcDir, "src", "app.ts"), "export const v = 2;\n", "utf8");
    fs.writeFileSync(path.join(srcDir, "tests", "a.test.ts"), "TAMPERED_TEST_CONTENT\n", "utf8");
    fs.writeFileSync(path.join(srcDir, "tests", "head-only.test.ts"), "HEAD_ONLY_TEST\n", "utf8");
    fs.unlinkSync(path.join(srcDir, "tests", "base-only.test.ts"));
    runGit(srcDir, ["add", "-A"]);
    runGit(srcDir, ["commit", "-m", "head"]);
    const headCommit = runGit(srcDir, ["rev-parse", "HEAD"]);

    const repoDir = path.join(dataDir, "repos", "g_r21_03_overlay.git");
    fs.mkdirSync(path.dirname(repoDir), { recursive: true });
    runGit(root, ["clone", "--bare", "--quiet", srcDir, repoDir]);
    return { root, dataDir, baseCommit, headCommit };
  }

  it("overlay replaces head test files from base via pinned I/O and never touches non-test files (A2 #3)", async () => {
    const fx = buildOverlayFixture();
    const preparer = createFsReviewCopyPreparer({ dataDir: fx.dataDir });
    const copies = await preparer.prepareCopies({
      goalId: "g_r21_03_overlay",
      taskId: "t_r21_03_overlay",
      outboxId: "o_r21_03_overlay",
      baseCommit: fx.baseCommit,
      headCommit: fx.headCommit,
      testGlobs: ["tests/**"],
    });

    expect(copies.testFilesReplacedFromBase).toBe(true);
    // Tampered head test restored byte-for-byte from base; head-only test deleted; base-only test copied in.
    expect(fs.readFileSync(path.join(copies.headDir, "tests", "a.test.ts"), "utf8")).toBe("BASE_TEST_CONTENT\n");
    expect(fs.existsSync(path.join(copies.headDir, "tests", "head-only.test.ts"))).toBe(false);
    expect(fs.readFileSync(path.join(copies.headDir, "tests", "base-only.test.ts"), "utf8")).toBe("BASE_ONLY_TEST\n");
    // Non-test head change survives; base copy is never modified by the overlay.
    expect(fs.readFileSync(path.join(copies.headDir, "src", "app.ts"), "utf8")).toBe("export const v = 2;\n");
    expect(fs.readFileSync(path.join(copies.baseDir, "tests", "a.test.ts"), "utf8")).toBe("BASE_TEST_CONTENT\n");
    expect(fs.readFileSync(path.join(copies.baseDir, "src", "app.ts"), "utf8")).toBe("export const v = 1;\n");

    await copies.dispose();
    expect(fs.existsSync(copies.headDir)).toBe(false);
  });

  it("rejects a symlinked test leaf in headDir with ESCAPE_OR_SYMLINK/EEXIST and never modifies the symlink target (A2 #3)", async () => {
    const fx = buildOverlayFixture();
    const victim = path.join(fx.root, "victim.txt");
    fs.writeFileSync(victim, "VICTIM-ORIGINAL-CONTENT\n", "utf8");

    // Simulate a same-UID tamperer racing a symlink into the exported head test path between export
    // and overlay: listRelativeFiles excludes symlinks, so the pinned exclusive write must refuse the
    // pre-existing leaf instead of following/replacing it (the bad53407 text assertions could not see this).
    const realVcs = createGitVcs({ dataDir: fx.dataDir });
    const vcs: Vcs = {
      ...realVcs,
      async exportTree(repoDir, commit, destDir) {
        await realVcs.exportTree(repoDir, commit, destDir);
        if (commit === fx.headCommit) {
          const leaf = path.join(destDir, "tests", "a.test.ts");
          fs.unlinkSync(leaf);
          fs.symlinkSync(victim, leaf);
        }
      },
    };
    const preparer = createFsReviewCopyPreparer({ dataDir: fx.dataDir, vcs });
    await expect(
      preparer.prepareCopies({
        goalId: "g_r21_03_overlay",
        taskId: "t_r21_03_symlink",
        outboxId: "o_r21_03_symlink",
        baseCommit: fx.baseCommit,
        headCommit: fx.headCommit,
        testGlobs: ["tests/**"],
      }),
    ).rejects.toThrow(/ESCAPE_OR_SYMLINK|EEXIST/);

    // The symlink target outside the review tree must be byte-for-byte intact, and the symlink leaf
    // itself must still point at it (never followed, overwritten, or unlinked by the overlay).
    expect(fs.readFileSync(victim, "utf8")).toBe("VICTIM-ORIGINAL-CONTENT\n");
    const leaf = path.join(fx.dataDir, "reviews", "t_r21_03_symlink", "o_r21_03_symlink", "head", "tests", "a.test.ts");
    expect(fs.lstatSync(leaf).isSymbolicLink()).toBe(true);
    expect(fs.readlinkSync(leaf)).toBe(victim);
  });
});
