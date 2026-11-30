// R18-03 (Auditor 1 #3, Auditor 2 #2 / C6-TR-03, C6-TR-08, C6-REV-08, C6-SBX-02a[j], R44b, R47):
// 1. Every positive release signal (`release_authorized`, `worker.started`/`review.started`, `.host-run-state.released`,
//    `lifecycle` notified/start, `pid.custody_armed`) MUST independently trigger `custodyRequired = true` — even when
//    `<metaDir>` still exists with its files wiped or `.host-run-state`/`launcher.json` is absent.
// 2. `trusted-review-runner.ts` (`stopReviewGroupB`) and `run-review-executor.ts` (`recover`) MUST pass BOTH
//    `hasStartedEvent` (`review.started`) AND `hostRunState` (`released`) into `evaluateReleaseEvidence` BEFORE
//    concluding group empty or permitting review rerun.
// 3. `checkGoalHasNoActiveProcesses` MUST enforce full per-outbox `evaluateReleaseEvidence` + `descendants.jsonl`
//    custody proof across the union of `outboxIds` (TaskContext), `.host-run-state`, and `.cimedic/*` dirs BEFORE
//    admitting snapshot creation.
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { registerSupervisorCustodyKey } from "../../../src/execution/adapters/process/custody-key-registry.js";
import { writeHostRunState } from "../../../src/execution/adapters/process/host-run-state.js";
import { checkGoalHasNoActiveProcesses } from "../../../src/execution/adapters/trusted-command-held.js";
import {
  createFsExecutionRuntime,
  createStartWorkerExecutor,
  createStopWorkerExecutor,
  evaluateReleaseEvidence,
  type ClaimedCommand,
  type ExecContext,
  type PriorTrace,
  type StartWorkerPayload,
  type StopWorkerPayload,
} from "../../../src/execution/index.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import type { Vcs } from "../../../src/execution/ports/vcs.js";
import { createFsReviewMetaPort, type RunReviewPayload } from "../../../src/review/index.js";
import { createRunReviewExecutorForTesting } from "../../../src/review/testing.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function makeEmptyPc(): ProcessControl {
  return {
    async scanGroup() { return []; },
    async scanByOutbox() { return []; },
    async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
    async isGroupEmpty() { return true; },
    async signalGroup() {},
    async isPidAlive() { return false; },
    async readProcIdentity() { return null; },
    async readProcStartTime() { return null; },
    async signalPid() {},
  };
}

const dummyVcs: Vcs = {
  async initIntegrationRepo() {},
  async listTree() { return []; },
  async exportTree() {},
  async computeTreeHash() { return "a".repeat(40); },
  async hashFileNoWrite() { return "a".repeat(40); },
  async commitSnapshot(_r, b) { return { resultCommit: b, diffText: "", files: [] }; },
  async diffNames() { return []; },
  async diffText() { return ""; },
  async countObjects() { return 0; },
};

function seedAuthenticatedDrainedLedger(dataDir: string, metaDir: string, outboxId: string, rootPid = 44100): void {
  fs.mkdirSync(metaDir, { recursive: true });
  const keyHex = "ab".repeat(32);
  registerSupervisorCustodyKey(outboxId, keyHex, dataDir, { persistToDisk: false });
  const sign = (payload: string): string =>
    createHmac("sha256", Buffer.from(keyHex, "hex")).update(payload).digest("hex");
  const leaderStart = "1764333000.123456";
  const rows = [
    JSON.stringify({
      kind: "init",
      root_pid: rootPid,
      leader_start: leaderStart,
      hmac: sign(`${outboxId}:init:${rootPid}:${leaderStart}`),
    }),
    JSON.stringify({
      kind: "drained",
      count: 0,
      seq: 0,
      root_pid: rootPid,
      hmac: sign(`${outboxId}:drained:0:0:${rootPid}`),
    }),
  ].join("\n") + "\n";
  fs.writeFileSync(path.join(metaDir, "descendants.jsonl"), rows, "utf8");
}

function makeCtx(taskId: string, outboxId: string, hasWorkerStarted: boolean, overrides?: {
  readonly onBeginSpawn?: () => void;
}): ExecContext {
  return {
    holder: "disp-r18-03",
    host_id: "host-a",
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() {
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() {
      overrides?.onBeginSpawn?.();
      return { ok: true };
    },
    async appendProgress() {},
    onWake() { return () => {}; },
    async pause() {},
    async nowMs() { return Date.now(); },
    async getGoalSnapshot() { throw new Error("unused"); },
    async getTaskContext() {
      return {
        task_id: taskId,
        role: "worker",
        scope_globs: ["src/**"],
        has_worker_started: hasWorkerStarted,
        has_worker_exited: false,
        start_command: {
          outbox_id: outboxId,
          state: "dead",
          error_code: "claims_exhausted",
          spawn_intent_at: new Date(Date.now() - 1000).toISOString(),
          spawn_host: "host-a",
        },
      };
    },
    artifacts: {
      async putArtifact(_g, _k, bytes) {
        return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false };
      },
      async getArtifact() { return new Uint8Array(0); },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R18-03: Every positive release signal independently triggers custody verification across worker, review, and snapshot admission", () => {
  it("keeps recovery and stop unconfirmed when <metaDir> exists with files wiped + committed worker.started or review.started (A1 #3, A2 #2)", async () => {
    // Pure domain rule: hasStartedEvent=true triggers custodyRequired even when metaDirExists=true!
    expect(
      evaluateReleaseEvidence({
        hostRunState: { status: "missing" },
        pidState: { status: "missing" },
        launcherState: { status: "missing" },
        releaseAuthState: { status: "missing" },
        lifecycleReleased: false,
        hasStartedEvent: true,
        metaDirExists: true,
      }).custodyRequired,
    ).toBe(true);

    const root = makeTempDir("cimedic-r18-03-wiped-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r18_03_wiped";
    const workerTaskId = "t_r18_03_worker";
    const workerOutbox = "o_r18_03_worker";
    const reviewTaskId = "t_r18_03_review";
    const reviewOutbox = "o_r18_03_review";
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
    const pc = makeEmptyPc();

    // Intact EMPTY <metaDir> directories (files wiped, zero .host-run-state, zero lifecycle log)
    const workerMetaDir = runtime.metaDirForTask(workerTaskId, workerOutbox);
    const reviewMetaDir = runtime.metaDirForReview!(reviewTaskId, reviewOutbox);
    fs.mkdirSync(workerMetaDir, { recursive: true });
    fs.mkdirSync(reviewMetaDir, { recursive: true });

    // 1. start_worker.recover() with committed worker.started MUST stay retry (0 false confirmation!)
    const startExec = createStartWorkerExecutor({
      vcs: dummyVcs,
      sandbox: { async prepare() { throw new Error("unused"); } },
      runner: { async start() { throw new Error("unused"); } },
      processControl: pc,
      runtime,
      verifyTrust: async () => ({ ok: true }),
    });
    const startCmd: ClaimedCommand<StartWorkerPayload> = {
      outbox_id: workerOutbox,
      goal_id: goalId,
      task_id: workerTaskId,
      kind: "start_worker",
      payload: {
        task_id: workerTaskId,
        base_commit: "a".repeat(40),
        scope_globs: ["src/**"],
        instructions: "wiped metaDir",
      },
      attempts: 2,
      claim_token: "tok_r18_03_w",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY92",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: new Date(Date.now() - 1000).toISOString(),
      spawn_host: "host-a",
    };
    const workerPrior: PriorTrace = {
      spawn_intent_at: startCmd.spawn_intent_at,
      spawn_host: "host-a",
      events_for_outbox: [{ type: "worker.started", payload: { task_id: workerTaskId, outbox_id: workerOutbox } }],
    };
    const recWorker = await startExec.recover(startCmd, workerPrior, makeCtx(workerTaskId, workerOutbox, true));
    expect(recWorker.kind).toBe("retry");

    // 2. stop_worker with has_worker_started=true MUST stay dead{worker_unconfirmed}!
    const stopExec = createStopWorkerExecutor({ processControl: pc, runtime });
    const stopCmd: ClaimedCommand<StopWorkerPayload> = {
      outbox_id: "o_r18_03_stop",
      goal_id: goalId,
      task_id: workerTaskId,
      kind: "stop_worker",
      payload: { reason: "kill", grace_ms: 0 },
      attempts: 1,
      claim_token: "tok_r18_03_stop",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY93",
      goal_kill_requested: true,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };
    const stopRes = await stopExec.execute(stopCmd, makeCtx(workerTaskId, workerOutbox, true));
    expect(stopRes.kind).toBe("dead");
    if (stopRes.kind === "dead") {
      expect(stopRes.error_code).toBe("worker_unconfirmed");
    }

    // 3. run_review.recover() with committed review.started + intact empty reviewMetaDir MUST fail closed (retry, 0 confirmation)!
    const reviewMeta = createFsReviewMetaPort({
      dataDir,
      processControl: pc,
      authoritativeTaskStarts: async () => ({ status: "ok" as const, starts: [] }),
    });
    let copyPrepareCount = 0;
    const reviewExec = createRunReviewExecutorForTesting({
      meta: reviewMeta,
      verifyReviewTrust: async () => ({ ok: true }),
      copyPreparer: {
        async prepareCopies() {
          copyPrepareCount += 1;
          throw new Error("must not prepare copies when group empty unconfirmed");
        },
      },
      commandRunner: { async run() { throw new Error("must not rerun"); } },
    });
    const reviewCmd: ClaimedCommand<RunReviewPayload> = {
      outbox_id: reviewOutbox,
      goal_id: goalId,
      task_id: reviewTaskId,
      kind: "run_review",
      payload: {
        task_id: reviewTaskId,
        base: { kind: "fixture", commit: "a".repeat(40) },
        head: "b".repeat(40),
        mode: "step",
        plan_version: 1,
        target_task_ids: [workerTaskId],
      },
      attempts: 2,
      claim_token: "tok_r18_03_rev",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY94",
      goal_kill_requested: true,
      goal_terminal: false,
      spawn_intent_at: new Date(Date.now() - 1000).toISOString(),
      spawn_host: "host-a",
    };
    const reviewPrior: PriorTrace = {
      spawn_intent_at: reviewCmd.spawn_intent_at,
      spawn_host: "host-a",
      events_for_outbox: [{ type: "review.started", payload: { task_id: reviewTaskId, outbox_id: reviewOutbox } }],
    };
    const recReview = await reviewExec.recover(reviewCmd, reviewPrior, makeCtx(workerTaskId, workerOutbox, false));
    expect(recReview.kind).toBe("retry");
    expect(copyPrepareCount).toBe(0);
  });

  it("treats standalone release_authorized without .host-run-state or launcher.json as unconditionally requiring descendants.jsonl (A1 #3, A2 #2)", async () => {
    expect(
      evaluateReleaseEvidence({
        hostRunState: { status: "missing" },
        pidState: { status: "missing" },
        launcherState: { status: "missing" },
        releaseAuthState: { status: "present" },
        lifecycleReleased: false,
        hasStartedEvent: false,
        metaDirExists: true,
      }).custodyRequired,
    ).toBe(true);

    const root = makeTempDir("cimedic-r18-03-relauth-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r18_03_relauth";
    const workerTaskId = "t_r18_03_ra_w";
    const workerOutbox = "o_r18_03_ra_w";
    const reviewTaskId = "t_r18_03_ra_r";
    const reviewOutbox = "o_r18_03_ra_r";
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
    const pc = makeEmptyPc();

    // Write ONLY standalone release_authorized (zero .host-run-state, zero launcher.json, zero pid, zero descendants.jsonl)
    const workerMetaDir = runtime.metaDirForTask(workerTaskId, workerOutbox);
    const reviewMetaDir = runtime.metaDirForReview!(reviewTaskId, reviewOutbox);
    fs.mkdirSync(workerMetaDir, { recursive: true });
    fs.mkdirSync(reviewMetaDir, { recursive: true });
    runtime.writeReleaseAuth(workerMetaDir, "worker", new Date().toISOString());
    runtime.writeReleaseAuth(reviewMetaDir, "base", new Date().toISOString());

    const startExec = createStartWorkerExecutor({
      vcs: dummyVcs,
      sandbox: { async prepare() { throw new Error("unused"); } },
      runner: { async start() { throw new Error("unused"); } },
      processControl: pc,
      runtime,
      verifyTrust: async () => ({ ok: true }),
    });
    const startCmd: ClaimedCommand<StartWorkerPayload> = {
      outbox_id: workerOutbox,
      goal_id: goalId,
      task_id: workerTaskId,
      kind: "start_worker",
      payload: {
        task_id: workerTaskId,
        base_commit: "a".repeat(40),
        scope_globs: ["src/**"],
        instructions: "standalone release_authorized",
      },
      attempts: 2,
      claim_token: "tok_r18_03_ra",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY95",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: new Date(Date.now() - 1000).toISOString(),
      spawn_host: "host-a",
    };

    const cleanupRes = await startExec.cleanup(startCmd, makeCtx(workerTaskId, workerOutbox, false));
    expect(cleanupRes.confirmed_gone).toBe(false);

    const recoverRes = await startExec.recover(
      startCmd,
      { spawn_intent_at: startCmd.spawn_intent_at, spawn_host: "host-a", events_for_outbox: [] },
      makeCtx(workerTaskId, workerOutbox, false),
    );
    expect(recoverRes.kind).toBe("retry");

    const stopExec = createStopWorkerExecutor({ processControl: pc, runtime });
    const stopRes = await stopExec.execute(
      {
        outbox_id: "o_r18_03_ra_stop",
        goal_id: goalId,
        task_id: workerTaskId,
        kind: "stop_worker",
        payload: { reason: "kill", grace_ms: 0 },
        attempts: 1,
        claim_token: "tok_r18_03_ra_stop",
        claimed_at: new Date().toISOString(),
        enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY96",
        goal_kill_requested: true,
        goal_terminal: false,
        spawn_intent_at: null,
        spawn_host: null,
      },
      makeCtx(workerTaskId, workerOutbox, false),
    );
    expect(stopRes.kind).toBe("dead");

    const reviewMeta = createFsReviewMetaPort({
      dataDir,
      processControl: pc,
      authoritativeTaskStarts: async () => ({ status: "ok" as const, starts: [] }),
    });
    const revStop = await reviewMeta.stopReviewGroupB({
      metaDir: reviewMetaDir,
      outboxId: reviewOutbox,
      isKill: true,
      goalId,
      taskId: reviewTaskId,
    });
    expect(revStop.confirmedGone).toBe(false);
  });

  it("blocks review rerun when host release bit (.host-run-state.released=true) is set even when release_authorized, lifecycle, and review.started are absent (A1 #3, A2 #2)", async () => {
    const root = makeTempDir("cimedic-r18-03-hostbit-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r18_03_hostbit";
    const workerTaskId = "t_r18_03_hb_w";
    const workerOutbox = "o_r18_03_hb_w";
    const reviewTaskId = "t_r18_03_hb_r";
    const reviewOutbox = "o_r18_03_hb_r";
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
    const pc = makeEmptyPc();

    // Review recover() with `.host-run-state/<reviewOutbox>.json` having `released: true` and drained ledger,
    // while `release_authorized`, lifecycle log, and `review.started` are ALL absent -> MUST NOT rerun!
    const reviewMetaDir = runtime.metaDirForReview!(reviewTaskId, reviewOutbox);
    seedAuthenticatedDrainedLedger(dataDir, reviewMetaDir, reviewOutbox, 44200);
    writeHostRunState(dataDir, {
      v: 1,
      outbox_id: reviewOutbox,
      goal_id: goalId,
      task_id: reviewTaskId,
      role: "review",
      meta_dir: reviewMetaDir,
      write_confinement: "none",
      key_source: "memory",
      trust_disk_ledger: false,
      custody_required: true,
      released: true,
      released_at: new Date().toISOString(),
      leader_pid: 44200,
    });

    let beginSpawnCount = 0;
    let rerunRunnerCalls = 0;
    const reviewMeta = createFsReviewMetaPort({
      dataDir,
      processControl: pc,
      authoritativeTaskStarts: async () => ({ status: "ok" as const, starts: [] }),
    });
    const reviewExec = createRunReviewExecutorForTesting({
      meta: reviewMeta,
      verifyReviewTrust: async () => ({ ok: true }),
      copyPreparer: {
        async prepareCopies() {
          return {
            baseDir: path.join(root, "base"),
            headDir: path.join(root, "head"),
            changedPaths: ["src/a.ts"],
            diffSecrets: [],
            headTreeFiles: [{ path: "src/a.ts", content: "export const a = 1;\n" }],
            async dispose() {},
          };
        },
      },
      commandRunner: {
        async run() {
          rerunRunnerCalls += 1;
          return {
            exitCode: 0,
            signal: null,
            stdout: "TAP version 13\nok 1 - test\n1..1\n",
            stderr: "",
            timedOut: false,
            groupEmptyConfirmed: true,
          };
        },
      },
    });
    const reviewCmd: ClaimedCommand<RunReviewPayload> = {
      outbox_id: reviewOutbox,
      goal_id: goalId,
      task_id: reviewTaskId,
      kind: "run_review",
      payload: {
        task_id: reviewTaskId,
        base: { kind: "fixture", commit: "a".repeat(40) },
        head: "b".repeat(40),
        mode: "step",
        plan_version: 1,
        target_task_ids: [workerTaskId],
      },
      attempts: 2,
      claim_token: "tok_r18_03_hb",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY97",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: new Date(Date.now() - 1000).toISOString(),
      spawn_host: "host-a",
    };

    const reviewCtx: ExecContext = {
      ...makeCtx(workerTaskId, workerOutbox, false, {
        onBeginSpawn: () => {
          beginSpawnCount += 1;
        },
      }),
      async getGoalSnapshot() {
        return {
          goal_id: goalId,
          target: {
            kind: "local-fixture",
            origin: "fixture",
            fixture: "shop",
            scenario: "s1",
            base_commit: "a".repeat(40),
            allowed_scope: ["src/**"],
            manifest_sha256: "0".repeat(64),
          },
          acceptance: { command_id: "test", argv_sha256: "1".repeat(64) },
          limits_snapshot: { worker_timeout_ms: 60_000, review_timeout_ms: 60_000, guard_output_bytes_max: 4194304 },
          flags_snapshot: { "worker.real": false, "sandbox.container": false },
          sandbox_kind: "worktree",
          worker_kind: "mock",
        };
      },
      async getTaskContext(tid) {
        return {
          task_id: tid,
          role: "worker",
          scope_globs: ["src/**"],
          has_worker_started: true,
          has_worker_exited: true,
          start_command: null,
        };
      },
    };

    const recRes = await reviewExec.recover(
      reviewCmd,
      { spawn_intent_at: reviewCmd.spawn_intent_at, spawn_host: "host-a", events_for_outbox: [] },
      reviewCtx,
    );
    expect(beginSpawnCount).toBe(0);
    expect(rerunRunnerCalls).toBe(0);
    expect(recRes.kind).toBe("complete");
    if (recRes.kind === "complete") {
      expect(recRes.drafts.map((d) => d.type)).toEqual(["review.rejected"]);
      expect(recRes.drafts[0]?.payload["outcome"]).toBe("checks_failed");
    }
  });

  it("distinguishes command presence from real start evidence in checkGoalHasNoActiveProcesses (A1 #3, A2 #2 / R19-03)", async () => {
    const root = makeTempDir("cimedic-r18-03-admission-");
    const dataDir = path.join(root, "data");
    const workerTaskId = "t_r18_03_adm_w";
    const workerOutbox = "o_r18_03_adm_w";
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
    const pc = makeEmptyPc();

    // R19-03 (A1/A2 Imp): a command that merely EXISTS in TaskContext (never started, no spawn intent,
    // ZERO files on disk) MUST NOT block snapshot admission.
    const admittedWhenNeverStarted = await checkGoalHasNoActiveProcesses({
      dataDir,
      goalId: "g_r18_03_only_outboxids",
      excludeOutboxId: "o_r18_03_next_review",
      taskIds: [workerTaskId],
      outboxIds: [workerOutbox],
      processControl: pc,
    });
    expect(admittedWhenNeverStarted).toBe(true);

    // Genuinely started command with a MISSING descendants.jsonl ledger -> MUST fail closed!
    const blockedWhenStartedMissingLedger = await checkGoalHasNoActiveProcesses({
      dataDir,
      goalId: "g_r18_03_only_outboxids",
      excludeOutboxId: "o_r18_03_next_review",
      taskIds: [workerTaskId],
      outboxIds: [workerOutbox],
      startedOutboxIds: [workerOutbox],
      processControl: pc,
    });
    expect(blockedWhenStartedMissingLedger).toBe(false);

    // Positive control: once workerOutbox has an authenticated drained descendants.jsonl -> returns true!
    const workerMetaDir = runtime.metaDirForTask(workerTaskId, workerOutbox);
    seedAuthenticatedDrainedLedger(dataDir, workerMetaDir, workerOutbox, 44300);
    const cleanWhenDrained = await checkGoalHasNoActiveProcesses({
      dataDir,
      goalId: "g_r18_03_only_outboxids",
      excludeOutboxId: "o_r18_03_next_review",
      taskIds: [workerTaskId],
      outboxIds: [workerOutbox],
      startedOutboxIds: [workerOutbox],
      processControl: pc,
    });
    expect(cleanWhenDrained).toBe(true);
  });
});
