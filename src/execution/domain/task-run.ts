// TaskRun aggregate (design §3.1, INV-TR-1..9). Pure domain logic: zero IO, zero globals.
import { DEFAULT_L0_CONFIG, evaluateL0Limits, type L0CheckResult, type L0LimitsConfig, type L0Observation } from "./l0-config.js";

export type TaskRunState =
  | "claimed"
  | "intent"
  | "running"
  | "draining"
  | "stopping"
  | "snapshotted"
  | "completed"
  | "cancelled"
  | "abandoned"
  | "unconfirmed";

export type RefusalReason = "kill_requested" | "stop_requested" | "goal_terminal" | "budget_exhausted";
export type StopCause = "kill" | "timeout" | "stop" | "l0";

export interface SignalOwnershipEvidence {
  readonly pgid: number;
  readonly recordedPgid: number;
  readonly hasEnvMarker: boolean;
}

export class InvalidTaskRunTransitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidTaskRunTransitionError";
  }
}

const TERMINAL_STATES = new Set<TaskRunState>(["completed", "cancelled", "abandoned", "unconfirmed"]);

export class TaskRun {
  readonly taskId: string;
  readonly outboxId: string;
  private _state: TaskRunState;
  private _spawnIntentAt: string | null;
  private _spawnHost: string | null = null;
  private readonly _recoveredWithIntent: boolean;
  private _spawnCount = 0;
  private _pgid: number | null = null;
  private _groupEmptyConfirmed = false;
  private _snapshotScopeOk: boolean | null = null;
  private _gitObjectsWritten = 0;
  private readonly _l0Config: L0LimitsConfig;

  private constructor(
    taskId: string,
    outboxId: string,
    priorIntentAt: string | null,
    l0Config: L0LimitsConfig,
  ) {
    this.taskId = taskId;
    this.outboxId = outboxId;
    this._spawnIntentAt = priorIntentAt;
    this._recoveredWithIntent = priorIntentAt !== null;
    this._state = priorIntentAt !== null ? "intent" : "claimed";
    this._l0Config = l0Config;
  }

  static claim(
    taskId: string,
    outboxId: string,
    priorIntentAt: string | null = null,
    l0Config: L0LimitsConfig = DEFAULT_L0_CONFIG,
  ): TaskRun {
    return new TaskRun(taskId, outboxId, priorIntentAt, l0Config);
  }

  get state(): TaskRunState {
    return this._state;
  }

  get spawnIntentAt(): string | null {
    return this._spawnIntentAt;
  }

  get spawnHost(): string | null {
    return this._spawnHost;
  }

  get spawnCount(): number {
    return this._spawnCount;
  }

  get pgid(): number | null {
    return this._pgid;
  }

  get groupEmptyConfirmed(): boolean {
    return this._groupEmptyConfirmed;
  }

  get gitObjectsWritten(): number {
    return this._gitObjectsWritten;
  }

  recordIntent(at: string, host: string): void {
    if (this._state !== "claimed" || this._spawnIntentAt !== null) {
      throw new InvalidTaskRunTransitionError(`Illegal transition (INV-TR-1): cannot recordIntent from state ${this._state}`);
    }
    this._spawnIntentAt = at;
    this._spawnHost = host;
    this._state = "intent";
  }

  refuseBeforeRelease(_reason: RefusalReason): void {
    if (this._state !== "claimed" && this._state !== "intent") {
      throw new InvalidTaskRunTransitionError(`INV-TR-6: cannot refuseBeforeRelease from state ${this._state}`);
    }
    this._state = "cancelled";
  }

  markRunning(pgid: number, _startedAt: string): void {
    if (this._recoveredWithIntent || this._spawnCount >= 1) {
      throw new InvalidTaskRunTransitionError("INV-TR-1: spawn_intent_at already committed; cannot spawn again");
    }
    if (this._state !== "intent") {
      throw new InvalidTaskRunTransitionError(`Illegal transition: cannot markRunning from state ${this._state}`);
    }
    this._pgid = pgid;
    this._spawnCount += 1;
    this._groupEmptyConfirmed = false;
    this._state = "running";
  }

  markMainExited(): void {
    if (this._state !== "running") {
      throw new InvalidTaskRunTransitionError(`Illegal transition: cannot markMainExited from state ${this._state}`);
    }
    this._state = "draining";
  }

  markStopping(_cause: StopCause): void {
    if (this._state !== "running") {
      throw new InvalidTaskRunTransitionError(`Illegal transition: cannot markStopping from state ${this._state}`);
    }
    this._state = "stopping";
  }

  confirmGroupEmpty(): void {
    if (this._state !== "draining" && this._state !== "stopping" && this._state !== "intent") {
      throw new InvalidTaskRunTransitionError(`Illegal transition: cannot confirmGroupEmpty from state ${this._state}`);
    }
    this._groupEmptyConfirmed = true;
  }

  recordSnapshot(scopeOk: boolean): void {
    if (this._state !== "draining") {
      throw new InvalidTaskRunTransitionError(`Illegal transition: cannot recordSnapshot from state ${this._state}`);
    }
    if (!this._groupEmptyConfirmed) {
      throw new InvalidTaskRunTransitionError("INV-TR-7: process group must be confirmed empty before snapshot");
    }
    this._snapshotScopeOk = scopeOk;
    this._state = "snapshotted";
  }

  recordGitCommit(): void {
    if (this._state !== "snapshotted") {
      throw new InvalidTaskRunTransitionError(`Illegal transition: cannot recordGitCommit from state ${this._state}`);
    }
    if (this._snapshotScopeOk !== true) {
      throw new InvalidTaskRunTransitionError("INV-TR-3: cannot write host git objects when scope_ok is false");
    }
    this._gitObjectsWritten += 1;
  }

  complete(): void {
    if (this._state === "snapshotted") {
      this._state = "completed";
      return;
    }
    if ((this._state === "stopping" || (this._state === "intent" && this._recoveredWithIntent)) && this._groupEmptyConfirmed) {
      this._state = "completed";
      return;
    }
    throw new InvalidTaskRunTransitionError(`Illegal transition: cannot complete from state ${this._state}`);
  }

  abandon(): void {
    if (TERMINAL_STATES.has(this._state)) {
      throw new InvalidTaskRunTransitionError(`Illegal transition: cannot abandon from terminal state ${this._state}`);
    }
    this._state = "abandoned";
  }

  markUnconfirmed(): void {
    if (this._state !== "intent" && this._state !== "stopping" && this._state !== "draining") {
      throw new InvalidTaskRunTransitionError(`Illegal transition: cannot markUnconfirmed from state ${this._state}`);
    }
    this._state = "unconfirmed";
  }

  assertWorkspaceHasNoGit(rootEntries: readonly string[]): void {
    if (rootEntries.includes(".git")) {
      throw new InvalidTaskRunTransitionError("INV-TR-4: workspace root must never contain a .git entry");
    }
  }

  assertTreeAllowed(treeHash: string, registeredTrees: readonly string[]): void {
    if (!registeredTrees.includes(treeHash)) {
      throw new InvalidTaskRunTransitionError("INV-TR-5: sandbox_unavailable (tree is not registered in TRUSTED.lock)");
    }
  }

  assertCanSignal(evidence: SignalOwnershipEvidence): void {
    if (evidence.pgid !== evidence.recordedPgid || !evidence.hasEnvMarker) {
      throw new InvalidTaskRunTransitionError("INV-TR-8: cannot signal process with unproven TaskRun ownership");
    }
  }

  checkL0(observed: L0Observation): L0CheckResult {
    return evaluateL0Limits(observed, this._l0Config);
  }
}
