// R8-05 (Auditor 1 #6 / Q-C6-D-24 / C6-REV-07a / C1-CON-05):
// Verifies that public createReviewExecutors on real hanging dynamic runs (both local review_timeout
// and ctx.signal executor hard deadline) stops Group B cleanly and emits the exact frozen C6-REV-07a
// timeout payload shape (preserving all 5 computed static checks ok=true, failing fresh_clone_tests
// with the timeout detail and no_skip_only_or_deleted with "not run (timeout)").
// Stage-3 Q-C6-D-24 (H-38 D-1) is resolved: src/shared-kernel/contracts/validate.ts now accepts
// completed static checks at ok=true on review.rejected{outcome:"timeout"}, so this test requires
// validateEvent to pass with zero errors on the real C6 timeout draft.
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
import { payloadSha256, validateEvent } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];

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
  for (const dir of tmpDirs.splice(0)) {
    chmodWritableRecursive(dir);
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "R8-05",
  GIT_AUTHOR_EMAIL: "r8-05@local",
  GIT_COMMITTER_NAME: "R8-05",
  GIT_COMMITTER_EMAIL: "r8-05@local",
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
  const root = makeTempDir("cimedic-r8-05-");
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

  const pidRecordFile = path.join(root, "hanging-test.pid");
  // Test script records its own PID and hangs indefinitely until SIGKILL
  fs.writeFileSync(path.join(srcRepo, "src", "cart.mjs"), "export const v = 1;\n", "utf8");
  fs.writeFileSync(
    path.join(srcRepo, "tests", "hang.test.mjs"),
    [
      'import fs from "node:fs";',
      `fs.writeFileSync(${JSON.stringify(pidRecordFile)}, String(process.pid), "utf8");`,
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

  const goalId = "g_01JABCDEFGHJKMNPQRSTVWXYZ1";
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
    scenarios: [
      {
        id: "hang-case",
        base_commit: baseCommit,
        base_tree: baseTree,
        trusted_trees: [headTree],
      },
    ],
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

function makeCtx(goal: GoalSnapshot, opts?: { abortSignal?: AbortController; nowMs?: () => number }) {
  const progress: EventDraft[] = [];
  const listeners = new Set<() => void>();
  const ac = opts?.abortSignal ?? new AbortController();
  ac.signal.addEventListener("abort", () => {
    for (const fn of listeners) fn();
  });
  const ctx: ExecContext = {
    holder: "disp-r8-05",
    host_id: "host-a",
    signal: {
      get aborted() {
        return ac.signal.aborted;
      },
      addEventListener(_type, fn) {
        listeners.add(fn);
      },
      removeEventListener(_type, fn) {
        listeners.delete(fn);
      },
    },
    async assertLive() {
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() {
      return { ok: true };
    },
    async appendProgress(drafts) {
      progress.push(...drafts);
    },
    onWake() {
      return () => {};
    },
    async pause() {},
    async nowMs() {
      return opts?.nowMs ? opts.nowMs() : Date.now();
    },
    async getGoalSnapshot() {
      return goal;
    },
    async getTaskContext(taskId) {
      return {
        task_id: taskId,
        role: "worker",
        scope_globs: ["src/**"],
        has_worker_started: true,
        has_worker_exited: true,
        start_command: null,
      };
    },
    artifacts: {
      async putArtifact(_g, _k, bytes) {
        return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false };
      },
      async getArtifact() {
        return new Uint8Array(0);
      },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
  return { ctx, progress };
}

function makeCmd(goalId: string, outboxId: string, baseCommit: string, headCommit: string): ClaimedCommand<RunReviewPayload> {
  return {
    outbox_id: outboxId,
    goal_id: goalId,
    task_id: "t_01JABCDEFGHJKMNPQRSTVWXYZ2",
    kind: "run_review",
    payload: {
      task_id: "t_01JABCDEFGHJKMNPQRSTVWXYZ2",
      base: { kind: "fixture", commit: baseCommit },
      head: headCommit,
      mode: "step",
      plan_version: 1,
      target_task_ids: ["t_01JABCDEFGHJKMNPQRSTVWXYZ3"],
    },
    attempts: 1,
    claim_token: "tok_r8_05",
    claimed_at: new Date().toISOString(),
    enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXYZ4",
    goal_kill_requested: false,
    goal_terminal: false,
  };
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

describe("R8-05: C6-REV-07a timeout shape via public createReviewExecutors and Q-C6-D-24 C1 boundary", () => {
  it("preserves all 5 computed static checks (ok=true) and kills hanging Group B on BOTH local review_timeout and ctx.signal hard deadline", async () => {
    const STATIC_5 = ["scope", "tests_untouched", "no_new_deps", "no_ci_or_lockfile_change", "no_secrets_in_diff"];

    // 1. Local review_timeout via public createReviewExecutors on real hanging test process
    {
      const fx = buildHangingReviewFixture();
      const { run_review } = createReviewExecutors({
        dataDir: fx.dataDir,
        repoRoot: fx.repoRoot,
        fixturesRoot: fx.fixturesRoot,
        trustedLockPath: fx.trustedLockPath,
        useSeatbelt: false,
        authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
        hardDeadlineMs: 30_000,
        wakePollMs: 40,
      });
      let localDeadlineExpired = false;
      const { ctx, progress } = makeCtx(fx.goal, {
        nowMs: () => (localDeadlineExpired ? Date.now() + 60_000 : Date.now()),
      });
      const origAppend = ctx.appendProgress.bind(ctx);
      const patchedCtx: ExecContext = {
        ...ctx,
        async appendProgress(drafts) {
          await origAppend(drafts);
          if (drafts.some((d) => d.type === "review.started")) {
            setTimeout(() => {
              localDeadlineExpired = true;
            }, 120);
          }
        },
      };
      const res = await run_review.execute(makeCmd(fx.goalId, "o_01JABCDEFGHJKMNPQRSTVWXYZ5", fx.baseCommit, fx.headCommit), patchedCtx);

      expect(res.kind).toBe("complete");
      expect(progress.some((d) => d.type === "review.started")).toBe(true);
      const draft = res.drafts?.[0];
      expect(draft?.type).toBe("review.rejected");
      expect(draft?.payload["outcome"]).toBe("timeout");
      expect(draft?.payload["failed"]).toEqual(["fresh_clone_tests", "no_skip_only_or_deleted"]);

      const checks = draft?.payload["checks"] as Array<{ id: string; ok: boolean; detail: string }>;
      expect(checks).toHaveLength(7);
      for (const id of STATIC_5) {
        expect(checks.find((c) => c.id === id)).toMatchObject({ id, ok: true, detail: "ok" });
      }
      expect(checks.find((c) => c.id === "fresh_clone_tests")).toMatchObject({
        id: "fresh_clone_tests",
        ok: false,
        detail: "review_timeout",
      });
      expect(checks.find((c) => c.id === "no_skip_only_or_deleted")).toMatchObject({
        id: "no_skip_only_or_deleted",
        ok: false,
        detail: "not run (timeout)",
      });

      // Confirm hanging Group B process was actually terminated before returning
      if (fs.existsSync(fx.pidRecordFile)) {
        const childPid = Number(fs.readFileSync(fx.pidRecordFile, "utf8").trim());
        expect(isPidAlive(childPid)).toBe(false);
      }

      // Q-C6-D-24 resolved (H-38 D-1): the real C6 timeout draft must validate with zero errors.
      const envelope = {
        tenant_id: "default",
        goal_id: fx.goalId,
        goal_seq: 5,
        id: "e_01JABCDEFGHJKMNPQRSTVWXYZ9",
        ts: new Date().toISOString(),
        task_id: "t_01JABCDEFGHJKMNPQRSTVWXYZ2",
        causation_id: draft?.causation_id,
        type: draft?.type,
        v: draft?.v,
        actor: draft?.actor,
        payload: draft?.payload,
        payload_sha256: payloadSha256(draft?.payload),
        idem_key: draft?.idem_key,
        prev_hash: "0".repeat(64),
        hash: "1".repeat(64),
      };
      const val = validateEvent(envelope);
      expect(val.ok, JSON.stringify(val.errors)).toBe(true);
    }

    // 2. ctx.signal abort -> executor hard deadline on real hanging test process
    {
      const fx = buildHangingReviewFixture();
      const { run_review } = createReviewExecutors({
        dataDir: fx.dataDir,
        repoRoot: fx.repoRoot,
        fixturesRoot: fx.fixturesRoot,
        trustedLockPath: fx.trustedLockPath,
        useSeatbelt: false,
        authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
        hardDeadlineMs: 60_000,
        wakePollMs: 40,
      });
      const ac = new AbortController();
      const { ctx, progress } = makeCtx(fx.goal, { abortSignal: ac });
      const origAppend = ctx.appendProgress.bind(ctx);
      const patchedCtx: ExecContext = {
        ...ctx,
        async appendProgress(drafts) {
          await origAppend(drafts);
          if (drafts.some((d) => d.type === "review.started")) {
            setTimeout(() => ac.abort(), 120);
          }
        },
      };

      const res = await run_review.execute(makeCmd(fx.goalId, "o_01JABCDEFGHJKMNPQRSTVWXYZ6", fx.baseCommit, fx.headCommit), patchedCtx);
      expect(res.kind).toBe("complete");
      expect(progress.some((d) => d.type === "review.started")).toBe(true);
      const draft = res.drafts?.[0];
      expect(draft?.type).toBe("review.rejected");
      expect(draft?.payload["outcome"]).toBe("timeout");
      expect(draft?.payload["failed"]).toEqual(["fresh_clone_tests", "no_skip_only_or_deleted"]);

      const checks = draft?.payload["checks"] as Array<{ id: string; ok: boolean; detail: string }>;
      expect(checks).toHaveLength(7);
      for (const id of STATIC_5) {
        expect(checks.find((c) => c.id === id)).toMatchObject({ id, ok: true, detail: "ok" });
      }
      expect(checks.find((c) => c.id === "fresh_clone_tests")).toMatchObject({
        id: "fresh_clone_tests",
        ok: false,
        detail: "executor hard deadline",
      });
      expect(checks.find((c) => c.id === "no_skip_only_or_deleted")).toMatchObject({
        id: "no_skip_only_or_deleted",
        ok: false,
        detail: "not run (timeout)",
      });

      if (fs.existsSync(fx.pidRecordFile)) {
        const childPid = Number(fs.readFileSync(fx.pidRecordFile, "utf8").trim());
        expect(isPidAlive(childPid)).toBe(false);
      }
    }
  }, 20000);
});
