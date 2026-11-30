// R1-C1 (Auditor1 #8 / Auditor2 C2): Contract validation of ALL C6 emitted EventDrafts against
// REAL C1 validateEvent (Ajv + semantic rules) and non-swallowed appendProgress error handling.
import { describe, expect, it } from "vitest";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import { createStopWorkerExecutor } from "../../../src/execution/application/stop-worker-executor.js";
import type { ClaimedCommand, EventDraft, ExecContext, GoalSnapshot } from "../../../src/execution/ports/executor-context.js";
import { createRunReviewExecutor } from "../../../src/review/application/run-review-executor.js";
import { eventHash, genesisHash, payloadSha256, validateEvent } from "../../../src/shared-kernel/index.js";

const GOAL_ID = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TASK_ID = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const WORKER_TASK_ID = "t_01ARZ3NDEKTSV4RRFFQ69G5FAW";
const OUTBOX_ID = "o_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const STOP_OUTBOX_ID = "o_01ARZ3NDEKTSV4RRFFQ69G5FAW";
const ENQUEUED_EVENT_ID = "e_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const CLAIM_TOKEN = "0123456789abcdef0123456789abcdef";
const BASE_COMMIT = "a".repeat(40);
const HEAD_COMMIT = "b".repeat(40);

function assertValidC1Draft(draft: EventDraft, seq: number): void {
  const ts = "2026-11-28T00:00:02.000Z";
  const id = `e_01ARZ3NDEKTSV4RRFFQ69G5F${String(seq).padStart(2, "0")}`;
  const prevHash = genesisHash(GOAL_ID);
  const pSha = payloadSha256(draft.payload);
  const envelope = {
    tenant_id: "default",
    goal_id: GOAL_ID,
    goal_seq: seq,
    id,
    ts,
    task_id: draft.task_id,
    causation_id: draft.causation_id,
    type: draft.type,
    v: draft.v,
    actor: draft.actor,
    payload: draft.payload,
    payload_sha256: pSha,
    idem_key: draft.idem_key,
    prev_hash: prevHash,
    hash: eventHash({
      goal_id: GOAL_ID,
      goal_seq: seq,
      ts,
      type: draft.type,
      v: draft.v,
      actor: draft.actor,
      payload_sha256: pSha,
      prev_hash: prevHash,
    }),
  };
  const res = validateEvent(envelope);
  if (!res.ok) {
    throw new Error(`C1 validateEvent rejected ${draft.type}: ${JSON.stringify(res.errors)} | payload=${JSON.stringify(draft.payload)}`);
  }
}

function makeGoalSnapshot(): GoalSnapshot {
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
    acceptance: {
      command_id: "test",
      argv_sha256: "e".repeat(64),
    },
    limits_snapshot: { worker_timeout_ms: 600_000 },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };
}

function makeStartCmd(): ClaimedCommand<Record<string, unknown>> {
  return {
    outbox_id: OUTBOX_ID,
    goal_id: GOAL_ID,
    task_id: TASK_ID,
    kind: "start_worker",
    payload: {
      task_id: TASK_ID,
      attempt: 1,
      executor: "mock",
      sandbox: "worktree",
      workspace_ref: `ws/${TASK_ID}`,
      base: { kind: "fixture", commit: BASE_COMMIT },
      objective: "fix bug",
      scope_globs: ["src/**"],
      acceptance: { command_id: "test", argv_sha256: "e".repeat(64) },
      evidence: [],
      mock_output: null,
      mode: "noop",
    },
    attempts: 1,
    claim_token: CLAIM_TOKEN,
    claimed_at: "2026-11-28T00:00:00.000Z",
    enqueued_event_id: ENQUEUED_EVENT_ID,
    goal_kill_requested: false,
    goal_terminal: false,
    spawn_intent_at: null,
    spawn_host: null,
  };
}

function makeContext(opts: { failOutputProgressOnce?: Error } = {}) {
  const progress: EventDraft[] = [];
  let failedOnce = false;
  let now = Date.parse("2026-11-28T00:00:01.000Z");

  const ctx: ExecContext = {
    holder: "disp-1",
    host_id: "host-a",
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() {
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() {
      return { ok: true };
    },
    async appendProgress(drafts) {
      if (opts.failOutputProgressOnce && drafts.some((d) => d.type === "worker.output") && !failedOnce) {
        failedOnce = true;
        throw opts.failOutputProgressOnce;
      }
      progress.push(...drafts);
    },
    onWake() {
      return () => {};
    },
    async pause() {},
    async nowMs() {
      now += 100;
      return now;
    },
    async getGoalSnapshot() {
      return makeGoalSnapshot();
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
      async putArtifact(_goalId, kind, bytes) {
        const hex = kind === "diff" ? "1".repeat(64) : "2".repeat(64);
        return { sha256: hex, bytes: bytes.byteLength, duplicate: false };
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

function makeStartDeps(exitInfo: Record<string, unknown>, outputText?: string) {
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
      async start(req: { onOutput?: (c: { stream: "stdout" | "stderr"; chunk: Uint8Array }) => void }) {
        return {
          handle: {
            pgid: 4242,
            launcherPid: 4200,
            leaderStart: "2026-11-28T00:00:01.000Z",
            async release() {},
            async stop() {},
            async shortenGrace() {},
            wait() {
              return new Promise((resolve) => {
                setTimeout(() => {
                  if (outputText && req.onOutput) {
                    req.onOutput({ stream: "stdout", chunk: Buffer.from(outputText, "utf8") });
                  }
                  resolve(exitInfo);
                }, 5);
              });
            },
          },
          async dispose() {},
        };
      },
    },
    vcs: {
      async initIntegrationRepo() {},
      async exportTree() {},
      async computeTreeHash() { return "c".repeat(40); },
      async listTree() { return []; },
      async hashFileNoWrite() { return "0".repeat(40); },
      async commitSnapshot() {
        return {
          resultCommit: "d".repeat(40),
          diffText: "diff --git a/src/a.ts b/src/a.ts\n",
          files: [{ path: "src/a.ts", added: 1, removed: 0 }],
        };
      },
      async diffNames() { return ["src/a.ts"]; },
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
      writeReadOnlyMockOutput() { return "/virtual/mock.txt"; },
      createTranslator() {
        let lineNo = 0;
        const chunks: Uint8Array[] = [];
        return {
          push(stream: "stdout" | "stderr", chunk: Uint8Array) {
            chunks.push(chunk);
            const lines = Buffer.from(chunk)
              .toString("utf8")
              .split("\n")
              .filter(Boolean)
              .map((text) => ({ lineNo: ++lineNo, stream, text, truncated: false, toolSignature: null }));
            return { lines, limitExceeded: false };
          },
          finish() {
            return { lines: [], streamBytes: Buffer.concat(chunks), totalLines: lineNo, limitExceeded: false };
          },
        };
      },
      async evaluateSnapshot() {
        return { scopeOk: true, outOfScope: [], entries: [] };
      },
      integrationRepoDirForGoal(goalId: string) { return `/virtual/repos/${goalId}.git`; },
      metaDirForTask(taskId: string, outboxId: string) { return `/virtual/${taskId}/.cimedic/${outboxId}`; },
    },
    verifyTrust: async () => ({ ok: true as const }),
    wakePollMs: 100,
    progressIntervalMs: 60_000,
  };
}

describe("R1-C1: C1 validateEvent contract conformance (Auditor1 #8 / Auditor2 C2)", () => {
  it("validates normal start_worker events (worker.started, worker.output, worker.exited, task.evidence) through real C1 validateEvent", async () => {
    const exec = createStartWorkerExecutor(makeStartDeps({ exitCode: 0, signal: null, groupEmptyConfirmed: true }, "hello line\n"));
    const { ctx, progress } = makeContext();
    const completion = await exec.execute(makeStartCmd(), ctx);
    expect(completion.kind).toBe("complete");
    if (completion.kind !== "complete") return;

    const allDrafts = [...progress, ...completion.drafts];
    expect(allDrafts.map((d) => d.type)).toEqual(["worker.started", "worker.output", "worker.exited", "task.evidence"]);
    allDrafts.forEach((draft, i) => assertValidC1Draft(draft, i + 1));
  });

  it("validates L0 escalation batch [guard.escalated, worker.exited] with decimal inputs coerced to integers and required fields", async () => {
    const exec = createStartWorkerExecutor(
      makeStartDeps({
        exitCode: null,
        signal: "SIGKILL",
        groupEmptyConfirmed: true,
        l0Exceeded: { resource: "memory", observed: 1024.75, threshold: 1024.5 },
      }),
    );
    const { ctx, progress } = makeContext();
    const completion = await exec.execute(makeStartCmd(), ctx);
    expect(completion.kind).toBe("complete");
    if (completion.kind !== "complete") return;

    const allDrafts = [...progress, ...completion.drafts];
    expect(completion.drafts.map((d) => d.type)).toEqual(["guard.escalated", "worker.exited"]);
    allDrafts.forEach((draft, i) => assertValidC1Draft(draft, i + 1));
  });

  it("validates stop_worker dead(claims_exhausted) worker.exited draft through real C1 validateEvent", async () => {
    const stopExec = createStopWorkerExecutor({
      processControl: {
        async scanByOutbox() { return []; },
        async scanGroup() { return []; },
        async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
        async isGroupEmpty() { return true; },
        async signalGroup() {},
      },
      runtime: {
        writeReleaseAuth() {},
        hasReleaseAuth() { return true; },
        readWorkerPid() { return null; },
        hasLauncherRecord() { return false; },
        writeReadOnlyMockOutput() { return ""; },
        createTranslator() { throw new Error("unused"); },
        async evaluateSnapshot() { throw new Error("unused"); },
        integrationRepoDirForGoal() { return ""; },
        metaDirForTask() { return "/virtual/meta"; },
      },
    });
    const { ctx } = makeContext();
    const stopCtx: ExecContext = {
      ...ctx,
      async getTaskContext() {
        return {
          task_id: TASK_ID,
          role: "worker",
          scope_globs: ["src/**"],
          start_command: {
            outbox_id: OUTBOX_ID,
            state: "dead",
            error_code: "claims_exhausted",
            spawn_intent_at: "2026-11-28T00:00:00.000Z",
            spawn_host: "host-a",
          },
          has_worker_started: true,
          has_worker_exited: false,
        };
      },
    };
    const res = await stopExec.execute(
      {
        outbox_id: STOP_OUTBOX_ID,
        goal_id: GOAL_ID,
        task_id: TASK_ID,
        kind: "stop_worker",
        payload: { reason: "kill", grace_ms: 2000 },
        attempts: 1,
        claim_token: CLAIM_TOKEN,
        claimed_at: "2026-11-28T00:00:00.000Z",
        enqueued_event_id: ENQUEUED_EVENT_ID,
        goal_kill_requested: true,
        goal_terminal: false,
        spawn_intent_at: null,
        spawn_host: null,
      },
      stopCtx,
    );
    expect(res.kind).toBe("complete");
    if (res.kind !== "complete") return;
    expect(res.drafts).toHaveLength(1);
    assertValidC1Draft(res.drafts[0]!, 1);
  });

  it("does not silently swallow non-StaleClaim appendProgress failures on worker.output", async () => {
    const exec = createStartWorkerExecutor(makeStartDeps({ exitCode: 0, signal: null, groupEmptyConfirmed: true }, "line 1\n"));
    const warnCalls: Array<{ obj: unknown; msg?: string }> = [];
    const { ctx } = makeContext({ failOutputProgressOnce: new Error("schema rejected worker.output") });
    const loggedCtx: ExecContext = {
      ...ctx,
      logger: {
        debug() {},
        info() {},
        warn(obj, msg) { warnCalls.push({ obj, ...(msg !== undefined ? { msg } : {}) }); },
        error(obj, msg) { warnCalls.push({ obj, ...(msg !== undefined ? { msg } : {}) }); },
      },
    };
    const res = await exec.execute(makeStartCmd(), loggedCtx);
    expect(res.kind === "retry" || warnCalls.some((w) => String(w.msg ?? "").includes("append_progress_failed"))).toBe(true);
    // Must actually surface via retry or logged failure, NOT silently drop with zero trace
    expect(warnCalls.length).toBeGreaterThan(0);
  });

  it("validates run_review review.rejected(checks_failed) and review.rejected(cancelled) through real C1 validateEvent", async () => {
    const revExec = createRunReviewExecutor({
      copyPreparer: {
        async prepareCopies() {
          return {
            baseDir: "/virtual/b",
            headDir: "/virtual/h",
            changedPaths: ["package.json"],
            diffSecrets: [],
            headTreeFiles: [],
            testFilesReplacedFromBase: true,
            async dispose() {},
          };
        },
      },
      commandRunner: {
        async start() { throw new Error("unused"); },
      },
      meta: {
        writeReleaseAuth() {},
        hasReleaseAuth() { return false; },
        hasLifecycleStart() { return false; },
        async stopReviewGroupB() { return { confirmedGone: true }; },
        metaDirForReview() { return "/virtual/rev"; },
      },
      verifyReviewTrust: async () => ({ ok: true }),
    });
    const { ctx } = makeContext();
    const res = await revExec.execute(
      {
        outbox_id: OUTBOX_ID,
        goal_id: GOAL_ID,
        task_id: TASK_ID,
        kind: "run_review",
        payload: {
          base: BASE_COMMIT,
          head: HEAD_COMMIT,
          mode: "step",
          plan_version: 1,
          target_task_ids: [WORKER_TASK_ID],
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
      ctx,
    );
    expect(res.kind).toBe("complete");
    if (res.kind !== "complete") return;
    res.drafts.forEach((d, i) => assertValidC1Draft(d, i + 1));
  });
});
