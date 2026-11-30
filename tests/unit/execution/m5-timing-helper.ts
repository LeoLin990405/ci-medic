// Verified M5 kill-timing helper & kernel-backed ProcessControl for unit tests (R2-2 / Auditor1 #2 / Auditor2 C2).
// Guarantees:
// 1. Target mock worker actually started, installed its SIGTERM-ignore handler, and emitted 'heartbeat 1' BEFORE timing starts.
// 2. Kernel process.kill(-pgid, 0) confirms the process group is alive right before starting the clock.
// 3. No constant-empty fake ProcessControl: fallback scanning refuses to pretend an alive group is empty.
// 4. Timing ends ONLY after stop_worker completes AND kernel process.kill(-pgid, 0) confirms ESRCH (group truly gone).
import fs from "node:fs";
import path from "node:path";
import type { ClaimedCommand, ExecContext, TaskContext } from "../../../src/execution/ports/executor-context.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import type { ActiveHandleRegistry } from "../../../src/execution/ports/runtime.js";
import type { WorkerRunner } from "../../../src/execution/ports/worker-runner.js";
import type { StopWorkerPayload } from "../../../src/execution/application/stop-worker-executor.js";
import type { CommandExecutor } from "../../../src/execution/ports/executor-context.js";

export function isKernelGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

export function createKernelGroupProcessControl(): ProcessControl {
  return {
    async scanByOutbox() {
      // Without ps in sandbox, refuse to claim empty if any caller relies on fallback scan
      throw new Error("kernel fallback scanByOutbox requires real ps");
    },
    async scanGroup(pgid) {
      if (!isKernelGroupAlive(pgid)) return [];
      throw new Error(`kernel group ${pgid} is still alive; cannot fabricate ownership`);
    },
    async readGroupStats() {
      return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 };
    },
    async isGroupEmpty(pgid) {
      return !isKernelGroupAlive(pgid);
    },
    async signalGroup(pgid, sig) {
      try {
        process.kill(-pgid, sig);
      } catch (err) {
        if ((err as { code?: string }).code !== "ESRCH") throw err;
      }
    },
  };
}

function makeStopCtx(taskCtx: TaskContext): ExecContext {
  return {
    holder: "disp-stop",
    host_id: "host-a",
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() {
      return { live: true, kill_requested: true, goal_terminal: false, stop_requested: true };
    },
    async beginSpawn() { return { ok: true }; },
    async appendProgress() {},
    onWake() { return () => {}; },
    async pause() {},
    async nowMs() { return Date.now(); },
    async getGoalSnapshot() { throw new Error("stop_worker must not call getGoalSnapshot"); },
    async getTaskContext() { return taskCtx; },
    artifacts: {
      async putArtifact() { throw new Error("unused"); },
      async getArtifact() { throw new Error("unused"); },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
}

export async function measureVerifiedKillTiming(opts: {
  readonly dataDir: string;
  readonly taskId: string;
  readonly outboxId: string;
  readonly runner: WorkerRunner;
  readonly stopExec: CommandExecutor<StopWorkerPayload>;
  readonly registry: ActiveHandleRegistry;
  readonly mode?: string;
}): Promise<{ readonly elapsedMs: number; readonly signal: string | null }> {
  const wsDir = path.join(opts.dataDir, "workspaces", opts.taskId, "tree");
  const metaDir = path.join(opts.dataDir, "workspaces", opts.taskId, ".cimedic", opts.outboxId);
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(metaDir, { recursive: true });

  let stdout = "";
  let resolveHeartbeat: (() => void) | null = null;
  const heartbeatReady = new Promise<void>((resolve) => {
    resolveHeartbeat = resolve;
  });

  const started = await opts.runner.start({
    goalId: "g_m5",
    taskId: opts.taskId,
    outboxId: opts.outboxId,
    workspaceDir: wsDir,
    metaDir,
    mode: opts.mode ?? "hang_ignore_term",
    // R29-06: test-only environment tolerance. On this sandboxed host setuid /bin/ps fails (EPERM) and
    // under full-suite load the L0 ps sampler accumulates consecutive errors; its fail-closed SIGKILL
    // (~12 errors x 150ms from release) then preempts the 2000ms SIGTERM grace and yields a spurious
    // <1500ms kill timing. Tolerate ps errors HERE ONLY so the measurement isolates the grace contract;
    // production L0 defaults are unchanged.
    l0Config: { maxConsecutivePsErrors: 1000 },
    onOutput: (c) => {
      if (c.stream === "stdout") {
        stdout += Buffer.from(c.chunk).toString("utf8");
        if (stdout.includes("heartbeat 1") && resolveHeartbeat) {
          resolveHeartbeat();
          resolveHeartbeat = null;
        }
      }
    },
  });

  try {
    await started.handle.release();
    const pgid = started.handle.pgid;

    // Require BOTH: target emitted 'heartbeat 1' (written AFTER SIGTERM handler registered) AND did NOT exit prematurely!
    const readiness = await Promise.race([
      heartbeatReady.then(() => ({ ok: true as const })),
      started.handle.wait().then((exit) => ({
        ok: false as const,
        reason: `worker exited prematurely before heartbeat (code=${String(exit.exitCode)}, signal=${String(exit.signal)})`,
      })),
      new Promise<{ ok: false; reason: string }>((resolve) =>
        setTimeout(() => resolve({ ok: false, reason: "timeout waiting for worker heartbeat 1" }), 3000),
      ),
    ]);
    if (!readiness.ok) {
      throw new Error(readiness.reason);
    }

    // Kernel-level proof that group B is actually alive BEFORE starting the timer
    if (!isKernelGroupAlive(pgid)) {
      throw new Error(`worker process group ${pgid} is not alive before kill timing`);
    }

    opts.registry.set(opts.taskId, opts.outboxId, started.handle);
    const stopCmd: ClaimedCommand<StopWorkerPayload> = {
      outbox_id: `stop_${opts.outboxId}`,
      goal_id: "g_m5",
      task_id: opts.taskId,
      kind: "stop_worker",
      payload: { reason: "kill", grace_ms: 2000 },
      attempts: 1,
      claim_token: "0123456789abcdef0123456789abcdef",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_m5_kill",
      goal_kill_requested: true,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };

    const killRequestedAt = Date.now();
    const res = await opts.stopExec.execute(
      stopCmd,
      makeStopCtx({
        task_id: opts.taskId,
        role: "worker",
        scope_globs: ["src/**"],
        start_command: {
          outbox_id: opts.outboxId,
          state: "running",
          error_code: null,
          spawn_intent_at: "2026-11-28T00:00:00.000Z",
          spawn_host: "host-a",
        },
        has_worker_started: true,
        has_worker_exited: false,
      }),
    );

    const exitInfo = await started.handle.wait();
    const emptyDeadline = Date.now() + 2000;
    while (isKernelGroupAlive(pgid) && Date.now() < emptyDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const elapsedMs = Date.now() - killRequestedAt;

    if (isKernelGroupAlive(pgid)) {
      throw new Error(`worker process group ${pgid} still alive after stop_worker returned`);
    }
    if (res.kind !== "complete") {
      throw new Error(`stop_worker did not complete: ${res.kind}`);
    }
    if (exitInfo.groupEmptyConfirmed !== true) {
      throw new Error("launcher did not confirm group empty");
    }
    return { elapsedMs, signal: exitInfo.signal };
  } finally {
    opts.registry.delete(opts.taskId, opts.outboxId);
    await started.dispose();
  }
}
