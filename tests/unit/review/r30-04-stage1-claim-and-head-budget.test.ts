// R30-04 (A1 #2 / A2 #4): the single 30s Stage-1 claim deadline starts at claim entry and bounds the
// Goal read, trust verification, workcopy preparation AND beginSpawn (beginSpawn is skipped once the
// budget is exhausted; a late commit is never adopted). Once Stage 1 completes, a valid base that
// legitimately ran longer than the Stage-1 budget must still enter and complete head with its own
// Stage-2 budget — the expired Stage-1 signal must not clip head.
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

const TAP_OK =
  "TAP version 13\n1..1\nok 1 - t\n# tests 1\n# suites 0\n# pass 1\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n";

function goal(): GoalSnapshot {
  return {
    goal_id: "g_r30_04",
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
    outbox_id: "o_r30_04",
    goal_id: "g_r30_04",
    task_id: "t_r30_04",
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
    enqueued_event_id: "e_r30_04",
    goal_kill_requested: false,
    goal_terminal: false,
    spawn_intent_at: null,
    spawn_host: null,
  };
}

function copies(root: string, prepareDelayMs = 0) {
  return {
    async prepareCopies() {
      if (prepareDelayMs > 0) await new Promise((r) => setTimeout(r, prepareDelayMs));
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

function meta(): ReviewMetaPort {
  return {
    writeReleaseAuth() {},
    hasReleaseAuth() { return false; },
    hasLifecycleStart() { return false; },
    async stopReviewGroupB() { return { confirmedGone: true }; },
    metaDirForReview(taskId, outboxId) { return `/virtual/reviews/${taskId}/.cimedic/${outboxId}`; },
  };
}

function okOutcome() {
  return {
    exitCode: 0,
    signal: null,
    stdout: TAP_OK,
    stderr: "",
    timedOut: false,
    groupEmpty: true,
    treeHash: "a".repeat(40),
  };
}

function ctxWith(overrides: Partial<ExecContext>): ExecContext {
  return {
    holder: "disp-r30-04",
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
    ...overrides,
  };
}

function baseDeps(extra: Partial<RunReviewExecutorDeps>): RunReviewExecutorDeps {
  return {
    copyPreparer: copies("/virtual/r30-04"),
    meta: meta(),
    computeIdsSha256: () => "ab".repeat(32),
    verifyReviewTrust: async () => ({ ok: true, trustedBinding: BINDING }),
    ...extra,
  } as RunReviewExecutorDeps;
}

async function raceCap<T>(p: Promise<T>, ms: number): Promise<{ done: boolean; value?: T }> {
  return Promise.race([
    p.then((value) => ({ done: true, value })),
    new Promise<{ done: false }>((resolve) => setTimeout(() => resolve({ done: false }), ms)),
  ]);
}

describe("R30-04 Stage-1 claim deadline and independent head budget", () => {
  it("bounds a hung Goal read by the Stage-1 claim deadline (retry, never a hang)", async () => {
    const executor = createRunReviewExecutor(baseDeps({
      stage1DeadlineMs: 200,
      trustedCommandRunner: {
        verifyCopy() { return { ok: true, treeHash: "a".repeat(40) }; },
        async runTrustedStage() { throw new Error("stage 2 must not run"); },
      },
    }));
    const ctx = ctxWith({ async getGoalSnapshot() { return new Promise<GoalSnapshot>(() => {}); } });
    const raced = await raceCap(executor.execute(command(), ctx), 1_500);
    expect(raced.done, "hung Goal read must be settled by the claim deadline").toBe(true);
    expect(raced.value?.kind).toBe("retry");
  }, 8_000);

  it("bounds hung workcopy preparation by the Stage-1 claim deadline", async () => {
    const executor = createRunReviewExecutor(baseDeps({
      stage1DeadlineMs: 200,
      copyPreparer: { async prepareCopies() { return new Promise<never>(() => {}); } },
      trustedCommandRunner: {
        verifyCopy() { return { ok: true, treeHash: "a".repeat(40) }; },
        async runTrustedStage() { throw new Error("stage 2 must not run"); },
      },
    }));
    const raced = await raceCap(executor.execute(command(), ctxWith({})), 1_500);
    expect(raced.done, "hung workcopy prepare must be settled by the claim deadline").toBe(true);
    expect(raced.value?.kind).toBe("retry");
  }, 8_000);

  it("skips beginSpawn entirely once the Stage-1 budget is exhausted and never runs Stage 2", async () => {
    let beginSpawnCalls = 0;
    let stage2Runs = 0;
    const executor = createRunReviewExecutor(baseDeps({
      stage1DeadlineMs: 200,
      // Workcopy preparation legitimately consumes the whole Stage-1 budget.
      copyPreparer: copies("/virtual/r30-04-slow", 350),
      trustedCommandRunner: {
        verifyCopy() { return { ok: true, treeHash: "a".repeat(40) }; },
        async runTrustedStage() { stage2Runs += 1; throw new Error("stage 2 must not run"); },
      },
    }));
    const ctx = ctxWith({
      async beginSpawn() { beginSpawnCalls += 1; return { ok: true }; },
    });
    const raced = await raceCap(executor.execute(command(), ctx), 2_000);
    expect(raced.done).toBe(true);
    expect(raced.value?.kind).toBe("retry");
    expect(beginSpawnCalls, "beginSpawn must be skipped when the claim budget is already exhausted").toBe(0);
    expect(stage2Runs).toBe(0);
  }, 8_000);

  it("never adopts a late beginSpawn commit and never runs Stage 2 after the claim deadline", async () => {
    let stage2Runs = 0;
    let sawAbortedSignal = false;
    const executor = createRunReviewExecutor(baseDeps({
      stage1DeadlineMs: 200,
      trustedCommandRunner: {
        verifyCopy() { return { ok: true, treeHash: "a".repeat(40) }; },
        async runTrustedStage() { stage2Runs += 1; throw new Error("stage 2 must not run"); },
      },
    }));
    const ctx = ctxWith({
      async beginSpawn(opts?: { signal?: { aborted: boolean; addEventListener(t: string, fn: () => void): void } }) {
        // A store TX that ignores cancellation and commits LATE (after the claim deadline).
        await new Promise((r) => setTimeout(r, 450));
        sawAbortedSignal = opts?.signal?.aborted === true;
        return { ok: true };
      },
    });
    const raced = await raceCap(executor.execute(command(), ctx), 1_500);
    expect(raced.done).toBe(true);
    expect(raced.value?.kind).toBe("retry");
    expect(stage2Runs, "a late beginSpawn commit must not unlock Stage 2").toBe(0);
    // Allow the late store TX to finish so we can observe the cancellation signal it received.
    await new Promise((r) => setTimeout(r, 400));
    expect(sawAbortedSignal, "beginSpawn must receive the aborted claim signal for TX cancellation").toBe(true);
  }, 8_000);

  it("lets a valid base that exceeded the Stage-1 budget enter and complete head", async () => {
    let baseRan = false;
    let headRan = false;
    const runner: TrustedReviewCommandRunner = {
      verifyCopy() { return { ok: true, treeHash: "a".repeat(40) }; },
      async runTrustedStage(req) {
        if (req.role === "base") {
          baseRan = true;
          // A legitimate base run that takes longer than the 200ms Stage-1 claim budget.
          await new Promise((r) => setTimeout(r, 350));
          return { kind: "ok", outcome: okOutcome() };
        }
        headRan = true;
        return { kind: "ok", outcome: okOutcome() };
      },
    };
    const executor = createRunReviewExecutor(baseDeps({ stage1DeadlineMs: 200, trustedCommandRunner: runner }));
    const raced = await raceCap(executor.execute(command(), ctxWith({})), 4_000);
    expect(raced.done, "a valid long base must still reach a terminal head result").toBe(true);
    expect(baseRan).toBe(true);
    expect(headRan, "the expired Stage-1 signal must not clip a valid head").toBe(true);
    expect(raced.value?.kind).toBe("complete");
  }, 10_000);
});
