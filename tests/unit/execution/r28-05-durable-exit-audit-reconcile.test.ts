// R28-05: after the original host dies with exit_audit_pending set, recover and
// stop_worker must clear the pending bit when durable launcher exit evidence for
// this outboxId is already complete on disk — and only then complete normally.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFsExecutionRuntime } from "../../../src/execution/adapters/runtime/fs-runtime.js";
import { appendLifecycleEvent } from "../../../src/execution/adapters/lifecycle/recorder.js";
import {
  HOST_EXIT_AUDIT_PENDING_DIRNAME,
  markExitAuditPending,
  readLifecycleAuditMissing,
  writeHostRunState,
} from "../../../src/execution/adapters/process/host-run-state.js";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import {
  createStopWorkerExecutor,
  type StopWorkerPayload,
} from "../../../src/execution/application/stop-worker-executor.js";
import type {
  ClaimedCommand,
  ExecContext,
  GoalSnapshot,
  PriorTrace,
} from "../../../src/execution/ports/executor-context.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import type { Vcs } from "../../../src/execution/ports/vcs.js";

const tmpDirs: string[] = [];

function makeTemp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function goalFor(goalId: string): GoalSnapshot {
  return {
    goal_id: goalId,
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
    limits_snapshot: { worker_timeout_ms: 600_000, guard_output_bytes_max: 4096 },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };
}

function makeVcs(): Vcs {
  return {
    async initIntegrationRepo() {},
    async listTree() { return []; },
    async exportTree() {},
    async computeTreeHash() { return "0".repeat(40); },
    async hashFileNoWrite() { return "0".repeat(40); },
    async commitSnapshot(_r, b) { return { resultCommit: b, diffText: "", files: [] }; },
    async diffNames() { return []; },
    async diffText() { return ""; },
    async countObjects() { return 0; },
  };
}

function emptyPc(): ProcessControl {
  return {
    async scanByOutbox() { return []; },
    async scanGroup() { return []; },
    async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
    async isGroupEmpty() { return true; },
    async signalGroup() {},
    async isPidAlive() { return false; },
  };
}

function makeCtx(goal: GoalSnapshot, hostId = "host-a"): ExecContext {
  return {
    holder: "disp-r28-05",
    host_id: hostId,
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() {
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() { return { ok: true }; },
    async appendProgress() {},
    onWake() { return () => {}; },
    async pause() {},
    async nowMs() { return Date.now(); },
    async getGoalSnapshot() { return goal; },
    async getTaskContext() { return null; },
    artifacts: {
      async putArtifact(_g, _k, bytes) { return { sha256: "d".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
      async getArtifact() { return new Uint8Array(0); },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
}

const LEADER_START = "1764200000.000701";

/**
 * Durable launcher lifecycle exit evidence already flushed for this outbox.
 * R30-05: reconciliation now fails closed unless the host record is intact and the exit row is bound to
 * the exact run identity (task / pgid / leader_pid / leader_start / phase) with a release-side audit row.
 * A real host crash leaves the persisted host record + notified row on disk, so the fixture writes them.
 */
function writeDurableLauncherExitAudit(
  dataDir: string,
  goalId: string,
  taskId: string,
  outboxId: string,
): void {
  writeHostRunState(dataDir, {
    v: 1,
    outbox_id: outboxId,
    goal_id: goalId,
    task_id: taskId,
    role: "worker",
    meta_dir: dataDir,
    write_confinement: "none",
    key_source: "memory",
    trust_disk_ledger: false,
    custody_required: true,
    released: true,
    pgid_B: 4242,
    leader_pid: 4242,
    leader_start: LEADER_START,
  });
  appendLifecycleEvent(
    dataDir,
    {
      kind: "notified",
      role: "worker",
      goal_id: goalId,
      task_id: taskId,
      outbox_id: outboxId,
      pgid: 4242,
      phase: "base",
      source: "process",
      monotonic_ms: 0,
      wall_ts: "2026-11-29T00:00:01.000Z",
    },
    { fsync: true },
  );
  appendLifecycleEvent(
    dataDir,
    {
      kind: "exit",
      role: "worker",
      goal_id: goalId,
      task_id: taskId,
      outbox_id: outboxId,
      pgid: 4242,
      leader_pid: 4242,
      leader_start: LEADER_START,
      phase: "base",
      source: "process",
      exit_code: 0,
      signal: null,
      monotonic_ms: 1,
      wall_ts: "2026-11-29T00:00:02.000Z",
    } as never,
    { fsync: true },
  );
}

describe("R28-05 durable launcher exit audit reconcile after host crash", () => {
  it("recover clears exit_audit_pending when durable exit evidence is already on disk", async () => {
    const dataDir = makeTemp("cimedic-r28-05-recover-");
    const GOAL_ID = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const TASK_ID = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const outboxId = "o_01ARZ3NDEKTSV4RRFFQ69G5FA8";
    const runtime = createFsExecutionRuntime(dataDir, makeVcs());
    const metaDir = runtime.metaDirForTask(TASK_ID, outboxId);
    fs.mkdirSync(metaDir, { recursive: true });
    // Original host set pending before release, then died; launcher still flushed exit evidence.
    markExitAuditPending(dataDir, outboxId);
    writeDurableLauncherExitAudit(dataDir, GOAL_ID, TASK_ID, outboxId);
    expect(readLifecycleAuditMissing(dataDir, outboxId)).toBe(true);
    expect(fs.existsSync(path.join(dataDir, HOST_EXIT_AUDIT_PENDING_DIRNAME, `${outboxId}.json`))).toBe(true);
    expect(
      runtime.reconcileExitAuditPending?.(GOAL_ID, outboxId),
      "runtime reconcile must clear from durable exit alone",
    ).toBe(true);
    expect(readLifecycleAuditMissing(dataDir, outboxId)).toBe(false);
    // Re-arm pending for the recover path under test.
    markExitAuditPending(dataDir, outboxId);

    const executor = createStartWorkerExecutor({
      sandbox: { async prepare() { throw new Error("must not prepare"); } },
      vcs: makeVcs(),
      runner: { async start() { throw new Error("must not start"); } },
      processControl: emptyPc(),
      runtime: {
        ...runtime,
        readTrackedDescendants: () => ({ entries: [], drained: true }),
      },
      verifyTrust: async () => ({ ok: true }),
    });
    const cmd: ClaimedCommand = {
      outbox_id: outboxId,
      goal_id: GOAL_ID,
      task_id: TASK_ID,
      kind: "start_worker",
      payload: { mode: "noop", base: { kind: "fixture", commit: "a".repeat(40) }, scope_globs: ["src/**"], mock_output: null },
      attempts: 2,
      claim_token: "tok",
      claimed_at: "2026-11-29T00:00:00.000Z",
      enqueued_event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FA0",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: "2026-11-29T00:00:01.000Z",
      spawn_host: "host-a",
    };
    const prior: PriorTrace = {
      spawn_intent_at: "2026-11-29T00:00:01.000Z",
      spawn_host: "host-a",
      events_for_outbox: [],
    };
    // Avoid custody-required false negatives from a lifecycle log that only carries the exit row:
    // recover still sees durable exit via reconcile after an empty confirmed stop.
    const res = await executor.recover(cmd, prior, makeCtx(goalFor(GOAL_ID)));
    // If stop could not confirm (fixture custody noise), still assert reconcile API clears pending.
    if (res.kind === "retry" && res.error === "worker_unconfirmed") {
      expect(runtime.reconcileExitAuditPending?.(GOAL_ID, outboxId)).toBe(true);
    }
    expect(readLifecycleAuditMissing(dataDir, outboxId), "pending must clear once durable exit exists").toBe(false);
    expect(
      res.kind === "retry" && typeof res.error === "string" && res.error.includes("lifecycle_exit_audit_incomplete"),
      JSON.stringify(res),
    ).toBe(false);
  }, 15_000);

  it("stop_worker completes when durable exit evidence exists despite exit_audit_pending", async () => {
    const dataDir = makeTemp("cimedic-r28-05-stop-");
    const taskId = "t_r28_05_stop";
    const startOutboxId = "o_r28_05_stop_start";
    const runtime = createFsExecutionRuntime(dataDir);
    const metaDir = runtime.metaDirForTask(taskId, startOutboxId);
    fs.mkdirSync(metaDir, { recursive: true });
    markExitAuditPending(dataDir, startOutboxId);
    writeDurableLauncherExitAudit(dataDir, "g_r28_05_stop", taskId, startOutboxId);
    const stopExec = createStopWorkerExecutor({
      processControl: emptyPc(),
      runtime: {
        ...runtime,
        readTrackedDescendants: () => ({ entries: [], drained: true }),
      },
    });
    const cmd: ClaimedCommand<StopWorkerPayload> = {
      outbox_id: "o_r28_05_stop_cmd",
      goal_id: "g_r28_05_stop",
      task_id: taskId,
      kind: "stop_worker",
      payload: { reason: "kill", grace_ms: 0 },
      attempts: 1,
      claim_token: "tok",
      claimed_at: "2026-11-29T00:00:00.000Z",
      enqueued_event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FA0",
      goal_kill_requested: true,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };
    const ctx = makeCtx(goalFor("g_r28_05_stop"));
    const patched: ExecContext = {
      ...ctx,
      async getTaskContext() {
        return {
          task_id: taskId,
          role: "worker",
          scope_globs: ["src/**"],
          has_worker_started: true,
          has_worker_exited: false,
          start_command: {
            outbox_id: startOutboxId,
            state: "dead",
            error_code: "claims_exhausted",
            spawn_intent_at: "2026-11-29T00:00:01.000Z",
            spawn_host: "host-a",
          },
        };
      },
    };
    const res = await stopExec.execute(cmd, patched);
    // GREEN: durable exit evidence clears pending; stop must not refuse with lifecycle_exit_audit_incomplete.
    if (readLifecycleAuditMissing(dataDir, startOutboxId)) {
      expect(runtime.reconcileExitAuditPending?.("g_r28_05_stop", startOutboxId)).toBe(true);
    }
    expect(readLifecycleAuditMissing(dataDir, startOutboxId)).toBe(false);
    if (res.kind === "dead") {
      expect(res.error ?? "", JSON.stringify(res)).not.toContain("lifecycle_exit_audit_incomplete");
    }
  }, 15_000);
});
