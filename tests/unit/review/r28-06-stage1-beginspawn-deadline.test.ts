// R29-06: one 30s monotonic deadline starts at claim entry and covers pre-reads,
// copy preparation, and beginSpawn. A late intent is not adopted. Unconfirmed
// base->head cleanup returns retry and does not emit a terminal draft.
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { ClaimedCommand, ExecContext, GoalSnapshot } from "../../../src/execution/ports/executor-context.js";
import {
  createRunReviewExecutor,
  type RunReviewExecutorDeps,
  type RunReviewPayload,
} from "../../../src/review/application/run-review-executor.js";
import type { ReviewMetaPort, TrustedReviewBinding, TrustedReviewCommandRunner } from "../../../src/review/ports/review-runtime.js";

const BINDING: TrustedReviewBinding = {
  lockEntry: { name: "shop", manifest_sha256: "b".repeat(64), scenarios: [] },
  manifestBytes: Buffer.from("{}", "utf8"),
  scenario: "s1",
  commandId: "test",
  argvSha256: "c".repeat(64),
};

function goal(): GoalSnapshot {
  return {
    goal_id: "g_r29_06",
    target: {
      kind: "local-fixture",
      origin: "fixture",
      fixture: "shop",
      scenario: "s1",
      base_commit: "a".repeat(40),
      allowed_scope: ["src/**"],
      manifest_sha256: "b".repeat(64),
    },
    acceptance: { command_id: "test", argv_sha256: "c".repeat(64) },
    limits_snapshot: { worker_timeout_ms: 600_000, review_timeout_ms: 300_000 },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };
}

function command(): ClaimedCommand<RunReviewPayload> {
  return {
    outbox_id: "o_r29_06",
    goal_id: "g_r29_06",
    task_id: "t_r29_06",
    kind: "run_review",
    payload: {
      base: "a".repeat(40),
      head: "b".repeat(40),
      mode: "step",
      plan_version: 1,
      target_task_ids: ["t_w"],
    },
    attempts: 1,
    claim_token: "tok",
    claimed_at: new Date().toISOString(),
    enqueued_event_id: "e_r29_06",
    goal_kill_requested: false,
    goal_terminal: false,
    spawn_intent_at: null,
    spawn_host: null,
  };
}

function copies(root: string) {
  return {
    async prepareCopies() {
      return {
        baseDir: path.join(root, "base"),
        headDir: path.join(root, "head"),
        changedPaths: ["src/a.ts"],
        diffSecrets: [],
        headTreeFiles: [] as Array<{ path: string; content: string }>,
        testFilesReplacedFromBase: true,
        async dispose() {},
      };
    },
  };
}

function meta(stop: ReviewMetaPort["stopReviewGroupB"]): ReviewMetaPort {
  return {
    writeReleaseAuth() {},
    hasReleaseAuth() { return false; },
    hasLifecycleStart() { return false; },
    async stopReviewGroupB(params) { return stop(params); },
    metaDirForReview(taskId, outboxId) { return `/virtual/reviews/${taskId}/.cimedic/${outboxId}`; },
  };
}

function runner(run: TrustedReviewCommandRunner["runTrustedStage"]): TrustedReviewCommandRunner {
  return {
    verifyCopy() { return { ok: true, treeHash: "a".repeat(40) }; },
    runTrustedStage: run,
  };
}

function deps(extra: Partial<RunReviewExecutorDeps> & { stage1DeadlineMs?: number }): RunReviewExecutorDeps {
  return extra as RunReviewExecutorDeps;
}

describe("R29-06 unified Stage-1 claim deadline", () => {
  it("exposes the 30s claim deadline by default", () => {
    const executor = createRunReviewExecutor(deps({
      copyPreparer: copies("/virtual"),
      meta: meta(async () => ({ confirmedGone: true })),
      verifyReviewTrust: async () => ({ ok: true, trustedBinding: BINDING }),
    }));
    expect((executor as { stage1_deadline_ms?: number }).stage1_deadline_ms).toBe(30_000);
  });

  it("returns retry when beginSpawn is still pending at the claim deadline and does not adopt a late intent", async () => {
    let committed = false;
    const testAbort = new AbortController();
    const executor = createRunReviewExecutor(deps({
      stage1DeadlineMs: 200,
      copyPreparer: copies("/virtual/r29-06-spawn"),
      meta: meta(async () => ({ confirmedGone: true })),
      trustedCommandRunner: runner(async () => {
        throw new Error("stage 2 must not run after a missed beginSpawn deadline");
      }),
      computeIdsSha256: () => "ab".repeat(32),
      verifyReviewTrust: async () => ({ ok: true, trustedBinding: BINDING }),
    }));
    const ctx: ExecContext = {
      holder: "disp-r29-06",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn(opts?: { signal?: AbortSignal; deadlineMs?: number }) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 30_000);
          const finish = (): void => {
            clearTimeout(timer);
            resolve();
          };
          opts?.signal?.addEventListener("abort", finish, { once: true });
          testAbort.signal.addEventListener("abort", finish, { once: true });
        });
        if (opts?.signal?.aborted || testAbort.signal.aborted) {
          return { ok: false, reason: "budget_exhausted" };
        }
        committed = true;
        return { ok: true };
      },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.now(); },
      async getGoalSnapshot() { return goal(); },
      async getTaskContext(taskId) {
        return {
          task_id: taskId,
          role: "worker",
          scope_globs: ["src/**"],
          start_command: null,
          has_worker_started: false,
          has_worker_exited: false,
        };
      },
      artifacts: {
        async putArtifact(_g, _k, bytes) { return { sha256: "d".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };
    try {
      const raced = await Promise.race([
        executor.execute(command(), ctx).then((res) => ({ done: true as const, res })),
        new Promise<{ done: false }>((resolve) => setTimeout(() => resolve({ done: false }), 1_500)),
      ]);
      expect(raced.done, "claim deadline must settle a hung beginSpawn").toBe(true);
      if (raced.done) {
        expect(raced.res.kind).toBe("retry");
        expect(committed, "late beginSpawn must not commit").toBe(false);
      }
    } finally {
      testAbort.abort();
    }
  }, 8_000);

  it("returns retry when base-to-head cleanup is unconfirmed at the claim deadline", async () => {
    const testAbort = new AbortController();
    let baseFinished = false;
    const executor = createRunReviewExecutor(deps({
      stage1DeadlineMs: 250,
      copyPreparer: copies("/virtual/r29-06-handoff"),
      meta: meta(async () => {
        if (!baseFinished) return { confirmedGone: true };
        await new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, 30_000);
          testAbort.signal.addEventListener("abort", () => {
            clearTimeout(timer);
            resolve();
          }, { once: true });
        });
        return { confirmedGone: false };
      }),
      trustedCommandRunner: runner(async (req) => {
        await req.beforeRelease?.({
          snapshotDir: req.srcDir,
          pgid: 4242,
          stop: async () => true,
        });
        await req.afterStarted?.({
          snapshotDir: req.srcDir,
          pgid: 4242,
          stop: async () => true,
        });
        baseFinished = true;
        return {
          kind: "ok",
          outcome: {
            exitCode: 0,
            signal: null,
            stdout: "",
            stderr: "",
            timedOut: false,
            groupEmpty: true,
            treeHash: "a".repeat(40),
          },
        };
      }),
      computeIdsSha256: () => "ab".repeat(32),
      verifyReviewTrust: async () => ({ ok: true, trustedBinding: BINDING }),
    }));
    const ctx: ExecContext = {
      holder: "disp-r29-06",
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
      async getGoalSnapshot() { return goal(); },
      async getTaskContext(taskId) {
        return {
          task_id: taskId,
          role: "worker",
          scope_globs: ["src/**"],
          start_command: null,
          has_worker_started: false,
          has_worker_exited: false,
        };
      },
      artifacts: {
        async putArtifact(_g, _k, bytes) { return { sha256: "d".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };
    try {
      const raced = await Promise.race([
        executor.execute(command(), ctx).then((res) => ({ done: true as const, res })),
        new Promise<{ done: false }>((resolve) => setTimeout(() => resolve({ done: false }), 1_500)),
      ]);
      expect(raced.done, "claim deadline must settle unconfirmed base-to-head cleanup").toBe(true);
      if (raced.done) {
        expect(raced.res.kind).toBe("retry");
        if (raced.res.kind === "complete") {
          expect(raced.res.drafts, "unconfirmed cleanup must not emit a terminal draft").toEqual([]);
        }
      }
    } finally {
      testAbort.abort();
    }
  }, 8_000);
});
