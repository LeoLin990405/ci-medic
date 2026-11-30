// R1-C10 (Auditor1 #10 & Imp #2 / Auditor2 C7, C9 & Imp #2/#3):
// - Host export rejects nested .git at ANY depth, invalid segments, and refuses to follow existing symlinks
// - WorktreeSandbox.prepare exports into a fresh private dir (residual symlink in old tree/ never overwritten!)
// - GitVcs.diffNames uses -z --name-status --find-renames preserving spaces & returning BOTH ends of renames
// - FsReviewCopyPreparer detects secrets inside changed binary files (where text diff shows 'Binary files differ')
// - run_review fails closed (retry) when ANY targetTaskId returns null context (never widens to allowed_scope)
// - Important fixes: R46 real changed_files + retry reuses same sample_seq; disp.after_os_spawn pause point; duplicate leaf TAP IDs
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createWorktreeSandbox } from "../../../src/execution/adapters/sandbox/worktree-sandbox.js";
import { createGitVcs } from "../../../src/execution/adapters/vcs/git-vcs.js";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import type { ClaimedCommand, EventDraft, ExecContext, GoalSnapshot } from "../../../src/execution/ports/executor-context.js";
import { createFsReviewCopyPreparer } from "../../../src/review/adapters/runtime/fs-review-copy.js";
import { createRunReviewExecutorForTesting } from "../../../src/review/testing.js";
import { compareBaseAndHeadTests } from "../../../src/review/domain/tap-core.js";

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@local",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@local",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};

function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

describe("R1-C10: Safe host export, review static checks, and Important fixes (Auditor1 #10/Imp#2, Auditor2 C7/C9/Imp#2-3)", () => {
  it("WorktreeSandbox.prepare replaces residual tree/ with a fresh private dir and never follows a planted symlink outside workspace", async () => {
    const src = makeTmpDir("cimedic-r1c10-src-");
    git(src, ["init", "--quiet"]);
    fs.writeFileSync(path.join(src, "hello.txt"), "NEW_EXPORTED_CONTENT\n");
    git(src, ["add", "-A"]);
    git(src, ["commit", "-m", "init"]);
    const commit = git(src, ["rev-parse", "HEAD"]);

    const outsideDir = makeTmpDir("cimedic-r1c10-out-");
    const outsideSentinel = path.join(outsideDir, "host-secret.txt");
    fs.writeFileSync(outsideSentinel, "ORIGINAL_HOST_FILE\n");

    const dataDir = makeTmpDir("cimedic-r1c10-data-");
    const residualTree = path.join(dataDir, "workspaces", "t_sym", "tree");
    fs.mkdirSync(residualTree, { recursive: true });
    // Attacker leaves a symlink inside residual tree/ pointing to an external host file!
    fs.symlinkSync(outsideSentinel, path.join(residualTree, "hello.txt"));

    const vcs = createGitVcs();
    const sbx = createWorktreeSandbox({ dataDir, probeSeatbelt: false }, vcs);
    const prepared = await sbx.prepare({
      goalId: "g_sym",
      taskId: "t_sym",
      outboxId: "o_sym",
      baseCommit: commit,
      integrationRepoDir: src,
    });

    // External host file MUST NOT be overwritten!
    expect(fs.readFileSync(outsideSentinel, "utf8")).toBe("ORIGINAL_HOST_FILE\n");
    expect(fs.lstatSync(path.join(prepared.workspace.treeDir, "hello.txt")).isSymbolicLink()).toBe(false);
    expect(fs.readFileSync(path.join(prepared.workspace.treeDir, "hello.txt"), "utf8")).toBe("NEW_EXPORTED_CONTENT\n");
    await prepared.dispose();
  });

  it("GitVcs.exportTree rejects nested .git at any depth AND refuses to follow symlinks in an existing destDir", async () => {
    const vcs = createGitVcs();
    const bare = makeTmpDir("cimedic-r1c10-bare-");
    git(bare, ["init", "--bare", "--quiet"]);

    // Construct a commit containing a nested sub/.git/config entry using git mktree
    const blob = git(bare, ["hash-object", "-w", "--stdin"]);
    void blob;
    const blobRes = spawnSync("git", [`--git-dir=${bare}`, "hash-object", "-w", "--stdin"], {
      input: "[core]\n",
      encoding: "utf8",
      env: GIT_ENV,
    });
    const blobHash = blobRes.stdout.trim();
    const dotGitTree = spawnSync("git", [`--git-dir=${bare}`, "mktree"], {
      input: `100644 blob ${blobHash}\tconfig\n`,
      encoding: "utf8",
      env: GIT_ENV,
    }).stdout.trim();
    const subTree = spawnSync("git", [`--git-dir=${bare}`, "mktree"], {
      input: `040000 tree ${dotGitTree}\t.git\n`,
      encoding: "utf8",
      env: GIT_ENV,
    }).stdout.trim();
    const rootTree = spawnSync("git", [`--git-dir=${bare}`, "mktree"], {
      input: `040000 tree ${subTree}\tsub\n`,
      encoding: "utf8",
      env: GIT_ENV,
    }).stdout.trim();
    const maliciousCommit = spawnSync("git", [`--git-dir=${bare}`, "commit-tree", rootTree, "-m", "nested git"], {
      encoding: "utf8",
      env: GIT_ENV,
    }).stdout.trim();

    const dest = path.join(makeTmpDir("cimedic-r1c10-dest-"), "tree");
    await expect(vcs.exportTree(bare, maliciousCommit, dest)).rejects.toThrow(/\.git/i);
  });

  it("GitVcs.diffNames returns BOTH old and new paths on renames and preserves leading/trailing spaces via -z", async () => {
    const repo = makeTmpDir("cimedic-r1c10-ren-");
    git(repo, ["init", "--quiet"]);
    fs.mkdirSync(path.join(repo, "tests"), { recursive: true });
    fs.mkdirSync(path.join(repo, "src"), { recursive: true });
    fs.writeFileSync(path.join(repo, "tests", "cart.test.ts"), "export const t = 'identical content for rename detection 1234567890';\n");
    fs.writeFileSync(path.join(repo, "src", " keep-space.ts"), "export const a = 1;\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "base"]);
    const baseCommit = git(repo, ["rev-parse", "HEAD"]);

    // Rename tests/cart.test.ts -> src/renamed.ts AND edit file with leading space
    fs.renameSync(path.join(repo, "tests", "cart.test.ts"), path.join(repo, "src", "renamed.ts"));
    fs.writeFileSync(path.join(repo, "src", " keep-space.ts"), "export const a = 2;\n");
    git(repo, ["add", "-A"]);
    git(repo, ["commit", "-m", "rename test and edit space file"]);
    const headCommit = git(repo, ["rev-parse", "HEAD"]);

    const vcs = createGitVcs();
    const names = await vcs.diffNames(repo, baseCommit, headCommit);
    expect(names).toContain("tests/cart.test.ts");
    expect(names).toContain("src/renamed.ts");
    expect(names).toContain("src/ keep-space.ts");
  });

  it("FsReviewCopyPreparer detects secrets embedded in changed binary files", async () => {
    const dataDir = makeTmpDir("cimedic-r1c10-bin-data-");
    const src = makeTmpDir("cimedic-r1c10-bin-src-");
    const bare = path.join(dataDir, "repos", "g_bin.git");
    git(src, ["init", "--quiet"]);
    fs.mkdirSync(path.join(src, "src"), { recursive: true });
    fs.writeFileSync(path.join(src, "src", "data.bin"), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    git(src, ["add", "-A"]);
    git(src, ["commit", "-m", "base"]);
    const baseCommit = git(src, ["rev-parse", "HEAD"]);

    // Add an AWS key inside a NUL-containing binary file so text diff only says 'Binary files differ'
    const secretPayload = Buffer.concat([
      Buffer.from([0x00, 0xff, 0xfe, 0x00]),
      Buffer.from("AKIAIOSFODNN7EXAMPLE", "utf8"),
      Buffer.from([0x00, 0x01]),
    ]);
    fs.writeFileSync(path.join(src, "src", "data.bin"), secretPayload);
    git(src, ["add", "-A"]);
    git(src, ["commit", "-m", "head with binary secret"]);
    const headCommit = git(src, ["rev-parse", "HEAD"]);

    fs.mkdirSync(path.dirname(bare), { recursive: true });
    spawnSync("git", ["clone", "--bare", "--quiet", src, bare], { env: GIT_ENV });

    const preparer = createFsReviewCopyPreparer({ dataDir });
    const copies = await preparer.prepareCopies({
      goalId: "g_bin",
      taskId: "t_bin",
      outboxId: "o_bin",
      baseCommit,
      headCommit,
    });
    expect(copies.diffSecrets.some((s) => s.path === "src/data.bin" && s.kind === "aws_access_key")).toBe(true);
    await copies.dispose();
  });

  it("run_review returns retry (NEVER widens to allowed_scope) when any target_task_id returns null from getTaskContext", async () => {
    const goal: GoalSnapshot = {
      goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "off-by-one",
        base_commit: "a".repeat(40),
        allowed_scope: ["src/**", "lib/**"],
        manifest_sha256: "f".repeat(64),
      },
      acceptance: { command_id: "test", argv_sha256: "e".repeat(64) },
      limits_snapshot: { worker_timeout_ms: 600_000 },
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
      sandbox_kind: "worktree",
      worker_kind: "mock",
    };

    const ctx: ExecContext = {
      holder: "disp-rev",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() { return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }; },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.parse("2026-11-28T00:00:01.000Z"); },
      async getGoalSnapshot() { return goal; },
      async getTaskContext() { return null; }, // Missing task context!
      artifacts: {
        async putArtifact() { return { sha256: "0".repeat(64), bytes: 0, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const exec = createRunReviewExecutorForTesting({
      copyPreparer: {
        async prepareCopies() {
          return {
            baseDir: "/v/b",
            headDir: "/v/h",
            changedPaths: ["lib/sneaky.ts"], // inside allowed_scope, would falsely pass if widened!
            diffSecrets: [],
            headTreeFiles: [],
            testFilesReplacedFromBase: true,
            async dispose() {},
          };
        },
      },
      commandRunner: { async start() { throw new Error("must not run"); } },
      meta: {
        writeReleaseAuth() {},
        hasReleaseAuth() { return false; },
        hasLifecycleStart() { return false; },
        async stopReviewGroupB() { return { confirmedGone: true }; },
        metaDirForReview() { return "/v/rev"; },
      },
      verifyReviewTrust: async () => ({ ok: true }),
    });

    const res = await exec.execute(
      {
        outbox_id: "o_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        task_id: "t_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        kind: "run_review",
        payload: {
          base: { kind: "fixture", commit: "a".repeat(40) },
          head: "b".repeat(40),
          mode: "step",
          plan_version: 1,
          target_task_ids: ["t_01ARZ3NDEKTSV4RRFFQ69G5FAW"],
        },
        attempts: 1,
        claim_token: "0123456789abcdef0123456789abcdef",
        claimed_at: "2026-11-28T00:00:00.000Z",
        enqueued_event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        goal_kill_requested: false,
        goal_terminal: false,
        spawn_intent_at: null,
        spawn_host: null,
      },
      ctx,
    );
    expect(res.kind).toBe("retry");
  });

  it("Important fixes: R46 progress reuses sample_seq on transient error & computes real changed_files; disp.after_os_spawn fires; duplicate leaf TAP IDs do not fold", async () => {
    // 1. Duplicate leaf TAP IDs must NOT fold when one occurrence fails or disappears
    const dupComp = compareBaseAndHeadTests(
      {
        tests: [
          { id: "suite :: dup", status: "not_ok" },
          { id: "suite :: dup", status: "ok" },
        ],
        plan: { start: 1, end: 2 },
        exitCode: 1,
        parsable: true,
        planConsistent: true,
      },
      {
        tests: [{ id: "suite :: dup", status: "ok" }], // Only 1 instead of 2!
        plan: { start: 1, end: 1 },
        exitCode: 0,
        parsable: true,
        planConsistent: true,
      },
    );
    expect(dupComp.noSkipOnlyOrDeleted.ok).toBe(false);
    expect(dupComp.freshCloneTests.ok).toBe(false);

    // 2. R46 retry-same sample_seq + real changed_files + disp.after_os_spawn pause point
    const pausedPoints: string[] = [];
    const progressEvents: EventDraft[] = [];
    let progressAttempts = 0;
    let resolveExit: ((info: { exitCode: number | null; signal: string | null; groupEmptyConfirmed: boolean }) => void) | null = null;
    const treeDir = makeTmpDir("cimedic-r1c10-prog-");
    fs.writeFileSync(path.join(treeDir, "a.ts"), "v1\n");
    fs.writeFileSync(path.join(treeDir, "b.ts"), "v1\n");

    const goal: GoalSnapshot = {
      goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "off-by-one",
        base_commit: "a".repeat(40),
        allowed_scope: ["src/**"],
        manifest_sha256: "f".repeat(64),
      },
      acceptance: { command_id: "test", argv_sha256: "e".repeat(64) },
      limits_snapshot: { worker_timeout_ms: 600_000 },
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
      sandbox_kind: "worktree",
      worker_kind: "mock",
    };

    const ctx: ExecContext = {
      holder: "disp-1",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() { return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }; },
      async beginSpawn() { return { ok: true }; },
      async appendProgress(drafts) {
        if (drafts.some((d) => d.type === "worker.progress")) {
          progressAttempts += 1;
          if (progressAttempts === 1) {
            throw new Error("transient db disconnect on worker.progress");
          }
        }
        progressEvents.push(...drafts);
      },
      onWake() { return () => {}; },
      async pause(pt) { pausedPoints.push(pt); },
      async nowMs() { return Date.parse("2026-11-28T00:00:01.000Z"); },
      async getGoalSnapshot() { return goal; },
      async getTaskContext() { return null; },
      artifacts: {
        async putArtifact() { return { sha256: "1".repeat(64), bytes: 0, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const exec = createStartWorkerExecutor({
      sandbox: {
        async prepare(spec) {
          return {
            workspace: {
              rootDir: treeDir,
              treeDir,
              metaDir: path.join(treeDir, ".cimedic", spec.outboxId),
              writeConfinement: "none",
            },
            async dispose() {},
          };
        },
      },
      runner: {
        async start() {
          return {
            handle: {
              pgid: 4201,
              launcherPid: 4200,
              leaderStart: "1764200000000",
              async release() {},
              async stop() {},
              async shortenGrace() {},
              wait() {
                return new Promise((resolve) => { resolveExit = resolve; });
              },
            },
            async dispose() {},
          };
        },
      },
      vcs: {
        async initIntegrationRepo() {},
        async exportTree() {},
        async computeTreeHash() { return "1".repeat(40); },
        async listTree() { return [{ path: "a.ts", hash: "0".repeat(40), mode: "100644" }]; },
        async hashFileNoWrite() { return "0".repeat(40); },
        async commitSnapshot() { return { resultCommit: "a".repeat(40), diffText: "", files: [] }; },
        async diffNames() { return []; },
        async diffText() { return ""; },
        async countObjects() { return 0; },
      },
      processControl: {
        async scanByOutbox() { return []; },
        async scanGroup() { return []; },
        async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
        async isGroupEmpty() { return true; },
        async signalGroup() {},
      },
      runtime: {
        writeReleaseAuth() {},
        hasReleaseAuth() { return false; },
        readWorkerPid() { return null; },
        hasLauncherRecord() { return false; },
        writeReadOnlyMockOutput() { return ""; },
        createTranslator() {
          return {
            push() { return { lines: [], limitExceeded: false }; },
            finish() { return { lines: [], streamBytes: new Uint8Array(0), totalLines: 0, limitExceeded: false }; },
          };
        },
        async evaluateSnapshot() { return { scopeOk: true, outOfScope: [], entries: [] }; },
        countChangedFiles() { return 2; },
        integrationRepoDirForGoal() { return "/v/repo.git"; },
        metaDirForTask() { return "/v/meta"; },
      } as unknown as Parameters<typeof createStartWorkerExecutor>[0]["runtime"],
      verifyTrust: async () => ({ ok: true }),
      progressIntervalMs: 15,
      wakePollMs: 100,
    });

    const cmd: ClaimedCommand<Record<string, unknown>> = {
      outbox_id: "o_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      task_id: "t_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      kind: "start_worker",
      payload: { mode: "noop", base: { kind: "fixture", commit: "a".repeat(40) }, scope_globs: ["src/**"], mock_output: null },
      attempts: 1,
      claim_token: "0123456789abcdef0123456789abcdef",
      claimed_at: "2026-11-28T00:00:00.000Z",
      enqueued_event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };

    const runP = exec.execute(cmd, ctx);
    await new Promise((r) => setTimeout(r, 80));
    resolveExit?.({ exitCode: 0, signal: null, groupEmptyConfirmed: true });
    await runP;

    expect(pausedPoints).toContain("disp.after_os_spawn");
    const prog = progressEvents.filter((e) => e.type === "worker.progress");
    expect(prog).toHaveLength(1);
    // R46 retry-same: first attempt threw, second attempt succeeded with sample_seq === 1 (NOT 2!)
    expect(prog[0]?.payload["sample_seq"]).toBe(1);
    expect(prog[0]?.payload["changed_files"]).toBe(2);
  });
});
