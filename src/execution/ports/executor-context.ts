// C4 CommandExecutor / ExecContext / LifetimeScope port definitions consumed by C6 executors (design D-1, D-11).
// Leaf port module.

export type CommandKind = "start_worker" | "stop_worker" | "run_review";

export interface EventDraft {
  readonly type: string;
  readonly v: 1;
  readonly actor: string;
  readonly task_id: string | null;
  readonly causation_id: string;
  readonly idem_key: string;
  readonly payload: Record<string, unknown>;
}

export interface ClaimedCommand<TPayload = Record<string, unknown>> {
  readonly outbox_id: string;
  readonly goal_id: string;
  readonly task_id: string;
  readonly kind: CommandKind;
  readonly payload: TPayload;
  readonly attempts: number;
  readonly claim_token: string;
  readonly claimed_at: string;
  readonly enqueued_event_id: string;
  readonly goal_kill_requested: boolean;
  readonly goal_terminal: boolean;
  readonly spawn_intent_at: string | null;
  readonly spawn_host: string | null;
}

export interface LivenessSnapshot {
  readonly live: boolean;
  readonly kill_requested: boolean;
  readonly goal_terminal: boolean;
  readonly stop_requested: boolean;
  readonly budgetExhausted?: boolean;
  readonly budget_exhausted?: boolean;
}

export type BeginSpawnResult =
  | { readonly ok: true; readonly already?: boolean }
  | { readonly ok: false; readonly reason: "not_live" | "kill_requested" | "goal_terminal" | "stop_requested" | "budget_exhausted" };

export interface GoalSnapshot {
  readonly goal_id: string;
  readonly target: {
    readonly kind: "local-fixture";
    readonly origin: "fixture" | "external";
    readonly fixture: string;
    readonly scenario: string | null;
    readonly base_commit: string;
    readonly allowed_scope: readonly string[];
    readonly manifest_sha256: string | null;
  };
  readonly acceptance: {
    readonly command_id: string;
    readonly argv_sha256: string;
  };
  readonly limits_snapshot: Record<string, number>;
  readonly flags_snapshot: Record<string, boolean>;
  readonly sandbox_kind: "container" | "worktree";
  readonly worker_kind: "claude-code" | "codex" | "mock";
}

export interface TaskContext {
  readonly task_id: string;
  readonly role: "worker" | "reviewer";
  readonly scope_globs: readonly string[];
  readonly start_command: {
    readonly outbox_id: string;
    readonly state: "pending" | "running" | "done" | "dead";
    readonly error_code: string | null;
    readonly spawn_intent_at: string | null;
    readonly spawn_host: string | null;
  } | null;
  readonly has_worker_started: boolean;
  readonly has_worker_exited: boolean;
  readonly has_review_started?: boolean;
  readonly has_review_result?: boolean;
  readonly review_context?: {
    readonly target_task_ids: readonly string[];
    readonly mode: "step" | "final";
    readonly plan_version: number;
    readonly head: string;
  };
}

export interface ArtifactPort {
  putArtifact(goalId: string, kind: string, bytes: Uint8Array): Promise<{ sha256: string; bytes: number; duplicate: boolean }>;
  getArtifact(goalId: string, sha256: string): Promise<Uint8Array>;
}

export interface Disposable {
  dispose(options?: { endedBy?: string; unconfirmed?: boolean; retainWorkspace?: boolean }): void | Promise<void>;
}

export interface LifetimeScope {
  register(disposable: Disposable): void;
}

export interface LoggerPort {
  debug(obj: unknown, msg?: string): void;
  info(obj: unknown, msg?: string): void;
  warn(obj: unknown, msg?: string): void;
  error(obj: unknown, msg?: string): void;
}

export interface AssertLiveOptions {
  readonly lock?: boolean;
}

export interface ExecContext {
  readonly holder: string;
  readonly host_id: string;
  readonly signal: { readonly aborted: boolean; addEventListener(type: "abort", fn: () => void): void; removeEventListener(type: "abort", fn: () => void): void };
  assertLive(opts?: AssertLiveOptions): Promise<LivenessSnapshot>;
  /**
   * R29-06: the executor may pass the remaining Stage-1 claim deadline and an abort signal so a hung
   * beginSpawn is cancelled at the unified claim deadline and a late intent commit is never adopted.
   */
  beginSpawn(opts?: { readonly signal?: ExecContext["signal"]; readonly deadlineMs?: number }): Promise<BeginSpawnResult>;
  appendProgress(drafts: readonly EventDraft[]): Promise<void>;
  onWake(cb: () => void): () => void;
  pause(point: string): Promise<void>;
  hit?(point: string): void;
  nowMs(): Promise<number>;
  getGoalSnapshot(): Promise<GoalSnapshot>;
  getTaskContext(taskId: string): Promise<TaskContext | null>;
  readonly artifacts: ArtifactPort;
  readonly logger: LoggerPort;
  readonly scope: LifetimeScope;
}

export interface PriorTrace {
  readonly spawn_intent_at: string | null;
  readonly spawn_host: string | null;
  readonly events_for_outbox: ReadonlyArray<{ readonly type: string; readonly payload: Record<string, unknown> }>;
}

export type Completion =
  | { readonly kind: "complete"; readonly drafts: EventDraft[] }
  | { readonly kind: "retry"; readonly error: string }
  | { readonly kind: "dead"; readonly error: string; readonly error_code: "executor_failed" | "sandbox_unavailable" | "claims_exhausted" | "worker_unconfirmed" }
  | { readonly kind: "abandoned" };

export class StaleClaimError extends Error {
  readonly code = "StaleClaim";
  constructor(message = "stale claim") {
    super(message);
    this.name = "StaleClaim";
  }
}

export class PermanentExecutorError extends Error {
  readonly error_code: "executor_failed" | "sandbox_unavailable" | "claims_exhausted" | "worker_unconfirmed";
  constructor(
    errorCode: "executor_failed" | "sandbox_unavailable" | "claims_exhausted" | "worker_unconfirmed",
    message: string,
  ) {
    super(message);
    this.name = "PermanentExecutorError";
    this.error_code = errorCode;
  }
}

export class TransientExecutorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TransientExecutorError";
  }
}

export interface CommandExecutor<TPayload = Record<string, unknown>> {
  readonly kind: CommandKind;
  readonly hard_deadline_ms: number;
  /** R29-06: unified Stage-1 (pre-reads / workcopy / beginSpawn) claim deadline, when applicable. */
  readonly stage1_deadline_ms?: number;
  execute(cmd: ClaimedCommand<TPayload>, ctx: ExecContext): Promise<Completion>;
  recover(cmd: ClaimedCommand<TPayload>, prior: PriorTrace, ctx: ExecContext): Promise<Completion>;
  cleanup(cmd: ClaimedCommand<TPayload>, ctx: ExecContext): Promise<{ confirmed_gone: boolean }>;
}
