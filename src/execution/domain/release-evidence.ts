// Pure unified release-evidence evaluation shared across start_worker cleanup/recovery,
// stop_worker takeover, review recovery (stopReviewGroupB), and snapshot admission
// (checkGoalHasNoActiveProcesses) (R17-02, R17-03 / A1 C2, A1 C3, A2 C1, A2 C2).
// Pure domain module: zero IO, zero adapter imports.
import type {
  HostRunStateReadResult,
  LauncherRecord,
  PidRecord,
  RecordReadResult,
  ReleaseAuthState,
} from "../ports/runtime.js";

export interface ReleaseEvidenceInput {
  readonly hostRunState?: HostRunStateReadResult;
  readonly pidState?: RecordReadResult<PidRecord>;
  readonly launcherState?: RecordReadResult<LauncherRecord>;
  readonly releaseAuthState?: ReleaseAuthState;
  /** True if lifecycle log recorded `notified`/`start` for this outbox OR lifecycle log is corrupt. */
  readonly lifecycleReleased?: boolean;
  /** True if worker.started or review.started was persisted for this outbox. */
  readonly hasStartedEvent?: boolean;
  /** False when `<metaDir>` itself was deleted/wiped (distinguishes wiped `.cimedic/<outbox>` from mock-runner runs). */
  readonly metaDirExists?: boolean;
}

export interface ReleaseEvidenceVerdict {
  /** True whenever any durable evidence indicates the run was or may have been released (custody proof required). */
  readonly custodyRequired: boolean;
  /** True when host run state is corrupt (caller MUST still stop verifiable Group A/B, then fail closed as unconfirmed). */
  readonly hostStateCorrupt: boolean;
  /** True when release_authorized is corrupt/unreadable. */
  readonly releaseAuthCorrupt: boolean;
  /** Diagnostic detail when host state or release auth is corrupt. */
  readonly detail?: string;
}

export function evaluateReleaseEvidence(input: ReleaseEvidenceInput): ReleaseEvidenceVerdict {
  const hostStateCorrupt = input.hostRunState?.status === "corrupt";
  const releaseAuthCorrupt = input.releaseAuthState?.status === "unreadable";

  const hostReleased =
    input.hostRunState?.status === "ok" && input.hostRunState.record.released === true;
  const pidCustodyArmed =
    input.pidState?.status === "ok" && input.pidState.record.custody_armed === true;
  const pidCorrupt = input.pidState?.status === "corrupt";
  // R18-03 (A1 #3, A2 #2): Every positive release signal (`release_authorized`, `worker.started` /
  // `review.started`, `.host-run-state.released`, lifecycle `notified`/`start`, `pid.custody_armed`)
  // MUST independently trigger mandatory custody verification (`custodyRequired = true`), even when
  // `.host-run-state`/`launcher.json` is absent or `<metaDir>` still exists with wiped files!
  const releaseAuthPresent = input.releaseAuthState?.status === "present";
  const lifecycleReleased = input.lifecycleReleased === true;
  const hasStartedEvent = input.hasStartedEvent === true;

  const custodyRequired =
    hostStateCorrupt ||
    releaseAuthCorrupt ||
    hostReleased ||
    pidCustodyArmed ||
    pidCorrupt ||
    releaseAuthPresent ||
    lifecycleReleased ||
    hasStartedEvent;

  let detail: string | undefined;
  if (hostStateCorrupt && input.hostRunState?.status === "corrupt") {
    detail = `corrupt host run state: ${input.hostRunState.detail}`;
  } else if (releaseAuthCorrupt && input.releaseAuthState?.status === "unreadable") {
    detail = `unreadable release_authorized: ${input.releaseAuthState.detail}`;
  }

  return {
    custodyRequired,
    hostStateCorrupt,
    releaseAuthCorrupt,
    ...(detail !== undefined ? { detail } : {}),
  };
}
