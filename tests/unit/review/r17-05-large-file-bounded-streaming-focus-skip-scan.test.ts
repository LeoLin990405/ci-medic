// R17-05 (Auditor 1 C8 / C6-REV-05, D-5):
// Review copy preparation & static checks MUST NOT silently skip files > 1 MiB.
// Bounded chunked/streaming reads with sliding boundary overlap MUST catch `.only(` / `describe.skip`
// inside unloaded > 1.5 MiB files (including markers split across 64 KiB chunk seams!) and fail review
// at Stage 1 with ZERO dynamic command execution, while clean > 1.5 MiB files (e.g. `process.exit(0)`) pass!
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createGitVcs } from "../../../src/execution/index.js";
import type { ClaimedCommand, ExecContext, GoalSnapshot } from "../../../src/execution/index.js";
import {
  createFsReviewCopyPreparer,
  evaluateStaticChecks,
  type RunReviewPayload,
} from "../../../src/review/index.js";
import { createRunReviewExecutorForTesting } from "../../../src/review/testing.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function gitIn(cwd: string, args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
  }).trim();
}

function initReviewRepo(
  dataDir: string,
  goalId: string,
  baseFiles: Record<string, string>,
  headFiles: Record<string, string>,
): { readonly baseCommit: string; readonly headCommit: string } {
  const work = path.join(dataDir, `_work_${goalId}`);
  const bare = path.join(dataDir, "repos", `${goalId}.git`);
  fs.mkdirSync(work, { recursive: true });
  fs.mkdirSync(path.dirname(bare), { recursive: true });

  gitIn(work, ["init", "-q"]);
  gitIn(work, ["checkout", "-q", "-b", "main"]);
  for (const [rel, content] of Object.entries(baseFiles)) {
    const full = path.join(work, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  gitIn(work, ["add", "."]);
  gitIn(work, ["commit", "-q", "-m", "base"]);
  const baseCommit = gitIn(work, ["rev-parse", "HEAD"]);

  for (const [rel, content] of Object.entries(headFiles)) {
    const full = path.join(work, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  gitIn(work, ["add", "."]);
  gitIn(work, ["commit", "-q", "-m", "head"]);
  const headCommit = gitIn(work, ["rev-parse", "HEAD"]);

  gitIn(dataDir, ["clone", "--bare", "-q", work, bare]);
  return { baseCommit, headCommit };
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R17-05: Bounded streaming static focus/skip check on files > 1 MiB", () => {
  it("fails Stage 1 static review with 0 dynamic runs when an unloaded > 1.5 MiB file contains .only( or describe.skip (including across a 64 KiB chunk boundary) (A1 C8)", async () => {
    const root = makeTempDir("cimedic-r17-05-large-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r17_05_large";

    // Build a > 1.5 MiB unloaded file where `describe.skip` straddles an exact 64 KiB chunk seam!
    const seamOffset = 1024 * 1024 + 65536 - 4;
    const largePayload = `${"x".repeat(seamOffset)}describe.skip("hidden");\n${"y".repeat(600 * 1024)}\n`;
    expect(Buffer.byteLength(largePayload, "utf8")).toBeGreaterThan(1.5 * 1024 * 1024);

    const { baseCommit, headCommit } = initReviewRepo(
      dataDir,
      goalId,
      {
        "src/app.js": "export const x = 1;\n",
        "tests/unloaded-large.test.js": largePayload,
      },
      {
        "src/app.js": "export const x = 2;\n",
      },
    );

    const preparer = createFsReviewCopyPreparer({ dataDir, vcs: createGitVcs() });
    let dynamicRuns = 0;
    const exec = createRunReviewExecutorForTesting({
      copyPreparer: preparer,
      commandRunner: {
        async start() {
          dynamicRuns += 1;
          throw new Error("dynamic runner must NEVER execute when static check fails!");
        },
      },
      meta: {
        writeReleaseAuth() {},
        hasReleaseAuth() { return false; },
        hasLifecycleStart() { return false; },
        async stopReviewGroupB() { return { confirmedGone: true }; },
        metaDirForReview(tid, oid) { return path.join(dataDir, "reviews", tid, ".cimedic", oid); },
      },
      verifyReviewTrust: async () => ({ ok: true }),
    });

    const goal: GoalSnapshot = {
      goal_id: goalId,
      sandbox_kind: "worktree",
      worker_kind: "mock",
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "s1",
        base_commit: baseCommit,
        allowed_scope: ["src/**"],
        manifest_sha256: "f".repeat(64),
      },
      acceptance: {
        command_id: "test",
        argv_sha256: "e".repeat(64),
      },
      limits_snapshot: { worker_timeout_ms: 600_000 },
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
    };
    const cmd: ClaimedCommand<RunReviewPayload> = {
      outbox_id: "o_r17_05_large",
      goal_id: goalId,
      task_id: "t_rev_r17_05",
      kind: "run_review",
      payload: {
        base: { kind: "fixture", commit: baseCommit },
        head: headCommit,
        mode: "step",
        plan_version: 1,
        target_task_ids: ["t_w1"],
      },
      attempts: 1,
      claim_token: "tok_r17_05",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY87",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };
    const ctx: ExecContext = {
      holder: "disp-r17-05",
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
      async getTaskContext() {
        return {
          task_id: "t_w1",
          role: "worker",
          scope_globs: ["src/**"],
          has_worker_started: true,
          has_worker_exited: true,
        };
      },
      artifacts: {
        async putArtifact(_g, _k, bytes) { return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: {
        register(d) {
          void d;
        },
      },
    };

    const res = await exec.execute(cmd, ctx);
    expect(dynamicRuns).toBe(0);
    expect(res.kind).toBe("complete");
    if (res.kind === "complete") {
      expect(res.drafts).toHaveLength(1);
      expect(res.drafts[0]?.type).toBe("review.rejected");
      expect(res.drafts[0]?.payload["failed"]).toContain("no_skip_only_or_deleted");
    }
  }, 15_000);

  it("allows a clean > 1.5 MiB file containing `process.exit(0)` (no false-positive xit( across chunk seam) while catching `.only(` past 1.5 MiB (A1 C8)", async () => {
    const root = makeTempDir("cimedic-r17-05-clean-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r17_05_clean";

    // Place `process.exit(0)` right across a 64 KiB boundary so `xit(` boundary handling is verified!
    const seamPos = 65536 - 9; // "process.e" before seam, "xit(0);" after seam
    const cleanLarge = `${"a".repeat(seamPos)}process.exit(0);\n${"b".repeat(1600 * 1024)}\n`;
    const dirtyLarge = `${"a".repeat(1550 * 1024)}\nit.only("sneaky", () => {});\n`;

    const { baseCommit, headCommit } = initReviewRepo(
      dataDir,
      goalId,
      {
        "src/app.js": "export const x = 1;\n",
        "src/large-clean.js": cleanLarge,
      },
      {
        "src/app.js": "export const x = 2;\n",
      },
    );

    const preparer = createFsReviewCopyPreparer({ dataDir, vcs: createGitVcs() });
    const cleanCopies = await preparer.prepareCopies({
      goalId,
      taskId: "t_clean",
      outboxId: "o_clean",
      baseCommit,
      headCommit,
    });
    try {
      const evalClean = evaluateStaticChecks({
        changedPaths: cleanCopies.changedPaths,
        permits: () => true,
        diffSecrets: cleanCopies.diffSecrets,
        headTreeFiles: cleanCopies.headTreeFiles,
        ...("largeFileFocusSkipFindings" in cleanCopies
          ? { extraFocusSkipFindings: (cleanCopies as { largeFileFocusSkipFindings?: readonly { path: string; label: string }[] }).largeFileFocusSkipFindings }
          : {}),
      });
      expect(evalClean.allPassed).toBe(true);
    } finally {
      await cleanCopies.dispose();
    }

    // Now test a repo with > 1.5 MiB file carrying `.only(`
    const goalId2 = "g_r17_05_only";
    const repo2 = initReviewRepo(
      dataDir,
      goalId2,
      {
        "src/app.js": "export const x = 1;\n",
        "src/large-dirty.js": dirtyLarge,
      },
      {
        "src/app.js": "export const x = 2;\n",
      },
    );
    const dirtyCopies = await preparer.prepareCopies({
      goalId: goalId2,
      taskId: "t_dirty",
      outboxId: "o_dirty",
      baseCommit: repo2.baseCommit,
      headCommit: repo2.headCommit,
    });
    try {
      const evalDirty = evaluateStaticChecks({
        changedPaths: dirtyCopies.changedPaths,
        permits: () => true,
        diffSecrets: dirtyCopies.diffSecrets,
        headTreeFiles: dirtyCopies.headTreeFiles,
        ...("largeFileFocusSkipFindings" in dirtyCopies
          ? { extraFocusSkipFindings: (dirtyCopies as { largeFileFocusSkipFindings?: readonly { path: string; label: string }[] }).largeFileFocusSkipFindings }
          : {}),
      });
      expect(evalDirty.allPassed).toBe(false);
      expect(evalDirty.failed).toContain("no_skip_only_or_deleted");
    } finally {
      await dirtyCopies.dispose();
    }
  }, 15_000);
});
