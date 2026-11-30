// Canon TDD R3-2: EPIPE isolation on closed launcher pipes, bounded active-handle wait()
// with fallback & directSigkill propagation, unified A/B stop deadline budget, and
// fault-tolerant start_worker wake/poll callbacks (A1 #2 / A2 C1 / A2 C4).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startLauncher } from "../../../src/execution/adapters/process/launcher-client.js";
import { createMockWorkerRunner } from "../../../src/execution/adapters/worker/mock/mock-runner.js";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import { stopAndConfirmGroupB } from "../../../src/execution/application/stop-group-b.js";
import { createStopWorkerExecutor } from "../../../src/execution/application/stop-worker-executor.js";
import type { ClaimedCommand, ExecContext, GoalSnapshot } from "../../../src/execution/ports/executor-context.js";
import type { ProcessControl, ProcessSignal, ScannedProcess } from "../../../src/execution/ports/process-control.js";
import { createActiveHandleRegistry, type ExecutionRuntimePort } from "../../../src/execution/ports/runtime.js";
import type { WorkerExitInfo } from "../../../src/execution/ports/worker-runner.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("R3-2: EPIPE isolation, bounded stop wait/deadline, and fault-tolerant poll", () => {
  it("closing/killing launcher pipe and calling stop/dispose never emits unhandled EPIPE", async () => {
    const root = makeTempDir("cimedic-r3-2-epipe-");
    const dataDir = path.join(root, "data");
    const treeDir = path.join(dataDir, "workspaces", "t_epipe", "tree");
    const metaDir = path.join(dataDir, "workspaces", "t_epipe", ".cimedic", "o_epipe");
    const tempDir = path.join(dataDir, "workspaces", "t_epipe", "tmp");
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const uncaught: unknown[] = [];
    const onUncaught = (err: unknown): void => {
      uncaught.push(err);
    };
    process.on("uncaughtException", onUncaught);

    try {
      // 0. Deterministic EPIPE trigger: stub launcher sends 'ready', closes its stdin fd 0 immediately
      // while still alive so parent's procStdin.writable is still true when stop()/writeCmd writes!
      const closeStdinLauncher = path.join(root, "close-stdin-launcher.js");
      fs.writeFileSync(
        closeStdinLauncher,
        [
          'const fs = require("node:fs");',
          'process.stdout.write(JSON.stringify({ type: "ready", launcher_pid: process.pid, launcher_start: "100", pgid_A: process.pid }) + "\\n");',
          "try { fs.closeSync(0); } catch {}",
          "setTimeout(() => process.exit(0), 150);",
        ].join("\n"),
        "utf8",
      );
      const stubSession = await startLauncher({
        dataDir,
        metaDir,
        treeDir,
        tempDir,
        goalId: "g_epipe0",
        taskId: "t_epipe",
        outboxId: "o_epipe0",
        role: "worker",
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
        launcherScriptPath: closeStdinLauncher,
      });
      await new Promise((r) => setTimeout(r, 30));
      await stubSession.stop(100);
      await new Promise((r) => setTimeout(r, 30));
      await stubSession.wait();

      // 1. Race killLauncherHard() immediately with repeated stop()/shortenGrace() writes on breaking stdin pipe
      const session = await startLauncher({
        dataDir,
        metaDir,
        treeDir,
        tempDir,
        goalId: "g_epipe",
        taskId: "t_epipe",
        outboxId: "o_epipe",
        role: "worker",
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
      });
      // Kill launcher abruptly so stdin pipe breaks right as stop() writes to it
      session.killLauncherHard();
      for (let i = 0; i < 10; i += 1) {
        await session.stop(100);
        await session.shortenGrace(50);
        await new Promise((r) => setTimeout(r, 5));
      }
      await session.wait();
      // Repeated idempotent calls after confirmed exit must also be silent no-ops
      await session.stop(0);
      await session.abort();

      // 2. Also test mock-runner dispose() right after launcher exit
      const runner = createMockWorkerRunner({ dataDir, useSeatbelt: false });
      const started = await runner.start({
        goalId: "g_epipe2",
        taskId: "t_epipe",
        outboxId: "o_epipe2",
        workspaceDir: treeDir,
        metaDir: path.join(dataDir, "workspaces", "t_epipe", ".cimedic", "o_epipe2"),
        mode: "noop",
      });
      await started.handle.release();
      await started.handle.wait();
      await started.dispose();
      await started.dispose();

      // Let any queued stream error events settle
      await new Promise((r) => setTimeout(r, 50));
      expect(uncaught).toEqual([]);
    } finally {
      process.off("uncaughtException", onUncaught);
    }
  }, 15000);

  it("stop_worker bounds hung active-handle wait(), falls through to independent A/B recovery, and propagates directSigkill on hard deadline/grace=0", async () => {
    const activeHandles = createActiveHandleRegistry();
    const signalsSent: Array<{ pgid: number; signal: ProcessSignal }> = [];
    let groupBAlive = true;

    // Hung active handle whose wait() never resolves
    activeHandles.set("t_hung_handle", "o_start_1", {
      pgid: 9102,
      launcherPid: 9101,
      leaderStart: "100001",
      async release() {},
      async stop() {},
      async shortenGrace() {},
      wait() {
        return new Promise<WorkerExitInfo>(() => {
          // Intentionally never resolves (hung launcher)
        });
      },
    });

    const processControl: ProcessControl = {
      async scanByOutbox() {
        return [];
      },
      async scanGroup(pgid) {
        if (pgid === 9102 && groupBAlive) {
          return [
            {
              pid: 9102,
              pgid: 9102,
              startTime: "100001",
              cpuSeconds: 0,
              rssMib: 10,
              command: "node worker",
              hasEnvMarker: true,
              envReadable: true,
            },
          ];
        }
        return [];
      },
      async readGroupStats() {
        return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 };
      },
      async isGroupEmpty() {
        return !groupBAlive;
      },
      async signalGroup(pgid, signal) {
        signalsSent.push({ pgid, signal });
        if (pgid === 9102 && signal === "SIGKILL") {
          groupBAlive = false;
        }
      },
    };

    const runtime: ExecutionRuntimePort = {
      writeReleaseAuth() {},
      hasReleaseAuth() {
        return false;
      },
      readWorkerPid() {
        return { pgid_B: 9102, leader_pid: 9102, leader_start: "100001", outbox_id: "o_start_1" };
      },
      readWorkerPidState() {
        return {
          status: "ok",
          record: { pgid_B: 9102, leader_pid: 9102, leader_start: "100001", outbox_id: "o_start_1" },
        };
      },
      readLauncherRecordState() {
        return { status: "missing" };
      },
      hasLauncherRecord() {
        return false;
      },
      writeReadOnlyMockOutput() {
        return "";
      },
      createTranslator() {
        return {
          push() {
            return { lines: [], limitExceeded: false };
          },
          finish() {
            return { lines: [], streamBytes: new Uint8Array(0), totalLines: 0, limitExceeded: false };
          },
        };
      },
      async evaluateSnapshot() {
        return { scopeOk: true, outOfScope: [], entries: [] };
      },
      integrationRepoDirForGoal() {
        return "/v/repo.git";
      },
      metaDirForTask() {
        return "/v/meta";
      },
    };

    const exec = createStopWorkerExecutor({
      processControl,
      runtime,
      activeHandles,
      hardDeadlineMs: 1200,
    });

    const ctx: ExecContext = {
      holder: "disp-stop",
      host_id: "host-a",
      signal: { aborted: true, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: true, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn() {
        return { ok: true };
      },
      async appendProgress() {},
      onWake() {
        return () => {};
      },
      async pause() {},
      async nowMs() {
        return Date.now();
      },
      async getGoalSnapshot() {
        throw new Error("stop_worker must not call getGoalSnapshot");
      },
      async getTaskContext() {
        return {
          task_id: "t_hung_handle",
          role: "worker",
          has_worker_started: true,
          has_worker_exited: false,
          start_command: {
            outbox_id: "o_start_1",
            state: "running",
            error_code: null,
            spawn_intent_at: "2026-11-28T00:00:00.000Z",
            spawn_host: "host-a",
          },
        };
      },
      artifacts: {
        async putArtifact() {
          return { sha256: "0".repeat(64), bytes: 0, duplicate: false };
        },
        async getArtifact() {
          return new Uint8Array(0);
        },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const cmd: ClaimedCommand<{ reason?: "kill" | "timeout" | "stop" | "guard"; grace_ms?: number }> = {
      outbox_id: "o_stop_1",
      kind: "stop_worker",
      goal_id: "g_1",
      task_id: "t_hung_handle",
      claim_token: "c".repeat(32),
      attempts: 1,
      enqueued_event_id: "e_1",
      goal_kill_requested: true,
      payload: { reason: "kill", grace_ms: 0 },
    };

    const t0 = Date.now();
    const res = await Promise.race([
      exec.execute(cmd, ctx),
      new Promise<"HUNG">((r) => setTimeout(() => r("HUNG"), 2500)),
    ]);
    const elapsed = Date.now() - t0;

    expect(res).not.toBe("HUNG");
    expect(elapsed).toBeLessThan(1800);
    if (res !== "HUNG") {
      expect(res.kind).toBe("complete");
    }
    // Hard deadline / grace_ms=0 must propagate directSigkill=true (SIGKILL directly, zero SIGTERM)
    expect(signalsSent).toEqual([{ pgid: 9102, signal: "SIGKILL" }]);
  }, 10000);

  it("stopAndConfirmGroupB shares a unified deadline so a hanging Group A scan NEVER stalls Group B stop beyond budget", async () => {
    const signalsSent: Array<{ pgid: number; signal: ProcessSignal }> = [];
    let groupBAlive = true;

    const processControl: ProcessControl = {
      async scanGroup(pgid) {
        if (pgid === 8100) {
          // Group A scan hangs for 5 seconds
          return new Promise<ScannedProcess[]>((resolve) => setTimeout(() => resolve([]), 5000));
        }
        if (pgid === 8200 && groupBAlive) {
          return [
            {
              pid: 8200,
              pgid: 8200,
              startTime: "200001",
              cpuSeconds: 0,
              rssMib: 12,
              command: "node worker",
              hasEnvMarker: true,
              envReadable: true,
            },
          ];
        }
        return [];
      },
      async scanByOutbox() {
        return [];
      },
      async readGroupStats() {
        return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 };
      },
      async isGroupEmpty() {
        return !groupBAlive;
      },
      async signalGroup(pgid, signal) {
        signalsSent.push({ pgid, signal });
        if (pgid === 8200 && signal === "SIGKILL") {
          groupBAlive = false;
        }
      },
    };

    const t0 = Date.now();
    const res = await stopAndConfirmGroupB({
      processControl,
      outboxId: "o_ab_budget",
      launcherRecord: {
        launcher_pid: 8100,
        launcher_start: "199999",
        pgid_A: 8100,
        outbox_id: "o_ab_budget",
      },
      pidRecord: {
        pgid_B: 8200,
        leader_pid: 8200,
        leader_start: "200001",
        outbox_id: "o_ab_budget",
      },
      hasLauncherOnly: false,
      graceMs: 150,
      deadlineMs: t0 + 1200,
    } as Parameters<typeof stopAndConfirmGroupB>[0]);
    const elapsed = Date.now() - t0;

    // Must NOT wait 5000ms for hung Group A scan!
    expect(elapsed).toBeLessThan(1500);
    // Group B must STILL have been verified, signalled, and killed!
    expect(groupBAlive).toBe(false);
    expect(signalsSent.some((s) => s.pgid === 8200)).toBe(true);
    // Group A was unconfirmed -> overall confirmedGone MUST remain false
    expect(res.confirmedGone).toBe(false);
  }, 10000);

  it("start_worker wake/poll callbacks catch assertLive() and nowMs() rejections without unhandled rejections or breaking self-stop", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (err: unknown): void => {
      unhandled.push(err);
    };
    process.on("unhandledRejection", onUnhandled);

    let wakeCb: (() => void) | null = null;
    const abortListeners: Array<() => void> = [];
    const signalObj = {
      aborted: false,
      addEventListener(_ev: "abort", fn: () => void) {
        abortListeners.push(fn);
      },
      removeEventListener(_ev: "abort", fn: () => void) {
        const idx = abortListeners.indexOf(fn);
        if (idx >= 0) abortListeners.splice(idx, 1);
      },
    };

    let stopCalls: number[] = [];
    let resolveExit!: (info: WorkerExitInfo) => void;
    const exitPromise = new Promise<WorkerExitInfo>((r) => {
      resolveExit = r;
    });

    let assertLiveCallCount = 0;
    let nowMsCallCount = 0;

    const goal: GoalSnapshot = {
      goal_id: "g_poll",
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "off-by-one",
        base_commit: "a".repeat(40),
        allowed_scope: ["src/**"],
        manifest_sha256: "f".repeat(64),
      },
      acceptance: { command_id: "test", argv_sha256: "e".repeat(64) },
      limits_snapshot: { worker_timeout_ms: 600_000, guard_output_bytes_max: 4194304 },
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
      sandbox_kind: "worktree",
      worker_kind: "mock",
    };

    const ctx: ExecContext = {
      holder: "disp-poll",
      host_id: "host-poll",
      signal: signalObj,
      async assertLive() {
        assertLiveCallCount += 1;
        // First call is pre-release recheck (succeeds); subsequent post-started & wake/poll calls throw transient DB error!
        if (assertLiveCallCount === 1) {
          return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
        }
        throw new Error("DB connection lost");
      },
      async beginSpawn() {
        return { ok: true };
      },
      async appendProgress() {},
      onWake(cb) {
        wakeCb = cb;
        return () => {
          wakeCb = null;
        };
      },
      async pause() {},
      async nowMs() {
        nowMsCallCount += 1;
        // Let pre-release nowMs() calls succeed, then fail during polling, then succeed at completion
        if (nowMsCallCount >= 5 && nowMsCallCount <= 7) {
          throw new Error("clock RPC unavailable");
        }
        return Date.now();
      },
      async getGoalSnapshot() {
        return goal;
      },
      async getTaskContext() {
        return null;
      },
      artifacts: {
        async putArtifact() {
          return { sha256: "1".repeat(64), bytes: 0, duplicate: false };
        },
        async getArtifact() {
          return new Uint8Array(0);
        },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const exec = createStartWorkerExecutor({
      wakePollMs: 40,
      sandbox: {
        async prepare() {
          return {
            workspace: {
              rootDir: "/v/t_poll",
              treeDir: "/v/t_poll/tree",
              metaDir: "/v/t_poll/.cimedic/o_poll",
              writeConfinement: "none",
            },
            async dispose() {},
          };
        },
      },
      runner: {
        async start() {
          return {
            handle: {
              pgid: 7001,
              launcherPid: 7000,
              leaderStart: "1764200000000",
              async release() {},
              async stop(g) {
                stopCalls.push(g);
                if (g === 0) {
                  resolveExit({ exitCode: null, signal: "SIGKILL", groupEmptyConfirmed: true });
                }
              },
              async shortenGrace() {},
              wait() {
                return exitPromise;
              },
            },
            async dispose() {},
          };
        },
      },
      vcs: {
        async initIntegrationRepo() {},
        async exportTree() {},
        async computeTreeHash() {
          return "a".repeat(40);
        },
        async listTree() {
          return [];
        },
        async hashFileNoWrite() {
          return "0".repeat(40);
        },
        async commitSnapshot() {
          return { resultCommit: "a".repeat(40), diffText: "", files: [] };
        },
        async diffNames() {
          return [];
        },
        async diffText() {
          return "";
        },
        async countObjects() {
          return 0;
        },
      },
      processControl: {
        async scanByOutbox() {
          return [];
        },
        async scanGroup() {
          return [];
        },
        async readGroupStats() {
          return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 };
        },
        async isGroupEmpty() {
          return true;
        },
        async signalGroup() {},
      },
      runtime: {
        writeReleaseAuth() {},
        hasReleaseAuth() {
          return false;
        },
        readWorkerPid() {
          return null;
        },
        hasLauncherRecord() {
          return false;
        },
        writeReadOnlyMockOutput() {
          return "";
        },
        createTranslator() {
          return {
            push() {
              return { lines: [], limitExceeded: false };
            },
            finish() {
              return { lines: [], streamBytes: new Uint8Array(0), totalLines: 0, limitExceeded: false };
            },
          };
        },
        async evaluateSnapshot() {
          return { scopeOk: true, outOfScope: [], entries: [] };
        },
        integrationRepoDirForGoal() {
          return "/v/repo.git";
        },
        metaDirForTask() {
          return "/v/meta";
        },
      },
      async verifyManifest() {
        return { ok: true };
      },
      async verifyTrust() {
        return { ok: true };
      },
    });

    const cmd: ClaimedCommand<{ mode?: string; scope_globs?: readonly string[] }> = {
      outbox_id: "o_poll",
      kind: "start_worker",
      goal_id: "g_poll",
      task_id: "t_poll",
      claim_token: "c".repeat(32),
      attempts: 1,
      enqueued_event_id: "e_poll",
      goal_kill_requested: false,
      claimed_at: new Date().toISOString(),
      payload: { mode: "noop", scope_globs: ["src/**"] },
    };

    try {
      const execPromise = exec.execute(cmd, ctx);

      // Trigger multiple wake & poll ticks while assertLive()/nowMs() are throwing
      await new Promise((r) => setTimeout(r, 120));
      wakeCb?.();
      await new Promise((r) => setTimeout(r, 80));

      // Now trigger hard deadline abort -> executor must still be alive and self-stop with stop(0)!
      signalObj.aborted = true;
      for (const fn of [...abortListeners]) fn();

      const res = await execPromise;
      await new Promise((r) => setTimeout(r, 40));

      expect(unhandled).toEqual([]);
      expect(stopCalls).toContain(0);
      expect(res.kind).toBe("complete");
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  }, 10000);
});
