// Mock WorkerRunner adapter launching mock-worker.js through the C6 two-stage launcher
// (design §3.3, §5.6, C6-MOCK-01, C6-FAC-01). Zero IO during create().
import path from "node:path";
import { fileURLToPath } from "node:url";
import { stopAndConfirmGroupB } from "../../../application/stop-group-b.js";
import { PermanentExecutorError } from "../../../ports/executor-context.js";
import type {
  FakeWorkerRunnerConfig,
  MockWorkerRunnerConfig,
  StartedWorker,
  WorkerLaunchRequest,
  WorkerRunner,
} from "../../../ports/worker-runner.js";
import { createFakeWorkerRunner } from "../../fakes/fake-worker-runner.js";
import { startLauncher, type LauncherStartOptions } from "../../process/launcher-client.js";
import { createProcessControl } from "../../process/process-control.js";
import { createFsExecutionRuntime } from "../../runtime/fs-runtime.js";

const DEFAULT_MOCK_WORKER_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "mock-worker.js",
);

export const VALID_MOCK_MODES = new Set<string>([
  "patch",
  "hang",
  "hang_ignore_term",
  "crash",
  "edit_tests",
  "out_of_scope",
  "noop",
  "loop_tool",
  "silent_hang",
  "slow_progress",
  "flood_output",
]);

export function validateMockMode(mode: string): void {
  if (!VALID_MOCK_MODES.has(mode)) {
    throw new PermanentExecutorError("executor_failed", `unknown mock mode: ${mode}`);
  }
}

function isGroupAliveKernel(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

async function launchThroughSupervisor(
  launcherOpts: LauncherStartOptions,
): Promise<StartedWorker> {
  const session = await startLauncher(launcherOpts);
  let currentPgid = 0;
  let currentLeaderStart = session.launcherStart;
  let released = false;
  let disposed = false;

  function isCleanConfirmedExit(info: { readonly groupEmptyConfirmed?: boolean; readonly launcherExitedAbnormally?: boolean } | null): boolean {
    if (!info || info.groupEmptyConfirmed !== true || info.launcherExitedAbnormally === true) {
      return false;
    }
    const knownPgidB = currentPgid || session.pgidB() || 0;
    if (knownPgidB > 1 && isGroupAliveKernel(knownPgidB)) {
      return false;
    }
    if (isGroupAliveKernel(session.launcherPid)) {
      return false;
    }
    return true;
  }

  return {
    handle: {
      get pgid(): number {
        return currentPgid || session.pgidB() || 0;
      },
      launcherPid: session.launcherPid,
      get leaderStart(): string {
        return currentLeaderStart;
      },
      async release(): Promise<void> {
        try {
          const started = await session.release();
          released = true;
          currentPgid = started.pgid;
          currentLeaderStart = started.leaderStart;
        } catch (err) {
          if ((err as { refusedReason?: string }).refusedReason !== "host_release_state_persist_failed") {
            released = true;
          }
          throw err;
        }
      },
      async stop(graceMs: number): Promise<boolean> {
        if (!released) {
          return session.abort();
        }
        return session.stop(graceMs);
      },
      async shortenGrace(graceMs: number): Promise<boolean> {
        if (released) {
          return session.shortenGrace(graceMs);
        }
        return true;
      },
      wait() {
        return session.wait();
      },
    },
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      // R10-01 (A2 #1 / A1 Imp #1): Share ONE unified deadline budget across launcher exit reap
      // and Group A/B kernel ESRCH confirmation! Never fall back to a starved 1200ms full-UID scan
      // simply because launcher.js took 5-30ms to finish process.exit(0) after sending "exited".
      const disposeDeadline = Date.now() + 3500;

      const waitForCleanKernelReap = async (maxWaitMs: number): Promise<boolean> => {
        const info = session.exitInfo();
        if (!info || info.groupEmptyConfirmed !== true || info.launcherExitedAbnormally === true) {
          return false;
        }
        const reapCap = Math.max(0, Math.min(maxWaitMs, disposeDeadline - Date.now()));
        if (reapCap > 0) {
          await Promise.race([
            session.waitLauncherExit(),
            new Promise<void>((r) => setTimeout(r, reapCap)),
          ]);
        }
        const kernelDl = Math.min(Date.now() + 350, disposeDeadline);
        while (!isCleanConfirmedExit(session.exitInfo()) && Date.now() < kernelDl) {
          await new Promise<void>((r) => setTimeout(r, 10));
        }
        return isCleanConfirmedExit(session.exitInfo());
      };

      // R9-02 / R10-01: Fast path when launcher already sent clean groupEmptyConfirmed: true!
      if (session.isExited() && (await waitForCleanKernelReap(500))) {
        return;
      }

      let cleanExited = false;
      if (!session.isExited()) {
        let sent = false;
        try {
          sent = !released ? await session.abort() : await session.stop(200);
        } catch {
          sent = false;
        }
        // Share the unified deadline across live-handle exit + kernel reap
        const waitBudgetMs = Math.min(sent ? (released ? 450 : 250) : 80, Math.max(50, disposeDeadline - Date.now()));
        const waitRes = await Promise.race([
          session.wait().then((info) => ({ done: true as const, info })),
          new Promise<{ done: false }>((r) => setTimeout(() => r({ done: false }), waitBudgetMs)),
        ]);
        if (waitRes.done) {
          cleanExited = await waitForCleanKernelReap(450);
        }
      }
      if (!cleanExited) {
        session.closeParentPipe();
        const runtime = createFsExecutionRuntime(launcherOpts.dataDir);
        const launcherState = runtime.readLauncherRecordState
          ? runtime.readLauncherRecordState(launcherOpts.metaDir)
          : ({ status: "missing" as const });
        const pidState = runtime.readWorkerPidState
          ? runtime.readWorkerPidState(launcherOpts.metaDir)
          : (() => {
              const rec = runtime.readWorkerPid(launcherOpts.metaDir);
              return rec ? ({ status: "ok" as const, record: rec }) : ({ status: "missing" as const });
            })();

        let latestPidState = pidState;
        const readLatestPid = () => {
          latestPidState = runtime.readWorkerPidState
            ? runtime.readWorkerPidState(launcherOpts.metaDir)
            : (() => {
                const rec = runtime.readWorkerPid(launcherOpts.metaDir);
                return rec ? ({ status: "ok" as const, record: rec }) : ({ status: "missing" as const });
              })();
          return latestPidState;
        };
        const isCustodyArmed = (): boolean =>
          (latestPidState.status === "ok" && latestPidState.record.custody_armed === true) ||
          (released && (currentPgid || session.pgidB() || 0) > 1);
        const expectedRootPid = (): number | undefined =>
          (latestPidState.status === "ok" ? latestPidState.record.leader_pid : undefined) ??
          (currentPgid || session.pgidB() || undefined);
        // R16-03: Bind writeConfinement strictly to the host-owned launcher session value (never child-writable pid files!)
        const effectiveWriteConfinement = (): "seatbelt" | "none" => session.writeConfinement;

        if (launcherState.status !== "missing" || pidState.status !== "missing") {
          const pc = createProcessControl(
            launcherOpts.pythonBinary !== undefined ? { pythonBinary: launcherOpts.pythonBinary } : undefined,
          );
          const remainingBudget = Math.max(2000, disposeDeadline - Date.now());
          const stopRes = await stopAndConfirmGroupB({
            processControl: pc,
            outboxId: launcherOpts.outboxId,
            pidRecord: pidState.status === "ok" ? pidState.record : null,
            pidRecordCorrupt: pidState.status === "corrupt",
            launcherRecord: launcherState.status === "ok" ? launcherState.record : null,
            launcherRecordCorrupt: launcherState.status === "corrupt",
            rereadPidRecord: readLatestPid,
            ...(runtime.readTrackedDescendants
              ? {
                  readTrackedDescendants: () => {
                    const armed = isCustodyArmed();
                    const rootPid = expectedRootPid();
                    const wc = effectiveWriteConfinement();
                    return runtime.readTrackedDescendants!(launcherOpts.metaDir, {
                      outboxId: launcherOpts.outboxId,
                      custodyHmacKey: session.custodyHmacKey,
                      ...(rootPid !== undefined ? { expectedRootPid: rootPid } : {}),
                      writeConfinement: wc,
                      requireLedger: armed,
                      requireDrained: armed,
                    });
                  },
                }
              : {}),
            writeConfinement: effectiveWriteConfinement(),
            hasLauncherOnly: pidState.status === "missing" && launcherState.status !== "missing",
            graceMs: 0,
            directSigkill: true,
            ...(isCustodyArmed() ? { allowGracefulLauncherDrainMs: 350 } : {}),
            deadlineMs: Date.now() + remainingBudget,
            singleScanTimeoutMs: Math.min(2000, Math.max(1000, Math.floor(remainingBudget * 0.7))),
            onSignalSent: (signal, pgid, meta) =>
              runtime.recordSignalLifecycle?.({
                role: "worker",
                goalId: launcherOpts.goalId,
                taskId: launcherOpts.taskId,
                outboxId: launcherOpts.outboxId,
                pgid,
                signal,
                ...(meta ? { monotonicMs: meta.monotonicMs, wallTs: meta.wallTs } : {}),
              }),
          });
          await Promise.race([
            session.waitLauncherExit(),
            new Promise<void>((r) => setTimeout(r, 200)),
          ]);
          if (!stopRes.confirmedGone) {
            disposed = false;
            throw new Error(
              `MockWorkerRunner.dispose unconfirmed (${stopRes.reason}): ${stopRes.detail ?? "process group still alive"}`,
            );
          }
        } else {
          if (!released) {
            session.killLauncherHard();
          }
          await Promise.race([
            session.waitLauncherExit(),
            new Promise<void>((r) => setTimeout(r, 250)),
          ]);
          // R15-03 (A2 #4): If Group B was already released yet BOTH launcher.json and worker.pid vanished,
          // still sweep any authenticated descendants.jsonl best-effort AND fail closed (retain .cimedic/)!
          if (released) {
            const pc = createProcessControl(
              launcherOpts.pythonBinary !== undefined ? { pythonBinary: launcherOpts.pythonBinary } : undefined,
            );
            const remainingBudget = Math.max(1200, disposeDeadline - Date.now());
            if (runtime.readTrackedDescendants) {
              await stopAndConfirmGroupB({
                processControl: pc,
                outboxId: launcherOpts.outboxId,
                pidRecord: null,
                launcherRecord: null,
                hasLauncherOnly: false,
                graceMs: 0,
                directSigkill: true,
                writeConfinement: session.writeConfinement,
                deadlineMs: Date.now() + remainingBudget,
                readTrackedDescendants: () => {
                  const rootPid = expectedRootPid();
                  return runtime.readTrackedDescendants!(launcherOpts.metaDir, {
                    outboxId: launcherOpts.outboxId,
                    custodyHmacKey: session.custodyHmacKey,
                    ...(rootPid !== undefined ? { expectedRootPid: rootPid } : {}),
                    writeConfinement: session.writeConfinement,
                    requireLedger: true,
                    requireDrained: true,
                  });
                },
              }).catch(() => {});
            }
            disposed = false;
            throw new Error(
              "MockWorkerRunner.dispose unconfirmed (missing_records): launcher.json and worker.pid missing after release",
            );
          }
          const knownPgidB = currentPgid || session.pgidB() || 0;
          if ((knownPgidB > 1 && isGroupAliveKernel(knownPgidB)) || isGroupAliveKernel(session.launcherPid)) {
            disposed = false;
            throw new Error("MockWorkerRunner.dispose unconfirmed (missing_records): process group still alive");
          }
        }
      }
    },
  };
}

function buildSupervisorOptions(
  base: {
    readonly dataDir: string;
    readonly command: string;
    readonly args: readonly string[];
    readonly knownSecrets?: readonly string[];
    readonly launcherScriptPath?: string;
    readonly useSeatbelt?: boolean;
    readonly pythonBinary?: string;
    readonly testExecShimScriptPath?: string;
  },
  request: WorkerLaunchRequest,
): LauncherStartOptions {
  const metaDir =
    request.metaDir ??
    path.join(base.dataDir, "workspaces", request.taskId, ".cimedic", request.outboxId);
  const tempDir = path.join(base.dataDir, "workspaces", request.taskId, "tmp");

  return {
    dataDir: base.dataDir,
    metaDir,
    treeDir: request.workspaceDir,
    tempDir,
    goalId: request.goalId,
    taskId: request.taskId,
    outboxId: request.outboxId,
    role: "worker",
    command: base.command,
    args: base.args,
    ...(base.knownSecrets !== undefined ? { knownSecrets: base.knownSecrets } : {}),
    ...(base.launcherScriptPath !== undefined ? { launcherScriptPath: base.launcherScriptPath } : {}),
    ...(base.useSeatbelt !== undefined ? { useSeatbelt: base.useSeatbelt } : {}),
    ...(base.pythonBinary !== undefined ? { pythonBinary: base.pythonBinary } : {}),
    ...(base.testExecShimScriptPath !== undefined ? { testExecShimScriptPath: base.testExecShimScriptPath } : {}),
    ...(request.workerTimeoutMs !== undefined ? { workerTimeoutMs: request.workerTimeoutMs } : {}),
    ...(request.l0Config !== undefined ? { l0Config: request.l0Config } : {}),
    ...(request.chaosProbe !== undefined ? { chaosProbe: request.chaosProbe } : {}),
    ...(request.onOutput !== undefined ? { onOutput: request.onOutput } : {}),
    ...(request.testPauseDir !== undefined ? { testPauseDir: request.testPauseDir } : {}),
    ...(request.testTimeScale !== undefined ? { testTimeScale: request.testTimeScale } : {}),
  };
}

export function createMockWorkerRunner(config: MockWorkerRunnerConfig): WorkerRunner {
  // Zero IO during construction (C6-FAC-01 / C1-ARCH-02)
  const mockScript = config.mockWorkerScriptPath ?? DEFAULT_MOCK_WORKER_PATH;

  return {
    async start(request: WorkerLaunchRequest): Promise<StartedWorker> {
      validateMockMode(request.mode);

      const probeLock = path.join(config.dataDir, "probe", `${request.taskId}.lock`);
      const args: string[] = [
        mockScript,
        "--mode",
        request.mode,
        "--workspace",
        request.workspaceDir,
        "--task-id",
        request.taskId,
        "--outbox-id",
        request.outboxId,
      ];
      if (request.mockOutputFile) {
        args.push("--mock-output", request.mockOutputFile);
      }
      if (request.testTimeScale !== undefined && request.testTimeScale > 0) {
        args.push("--time-scale", String(request.testTimeScale));
      }
      if (request.chaosProbe) {
        args.push("--chaos-probe", "--probe-lock", probeLock);
      }

      return launchThroughSupervisor(
        buildSupervisorOptions(
          {
            dataDir: config.dataDir,
            command: process.execPath,
            args,
            ...(config.knownSecrets !== undefined ? { knownSecrets: config.knownSecrets } : {}),
            ...(config.launcherScriptPath !== undefined ? { launcherScriptPath: config.launcherScriptPath } : {}),
            ...(config.useSeatbelt !== undefined ? { useSeatbelt: config.useSeatbelt } : {}),
            ...(config.pythonBinary !== undefined ? { pythonBinary: config.pythonBinary } : {}),
          },
          request,
        ),
      );
    },
  };
}

export function createConfiguredFakeWorkerRunner(config?: FakeWorkerRunnerConfig): WorkerRunner {
  if (!config?.executable) {
    return createFakeWorkerRunner();
  }
  const executable = config.executable;
  const baseArgs = config.args ?? [];
  const dataDir = config.dataDir ?? "./data";

  return {
    async start(request: WorkerLaunchRequest): Promise<StartedWorker> {
      return launchThroughSupervisor(
        buildSupervisorOptions(
          {
            dataDir,
            command: executable,
            args: [...baseArgs, "--mode", request.mode],
            ...(config.pythonBinary !== undefined ? { pythonBinary: config.pythonBinary } : {}),
            ...(config.testExecShimScriptPath !== undefined
              ? { testExecShimScriptPath: config.testExecShimScriptPath }
              : {}),
          },
          request,
        ),
      );
    },
  };
}
