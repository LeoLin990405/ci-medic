// Single authoritative exit-reason classification table (design D-7, C6-TR-05).
// Kill dominates any other stop cause until the process group is confirmed empty.

export type WorkerExitReason = "exited" | "timeout" | "killed" | "crashed" | "cancelled";

export interface ExitClassificationInput {
  readonly refusedBeforeRelease?: boolean;
  readonly killObservedBeforeEmpty?: boolean;
  readonly stoppedByWallclock?: boolean;
  readonly wallclockDetail?: string;
  readonly stoppedByNormalStop?: boolean;
  readonly l0Exceeded?: "cpu" | "memory" | "pids" | "disk" | "output";
  readonly handshakeTimeout?: boolean;
  readonly spawnFailed?: boolean;
  readonly spawnErrorDetail?: string;
  readonly selfExited?: boolean;
  readonly exitCode?: number | null;
  readonly hadOutput?: boolean;
  readonly externalSignal?: string | null;
}

export interface ExitClassification {
  readonly reason: WorkerExitReason;
  readonly detail: string;
}

export function classifyExitReason(input: ExitClassificationInput): ExitClassification {
  if (input.refusedBeforeRelease) {
    return { reason: "cancelled", detail: "cancelled before release" };
  }
  if (input.killObservedBeforeEmpty) {
    return { reason: "killed", detail: "killed by operator" };
  }
  if (input.stoppedByWallclock) {
    return { reason: "timeout", detail: input.wallclockDetail ?? "worker wallclock timeout" };
  }
  if (input.stoppedByNormalStop) {
    return { reason: "killed", detail: "stopped by supervisor" };
  }
  if (input.l0Exceeded !== undefined) {
    return { reason: "crashed", detail: `l0_${input.l0Exceeded}` };
  }
  if (input.handshakeTimeout) {
    return { reason: "crashed", detail: "launcher handshake timeout" };
  }
  if (input.spawnFailed) {
    return { reason: "crashed", detail: input.spawnErrorDetail ?? "spawn failed" };
  }
  if (input.selfExited) {
    const code = input.exitCode ?? 0;
    if (code !== 0 && !input.hadOutput) {
      return { reason: "crashed", detail: `exited ${code} without output` };
    }
    return { reason: "exited", detail: `exited with code ${code}` };
  }
  if (input.externalSignal !== undefined && input.externalSignal !== null) {
    return { reason: "crashed", detail: `terminated by signal ${input.externalSignal}` };
  }
  return { reason: "crashed", detail: "unexpected worker termination" };
}
