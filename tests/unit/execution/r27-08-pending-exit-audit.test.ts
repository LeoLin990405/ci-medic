// R27-08: an exit audit that is still pending was persisted before release.
// Losing both the exit frame and the post-exit marker must not become
// worker.exited{crashed} on a later host.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createFsExecutionRuntime } from "../../../src/execution/adapters/runtime/fs-runtime.js";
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

function countingPc(): ProcessControl {
  return {
    async scanByOutbox() { return []; },
    async scanGroup() { return []; },
    async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
    async isGroupEmpty() { return true; },
    async signalGroup() {},
    async isPidAlive() { return false; },
  };
}

function makeCtx(goal: GoalSnapshot): ExecContext {
  return {
    holder: "disp-r27-08",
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

function writePendingAudit(dataDir: string, outboxId: string): void {
  const pendingDir = path.join(dataDir, ".host-exit-audit-pending");
  fs.mkdirSync(pendingDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(pendingDir, `${outboxId}.json`),
    `${JSON.stringify({ v: 1, outbox_id: outboxId, exit_audit_pending: true })}\n`,
    { mode: 0o600 },
  );
}

describe("R27-08 durable exit audit pending before release", () => {
  it("does not synthesize worker.exited crashed when only the pre-release pending audit remains", async () => {
    const dataDir = makeTemp("cimedic-r27-08-recover-");
    const GOAL_ID = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const TASK_ID = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const outboxId = "o_01ARZ3NDEKTSV4RRFFQ69G5FA8";
    const runtime = createFsExecutionRuntime(dataDir, makeVcs());
    const metaDir = runtime.metaDirForTask(TASK_ID, outboxId);
    fs.mkdirSync(metaDir, { recursive: true });
    writePendingAudit(dataDir, outboxId);
    const executor = createStartWorkerExecutor({
      sandbox: { async prepare() { throw new Error("must not prepare"); } },
      vcs: makeVcs(),
      runner: { async start() { throw new Error("must not start"); } },
      processControl: countingPc(),
      runtime,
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
    const res = await executor.recover(cmd, prior, makeCtx(goalFor(GOAL_ID)));
    expect(res.kind, JSON.stringify(res)).toBe("retry");
    if (res.kind === "retry") expect(res.error).toContain("lifecycle_exit_audit_incomplete");
    if (res.kind === "complete") {
      expect(res.drafts.some((d) => d.type === "worker.exited" && (d.payload as { reason?: string }).reason === "crashed")).toBe(false);
    }
  });

  it("stop_worker does not invent crashed when the pre-release pending audit was never cleared", async () => {
    const dataDir = makeTemp("cimedic-r27-08-stop-");
    const taskId = "t_r27_08_stop";
    const startOutboxId = "o_r27_08_stop_start";
    const runtime = createFsExecutionRuntime(dataDir);
    const metaDir = runtime.metaDirForTask(taskId, startOutboxId);
    fs.mkdirSync(metaDir, { recursive: true });
    writePendingAudit(dataDir, startOutboxId);
    const stopExec = createStopWorkerExecutor({
      processControl: countingPc(),
      runtime: {
        ...runtime,
        readTrackedDescendants: () => ({ entries: [], drained: false }),
      },
    });
    const cmd: ClaimedCommand<StopWorkerPayload> = {
      outbox_id: "o_r27_08_stop_cmd",
      goal_id: "g_r27_08_stop",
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
    const ctx = makeCtx(goalFor("g_r27_08_stop"));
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
    expect(res.kind, JSON.stringify(res)).toBe("dead");
    if (res.kind === "dead") {
      expect(res.error_code).toBe("worker_unconfirmed");
      expect(res.error).toContain("lifecycle");
    }
    if (res.kind === "complete") {
      expect(res.drafts.some((d) => d.type === "worker.exited")).toBe(false);
    }
  });
});
