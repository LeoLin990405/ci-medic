// In-memory fake WorkerRunner adapter for unit and contract tests (design §2, C6-FAC-01).
import type {
  StartedWorker,
  WorkerExitInfo,
  WorkerHandle,
  WorkerLaunchRequest,
  WorkerRunner,
} from "../../ports/worker-runner.js";

export interface FakeWorkerBehavior {
  readonly exitCode?: number | null;
  readonly signal?: string | null;
  readonly outputLines?: readonly string[];
  readonly delayMs?: number;
  readonly l0Exceeded?: WorkerExitInfo["l0Exceeded"];
  readonly wallclockTimedOut?: boolean;
  readonly handshakeTimedOut?: boolean;
  readonly hangUntilStopped?: boolean;
}

export interface FakeWorkerRunnerController extends WorkerRunner {
  readonly launches: WorkerLaunchRequest[];
  readonly releasedCount: number;
  readonly disposedCount: number;
  readonly stopCalls: Array<{ outboxId: string; graceMs: number }>;
  setBehavior(behavior: FakeWorkerBehavior): void;
}

let nextPgid = 50000;

export function createFakeWorkerRunner(initialBehavior: FakeWorkerBehavior = {}): FakeWorkerRunnerController {
  let behavior: FakeWorkerBehavior = initialBehavior;
  const launches: WorkerLaunchRequest[] = [];
  const stopCalls: Array<{ outboxId: string; graceMs: number }> = [];
  let releasedCount = 0;
  let disposedCount = 0;

  return {
    launches,
    stopCalls,
    get releasedCount() {
      return releasedCount;
    },
    get disposedCount() {
      return disposedCount;
    },
    setBehavior(next: FakeWorkerBehavior) {
      behavior = next;
    },
    async start(request: WorkerLaunchRequest): Promise<StartedWorker> {
      launches.push(request);
      const pgid = (nextPgid += 1);
      const launcherPid = pgid - 1;
      let disposed = false;
      let released = false;
      let resolveExit: ((info: WorkerExitInfo) => void) | null = null;
      let exitSettled = false;

      const finish = (info: WorkerExitInfo): void => {
        if (exitSettled) return;
        exitSettled = true;
        resolveExit?.(info);
      };

      const exitPromise = new Promise<WorkerExitInfo>((resolve) => {
        resolveExit = resolve;
      });

      const handle: WorkerHandle = {
        pgid,
        launcherPid,
        leaderStart: "1764200000",
        async release() {
          if (released) return;
          released = true;
          releasedCount += 1;
          if (behavior.handshakeTimedOut) {
            finish({ exitCode: null, signal: null, handshakeTimedOut: true });
            return;
          }
          if (behavior.outputLines && request.onOutput) {
            for (const line of behavior.outputLines) {
              request.onOutput({ stream: "stdout", chunk: new TextEncoder().encode(`${line}\n`) });
            }
          }
          if (behavior.hangUntilStopped) return;
          const finishNow = (): void => {
            const info: WorkerExitInfo = {
              exitCode: behavior.exitCode ?? 0,
              signal: behavior.signal ?? null,
              groupEmptyConfirmed: true,
              launcherExitedAbnormally: false,
              ...(behavior.l0Exceeded !== undefined ? { l0Exceeded: behavior.l0Exceeded } : {}),
              ...(behavior.wallclockTimedOut !== undefined ? { wallclockTimedOut: behavior.wallclockTimedOut } : {}),
            };
            finish(info);
          };
          if (behavior.delayMs && behavior.delayMs > 0) {
            setTimeout(finishNow, behavior.delayMs);
          } else {
            finishNow();
          }
        },
        async stop(graceMs: number) {
          stopCalls.push({ outboxId: request.outboxId, graceMs });
          finish({ exitCode: null, signal: "SIGKILL", groupEmptyConfirmed: true, launcherExitedAbnormally: false });
        },
        async shortenGrace(graceMs: number) {
          stopCalls.push({ outboxId: request.outboxId, graceMs });
          finish({ exitCode: null, signal: "SIGKILL", groupEmptyConfirmed: true, launcherExitedAbnormally: false });
        },
        async wait() {
          return exitPromise;
        },
      };

      return {
        handle,
        async dispose() {
          if (disposed) return;
          disposed = true;
          disposedCount += 1;
          finish({ exitCode: null, signal: "SIGKILL" });
        },
      };
    },
  };
}
