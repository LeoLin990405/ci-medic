// R4-1 (A1 #1 / A2 C5 / C6-TR-02a[b] / R47): Pre-release liveness check MUST pass { lock: true }
// in both start_worker and run_review, while periodic polling uses unlocked assertLive().
import { describe, expect, it } from "vitest";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import { createFakeWorkerRunner } from "../../../src/execution/adapters/fakes/fake-worker-runner.js";
import type {
  ClaimedCommand,
  EventDraft,
  ExecContext,
  GoalSnapshot,
  LivenessSnapshot,
} from "../../../src/execution/ports/executor-context.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import type { ExecutionRuntimePort } from "../../../src/execution/ports/runtime.js";
import type { Sandbox } from "../../../src/execution/ports/sandbox.js";
import type { Vcs } from "../../../src/execution/ports/vcs.js";
import { createRunReviewExecutorForTesting } from "../../../src/review/testing.js";
import type { ReviewCommandOutcome, ReviewCommandRunner, ReviewCopyPreparer, ReviewMetaPort } from "../../../src/review/ports/review-runtime.js";

interface RecordedAssertLiveCall {
  readonly opts: unknown;
}

const GOOD_BASE_TAP = [
  "TAP version 13",
  "# Subtest: cart",
  "    # Subtest: adds items",
  "    not ok 1 - adds items",
  "    1..1",
  "ok 1 - cart",
  "1..1",
].join("\n");

const GOOD_HEAD_TAP = [
  "TAP version 13",
  "# Subtest: cart",
  "    # Subtest: adds items",
  "    ok 1 - adds items",
  "    1..1",
  "ok 1 - cart",
  "1..1",
].join("\n");

function makeGoal(): GoalSnapshot {
  return {
    goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    target: {
      kind: "local-fixture",
      origin: "fixture",
      fixture: "shop",
      scenario: "off-by-one",
      base_commit: "a".repeat(40),
      allowed_scope: ["src/**"],
      manifest_sha256: "b".repeat(64),
    },
    acceptance: {
      command_id: "test",
      argv_sha256: "c".repeat(64),
    },
    limits_snapshot: { worker_timeout_ms: 600_000 },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };
}

function makeStartCmd(): ClaimedCommand {
  return {
    outbox_id: "cmd_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    task_id: "t_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    kind: "start_worker",
    payload: {
      mode: "noop",
      base: { kind: "fixture", commit: "a".repeat(40) },
      scope_globs: ["src/**"],
      mock_output: null,
    },
    attempts: 1,
    claim_token: "tok_1",
    claimed_at: "2026-11-28T00:00:00.000Z",
    enqueued_event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    goal_kill_requested: false,
    goal_terminal: false,
    spawn_intent_at: null,
    spawn_host: null,
  };
}

function makeReviewCmd(): ClaimedCommand<{
  base: string;
  head: string;
  mode: "step";
  plan_version: number;
  target_task_ids: readonly string[];
}> {
  return {
    outbox_id: "cmd_rev_r4_1",
    goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    task_id: "t_rev_r4_1",
    kind: "run_review",
    payload: {
      base: "a".repeat(40),
      head: "b".repeat(40),
      mode: "step",
      plan_version: 1,
      target_task_ids: ["t_w_1"],
    },
    attempts: 1,
    claim_token: "tok_rev",
    claimed_at: "2026-11-28T00:00:00.000Z",
    enqueued_event_id: "e_rev_r4_1",
    goal_kill_requested: false,
    goal_terminal: false,
    spawn_intent_at: null,
    spawn_host: null,
  };
}

function makeStubDeps() {
  const sandbox: Sandbox = {
    async prepare(spec) {
      return {
        workspace: {
          treeDir: `/tmp/fake-${spec.outboxId}/tree`,
          metaDir: `/tmp/fake-${spec.outboxId}/meta`,
          tempDir: `/tmp/fake-${spec.outboxId}/tmp`,
          writeConfinement: "none",
        },
        async dispose() {},
      };
    },
  };
  const vcs: Vcs = {
    async initIntegrationRepo() {},
    async listTree() { return []; },
    async exportTree() {},
    async computeTreeHash() { return "0".repeat(40); },
    async hashFileNoWrite() { return "0".repeat(40); },
    async commitSnapshot(_r, baseCommit) {
      return { resultCommit: baseCommit, diffText: "", files: [] };
    },
    async diffNames() { return []; },
    async diffText() { return ""; },
    async countObjects() { return 0; },
  };
  const processControl: ProcessControl = {
    async scanByOutbox() { return []; },
    async scanGroup() { return []; },
    async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
    async isGroupEmpty() { return true; },
    async signalGroup() {},
  };
  const runtime: ExecutionRuntimePort = {
    createTranslator() {
      return {
        push() { return { lines: [], limitExceeded: false }; },
        finish() { return { lines: [], streamBytes: new Uint8Array(0) }; },
      };
    },
    async evaluateSnapshot() { return { scopeOk: true, outOfScope: [], entries: [] }; },
    writeReleaseAuth() {},
    writeReadOnlyMockOutput() { return "/tmp/mock.out"; },
    readWorkerPid() { return null; },
    hasLauncherRecord() { return false; },
    metaDirForTask(taskId, outboxId) { return `/tmp/meta/${taskId}/${outboxId}`; },
    integrationRepoDirForGoal(goalId) { return `/tmp/repos/${goalId}.git`; },
  };
  return { sandbox, vcs, processControl, runtime };
}

function makeLockAwareCtx(
  onAssertLive: (opts?: { readonly lock?: boolean }) => Promise<LivenessSnapshot>,
) {
  const calls: RecordedAssertLiveCall[] = [];
  const progress: EventDraft[] = [];
  const ctx: ExecContext = {
    holder: "disp-1",
    host_id: "host-a",
    signal: {
      aborted: false,
      addEventListener() {},
      removeEventListener() {},
    },
    async assertLive(...args: unknown[]) {
      const opts = args[0] as { readonly lock?: boolean } | undefined;
      calls.push({ opts });
      return onAssertLive(opts);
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
      return Date.parse("2026-11-28T00:00:05.000Z");
    },
    async getGoalSnapshot() {
      return makeGoal();
    },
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
      async putArtifact() {
        return { sha256: "d".repeat(64), bytes: 0, duplicate: false };
      },
      async getArtifact() {
        return new Uint8Array(0);
      },
    },
    logger: {
      debug() {},
      info() {},
      warn() {},
      error() {},
    },
    scope: {
      register() {},
    },
  };
  return { ctx, calls, progress };
}

describe("R4-1: locked assertLive({ lock: true }) before release (A1-#1 / A2-C5 / R47)", () => {
  it("start_worker passes { lock: true } before release so a committing kill tx cancels with 0 releases and 0 worker.started", async () => {
    const runner = createFakeWorkerRunner({ exitCode: 0 });
    const executor = createStartWorkerExecutor({
      ...makeStubDeps(),
      runner,
      verifyTrust: async () => ({ ok: true }),
    });

    // Simulate MVCC/row-lock visibility: unlocked read sees pre-commit live state;
    // locked read ({ lock: true }) blocks for the committing kill tx and sees kill_requested: true!
    const { ctx, calls, progress } = makeLockAwareCtx(async (opts) => {
      if (opts?.lock === true) {
        return { live: true, kill_requested: true, goal_terminal: false, stop_requested: false };
      }
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    });

    const result = await executor.execute(makeStartCmd(), ctx);

    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls[0]?.opts).toEqual({ lock: true });
    expect(runner.releasedCount).toBe(0);
    expect(runner.stopCalls).toHaveLength(1);
    expect(runner.disposedCount).toBe(1);
    expect(progress.some((e) => e.type === "worker.started")).toBe(false);
    expect(result.kind).toBe("complete");
    if (result.kind === "complete") {
      expect(result.drafts[0]?.type).toBe("worker.exited");
      expect(result.drafts[0]?.payload["reason"]).toBe("cancelled");
    }
  });

  it("start_worker uses { lock: true } only at pre-release boundary and unlocked assertLive() during polling", async () => {
    const runner = createFakeWorkerRunner({ exitCode: 0, delayMs: 20 });
    const executor = createStartWorkerExecutor({
      ...makeStubDeps(),
      runner,
      verifyTrust: async () => ({ ok: true }),
      wakePollMs: 500,
    });

    const { ctx, calls } = makeLockAwareCtx(async () => ({
      live: true,
      kill_requested: false,
      goal_terminal: false,
      stop_requested: false,
    }));

    const result = await executor.execute(makeStartCmd(), ctx);
    expect(result.kind).toBe("complete");
    expect(runner.releasedCount).toBe(1);
    expect(calls.length).toBeGreaterThanOrEqual(2);
    // Call 0: pre-release boundary MUST request Goal row lock
    expect(calls[0]?.opts).toEqual({ lock: true });
    // Subsequent polling calls MUST NOT request Goal row lock
    for (const pollCall of calls.slice(1)) {
      expect((pollCall.opts as { lock?: boolean } | undefined)?.lock).not.toBe(true);
    }
  });

  it("start_worker returns abandoned with 0 releases when locked assertLive({ lock: true }) observes stale lease", async () => {
    const runner = createFakeWorkerRunner({ exitCode: 0 });
    const executor = createStartWorkerExecutor({
      ...makeStubDeps(),
      runner,
      verifyTrust: async () => ({ ok: true }),
    });

    const { ctx, calls, progress } = makeLockAwareCtx(async (opts) => {
      if (opts?.lock === true) {
        return { live: false, kill_requested: false, goal_terminal: false, stop_requested: false };
      }
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    });

    const result = await executor.execute(makeStartCmd(), ctx);
    expect(calls[0]?.opts).toEqual({ lock: true });
    expect(result.kind).toBe("abandoned");
    expect(runner.releasedCount).toBe(0);
    expect(progress).toHaveLength(0);
  });

  it("run_review passes { lock: true } before BOTH base and head releases, cancelling cleanly before release on locked kill", async () => {
    let releasedStages: string[] = [];
    const copyPreparer: ReviewCopyPreparer = {
      async prepareCopies() {
        return {
          baseDir: "/tmp/rev/base",
          headDir: "/tmp/rev/head",
          changedPaths: ["src/cart.ts"],
          diffSecrets: [],
          headTreeFiles: [{ path: "src/cart.ts", content: "export const ok = true;\n" }],
          testFilesReplacedFromBase: true,
          async dispose() {},
        };
      },
    };
    const meta: ReviewMetaPort = {
      writeReleaseAuth() {},
      hasReleaseAuth() { return false; },
      hasLifecycleStart() { return false; },
      async stopReviewGroupB() { return { confirmedGone: true }; },
      metaDirForReview(taskId, outboxId) { return `/tmp/rev-meta/${taskId}/${outboxId}`; },
    };
    const commandRunner: ReviewCommandRunner = {
      async start(req) {
        let resolveWait!: (o: ReviewCommandOutcome) => void;
        const waitPromise = new Promise<ReviewCommandOutcome>((r) => { resolveWait = r; });
        return {
          handle: {
            pgid: 61000,
            async release() {
              releasedStages.push(req.run);
              resolveWait({
                exitCode: req.run === "base" ? 1 : 0,
                signal: null,
                stdout: req.run === "base" ? GOOD_BASE_TAP : GOOD_HEAD_TAP,
                stderr: "",
                groupEmpty: true,
              });
            },
            async stop() {
              resolveWait({ exitCode: null, signal: "SIGKILL", stdout: "", stderr: "", groupEmpty: true });
            },
            wait: () => waitPromise,
          },
          async dispose() {},
        };
      },
    };

    const executor = createRunReviewExecutorForTesting({
      copyPreparer,
      commandRunner,
      meta,
      verifyReviewTrust: async () => ({ ok: true }),
      wakePollMs: 500,
    });

    // Case 1: locked check on base stage sees kill_requested -> 0 releases, cancelled
    releasedStages = [];
    const case1 = makeLockAwareCtx(async (opts) => {
      if (opts?.lock === true) {
        return { live: true, kill_requested: true, goal_terminal: false, stop_requested: false };
      }
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    });
    const res1 = await executor.execute(makeReviewCmd(), case1.ctx);
    expect(case1.calls[0]?.opts).toEqual({ lock: true });
    expect(releasedStages).toEqual([]);
    expect(res1.kind).toBe("complete");
    if (res1.kind === "complete") {
      expect(res1.drafts[0]?.type).toBe("review.rejected");
      expect(res1.drafts[0]?.payload["outcome"]).toBe("cancelled");
    }

    // Case 2: happy path passes { lock: true } on BOTH base and head pre-release, unlocked during polling
    releasedStages = [];
    const case2 = makeLockAwareCtx(async () => ({
      live: true,
      kill_requested: false,
      goal_terminal: false,
      stop_requested: false,
    }));
    const res2 = await executor.execute(makeReviewCmd(), case2.ctx);
    expect(res2.kind).toBe("complete");
    expect(releasedStages).toEqual(["base", "head"]);
    const lockedCalls = case2.calls.filter((c) => (c.opts as { lock?: boolean } | undefined)?.lock === true);
    const unlockedCalls = case2.calls.filter((c) => (c.opts as { lock?: boolean } | undefined)?.lock !== true);
    expect(lockedCalls).toHaveLength(2);
    expect(unlockedCalls.length).toBeGreaterThanOrEqual(2);
  });
});
