// WorkerRunner port (design §2, §4, D-1, D-3). Leaf port module.
import type { L0LimitsConfig } from "../domain/l0-config.js";

export interface WorkerOutputChunk {
  readonly stream: "stdout" | "stderr";
  readonly chunk: Uint8Array;
}

export interface WorkerExitInfo {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly groupEmptyConfirmed?: boolean;
  readonly launcherExitedAbnormally?: boolean;
  readonly execFailed?: boolean;
  readonly l0Exceeded?: {
    readonly resource: "cpu" | "memory" | "pids" | "disk" | "output";
    readonly observed: number;
    readonly threshold: number;
  };
  readonly l0SampleErrors?: number;
  readonly wallclockTimedOut?: boolean;
  readonly outputTruncated?: boolean;
  readonly lifecycleFlushIncomplete?: boolean;
  /** Exit frame and the missing-audit marker both failed. Do not synthesize `crashed`. */
  readonly exitAuditUnconfirmed?: boolean;
  readonly handshakeTimedOut?: boolean;
  readonly refusedReason?: string;
}

export interface WorkerHandle {
  readonly pgid: number;
  readonly launcherPid: number;
  readonly leaderStart: string;
  release(): Promise<void>;
  stop(graceMs: number): Promise<boolean | void>;
  shortenGrace(graceMs: number): Promise<boolean | void>;
  wait(): Promise<WorkerExitInfo>;
}

export interface WorkerLaunchRequest {
  readonly goalId: string;
  readonly taskId: string;
  readonly outboxId: string;
  readonly workspaceDir: string;
  readonly metaDir?: string;
  readonly mode: string;
  readonly workerTimeoutMs?: number;
  readonly l0Config?: Partial<L0LimitsConfig>;
  readonly chaosProbe?: boolean;
  readonly mockOutputFile?: string | null;
  readonly onOutput?: (chunk: WorkerOutputChunk) => void;
  readonly testPauseDir?: string;
  readonly testTimeScale?: number;
}

export interface StartedWorker {
  readonly handle: WorkerHandle;
  dispose(): Promise<void>;
}

export interface WorkerRunner {
  start(request: WorkerLaunchRequest): Promise<StartedWorker>;
}

export interface MockWorkerRunnerConfig {
  readonly dataDir: string;
  readonly fixturesRoot?: string;
  readonly launcherScriptPath?: string;
  readonly mockWorkerScriptPath?: string;
  readonly knownSecrets?: readonly string[];
  readonly useSeatbelt?: boolean;
  readonly pythonBinary?: string;
}

export interface FakeWorkerRunnerConfig {
  readonly executable?: string;
  readonly args?: readonly string[];
  readonly dataDir?: string;
  readonly testExecShimScriptPath?: string;
  readonly pythonBinary?: string;
}
