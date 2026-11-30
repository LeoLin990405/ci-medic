// R19-03 / R19b (Auditor 2 #2 + Auditor 1/2 Important / C6-REV-08a, C6-REV-08c, R45b, C6-SBX-02a[j]):
// Phase-separated review custody (base at top-level metaDir + head under `.phase-head` / `${outboxId}__head`)
// without migrating shared `metaDirForReview` consumers; plus accurate snapshot admission release-flag semantics.
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendLifecycleEvent } from "../../../src/execution/adapters/lifecycle/recorder.js";
import { registerSupervisorCustodyKey } from "../../../src/execution/adapters/process/custody-key-registry.js";
import { writeHostRunState } from "../../../src/execution/adapters/process/host-run-state.js";
import {
  checkGoalHasNoActiveProcesses,
  createFsExecutionRuntime,
  createStopWorkerExecutor,
  reviewHeadCustodyOutboxId,
  reviewHeadMetaDir,
  type ClaimedCommand,
  type ExecContext,
  type PriorTrace,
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

function seedAuthenticatedDrainedLedger(
  dataDir: string,
  metaDir: string,
  outboxId: string,
  rootPid = 44500,
): void {
  fs.mkdirSync(metaDir, { recursive: true });
  const keyHex = "cd".repeat(32);
  registerSupervisorCustodyKey(outboxId, keyHex, dataDir, { persistToDisk: false });
  const sign = (payload: string): string =>
    createHmac("sha256", Buffer.from(keyHex, "hex")).update(payload).digest("hex");
  const leaderStart = "1764333000.123456";
  fs.writeFileSync(
    path.join(metaDir, "descendants.jsonl"),
    [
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
    ].join("\n") + "\n",
    "utf8",
  );
}

function seedUndrainedLedger(dataDir: string, metaDir: string, outboxId: string, rootPid = 44510): void {
  fs.mkdirSync(metaDir, { recursive: true });
  const keyHex = "de".repeat(32);
  registerSupervisorCustodyKey(outboxId, keyHex, dataDir, { persistToDisk: false });
  const sign = (payload: string): string =>
    createHmac("sha256", Buffer.from(keyHex, "hex")).update(payload).digest("hex");
  const leaderStart = "1764333001.123456";
  fs.writeFileSync(
    path.join(metaDir, "descendants.jsonl"),
    `${JSON.stringify({
      kind: "init",
      root_pid: rootPid,
      leader_start: leaderStart,
      hmac: sign(`${outboxId}:init:${rootPid}:${leaderStart}`),
    })}\n`,
    "utf8",
  );
  runtimeWriteReleaseAuth(metaDir);
}

function runtimeWriteReleaseAuth(metaDir: string): void {
  fs.writeFileSync(
    path.join(metaDir, "release_authorized"),
    JSON.stringify({ base: new Date().toISOString() }) + "\n",
    "utf8",
  );
}

function makeReviewCtx(taskId: string, pause?: (point: string) => Promise<void>): ExecContext {
  return {
    holder: "disp-r19-03",
    host_id: "host-a",
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() {
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() { return { ok: true }; },
    async appendProgress() {},
    onWake() { return () => {}; },
    async pause(point: string) {
      await pause?.(point);
    },
    async nowMs() { return Date.now(); },
    async getGoalSnapshot() {
      return {
        goal_id: "g_r19_03",
        target: { allowed_scope: ["src/**"] },
        state: "running",
      };
    },
    async getTaskContext(tid: string) {
      return {
        task_id: tid,
        role: "reviewer",
        scope_globs: ["src/**"],
        has_worker_started: false,
        has_review_started: false,
        has_worker_exited: false,
        has_review_result: false,
        start_command: null,
      };
    },
  };
}

afterEach(async () => {
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R19-03: phase-separated review custody (base vs head) and accurate snapshot admission release flag", () => {
  it("never-started target command does NOT block snapshot admission while started commands missing ledgers still fail closed (A1/A2 Imp)", async () => {
    const root = makeTempDir("cimedic-r19-03-admission-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r19_03_admission";
    const workerTaskId = "t_r19_03_adm_w";
    const neverStartedOutbox = "o_r19_03_never_started";
    const startedOutbox = "o_r19_03_started";
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
    const pc = makeEmptyPc();

    const admittedWithoutStartEvidence = await checkGoalHasNoActiveProcesses({
      dataDir,
      goalId,
      excludeOutboxId: "o_r19_03_next_review",
      taskIds: [workerTaskId],
      outboxIds: [neverStartedOutbox],
      processControl: pc,
    });
    expect(admittedWithoutStartEvidence).toBe(true);

    const blockedWithStartEvidence = await checkGoalHasNoActiveProcesses({
      dataDir,
      goalId,
      excludeOutboxId: "o_r19_03_next_review",
      taskIds: [workerTaskId],
      outboxIds: [startedOutbox],
      startedOutboxIds: [startedOutbox],
      processControl: pc,
    });
    expect(blockedWithStartEvidence).toBe(false);

    const workerMetaDir = runtime.metaDirForTask(workerTaskId, startedOutbox);
    seedAuthenticatedDrainedLedger(dataDir, workerMetaDir, startedOutbox, 44500);
    const admittedWithDrainedLedger = await checkGoalHasNoActiveProcesses({
      dataDir,
      goalId,
      excludeOutboxId: "o_r19_03_next_review",
      taskIds: [workerTaskId],
      outboxIds: [startedOutbox],
      startedOutboxIds: [startedOutbox],
      processControl: pc,
    });
    expect(admittedWithDrainedLedger).toBe(true);
  }, 30_000);

  it("stopReviewGroupB requires BOTH base and head phases drained when only one phase ledger is incomplete (A2 #2)", async () => {
    const root = makeTempDir("cimedic-r19b-dualstop-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r19b_dual";
    const taskId = "t_r19b_dual";
    const outboxId = "o_r19b_dual";
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
    const pc = makeEmptyPc();
    const metaDir = runtime.metaDirForReview!(taskId, outboxId);
    const headMetaDir = reviewHeadMetaDir(metaDir);
    const headOutboxId = reviewHeadCustodyOutboxId(outboxId);
    seedAuthenticatedDrainedLedger(dataDir, metaDir, outboxId, 44801);
    seedUndrainedLedger(dataDir, headMetaDir, headOutboxId, 44802);
    const meta = createFsReviewMetaPort({
      dataDir,
      processControl: pc,
      authoritativeTaskStarts: async () => ({ status: "ok" as const, starts: [] }),
    });
    const stop = await meta.stopReviewGroupB({
      metaDir,
      outboxId,
      isKill: true,
      goalId,
      taskId,
      hasStartedEvent: true,
    });
    expect(stop.confirmedGone).toBe(false);
  });

  it("checkGoalHasNoActiveProcesses fails when head phase ledger undrained while base is drained (A2 #2)", async () => {
    const root = makeTempDir("cimedic-r19b-adm-head-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r19b_adm";
    const reviewTaskId = "t_r19b_adm";
    const outboxId = "o_r19b_adm";
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
    const pc = makeEmptyPc();
    const metaDir = runtime.metaDirForReview!(reviewTaskId, outboxId);
    seedAuthenticatedDrainedLedger(dataDir, metaDir, outboxId, 44810);
    seedUndrainedLedger(dataDir, reviewHeadMetaDir(metaDir), reviewHeadCustodyOutboxId(outboxId), 44811);
    const ok = await checkGoalHasNoActiveProcesses({
      dataDir,
      goalId,
      excludeOutboxId: "o_other",
      taskIds: [reviewTaskId],
      outboxIds: [outboxId],
      startedOutboxIds: [outboxId],
      processControl: pc,
    });
    expect(ok).toBe(false);
  });

  it("stop_worker(reviewer) fails closed when head phase custody is undrained (A2 #2)", async () => {
    const root = makeTempDir("cimedic-r19b-stopworker-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r19b_sw";
    const taskId = "t_r19b_sw";
    const outboxId = "o_r19b_sw";
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
    const pc = makeEmptyPc();
    const metaDir = runtime.metaDirForReview!(taskId, outboxId);
    seedAuthenticatedDrainedLedger(dataDir, metaDir, outboxId, 44820);
    seedUndrainedLedger(dataDir, reviewHeadMetaDir(metaDir), reviewHeadCustodyOutboxId(outboxId), 44821);
    const stopExec = createStopWorkerExecutor({ processControl: pc, runtime });
    const res = await stopExec.execute(
      {
        outbox_id: "o_sw",
        goal_id: goalId,
        task_id: taskId,
        kind: "stop_worker",
        payload: { reason: "kill", grace_ms: 0 },
        attempts: 1,
        claim_token: "tok",
        claimed_at: new Date().toISOString(),
        enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY99",
        goal_kill_requested: true,
        goal_terminal: false,
        spawn_intent_at: null,
        spawn_host: null,
      },
      {
        ...makeReviewCtx(taskId),
        async getTaskContext() {
          return {
            task_id: taskId,
            role: "reviewer" as const,
            scope_globs: ["src/**"],
            has_worker_started: true,
            has_review_started: true,
            has_worker_exited: false,
            has_review_result: false,
            start_command: {
              outbox_id: outboxId,
              spawn_host: "host-a",
              spawn_intent_at: new Date().toISOString(),
              state: "running",
            },
          };
        },
      },
    );
    expect(res.kind).toBe("dead");
  });

  it("run_review.recover fails closed when head phase host-run-state exists with undrained ledger (A2 #2)", async () => {
    const root = makeTempDir("cimedic-r19b-recover-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r19b_rec";
    const taskId = "t_r19b_rec";
    const outboxId = "o_r19b_rec";
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
    const pc = makeEmptyPc();
    const metaDir = runtime.metaDirForReview!(taskId, outboxId);
    const headMetaDir = reviewHeadMetaDir(metaDir);
    const headOutboxId = reviewHeadCustodyOutboxId(outboxId);
    seedAuthenticatedDrainedLedger(dataDir, metaDir, outboxId, 44830);
    seedUndrainedLedger(dataDir, headMetaDir, headOutboxId, 44831);
    writeHostRunState(dataDir, {
      v: 1,
      outbox_id: headOutboxId,
      goal_id: goalId,
      task_id: taskId,
      role: "review",
      meta_dir: headMetaDir,
      write_confinement: "none",
      key_source: "memory",
      trust_disk_ledger: false,
      custody_required: true,
      released: false,
      leader_pid: 44831,
    });
    const reviewMeta = createFsReviewMetaPort({
      dataDir,
      processControl: pc,
      authoritativeTaskStarts: async () => ({ status: "ok" as const, starts: [] }),
    });
    const exec = createRunReviewExecutorForTesting({
      meta: reviewMeta,
      verifyReviewTrust: async () => ({ ok: true }),
      copyPreparer: {
        async prepareCopies() {
          return {
            baseDir: path.join(root, "base"),
            headDir: path.join(root, "head"),
            changedPaths: [],
            diffSecrets: [],
            headTreeFiles: [],
            async dispose() {},
          };
        },
      },
      commandRunner: {
        async start() {
          throw new Error("unused");
        },
      },
    });
    const cmd: ClaimedCommand<RunReviewPayload> = {
      outbox_id: outboxId,
      goal_id: goalId,
      task_id: taskId,
      kind: "run_review",
      payload: {
        base: { kind: "fixture", commit: "a".repeat(40) },
        head: "b".repeat(40),
        mode: "final",
        plan_version: 1,
        target_task_ids: [taskId],
      },
      attempts: 1,
      claim_token: "tok",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY97",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: new Date().toISOString(),
      spawn_host: "host-a",
    };
    const prior: PriorTrace = {
      spawn_intent_at: cmd.spawn_intent_at,
      spawn_host: "host-a",
      events_for_outbox: [{ type: "review.started", v: 1 } as never],
    };
    const recoverRes = await exec.recover(cmd, prior, makeReviewCtx(taskId));
    expect(recoverRes.kind).toBe("retry");
  });

  it("pre-head gate matches execute() stopReviewGroupB(hasStartedEvent:true) when base custody undrained (A2 #2)", async () => {
    const root = makeTempDir("cimedic-r19b-exec-gate-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r19b_gate";
    const taskId = "t_r19b_gate";
    const outboxId = "o_r19b_gate";
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
    const pc = makeEmptyPc();
    const metaDir = runtime.metaDirForReview!(taskId, outboxId);
    const headMetaDir = reviewHeadMetaDir(metaDir);
    seedUndrainedLedger(dataDir, metaDir, outboxId, 44840);
    seedAuthenticatedDrainedLedger(dataDir, headMetaDir, reviewHeadCustodyOutboxId(outboxId), 44841);
    const reviewMeta = createFsReviewMetaPort({
      dataDir,
      processControl: pc,
      authoritativeTaskStarts: async () => ({ status: "ok" as const, starts: [] }),
    });
    const gate = await reviewMeta.stopReviewGroupB({
      metaDir,
      outboxId,
      isKill: false,
      goalId,
      taskId,
      hasStartedEvent: true,
    });
    expect(gate.confirmedGone).toBe(false);
  });

  it("head custody records use `.phase-head` without overwriting base pid snapshot (A2 #2)", async () => {
    const root = makeTempDir("cimedic-r19b-preserve-");
    const dataDir = path.join(root, "data");
    const taskId = "t_r19b_preserve";
    const outboxId = "o_r19b_preserve";
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
    const metaDir = runtime.metaDirForReview!(taskId, outboxId);
    const headMetaDir = reviewHeadMetaDir(metaDir);
    fs.mkdirSync(metaDir, { recursive: true });
    const basePidPayload = JSON.stringify({ goal_id: "g", outbox_id: outboxId, leader_pid: 11111 }) + "\n";
    fs.writeFileSync(path.join(metaDir, "review.pid"), basePidPayload, "utf8");
    fs.mkdirSync(headMetaDir, { recursive: true });
  fs.writeFileSync(
      path.join(headMetaDir, "review.pid"),
      JSON.stringify({ goal_id: "g", outbox_id: reviewHeadCustodyOutboxId(outboxId), leader_pid: 22222 }) + "\n",
      "utf8",
    );
    expect(fs.readFileSync(path.join(metaDir, "review.pid"), "utf8")).toBe(basePidPayload);
    expect(fs.existsSync(path.join(metaDir, ".phase-head", "review.pid"))).toBe(true);
    expect(metaDir).toBe(path.join(dataDir, "reviews", taskId, ".cimedic", outboxId));
  });
});

describe("R19c-01: domain lifecycle outbox_id, head-phase sibling discovery, unauthenticated ledger fail-closed", () => {
  it("checkGoalHasNoActiveProcesses resolves lifecycle __head outbox to `.phase-head` custody (step-2 admission)", async () => {
    const root = makeTempDir("cimedic-r19c-lifecycle-head-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r19c_step2";
    const reviewTaskId = "t_rev_1";
    const domainOutbox = "o_rev_pass";
    const headOutbox = reviewHeadCustodyOutboxId(domainOutbox);
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
    const pc = makeEmptyPc();
    const metaDir = runtime.metaDirForReview!(reviewTaskId, domainOutbox);
    const headMetaDir = reviewHeadMetaDir(metaDir);
    seedAuthenticatedDrainedLedger(dataDir, metaDir, domainOutbox, 44901);
    seedAuthenticatedDrainedLedger(dataDir, headMetaDir, headOutbox, 44902);
    appendLifecycleEvent(dataDir, {
    kind: "notified",
    role: "review",
    goal_id: goalId,
    task_id: reviewTaskId,
    outbox_id: headOutbox,
    pgid: 44902,
    source: "supervisor",
    monotonic_ms: 1,
    wall_ts: new Date().toISOString(),
  });
    const ok = await checkGoalHasNoActiveProcesses({
      dataDir,
      goalId,
      excludeOutboxId: "o_rev_step2",
      taskIds: [reviewTaskId],
      outboxIds: [domainOutbox],
      startedOutboxIds: [domainOutbox],
      processControl: pc,
    });
    expect(ok).toBe(true);
  });

  it("checkGoalHasNoActiveProcesses fails closed on released review sibling with unauthenticated ledger (no bypass)", async () => {
    const root = makeTempDir("cimedic-r19c-unauth-sibling-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r19c_unauth";
    const reviewTaskId = "t_r19c_unauth";
    const domainOutbox = "o_r19c_unauth";
    const headOutbox = reviewHeadCustodyOutboxId(domainOutbox);
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
    const pc = makeEmptyPc();
    const metaDir = runtime.metaDirForReview!(reviewTaskId, domainOutbox);
    const headMetaDir = reviewHeadMetaDir(metaDir);
    fs.mkdirSync(headMetaDir, { recursive: true });
    fs.writeFileSync(
      path.join(headMetaDir, "review.pid"),
      `${JSON.stringify({ goal_id: goalId, outbox_id: headOutbox, leader_pid: 44920, custody_armed: true })}\n`,
      "utf8",
    );
    writeHostRunState(dataDir, {
      v: 1,
      outbox_id: headOutbox,
      goal_id: goalId,
      task_id: reviewTaskId,
      role: "review",
      meta_dir: headMetaDir,
      write_confinement: "none",
      key_source: "memory",
      trust_disk_ledger: false,
      custody_required: true,
      released: true,
      leader_pid: 44920,
    });
    const blocked = await checkGoalHasNoActiveProcesses({
      dataDir,
      goalId,
      excludeOutboxId: "o_next",
      taskIds: [reviewTaskId],
      outboxIds: [domainOutbox],
      startedOutboxIds: [domainOutbox],
      processControl: pc,
    });
    expect(blocked).toBe(false);
  });
});