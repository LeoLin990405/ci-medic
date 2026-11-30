// Event-store port. Pseudocode source: docs/changes/c2-event-store/specs/store-port.md.
// One returned object implements this port, the audit reader, and the artifact methods.
import type { GoalDiagnosticsRecord } from "./goal-service-ports.js";

/** Structural abort signal. Node's AbortSignal satisfies this without a DOM lib. */
export interface StoreSignal {
  readonly aborted: boolean;
}

export interface Abortable {
  readonly signal?: StoreSignal;
}

/** Optional acknowledgement for a global kill after its durable member set is effective. */
export interface KillRequestOptions extends Abortable {
  readonly onRegistered?: (killId: string, goalIds: readonly string[]) => void;
}

export interface Lease {
  readonly holder: string;
  readonly epoch: number;
}

export interface FieldFailure {
  readonly path: string;
  readonly code?: string;
}

export type ArtifactKind = "ci_log" | "worker_output" | "diff" | "argv" | "context" | "trace";

export interface CreateGoalInput {
  readonly draft: Record<string, unknown>;
  readonly artifacts?: readonly { readonly kind: "ci_log" | "worker_output"; readonly sha256: string }[];
  readonly audit?: Record<string, unknown>;
  readonly stopped_draft?: Record<string, unknown>;
}

export interface GoalSnapshot {
  readonly events: readonly Record<string, unknown>[];
  readonly head: { readonly last_seq: number; readonly last_hash: string };
}

export type KillScope = "goal" | "global";
export type KillState = "registered" | "members_fixed" | "effective" | "completed";

export interface IncompleteKill {
  readonly kill_id: string;
  readonly scope: KillScope;
  readonly registered_at: string;
  readonly state: KillState;
  readonly pending_goal_ids: readonly string[];
}

export interface ProjectionUpdate {
  readonly state?: string;
  readonly size?: "small" | "large";
  readonly outcome?: string;
  readonly stop_reason?: string;
  readonly spent?: Record<string, unknown>;
  readonly needs_turn?: boolean;
  readonly projection_source?: "normal" | "emergency";
}

export interface EnqueueResult {
  readonly outbox_id: string;
  readonly duplicate: boolean;
  readonly rearmed: boolean;
}

export interface StoredEvent extends Record<string, unknown> {
  readonly duplicate: boolean;
}

export interface GoalTx {
  appendEvents(drafts: readonly Record<string, unknown>[], opts?: Abortable): Promise<StoredEvent[]>;
  updateGoalProjection(patch: ProjectionUpdate, opts?: Abortable): Promise<void>;
  upsertTaskProjection(task: Record<string, unknown>, opts?: Abortable): Promise<void>;
  enqueueCommand(
    command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string },
    opts?: Abortable,
  ): Promise<EnqueueResult>;
  scheduleTimer(
    timer: { key: string; due_in_ms: number; purpose: string; ref: string },
    opts?: Abortable,
  ): Promise<{ generation: number }>;
  cancelTimer(key: string, opts?: Abortable): Promise<void>;
  dueTimers(opts?: Abortable): Promise<readonly Record<string, unknown>[]>;
  markTimerFired(key: string, generation: number, opts?: Abortable): Promise<void>;
  getCursor(consumer: string, opts?: Abortable): Promise<number>;
  advanceCursor(consumer: string, seq: number, opts?: Abortable): Promise<void>;
  now(opts?: Abortable): Promise<string>;
  readGoal(opts?: Abortable): Promise<Record<string, unknown>>;
  listTasks(opts?: Abortable): Promise<readonly Record<string, unknown>[]>;
}

export interface EmergencyTx extends GoalTx {
  deadLetter(consumer: string, goal_seq: number, detector: string, opts?: Abortable): Promise<void>;
}

export interface ClaimedCommand {
  readonly claim_token: string;
  readonly goal_kill_requested: boolean;
  readonly spawn_intent_at: string | null;
  readonly spawn_host: string | null;
  readonly enqueued_event_id?: string;
  /** Persisted store timestamp for this claim; absent only on legacy test doubles. */
  readonly claimed_at?: string;
}

export type BeginSpawnResult =
  | { readonly ok: true; readonly already?: boolean }
  | {
      readonly ok: false;
      readonly reason:
        | "not_live"
        | "kill_requested"
        | "goal_terminal"
        | "stop_requested"
        | "budget_exhausted"
        | "wrong_kind";
    };

export type CompleteCommandResult =
  | { readonly ok: true; readonly replayed?: boolean }
  | { readonly ok: false; readonly reason: "stale_claim" };

export type FailCommandResult =
  | { readonly ok: true; readonly state: "pending" | "dead"; readonly replayed?: boolean }
  | { readonly ok: false; readonly reason: "stale_claim" };

export interface EventStore {
  start(): Promise<void>;
  dispose(): Promise<void>;

  createGoal(
    input: CreateGoalInput,
    limits: { max_active: number },
    opts?: Abortable,
  ): Promise<{ created: boolean; goal: Record<string, unknown>; events: readonly Record<string, unknown>[] }>;
  findGoalByExternalRef?(
    source: string,
    external_ref: string,
    opts?: Abortable,
  ): Promise<{ goal: Record<string, unknown>; request_hash: string } | null>;
  countActiveGoals?(opts?: Abortable): Promise<number>;
  getGoal(goal_id: string, opts?: Abortable): Promise<Record<string, unknown> | null>;
  getGoalDiagnostics?(goal_id: string, opts?: Abortable): Promise<GoalDiagnosticsRecord | null>;
  listGoalsToAdvance(holder: string, limit: number, opts?: Abortable): Promise<string[]>;
  listKillPending(opts?: Abortable): Promise<string[]>;

  requestKill(
    target: string,
    actor: string,
    kill_id: string,
    meta: { request_id: string; audit: Record<string, unknown> },
    opts?: KillRequestOptions,
  ): Promise<{ goal_ids: string[] }>;
  listIncompleteKills(opts?: Abortable): Promise<IncompleteKill[]>;
  takeOverForKill(goal_id: string, kill_id: string, taker: string, opts?: Abortable): Promise<{ epoch: number }>;
  resumeKill(kill_id: string, opts?: Abortable): Promise<{ goal_ids: string[] }>;

  withGoalTx<T>(goal_id: string, lease: Lease, fn: (tx: GoalTx) => T | Promise<T>, opts?: Abortable): Promise<T>;
  withEmergencyTx<T>(
    goal_id: string,
    lease: Lease,
    fn: (tx: EmergencyTx) => T | Promise<T>,
    opts?: Abortable,
  ): Promise<T>;

  readEvents(goal_id: string, after_seq: number, limit: number, opts?: Abortable): Promise<readonly Record<string, unknown>[]>;
  readSnapshot(goal_id: string, opts?: Abortable): Promise<GoalSnapshot | null>;
  subscribe(
    channel: "goal_events" | "commands_ready",
    onSignal: () => void,
    opts?: Abortable,
  ): Promise<() => void>;
  getTask(task_id: string, opts?: Abortable): Promise<Record<string, unknown> | null>;

  acquireLease(goal_id: string, holder: string, ttl_ms: number, opts?: Abortable): Promise<{ epoch: number } | null>;
  renewLease(goal_id: string, holder: string, epoch: number, ttl_ms: number, opts?: Abortable): Promise<boolean>;
  releaseLease(goal_id: string, holder: string, epoch: number, opts?: Abortable): Promise<boolean>;
  recordHeartbeat(host_id: string, opts?: Abortable): Promise<void>;
  schedulerAlive(window_s: number, opts?: Abortable): Promise<boolean>;

  claimCommands(
    query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number },
    opts?: Abortable,
  ): Promise<ClaimedCommand[]>;
  assertCommandLive(
    outbox_id: string,
    token: string,
    opts?: { readonly lock?: boolean; readonly signal?: StoreSignal },
  ): Promise<{ live: boolean; kill_requested: boolean; goal_terminal: boolean; stop_requested: boolean }>;
  beginSpawn(outbox_id: string, token: string, opts?: Abortable): Promise<BeginSpawnResult>;
  appendCommandEvents(
    outbox_id: string,
    token: string,
    drafts: readonly Record<string, unknown>[],
    opts?: Abortable,
  ): Promise<StoredEvent[]>;
  completeCommand(
    outbox_id: string,
    token: string,
    drafts: readonly Record<string, unknown>[],
    opts?: Abortable,
  ): Promise<CompleteCommandResult>;
  failCommand(
    outbox_id: string,
    token: string,
    failure: { retry_in_ms: number; error: string } | { dead: { error_code: string; error: string } },
    opts?: Abortable,
  ): Promise<FailCommandResult>;
  getCommand(outbox_id: string, opts?: Abortable): Promise<Record<string, unknown> | null>;
  findCommandByIdemKey(idem_key: string, opts?: Abortable): Promise<Record<string, unknown> | null>;

  noteDelivery(
    goal_id: string,
    lease: Lease,
    consumer: string,
    goal_seq: number,
    opts?: Abortable,
  ): Promise<{ count: number; consumed: boolean }>;
  countRecentEvents(
    goal_id: string,
    window_s: number,
    query: { exclude_types: readonly string[] },
    opts?: Abortable,
  ): Promise<{ count: number }>;
  revokeLease(goal_id: string, holder: string, epoch: number, opts?: Abortable): Promise<{ epoch: number }>;

  recordOperatorAction(
    action: { role: string; action: string; target: string; request_id: string; kill_id?: string },
    opts?: Abortable,
  ): Promise<string>;
  migrationStatus(opts?: Abortable): Promise<{ current: string | null; latest: string | null; checksums_ok: boolean }>;
  appRoleCanMutateEvents(opts?: Abortable): Promise<boolean>;

  putBlob(bytes: Uint8Array, opts?: Abortable): Promise<{ sha256: string; bytes: number }>;
  putArtifact(
    goal_id: string,
    kind: ArtifactKind,
    bytes: Uint8Array,
    opts?: Abortable,
  ): Promise<{ sha256: string; bytes: number; duplicate: boolean }>;
  getArtifact(goal_id: string, sha256: string, opts?: Abortable): Promise<Uint8Array | null>;
}
