// R23-06 (A2 #6 + A2 Imp #1 / C6-SBX-02a[j], C1-CON-15, R44b①, D-6):
// run_review MUST discover same-Goal sibling Tasks from the AUTHORITATIVE Goal/task start context, not
// only local host-run records. A non-target sibling whose ONLY evidence is an authoritative start record
// (zero local files, unmarked processes) must still block clearance: return retry, zero snapshot, zero
// beginSpawn — never falsely treat the Goal as clear and snapshot.
import { describe, expect, it } from "vitest";
import { createRunReviewExecutorForTesting } from "../../../src/review/testing.js";
import type { ReviewMetaPort } from "../../../src/review/ports/review-runtime.js";
import type {
  ClaimedCommand,
  ExecContext,
  GoalSnapshot,
} from "../../../src/execution/index.js";
import type { RunReviewPayload } from "../../../src/review/index.js";

function makeGoal(): GoalSnapshot {
  return {
    goal_id: "g_r23_06",
    target: {
      kind: "local-fixture",
      origin: "fixture",
      fixture: "shop",
      scenario: "s1",
      base_commit: "a".repeat(40),
      allowed_scope: ["src/**"],
      manifest_sha256: null,
    },
    acceptance: { command_id: "test", argv_sha256: "b".repeat(64) },
    limits_snapshot: {},
    flags_snapshot: { "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };
}

function makeCtx(getTaskContext: ExecContext["getTaskContext"], onSpawn: () => void): ExecContext {
  return {
    holder: "disp-r23-06",
    host_id: "host-a",
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() { return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }; },
    async beginSpawn() { onSpawn(); return { ok: true }; },
    async appendProgress() {},
    onWake() { return () => {}; },
    async pause() {},
    async nowMs() { return Date.now(); },
    async getGoalSnapshot() { return makeGoal(); },
    getTaskContext,
    artifacts: {
      async putArtifact(_g, _k, bytes) { return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
      async getArtifact() { return new Uint8Array(0); },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
}

describe("R23-06: authoritative sibling-task discovery blocks review clearance", () => {
  it("returns retry with zero snapshot and zero beginSpawn when a non-target sibling has only an authoritative start record", async () => {
    let snapshotCount = 0;
    let spawnIntents = 0;

    const meta = {
      // No LOCAL host-run records for the sibling (zero local files).
      enumerateGoalHostStartRecords: () => [],
      // The authoritative store knows the sibling started.
      enumerateGoalAuthoritativeTaskStarts: () => [
        { taskId: "t_sibling", outboxId: "o_sibling", started: true },
      ],
      hasActiveGoalProcess: async (
        _goalId: string,
        _exclude: string,
        context?: { startedOutboxIds?: readonly string[] },
      ) => context?.startedOutboxIds?.includes("o_sibling") === true,
      metaDirForReview: (taskId: string, outboxId: string) => `/tmp/reviews/${taskId}/.cimedic/${outboxId}`,
      hasLifecycleStart: () => false,
    } as unknown as ReviewMetaPort;

    const exec = createRunReviewExecutorForTesting({
      meta,
      verifyReviewTrust: async () => ({ ok: true }),
      copyPreparer: {
        async prepareCopies() {
          snapshotCount += 1;
          return {
            baseDir: "/tmp/base",
            headDir: "/tmp/head",
            changedPaths: [],
            diffSecrets: [],
            headTreeFiles: [],
            testFilesReplacedFromBase: true,
            async dispose() {},
          };
        },
      },
      commandRunner: { async start() { throw new Error("unused"); } },
    });

    const cmd: ClaimedCommand<RunReviewPayload> = {
      outbox_id: "o_rev_r23_06",
      goal_id: "g_r23_06",
      task_id: "t_rev_1",
      kind: "run_review",
      payload: {
        task_id: "t_rev_1",
        base: { kind: "fixture", commit: "a".repeat(40) },
        head: "c".repeat(40),
        mode: "step",
        plan_version: 1,
        target_task_ids: ["t_w_1"],
      },
      attempts: 1,
      claim_token: "tok",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY23",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };

    const ctx = makeCtx(async (taskId: string) => {
      if (taskId === "t_w_1") {
        return {
          task_id: taskId,
          role: "worker" as const,
          scope_globs: ["src/**"],
          has_worker_started: true,
          has_worker_exited: true,
          start_command: { outbox_id: "o_w1", state: "done" as const, error_code: null, spawn_intent_at: new Date().toISOString(), spawn_host: "host-a" },
        };
      }
      // The sibling has ZERO local evidence.
      return null;
    }, () => { spawnIntents += 1; });

    const res = await exec.execute(cmd, ctx);

    expect(res.kind).toBe("retry");
    expect(snapshotCount).toBe(0);
    expect(spawnIntents).toBe(0);
  }, 15_000);
});
