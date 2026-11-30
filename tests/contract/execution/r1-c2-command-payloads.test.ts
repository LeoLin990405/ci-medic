// R1-C2 (Auditor1 #7 / Auditor2 Important #1): Formal C1 command payloads validated with C1 validator().
// Verifies run_review.base={kind,commit}, start_worker without mode resolving from fixture scenario (never silently noop),
// and start_worker.mock_output evidence_pointer parsing ("artifact:<64hex>") before getArtifact(goalId, sha256).
import { describe, expect, it } from "vitest";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import type { ClaimedCommand, ExecContext, GoalSnapshot } from "../../../src/execution/ports/executor-context.js";
import { createRunReviewExecutor } from "../../../src/review/application/run-review-executor.js";
import { validator } from "../../../src/shared-kernel/index.js";

const GOAL_ID = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TASK_ID = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const WORKER_TASK_ID = "t_01ARZ3NDEKTSV4RRFFQ69G5FAW";
const OUTBOX_ID = "o_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const ENQUEUED_EVENT_ID = "e_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const CLAIM_TOKEN = "0123456789abcdef0123456789abcdef";
const BASE_COMMIT = "a".repeat(40);
const HEAD_COMMIT = "b".repeat(40);
const MOCK_SHA = "c".repeat(64);

function makeGoal(): GoalSnapshot {
  return {
    goal_id: GOAL_ID,
    target: {
      kind: "local-fixture",
      origin: "fixture",
      fixture: "shop",
      scenario: "off-by-one",
      base_commit: BASE_COMMIT,
      allowed_scope: ["src/**"],
      manifest_sha256: "f".repeat(64),
    },
    acceptance: { command_id: "test", argv_sha256: "e".repeat(64) },
    limits_snapshot: { worker_timeout_ms: 600_000 },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };
}

function makeCtx(requestedShas: string[]): ExecContext {
  return {
    holder: "disp-1",
    host_id: "host-a",
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() {
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() { return { ok: true }; },
    async appendProgress() {},
    onWake() { return () => {}; },
    async pause() {},
    async nowMs() { return Date.parse("2026-11-28T00:00:01.000Z"); },
    async getGoalSnapshot() { return makeGoal(); },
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
      async putArtifact(_g, _k, bytes) {
        return { sha256: "1".repeat(64), bytes: bytes.byteLength, duplicate: false };
      },
      async getArtifact(_g, sha256) {
        requestedShas.push(sha256);
        if (!/^[0-9a-f]{64}$/.test(sha256)) {
          throw new Error(`getArtifact requires bare 64-hex sha256, got: ${sha256}`);
        }
        return Buffer.from("mock stdout line\n", "utf8");
      },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
}

function makeStartDeps(launchedModes: string[], extra: Record<string, unknown> = {}) {
  return {
    sandbox: {
      async prepare(spec: { taskId: string; outboxId: string }) {
        return {
          workspace: {
            rootDir: `/virtual/${spec.taskId}`,
            treeDir: `/virtual/${spec.taskId}/tree`,
            metaDir: `/virtual/${spec.taskId}/.cimedic/${spec.outboxId}`,
            writeConfinement: "none" as const,
          },
          async dispose() {},
        };
      },
    },
    runner: {
      async start(req: { mode: string }) {
        launchedModes.push(req.mode);
        return {
          handle: {
            pgid: 4242,
            launcherPid: 4200,
            leaderStart: "1764200000000",
            async release() {},
            async stop() {},
            async shortenGrace() {},
            async wait() { return { exitCode: 0, signal: null, groupEmptyConfirmed: true }; },
          },
          async dispose() {},
        };
      },
    },
    vcs: {
      async initIntegrationRepo() {},
      async exportTree() {},
      async computeTreeHash() { return "a".repeat(40); },
      async listTree() { return []; },
      async hashFileNoWrite() { return "0".repeat(40); },
      async commitSnapshot() { return { resultCommit: BASE_COMMIT, diffText: "", files: [] }; },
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
      writeReadOnlyMockOutput() { return "/virtual/mock_output.txt"; },
      createTranslator() {
        return {
          push() { return { lines: [], limitExceeded: false }; },
          finish() { return { lines: [], streamBytes: new Uint8Array(0), totalLines: 0, limitExceeded: false }; },
        };
      },
      async evaluateSnapshot() { return { scopeOk: true, outOfScope: [], entries: [] }; },
      integrationRepoDirForGoal(g: string) { return `/virtual/repos/${g}.git`; },
      metaDirForTask(t: string, o: string) { return `/virtual/${t}/.cimedic/${o}`; },
    },
    verifyTrust: async () => ({ ok: true as const }),
    ...extra,
  };
}

describe("R1-C2: Formal C1 command payloads (Auditor1 #7 / Auditor2 Important #1)", () => {
  it("accepts schema-valid start_worker payload without mode, resolves mode via fixture resolver, and parses artifact:<sha256> mock_output pointer", async () => {
    const payload = {
      task_id: TASK_ID,
      attempt: 1,
      executor: "mock" as const,
      sandbox: "worktree" as const,
      workspace_ref: `ws/${TASK_ID}`,
      base: { kind: "fixture" as const, commit: BASE_COMMIT },
      objective: "Fix off-by-one bug",
      scope_globs: ["src/**"],
      acceptance: { command_id: "test", argv_sha256: "e".repeat(64) },
      evidence: [],
      mock_output: `artifact:${MOCK_SHA}`,
    };
    const check = validator("commands/start_worker.v1.schema.json")(payload);
    expect(check.ok).toBe(true);

    const requestedShas: string[] = [];
    const launchedModes: string[] = [];
    const exec = createStartWorkerExecutor(
      makeStartDeps(launchedModes, {
        resolveMockMode: async () => "edit_tests",
      }),
    );

    const cmd: ClaimedCommand<typeof payload> = {
      outbox_id: OUTBOX_ID,
      goal_id: GOAL_ID,
      task_id: TASK_ID,
      kind: "start_worker",
      payload,
      attempts: 1,
      claim_token: CLAIM_TOKEN,
      claimed_at: "2026-11-28T00:00:00.000Z",
      enqueued_event_id: ENQUEUED_EVENT_ID,
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };

    const res = await exec.execute(cmd, makeCtx(requestedShas));
    expect(res.kind).toBe("complete");
    expect(requestedShas).toEqual([MOCK_SHA]);
    expect(launchedModes).toEqual(["edit_tests"]);
  });

  it("fails closed (dead executor_failed) instead of silently defaulting to noop when formal start_worker omits mode and no fixture mode resolves", async () => {
    const payload = {
      task_id: TASK_ID,
      attempt: 1,
      executor: "mock" as const,
      sandbox: "worktree" as const,
      workspace_ref: `ws/${TASK_ID}`,
      base: { kind: "fixture" as const, commit: BASE_COMMIT },
      objective: "Fix bug",
      scope_globs: ["src/**"],
      acceptance: { command_id: "test", argv_sha256: "e".repeat(64) },
      evidence: [],
      mock_output: null,
    };
    const launchedModes: string[] = [];
    const exec = createStartWorkerExecutor(makeStartDeps(launchedModes));
    const res = await exec.execute(
      {
        outbox_id: OUTBOX_ID,
        goal_id: GOAL_ID,
        task_id: TASK_ID,
        kind: "start_worker",
        payload,
        attempts: 1,
        claim_token: CLAIM_TOKEN,
        claimed_at: "2026-11-28T00:00:00.000Z",
        enqueued_event_id: ENQUEUED_EVENT_ID,
        goal_kill_requested: false,
        goal_terminal: false,
        spawn_intent_at: null,
        spawn_host: null,
      },
      makeCtx([]),
    );
    expect(res.kind).toBe("dead");
    if (res.kind === "dead") {
      expect(res.error_code).toBe("executor_failed");
    }
    expect(launchedModes).toHaveLength(0);
  });

  it("rejects malformed mock_output pointer (non-artifact pointer) with dead(executor_failed)", async () => {
    const launchedModes: string[] = [];
    const requestedShas: string[] = [];
    const exec = createStartWorkerExecutor(
      makeStartDeps(launchedModes, { resolveMockMode: async () => "noop" }),
    );
    const res = await exec.execute(
      {
        outbox_id: OUTBOX_ID,
        goal_id: GOAL_ID,
        task_id: TASK_ID,
        kind: "start_worker",
        payload: {
          base: { kind: "fixture", commit: BASE_COMMIT },
          scope_globs: ["src/**"],
          mock_output: MOCK_SHA, // missing "artifact:" prefix!
        },
        attempts: 1,
        claim_token: CLAIM_TOKEN,
        claimed_at: "2026-11-28T00:00:00.000Z",
        enqueued_event_id: ENQUEUED_EVENT_ID,
        goal_kill_requested: false,
        goal_terminal: false,
        spawn_intent_at: null,
        spawn_host: null,
      },
      makeCtx(requestedShas),
    );
    expect(res.kind).toBe("dead");
    if (res.kind === "dead") {
      expect(res.error_code).toBe("executor_failed");
    }
    expect(requestedShas).toHaveLength(0);
  });

  it("accepts schema-valid run_review payload where base is { kind, commit } object and extracts base.commit string for trust & git export", async () => {
    const payload = {
      task_id: TASK_ID,
      mode: "step" as const,
      target_task_ids: [WORKER_TASK_ID],
      plan_version: 1,
      base: { kind: "fixture" as const, commit: BASE_COMMIT },
      head: HEAD_COMMIT,
      diff_artifacts: [`artifact:${MOCK_SHA}`],
      scope_globs: ["src/**"],
      acceptance: { command_id: "test", argv_sha256: "e".repeat(64) },
    };
    const check = validator("commands/run_review.v1.schema.json")(payload);
    expect(check.ok).toBe(true);

    const seenBaseCommits: unknown[] = [];
    const revExec = createRunReviewExecutor({
      copyPreparer: {
        async prepareCopies(params) {
          seenBaseCommits.push(params.baseCommit);
          return {
            baseDir: "/virtual/b",
            headDir: "/virtual/h",
            changedPaths: ["package.json"], // reject statically so no dynamic run needed
            diffSecrets: [],
            headTreeFiles: [],
            testFilesReplacedFromBase: true,
            async dispose() {},
          };
        },
      },
      commandRunner: { async start() { throw new Error("unused"); } },
      meta: {
        writeReleaseAuth() {},
        hasReleaseAuth() { return false; },
        hasLifecycleStart() { return false; },
        async stopReviewGroupB() { return { confirmedGone: true }; },
        metaDirForReview() { return "/virtual/rev"; },
      },
      verifyReviewTrust: async (_goal, baseCommit) => {
        seenBaseCommits.push(baseCommit);
        return { ok: true };
      },
    });

    const res = await revExec.execute(
      {
        outbox_id: OUTBOX_ID,
        goal_id: GOAL_ID,
        task_id: TASK_ID,
        kind: "run_review",
        payload: payload as unknown as Parameters<typeof revExec.execute>[0]["payload"],
        attempts: 1,
        claim_token: CLAIM_TOKEN,
        claimed_at: "2026-11-28T00:00:00.000Z",
        enqueued_event_id: ENQUEUED_EVENT_ID,
        goal_kill_requested: false,
        goal_terminal: false,
        spawn_intent_at: null,
        spawn_host: null,
      },
      makeCtx([]),
    );
    expect(res.kind).toBe("complete");
    expect(seenBaseCommits).toEqual([BASE_COMMIT, BASE_COMMIT]);
  });
});
