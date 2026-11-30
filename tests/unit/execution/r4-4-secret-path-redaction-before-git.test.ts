// R4-4 (A1-#4 / A2-C7 / C6-TR-06 / C6-SEC-02 / C6-REV-06/10 / C1-RED-01):
// Secret-bearing relative paths (and symlink targets) MUST be detected & rejected BEFORE creating
// any Git object (0 new objects in .git/objects), fail review static check no_secrets_in_diff,
// and NEVER appear unredacted in task.evidence, review.rejected, or error messages.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createGitVcs, evaluateWorkspaceSnapshot } from "../../../src/execution/adapters/vcs/git-vcs.js";
import { createFsExecutionRuntime } from "../../../src/execution/adapters/runtime/fs-runtime.js";
import { createWorktreeSandbox } from "../../../src/execution/adapters/sandbox/worktree-sandbox.js";
import { createFakeWorkerRunner } from "../../../src/execution/adapters/fakes/fake-worker-runner.js";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import type { ClaimedCommand, ExecContext, GoalSnapshot } from "../../../src/execution/ports/executor-context.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import { createFsReviewCopyPreparer } from "../../../src/review/adapters/runtime/fs-review-copy.js";
import { createRunReviewExecutor } from "../../../src/review/application/run-review-executor.js";
import type { ReviewCommandRunner, ReviewMetaPort } from "../../../src/review/ports/review-runtime.js";
import { validator } from "../../../src/shared-kernel/index.js";

const SYNTH_AWS_KEY = "AKIA1234567890ABCDEF";
const SYNTH_KNOWN_SECRET = "SYNTH_KNOWN_SECRET_PATH_9999";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function initSourceRepo(repoDir: string, files: Record<string, string>): string {
  fs.mkdirSync(repoDir, { recursive: true });
  const env = {
    PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@local",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@local",
  };
  spawnSync("git", ["init", "-q"], { cwd: repoDir, env });
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  spawnSync("git", ["add", "."], { cwd: repoDir, env });
  spawnSync("git", ["commit", "-q", "-m", "base"], { cwd: repoDir, env });
  return spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, env, encoding: "utf8" }).stdout.trim();
}

function addCommitToSourceRepo(repoDir: string, files: Record<string, string>): string {
  const env = {
    PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@local",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@local",
  };
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, "utf8");
  }
  spawnSync("git", ["add", "."], { cwd: repoDir, env });
  spawnSync("git", ["commit", "-q", "-m", "head"], { cwd: repoDir, env });
  return spawnSync("git", ["rev-parse", "HEAD"], { cwd: repoDir, env, encoding: "utf8" }).stdout.trim();
}

describe("R4-4: Secret-bearing file paths rejected before Git write & redacted in evidence/review", () => {
  it("worker snapshot rejects an in-scope file whose filename embeds a secret with 0 Git objects written and valid redacted task.evidence", async () => {
    const root = makeTempDir("cimedic-r4-4-worker-");
    const srcRepo = path.join(root, "src-repo");
    const dataDir = path.join(root, "data");
    const goalId = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const taskId = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const outboxId = "o_01ARZ3NDEKTSV4RRFFQ69G5FAV";

    const baseCommit = initSourceRepo(srcRepo, { "src/index.ts": "export const a = 1;\n" });
    const vcs = createGitVcs();
    const runtime = createFsExecutionRuntime(dataDir, vcs);
    const integrationRepoDir = runtime.integrationRepoDirForGoal(goalId);
    await vcs.initIntegrationRepo(integrationRepoDir, srcRepo, baseCommit);

    const beforeObjects = await vcs.countObjects(integrationRepoDir);

    // Prepare workspace via real worktree sandbox and plant in-scope files whose FILENAMES contain secrets!
    const sandbox = createWorktreeSandbox({ dataDir }, vcs);
    const fakeRunner = createFakeWorkerRunner({ exitCode: 0 });
    const wrappedRunner = {
      async start(req: Parameters<typeof fakeRunner.start>[0]) {
        // Simulate worker writing in-scope files with secrets in their filenames (harmless content)
        fs.writeFileSync(path.join(req.workspaceDir, `src/${SYNTH_AWS_KEY}.ts`), "export const ok = 1;\n", "utf8");
        fs.writeFileSync(path.join(req.workspaceDir, `src/${SYNTH_KNOWN_SECRET}.ts`), "export const ok = 2;\n", "utf8");
        return fakeRunner.start(req);
      },
    };

    const processControl: ProcessControl = {
      async scanByOutbox() { return []; },
      async scanGroup() { return []; },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty() { return true; },
      async signalGroup() {},
    };

    const executor = createStartWorkerExecutor({
      sandbox,
      runner: wrappedRunner,
      vcs,
      processControl,
      runtime,
      verifyTrust: async () => ({ ok: true }),
      knownSecrets: [SYNTH_KNOWN_SECRET],
    });

    const goal: GoalSnapshot = {
      goal_id: goalId,
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "off-by-one",
        base_commit: baseCommit,
        allowed_scope: ["src/**"],
        manifest_sha256: "b".repeat(64),
      },
      acceptance: { command_id: "test", argv_sha256: "c".repeat(64) },
      limits_snapshot: { worker_timeout_ms: 600_000 },
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
      sandbox_kind: "worktree",
      worker_kind: "mock",
    };

    const cmd: ClaimedCommand = {
      outbox_id: outboxId,
      goal_id: goalId,
      task_id: taskId,
      kind: "start_worker",
      payload: {
        mode: "noop",
        base: { kind: "fixture", commit: baseCommit },
        scope_globs: ["src/**"],
        mock_output: null,
      },
      attempts: 1,
      claim_token: "tok_r4_4",
      claimed_at: "2026-11-28T00:00:00.000Z",
      enqueued_event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };

    const ctx: ExecContext = {
      holder: "disp",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.parse("2026-11-28T00:00:05.000Z"); },
      async getGoalSnapshot() { return goal; },
      async getTaskContext() { return null; },
      artifacts: {
        async putArtifact() { return { sha256: "d".repeat(64), bytes: 0, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const res = await executor.execute(cmd, ctx);
    const afterObjects = await vcs.countObjects(integrationRepoDir);

    // ZERO Git objects may be written when secret-bearing path is present!
    expect(afterObjects).toBe(beforeObjects);
    expect(res.kind).toBe("complete");
    if (res.kind !== "complete") return;

    const evidence = res.drafts.find((d) => d.type === "task.evidence");
    expect(evidence).toBeDefined();
    expect(evidence?.payload["scope_ok"]).toBe(false);
    expect(evidence?.payload["result_commit"]).toBeNull();
    expect(evidence?.payload["files"]).toEqual([]);

    const serialized = JSON.stringify(evidence);
    expect(serialized).not.toContain(SYNTH_AWS_KEY);
    expect(serialized).not.toContain(SYNTH_KNOWN_SECRET);

    // Must validate cleanly against official C1 task.evidence v1 schema!
    const valid = validator("events/task.evidence.v1.schema.json")(evidence?.payload);
    expect(valid.ok).toBe(true);
  });

  it("evaluateWorkspaceSnapshot redacts out-of-scope secret-bearing paths AND symlink targets with zero raw secret echo", async () => {
    const root = makeTempDir("cimedic-r4-4-symlink-");
    const srcRepo = path.join(root, "src-repo");
    const integrationRepo = path.join(root, "integration.git");
    const treeDir = path.join(root, "tree");

    const baseCommit = initSourceRepo(srcRepo, { "src/a.ts": "export const a = 1;\n" });
    const vcs = createGitVcs();
    await vcs.initIntegrationRepo(integrationRepo, srcRepo, baseCommit);
    await vcs.exportTree(integrationRepo, baseCommit, treeDir);

    // Plant BOTH an out-of-scope file with secret name AND a symlink pointing to a secret target
    fs.mkdirSync(path.join(treeDir, "lib"), { recursive: true });
    fs.writeFileSync(path.join(treeDir, `lib/${SYNTH_AWS_KEY}.txt`), "harmless\n", "utf8");
    fs.symlinkSync(`/tmp/${SYNTH_KNOWN_SECRET}`, path.join(treeDir, `src/badlink_${SYNTH_AWS_KEY}`));

    const evalRes = await evaluateWorkspaceSnapshot({
      vcs,
      integrationRepoDir: integrationRepo,
      baseCommit,
      treeDir,
      taskScopeGlobs: ["src/**"],
      allowedScopeGlobs: ["src/**"],
      knownSecrets: [SYNTH_KNOWN_SECRET],
    });

    expect(evalRes.scopeOk).toBe(false);
    const outStr = JSON.stringify(evalRes.outOfScope);
    expect(outStr).not.toContain(SYNTH_AWS_KEY);
    expect(outStr).not.toContain(SYNTH_KNOWN_SECRET);
  });

  it("review static checks fail no_secrets_in_diff when a changed filename carries a secret and never echo the raw secret", async () => {
    const root = makeTempDir("cimedic-r4-4-review-");
    const srcRepo = path.join(root, "src-repo");
    const dataDir = path.join(root, "data");
    const goalId = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";

    const baseCommit = initSourceRepo(srcRepo, { "src/app.ts": "export const v = 1;\n" });
    const headCommit = addCommitToSourceRepo(srcRepo, {
      [`src/${SYNTH_AWS_KEY}.ts`]: "export const harmless = true;\n",
    });

    const vcs = createGitVcs();
    const integrationRepoDir = path.join(dataDir, "repos", `${goalId}.git`);
    await vcs.initIntegrationRepo(integrationRepoDir, srcRepo, baseCommit);

    const copyPreparer = createFsReviewCopyPreparer({ dataDir, vcs });
    const runner: ReviewCommandRunner = {
      async start() {
        throw new Error("Dynamic review MUST NOT start when static no_secrets_in_diff fails!");
      },
    };
    const meta: ReviewMetaPort = {
      writeReleaseAuth() {},
      hasReleaseAuth() { return false; },
      hasLifecycleStart() { return false; },
      async stopReviewGroupB() { return { confirmedGone: true }; },
      metaDirForReview(t, o) { return path.join(dataDir, "reviews", t, o); },
    };

    const reviewExec = createRunReviewExecutor({
      copyPreparer,
      commandRunner: runner,
      meta,
      verifyReviewTrust: async () => ({ ok: true }),
      knownSecrets: [SYNTH_KNOWN_SECRET],
    });

    const goal: GoalSnapshot = {
      goal_id: goalId,
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "off-by-one",
        base_commit: baseCommit,
        allowed_scope: ["src/**"],
        manifest_sha256: "b".repeat(64),
      },
      acceptance: { command_id: "test", argv_sha256: "c".repeat(64) },
      limits_snapshot: { worker_timeout_ms: 600_000 },
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
      sandbox_kind: "worktree",
      worker_kind: "mock",
    };

    const ctx: ExecContext = {
      holder: "disp",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.parse("2026-11-28T00:00:05.000Z"); },
      async getGoalSnapshot() { return goal; },
      async getTaskContext(tid) {
        return {
          task_id: tid,
          role: "worker",
          scope_globs: ["src/**"],
          start_command: null,
          has_worker_started: true,
          has_worker_exited: true,
        };
      },
      artifacts: {
        async putArtifact() { return { sha256: "d".repeat(64), bytes: 0, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const res = await reviewExec.execute(
      {
        outbox_id: "o_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        goal_id: goalId,
        task_id: "t_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        kind: "run_review",
        payload: {
          base: baseCommit,
          head: headCommit,
          mode: "step",
          plan_version: 1,
          target_task_ids: ["t_01ARZ3NDEKTSV4RRFFQ69G5FAV"],
        },
        attempts: 1,
        claim_token: "tok",
        claimed_at: "2026-11-28T00:00:00.000Z",
        enqueued_event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        goal_kill_requested: false,
        goal_terminal: false,
        spawn_intent_at: null,
        spawn_host: null,
      },
      ctx,
    );

    expect(res.kind).toBe("complete");
    if (res.kind !== "complete") return;
    const rej = res.drafts[0];
    expect(rej?.type).toBe("review.rejected");
    const checks = (rej?.payload["checks"] as Array<{ id: string; ok: boolean; detail: string }>) ?? [];
    const secretCheck = checks.find((c) => c.id === "no_secrets_in_diff");
    expect(secretCheck?.ok).toBe(false);
    expect(JSON.stringify(rej)).not.toContain(SYNTH_AWS_KEY);
    const revValid = validator("events/review.rejected.v1.schema.json")(rej?.payload);
    expect(revValid.ok).toBe(true);
  });
});
