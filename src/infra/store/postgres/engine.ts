// Production Postgres store. Business checks use the shared C1 helpers.
// Each write is SQL in a transaction. A mock client can record that SQL.
// Kill registration, effect and crash recovery are durable. Takeover interrupts
// the exact authorized database blocker before fencing its lease epoch.

import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import type {
  Abortable,
  BeginSpawnResult,
  ClaimedCommand,
  CompleteCommandResult,
  CreateGoalInput,
  EmergencyTx,
  EnqueueResult,
  EventStore,
  FailCommandResult,
  GoalSnapshot,
  GoalDiagnosticsRecord,
  IncompleteKill,
  KillRequestOptions,
  Lease,
  ProjectionUpdate,
  StoredEvent,
} from "../../../orchestration/index.js";
import { checkResultBatch, genesisHash, writePipeline } from "../../../shared-kernel/index.js";
import {
  assertEmergencyCommit,
  assertEmergencyEvent,
  assertEmergencyOrder,
  assertEmergencyProjectionKeys,
  assertEmergencyProjectionPatch,
  deadLetterFacts,
} from "../common/emergency.js";
import type { CommandKind, StoreEntry } from "../common/entry-matrix.js";
import { assertCommandEntry } from "../common/entry-matrix.js";
import { commandFingerprint } from "../common/fingerprint.js";
import { newEventId, newGoalId, newOutboxId } from "../common/ids.js";
import {
  assertArtifactKind,
  assertCommandIdentity,
  assertEventDraftClear,
  assertNoSecret,
  assertPayloadClear,
  assertProjectionClear,
  assertSpent,
  assertStructural,
  bindKillAudit,
  canonicalDraft,
  completeParamsDigest,
  lastParamsDigest,
  replayDigestMatches,
  prepareArtifactText,
  prepareAudit,
  prepareEvent,
  prepareLastError,
  prepareTaskProjection,
  replayHmacKeyOf,
  type CommandFailure,
  type EventDraft,
  type PreparedAudit,
  type PreparedEvent,
} from "../common/prepare.js";
import {
  Aborted,
  ArtifactCorrupt,
  CursorRegression,
  EntryNotAllowed,
  GoalNotFound,
  GoalTerminal,
  IdempotencyConflict,
  InvalidEvent,
  KillRequested,
  LeaseLost,
  ProjectionMismatch,
  StaleClaim,
  StoreError,
  StoreUnavailable,
  TooManyActiveGoals,
  TransactionClosed,
} from "../errors.js";
import { MigrationRefused } from "../migrate.js";
import { TAKEOVER_LOCK_TIMEOUT_MS, TAKEOVER_MIN_TX_AGE_MS, TAKEOVER_WAIT_MS } from "../takeover.js";
import { decodeGoalDiagnosticsRow, SQL_GOAL_DIAGNOSTICS } from "./diagnostics.js";
import { ARTIFACT_IO_BUDGET_MS, DiskArtifacts } from "./disk.js";
import {
  SQL_ACQUIRE_LEASE,
  SQL_ADVANCE_CURSOR,
  SQL_ADVANCE_TX_GUARD,
  SQL_APP_NAME,
  SQL_ARTIFACT_ROW,
  SQL_BLOB_LEASE,
  SQL_BLOB_LEASE_LIVE,
  SQL_BLOB_LOCK,
  SQL_BLOB_TENANT,
  SQL_BLOB_UPLOAD,
  SQL_BLOB_UPLOAD_LIVE,
  SQL_BLOB_UPLOAD_RECLAIM,
  SQL_BULKHEAD_LOCK,
  SQL_CANCEL_TIMER,
  SQL_CLAIM,
  SQL_COMMAND_BY_IDEM,
  SQL_COMMAND_BY_KIND,
  SQL_COUNT_ACTIVE,
  SQL_CURSOR,
  SQL_DEAD_LETTER,
  SQL_DEAD_LETTER_EXISTS,
  SQL_DELIVERY,
  SQL_DELIVERY_COUNT,
  SQL_DUE_TIMERS,
  SQL_EVENT_SEQ,
  SQL_EXIT_REASON,
  SQL_FIND_REF,
  SQL_FIND_REF_ANY,
  SQL_FIND_SUBMISSION,
  SQL_FIRE_TIMER,
  SQL_GOAL_COMMANDS,
  SQL_GOAL_EXISTS,
  SQL_HEAD,
  SQL_HANDOVER_STOP,
  SQL_HEARTBEAT,
  SQL_IDEMPOTENT_EVENT,
  SQL_INSERT_ARTIFACT,
  SQL_INSERT_AUDIT,
  SQL_INSERT_COMMAND,
  SQL_INSERT_EVENT,
  SQL_INSERT_REF,
  SQL_KILL_COMPLETE,
  SQL_KILL_AUDIT_LOOKUP,
  SQL_KILL_CONTEXT_FILL,
  SQL_KILL_CONTEXT_RESTORE,
  SQL_KILL_GLOBAL_COMPLETE,
  SQL_KILL_GLOBAL_EFFECTIVE,
  SQL_KILL_GLOBAL_GOALS,
  SQL_KILL_GLOBAL_ADMISSION_PENDING,
  SQL_KILL_GLOBAL_MEMBERS_FIXED,
  SQL_KILL_FLAG,
  SQL_KILL_INSERT,
  SQL_KILL_LOCK,
  SQL_KILL_LOOKUP,
  SQL_KILL_MEMBER_COMPLETE,
  SQL_KILL_MEMBER_INSERT,
  SQL_KILL_MEMBER_LOCK,
  SQL_KILL_TAKEOVER_AUTH,
  SQL_KILL_TAKEOVER_LEASE,
  SQL_INTERRUPT_KILL_BLOCKER,
  SQL_KILL_MEMBER_WAIT_TIMEOUT,
  SQL_KILL_MEMBER_ROWS,
  SQL_KILL_MEMBERS,
  SQL_KILL_PENDING_MEMBERS,
  SQL_KILL_FLAG_MANY,
  SQL_LIST_INCOMPLETE_KILLS,
  SQL_LAST_EVENT_ID,
  SQL_LEASE,
  SQL_LEASE_PRESENT,
  SQL_LEASE_SHARE,
  SQL_LEASE_SIZE,
  SQL_LIST_ADVANCE,
  SQL_LIST_KILL_PENDING,
  SQL_LIVE,
  SQL_LOCK_COMMAND,
  SQL_LOCK_COMMAND_BY_IDEM,
  SQL_IDLE_TX_TIMEOUT,
  SQL_LOCK_GOAL,
  SQL_LOCK_GOAL_FOR_ADVANCE,
  SQL_READ_GOAL_VIEW,
  SQL_LOCK_GOAL_NOWAIT,
  SQL_LOCK_GOAL_SHARE,
  SQL_LOCK_TIMEOUT,
  SQL_TAKEOVER_LOCK_TIMEOUT,
  SQL_MARK_CLAIMED,
  SQL_MARK_DEAD,
  SQL_MARK_DEAD_REAP,
  SQL_MARK_DONE,
  SQL_MARK_RETRY,
  SQL_MARK_SPAWN,
  SQL_NOTIFY,
  SQL_NOW,
  SQL_PEEK_GOAL,
  SQL_READ_ALL_EVENTS,
  SQL_READ_EVENTS,
  SQL_REAP_CANDIDATES,
  SQL_REAP_RECHECK,
  SQL_REARM_STOP,
  SQL_RECENT_EVENTS,
  SQL_RECLAIM_CANDIDATES,
  SQL_RECLAIM_ONE,
  SQL_RELEASE_LEASE,
  SQL_RELEASE_SLOT,
  SQL_RENEW_LEASE,
  SQL_REVOKE_LEASE,
  SQL_ROOT_EVENT,
  SQL_SCHEDULER_ALIVE,
  SQL_SEEN_TYPE,
  SQL_CANCEL_BACKEND,
  SQL_STATEMENT_TIMEOUT,
  SQL_SLOT_COUNT,
  SQL_STOP_CANDIDATE_STATUS,
  SQL_STOP_EXISTS,
  SQL_STOP_TASKS,
  SQL_TERMINAL_EVENT,
  SQL_TIMER,
  SQL_TOUCH_HEAD,
  SQL_UNREF_BYTES,
  SQL_TASK_OWNER,
  SQL_UPSERT_TASK,
  SQL_UPSERT_TIMER,
  SQL_WORKER_TASKS,
} from "./sql.js";

export interface PgQueryable {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: readonly Record<string, unknown>[] }>;
  /** Present on a real client. Query fences and stubs omit it. */
  end?(): Promise<void>;
}

interface SessionPin {
  readonly client: PgQueryable;
  readonly inTransaction: boolean;
  /** Pool client that owns the session. A query fence must not hide it. */
  dedicated?: PgQueryable;
  signal?: WaitSignal;
  pid?: number;
  /** Client-side per-query deadline. A half-open socket gets no answer from the server. */
  queryBudgetMs?: number;
  /** Absolute deadline shared by a bounded multi-statement operation. */
  deadlineAt?: number;
}

interface CommitState {
  /** Set only after COMMIT has actually been handed to the driver. */
  commitSent: boolean;
}

interface AbortControl {
  readonly signal: WaitSignal;
  abort(): void;
}

interface ArtifactBudget extends CommitState {
  readonly deadline: number;
  readonly controller: AbortControl;
}

/**
 * Stop-lane and kill/bypass-lane queries answer fast or the session is
 * evicted; statement_timeout alone cannot bound a half-open socket. Kill
 * polling shares the budget: a borrowed bypass connection that never answers
 * SQL must not hide a committed kill behind an unbounded wait (R12-02).
 */
const STOP_QUERY_BUDGET_MS = 1000;
const DIAGNOSTICS_QUERY_BUDGET_MS = 5000;
/** Global admission can wait for a Goal lock within this outer bound. */
const GLOBAL_KILL_G2_BUDGET_MS = 4500;
const TAKEOVER_QUERY_BUDGET_MS = TAKEOVER_LOCK_TIMEOUT_MS + 1000;
const TAKEOVER_RECHECK_MS = 125;
const TAKEOVER_LEASE_MS = 10_000;
/**
 * COMMIT confirmation on lanes without a stop budget. Slightly above the
 * server statement_timeout (5000 ms), so a healthy but slow commit is never
 * evicted, while a half-open socket cannot hold the serialized tail forever.
 */
const COMMIT_BUDGET_MS = 5500;
/** Per-LISTEN statement cap inside a candidate's slice of the recovery round. */
const LISTEN_QUERY_BUDGET_MS = 300;
/** C2-NOTIFY-01: one end-to-end recovery round (handshakes, LISTENs, cleanup) stays inside one second. */
const RELISTEN_ROUND_MS = 1000;
/**
 * One candidate may not consume the whole round: a hung first-candidate
 * handshake must leave room to fail over to a healthy endpoint inside the
 * same one-second budget (R12-06).
 */
const LISTEN_CANDIDATE_MS = 250;
/** Cleanup of a lost listen candidate. Two failures must still leave a third inside the round. */
const LISTEN_CLEANUP_MS = 80;
/** BEGIN on a lane that has no tighter query budget. A half-open socket must not sit forever. */
const BEGIN_BUDGET_MS = 1000;

export interface PgLease {
  readonly client: PgQueryable;
  release(reason?: unknown, retire?: boolean): void;
}

export type PoolKind = "general" | "bypass" | "stop" | "cancel";

export interface PgLane {
  checkout?: () => PgQueryable | Promise<PgQueryable>;
  lease?: (kind: PoolKind) => Promise<PgLease>;
}

export interface PgListen extends PgQueryable {
  on(event: "notification", listener: (message: { channel?: string; payload?: string }) => void): void;
  on(event: "error", listener: (error: unknown) => void): void;
  on(event: "end", listener: () => void): void;
  connect?(): Promise<void>;
  end?(): Promise<void>;
}

/** EventEmitter-style surgical removal, when the client offers it. */
type ListenerRemover = (event: string, listener: (...args: never[]) => void) => void;

export interface PgListenHost {
  factory?: () => PgListen;
  replace?: (listen: PgListen) => void;
  /** Drop a listen client that did not win, including its boot set entry. */
  release?: (listen: PgListen) => void;
  openPrimary?: () => PgQueryable | Promise<PgQueryable>;
  replacePrimary?: (client: PgQueryable) => void;
}

export interface PgHooks {
  afterSeqAllocated?: () => void | Promise<void>;
  beforeFenceCheck?: () => void | Promise<void>;
  afterBulkheadCount?: () => void | Promise<void>;
  afterAdmissionCount?: () => void | Promise<void>;
  beforeCommandDone?: () => void | Promise<void>;
  afterKillMemberCommit?: () => void | Promise<void>;
  afterKillStepCommit?: (step: { readonly step: string; readonly goal_id?: string }) => void | Promise<void>;
  afterGlobalMembersSelected?: () => void | Promise<void>;
  inAdvanceFn?: () => void | Promise<void>;
  beforeBlobReclaim?: () => void | Promise<void>;
  beforeCreateArtifactCheck?: () => void | Promise<void>;
  beforeArtifactRename?: () => void | Promise<void>;
  afterArtifactRename?: () => void | Promise<void>;
  beforeCommit?: () => void | Promise<void>;
}

const AUDIT_TYPES = new Set([
  "worker.output", "worker.progress", "worker.exited", "task.evidence", "review.started",
  "review.passed", "review.rejected", "outbox.dead", "operator.kill", "guard.escalated",
]);
const COMMAND_KINDS = new Set(["start_worker", "stop_worker", "run_review"]);
const DEFAULT_BLOB_LIMIT = 64 * 1024 * 1024;
const SHA = /^[0-9a-f]{64}$/;

// C1 on this branch has no (stop_worker claim, start_worker target) branch.
// Probe once. A later C1 that accepts the real stop claim turns the fallback off.
const R22_STOP_CLAIM_MISSING = ((): boolean => {
  // The pre-merge checker type has no task_id. A variable keeps the field at runtime.
  const probeClaim: { kind: string; outbox_id: string; task_id: string } = {
    kind: "stop_worker",
    outbox_id: "o_01JD00000000000000000000B1",
    task_id: "t_01JD00000000000000000000T1",
  };
  const verdict = checkResultBatch(
    probeClaim,
    {
      kind: "start_worker",
      outbox_id: "o_01JD00000000000000000000B2",
      state: "dead",
      error_code: "claims_exhausted",
      spawn_intent_at: "2026-11-28T00:00:00.000Z",
      worker_started: true,
      has_result: false,
      task_id: "t_01JD00000000000000000000T1",
    },
    [{
      type: "worker.exited",
      outbox_id: "o_01JD00000000000000000000B2",
      task_id: "t_01JD00000000000000000000T1",
      reason: "crashed",
      exit_code: null,
    }],
  );
  return !("ok" in verdict) && verdict.code === "correlation_must_be_target";
})();

function checkWorkerExitBatch(
  claim: { kind: string; outbox_id: string; task_id: string },
  target: Record<string, unknown>,
  events: Array<Record<string, unknown>>,
): ReturnType<typeof checkResultBatch> {
  const direct = checkResultBatch(claim, target, events);
  if (!R22_STOP_CLAIM_MISSING || "ok" in direct || direct.code !== "correlation_must_be_target") return direct;
  const outboxId = target["outbox_id"];
  const taskId = target["task_id"];
  const fallbackClaim: { kind: string; outbox_id: string; task_id: string } = {
    kind: "start_worker",
    outbox_id: typeof outboxId === "string" ? outboxId : claim.outbox_id,
    task_id: typeof taskId === "string" ? taskId : claim.task_id,
  };
  return checkResultBatch(fallbackClaim, target, events);
}

interface Staged {
  readonly envelope: Record<string, unknown>;
  readonly fingerprint: string;
}

interface GoalSnap {
  id: string;
  state: string;
  outcome: string | null;
  stop_reason: string | null;
  last_seq: number;
  last_hash: string;
  kill_requested: boolean;
  spent: Record<string, unknown>;
  budget: Record<string, unknown>;
  terminal: boolean;
}

interface CommandSnap {
  id: string;
  goal_id: string;
  task_id: string;
  kind: string;
  state: string;
  claim_token: string | null;
  attempts: number;
  slot_held: boolean;
  spawn_intent_at: string | null;
  last_error: string | null;
  error_code: string | null;
  last_outcome: string | null;
  last_params_sha256: string | null;
  last_claim_token: string | null;
  idem_key: string;
  payload: Record<string, unknown>;
  fingerprint: string;
  rearm_count: number;
  fresh: boolean;
}

interface TxState {
  poisoned: boolean;
  notifyGoal: boolean;
  notifyCommands: boolean;
  goalId: string;
  tenant: string;
  snap: GoalSnap | null;
  staged: Staged[];
  projection: ProjectionUpdate;
  initialTerminal: boolean;
  cursors: Map<string, number>;
  dead: Set<string>;
  commands: CommandSnap[];
  commandWrites: boolean;
  guardCommit?: () => Promise<void>;
}

type Failure = CommandFailure;
type Mode = "normal" | "emergency";

const shutdowns = new WeakMap<object, () => Promise<void>>();
const disposingMarks = new WeakMap<object, () => void>();
/** Clients whose end() was called. The value is that close. */
const closing = new WeakMap<object, Promise<void>>();
/** Clients whose close did not settle in time. Their socket is destroyed and nothing waits for them any more. */
const abandoned = new WeakSet<object>();
/** How long a close may take before the underlying stream is destroyed. */
const END_BUDGET_MS = 100;

/**
 * Close a pg client once. A second call, including one from its own `end`
 * handler, does nothing. The returned promise settles when end() does, or at
 * once for a client that is already closing or has no end().
 */
export function endClientOnce(client: { end?: () => Promise<void> } | undefined): Promise<void> {
  if (client === undefined || closing.has(client) || client.end === undefined) return Promise.resolve();
  let finish = (): void => undefined;
  const job = new Promise<void>((resolve) => {
    finish = resolve;
  });
  closing.set(client, job);
  try {
    Promise.resolve(client.end()).then(finish, finish);
  } catch {
    // The socket is already gone.
    finish();
  }
  return job;
}

/**
 * Close a client once, within a budget. end() on a dead connection may never
 * settle. Past the budget the underlying stream is destroyed and the client
 * is left alone. relisten() and shutdown() close through this, so one dead
 * listen client cannot hold a reconnect or dispose() for good.
 */
export async function endClientWithin(client: { end?: () => Promise<void> } | undefined, budgetMs = END_BUDGET_MS): Promise<void> {
  if (client === undefined || abandoned.has(client)) return;
  void endClientOnce(client);
  const job = closing.get(client);
  if (job === undefined) return;
  if ((await settledInTime(job, budgetMs)) === "timeout") {
    abandoned.add(client);
    destroySocket(client);
  }
}

type Settled = "resolved" | "rejected" | "timeout";

function settledInTime(pending: Promise<unknown>, budgetMs: number): Promise<Settled> {
  if (!(budgetMs > 0)) return Promise.resolve("timeout");
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve("timeout");
    }, budgetMs);
    pending.then(() => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve("resolved");
    }, () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve("rejected");
    });
  });
}

function destroySocket(client: object): void {
  const raw = client as { connection?: { stream?: { destroy?: () => void }; socket?: { destroy?: () => void } } };
  raw.connection?.stream?.destroy?.();
  raw.connection?.socket?.destroy?.();
}

export function shutdownPostgresEngine(store: object): Promise<void> {
  const run = shutdowns.get(store);
  if (run === undefined) return Promise.resolve();
  return run();
}

/** Synchronous. Close calls this before it ends sockets, so an end event cannot reconnect. */
export function markPostgresDisposing(store: object): void {
  disposingMarks.get(store)?.();
}

export function bindPostgres(
  store: EventStore,
  client: PgQueryable,
  config: unknown,
  hooks?: PgHooks,
  listen?: PgListen,
  lane?: PgLane,
  host?: PgListenHost,
): void {
  const backend = new PgBackend(client, config, hooks, listen, lane, host);
  backend.bind(store);
  disposingMarks.set(store, () => backend.markDisposing());
  shutdowns.set(store, () => backend.shutdown());
}

/** Session settings that are not migrations. */
export async function applySessionSettings(client: PgQueryable, config: unknown): Promise<void> {
  const name = textField(config, "application_name");
  if (name !== undefined) await client.query(SQL_APP_NAME, [name]);
  await client.query(SQL_STATEMENT_TIMEOUT);
  await client.query(SQL_IDLE_TX_TIMEOUT);
}

const FATAL_PRIMARY = new Set([
  "ECONNRESET", "ECONNREFUSED", "EPIPE", "ETIMEDOUT",
  "57P01", "57P02", "57P03", "08000", "08001", "08003", "08004", "08006", "08007",
]);

/** Errors thrown by the pg driver at the db.query boundary, tagged so guard can
 * normalize them without swallowing a caller fn error that happens to carry a code. */
const driverErrors = new WeakSet<object>();

function markDriverError(error: unknown): void {
  if (typeof error === "object" && error !== null) driverErrors.add(error);
}

function isDriverError(error: unknown): boolean {
  return typeof error === "object" && error !== null && driverErrors.has(error);
}

class PgBackend {
  private db: PgQueryable;
  private readonly disk: DiskArtifacts;
  private listen: PgListen | undefined;
  private readonly listenFactory: (() => PgListen) | undefined;
  private readonly replaceListen: ((listen: PgListen) => void) | undefined;
  private readonly releaseListen: ((listen: PgListen) => void) | undefined;
  private readonly openPrimary: (() => PgQueryable | Promise<PgQueryable>) | undefined;
  private readonly replacePrimary: ((client: PgQueryable) => void) | undefined;
  private readonly hooks: PgHooks | undefined;
  private readonly tenant: string;
  private readonly known: readonly string[];
  private readonly replayKey: Uint8Array | string | undefined;
  private readonly maxRunning: number;
  private readonly hostId: string;
  private readonly blobLimit: number;
  private readonly checkout: (() => PgQueryable | Promise<PgQueryable>) | undefined;
  private readonly lease: ((kind: PoolKind) => Promise<PgLease>) | undefined;
  private readonly clients = new AsyncLocalStorage<SessionPin>();
  private readonly pids = new WeakMap<PgQueryable, number>();
  private readonly evictedTx = new WeakSet<PgQueryable>();
  private readonly cancelDeadlines = new WeakMap<PgQueryable, number>();
  private backendPid: number | undefined;
  private tail: Promise<unknown> = Promise.resolve();
  private listening = false;
  private recovering = false;
  private disposing = false;
  private recoverAgain = false;
  private listenEpoch = 0;
  private reapFlight = false;
  /** Stop rows whose COMMIT ack was lost. Bounded; the token never reached a caller. */
  private readonly uncertainStopClaims = new Map<string, { id: string; holder: string; tokens: string[] }>();
  private primarySwap: Promise<boolean> | undefined;
  private disposeOnce: Promise<void> | undefined;
  private recoverHandle: Promise<void> | undefined;
  private reconnectTimer: number | undefined;
  private readonly wakeRetry: Array<() => void> = [];
  private readonly racedClients = new Set<PgListen>();
  private readonly boundClients = new WeakSet<PgListen>();
  private readonly droppedListen = new WeakSet<PgListen>();
  /** C2's own callbacks per listen client, so detach can remove exactly them. */
  private readonly listenHandlers = new WeakMap<PgListen, {
    notification: (message: { channel?: string; payload?: string }) => void;
    error: () => Promise<void>;
    end: () => Promise<void>;
  }>();
  private readonly listeners: Record<"goal_events" | "commands_ready", Set<(goalId?: string) => void>> = {
    goal_events: new Set(),
    commands_ready: new Set(),
  };

  constructor(
    client: PgQueryable,
    config: unknown,
    hooks: PgHooks | undefined,
    listen: PgListen | undefined,
    lane?: PgLane,
    host?: PgListenHost,
  ) {
    this.db = client;
    this.checkout = lane?.checkout;
    this.lease = lane?.lease;
    this.hooks = hooks;
    this.listen = listen;
    this.listenFactory = host?.factory;
    this.replaceListen = host?.replace;
    this.releaseListen = host?.release;
    this.openPrimary = host?.openPrimary;
    this.replacePrimary = host?.replacePrimary;
    this.watchPrimary(client);
    const record = recordOf(config);
    const dir = typeof record["data_dir"] === "string" ? record["data_dir"] : "data";
    this.tenant = typeof record["tenant_id"] === "string" ? record["tenant_id"] : "default";
    this.known = secretsOf(record);
    this.replayKey = replayHmacKeyOf(record["replayHmacKey"] ?? record["replay_hmac_key"]);
    const max = record["max_running_start_worker"];
    this.maxRunning = typeof max === "number" ? max : 1000;
    this.hostId = configuredHost(record, this.known, "host");
    this.disk = new DiskArtifacts(dir, this.hostId, hooks);
    const limit = record["unreferenced_limit_bytes"];
    this.blobLimit = typeof limit === "number" ? limit : DEFAULT_BLOB_LIMIT;
  }

  goalTenant(): string {
    return this.tenant;
  }

  bind(store: EventStore): void {
    (store as EventStore & { bound_tenant_id?: string }).bound_tenant_id = this.tenant;
    const run = <T>(fn: () => Promise<T>, signal?: WaitSignal): Promise<T> => this.guard(() => this.serialize(fn, signal));
    const general = <T>(fn: () => Promise<T>, signal?: WaitSignal): Promise<T> =>
      this.guard(() => this.onPool("general", fn, signal));
    const fenced = <T>(fn: () => Promise<T>, signal?: WaitSignal): Promise<T> => this.lease !== undefined ? general(fn, signal) : run(fn, signal);
    const bypass = <T>(fn: () => Promise<T>, signal?: WaitSignal): Promise<T> => this.guard(() => this.onPool("bypass", fn, signal));
    const stopLane = <T>(fn: () => Promise<T>, signal?: WaitSignal): Promise<T> => this.guard(() => this.onPool("stop", fn, signal));
    store.createGoal = (input, limits, opts) => general(() => this.createGoal(input, limits, opts), signalOf(opts));
    store.findGoalByExternalRef = (source, externalRef, opts) => general(
      () => this.findGoalByExternalRef(source, externalRef), signalOf(opts),
    );
    store.countActiveGoals = (opts) => general(() => this.countActiveGoals(), signalOf(opts));
    store.getGoal = (goalId) => run(() => this.getGoal(goalId));
    store.getGoalDiagnostics = (goalId, opts) => general(() => this.getGoalDiagnostics(goalId, signalOf(opts)), signalOf(opts));
    store.listGoalsToAdvance = (holder, limit) => run(() => this.listGoalsToAdvance(holder, limit));
    // Kill polling must never queue behind a Goal row lock held on the main
    // serialized connection: an unrelated acquireLease wait would hide a
    // committed kill. The bypass pool is independent and its checkout is bounded.
    store.listKillPending = (opts) => bypass(() => this.listKillPending(), signalOf(opts));
    store.requestKill = (target, actor, killId, meta, opts) => {
      return bypass(() => this.requestKill(target, actor, killId, meta, opts), signalOf(opts));
    };
    store.listIncompleteKills = (opts) => bypass(() => this.listIncompleteKills(), signalOf(opts));
    store.takeOverForKill = (goalId, killId, taker, opts) =>
      bypass(() => this.takeOverForKill(goalId, killId, taker, opts), signalOf(opts));
    store.resumeKill = (killId, opts) => bypass(() => this.resumeKill(killId, opts), signalOf(opts));
    store.withGoalTx = (goalId, lease, fn, opts) => this.guard(() =>
      this.onPool("general", () => this.withGoal(goalId, lease, fn, opts, "normal"), signalOf(opts), true));
    store.withEmergencyTx = (goalId, lease, fn, opts) =>
      general(() => this.withGoal(goalId, lease, fn, opts, "emergency"), signalOf(opts));
    store.readEvents = (goalId, after, limit) => fenced(() => this.readEvents(goalId, after, limit));
    store.readSnapshot = (goalId) => fenced(() => this.readSnapshot(goalId));
    store.subscribe = (channel, onSignal) => this.subscribe(channel, onSignal);
    store.getTask = (taskId) => run(() => this.getTask(taskId));
    store.acquireLease = (goalId, holder, ttl) => run(() => this.acquireLease(goalId, holder, ttl));
    store.renewLease = (goalId, holder, epoch, ttl) => run(() => this.renewLease(goalId, holder, epoch, ttl));
    store.releaseLease = (goalId, holder, epoch) => run(() => this.releaseLease(goalId, holder, epoch));
    store.recordHeartbeat = (hostId) => run(() => this.recordHeartbeat(hostId));
    store.schedulerAlive = (windowS) => run(() => this.schedulerAlive(windowS));
    const identity = store as EventStore & {
      ping: () => Promise<boolean>;
      getInstanceId: () => Promise<string>;
    };
    identity.ping = () => run(async () => {
      const rows = await this.q("SELECT 1 AS ok");
      return Number(rows[0]?.["ok"]) === 1;
    });
    identity.getInstanceId = () => run(async () => {
      const rows = await this.q(
        "SELECT current_database() AS db, oid::text AS oid FROM pg_database WHERE datname = current_database()",
      );
      const db = String(rows[0]?.["db"] ?? "");
      const oid = String(rows[0]?.["oid"] ?? "");
      if (!/^[A-Za-z0-9_]{1,63}$/.test(db) || !/^[0-9]{1,20}$/.test(oid)) {
        throw new StoreUnavailable();
      }
      return `postgres:${db}:${oid}`;
    });
    store.revokeLease = (goalId, holder, epoch, opts) => {
      const sig = signalOf(opts);
      if (stopped(sig)) return Promise.reject(new Aborted());
      return bypass(() => this.revokeLease(goalId, holder, epoch, sig), sig);
    };
    store.claimCommands = (query, opts) => {
      const stopEligible = query.kinds.includes("stop_worker");
      if (!stopEligible) return run(() => this.claimCommands(query, signalOf(opts)), signalOf(opts));
      // Reap waits on exhausted rows. It must not share the stop connection.
      this.scheduleReap();
      return this.guard(() => this.claimStopFirst(query, signalOf(opts)));
    };
    store.assertCommandLive = (outboxId, token, opts) => opts?.lock === true
      ? run(() => this.assertCommandLive(outboxId, token, opts), signalOf(opts))
      : stopLane(() => this.assertCommandLive(outboxId, token, opts), signalOf(opts));
    store.beginSpawn = (outboxId, token, opts) => fenced(() => this.beginSpawn(outboxId, token, opts), signalOf(opts));
    store.appendCommandEvents = (outboxId, token, drafts) => fenced(() => this.appendCommandEvents(outboxId, token, drafts));
    store.completeCommand = (outboxId, token, drafts, opts) => drafts.length === 0
      ? stopLane(() => this.completeCommand(outboxId, token, drafts, opts), signalOf(opts))
      : fenced(() => this.completeCommand(outboxId, token, drafts, opts), signalOf(opts));
    store.failCommand = (outboxId, token, failure) => fenced(() => this.failCommand(outboxId, token, failure));
    store.getCommand = (outboxId) => run(() => this.getCommand(outboxId));
    store.findCommandByIdemKey = (idemKey) => run(() => this.findCommand(idemKey));
    store.noteDelivery = (goalId, lease, consumer, seq) => run(() => this.noteDelivery(goalId, lease, consumer, seq));
    store.countRecentEvents = (goalId, windowS, query) => run(() => this.countRecent(goalId, windowS, query));
    store.recordOperatorAction = (action) => run(() => this.recordAudit(action));
    // The 10s artifact deadline starts here at the public port, before the call
    // queues behind the serialized connection, so a stuck queue head cannot
    // extend the caller's wait past the budget (R27-05).
    const artifact = <T>(fn: (deadline: number, signal?: WaitSignal, budget?: ArtifactBudget) => Promise<T>, caller?: WaitSignal): Promise<T> => {
      const deadline = Date.now() + ARTIFACT_IO_BUDGET_MS;
      const Controller = (globalThis as unknown as { AbortController?: new () => AbortControl }).AbortController;
      if (Controller === undefined) return Promise.reject(new StoreUnavailable());
      const controller = new Controller();
      const budget: ArtifactBudget = { deadline, controller, commitSent: false };
      // One signal covers caller cancellation and the shared deadline. The
      // deadline abort kills the helper so a hung open/cleanup cannot keep the
      // serialized queue (R29-03).
      const signal = combineSignals(caller, controller.signal);
      return this.guard(() => this.boundedArtifact(this.serialize(() => fn(deadline, signal, budget), signal), budget));
    };
    store.putBlob = (bytes, opts) => artifact((deadline, signal, budget) => this.putBlob(bytes, signal, deadline, budget), signalOf(opts));
    store.putArtifact = (goalId, kind, bytes, opts) => artifact((deadline, signal, budget) => this.putArtifact(goalId, kind, bytes, signal, deadline, budget), signalOf(opts));
    store.getArtifact = (goalId, sha, opts) =>
      artifact((deadline, signal) => this.getArtifact(goalId, sha, signal, deadline), signalOf(opts));
    const extra = store as EventStore & { reclaimBlobs: () => Promise<void> };
    extra.reclaimBlobs = () => this.reclaimBlobs();
  }

  private serialize<T>(fn: () => Promise<T>, signal?: WaitSignal): Promise<T> {
    const previous = this.tail;
    let dropped = false;
    let started = false;
    const job = new Promise<T>((resolve, reject) => {
      const fail = (): void => {
        if (dropped || started) return;
        // The body has not started. Nothing is open to roll back.
        dropped = true;
        reject(new Aborted());
      };
      const start = (): void => {
        if (dropped || stopped(signal)) {
          signal?.removeEventListener?.("abort", fail);
          fail();
          return;
        }
        // Once fn is running, the pin watches this signal and rolls back (or
        // evicts) before fn settles. Rejecting here would surface Aborted
        // before that ROLLBACK is visible. The listener stays so a queued
        // abort is not lost, but it does not settle this promise.
        started = true;
        fn().then((value) => {
          signal?.removeEventListener?.("abort", fail);
          if (dropped) return;
          resolve(value);
        }, (error: unknown) => {
          signal?.removeEventListener?.("abort", fail);
          if (dropped) return;
          dropped = true;
          reject(error);
        });
      };
      if (stopped(signal)) {
        fail();
        return;
      }
      signal?.addEventListener?.("abort", fail);
      previous.then(start, start);
    });
    this.tail = previous.then(() => (dropped || stopped(signal) ? undefined : job.then(() => undefined, () => undefined)));
    return job;
  }

  /**
   * Bound the whole artifact call — queue wait included — by the deadline set
   * at the public port. The serialized job keeps running (so the queue order
   * and any open transaction stay intact), but its body sees the spent deadline
   * and refuses to BEGIN or COMMIT late. A late settle is observed here so it
   * never surfaces as an unhandled rejection (R27-05).
   */
  private boundedArtifact<T>(pending: Promise<T>, budget: ArtifactBudget): Promise<T> {
    const remaining = budget.deadline - Date.now();
    if (!(remaining > 0)) {
      budget.controller.abort();
      void pending.catch(() => undefined);
      return Promise.reject(new StoreUnavailable());
    }
    void pending.catch(() => undefined);
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        // Abort the shared signal so the helper is killed and the queue head
        // settles. A COMMIT already dispatched is never reported as a plain
        // timeout (R29-03).
        budget.controller.abort();
        reject(budget.commitSent ? new StoreUnavailable({ commit_unknown: true }) : new StoreUnavailable());
      }, remaining);
      pending.then((value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      }, (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  private onLane<T>(fn: () => Promise<T>, signal?: WaitSignal): Promise<T> {
    if (this.checkout === undefined) return this.serialize(fn, signal);
    if (stopped(signal)) return Promise.reject(new Aborted());
    // checkout() may return the client itself. Promise.resolve adopts either shape;
    // calling .then on the raw value drops a synchronous lane (r2-b05).
    let pending: Promise<PgQueryable>;
    try {
      pending = Promise.resolve(this.checkout());
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise((resolve, reject) => {
      let settled = false;
      const fail = (): void => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener?.("abort", fail);
        reject(new Aborted());
      };
      signal?.addEventListener?.("abort", fail);
      if (stopped(signal)) {
        fail();
        return;
      }
      pending.then((client) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener?.("abort", fail);
        if (stopped(signal)) {
          reject(new Aborted());
          return;
        }
        const pin: SessionPin = { client, inTransaction: false };
        if (signal !== undefined) pin.signal = signal;
        this.clients.run(pin, fn).then(resolve, reject);
      }, (error: unknown) => {
        if (settled) return;
        settled = true;
        signal?.removeEventListener?.("abort", fail);
        reject(error);
      });
    });
  }

  private async onPool<T>(kind: PoolKind, fn: () => Promise<T>, signal?: WaitSignal, retire = false): Promise<T> {
    if (this.lease !== undefined) {
      const held = await this.acquireKind(kind, signal);
      let failure: unknown;
      try {
        if (stopped(signal)) throw new Aborted();
        const pin: SessionPin = { client: held.client, inTransaction: false };
        if (signal !== undefined) pin.signal = signal;
        if (kind === "stop" || kind === "bypass") pin.queryBudgetMs = STOP_QUERY_BUDGET_MS;
        return await this.clients.run(pin, fn);
      } catch (error) {
        failure = error;
        throw error;
      } finally {
        const reason = this.evictedTx.has(held.client) ? new Error("aborted_evict") : failure;
        // A session which ran an advance is a possible signal target. It
        // never executes another call, even if the advance committed first.
        held.release(reason, retire);
      }
    }
    if (kind !== "general" && this.checkout !== undefined) return this.onLane(fn, signal);
    return this.serialize(fn, signal);
  }

  private async acquireKind(kind: PoolKind, signal?: WaitSignal): Promise<PgLease> {
    try {
      return await this.acquire(kind, signal);
    } catch (error) {
      if ((kind === "stop" || kind === "cancel") && !(error instanceof StoreError)) {
        return this.acquire("bypass", signal);
      }
      throw error;
    }
  }

  private acquire(kind: PoolKind, signal?: WaitSignal): Promise<PgLease> {
    const lease = this.lease;
    if (lease === undefined) return Promise.reject(new StoreUnavailable());
    if (stopped(signal)) return Promise.reject(new Aborted());
    const pending = lease(kind);
    const listen = signal?.addEventListener;
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (ok: boolean, value: unknown): void => {
        if (settled) {
          if (ok) (value as PgLease).release();
          return;
        }
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener?.("abort", fail);
        if (ok) resolve(value as PgLease);
        else reject(value);
      };
      const fail = (): void => {
        pending.then((held) => held.release(), () => undefined);
        finish(false, new Aborted());
      };
      const timer = setTimeout(() => {
        pending.then((held) => held.release(), () => undefined);
        finish(false, new StoreUnavailable());
      }, 5000);
      if (listen !== undefined && signal !== undefined) listen.call(signal, "abort", fail);
      pending.then((held) => {
        // Abort already scheduled the one release. A second release returns a
        // client the caller no longer owns.
        if (settled) return;
        if (stopped(signal)) {
          held.release();
          finish(false, new Aborted());
          return;
        }
        finish(true, held);
      }, (error: unknown) => {
        finish(false, error);
      });
    });
  }

  private async guard<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof StoreError || error instanceof MigrationRefused) throw error;
      // Only driver-thrown errors are normalized. A caller fn error that happens
      // to carry a .code is not the driver's and must pass through untouched.
      if (isDriverError(error)) throw StoreUnavailable.wrap(error);
      throw error;
    }
  }

  private async q(sql: string, params: readonly unknown[] = []): Promise<readonly Record<string, unknown>[]> {
    const pin = this.clients.getStore();
    const rollback = isRollback(sql);
    if (pin?.inTransaction === true && stopped(pin.signal) && !rollback) {
      const dedicated = pin.dedicated ?? pin.client;
      this.armCancel(dedicated);
      throw new Aborted();
    }
    // Deadline is checked before the driver sees the statement (R25-01).
    const caps: number[] = [];
    if (!rollback && pin?.queryBudgetMs !== undefined) caps.push(pin.queryBudgetMs);
    if (!rollback && pin?.deadlineAt !== undefined) {
      const left = pin.deadlineAt - Date.now();
      if (!(left > 0)) throw new StoreUnavailable();
      caps.push(left);
    }
    const run = (): Promise<readonly Record<string, unknown>[]> => this.readQuery(pin, sql, params);
    let pending = run();
    // A pinned session honors the caller signal outside transactions too:
    // kill polling and the stop-lane liveness read are single statements whose
    // wait must end on abort, not only the in-tx statements (R12-02).
    if (!rollback && pin?.signal !== undefined) {
      pending = this.finishOrCancel(pending, pin.signal, pin.pid);
    }
    if (caps.length > 0) {
      let budget = caps[0] ?? 0;
      for (const cap of caps) if (cap < budget) budget = cap;
      return this.queryWithin(pending, budget, pin?.dedicated ?? pin?.client);
    }
    return pending;
  }

  /**
   * A client-side deadline for one statement. statement_timeout runs on the
   * server and cannot answer for a half-open socket, so the wait ends here:
   * the session is evicted and destroyed, and the driver's late answer or
   * rejection is handled by the wait below instead of crashing the host.
   */
  private queryWithin<T>(pending: Promise<T>, budgetMs: number, client: PgQueryable | undefined): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const evict = client === undefined ? Promise.resolve() : this.evictDedicated(client);
        void evict.then(() => {
          reject(new StoreUnavailable());
        }, () => {
          reject(new StoreUnavailable());
        });
      }, budgetMs);
      pending.then((value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      }, (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  /**
   * COMMIT with a client deadline and the caller's abort signal (R12-01).
   * BEGIN and the in-tx statements are already bounded; the confirmation is
   * the statement a half-open socket can drop last, leaving the sole stop
   * connection hung. A timeout or an abort while the confirmation is
   * outstanding evicts the session and reports commit_unknown: the commit may
   * already have landed, so no ROLLBACK is owed and the pool must never hand
   * this session out again. The stop lane reuses its 1 s query budget.
   */
  private async commitOrUnknown(pin: SessionPin | undefined, client: PgQueryable, state?: CommitState): Promise<void> {
    // Check the shared deadline before COMMIT is emitted. Once COMMIT has been
    // sent, every uncertain outcome is commit_unknown (R25-01, C2-PORT-02).
    const shared = pin?.deadlineAt === undefined ? undefined : pin.deadlineAt - Date.now();
    if (shared !== undefined && !(shared > 0)) throw new StoreUnavailable();
    const budget = shared === undefined
      ? (pin?.queryBudgetMs ?? COMMIT_BUDGET_MS)
      : Math.min(pin?.queryBudgetMs ?? shared, shared);
    const signal = pin?.signal;
    const pending = this.readQuery(pin, "COMMIT", []);
    // From here the server may commit even if the answer never arrives.
    if (state !== undefined) state.commitSent = true;
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const evictThen = (error: StoreUnavailable): void => {
          void this.evictDedicated(client).then(() => {
            reject(error);
          }, () => {
            reject(error);
          });
        };
        let timer: ReturnType<typeof setTimeout> | undefined;
        const onAbort = (): void => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          evictThen(new StoreUnavailable({ commit_unknown: true }));
        };
        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          signal?.removeEventListener?.("abort", onAbort);
          // COMMIT may already have landed; never report a plain StoreUnavailable.
          evictThen(new StoreUnavailable({ commit_unknown: true }));
        }, budget);
        signal?.addEventListener?.("abort", onAbort);
        // The driver's late answer or rejection is handled here, never left
        // to crash the host after the wait has already ended.
        pending.then(() => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          signal?.removeEventListener?.("abort", onAbort);
          // COMMIT is confirmed. A later non-DB cleanup timeout must not reuse
          // this flag and report commit_unknown for a committed transaction
          // (R30-04).
          if (state !== undefined) state.commitSent = false;
          resolve();
        }, (error: unknown) => {
          if (settled) return;
          settled = true;
          if (timer !== undefined) clearTimeout(timer);
          signal?.removeEventListener?.("abort", onAbort);
          reject(error);
        });
      });
    } catch (error) {
      await this.evictDedicated(client);
      this.scheduleSessionLoss(client, error);
      throw StoreUnavailable.wrap(error, { commit_unknown: true });
    }
  }

  private async readQuery(pin: SessionPin | undefined, sql: string, params: readonly unknown[]): Promise<readonly Record<string, unknown>[]> {
    const db = pin?.client ?? this.db;
    try {
      const result = await db.query(sql, params);
      return result.rows;
    } catch (error) {
      markDriverError(error);
      // A transaction stays on the session that opened it. Replaying the statement would commit it alone.
      if (pin?.inTransaction === true) throw error;
      if (db !== this.db || !fatalPrimary(error) || this.openPrimary === undefined) throw error;
      const swapped = await this.recoverPrimary(db);
      if (!swapped) throw error;
      try {
        const result = await this.db.query(sql, params);
        return result.rows;
      } catch (retryError) {
        markDriverError(retryError);
        throw retryError;
      }
    }
  }

  private watchPrimary(client: PgQueryable): void {
    const events = client as PgQueryable & { on?(event: "error" | "end", listener: () => void): void };
    events.on?.("error", () => {
      if (this.db !== client) return;
      void this.recoverPrimary(client);
    });
    events.on?.("end", () => {
      if (this.db !== client) return;
      void this.recoverPrimary(client);
    });
  }

  private recoverPrimary(dead: PgQueryable): Promise<boolean> {
    if (this.disposing || this.openPrimary === undefined) return Promise.resolve(false);
    if (this.db !== dead) return Promise.resolve(true);
    if (this.primarySwap !== undefined) return this.primarySwap;
    const swap = this.swapPrimary(dead).finally(() => {
      this.primarySwap = undefined;
    });
    this.primarySwap = swap;
    return swap;
  }

  private async swapPrimary(dead: PgQueryable): Promise<boolean> {
    if (this.db !== dead || this.openPrimary === undefined || this.disposing) return false;
    let created: PgQueryable;
    try {
      created = await this.openPrimary();
    } catch {
      return false;
    }
    if (this.disposing || this.db !== dead) {
      await endClientOnce(created);
      return this.db !== dead;
    }
    this.db = created;
    this.replacePrimary?.(created);
    this.watchPrimary(created);
    if (dead !== created) await endClientOnce(dead);
    return true;
  }

  runBound<T>(client: PgQueryable, fn: () => Promise<T>): Promise<T> {
    const current = this.clients.getStore();
    const pin: SessionPin = { client, inTransaction: current?.inTransaction === true };
    const dedicated = current?.dedicated ?? current?.client;
    if (dedicated !== undefined) pin.dedicated = dedicated;
    if (current?.signal !== undefined) pin.signal = current.signal;
    if (current?.pid !== undefined) pin.pid = current.pid;
    if (current?.queryBudgetMs !== undefined && current.client === client) pin.queryBudgetMs = current.queryBudgetMs;
    if (current?.deadlineAt !== undefined) pin.deadlineAt = current.deadlineAt;
    return this.clients.run(pin, fn);
  }

  private scheduleSessionLoss(client: PgQueryable, error: unknown): void {
    if (!fatalPrimary(error) || this.disposing) return;
    if (client === this.db) {
      if (this.openPrimary !== undefined) void this.recoverPrimary(client);
      return;
    }
    void endClientOnce(client);
  }

  /**
   * Roll back, and keep the session only when the server confirmed ROLLBACK.
   * A cancel budget that is already spent, a ROLLBACK that rejects, or one that
   * does not answer in time leaves a session that may still hold the transaction
   * and its row locks. That session is evicted, never returned to the pool.
   */
  private async rollback(): Promise<void> {
    const client = this.clients.getStore()?.client;
    if (client !== undefined && this.evictedTx.has(client)) return;
    // Every error-path ROLLBACK is bounded, even without a caller cancel: a
    // ROLLBACK on a half-open socket would otherwise hold the session forever.
    const deadline = client === undefined ? undefined : (this.cancelDeadlines.get(client) ?? this.armCancel(client));
    let confirmed = false;
    try {
      if (deadline === undefined || this.remaining(deadline) > 0) {
        const run = this.q("ROLLBACK");
        // The budget can run out between the check above and the wait below.
        // A ROLLBACK nobody waits for rejects once its session is evicted.
        void run.catch(() => undefined);
        // Without a cancel budget the driver decides how long ROLLBACK takes.
        // The answer still has to be a confirmation.
        confirmed = deadline === undefined
          ? await run.then(() => true, () => false)
          : await this.confirmedWithin(run, this.remaining(deadline));
      }
    } catch {
      confirmed = false;
    }
    if (!confirmed && client !== undefined) await this.evictDedicated(client);
  }

  private fresh(): TxState {
    return {
      poisoned: false,
      notifyGoal: false,
      notifyCommands: false,
      goalId: "",
      tenant: this.tenant,
      snap: null,
      staged: [],
      projection: {},
      initialTerminal: false,
      cursors: new Map(),
      dead: new Set(),
      commands: [],
      commandWrites: false,
    };
  }

  private async tx<T>(fn: (work: TxState) => Promise<T>, signal?: WaitSignal, deadlineAt?: number, state?: CommitState): Promise<T> {
    const current = this.clients.getStore();
    const client = current?.client ?? this.db;
    const pin: SessionPin = { client, inTransaction: true, dedicated: client };
    // BEGIN has to see the caller abort. The explicit argument wins; otherwise
    // the pool pin's signal is copied. The pre-COMMIT check in txOn stays inline.
    const inherited = signal ?? current?.signal;
    if (inherited !== undefined) pin.signal = inherited;
    if (current?.queryBudgetMs !== undefined) pin.queryBudgetMs = current.queryBudgetMs;
    if (deadlineAt !== undefined) pin.deadlineAt = deadlineAt;
    else if (current?.deadlineAt !== undefined) pin.deadlineAt = current.deadlineAt;
    if (current?.pid !== undefined) pin.pid = current.pid;
    // `commitSent` describes this transaction, not an earlier committed
    // transaction in the same artifact call.
    if (state !== undefined) state.commitSent = false;
    return this.clients.run(pin, () => this.txOn(client, fn, state));
  }

  /**
   * BEGIN with the lane budget (or 1000ms) and the caller signal. A half-open
   * socket or an abort evicts the session before any statement runs.
   */
  private async beginBounded(): Promise<void> {
    const pin = this.clients.getStore();
    const client = pin?.dedicated ?? pin?.client;
    // An abort that landed before BEGIN must not open a transaction at all.
    if (stopped(pin?.signal)) throw new Aborted();
    // Deadline before emit: a spent budget must not leave BEGIN in flight (R25-01).
    const shared = pin?.deadlineAt === undefined ? undefined : pin.deadlineAt - Date.now();
    if (shared !== undefined && !(shared > 0)) throw new StoreUnavailable();
    const budget = shared === undefined
      ? (pin?.queryBudgetMs ?? BEGIN_BUDGET_MS)
      : Math.min(pin?.queryBudgetMs ?? shared, shared);
    const signal = pin?.signal;
    const pending = this.readQuery(pin, "BEGIN", []);
    void pending.catch(() => undefined);
    try {
      await new Promise<void>((resolve, reject) => {
        let settled = false;
        const fail = (error: unknown): void => {
          if (settled) return;
          settled = true;
          const evict = client === undefined ? Promise.resolve() : this.evictDedicated(client);
          void evict.then(() => {
            reject(error);
          }, () => {
            reject(error);
          });
        };
        const onAbort = (): void => {
          clearTimeout(timer);
          signal?.removeEventListener?.("abort", onAbort);
          fail(new Aborted());
        };
        const timer = setTimeout(() => {
          signal?.removeEventListener?.("abort", onAbort);
          fail(new StoreUnavailable());
        }, budget);
        if (stopped(signal)) {
          clearTimeout(timer);
          onAbort();
          return;
        }
        signal?.addEventListener?.("abort", onAbort);
        pending.then(() => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener?.("abort", onAbort);
          resolve();
        }, (error: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener?.("abort", onAbort);
          reject(error);
        });
      });
    } catch (error) {
      // BEGIN was emitted. Roll back or destroy before the session is reused.
      if (client !== undefined && !this.evictedTx.has(client)) {
        try {
          await this.rollback();
        } catch {
          await this.evictDedicated(client);
        }
      }
      throw error;
    }
  }

  private async txOn<T>(client: PgQueryable, fn: (work: TxState) => Promise<T>, state?: CommitState): Promise<T> {
    const work = this.fresh();
    await this.beginBounded();
    try {
      const result = await fn(work);
      if (work.poisoned) {
        await this.rollback();
        return result;
      }
      if (work.notifyGoal) await this.q(SQL_NOTIFY, ["goal_events", notifyPayload(this.tenant, work.goalId)]);
      if (work.notifyCommands) await this.q(SQL_NOTIFY, ["commands_ready", notifyPayload(this.tenant, work.goalId)]);
      // The accumulated projection patch becomes the single UPDATE COMMIT
      // stores. It runs after the callback's own validation, so a rolled-back
      // transaction never writes it.
      await this.flushProjection(work);
      // The last authoritative lease check comes after that UPDATE and before
      // COMMIT. `FOR SHARE` stops the lease row from being rewritten, but it
      // cannot stop the database clock from walking past `expires_at` while the
      // projection statement waits: a lease that expires during the UPDATE must
      // roll the whole transaction back (C2-LEASE-03a, C2-TX-01, R19-02).
      if (work.guardCommit !== undefined) await work.guardCommit();
      const pin = this.clients.getStore();
      // An abort that lands after guardCommit and before COMMIT is dispatched is
      // still a local abort. Wrapping it as commit_unknown would skip ROLLBACK.
      if (stopped(pin?.signal)) throw new Aborted();
      await this.commitOrUnknown(pin, client, state);
      return result;
    } catch (error) {
      // Only this transaction's own COMMIT can make the outcome unknown. A
      // callback that throws the same error shape before COMMIT still owes a
      // ROLLBACK, and a session that skipped it goes back with the transaction open.
      if (state?.commitSent === true) {
        if (error instanceof StoreUnavailable && error.commit_unknown === true) throw error;
        this.scheduleSessionLoss(client, error);
        throw new StoreUnavailable({ commit_unknown: true });
      }
      if (!this.evictedTx.has(client)) {
        // The cancel checks that throw between statements never arm a budget.
        // Without one ROLLBACK waits on the driver for as long as the socket stays open.
        if (error instanceof Aborted || stopped(this.clients.getStore()?.signal)) this.armCancel(client);
        await this.rollback();
      }
      this.scheduleSessionLoss(client, error);
      throw error;
    } finally {
      if (!this.evictedTx.has(client)) this.cancelDeadlines.delete(client);
    }
  }

  private async nowIso(): Promise<string> {
    const rows = await this.q(SQL_NOW);
    return isoOf(rows[0]?.["now"]);
  }

  private async findGoalByExternalRef(
    source: string,
    externalRef: string,
  ): Promise<{ goal: Record<string, unknown>; request_hash: string } | null> {
    const rows = await this.q(SQL_FIND_SUBMISSION, [this.tenant, source, externalRef]);
    const row = rows[0];
    return row === undefined ? null : { goal: goalView(row), request_hash: str(row["request_hash"]) };
  }

  private async countActiveGoals(): Promise<number> {
    const rows = await this.q(SQL_COUNT_ACTIVE, [this.tenant]);
    return num(rows[0]?.["n"]);
  }

  private async createGoal(
    input: CreateGoalInput,
    limits: { max_active: number },
    opts?: Abortable,
  ): Promise<{ created: boolean; goal: Record<string, unknown>; events: readonly Record<string, unknown>[] }> {
    aborted(opts);
    const draft = asDraft(input.draft);
    assertNoSecret(draft.idem_key, "/idem_key", this.known);
    assertPayloadClear(draft.payload, this.known);
    if (draft.idem_key !== "root:goal.received" || draft.type !== "goal.received") {
      throw new InvalidEvent({ idem_key: draft.idem_key, errors: [{ path: "/idem_key", code: "invalid" }] });
    }
    const audit = input.audit === undefined ? undefined : auditOf(input.audit, this.known);
    const payload = recordOf(draft.payload);
    const source = typeof payload["source"] === "string" ? payload["source"] : "";
    const externalRef = typeof payload["external_ref"] === "string" ? payload["external_ref"] : "";
    assertNoSecret(source, "/source", this.known);
    assertNoSecret(externalRef, "/external_ref", this.known);
    const requestHash = typeof payload["request_hash"] === "string" ? payload["request_hash"] : "";
    const create = () => this.tx(async (work) => {
      const signal = signalOf(opts);
      const pin = this.clients.getStore();
      if (pin !== undefined && signal !== undefined) pin.signal = signal;
      work.guardCommit = async () => {
        if (stopped(signal)) throw new Aborted();
      };
      const now = await this.nowIso();
      const pid = await this.noteBackend();
      if (pin !== undefined && pid !== undefined) pin.pid = pid;
      await this.q(SQL_BULKHEAD_LOCK, [`admission:${this.tenant}`]);
      const existing = await this.q(SQL_FIND_SUBMISSION, [this.tenant, source, externalRef]);
      const prior = existing[0];
      if (prior !== undefined) {
        if (str(prior["request_hash"]) !== requestHash) {
          throw new IdempotencyConflict({ idem_key: draft.idem_key, goal_id: str(prior["id"]) });
        }
        if (audit !== undefined) await this.insertAudit(audit, "goal_submit_replay", now);
        const goalId = str(prior["id"]);
        const events = await this.q(SQL_READ_ALL_EVENTS, [goalId, this.tenant]);
        return { created: false, goal: goalView(prior), events: events.map(envelopeOf) };
      }
      if ((await this.q(SQL_KILL_GLOBAL_ADMISSION_PENDING, [this.tenant])).length > 0) return null;
      const counted = await this.q(SQL_COUNT_ACTIVE, [this.tenant]);
      await this.hooks?.afterAdmissionCount?.();
      if (num(counted[0]?.["n"]) >= limits.max_active) throw new TooManyActiveGoals();
      await this.assertEvidence(input, payload);
      const submittedStopped = input.stopped_draft !== undefined;
      const goalId = hookedGoalId(this.hooks, Date.parse(now));
      const received = this.prepareDraft(goalId, 1, genesisHash(goalId), now, draft, "createGoal");
      const receivedPayload = recordOf(received.envelope["payload"]);
      const events: Staged[] = [received];
      if (submittedStopped) {
        const cause = received.envelope["id"];
        events.push(this.prepareDraft(goalId, 2, str(received.envelope["hash"]), now, {
          type: "goal.stopped",
          v: 1,
          actor: "host",
          payload: {
            reason: "sandbox_unavailable",
            summary: "container sandbox required for untrusted target",
            side_effects: [],
          },
          idem_key: "root:goal.stopped",
          task_id: null,
          causation_id: typeof cause === "string" ? cause : null,
        }, "createGoal"));
      }
      const head = events[events.length - 1] ?? received;
      const goal = await this.insertGoal(
        goalId, receivedPayload, requestHash, source, externalRef, submittedStopped,
        num(head.envelope["goal_seq"]), str(head.envelope["hash"]), now,
      );
      for (const event of events) await this.insertEvent(event);
      for (const artifact of input.artifacts ?? []) {
        await this.q(SQL_INSERT_REF, [this.tenant, goalId, artifact.sha256, artifact.kind]);
      }
      if (audit !== undefined) await this.insertAudit(audit, undefined, now);
      work.goalId = goalId;
      work.notifyGoal = true;
      return { created: true, goal, events: events.map((event) => ({ ...event.envelope, duplicate: false })) };
    }, signalOf(opts));
    const admissionDeadline = Date.now() + GLOBAL_KILL_G2_BUDGET_MS;
    for (;;) {
      const result = await create();
      if (result !== null) return result;
      aborted(opts);
      if (Date.now() >= admissionDeadline) throw new StoreUnavailable();
      await new Promise<void>((resolve) => setTimeout(resolve, TAKEOVER_RECHECK_MS));
    }
  }

  private prepareDraft(
    goalId: string,
    seq: number,
    prev: string,
    now: string,
    draft: EventDraft,
    entry: StoreEntry,
    kind?: CommandKind,
  ): Staged {
    const prepared = prepareEvent(draft, {
      entry,
      tenant_id: this.tenant,
      goal_id: goalId,
      goal_seq: seq,
      id: hookedEventId(this.hooks, Date.parse(now)),
      ts: hookedEventTs(this.hooks, now),
      prev_hash: prev,
      knownSecrets: this.known,
      ...(kind === undefined ? {} : { commandKind: kind }),
    });
    return { envelope: prepared.envelope, fingerprint: prepared.fingerprint };
  }

  private async insertGoal(
    goalId: string,
    payload: Record<string, unknown>,
    requestHash: string,
    source: string,
    externalRef: string,
    stopped: boolean,
    lastSeq: number,
    lastHash: string,
    now: string,
  ): Promise<Record<string, unknown>> {
    const related = payload["related_goal_id"];
    const state = stopped ? "stopped" : "classify";
    const stopReason = stopped ? "sandbox_unavailable" : null;
    const spent = { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 };
    await this.q(
      `INSERT INTO goals (
        tenant_id, id, source, external_ref, related_goal_id, objective, target, acceptance,
        size, state, outcome, stop_reason, budget, spent, last_seq, last_hash, kill_requested,
        projection_source, needs_turn, request_hash, limits_snapshot, flags_snapshot, created_at, updated_at
      ) VALUES (
        $1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24
      )`,
      [
        this.tenant, goalId, source, externalRef, typeof related === "string" ? related : null,
        str(payload["objective"]), recordOf(payload["target"]), recordOf(payload["acceptance"]),
        null, state, null, stopReason,
        recordOf(payload["budget"]), spent,
        lastSeq, lastHash, false, "normal", !stopped, requestHash,
        recordOf(payload["limits_snapshot"]), recordOf(payload["flags_snapshot"]), now, now,
      ],
    );
    return {
      id: goalId,
      goal_id: goalId,
      state,
      outcome: null,
      stop_reason: stopReason,
      kill_requested: false,
      last_seq: lastSeq,
      last_hash: lastHash,
      spent,
    };
  }

  private async insertEvent(event: Staged): Promise<void> {
    const envelope = event.envelope;
    await this.q(SQL_INSERT_EVENT, [
      envelope["tenant_id"], envelope["goal_id"], envelope["goal_seq"], envelope["id"], envelope["ts"],
      envelope["task_id"], envelope["causation_id"], envelope["type"], envelope["v"], envelope["actor"],
      envelope["payload"], envelope["payload_sha256"], envelope["idem_key"], envelope["prev_hash"],
      envelope["hash"], event.fingerprint,
    ]);
  }

  private async insertAudit(audit: PreparedAudit, action: string | undefined, _now: string): Promise<void> {
    await this.q(SQL_INSERT_AUDIT, [
      this.tenant, newEventId(Date.now()).replace(/^e_/, "a_"), audit.role, action ?? audit.action,
      audit.target, audit.request_id, audit.kill_id,
    ]);
  }

  private async assertEvidence(input: CreateGoalInput, payload: Record<string, unknown>): Promise<void> {
    const artifacts = input.artifacts ?? [];
    for (const artifact of artifacts) assertArtifactKind(artifact.kind, "createGoal", this.known);
    await this.hooks?.beforeCreateArtifactCheck?.();
    await this.sealArtifacts(artifacts.map((artifact) => artifact.sha256));
    const wanted = artifacts.map((artifact) => artifact.sha256);
    if (!sameShas(evidenceShas(payload["evidence"]), wanted)) {
      throw new InvalidEvent({ errors: [{ path: "/evidence", code: "evidence_mismatch" }] });
    }
  }

  private async sealArtifacts(shas: readonly string[]): Promise<void> {
    const unique = [...new Set(shas)].sort();
    for (const sha of unique) {
      if (!SHA.test(sha)) throw new InvalidEvent({ errors: [{ path: "/sha256", code: "invalid" }] });
      await this.q(SQL_BLOB_LOCK, [`blob:${sha}`]);
    }
    for (const sha of unique) {
      // Under the per-sha lock. Read the rule in SQL_BLOB_TENANT: an upload of
      // this tenant whose blob is not reclaimed, or a ref of this tenant.
      const allowed = await this.q(SQL_BLOB_TENANT, [sha, this.tenant]);
      if (allowed.length === 0) {
        throw new InvalidEvent({ errors: [{ path: "/artifacts", code: "artifact_missing" }] });
      }
      const size = await this.verifiedSizeAsync(sha);
      await this.q(SQL_INSERT_ARTIFACT, [this.tenant, sha, size]);
    }
  }

  /**
   * The readback putArtifact does after the inode rotation, and the read
   * createGoal's evidence seal does. The bulk read and the prefix directory
   * fsync run on the libuv threadpool, so a slow shared volume cannot hold the
   * Node.js event loop that the stop lane needs (R19-01).
   */
  private async verifiedSizeAsync(sha: string, signal?: WaitSignal, deadlineAt?: number): Promise<number> {
    try {
      const deadline = deadlineAt ?? Date.now() + ARTIFACT_IO_BUDGET_MS;
      const bytes = await this.disk.readAsync(sha, signal, deadline);
      if (bytes === null) throw new InvalidEvent({ errors: [{ path: "/artifacts", code: "artifact_missing" }] });
      return bytes.byteLength;
    } catch (error) {
      if (error instanceof InvalidEvent) throw error;
      if (error instanceof ArtifactCorrupt) {
        throw new InvalidEvent({ errors: [{ path: "/artifacts", code: "artifact_missing" }] });
      }
      throw error;
    }
  }

  /**
   * Mark every reclaimable seal eligibility revoked, under the digest locks.
   * Returns the shas whose bytes may be unlinked only AFTER this transaction
   * commits: a rollback must never restore an authorization over bytes that
   * are already gone (R11-04).
   */
  private async reclaimMarked(skip?: string): Promise<string[]> {
    const files = new Set((await this.disk.listFinalAsync()).filter((sha) => SHA.test(sha) && sha !== skip));
    const rows = await this.q(SQL_RECLAIM_CANDIDATES);
    const chosen: string[] = [];
    for (const row of rows) {
      const sha = str(row["sha256"]);
      if (SHA.test(sha) && sha !== skip) chosen.push(sha);
    }
    const candidates = new Set(chosen);
    const keys = new Set<string>([...files, ...candidates]);
    if (skip !== undefined && SHA.test(skip)) keys.add(skip);
    for (const sha of [...keys].sort()) await this.q(SQL_BLOB_LOCK, [`blob:${sha}`]);
    const unlink: string[] = [];
    for (const sha of [...files].filter((item) => !candidates.has(item)).sort()) {
      const referenced = await this.q(SQL_ARTIFACT_ROW, [sha]);
      if (referenced.length > 0) continue;
      const lease = await this.q(SQL_LEASE_PRESENT, [sha]);
      const row = lease[0];
      if (row !== undefined && row["reclaimed"] !== true) continue;
      await this.q(SQL_BLOB_UPLOAD_RECLAIM, [sha]);
      unlink.push(sha);
    }
    for (const sha of chosen) {
      const updated = await this.q(SQL_RECLAIM_ONE, [sha]);
      if (str(updated[0]?.["sha256"]).length === 0) continue;
      // The authorization to seal this sha ends with the file, for every tenant.
      await this.q(SQL_BLOB_UPLOAD_RECLAIM, [sha]);
      unlink.push(sha);
    }
    return unlink;
  }

  /**
   * Unlink after the revocation is durable. The generation is captured under
   * the per-sha lock and strictly before the three rechecks. A session that
   * dies after an empty artifact read drops the lock; a publish in that
   * window installs a new inode, and removeGeneration leaves it in place
   * (R13-04). An unreclaimed lease, a live upload, or an artifacts row still
   * skips the unlink (R12-03).
   */
  private async unlinkReclaimed(shas: readonly string[], signal?: WaitSignal, deadlineAt?: number): Promise<void> {
    for (const sha of shas) {
      await this.tx(async () => {
        await this.q(SQL_BLOB_LOCK, [`blob:${sha}`]);
        const candidate = await this.disk.inspectGenerationAsync(sha);
        try {
          const lease = await this.q(SQL_LEASE_PRESENT, [sha]);
          const row = lease[0];
          if (row !== undefined && row["reclaimed"] !== true) return;
          const uploads = await this.q(SQL_BLOB_UPLOAD_LIVE, [sha]);
          if (uploads.length > 0) return;
          const referenced = await this.q(SQL_ARTIFACT_ROW, [sha]);
          if (referenced.length > 0) return;
          await this.disk.removeGenerationAsync(sha, candidate, signal, deadlineAt);
        } finally {
          candidate?.close();
        }
      }, signal, deadlineAt);
    }
  }

  private async reclaimBlobs(): Promise<void> {
    await this.hooks?.beforeBlobReclaim?.();
    // Both halves stay inside the serialized queue. unlinkReclaimed opens its
    // own transaction on the shared session when no lane client is pinned, so
    // a reclaim that left the queue here could interleave BEGIN/COMMIT with a
    // concurrent upload on the same connection (R18-04).
    const deadlineAt = Date.now() + ARTIFACT_IO_BUDGET_MS;
    await this.guard(() => this.serialize(async () => {
      const marked = await this.tx(async () => {
        await this.q(SQL_BLOB_LOCK, ["blobs:quota"]);
        return this.reclaimMarked();
      }, undefined, deadlineAt);
      await this.unlinkReclaimed(marked, undefined, deadlineAt);
    }));
  }

  private clearGoal(goalId: string): void {
    assertNoSecret(goalId, "/goal_id", this.known);
  }

  private struct(value: string, path: string): void {
    assertStructural(value, path, this.known);
  }

  private async withGoal<T>(
    goalId: string,
    lease: Lease,
    fn: (tx: EmergencyTx) => T | Promise<T>,
    opts: Abortable | undefined,
    mode: Mode,
  ): Promise<T> {
    this.clearGoal(goalId);
    const signal = signalOf(opts);
    if (stopped(signal)) throw new Aborted();
    return this.tx(async (work) => {
      const pin = this.clients.getStore();
      if (pin !== undefined && signal !== undefined) pin.signal = signal;
      if (mode === "normal") {
        await this.q(SQL_ADVANCE_TX_GUARD, [`cimedic/adv/${goalId}/${lease.epoch}`]);
      }
      work.snap = await this.lockSnap(goalId, signal, mode === "normal");
      work.goalId = goalId;
      work.initialTerminal = work.snap.terminal;
      if (stopped(signal)) throw new Aborted();
      await this.assertLease(goalId, lease, false);
      if (stopped(signal)) throw new Aborted();
      const tx = new PgGoalTx(this, work, mode, this.clients.getStore()?.client ?? this.db);
      try {
        const result = await fn(tx);
        await tx.finish();
        if (work.poisoned) return result;
        if (stopped(signal)) throw new Aborted();
        await this.hooks?.beforeFenceCheck?.();
        await this.hooks?.beforeCommit?.();
        if (mode === "emergency") await this.assertEmergencyBundle(work);
        this.assertProjection(work);
        work.guardCommit = async () => {
          if (stopped(signal)) throw new Aborted();
          await this.assertLease(goalId, lease, true);
          if (stopped(signal)) throw new Aborted();
        };
        return result;
      } catch (error) {
        tx.close();
        await tx.settle();
        throw error;
      } finally {
        tx.close();
      }
    });
  }

  private async lockSnap(goalId: string, signal?: WaitSignal, advance = false): Promise<GoalSnap> {
    if (stopped(signal)) throw new Aborted();
    const pid = await this.noteBackend();
    const pin = this.clients.getStore();
    if (pin !== undefined && pid !== undefined) pin.pid = pid;
    if (stopped(signal)) throw new Aborted();
    const pending = this.q(advance ? SQL_LOCK_GOAL_FOR_ADVANCE : SQL_LOCK_GOAL, [goalId, this.tenant]);
    // q() already cancels when the pin carries this signal. A second wrap would cancel twice.
    const covered = pin?.inTransaction === true && pin.signal !== undefined;
    const rows = covered ? await pending : await this.finishOrCancel(pending, signal, pid);
    const row = rows[0];
    if (row === undefined) throw new GoalNotFound({ goal_id: goalId });
    return snapOf(row);
  }

  private async noteBackend(): Promise<number | undefined> {
    const current = this.clients.getStore()?.client;
    if (this.lease !== undefined && current !== undefined) {
      const known = this.pids.get(current);
      if (known !== undefined) return known;
      const rows = await this.q("SELECT pg_backend_pid() AS pid");
      const pid = rows[0]?.["pid"];
      if (typeof pid !== "number") return undefined;
      this.pids.set(current, pid);
      return pid;
    }
    if (this.backendPid !== undefined) return this.backendPid;
    if (this.checkout === undefined) return undefined;
    const rows = await this.q("SELECT pg_backend_pid() AS pid");
    const pid = rows[0]?.["pid"];
    if (typeof pid !== "number") return undefined;
    this.backendPid = pid;
    return pid;
  }

  private async finishOrCancel(
    pending: Promise<readonly Record<string, unknown>[]>,
    signal?: WaitSignal,
    pid?: number,
  ): Promise<readonly Record<string, unknown>[]> {
    const listen = signal?.addEventListener;
    if (signal === undefined || listen === undefined) return pending;
    const pin = this.clients.getStore();
    const client = pin?.dedicated ?? pin?.client;
    if (stopped(signal)) {
      // This branch attaches no handler of its own to the statement. A cancel
      // that is not confirmed leaves it to the server on a session that is then
      // evicted, and the driver rejects it later.
      void pending.catch(() => undefined);
      await this.finishAbort(pending, pid, client);
      throw new Aborted();
    }
    const forget = signal.removeEventListener;
    return new Promise((resolve, reject) => {
      let settled = false;
      const cancel = (): void => {
        if (settled) return;
        settled = true;
        forget?.call(signal, "abort", cancel);
        void this.finishAbort(pending, pid, client).then(() => {
          reject(new Aborted());
        }, () => {
          reject(new Aborted());
        });
      };
      listen.call(signal, "abort", cancel);
      pending.then((rows) => {
        if (settled) return;
        settled = true;
        forget?.call(signal, "abort", cancel);
        if (stopped(signal)) reject(new Aborted());
        else resolve(rows);
      }, (error: unknown) => {
        if (settled) return;
        settled = true;
        forget?.call(signal, "abort", cancel);
        reject(error);
      });
    });
  }

  private armCancel(client: PgQueryable): number {
    const known = this.cancelDeadlines.get(client);
    if (known !== undefined) return known;
    const cancelDeadlineMs = monotonicNow() + 500;
    this.cancelDeadlines.set(client, cancelDeadlineMs);
    return cancelDeadlineMs;
  }

  // Closing the socket still has to finish inside the caller's 500ms budget.
  private remaining(deadline: number): number {
    return deadline - monotonicNow() - 120;
  }

  private async finishAbort(
    pending: Promise<unknown>,
    pid: number | undefined,
    client: PgQueryable | undefined,
  ): Promise<void> {
    const deadline = client === undefined ? monotonicNow() + 500 : this.armCancel(client);
    if (pid !== undefined) {
      const confirmed = await this.confirmCancel(pid, deadline);
      if (!confirmed) {
        if (client !== undefined) await this.evictDedicated(client);
        return;
      }
    }
    const settled = await this.settledWithin(pending, this.remaining(deadline));
    if (!settled && client !== undefined) await this.evictDedicated(client);
  }

  private async confirmCancel(pid: number, deadline: number): Promise<boolean> {
    let held: PgLease | undefined;
    let dropHeld = false;
    try {
      held = await this.acquireCancel(deadline);
      if (held === undefined) return false;
      const left = this.remaining(deadline);
      if (left <= 0) return false;
      const cancel = held.client.query(SQL_CANCEL_BACKEND, [pid]);
      // A cancel that outlives the budget keeps running. Its session is evicted,
      // and the driver rejects the query later, when nothing waits for it.
      void cancel.catch(() => undefined);
      // within reports both a timeout and a rejection as undefined. Either way
      // the cancel session must not go back to the pool.
      const result = await this.within(cancel, left);
      if (result === undefined) {
        dropHeld = true;
        return false;
      }
      return cancelledFlag(result.rows[0]);
    } catch {
      dropHeld = true;
      return false;
    } finally {
      if (held !== undefined && dropHeld) {
        await this.evictDedicated(held.client);
        held.release(new Error("cancel_timeout_evict"));
      } else {
        held?.release();
      }
    }
  }

  private async acquireCancel(deadline: number): Promise<PgLease | undefined> {
    if (this.lease !== undefined) {
      const cancel = await this.acquireBounded("cancel", this.remaining(deadline));
      if (cancel !== undefined) return cancel;
      return this.acquireBounded("bypass", this.remaining(deadline));
    }
    if (this.checkout === undefined) return undefined;
    const left = this.remaining(deadline);
    if (left <= 0) return undefined;
    const client = await this.within(Promise.resolve(this.checkout()), left);
    if (client === undefined) return undefined;
    return {
      client,
      release() {
        return undefined;
      },
    };
  }

  private acquireBounded(kind: PoolKind, budgetMs: number): Promise<PgLease | undefined> {
    if (budgetMs <= 0 || this.lease === undefined) return Promise.resolve(undefined);
    const lease = this.lease;
    return new Promise((resolve) => {
      let settled = false;
      let pending: Promise<PgLease>;
      try {
        pending = lease(kind);
      } catch {
        resolve(undefined);
        return;
      }
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        pending.then((held) => {
          held.release();
        }, () => undefined);
        resolve(undefined);
      }, budgetMs);
      pending.then((held) => {
        if (settled) {
          held.release();
          return;
        }
        settled = true;
        clearTimeout(timer);
        resolve(held);
      }, () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(undefined);
      });
    });
  }

  private within<T>(pending: Promise<T>, budgetMs: number): Promise<T | undefined> {
    if (!(budgetMs > 0)) return Promise.resolve(undefined);
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(undefined);
      }, budgetMs);
      pending.then((value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      }, () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(undefined);
      });
    });
  }

  private settledWithin(pending: Promise<unknown>, budgetMs: number): Promise<boolean> {
    if (!(budgetMs > 0)) {
      return Promise.race([
        pending.then(() => true, () => true),
        Promise.resolve(false),
      ]);
    }
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(false);
      }, budgetMs);
      pending.then(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      }, () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      });
    });
  }

  /**
   * True only when `pending` resolves before `budgetMs` passes. Unlike
   * settledWithin, a rejection is not a confirmation: it answers false.
   */
  private confirmedWithin(pending: Promise<unknown>, budgetMs: number): Promise<boolean> {
    if (!(budgetMs > 0)) return Promise.resolve(false);
    return new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve(false);
      }, budgetMs);
      pending.then(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(true);
      }, () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(false);
      });
    });
  }

  private async evictDedicated(client: PgQueryable): Promise<void> {
    if (this.evictedTx.has(client)) return;
    this.evictedTx.add(client);
    destroySocket(client);
    const raw = client as PgQueryable & { end?: () => Promise<void> };
    try {
      if (raw.end !== undefined) await this.settledWithin(Promise.resolve(raw.end()), 50);
    } catch {
      // A hung end() must not consume the rest of the cancel budget.
    }
  }

  private async assertLease(goalId: string, lease: Lease, share: boolean): Promise<void> {
    const rows = await this.q(share ? SQL_LEASE_SHARE : SQL_LEASE, [goalId, this.tenant]);
    const row = rows[0];
    if (row === undefined || str(row["holder"]) !== lease.holder || num(row["epoch"]) !== lease.epoch || !flag(row["live"])) {
      throw new LeaseLost({ goal_id: goalId });
    }
  }

  private async assertEmergencyBundle(work: TxState): Promise<void> {
    const staged = work.staged.map((event) => ({
      type: str(event.envelope["type"]),
      payload: recordOf(event.envelope["payload"]),
    }));
    const deadLetters = deadLetterFacts([...work.dead]);
    const cursors = [...work.cursors.entries()].map(([consumer, seq]) => ({ consumer, seq }));
    const heldCursors: { consumer: string; seq: number }[] = [];
    for (const letter of deadLetters) {
      if (cursors.some((cursor) => cursor.consumer === letter.consumer && cursor.seq === letter.seq)) continue;
      const rows = await this.q(SQL_CURSOR, [work.goalId, letter.consumer, this.tenant]);
      const row = rows[0];
      if (row === undefined) continue;
      heldCursors.push({ consumer: letter.consumer, seq: num(row["seq"]) });
    }
    const patch = work.projection;
    const wroteProjection = patch.state !== undefined || patch.stop_reason !== undefined || patch.projection_source !== undefined;
    const quiet = staged.length === 0 && deadLetters.length === 0 && cursors.length === 0 && !work.commandWrites && !wroteProjection;
    const alreadyStopped = work.snap?.state === "stopped";
    const stopTaskIds = new Set<string>();
    const unexitedTaskIds: string[] = [];
    if (!quiet && !alreadyStopped) {
      for (const row of work.commands) {
        if (row.kind === "stop_worker" && row.task_id.length > 0 && stopExecutable(row.state, row.attempts, row.fresh)) {
          stopTaskIds.add(row.task_id);
        }
      }
      const stops = await this.q(SQL_STOP_TASKS, [work.goalId, this.tenant]);
      for (const row of stops) {
        const taskId = str(row["task_id"]);
        if (taskId.length === 0) continue;
        const state = str(row["state"]);
        const attempts = num(row["attempts"]);
        if (stopExecutable(state, attempts, flag(row["lease_live"]))) {
          stopTaskIds.add(taskId);
          continue;
        }
        const id = str(row["id"]);
        if (id.length === 0) continue;
        if (state === "dead" || state === "done") {
          await this.q(SQL_REARM_STOP, [id, this.tenant]);
          work.notifyCommands = true;
          stopTaskIds.add(taskId);
          continue;
        }
        if ((state !== "pending" && state !== "running") || attempts < 4) continue;
        if (await this.seen(work, "worker.exited", taskId)) continue;
        const command = commandOf(row);
        const text = command.last_error ?? "claims exhausted";
        await this.applyDead(work, command, "claims_exhausted", text, this.exhaustedDigest(text));
        await this.q(SQL_REARM_STOP, [id, this.tenant]);
        work.notifyCommands = true;
        stopTaskIds.add(taskId);
      }
      const workers = await this.q(SQL_WORKER_TASKS, [work.goalId, this.tenant]);
      for (const row of workers) {
        const taskId = str(row["task_id"]);
        if (taskId.length === 0 || await this.seen(work, "worker.exited", taskId)) continue;
        unexitedTaskIds.push(taskId);
      }
    }
    assertEmergencyCommit({
      goalId: work.goalId,
      alreadyStopped,
      staged,
      projection: patch,
      deadLetters,
      cursors,
      heldCursors,
      commandWrites: work.commandWrites,
      stopTaskIds: [...stopTaskIds],
      unexitedTaskIds,
    });
  }

  private assertProjection(work: TxState): void {
    const terminal = work.staged.filter((event) => {
      const type = event.envelope["type"];
      return type === "goal.finished" || type === "goal.stopped";
    });
    if (terminal.length > 1) throw new ProjectionMismatch({ goal_id: work.goalId });
    const only = terminal[0];
    const patch = work.projection;
    if (only !== undefined) {
      const payload = recordOf(only.envelope["payload"]);
      if (only.envelope["type"] === "goal.finished") {
        if (patch.state !== "finished" || patch.outcome !== payload["outcome"]) throw new ProjectionMismatch({ goal_id: work.goalId });
      } else if (patch.state !== "stopped" || patch.stop_reason !== payload["reason"]) {
        throw new ProjectionMismatch({ goal_id: work.goalId });
      }
    } else if (!work.initialTerminal && (patch.state === "finished" || patch.state === "stopped")) {
      throw new ProjectionMismatch({ goal_id: work.goalId });
    }
    this.assertMergedTerminal(work);
  }

  /** The row that COMMIT would store. COALESCE keeps a column the patch omits. */
  private assertMergedTerminal(work: TxState): void {
    const patch = work.projection;
    const snap = work.snap;
    const state = patch.state ?? snap?.state ?? "";
    const outcome = patch.outcome ?? snap?.outcome ?? null;
    const stopReason = patch.stop_reason ?? snap?.stop_reason ?? null;
    const stop = state === "stopped";
    const done = state === "finished";
    const reasonOk = typeof stopReason === "string" && stopReason.length > 0;
    const outcomeOk = typeof outcome === "string" && outcome.length > 0;
    const bad = stop
      ? !reasonOk || outcome !== null
      : done
        ? !outcomeOk || stopReason !== null
        : outcome !== null || stopReason !== null;
    if (!bad) return;
    work.poisoned = true;
    const path = stop && !reasonOk ? "/stop_reason" : done && !outcomeOk ? "/outcome" : outcome !== null ? "/outcome" : "/stop_reason";
    throw new InvalidEvent({ goal_id: work.goalId, errors: [{ path, code: "invalid" }] });
  }

  async appendMany(work: TxState, drafts: readonly Record<string, unknown>[], entry: StoreEntry, kind?: CommandKind): Promise<StoredEvent[]> {
    const stored: StoredEvent[] = [];
    for (const raw of drafts) {
      const draft = asDraft(raw);
      assertEventDraftClear(draft, this.known);
      const prior = await this.lookup(work, draft.idem_key);
      const seq = (work.snap?.last_seq ?? 0) + 1;
      const prev = work.snap?.last_hash ?? genesisHash(work.goalId);
      const now = await this.nowIso();
      await this.hooks?.afterSeqAllocated?.();
      const prepared = this.prepareDraft(work.goalId, seq, prev, now, draft, entry, kind);
      if (entry === "withEmergencyTx") assertEmergencyEvent(draft, work.goalId);
      if (prior !== undefined) {
        if (prior.fingerprint !== prepared.fingerprint) {
          work.poisoned = true;
          throw new IdempotencyConflict({ goal_id: work.goalId, idem_key: draft.idem_key });
        }
        stored.push({ ...prior.envelope, duplicate: true });
        continue;
      }
      if (entry === "withEmergencyTx") {
        const types = work.staged.map((event) => str(event.envelope["type"]));
        types.push(draft.type);
        assertEmergencyOrder(types, work.goalId);
      }
      const isTerminal = draft.type === "goal.finished" || draft.type === "goal.stopped";
      if (entry === "withGoalTx" && isTerminal && work.staged.some(({ envelope }) => envelope["type"] === "goal.finished" || envelope["type"] === "goal.stopped")) {
        work.poisoned = true;
        throw new ProjectionMismatch({ goal_id: work.goalId });
      }
      if (await this.terminal(work) && (isTerminal || !auditClass(draft))) {
        throw new GoalTerminal({ goal_id: work.goalId, idem_key: draft.idem_key });
      }
      await this.insertEvent(prepared);
      work.staged.push(prepared);
      if (work.snap !== null) {
        work.snap.last_seq = seq;
        work.snap.last_hash = str(prepared.envelope["hash"]);
        if (isTerminal) work.snap.terminal = true;
      }
      await this.q(SQL_TOUCH_HEAD, [work.goalId, seq, prepared.envelope["hash"], this.tenant]);
      work.notifyGoal = true;
      stored.push({ ...prepared.envelope, duplicate: false });
    }
    return stored;
  }

  private async lookup(work: TxState, idemKey: string): Promise<Staged | undefined> {
    const staged = work.staged.find((event) => event.envelope["idem_key"] === idemKey);
    if (staged !== undefined) return staged;
    const rows = await this.q(SQL_IDEMPOTENT_EVENT, [work.goalId, idemKey, this.tenant]);
    const row = rows[0];
    if (row === undefined) return undefined;
    return { envelope: envelopeOf(row), fingerprint: str(row["fingerprint"]) };
  }

  private async terminal(work: TxState): Promise<boolean> {
    if (work.snap?.terminal) return true;
    if (work.staged.some((event) => event.envelope["type"] === "goal.stopped" || event.envelope["type"] === "goal.finished")) return true;
    const rows = await this.q(SQL_TERMINAL_EVENT, [work.goalId, this.tenant]);
    return rows.length > 0;
  }

  async enqueue(work: TxState, command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }, mode: Mode): Promise<EnqueueResult & { rearm_count?: number }> {
    assertNoSecret(command.task_id, "/task_id", this.known);
    assertNoSecret(command.idem_key, "/idem_key", this.known);
    assertPayloadClear(command.payload, this.known);
    if (mode === "emergency" && command.kind !== "stop_worker") throw new EntryNotAllowed({ goal_id: work.goalId });
    if (!COMMAND_KINDS.has(command.kind)) throw new InvalidEvent({ goal_id: work.goalId, errors: [{ path: "/kind", code: "invalid" }] });
    const piped = writePipeline(`commands/${command.kind}.v1.schema.json`, command.payload, { known: [...this.known] });
    if (!piped.ok) {
      throw new InvalidEvent({
        goal_id: work.goalId,
        idem_key: command.idem_key,
        errors: piped.errors.map((error) => ({ path: error.path === "" || error.path === "/" ? "/payload" : error.path, code: error.code })),
      });
    }
    const payload = recordOf(piped.value);
    work.commandWrites = true;
    if ((command.kind === "start_worker" || command.kind === "run_review") && work.snap?.kill_requested) {
      throw new KillRequested({ goal_id: work.goalId });
    }
    if ((command.kind === "start_worker" || command.kind === "run_review") && await this.terminal(work)) {
      throw new GoalTerminal({ goal_id: work.goalId });
    }
    const fingerprint = commandFingerprint({ kind: command.kind, task_id: command.task_id, payload });
    assertCommandIdentity(work.goalId, { kind: command.kind, task_id: command.task_id, payload, idem_key: command.idem_key });
    const memory = work.commands.find((row) => row.idem_key === command.idem_key);
    const lookup = command.kind === "stop_worker" ? SQL_LOCK_COMMAND_BY_IDEM : SQL_COMMAND_BY_IDEM;
    const rows = memory === undefined ? await this.q(lookup, [this.tenant, command.idem_key]) : [];
    const existing = memory ?? (rows[0] === undefined ? undefined : commandOf(rows[0]));
    if (existing !== undefined) {
      if (existing.goal_id !== work.goalId || existing.task_id !== command.task_id || existing.kind !== command.kind) {
        work.poisoned = true;
        throw new IdempotencyConflict({ goal_id: work.goalId, idem_key: command.idem_key });
      }
      if (command.kind === "stop_worker") {
        if (this.stopClaimable(existing)) return { outbox_id: existing.id, duplicate: true, rearmed: false };
        if (existing.state === "running" && existing.attempts >= 4 && !existing.fresh) {
          const text = existing.last_error ?? "claims exhausted";
          await this.applyDead(work, existing, "claims_exhausted", text, this.exhaustedDigest(text));
        }
        await this.q(SQL_REARM_STOP, [existing.id, this.tenant]);
        const next = existing.rearm_count + 1;
        this.rememberCommand(work, { ...existing, state: "pending", attempts: 0, rearm_count: next, fresh: false, claim_token: null });
        work.notifyCommands = true;
        const rearmed: EnqueueResult & { rearm_count?: number } = { outbox_id: existing.id, duplicate: false, rearmed: true };
        rearmed.rearm_count = next;
        return rearmed;
      }
      if (existing.fingerprint !== fingerprint) {
        work.poisoned = true;
        throw new IdempotencyConflict({ goal_id: work.goalId, idem_key: command.idem_key });
      }
      return { outbox_id: existing.id, duplicate: true, rearmed: false };
    }
    const now = await this.nowIso();
    const id = newOutboxId(Date.parse(now));
    await this.q(SQL_INSERT_COMMAND, [this.tenant, id, work.goalId, command.task_id, command.kind, payload, command.idem_key, fingerprint]);
    work.commands.push({
      id, goal_id: work.goalId, task_id: command.task_id, kind: command.kind, state: "pending",
      claim_token: null, attempts: 0, slot_held: false, spawn_intent_at: null, last_error: null,
      error_code: null, last_outcome: null, last_params_sha256: null, last_claim_token: null,
      idem_key: command.idem_key,
      payload, fingerprint, rearm_count: 0, fresh: false,
    });
    work.notifyCommands = true;
    return { outbox_id: id, duplicate: false, rearmed: false };
  }

  async updateProjection(work: TxState, patch: ProjectionUpdate, mode: Mode): Promise<void> {
    // The emergency allowlist reads the caller's own keys. Normalizing first
    // drops every field the allowlist has never seen, so a batch the fake
    // engine refuses would be accepted here (C2-GUARD-01).
    if (mode === "emergency") assertEmergencyProjectionKeys(patch, work.goalId);
    // One normalized own-property patch feeds validation and the in-transaction
    // accumulator. A prototype getter never becomes a value the SQL would write
    // while the JS accumulator would not see it.
    const normalized = normalizeProjectionPatch(patch);
    assertProjectionClear(normalized, this.known);
    if (normalized.spent !== undefined) assertSpent(normalized.spent, this.known);
    if (mode === "emergency") assertEmergencyProjectionPatch(normalized, work.goalId);
    const snap = work.snap;
    // initialTerminal is the state at BEGIN. A goal.stopped staged in this
    // transaction flips snap.terminal before the matching projection is written.
    if (work.initialTerminal && snap?.terminal) {
      if (normalized.state !== undefined && normalized.state !== snap.state) throw new GoalTerminal({ goal_id: work.goalId });
      if (normalized.outcome !== undefined && normalized.outcome !== snap.outcome) throw new GoalTerminal({ goal_id: work.goalId });
      if (normalized.stop_reason !== undefined && normalized.stop_reason !== snap.stop_reason) throw new GoalTerminal({ goal_id: work.goalId });
    }
    // The normalized patch carries only present fields, so this merge matches
    // the SQL COALESCE the single commit-time UPDATE uses: a later update that
    // omits a field never resets what an earlier update in the same
    // transaction already staged.
    work.projection = { ...work.projection, ...normalized };
  }

  /**
   * The one normalized UPDATE that COMMIT makes durable. PostgreSQL checks a
   * row-level CHECK per statement, so a terminal state written in two patches
   * (state='finished' first, outcome='fixed' second) is refused on the first
   * UPDATE with 23514 and the second never runs. The patches therefore
   * accumulate in transaction memory and the merged row is written once, after
   * assertProjection has validated it (C2-PORT-04, C2-TX-01).
   */
  private async flushProjection(work: TxState): Promise<void> {
    const patch = work.projection;
    if (Object.keys(patch).length === 0) return;
    await this.q(
      `UPDATE goals SET state = COALESCE($2, state), outcome = COALESCE($3, outcome), stop_reason = COALESCE($4, stop_reason),
        size = COALESCE($5, size), spent = COALESCE($6, spent), needs_turn = COALESCE($7, needs_turn),
        projection_source = COALESCE($8, projection_source), updated_at = clock_timestamp()
        WHERE id = $1 AND tenant_id = $9`,
      [work.goalId, patch.state ?? null, patch.outcome ?? null, patch.stop_reason ?? null, patch.size ?? null,
        patch.spent ?? null, patch.needs_turn ?? null, patch.projection_source ?? null, this.tenant],
    );
  }

  async upsertTask(work: TxState, task: Record<string, unknown>, mode: Mode): Promise<void> {
    if (mode === "emergency") throw new EntryNotAllowed({ goal_id: work.goalId });
    const prepared = prepareTaskProjection(task, this.known);
    const owned = await this.q(SQL_TASK_OWNER, [prepared.id, this.tenant]);
    const owner = owned[0]?.["goal_id"];
    if (typeof owner === "string" && owner !== work.goalId) {
      throw new ProjectionMismatch({
        goal_id: work.goalId,
        errors: [{ path: "/goal_id", code: "ownership_mismatch" }],
      });
    }
    const written = await this.q(SQL_UPSERT_TASK, [
      this.tenant, prepared.id, work.goalId, prepared.role, prepared.step_id, prepared.plan_version,
      prepared.executor, prepared.objective, JSON.stringify(prepared.scope_globs), prepared.state,
      prepared.attempt, prepared.retry_of, prepared.result == null ? null : JSON.stringify(prepared.result),
      prepared.failure,
    ]);
    if (written.length !== 1) {
      throw new ProjectionMismatch({
        goal_id: work.goalId,
        errors: [{ path: "/goal_id", code: "ownership_mismatch" }],
      });
    }
  }

  async schedule(work: TxState, timer: { key: string; due_in_ms: number; purpose: string; ref: string }, mode: Mode): Promise<{ generation: number }> {
    this.struct(timer.key, "/key");
    this.struct(timer.purpose, "/purpose");
    this.struct(timer.ref, "/ref");
    if (mode === "emergency") throw new EntryNotAllowed({ goal_id: work.goalId });
    const rows = await this.q(SQL_TIMER, [work.goalId, timer.key, this.tenant]);
    const row = rows[0];
    if (row !== undefined && row["cancelled_at"] == null && row["fired_at"] == null) return { generation: num(row["generation"], 1) };
    const updated = await this.q(SQL_UPSERT_TIMER, [this.tenant, work.goalId, timer.key, timer.due_in_ms, timer.purpose, timer.ref]);
    return { generation: num(updated[0]?.["generation"], row === undefined ? 1 : num(row["generation"]) + 1) };
  }

  async cancelTimer(work: TxState, key: string, mode: Mode): Promise<void> {
    this.struct(key, "/key");
    if (mode === "emergency") throw new EntryNotAllowed({ goal_id: work.goalId });
    await this.q(SQL_CANCEL_TIMER, [work.goalId, key, this.tenant]);
  }

  async markFired(work: TxState, key: string, generation: number, mode: Mode): Promise<void> {
    this.struct(key, "/key");
    if (mode === "emergency") throw new EntryNotAllowed({ goal_id: work.goalId });
    await this.q(SQL_FIRE_TIMER, [work.goalId, key, generation, this.tenant]);
  }

  async due(work: TxState): Promise<readonly Record<string, unknown>[]> {
    const rows = await this.q(SQL_DUE_TIMERS, [work.goalId, this.tenant]);
    return rows.map((row) => {
      const raw = row["generation"];
      const generation = typeof raw === "number"
        ? raw
        : typeof raw === "string" && /^\d+$/.test(raw) ? Number(raw) : Number.NaN;
      if (!Number.isSafeInteger(generation) || generation < 1) throw new StoreUnavailable();
      return { ...row, generation };
    });
  }

  async cursor(work: TxState, consumer: string): Promise<number> {
    const local = work.cursors.get(consumer);
    if (local !== undefined) return local;
    const rows = await this.q(SQL_CURSOR, [work.goalId, consumer, this.tenant]);
    return num(rows[0]?.["seq"]);
  }

  async advance(work: TxState, consumer: string, seq: number, mode: Mode): Promise<void> {
    this.struct(consumer, "/consumer");
    const current = await this.cursor(work, consumer);
    if (seq === current) return;
    const last = work.snap?.last_seq ?? 0;
    if (seq < current || seq > last) throw new CursorRegression({ goal_id: work.goalId });
    if (mode === "emergency") {
      const local = [...work.dead].some((key) => key.startsWith(`${consumer}:${seq}:`));
      const rows = local ? [{ ok: 1 }] : await this.q(SQL_DEAD_LETTER_EXISTS, [work.goalId, consumer, seq, this.tenant]);
      if (rows.length === 0) throw new CursorRegression({ goal_id: work.goalId });
      const exists = await this.q(SQL_EVENT_SEQ, [work.goalId, seq, this.tenant]);
      if (exists.length === 0 && seq > work.staged.length) throw new CursorRegression({ goal_id: work.goalId });
    }
    await this.q(SQL_ADVANCE_CURSOR, [this.tenant, work.goalId, consumer, seq]);
    work.cursors.set(consumer, seq);
  }

  async deadLetter(work: TxState, consumer: string, seq: number, detector: string, mode: Mode): Promise<void> {
    this.struct(consumer, "/consumer");
    this.struct(detector, "/detector");
    if (mode !== "emergency") throw new EntryNotAllowed({ goal_id: work.goalId });
    const last = work.snap?.last_seq ?? 0;
    if (seq < 1 || seq > last) throw new CursorRegression({ goal_id: work.goalId });
    await this.q(SQL_DEAD_LETTER, [this.tenant, work.goalId, consumer, seq, detector]);
    work.dead.add(`${consumer}:${seq}:${detector}`);
  }

  private async acquireLease(goalId: string, holder: string, ttl: number): Promise<{ epoch: number } | null> {
    this.struct(holder, "/holder");
    this.clearGoal(goalId);
    return this.tx(async () => {
      const goal = await this.q(SQL_LOCK_GOAL, [goalId, this.tenant]);
      if (goal.length === 0) throw new GoalNotFound({ goal_id: goalId });
      const rows = await this.q(SQL_ACQUIRE_LEASE, [this.tenant, goalId, holder, ttl]);
      const epoch = rows[0]?.["epoch"];
      return epoch === undefined ? null : { epoch: num(epoch) };
    });
  }

  private async renewLease(goalId: string, holder: string, epoch: number, ttl: number): Promise<boolean> {
    this.struct(holder, "/holder");
    this.struct(this.hostId, "/host_id");
    this.clearGoal(goalId);
    const rows = await this.q(SQL_RENEW_LEASE, [goalId, holder, epoch, ttl, this.tenant]);
    if (rows.length === 0) return false;
    await this.q(SQL_HEARTBEAT, [this.tenant, this.hostId]);
    return true;
  }

  private async releaseLease(goalId: string, holder: string, epoch: number): Promise<boolean> {
    this.struct(holder, "/holder");
    this.clearGoal(goalId);
    const rows = await this.q(SQL_RELEASE_LEASE, [goalId, holder, epoch, this.tenant]);
    return rows.length > 0;
  }

  private async revokeLease(goalId: string, holder: string, epoch: number, signal?: WaitSignal): Promise<{ epoch: number }> {
    this.struct(holder, "/holder");
    this.clearGoal(goalId);
    if (stopped(signal)) throw new Aborted();
    const rows = await this.q(SQL_REVOKE_LEASE, [goalId, holder, epoch, this.tenant]);
    const next = rows[0]?.["epoch"];
    if (next === undefined) throw new LeaseLost({ goal_id: goalId });
    return { epoch: num(next) };
  }

  private async takeOverForKill(
    goalId: string,
    killId: string,
    taker: string,
    opts?: Abortable,
  ): Promise<{ epoch: number }> {
    this.struct(taker, "/taker");
    this.clearGoal(goalId);
    assertNoSecret(killId, "/kill_id", this.known);
    aborted(opts);
    const signal = signalOf(opts);
    const pin = this.clients.getStore();
    if (pin !== undefined) {
      pin.queryBudgetMs = TAKEOVER_QUERY_BUDGET_MS;
      if (signal !== undefined) pin.signal = signal;
    }
    const authorized = await this.q(SQL_KILL_TAKEOVER_AUTH, [this.tenant, killId, goalId]);
    if (authorized.length === 0) throw new LeaseLost({ goal_id: goalId, kill_id: killId });
    try {
      return await this.tx(async () => {
        const txPin = this.clients.getStore();
        if (txPin !== undefined && signal !== undefined) txPin.signal = signal;
        await this.q(SQL_TAKEOVER_LOCK_TIMEOUT, [TAKEOVER_LOCK_TIMEOUT_MS]);
        await this.lockForKillTakeover(goalId, killId, signal);
        // Check authorization again while holding the exact Goal row that is fenced.
        const currentAuth = await this.q(SQL_KILL_TAKEOVER_AUTH, [this.tenant, killId, goalId]);
        if (currentAuth.length === 0) throw new LeaseLost({ goal_id: goalId, kill_id: killId });
        const rows = await this.q(SQL_KILL_TAKEOVER_LEASE, [this.tenant, goalId, taker, TAKEOVER_LEASE_MS]);
        const epoch = rows[0]?.["epoch"];
        if (epoch === undefined) throw new StoreUnavailable({ goal_id: goalId, kill_id: killId });
        return { epoch: num(epoch) };
      }, signal);
    } catch (error) {
      if (error instanceof StoreError) throw error;
      if (pgCode(error) === "55P03" || pgCode(error) === "57014") {
        throw new StoreUnavailable({ goal_id: goalId, kill_id: killId, partial: true });
      }
      throw error;
    }
  }

  private async lockForKillTakeover(goalId: string, killId: string, signal?: WaitSignal): Promise<boolean> {
    const pid = await this.noteBackend();
    const deadlineAt = Math.min(
      this.clients.getStore()?.deadlineAt ?? Number.POSITIVE_INFINITY,
      Date.now() + TAKEOVER_LOCK_TIMEOUT_MS,
    );
    let waiting = true;
    const locked = this.lockSnap(goalId, signal).finally(() => { waiting = false; });
    // The goal lock can fail while the independent cancel lane is in use.
    // The final await still propagates that failure to the transaction.
    void locked.catch(() => undefined);
    if (pid === undefined || this.lease === undefined) {
      await locked;
      return false;
    }

    let interrupted = false;
    for (let delay = TAKEOVER_WAIT_MS; waiting && Date.now() < deadlineAt; delay = TAKEOVER_RECHECK_MS) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          locked,
          new Promise<void>((resolve) => { timer = setTimeout(resolve, Math.min(delay, deadlineAt - Date.now())); }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
      if (!waiting || stopped(signal)) break;
      // A replacing cancel connection must not use the pool's ordinary five-second wait.
      // Give the dedicated lane a short chance, then use the existing independent bypass.
      const checkoutBudget = () => Math.min(TAKEOVER_RECHECK_MS, deadlineAt - Date.now());
      let held = await this.acquireBounded("cancel", checkoutBudget());
      if (held === undefined && waiting && !stopped(signal)) {
        held = await this.acquireBounded("bypass", checkoutBudget());
      }
      if (held === undefined) continue;
      let failure: unknown;
      try {
        if (!waiting || stopped(signal)) break;
        const pin: SessionPin = { client: held.client, inTransaction: false, queryBudgetMs: STOP_QUERY_BUDGET_MS, deadlineAt };
        if (signal !== undefined) pin.signal = signal;
        // Await this receipt even if the row lock arrives first: a confirmed
        // interruption must carry through to the caller's epoch fence.
        const terminated = await this.clients.run(pin, () => this.q(SQL_INTERRUPT_KILL_BLOCKER, [
            this.tenant, killId, goalId, pid, `cimedic/adv/${goalId}/`, TAKEOVER_MIN_TX_AGE_MS,
        ]));
        interrupted ||= terminated.some((row) => row["terminated"] === true);
      } catch (error) {
        failure = error;
        // The waiting transaction owns the deadline and can still succeed
        // without interruption, for example when the blocker commits first.
      } finally {
        held.release(this.evictedTx.has(held.client) ? new Error("aborted_evict") : failure);
      }
    }
    await locked;
    return interrupted;
  }

  private async recordHeartbeat(hostId: string): Promise<void> {
    if (hostId.length === 0) return;
    this.struct(hostId, "/host_id");
    await this.q(SQL_HEARTBEAT, [this.tenant, hostId]);
  }

  private async schedulerAlive(windowS: number): Promise<boolean> {
    const rows = await this.q(SQL_SCHEDULER_ALIVE, [this.tenant, windowS]);
    return rows.length > 0;
  }

  private claimStopFirst(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }, signal?: WaitSignal): Promise<ClaimedCommand[]> {
    const stopOnly = { ...query, kinds: ["stop_worker"] };
    return this.onPool("stop", () => this.claimCommands(stopOnly, signal), signal).then((stopChosen) => {
      if (stopChosen.length > 0) return stopChosen;
      const rest = query.kinds.filter((kind) => kind !== "stop_worker");
      if (rest.length === 0) return stopChosen;
      const restQuery = { ...query, kinds: rest };
      if (this.lease !== undefined) return this.onPool("general", () => this.claimCommands(restQuery, signal), signal);
      return this.serialize(() => this.claimCommands(restQuery, signal), signal);
    });
  }

  private async claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }, signal?: WaitSignal): Promise<ClaimedCommand[]> {
    this.struct(query.holder, "/holder");
    const wantsStop = query.kinds.includes("stop_worker");
    if (!wantsStop) await this.reap(signal);
    const marked: Array<{ id: string; holder: string; tokens: string[] }> = [];
    const handedOver = new Set<string>();
    try {
      const result = await this.tx(async () => {
        const pin = this.clients.getStore();
        if (pin !== undefined && signal !== undefined) pin.signal = signal;
        const chosen: ClaimedCommand[] = [];
        const seen = new Set<string>();
        const take = async (kinds: readonly string[], slots: { n: number } | undefined): Promise<void> => {
          const absorb = async (canNew: boolean): Promise<void> => {
            const room = query.limit - chosen.length;
            if (room <= 0) return;
            const rows = await this.q(SQL_CLAIM, [kinds, room, this.tenant, canNew]);
            for (const row of rows) {
              if (chosen.length >= query.limit) break;
              const kind = str(row["kind"]);
              if (!kinds.includes(kind)) continue;
              const id = str(row["id"]);
              if (seen.has(id)) continue;
              const held = flag(row["slot_held"]);
              if (kind === "start_worker" && !held && slots !== undefined && slots.n >= this.maxRunning) continue;
              const token = randomBytes(16).toString("hex");
              const slot = kind === "start_worker" || held;
              const claimed = await this.q(SQL_MARK_CLAIMED, [token, query.holder, query.lease_ms, slot, id, this.tenant]);
              const claimedAt = persistedClaimTimestamp(claimed[0]?.["claimed_at"]);
              seen.add(id);
              if (kind === "stop_worker") marked.push({ id, holder: query.holder, tokens: [token] });
              if (kind === "start_worker" && !held && slots !== undefined) slots.n += 1;
              const payload = recordOf(row["payload"]);
              const spawn = row["spawn_intent_at"];
              const view: Record<string, unknown> = {
                claim_token: token,
                goal_kill_requested: flag(row["kill_requested"]),
                spawn_intent_at: spawn == null ? null : spawn instanceof Date ? spawn.toISOString() : String(spawn),
                spawn_host: row["spawn_host"] == null ? null : String(row["spawn_host"]),
                outbox_id: id,
                id,
                goal_id: str(row["goal_id"]),
                kind,
                task_id: str(row["task_id"]),
                payload,
                idem_key: str(row["idem_key"]),
                state: "running",
                attempts: num(row["attempts"]) + 1,
                rearm_count: num(row["rearm_count"]),
                reason: payload["reason"],
                claim_holder: query.holder,
                last_error: null,
                error_code: null,
              };
              if (claimedAt !== undefined) view["claimed_at"] = claimedAt;
              const eventId = row["enqueued_event_id"];
              if (typeof eventId === "string" && eventId.length > 0) view["enqueued_event_id"] = eventId;
              chosen.push(view as unknown as ClaimedCommand);
            }
          };
          const canNew = slots === undefined || slots.n < this.maxRunning;
          await absorb(canNew);
          if (canNew && slots !== undefined && slots.n >= this.maxRunning && chosen.length < query.limit) {
            await absorb(false);
          }
        };
        if (wantsStop) {
          await this.recoverUncertainStops(query, chosen, seen, marked, handedOver);
          await take(["stop_worker"], undefined);
        }
        const rest = query.kinds.filter((kind) => kind !== "stop_worker");
        if (rest.length > 0 && chosen.length < query.limit) {
          let slots: { n: number } | undefined;
          if (rest.includes("start_worker")) {
            await this.q(SQL_BULKHEAD_LOCK, ["bulkhead:start_worker"]);
            const counted = await this.q(SQL_SLOT_COUNT);
            slots = { n: num(counted[0]?.["n"]) };
            await this.hooks?.afterBulkheadCount?.();
          }
          await take(rest, slots);
        }
        return chosen;
      }, signal);
      // COMMIT ack confirmed: only now may a successfully handed-over id leave
      // the map. On commit_unknown the catch below merges every candidate in.
      for (const id of handedOver) this.uncertainStopClaims.delete(id);
      return result;
    } catch (error) {
      if (error instanceof StoreUnavailable && error.commit_unknown === true) this.rememberUncertainStops(marked);
      throw error;
    }
  }

  /** Keep only stop rows whose COMMIT ack was lost. A later handover rotates that token. */
  private rememberUncertainStops(marked: readonly { id: string; holder: string; tokens: string[] }[]): void {
    for (const mark of marked) {
      const existing = this.uncertainStopClaims.get(mark.id);
      const merged = existing === undefined
        ? [...mark.tokens]
        : [...new Set([...existing.tokens, ...mark.tokens])];
      this.uncertainStopClaims.set(mark.id, { id: mark.id, holder: mark.holder, tokens: merged });
    }
  }

  /**
   * Fence a stop row that may already be running under a token no caller received.
   * A match rotates the token and does not bump attempts. Zero rows means the
   * earlier transaction rolled back; those candidates are left in the map and the
   * normal claim runs. A RETURNING row without kind is not a match: older stubs
   * answer every RETURNING with `{ id }` and must still fall through to SQL_CLAIM.
   * Resolved ids are only removed after the claim transaction COMMITs.
   */
  private async recoverUncertainStops(
    query: { holder: string; limit: number; lease_ms: number },
    chosen: ClaimedCommand[],
    seen: Set<string>,
    marked: Array<{ id: string; holder: string; tokens: string[] }>,
    handedOver: Set<string>,
  ): Promise<void> {
    const pending = [...this.uncertainStopClaims.values()].filter((mark) => mark.holder === query.holder);
    for (const mark of pending) {
      if (chosen.length >= query.limit) break;
      const token = randomBytes(16).toString("hex");
      const candidates = [...mark.tokens, token];
      const rows = await this.q(SQL_HANDOVER_STOP, [token, query.lease_ms, mark.id, this.tenant, mark.holder, candidates]);
      const row = rows[0];
      if (row === undefined || str(row["kind"]) !== "stop_worker") {
        const status = await this.q(SQL_STOP_CANDIDATE_STATUS, [mark.id, this.tenant]);
        const probe = status[0];
        if (probe !== undefined) {
          const state = str(probe["state"]);
          const holder = str(probe["holder"]);
          const claimToken = probe["claim_token"] == null ? "" : str(probe["claim_token"]);
          const live = flag(probe["live"]);
          const attempts = num(probe["attempts"]);
          const settled = state !== "running"
            || holder !== mark.holder
            || !candidates.includes(claimToken)
            || !live
            || attempts > 4;
          if (settled) handedOver.add(mark.id);
        }
        continue;
      }
      const id = str(row["id"]);
      if (id.length === 0 || seen.has(id)) continue;
      seen.add(id);
      handedOver.add(id);
      marked.push({ id, holder: query.holder, tokens: candidates });
      const payload = recordOf(row["payload"]);
      const spawn = row["spawn_intent_at"];
      const view: Record<string, unknown> = {
        claim_token: token,
        goal_kill_requested: flag(row["kill_requested"]),
        spawn_intent_at: spawn == null ? null : spawn instanceof Date ? spawn.toISOString() : String(spawn),
        spawn_host: row["spawn_host"] == null ? null : String(row["spawn_host"]),
        outbox_id: id,
        id,
        goal_id: str(row["goal_id"]),
        kind: "stop_worker",
        task_id: str(row["task_id"]),
        payload,
        idem_key: str(row["idem_key"]),
        state: "running",
        attempts: num(row["attempts"]),
        rearm_count: num(row["rearm_count"]),
        reason: payload["reason"],
        claim_holder: query.holder,
        last_error: null,
        error_code: null,
      };
      const claimedAt = persistedClaimTimestamp(row["claimed_at"]);
      if (claimedAt !== undefined) view["claimed_at"] = claimedAt;
      const eventId = row["enqueued_event_id"];
      if (typeof eventId === "string" && eventId.length > 0) view["enqueued_event_id"] = eventId;
      chosen.push(view as unknown as ClaimedCommand);
    }
  }

  private scheduleReap(): void {
    if (this.reapFlight) return;
    this.reapFlight = true;
    const run = (): Promise<void> => this.reap();
    const job = this.lease !== undefined ? this.onPool("general", run) : this.serialize(run);
    void job.then(() => undefined, () => undefined).finally(() => {
      this.reapFlight = false;
    });
  }

  private async reap(signal?: WaitSignal): Promise<void> {
    const current = this.clients.getStore();
    if (signal !== undefined && current?.signal !== signal) {
      const client = current?.client ?? this.db;
      const pin: SessionPin = { client, inTransaction: false, dedicated: current?.dedicated ?? client, signal };
      if (current?.pid !== undefined) pin.pid = current.pid;
      if (current?.queryBudgetMs !== undefined) pin.queryBudgetMs = current.queryBudgetMs;
      return this.clients.run(pin, () => this.reap(signal));
    }
    const goals = await this.q(SQL_REAP_CANDIDATES, [this.tenant]);
    for (const goal of goals) {
      const goalId = str(goal["goal_id"]);
      try {
        await this.tx(async (work) => {
          const locked = await this.q(SQL_LOCK_GOAL_NOWAIT, [goalId, this.tenant]);
          if (locked.length === 0) return;
          work.snap = await this.lockSnap(goalId);
          work.goalId = goalId;
          work.initialTerminal = work.snap.terminal;
          const rows = await this.q(SQL_REAP_RECHECK, [goalId, this.tenant]);
          const ordered = [...rows].sort((left, right) => reapRank(left["kind"]) - reapRank(right["kind"]));
          const newlyExhausted = new Set<string>();
          for (const raw of ordered) {
            if (flag(raw["claim_open"])) continue;
            const locked = await this.lockCommand(str(raw["id"]));
            if (locked === undefined || !this.exhaustedClaim(locked)) continue;
            const text = locked.last_error ?? "claims exhausted";
            await this.applyDead(work, locked, "claims_exhausted", text, this.exhaustedDigest(text));
            if (locked.kind === "start_worker" || locked.kind === "run_review") newlyExhausted.add(locked.task_id);
          }
          await this.ensureStopCoverage(work, newlyExhausted);
        });
      } catch (error) {
        if (pgCode(error) === "55P03") continue;
        throw error;
      }
    }
  }

  private async assertCommandLive(
    outboxId: string,
    token: string,
    opts?: { readonly lock?: boolean; readonly signal?: { readonly aborted: boolean } },
  ): Promise<{ live: boolean; kill_requested: boolean; goal_terminal: boolean; stop_requested: boolean }> {
    this.struct(outboxId, "/outbox_id");
    this.struct(token, "/claim_token");
    if (stopped(opts?.signal)) throw new Aborted();
    if (opts?.lock === true) {
      return this.tx(async () => {
        const pin = this.clients.getStore();
        const signal = opts?.signal;
        if (pin !== undefined && signal !== undefined) pin.signal = signal;
        const peek = await this.q(SQL_PEEK_GOAL, [outboxId, this.tenant]);
        const goalId = peek[0]?.["goal_id"];
        if (typeof goalId === "string") {
          // The share-lock wait needs the backend pid so an abort can cancel it.
          const pid = await this.noteBackend();
          if (pin !== undefined && pid !== undefined) pin.pid = pid;
          await this.q(SQL_LOCK_GOAL_SHARE, [goalId, this.tenant]);
        }
        return this.live(outboxId, token);
      }, opts?.signal);
    }
    return this.live(outboxId, token);
  }

  private async live(outboxId: string, token: string): Promise<{ live: boolean; kill_requested: boolean; goal_terminal: boolean; stop_requested: boolean }> {
    const rows = await this.q(SQL_LIVE, [outboxId, this.tenant]);
    const row = rows[0];
    if (row === undefined) return { live: false, kill_requested: false, goal_terminal: false, stop_requested: false };
    const stop = await this.q(SQL_STOP_EXISTS, [str(row["goal_id"]), str(row["task_id"]), this.tenant]);
    const state = str(row["goal_state"]);
    return {
      live: str(row["claim_token"]) === token && flag(row["fresh"]),
      kill_requested: flag(row["kill_requested"]),
      goal_terminal: state === "finished" || state === "stopped",
      stop_requested: stop.length > 0,
    };
  }

  private async beginSpawn(outboxId: string, token: string, opts?: Abortable): Promise<BeginSpawnResult> {
    this.struct(outboxId, "/outbox_id");
    this.struct(token, "/claim_token");
    this.struct(this.hostId, "/host_id");
    aborted(opts);
    const signal = signalOf(opts);
    return this.tx(async (work) => {
      const pin = this.clients.getStore();
      if (pin !== undefined && signal !== undefined) pin.signal = signal;
      const goalId = await this.peekGoal(outboxId);
      if (goalId === undefined) return { ok: false, reason: "not_live" };
      work.snap = await this.lockSnap(goalId, signal);
      work.goalId = goalId;
      const row = await this.lockCommand(outboxId);
      if (row === undefined) return { ok: false, reason: "not_live" };
      if (row.kind === "stop_worker") return row.claim_token === token && row.fresh ? { ok: false, reason: "wrong_kind" } : { ok: false, reason: "not_live" };
      if (row.claim_token !== token || !row.fresh) return { ok: false, reason: "not_live" };
      if (work.snap.kill_requested) return { ok: false, reason: "kill_requested" };
      if (work.snap.terminal) return { ok: false, reason: "goal_terminal" };
      const stop = await this.q(SQL_STOP_EXISTS, [goalId, row.task_id, this.tenant]);
      if (stop.length > 0) return { ok: false, reason: "stop_requested" };
      const runs = num(work.snap.spent["worker_runs"]);
      const max = num(work.snap.budget["max_worker_runs"], 1);
      if (row.kind === "start_worker" && runs >= max) return { ok: false, reason: "budget_exhausted" };
      if (row.spawn_intent_at !== null) return { ok: true, already: true };
      const marked = await this.q(SQL_MARK_SPAWN, [outboxId, this.hostId, this.tenant, token]);
      if (marked.length === 0) {
        work.poisoned = true;
        return { ok: false, reason: "not_live" };
      }
      return { ok: true };
    });
  }

  private async appendCommandEvents(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<StoredEvent[]> {
    this.struct(outboxId, "/outbox_id");
    this.struct(token, "/claim_token");
    return this.tx(async (work) => {
      const loaded = await this.lockOwned(work, outboxId, token, { requireGoal: true });
      // last_claim_token matches only fail/complete replay. A write needs the live token.
      if (loaded === undefined || loaded.state !== "running" || loaded.claim_token !== token || !loaded.fresh) {
        throw new StaleClaim({ outbox_id: outboxId });
      }
      const stored = await this.writeDrafts(work, loaded, drafts, "appendCommandEvents");
      const again = await this.lockCommand(outboxId);
      if (again === undefined || again.state !== "running" || again.claim_token !== token || !again.fresh) {
        throw new StaleClaim({ goal_id: work.goalId, outbox_id: outboxId, task_id: loaded.task_id });
      }
      return stored;
    });
  }

  private async completeCommand(outboxId: string, token: string, drafts: readonly Record<string, unknown>[], opts?: Abortable): Promise<CompleteCommandResult> {
    this.struct(outboxId, "/outbox_id");
    this.struct(token, "/claim_token");
    // R11-06/R12-05: a real secret and a literal "[REDACTED]" are different
    // calls. Without a replay key the digest covers redacted params plus
    // redaction metadata; with one it is a keyed HMAC over the raw params.
    const digest = completeParamsDigest(drafts, { knownSecrets: this.known, replayHmacKey: this.replayKey });
    return this.tx(async (work) => {
      const pin = this.clients.getStore();
      const signal = signalOf(opts);
      if (pin !== undefined && signal !== undefined) pin.signal = signal;
      if (drafts.length === 0) {
        const row = await this.lockCommand(outboxId);
        if (row === undefined || row.claim_token !== token) return { ok: false, reason: "stale_claim" };
        if (row.last_outcome === "complete" && replayDigestMatches(row.last_params_sha256, digest) && row.state === "done") return { ok: true, replayed: true };
        if (!row.fresh || row.claim_token !== token) return { ok: false, reason: "stale_claim" };
        if (row.kind !== "stop_worker") throw new InvalidEvent({ outbox_id: outboxId, errors: [{ path: "/drafts", code: "exit_required" }] });
        await this.hooks?.beforeCommandDone?.();
        const marked = await this.q(SQL_MARK_DONE, [outboxId, digest, false, this.tenant, token]);
        if (marked.length === 0) {
          work.poisoned = true;
          return { ok: false, reason: "stale_claim" };
        }
        return { ok: true };
      }
      const row = await this.lockOwned(work, outboxId, token);
      if (row === undefined) return { ok: false, reason: "stale_claim" };
      // H-18 W11: the completion allowlist also applies to replayed batches.
      assertCommandEntry("completeCommand", asKind(row.kind), drafts, row.goal_id, row.id);
      if (row.last_outcome === "complete" && replayDigestMatches(row.last_params_sha256, digest) && row.state === "done") return { ok: true, replayed: true };
      if (!row.fresh || row.claim_token !== token) return { ok: false, reason: "stale_claim" };
      await this.writeDrafts(work, row, drafts, "completeCommand");
      const again = await this.lockCommand(outboxId);
      if (again === undefined || again.state !== "running" || again.claim_token !== token || !again.fresh) {
        work.poisoned = true;
        return { ok: false, reason: "stale_claim" };
      }
      if (row.kind === "start_worker" && !await this.seen(work, "worker.exited", row.task_id)) {
        throw new InvalidEvent({ outbox_id: outboxId, errors: [{ path: "/drafts", code: "exit_required" }] });
      }
      await this.hooks?.beforeCommandDone?.();
      const release = await this.seen(work, "worker.exited", row.task_id);
      if (release) {
        const start = row.kind === "start_worker" ? row : await this.commandFor(work, row.task_id, "start_worker");
        if (start !== undefined) await this.q(SQL_RELEASE_SLOT, [start.id, this.tenant]);
      }
      const marked = await this.q(SQL_MARK_DONE, [outboxId, digest, release ? false : row.slot_held, this.tenant, token]);
      if (marked.length === 0) {
        work.poisoned = true;
        return { ok: false, reason: "stale_claim" };
      }
      return { ok: true };
    });
  }

  private async failCommand(outboxId: string, token: string, failure: Failure): Promise<FailCommandResult> {
    this.struct(outboxId, "/outbox_id");
    this.struct(token, "/claim_token");
    if ("dead" in failure) {
      const code = failure.dead.error_code;
      if (typeof code !== "string" || code.length === 0) {
        throw new InvalidEvent({ outbox_id: outboxId, errors: [{ path: "/error_code", code: "invalid" }] });
      }
    }
    // R11-06/R12-05: keyed HMAC over the raw failure, or the redacted-
    // metadata digest; last_error stays redacted either way.
    const digest = lastParamsDigest(failure, { knownSecrets: this.known, replayHmacKey: this.replayKey });
    return this.tx(async (work) => {
      const row = await this.lockOwned(work, outboxId, token);
      if (row === undefined) return { ok: false, reason: "stale_claim" };
      if (row.last_outcome === "fail" && replayDigestMatches(row.last_params_sha256, digest) && (row.state === "pending" || row.state === "dead")) {
        return { ok: true, state: row.state === "dead" ? "dead" : "pending", replayed: true };
      }
      if (row.claim_token !== token || !row.fresh) return { ok: false, reason: "stale_claim" };
      if ("dead" in failure) {
        if (await this.spawnBlocked(work, row)) {
          throw new InvalidEvent({ outbox_id: outboxId, goal_id: work.goalId, errors: [{ path: "/error_code", code: "dead_after_spawn_intent" }] });
        }
        await this.applyDead(work, row, failure.dead.error_code, failure.dead.error, digest, token);
        if (work.poisoned) return { ok: false, reason: "stale_claim" };
        return { ok: true, state: "dead" };
      }
      if (row.attempts >= 4) {
        await this.applyDead(work, row, "claims_exhausted", failure.error, digest, token);
        if (work.poisoned) return { ok: false, reason: "stale_claim" };
        return { ok: true, state: "dead" };
      }
      await this.hooks?.beforeCommandDone?.();
      const marked = await this.q(SQL_MARK_RETRY, [outboxId, failure.retry_in_ms, prepareLastError(failure.error, this.known), digest, this.tenant, token]);
      if (marked.length === 0) {
        work.poisoned = true;
        return { ok: false, reason: "stale_claim" };
      }
      return { ok: true, state: "pending" };
    });
  }

  private async lockOwned(
    work: TxState,
    outboxId: string,
    token: string,
    options?: { requireGoal: true },
  ): Promise<CommandSnap | undefined> {
    const goalId = await this.peekGoal(outboxId);
    if (goalId === undefined) {
      if (options?.requireGoal === true) throw new GoalNotFound({ outbox_id: outboxId });
      return undefined;
    }
    work.snap = await this.lockSnap(goalId);
    work.goalId = goalId;
    work.initialTerminal = work.snap.terminal;
    const row = await this.lockCommand(outboxId);
    if (row === undefined || (row.claim_token !== token && row.last_claim_token !== token)) return undefined;
    return row;
  }

  private async peekGoal(outboxId: string): Promise<string | undefined> {
    const rows = await this.q(SQL_PEEK_GOAL, [outboxId, this.tenant]);
    const goalId = rows[0]?.["goal_id"];
    return typeof goalId === "string" ? goalId : undefined;
  }

  private async lockCommand(outboxId: string): Promise<CommandSnap | undefined> {
    const rows = await this.q(SQL_LOCK_COMMAND, [outboxId, this.tenant]);
    const row = rows[0];
    return row === undefined ? undefined : commandOf(row);
  }

  /** The replay digest for a store-written dead letter. The text is already redacted at rest. */
  private exhaustedDigest(text: string): string {
    return lastParamsDigest(
      { dead: { error_code: "claims_exhausted", error: text } },
      { knownSecrets: this.known, replayHmacKey: this.replayKey },
    );
  }

  private async applyDead(work: TxState, row: CommandSnap, errorCode: string, errorText: string, digest: string, token?: string): Promise<void> {
    const redacted = prepareLastError(errorText, this.known);
    const cause = await this.rootCause(work);
    await this.appendMany(work, [{
      type: "outbox.dead", v: 1, actor: "host", task_id: row.task_id, causation_id: cause,
      idem_key: row.rearm_count > 0 ? `${row.id}:outbox.dead:${row.rearm_count}` : `${row.id}:outbox.dead`,
      payload: { outbox_id: row.id, kind: row.kind, task_id: row.task_id, attempts: Math.max(1, row.attempts), error_code: errorCode, last_error: redacted },
    }], "failCommand");
    const traced = await this.startEvidence(work, row);
    const closed = row.kind === "run_review"
      ? await this.reviewHasResult(work, row)
      : await this.seen(work, "worker.exited", row.task_id);
    let release = false;
    if (row.kind === "start_worker" && !traced) {
      const verdict = checkResultBatch(
        null,
        {
          kind: "start_worker",
          outbox_id: row.id,
          state: "dead",
          error_code: errorCode,
          spawn_intent_at: row.spawn_intent_at,
          worker_started: traced,
          task_id: row.task_id,
        },
        [
          { type: "outbox.dead", outbox_id: row.id, error_code: errorCode },
          { type: "worker.exited", reason: "crashed", exit_code: null, outbox_id: row.id },
        ],
      );
      if (!("ok" in verdict)) {
        throw new InvalidEvent({ goal_id: work.goalId, outbox_id: row.id, errors: [{ path: "/drafts", code: verdict.code }] });
      }
      const nextCause = await this.lastCause(work);
      await this.appendMany(work, [{
        type: "worker.exited", v: 1, actor: "host", task_id: row.task_id, causation_id: nextCause,
        idem_key: `${row.id}:worker.exited`,
        payload: { task_id: row.task_id, outbox_id: row.id, exit_code: null, signal: null, reason: "crashed", duration_ms: 0, detail: "" },
      }], "failCommand");
      release = true;
    } else if ((row.kind === "start_worker" || row.kind === "run_review") && traced && !closed) {
      await this.enqueue(work, {
        kind: "stop_worker", task_id: row.task_id,
        payload: { task_id: row.task_id, reason: "stop", grace_ms: 5000 },
        idem_key: `stop_worker:${row.task_id}`,
      }, "normal");
    }
    await this.hooks?.beforeCommandDone?.();
    if (token === undefined) {
      await this.q(SQL_MARK_DEAD_REAP, [row.id, errorCode, redacted, digest, release ? false : row.slot_held, this.tenant]);
      return;
    }
    const marked = await this.q(SQL_MARK_DEAD, [row.id, errorCode, redacted, digest, release ? false : row.slot_held, this.tenant, token]);
    if (marked.length === 0) work.poisoned = true;
  }

  private async writeDrafts(work: TxState, command: CommandSnap, drafts: readonly Record<string, unknown>[], entry: "appendCommandEvents" | "completeCommand"): Promise<StoredEvent[]> {
    const kind = asKind(command.kind);
    if (entry === "appendCommandEvents") assertCommandEntry(entry, kind, drafts, work.goalId, command.id);
    if (kind !== "stop_worker") {
      for (const raw of drafts) {
        const outbox = recordOf(raw["payload"])["outbox_id"];
        if (typeof outbox === "string" && outbox !== command.id) {
          throw new StaleClaim({ goal_id: work.goalId, task_id: command.task_id, outbox_id: command.id });
        }
      }
    }
    await this.gate(work, command, drafts, entry);
    const stored: StoredEvent[] = [];
    for (const raw of drafts) {
      const draft = asDraft(raw);
      assertEventDraftClear(draft, this.known);
      if (draft.task_id !== command.task_id) throw new StaleClaim({ goal_id: work.goalId, task_id: command.task_id, outbox_id: command.id });
      const payload = recordOf(draft.payload);
      const payloadOutbox = payload["outbox_id"];
      if (draft.type === "worker.progress") {
        const expected = `worker.progress:${String(payloadOutbox)}:${String(payload["sample_seq"])}`;
        if (draft.idem_key !== expected) throw new InvalidEvent({ goal_id: work.goalId, idem_key: draft.idem_key, errors: [{ path: "/idem_key", code: "invalid" }] });
        const prior = await this.lookup(work, draft.idem_key);
        if (prior !== undefined) {
          if (recordOf(prior.envelope["payload"])["tree_hash"] !== payload["tree_hash"]) {
            work.poisoned = true;
            throw new IdempotencyConflict({ goal_id: work.goalId, idem_key: draft.idem_key });
          }
          stored.push({ ...prior.envelope, duplicate: true });
          continue;
        }
      }
      const [event] = await this.appendMany(work, [raw], entry, kind);
      if (event !== undefined) stored.push(event);
    }
    return stored;
  }

  private async gate(work: TxState, command: CommandSnap, drafts: readonly Record<string, unknown>[], entry: "appendCommandEvents" | "completeCommand"): Promise<void> {
    await this.assertEvidenceExit(work, command, drafts);
    const types = drafts.map((raw) => raw["type"]);
    const closes = types.some((type) => type === "worker.exited" || type === "review.passed" || type === "review.rejected" || type === "guard.escalated");
    if (entry !== "completeCommand" && !closes) return;
    if (command.kind === "stop_worker") {
      await this.gateStop(work, command, drafts);
      return;
    }
    const events = drafts.map((raw) => ({ ...recordOf(raw["payload"]), type: raw["type"] }));
    const verdict = checkResultBatch(
      { kind: command.kind, outbox_id: command.id },
      { kind: command.kind, outbox_id: command.id, task_id: command.task_id },
      events,
    );
    if (!("ok" in verdict)) throw new InvalidEvent({ goal_id: work.goalId, outbox_id: command.id, errors: [{ path: "/drafts", code: verdict.code }] });
    for (const raw of drafts) {
      if (raw["type"] !== "worker.exited") continue;
      if (raw["idem_key"] !== `${command.id}:worker.exited`) {
        throw new InvalidEvent({ goal_id: work.goalId, outbox_id: command.id, errors: [{ path: "/idem_key", code: "invalid" }] });
      }
    }
  }

  private async gateStop(work: TxState, command: CommandSnap, drafts: readonly Record<string, unknown>[]): Promise<void> {
    if (command.idem_key !== `stop_worker:${command.task_id}` || drafts.length !== 1) {
      throw new EntryNotAllowed({ goal_id: work.goalId, outbox_id: command.id });
    }
    for (const raw of drafts) {
      const draft = asDraft(raw);
      const payload = recordOf(draft.payload);
      if (draft.type === "review.rejected") {
        const review = await this.commandFor(work, command.task_id, "run_review");
        const reviewStarted = review !== undefined && await this.seen(work, "review.started", command.task_id);
        const traced = review !== undefined && (review.spawn_intent_at !== null || reviewStarted);
        if (!traced) {
          throw new InvalidEvent({ goal_id: work.goalId, outbox_id: command.id, errors: [{ path: "/spawn_intent_at", code: "no_start_trace" }] });
        }
        if (review?.state === "running") throw new EntryNotAllowed({ goal_id: work.goalId, outbox_id: command.id });
        const events = drafts.map((item) => ({ ...recordOf(item["payload"]), type: item["type"] }));
        const stopClaim: { kind: string; outbox_id: string; task_id: string } = {
          kind: "stop_worker",
          outbox_id: command.id,
          task_id: command.task_id,
        };
        const verdict = checkResultBatch(
          stopClaim,
          {
            kind: "run_review",
            outbox_id: review?.id,
            state: review?.state,
            error_code: review?.error_code,
            has_result: await this.reviewHasResult(work, review),
            spawn_intent_at: review?.spawn_intent_at ?? null,
            review_started: reviewStarted,
            task_id: command.task_id,
          },
          events,
        );
        if (!("ok" in verdict)) throw new InvalidEvent({ goal_id: work.goalId, outbox_id: command.id, errors: [{ path: "/drafts", code: verdict.code }] });
        if (review === undefined || draft.idem_key !== `${review.id}:review.result`) {
          throw new InvalidEvent({ goal_id: work.goalId, outbox_id: command.id, errors: [{ path: "/idem_key", code: "invalid" }] });
        }
        continue;
      }
      if (draft.type !== "worker.exited") continue;
      const start = await this.commandFor(work, command.task_id, "start_worker");
      const workerStarted = await this.seen(work, "worker.started", command.task_id);
      const hasExited = await this.seen(work, "worker.exited", command.task_id);
      const traced = start !== undefined && (start.spawn_intent_at !== null || workerStarted);
      if (start === undefined || start.state !== "dead" || start.error_code !== "claims_exhausted" || !traced || hasExited) {
        throw new EntryNotAllowed({ goal_id: work.goalId, outbox_id: command.id });
      }
      if (payload["outbox_id"] !== start.id || payload["reason"] !== "crashed" || draft.idem_key !== `${start.id}:worker.exited`) {
        throw new InvalidEvent({ goal_id: work.goalId, outbox_id: command.id, errors: [{ path: "/outbox_id", code: "invalid" }] });
      }
      const events = drafts.map((item) => ({ ...recordOf(item["payload"]), type: item["type"] }));
      const verdict = checkWorkerExitBatch(
        { kind: "stop_worker", outbox_id: command.id, task_id: command.task_id },
        {
          kind: "start_worker",
          outbox_id: start.id,
          state: start.state,
          error_code: start.error_code,
          spawn_intent_at: start.spawn_intent_at,
          worker_started: workerStarted,
          has_result: hasExited,
          task_id: command.task_id,
        },
        events,
      );
      if (!("ok" in verdict)) {
        throw new InvalidEvent({ goal_id: work.goalId, outbox_id: command.id, errors: [{ path: "/drafts", code: verdict.code }] });
      }
    }
  }

  private async assertEvidenceExit(work: TxState, command: CommandSnap, drafts: readonly Record<string, unknown>[]): Promise<void> {
    const reasons: string[] = [];
    const take = (type: unknown, taskId: unknown, payload: Record<string, unknown>): void => {
      if (type !== "worker.exited" || payload["outbox_id"] !== command.id) return;
      if (taskId !== command.task_id && payload["task_id"] !== command.task_id) return;
      reasons.push(typeof payload["reason"] === "string" ? payload["reason"] : "");
    };
    for (const event of work.staged) {
      take(event.envelope["type"], event.envelope["task_id"], recordOf(event.envelope["payload"]));
    }
    let loaded = false;
    const prior = async (): Promise<void> => {
      if (loaded) return;
      loaded = true;
      const rows = await this.q(SQL_EXIT_REASON, [work.goalId, this.tenant, command.task_id, command.id]);
      for (const row of rows) reasons.push(str(row["reason"]));
    };
    for (const raw of drafts) {
      if (raw["type"] === "task.evidence") {
        await prior();
        if (reasons.length === 0 || reasons.some((reason) => reason !== "exited")) {
          work.poisoned = true;
          throw new InvalidEvent({ goal_id: work.goalId, outbox_id: command.id, errors: [{ path: "/reason", code: "invalid" }] });
        }
      }
      take(raw["type"], raw["task_id"], recordOf(raw["payload"]));
    }
  }

  private async commandFor(work: TxState, taskId: string, kind: string): Promise<CommandSnap | undefined> {
    const memory = work.commands.find((row) => row.task_id === taskId && row.kind === kind);
    if (memory !== undefined) return memory;
    const rows = await this.q(SQL_COMMAND_BY_KIND, [work.goalId, taskId, kind, this.tenant]);
    const row = rows[0];
    return row === undefined ? undefined : commandOf(row);
  }

  private async seen(work: TxState, type: string, taskId: string): Promise<boolean> {
    const staged = work.staged.some((event) => event.envelope["type"] === type && (event.envelope["task_id"] === taskId || recordOf(event.envelope["payload"])["task_id"] === taskId));
    if (staged) return true;
    const rows = await this.q(SQL_SEEN_TYPE, [work.goalId, type, taskId, this.tenant]);
    return rows.length > 0;
  }

  private async lastCause(work: TxState): Promise<string> {
    const stagedId = work.staged[work.staged.length - 1]?.envelope["id"];
    if (typeof stagedId === "string") return stagedId;
    const rows = await this.q(SQL_LAST_EVENT_ID, [work.goalId, this.tenant]);
    const id = rows[0]?.["id"];
    if (typeof id !== "string") throw new InvalidEvent({ goal_id: work.goalId, errors: [{ path: "/causation_id", code: "causation_required" }] });
    return id;
  }

  private async startEvidence(work: TxState, row: CommandSnap): Promise<boolean> {
    if (row.spawn_intent_at !== null) return true;
    const type = row.kind === "run_review" ? "review.started" : "worker.started";
    return this.seen(work, type, row.task_id);
  }

  private async reviewHasResult(work: TxState, row: CommandSnap | undefined): Promise<boolean> {
    if (row === undefined) return false;
    if (await this.lookup(work, `${row.id}:review.result`) !== undefined) return true;
    if (await this.seen(work, "review.passed", row.task_id)) return true;
    return this.seen(work, "review.rejected", row.task_id);
  }

  private async spawnBlocked(work: TxState, row: CommandSnap): Promise<boolean> {
    if (row.kind !== "start_worker" && row.kind !== "run_review") return false;
    return this.startEvidence(work, row);
  }

  private stopClaimable(row: CommandSnap): boolean {
    if (row.state === "pending") return true;
    return row.state === "running" && (row.fresh || row.attempts < 4);
  }

  private stopReady(row: CommandSnap): boolean {
    if (row.state === "pending") return row.attempts < 4;
    if (row.state === "running") return row.fresh || row.attempts < 4;
    return false;
  }

  private exhaustedClaim(row: CommandSnap): boolean {
    if (row.attempts < 4) return false;
    if (row.state === "pending") return true;
    return row.state === "running" && !row.fresh;
  }

  private rememberCommand(work: TxState, row: CommandSnap): void {
    const index = work.commands.findIndex((item) => item.idem_key === row.idem_key);
    if (index >= 0) work.commands[index] = row;
    else work.commands.push(row);
  }

  private async rootCause(work: TxState): Promise<string> {
    const staged = work.staged.find((event) => event.envelope["type"] === "goal.received" && num(event.envelope["goal_seq"]) === 1);
    const stagedId = staged?.envelope["id"];
    if (typeof stagedId === "string") return stagedId;
    const rows = await this.q(SQL_ROOT_EVENT, [work.goalId, this.tenant]);
    const id = rows[0]?.["id"];
    if (typeof id !== "string") {
      throw new InvalidEvent({ goal_id: work.goalId, errors: [{ path: "/causation_id", code: "causation_required" }] });
    }
    return id;
  }

  private async ensureStopCoverage(work: TxState, newlyExhausted: ReadonlySet<string>): Promise<void> {
    const commands = (await this.q(SQL_GOAL_COMMANDS, [work.goalId, this.tenant])).map((row) => commandOf(row));
    const tasks = new Set<string>();
    for (const row of commands) {
      if (!newlyExhausted.has(row.task_id)) continue;
      if (row.kind !== "start_worker" && row.kind !== "run_review") continue;
      if (row.state !== "dead") continue;
      if (!await this.startEvidence(work, row)) continue;
      const closed = row.kind === "run_review" ? await this.reviewHasResult(work, row) : await this.seen(work, "worker.exited", row.task_id);
      if (!closed) tasks.add(row.task_id);
    }
    for (const taskId of tasks) {
      const covered = commands.some((row) => row.idem_key === `stop_worker:${taskId}` && this.stopReady(row));
      if (covered) continue;
      await this.enqueue(work, {
        kind: "stop_worker",
        task_id: taskId,
        payload: { task_id: taskId, reason: "stop", grace_ms: 5000 },
        idem_key: `stop_worker:${taskId}`,
      }, "normal");
    }
  }

  private async requestKill(
    target: string,
    actor: string,
    killId: string,
    meta: { request_id: string; audit: Record<string, unknown> },
    opts?: KillRequestOptions,
  ): Promise<{ goal_ids: string[] }> {
    aborted(opts);
    assertNoSecret(target, "/target", this.known);
    assertNoSecret(killId, "/kill_id", this.known);
    assertNoSecret(actor, "/actor", this.known);
    assertNoSecret(meta.request_id, "/request_id", this.known);
    const audit = bindKillAudit(target, killId, meta, this.known);
    const scope = target === "*" ? "global" : "goal";
    const signal = signalOf(opts);
    let k1Committed = false;
    let globalEffective = false;
    try {
      const phase = await this.tx(async () => {
        const pin = this.clients.getStore();
        if (pin !== undefined && signal !== undefined) pin.signal = signal;
        await this.q(SQL_KILL_INSERT, [this.tenant, killId, scope, target, actor, meta.request_id, audit.role, audit.action]);
        let rows = await this.q(SQL_KILL_LOCK, [killId, this.tenant]);
        const row = rows[0];
        if (row === undefined) throw new IdempotencyConflict({ kill_id: killId });
        if (str(row["scope"]) !== scope || str(row["target"]) !== target || str(row["actor"]) !== actor) {
          throw new IdempotencyConflict({ kill_id: killId });
        }
        // Old registered rows predate durable audit context. A validated retry
        // can fill it once; automatic recovery never invents caller identity.
        if ((row["request_id"] === null || row["request_role"] === null || row["request_action"] === null) && str(row["state"]) === "registered") {
          const filled = await this.q(SQL_KILL_CONTEXT_FILL, [this.tenant, killId, meta.request_id, audit.role, audit.action]);
          if (filled.length > 0) {
            rows = await this.q(SQL_KILL_LOCK, [killId, this.tenant]);
          }
        } else if ((row["request_id"] == null || row["request_role"] == null || row["request_action"] == null) && str(row["state"]) === "members_fixed") {
          const prior = (await this.q(SQL_KILL_AUDIT_LOOKUP, [this.tenant, killId, target]))[0];
          if (prior === undefined || str(prior["role"]) !== audit.role || str(prior["action"]) !== audit.action) {
            throw new IdempotencyConflict({ kill_id: killId });
          }
          const restored = await this.q(SQL_KILL_CONTEXT_RESTORE, [this.tenant, killId, str(prior["request_id"]), str(prior["role"]), str(prior["action"])]);
          if (restored.length > 0) rows = await this.q(SQL_KILL_LOCK, [killId, this.tenant]);
        }
        let current = rows[0];
        if (current === undefined) throw new IdempotencyConflict({ kill_id: killId });
        if (current["request_id"] == null || current["request_role"] == null || current["request_action"] == null) {
          if (str(current["state"]) !== "completed") throw new IdempotencyConflict({ kill_id: killId });
          const previousAudit = (await this.q(SQL_KILL_AUDIT_LOOKUP, [this.tenant, killId, target]))[0];
          if (previousAudit === undefined) throw new IdempotencyConflict({ kill_id: killId });
          current = {
            ...current,
            request_id: previousAudit["request_id"],
            request_role: previousAudit["role"],
            request_action: previousAudit["action"],
          };
        }
        if (str(current["request_role"]) !== audit.role || str(current["request_action"]) !== audit.action) {
          throw new IdempotencyConflict({ kill_id: killId });
        }
        if (str(current["state"]) === "completed") return { state: "done" as const, request_id: str(current["request_id"]), goal_ids: await this.killGoalIds(current) };
        return { state: "go" as const, request_id: str(current["request_id"]), goal_ids: [] as string[] };
      });
      if (phase.state === "done") {
        if (scope === "global") opts?.onRegistered?.(killId, phase.goal_ids);
        return { goal_ids: phase.goal_ids };
      }
      k1Committed = true;
      await this.hooks?.afterKillStepCommit?.({ step: scope === "global" ? "G1" : "K1" });
      if (scope === "global") {
        const effective = await this.makeGlobalKillEffective(killId, signal);
        globalEffective = true;
        opts?.onRegistered?.(killId, effective.goal_ids);
        if (effective.transitioned) await this.hooks?.afterKillStepCommit?.({ step: "G3" });
        await this.drainGlobalKill(killId, effective.goal_ids, actor, signal);
        return { goal_ids: effective.goal_ids };
      }
      await this.processSingleKill(killId, target, actor, signal);
      return { goal_ids: [target] };
    } catch (error) {
      const domain = error instanceof IdempotencyConflict || error instanceof GoalNotFound || error instanceof InvalidEvent;
      if (k1Committed && !domain && killTransportFailure(error)) {
        const details = killFailureDetails(error);
        if (scope === "goal" || globalEffective) throw new StoreUnavailable({ ...details, partial: true, kill_id: killId });
        throw new StoreUnavailable();
      }
      if (error instanceof StoreError) throw error;
      if (pgCode(error) === "55P03" || pgCode(error) === "57014") {
        if ((scope === "goal" && k1Committed) || (scope === "global" && globalEffective)) {
          throw new StoreUnavailable({ partial: true, kill_id: killId });
        }
        throw new StoreUnavailable();
      }
      throw error;
    }
  }

  private async killGoalIds(row: Record<string, unknown>): Promise<string[]> {
    if (str(row["scope"]) === "goal") return [str(row["target"])];
    return (await this.q(SQL_KILL_MEMBERS, [this.tenant, str(row["kill_id"])]))
      .map((member) => str(member["goal_id"])).filter(Boolean);
  }

  private async makeGlobalKillEffective(killId: string, signal?: WaitSignal): Promise<{ goal_ids: string[]; transitioned: boolean }> {
    const callPin = this.clients.getStore();
    const priorBudget = callPin?.queryBudgetMs;
    if (callPin !== undefined) callPin.queryBudgetMs = GLOBAL_KILL_G2_BUDGET_MS;
    const deadlineAt = Date.now() + GLOBAL_KILL_G2_BUDGET_MS;
    const admission = `admission:${this.tenant}`;
    try {
      // Commit membership before attempting to obtain any contended Goal row
      // locks. Each member can then authorize its own takeover. A submission
      // seeing this state under the admission lock waits for publication.
      const prepared = await this.tx(async () => {
        await this.q(SQL_BULKHEAD_LOCK, [admission]);
        const row = (await this.q(SQL_KILL_LOCK, [killId, this.tenant]))[0];
        if (row === undefined || str(row["scope"]) !== "global") throw new IdempotencyConflict({ kill_id: killId });
        const state = str(row["state"]);
        if (state === "completed" || state === "effective") {
          return { state: "effective" as const, goal_ids: await this.killGoalIds(row) };
        }
        if (state === "members_fixed") return { state: "existing" as const };
        if (state !== "registered" || row["request_id"] == null || row["request_role"] == null || row["request_action"] == null) {
          throw new IdempotencyConflict({ kill_id: killId });
        }

        const members = await this.q(SQL_KILL_GLOBAL_GOALS, [this.tenant]);
        await this.hooks?.afterGlobalMembersSelected?.();
        for (const member of members) {
          const goalId = str(member["id"]);
          if (goalId.length > 0) await this.q(SQL_KILL_MEMBER_INSERT, [this.tenant, killId, goalId]);
        }
        await this.q(SQL_KILL_GLOBAL_MEMBERS_FIXED, [this.tenant, killId]);
        return { state: "prepared" as const };
      }, signal, deadlineAt);
      if (prepared.state === "effective") return { goal_ids: prepared.goal_ids, transitioned: false };
      if (prepared.state === "prepared") await this.hooks?.afterKillStepCommit?.({ step: "G2" });

      return await this.tx(async () => {
        await this.q(SQL_BULKHEAD_LOCK, [admission]);
        const row = (await this.q(SQL_KILL_LOCK, [killId, this.tenant]))[0];
        if (row === undefined || str(row["scope"]) !== "global") throw new IdempotencyConflict({ kill_id: killId });
        const state = str(row["state"]);
        const goalIds = await this.killGoalIds(row);
        if (state === "completed" || state === "effective") return { goal_ids: goalIds, transitioned: false };
        if (state !== "members_fixed") throw new IdempotencyConflict({ kill_id: killId });

        await this.q(SQL_TAKEOVER_LOCK_TIMEOUT, [TAKEOVER_LOCK_TIMEOUT_MS]);
        for (const goalId of goalIds) {
          if (await this.lockForKillTakeover(goalId, killId, signal)) {
            await this.q(SQL_KILL_TAKEOVER_LEASE, [this.tenant, goalId, this.hostId, TAKEOVER_LEASE_MS]);
          }
        }
        if (goalIds.length > 0) await this.q(SQL_KILL_FLAG_MANY, [this.tenant, goalIds]);
        const prior = (await this.q(SQL_KILL_AUDIT_LOOKUP, [this.tenant, killId, "*"]))[0];
        const audit = prepareAudit({
          role: str(row["request_role"] ?? prior?.["role"]), action: str(row["request_action"] ?? prior?.["action"]), target: "*",
          request_id: str(row["request_id"] ?? prior?.["request_id"]), kill_id: killId, knownSecrets: this.known,
        });
        if (row["request_id"] == null || row["request_role"] == null || row["request_action"] == null) {
          const restored = await this.q(SQL_KILL_CONTEXT_RESTORE, [this.tenant, killId, audit.request_id, audit.role, audit.action]);
          if (restored.length === 0) throw new IdempotencyConflict({ kill_id: killId });
        }
        if (prior === undefined) await this.insertAudit(audit, undefined, await this.nowIso());
        await this.q(SQL_KILL_GLOBAL_EFFECTIVE, [this.tenant, killId]);
        if (goalIds.length === 0) await this.q(SQL_KILL_GLOBAL_COMPLETE, [this.tenant, killId]);
        return { goal_ids: goalIds, transitioned: true };
      }, signal, deadlineAt);
    } finally {
      if (callPin !== undefined) {
        if (priorBudget === undefined) delete callPin.queryBudgetMs;
        else callPin.queryBudgetMs = priorBudget;
      }
    }
  }

  private async processSingleKill(killId: string, target: string, actor: string, signal?: WaitSignal): Promise<void> {
    let processed: boolean;
    for (;;) {
      try {
        processed = await this.tx(async (work) => {
      const pin = this.clients.getStore();
      if (pin !== undefined && signal !== undefined) pin.signal = signal;
      await this.q(SQL_KILL_MEMBER_WAIT_TIMEOUT, [TAKEOVER_WAIT_MS]);
      work.snap = await this.lockSnap(target, signal);
      work.goalId = target;
      work.initialTerminal = work.snap.terminal;
      const held = await this.q(SQL_KILL_LOCK, [killId, this.tenant]);
      const row = held[0];
      if (row === undefined || str(row["scope"]) !== "goal" || str(row["target"]) !== target || str(row["actor"]) !== actor) {
        throw new IdempotencyConflict({ kill_id: killId });
      }
      if (str(row["state"]) === "completed") return false;
      if (row["request_id"] == null || row["request_role"] == null || row["request_action"] == null) throw new IdempotencyConflict({ kill_id: killId });
      await this.q(SQL_KILL_FLAG, [target, this.tenant]);
      work.snap.kill_requested = true;
      const root = await this.rootCause(work);
      await this.appendMany(work, [{
        type: "operator.kill", v: 1, actor, task_id: null, causation_id: root,
        idem_key: `kill:${killId}`,
        payload: { scope: "goal", request_id: str(row["request_id"]), kill_id: killId },
      }], "requestKill");
      await this.enqueueKillStops(work, root);
      const prepared = prepareAudit({
        role: str(row["request_role"]), action: str(row["request_action"]), target,
        request_id: str(row["request_id"]), kill_id: killId, knownSecrets: this.known,
      });
      await this.insertAudit(prepared, undefined, await this.nowIso());
      await this.q(SQL_KILL_COMPLETE, [killId, this.tenant]);
      work.notifyGoal = true;
      work.notifyCommands = true;
      return true;
        }, signal);
        break;
      } catch (error) {
        if (pgCode(error) !== "55P03") throw error;
        await this.takeOverForKill(target, killId, this.hostId, signal === undefined ? undefined : { signal });
      }
    }
    if (processed) await this.hooks?.afterKillMemberCommit?.();
  }

  private async enqueueKillStops(work: TxState, root: string): Promise<void> {
    const tasks = await this.q(SQL_WORKER_TASKS, [work.goalId, this.tenant]);
    for (const task of tasks) {
      const taskId = str(task["task_id"]);
      if (taskId.length === 0 || await this.seen(work, "worker.exited", taskId)) continue;
      const idem = `stop_worker:${taskId}:kill`;
      const enqueued = await this.enqueue(work, {
        kind: "stop_worker", task_id: taskId, payload: { task_id: taskId, reason: "kill", grace_ms: 2000 }, idem_key: idem,
      }, "normal");
      if (enqueued.duplicate && !enqueued.rearmed) continue;
      const eventIdem = enqueued.rearmed ? `outbox.enqueued:${idem}:${enqueued.rearm_count ?? 0}` : `outbox.enqueued:${idem}`;
      await this.appendMany(work, [{
        type: "outbox.enqueued", v: 1, actor: "host", task_id: taskId, causation_id: root,
        idem_key: eventIdem,
        payload: { outbox_id: enqueued.outbox_id, kind: "stop_worker", task_id: taskId, idem_key: idem },
      }], "requestKill");
    }
  }

  private async drainGlobalKill(killId: string, goalIds: readonly string[], actor: string, signal?: WaitSignal): Promise<void> {
    for (const goalId of goalIds) {
      if (signal !== undefined) aborted({ signal });
      let processed: boolean;
      for (;;) {
        try {
          processed = await this.tx(async (work) => {
        const pin = this.clients.getStore();
        if (pin !== undefined && signal !== undefined) pin.signal = signal;
        const membership = await this.q(SQL_KILL_MEMBER_LOCK, [this.tenant, killId, goalId]);
        if (membership.length === 0 || membership[0]?.["processed_at"] != null) return false;
        await this.q(SQL_KILL_MEMBER_WAIT_TIMEOUT, [TAKEOVER_WAIT_MS]);
        work.snap = await this.lockSnap(goalId, signal);
        work.goalId = goalId;
        work.initialTerminal = work.snap.terminal;
        const held = await this.q(SQL_KILL_LOCK, [killId, this.tenant]);
        const request = held[0];
        if (request === undefined || str(request["scope"]) !== "global" || str(request["state"]) === "registered") {
          throw new IdempotencyConflict({ kill_id: killId });
        }
        await this.q(SQL_KILL_FLAG, [goalId, this.tenant]);
        work.snap.kill_requested = true;
        const root = await this.rootCause(work);
        await this.appendMany(work, [{
          type: "operator.kill", v: 1, actor, task_id: null, causation_id: root,
          idem_key: `kill:${killId}`,
          payload: { scope: "global", request_id: str(request["request_id"]), kill_id: killId },
        }], "requestKill");
        await this.enqueueKillStops(work, root);
        await this.q(SQL_KILL_MEMBER_COMPLETE, [this.tenant, killId, goalId]);
        await this.q(SQL_KILL_GLOBAL_COMPLETE, [this.tenant, killId]);
        work.notifyGoal = true;
        work.notifyCommands = true;
        return true;
          }, signal);
          break;
        } catch (error) {
          if (pgCode(error) !== "55P03") throw error;
          await this.takeOverForKill(goalId, killId, this.hostId, signal === undefined ? undefined : { signal });
        }
      }
      if (processed) {
        await this.hooks?.afterKillMemberCommit?.();
        await this.hooks?.afterKillStepCommit?.({ step: "G4", goal_id: goalId });
      }
    }
    await this.tx(async () => {
      await this.q(SQL_KILL_GLOBAL_COMPLETE, [this.tenant, killId]);
    }, signal);
  }

  private async listIncompleteKills(): Promise<IncompleteKill[]> {
    const rows = await this.q(SQL_LIST_INCOMPLETE_KILLS, [this.tenant]);
    return rows.map((row) => ({
      kill_id: str(row["kill_id"]),
      scope: str(row["scope"]) === "global" ? "global" : "goal",
      registered_at: isoOf(row["created_at"]),
      state: (str(row["state"]) === "registered" ? "registered" : str(row["state"]) === "effective" ? "effective" : "members_fixed") as IncompleteKill["state"],
      pending_goal_ids: Array.isArray(row["pending_goal_ids"]) ? row["pending_goal_ids"].map((id) => String(id)) : [],
    }));
  }

  private async resumeKill(killId: string, opts?: Abortable): Promise<{ goal_ids: string[] }> {
    aborted(opts);
    assertNoSecret(killId, "/kill_id", this.known);
    const signal = signalOf(opts);
    const rows = await this.q(SQL_KILL_LOOKUP, [killId, this.tenant]);
    const row = rows[0];
    if (row === undefined) throw new GoalNotFound({ kill_id: killId });
    const scope = str(row["scope"]);
    if (scope === "goal") {
      if (row["request_id"] == null || row["request_role"] == null || row["request_action"] == null) throw new StoreUnavailable({ kill_id: killId });
      const target = str(row["target"]);
      await this.processSingleKill(killId, target, str(row["actor"]), signal);
      return { goal_ids: [target] };
    }
    if (scope !== "global") throw new IdempotencyConflict({ kill_id: killId });
    if (str(row["state"]) === "registered" || str(row["state"]) === "members_fixed") {
      const effective = await this.makeGlobalKillEffective(killId, signal);
      if (effective.transitioned) await this.hooks?.afterKillStepCommit?.({ step: "G3" });
      await this.drainGlobalKill(killId, effective.goal_ids, str(row["actor"]), signal);
      return { goal_ids: effective.goal_ids };
    }
    const ids = await this.killGoalIds(row);
    if (str(row["state"]) !== "completed") await this.drainGlobalKill(killId, ids, str(row["actor"]), signal);
    return { goal_ids: ids };
  }

  private async noteDelivery(goalId: string, lease: Lease, consumer: string, seq: number): Promise<{ count: number; consumed: boolean }> {
    this.struct(lease.holder, "/holder");
    this.struct(consumer, "/consumer");
    this.clearGoal(goalId);
    return this.tx(async (work) => {
      work.snap = await this.lockSnap(goalId);
      work.goalId = goalId;
      await this.assertLease(goalId, lease, false);
      const cursor = await this.cursor(work, consumer);
      if (cursor >= seq) {
        const rows = await this.q(SQL_DELIVERY_COUNT, [goalId, consumer, seq, this.tenant]);
        await this.assertLease(goalId, lease, true);
        return { count: num(rows[0]?.["count"]), consumed: true };
      }
      const rows = await this.q(SQL_DELIVERY, [this.tenant, goalId, consumer, seq]);
      await this.assertLease(goalId, lease, true);
      return { count: num(rows[0]?.["count"], 1), consumed: false };
    });
  }

  private async countRecent(goalId: string, windowS: number, query: { exclude_types: readonly string[] }): Promise<{ count: number }> {
    this.clearGoal(goalId);
    const goal = await this.q(SQL_GOAL_EXISTS, [goalId, this.tenant]);
    if (goal.length === 0) throw new GoalNotFound({ goal_id: goalId });
    const rows = await this.q(SQL_RECENT_EVENTS, [goalId, windowS, query.exclude_types, this.tenant]);
    return { count: num(rows[0]?.["n"]) };
  }

  private async recordAudit(action: { role: string; action: string; target: string; request_id: string; kill_id?: string }): Promise<string> {
    const prepared = prepareAudit({
      role: action.role, action: action.action, target: action.target, request_id: action.request_id,
      kill_id: action.kill_id ?? null, knownSecrets: this.known,
    });
    const id = newEventId(Date.now()).replace(/^e_/, "a_");
    await this.q(SQL_INSERT_AUDIT, [this.tenant, id, prepared.role, prepared.action, prepared.target, prepared.request_id, prepared.kill_id]);
    return id;
  }

  private async putBlob(bytes: Uint8Array, signal?: WaitSignal, deadlineAt?: number, budget?: ArtifactBudget): Promise<{ sha256: string; bytes: number }> {
    if (stopped(signal)) throw new Aborted();
    const stored = encodeUtf8(prepareArtifactText(bytes, this.known));
    const deadline = deadlineAt ?? Date.now() + ARTIFACT_IO_BUDGET_MS;
    const staged = await this.disk.stageAsync(stored, deadline, signal);
    try {
      // Reclaim is its own committed transaction: the revocation of every
      // evicted tenant's seal eligibility is durable before any byte is
      // unlinked, so a rollback of the quota/publish step below can never
      // resurrect an authorization over bytes that are gone (R11-04).
      const marked = await this.tx(async () => {
        await this.q(SQL_BLOB_LOCK, ["blobs:quota"]);
        return this.reclaimMarked(staged.sha256);
      }, signal, deadline, budget);
      await this.unlinkReclaimed(marked, signal, deadline);
      await this.tx(async () => {
        await this.q(SQL_BLOB_LOCK, ["blobs:quota"]);
        // Same order as putArtifact and reclaim: quota, then this sha, then
        // the lease and upload rows. The lease used to land first, and a
        // concurrent seal of the same sha deadlocked (R13-05).
        await this.q(SQL_BLOB_LOCK, [`blob:${staged.sha256}`]);
        const referenced = await this.q(SQL_ARTIFACT_ROW, [staged.sha256]);
        const lease = await this.q(SQL_LEASE_SIZE, [staged.sha256]);
        const held = referenced.length > 0 ? 0 : num(lease[0]?.["byte_size"]);
        const sum = await this.q(SQL_UNREF_BYTES);
        if (referenced.length === 0 && num(sum[0]?.["n"]) - held + stored.byteLength > this.blobLimit) {
          throw new StoreUnavailable({ unreferenced_full: true });
        }
        await this.q(SQL_BLOB_LEASE, [this.tenant, staged.sha256, staged.bytes]);
        // The lease is physical. This row is what lets this tenant seal the sha later.
        await this.q(SQL_BLOB_UPLOAD, [this.tenant, staged.sha256]);
        // Publish before commit. The row must still be unreclaimed and unexpired
        // on the database clock. An empty read is not a live lease.
        await this.disk.publishAsync(staged.sha256, async () => {
          const live = await this.q(SQL_BLOB_LEASE_LIVE, [staged.sha256]);
          if (live.length !== 1) throw new StoreUnavailable();
        }, signal, deadline, referenced.length > 0);
      }, signal, deadline, budget);
    } catch (error) {
      // An aborted caller must get its rejection now. The staged leaf is not
      // referenced by any row yet, so its cleanup can finish in the background.
      if (error instanceof Aborted || stopped(signal)) {
        void this.disk.discardAsync(staged.sha256, deadline).catch(() => undefined);
      } else {
        await this.disk.discardAsync(staged.sha256, deadline);
      }
      throw error;
    }
    return { sha256: staged.sha256, bytes: staged.bytes };
  }

  private async putArtifact(goalId: string, kind: string, bytes: Uint8Array, signal?: WaitSignal, deadlineAt?: number, budget?: ArtifactBudget): Promise<{ sha256: string; bytes: number; duplicate: boolean }> {
    this.clearGoal(goalId);
    assertArtifactKind(kind, "putArtifact", this.known, goalId);
    if (stopped(signal)) throw new Aborted();
    const deadline = deadlineAt ?? Date.now() + ARTIFACT_IO_BUDGET_MS;
    const written = await this.putBlob(bytes, signal, deadline, budget);
    if (stopped(signal)) throw new Aborted();
    const duplicate = await this.tx(async () => {
      const pin = this.clients.getStore();
      if (pin !== undefined && signal !== undefined) pin.signal = signal;
      if (stopped(signal)) throw new Aborted();
      const goal = await this.q(SQL_GOAL_EXISTS, [goalId, this.tenant]);
      if (goal.length === 0) throw new GoalNotFound({ goal_id: goalId });
      await this.q(SQL_BLOB_LOCK, [`blob:${written.sha256}`]);
      const referenced = await this.q(SQL_ARTIFACT_ROW, [written.sha256]);
      const present = await this.q(SQL_LEASE_PRESENT, [written.sha256]);
      const retired = present.length === 0 || present[0]?.["reclaimed"] === true;
      // An unreferenced or reclaimed leaf may be a generation GC already
      // captured. Rotate before the reference commits so the new row owns a
      // fresh inode (R13-04). The wait yields, and the caller signal stays
      // on the pin until this transaction ends.
      if (stopped(signal)) throw new Aborted();
      if (referenced.length === 0 || retired) await this.disk.rotateGenerationAsync(written.sha256, signal, deadline);
      if (stopped(signal)) throw new Aborted();
      const size = await this.verifiedSizeAsync(written.sha256, signal, deadline);
      // Re-seal under the lock (R12-03): a reclaim that landed between
      // putBlob and this commit retired the lease and every upload. The
      // bytes are verified present, so restore the lease and this tenant's
      // upload atomically with the reference; GC's rechecks then skip them.
      await this.q(SQL_BLOB_LEASE, [this.tenant, written.sha256, size]);
      await this.q(SQL_BLOB_UPLOAD, [this.tenant, written.sha256]);
      await this.q(SQL_INSERT_ARTIFACT, [this.tenant, written.sha256, size]);
      const prior = await this.q(SQL_FIND_REF, [goalId, written.sha256, kind, this.tenant]);
      if (prior.length > 0) return true;
      await this.q(SQL_INSERT_REF, [this.tenant, goalId, written.sha256, kind]);
      return false;
    }, signal, deadline, budget);
    return { sha256: written.sha256, bytes: written.bytes, duplicate };
  }

  private async getArtifact(goalId: string, sha: string, signal?: WaitSignal, deadlineAt?: number): Promise<Uint8Array | null> {
    this.clearGoal(goalId);
    if (!SHA.test(sha)) throw new InvalidEvent({ goal_id: goalId, errors: [{ path: "/sha256", code: "invalid" }] });
    if (stopped(signal)) throw new Aborted();
    // One shared deadline covers the DB ref lookup and the disk read (R26-04).
    const deadline = deadlineAt ?? Date.now() + ARTIFACT_IO_BUDGET_MS;
    const body = async (): Promise<Uint8Array | null> => {
      const pin = this.clients.getStore();
      const previousDeadline = pin?.deadlineAt;
      if (pin !== undefined) pin.deadlineAt = deadline;
      try {
        if (Date.now() >= deadline) throw new StoreUnavailable();
        const rows = await this.q(SQL_FIND_REF_ANY, [goalId, sha, this.tenant]);
        if (rows.length === 0) return null;
        return await this.disk.readAsync(sha, signal, deadline);
      } catch (error) {
        if (error instanceof ArtifactCorrupt) throw new ArtifactCorrupt({ goal_id: goalId });
        // A filesystem failure already arrives sanitized from the disk layer.
        // Anything else that escaped it is still normalized here, so a raw OS
        // error naming a host path never reaches the caller (C2-ART-02).
        if (error instanceof StoreError) throw error;
        throw StoreUnavailable.wrap(error);
      } finally {
        if (pin !== undefined) {
          if (previousDeadline === undefined) delete pin.deadlineAt;
          else pin.deadlineAt = previousDeadline;
        }
      }
    };
    // The normal serialized path has no session pin, so the ref lookup used to
    // run without a connection deadline and a half-open socket hung it. Pin the
    // shared session here so q() bounds the query and evicts on timeout (R27-05).
    if (this.clients.getStore() !== undefined) return body();
    const pin: SessionPin = { client: this.db, inTransaction: false, deadlineAt: deadline };
    if (signal !== undefined) pin.signal = signal;
    return this.clients.run(pin, body);
  }

  private async getGoal(goalId: string): Promise<Record<string, unknown> | null> {
    this.clearGoal(goalId);
    const rows = await this.q(SQL_READ_GOAL_VIEW, [goalId, this.tenant]);
    const row = rows[0];
    return row === undefined ? null : goalView(row);
  }

  private async getGoalDiagnostics(goalId: string, signal?: WaitSignal): Promise<GoalDiagnosticsRecord | null> {
    const current = this.clients.getStore();
    const existingBudget = current?.queryBudgetMs;
    const pin: SessionPin = current === undefined
      ? { client: this.db, inTransaction: false }
      : { ...current };
    pin.queryBudgetMs = Math.min(existingBudget ?? DIAGNOSTICS_QUERY_BUDGET_MS, DIAGNOSTICS_QUERY_BUDGET_MS);
    if (signal !== undefined) pin.signal = signal;
    return this.clients.run(pin, () => this.readGoalDiagnostics(goalId));
  }

  private async readGoalDiagnostics(goalId: string): Promise<GoalDiagnosticsRecord | null> {
    const rows = await this.q(SQL_GOAL_DIAGNOSTICS, [goalId, this.tenant]);
    const row = rows[0];
    if (row === undefined) return null;
    try {
      return decodeGoalDiagnosticsRow(row, goalId);
    } catch {
      throw new StoreUnavailable();
    }
  }

  private async getTask(taskId: string): Promise<Record<string, unknown> | null> {
    assertNoSecret(taskId, "/task_id", this.known);
    const rows = await this.q("SELECT id, goal_id, role, step_id, plan_version, executor, objective, scope_globs, state, attempt, retry_of, result, failure FROM tasks WHERE id = $1 AND tenant_id = $2", [taskId, this.tenant]);
    return rows[0] ?? null;
  }

  private async getCommand(outboxId: string): Promise<Record<string, unknown> | null> {
    const rows = await this.q("SELECT id, goal_id, task_id, kind, state, payload, idem_key, attempts, slot_held, error_code, rearm_count FROM outbox WHERE id = $1 AND tenant_id = $2", [outboxId, this.tenant]);
    const row = rows[0];
    if (row === undefined) return null;
    return { ...row, outbox_id: row["id"], id: row["id"] };
  }

  private async findCommand(idemKey: string): Promise<Record<string, unknown> | null> {
    assertNoSecret(idemKey, "/idem_key", this.known);
    const rows = await this.q(SQL_COMMAND_BY_IDEM, [this.tenant, idemKey]);
    return rows[0] ?? null;
  }

  private async readEvents(goalId: string, after: number, limit: number): Promise<readonly Record<string, unknown>[]> {
    this.clearGoal(goalId);
    if (limit > 500) throw new InvalidEvent({ goal_id: goalId, errors: [{ path: "/limit", code: "invalid" }] });
    const rows = await this.q(SQL_READ_EVENTS, [goalId, after, limit, this.tenant]);
    return rows.map(envelopeOf);
  }

  private async readSnapshot(goalId: string): Promise<GoalSnapshot | null> {
    this.clearGoal(goalId);
    const client = this.clients.getStore()?.client ?? this.db;
    return this.clients.run({ client, inTransaction: true, dedicated: client }, () => this.snapshotOn(client, goalId));
  }

  private async snapshotOn(client: PgQueryable, goalId: string): Promise<GoalSnapshot | null> {
    // One snapshot, so a commit between the head and the pages cannot split the chain.
    await this.q("BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY");
    const state: CommitState = { commitSent: false };
    try {
      const head = await this.q(SQL_HEAD, [goalId, this.tenant]);
      const row = head[0];
      if (row === undefined) {
        await this.commitOrUnknown(this.clients.getStore(), client, state);
        return null;
      }
      const events: Record<string, unknown>[] = [];
      let after = 0;
      for (;;) {
        const page = await this.q(SQL_READ_EVENTS, [goalId, after, 500, this.tenant]);
        for (const item of page) events.push(envelopeOf(item));
        if (page.length < 500) break;
        const next = num(page[page.length - 1]?.["goal_seq"]);
        if (next <= after) break;
        after = next;
      }
      const pin = this.clients.getStore();
      if (stopped(pin?.signal)) throw new Aborted();
      await this.commitOrUnknown(pin, client, state);
      return { events, head: { last_seq: num(row["last_seq"]), last_hash: str(row["last_hash"]) } };
    } catch (error) {
      if (state.commitSent && error instanceof StoreUnavailable && error.commit_unknown === true) throw error;
      if (state.commitSent) {
        this.scheduleSessionLoss(client, error);
        throw new StoreUnavailable({ commit_unknown: true });
      }
      if (!this.evictedTx.has(client)) await this.rollback();
      this.scheduleSessionLoss(client, error);
      throw error;
    } finally {
      if (!this.evictedTx.has(client)) this.cancelDeadlines.delete(client);
    }
  }

  private async listGoalsToAdvance(holder: string, limit: number): Promise<string[]> {
    await this.hooks?.inAdvanceFn?.();
    const rows = await this.q(SQL_LIST_ADVANCE, [this.tenant, holder, limit]);
    return rows.map((row) => str(row["id"]));
  }

  private async listKillPending(): Promise<string[]> {
    const rows = await this.q(SQL_LIST_KILL_PENDING, [this.tenant]);
    return rows.map((row) => str(row["id"]));
  }

  private async subscribe(channel: "goal_events" | "commands_ready", onSignal: () => void): Promise<() => void> {
    const listen = this.listen;
    if (listen === undefined) throw new StoreUnavailable();
    this.listeners[channel].add(onSignal);
    this.bindListen(listen);
    if (!this.listening) {
      const epoch = this.listenEpoch;
      try {
        await this.listenQuery(listen, "LISTEN goal_events");
        await this.listenQuery(listen, "LISTEN commands_ready");
        if (this.disposing || this.listenEpoch !== epoch) {
          this.listening = false;
          if (!this.disposing) void this.recoverListen().catch(() => undefined);
        } else {
          this.listening = true;
        }
      } catch (error) {
        this.listening = false;
        // The caller is told no. It has no unsubscribe, so its listener may not stay behind.
        this.listeners[channel].delete(onSignal);
        // The first LISTEN can fail on a connection that died before anything
        // bound its handlers. No end or error event follows, so this is the
        // only place that can start recovery.
        if (this.listenFactory !== undefined && !this.disposing) void this.recoverListen().catch(() => undefined);
        // The caller sees a store failure, never the raw driver error.
        throw StoreUnavailable.wrap(error);
      }
    }
    return () => {
      this.listeners[channel].delete(onSignal);
    };
  }

  /**
   * One LISTEN statement with a client-side deadline. A connection that is
   * established but never answers would otherwise hold the recovery loop
   * forever; the timeout lets relisten() drop it and retry inside the
   * C2-NOTIFY-01 recovery budget. In recovery the deadline is the candidate's
   * remaining slice of the round, capped by the per-statement budget. A
   * driver rejection keeps its own shape here; subscribe() wraps what the
   * caller sees.
   */
  private listenQuery(listen: PgListen, sql: string, deadline?: number): Promise<void> {
    const budget = deadline === undefined
      ? LISTEN_QUERY_BUDGET_MS
      : Math.max(0, Math.min(LISTEN_QUERY_BUDGET_MS, deadline - monotonicNow()));
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new StoreUnavailable());
      }, budget);
      listen.query(sql).then(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      }, (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  private bindListen(listen: PgListen): void {
    if (this.boundClients.has(listen)) return;
    this.boundClients.add(listen);
    const notification = (message: { channel?: string; payload?: string }): void => {
      // A detached client's late events do nothing, even on a client that
      // offers no surgical removal API.
      if (!this.boundClients.has(listen)) return;
      const name = message.channel;
      if (name !== "goal_events" && name !== "commands_ready") return;
      // Every tenant listens on the same channels. The payload names its
      // tenant; another tenant's goal id and activity stop here. Postgres
      // always delivers a string, so anything else is only a bare doorbell.
      const payload = typeof message.payload === "string" ? message.payload : undefined;
      const goalId = payload === undefined ? undefined : notifyGoalId(payload, this.tenant);
      if (payload !== undefined && goalId === undefined) return;
      for (const listener of this.listeners[name]) listener(goalId);
    };
    const error = (): Promise<void> => {
      // A detached client's late error must not start a new recovery: the
      // close that detached it is already handing over to a replacement.
      if (!this.boundClients.has(listen)) return Promise.resolve();
      this.listenEpoch += 1;
      this.listening = false;
      // catch keeps a closed factory from becoming an unhandled rejection.
      // The promise is still returned so a caller that awaits the handler sees the new subscription.
      return this.recoverListen().catch(() => undefined);
    };
    const end = (): Promise<void> => {
      if (!this.boundClients.has(listen)) return Promise.resolve();
      this.listenEpoch += 1;
      this.listening = false;
      return this.recoverListen().catch(() => undefined);
    };
    listen.on("notification", notification);
    listen.on("error", error);
    listen.on("end", end);
    this.listenHandlers.set(listen, { notification, error, end });
  }

  private recoverListen(): Promise<void> {
    if (this.disposing) return Promise.resolve();
    if (this.recovering) {
      if (!this.listening) this.recoverAgain = true;
      return this.recoverHandle ?? Promise.resolve();
    }
    if (this.listen === undefined && this.listenFactory === undefined) return Promise.resolve();
    this.recovering = true;
    this.listening = false;
    this.recoverHandle = this.relisten().finally(() => {
      this.recovering = false;
      if (!this.recoverAgain || this.disposing || this.listening) {
        this.recoverAgain = false;
        return;
      }
      this.recoverAgain = false;
      void this.recoverListen().catch(() => undefined);
    });
    return this.recoverHandle;
  }

  /**
   * The candidate handshake under the round budget (R12-06). A half-open
   * endpoint that never completes connect() must not hold the whole
   * C2-NOTIFY-01 second: the wait ends at the candidate's deadline, the
   * client is dropped, and the next candidate gets the remaining budget.
   */
  private connectListenWithin(listen: PgListen, deadline: number): Promise<void> {
    const connect = listen.connect;
    if (connect === undefined) return Promise.resolve();
    const pending = connect.call(listen);
    // A late rejection after the deadline belongs to the dropped client.
    void pending.catch(() => undefined);
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new StoreUnavailable());
      }, Math.max(0, deadline - monotonicNow()));
      pending.then(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      }, (error: unknown) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
    });
  }

  private async relisten(): Promise<void> {
    let roundDeadline = monotonicNow() + RELISTEN_ROUND_MS;
    while (!this.disposing) {
      const epoch = this.listenEpoch;
      let created: PgListen | undefined;
      const candidateDeadline = Math.min(roundDeadline, monotonicNow() + LISTEN_CANDIDATE_MS);
      try {
        created = this.listenFactory?.();
        const listen = created ?? this.listen;
        if (listen === undefined) return;
        if (created !== undefined) {
          this.racedClients.add(created);
          this.bindListen(created);
        }
        if (created !== undefined || listen.connect !== undefined) {
          if (listen.connect !== undefined) await this.connectListenWithin(listen, candidateDeadline);
        }
        if (this.disposing) {
          await this.dropListen(created);
          return;
        }
        await this.listenQuery(listen, "LISTEN goal_events", candidateDeadline);
        await this.listenQuery(listen, "LISTEN commands_ready", candidateDeadline);
        if (this.disposing || this.listenEpoch !== epoch) {
          this.listening = false;
          await this.dropListen(created);
          if (this.disposing) return;
          continue;
        }
        if (created !== undefined) {
          const previous = this.listen;
          this.listen = created;
          this.replaceListen?.(created);
          // The replacement is listening now. Say so before the bounded close
          // of the old socket: a subscribe landing in that window must not
          // re-LISTEN on a client that already listens.
          this.listening = true;
          if (previous !== undefined && previous !== created) await this.dropListen(previous);
          // The new socket can die while the previous close is still in flight.
          if (this.disposing || this.listenEpoch !== epoch || this.listen !== created) {
            this.listening = false;
            await this.dropListen(created);
            if (this.disposing) return;
            continue;
          }
        }
        this.listening = true;
        return;
      } catch {
        this.listening = false;
        await this.dropListen(created);
        if (this.disposing) return;
        // While the round budget remains, fail over immediately: a hung
        // candidate must not spend the C2-NOTIFY-01 second on retry pacing.
        // Once the round is spent, pace the retry and open a fresh round.
        if (monotonicNow() >= roundDeadline) {
          await this.delayRetry();
          roundDeadline = monotonicNow() + RELISTEN_ROUND_MS;
        }
      }
    }
  }

  private detachListen(client: PgListen): void {
    const handlers = this.listenHandlers.get(client);
    const remover = (client as { removeListener?: ListenerRemover }).removeListener
      ?? (client as { off?: ListenerRemover }).off;
    if (handlers !== undefined && remover !== undefined) {
      // Remove only C2's own callbacks, by exact reference. The base client
      // error handler stays attached until close completes, so a late async
      // driver 'error' never crashes the host as an unhandled EventEmitter
      // error (R11-05). removeAllListeners would take the base handler too.
      remover.call(client, "notification", handlers.notification);
      remover.call(client, "error", handlers.error);
      remover.call(client, "end", handlers.end);
    }
    this.listenHandlers.delete(client);
    this.boundClients.delete(client);
  }

  /** Close a candidate that did not win. The winner stays in racedClients until shutdown. */
  private async dropListen(client: PgListen | undefined): Promise<void> {
    if (client === undefined || this.droppedListen.has(client)) return;
    this.droppedListen.add(client);
    this.detachListen(client);
    this.racedClients.delete(client);
    try {
      this.releaseListen?.(client);
    } catch {
      // The boot set is bookkeeping. The socket still has to close.
    }
    // Shutdown may already be ending this same client. A second end() would
    // count as a new close and can re-enter the end handler. The close is
    // bounded: a dead client whose end() never settles must not hold the
    // reconnect that is handing over to its replacement.
    await endClientWithin(client, LISTEN_CLEANUP_MS);
  }

  private delayRetry(): Promise<void> {
    if (this.disposing) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      const wake = (): void => {
        if (settled) return;
        settled = true;
        resolve();
      };
      this.wakeRetry.push(wake);
      this.reconnectTimer = setTimeout(() => {
        this.reconnectTimer = undefined;
        wake();
      }, 200) as unknown as number;
    });
  }

  markDisposing(): void {
    this.disposing = true;
    this.wakeRetries();
  }

  shutdown(): Promise<void> {
    if (this.disposeOnce !== undefined) return this.disposeOnce;
    this.markDisposing();
    this.disposeOnce = this.finishShutdown();
    return this.disposeOnce;
  }

  private wakeRetries(): void {
    if (this.reconnectTimer !== undefined) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    for (const wake of this.wakeRetry.splice(0)) wake();
  }

  private async finishShutdown(): Promise<void> {
    const clients: PgListen[] = [...this.racedClients];
    if (this.listen !== undefined && !clients.includes(this.listen)) clients.push(this.listen);
    await Promise.all(clients.map((client) => endClientWithin(client)));
    await this.awaitRecover();
    this.listen = undefined;
    this.listening = false;
  }

  private awaitRecover(): Promise<void> {
    const pending = this.recoverHandle;
    if (pending === undefined) return Promise.resolve();
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(finish, 1000);
      void pending.then(finish, finish);
    });
  }
}

class QueryFence implements PgQueryable {
  private readonly inner: PgQueryable;
  private readonly closed: () => boolean;

  constructor(inner: PgQueryable, closed: () => boolean) {
    this.inner = inner;
    this.closed = closed;
  }

  query(sql: string, params?: readonly unknown[]): Promise<{ rows: readonly Record<string, unknown>[] }> {
    if (this.closed()) return Promise.reject(new TransactionClosed());
    return this.inner.query(sql, params);
  }
}

class PgGoalTx implements EmergencyTx {
  private readonly backend: PgBackend;
  private readonly work: TxState;
  private readonly mode: Mode;
  private readonly client: PgQueryable;
  private readonly pending = new Set<Promise<unknown>>();
  private active: boolean;
  private fenced = false;

  constructor(backend: PgBackend, work: TxState, mode: Mode, client: PgQueryable) {
    this.backend = backend;
    this.work = work;
    this.mode = mode;
    this.client = new QueryFence(client, () => this.fenced);
    this.active = true;
  }

  close(): void {
    this.active = false;
    this.fenced = true;
  }

  finish(): Promise<void> {
    return Promise.all([...this.pending]).then(() => undefined);
  }

  settle(): Promise<void> {
    return Promise.allSettled([...this.pending]).then(() => undefined);
  }

  private use<T>(fn: () => Promise<T>): Promise<T> {
    if (!this.active || this.fenced) return Promise.reject(new TransactionClosed());
    const job = this.backend.runBound(this.client, fn);
    this.pending.add(job);
    void job.then(() => {
      this.pending.delete(job);
    }, () => {
      this.pending.delete(job);
    });
    return job;
  }

  appendEvents(drafts: readonly Record<string, unknown>[]): Promise<StoredEvent[]> {
    const entry: StoreEntry = this.mode === "emergency" ? "withEmergencyTx" : "withGoalTx";
    return this.use(() => this.backend.appendMany(this.work, drafts, entry));
  }

  updateGoalProjection(patch: ProjectionUpdate): Promise<void> {
    return this.use(() => this.backend.updateProjection(this.work, patch, this.mode));
  }

  upsertTaskProjection(task: Record<string, unknown>): Promise<void> {
    return this.use(() => this.backend.upsertTask(this.work, task, this.mode));
  }

  enqueueCommand(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<EnqueueResult> {
    return this.use(() => this.backend.enqueue(this.work, command, this.mode));
  }

  scheduleTimer(timer: { key: string; due_in_ms: number; purpose: string; ref: string }): Promise<{ generation: number }> {
    return this.use(() => this.backend.schedule(this.work, timer, this.mode));
  }

  cancelTimer(key: string): Promise<void> {
    return this.use(() => this.backend.cancelTimer(this.work, key, this.mode));
  }

  dueTimers(): Promise<readonly Record<string, unknown>[]> {
    return this.use(() => this.backend.due(this.work));
  }

  markTimerFired(key: string, generation: number): Promise<void> {
    return this.use(() => this.backend.markFired(this.work, key, generation, this.mode));
  }

  getCursor(consumer: string): Promise<number> {
    return this.use(() => this.backend.cursor(this.work, consumer));
  }

  advanceCursor(consumer: string, seq: number): Promise<void> {
    return this.use(() => this.backend.advance(this.work, consumer, seq, this.mode));
  }

  deadLetter(consumer: string, goalSeq: number, detector: string): Promise<void> {
    return this.use(() => this.backend.deadLetter(this.work, consumer, goalSeq, detector, this.mode));
  }

  now(): Promise<string> {
    return this.use(() => this.backend["nowIso"]());
  }

  readGoal(): Promise<Record<string, unknown>> {
    return this.use(async () => {
      const snap = this.work.snap;
      if (snap === null) throw new GoalNotFound({ goal_id: this.work.goalId });
      return {
        id: snap.id, goal_id: snap.id, state: snap.state, outcome: snap.outcome, stop_reason: snap.stop_reason,
        last_seq: snap.last_seq, last_hash: snap.last_hash, kill_requested: snap.kill_requested, spent: snap.spent,
      };
    });
  }

  listTasks(): Promise<readonly Record<string, unknown>[]> {
    return this.use(() => this.backend["q"](
      "SELECT id, goal_id, role, state, attempt FROM tasks WHERE goal_id = $1 AND tenant_id = $2",
      [this.work.goalId, this.work.tenant],
    ));
  }
}

interface WaitSignal {
  readonly aborted: boolean;
  addEventListener?(type: "abort", listener: () => void): void;
  removeEventListener?(type: "abort", listener: () => void): void;
}

function signalOf(opts?: Abortable | WaitSignal): WaitSignal | undefined {
  if (opts === undefined) return undefined;
  if ("signal" in opts) return opts.signal;
  if ("aborted" in opts && typeof opts.aborted === "boolean") return opts;
  return undefined;
}

function monotonicNow(): number {
  const clock = (globalThis as { performance?: { now(): number } }).performance;
  return clock === undefined ? Date.now() : clock.now();
}

function stopped(signal?: WaitSignal): boolean {
  return signal?.aborted === true;
}

/** Combines the caller's abort signal with the artifact deadline signal. */
function combineSignals(caller?: WaitSignal, budget?: WaitSignal): WaitSignal | undefined {
  if (caller === undefined) return budget;
  if (budget === undefined) return caller;
  if (caller === budget) return caller;
  return new CombinedSignal(caller, budget);
}

class CombinedSignal implements WaitSignal {
  aborted = false;
  private readonly listeners = new Set<() => void>();
  private readonly forward: () => void;
  private readonly first: WaitSignal;
  private readonly second: WaitSignal;

  constructor(first: WaitSignal, second: WaitSignal) {
    this.first = first;
    this.second = second;
    this.aborted = first.aborted || second.aborted;
    this.forward = (): void => {
      if (this.aborted) return;
      this.aborted = true;
      for (const listener of [...this.listeners]) listener();
    };
    first.addEventListener?.("abort", this.forward);
    second.addEventListener?.("abort", this.forward);
  }

  addEventListener(_type: "abort", listener: () => void): void {
    if (this.aborted) {
      listener();
      return;
    }
    this.listeners.add(listener);
  }

  removeEventListener(_type: "abort", listener: () => void): void {
    this.listeners.delete(listener);
  }
}

function isRollback(sql: string): boolean {
  return sql.trim().toUpperCase() === "ROLLBACK";
}

/** `tenant<TAB>goal`. Every tenant shares the two channels, so the payload says who may act on it. */
function notifyPayload(tenant: string, goalId: string): string {
  return `${tenant}\t${goalId}`;
}

/**
 * The goal id a notification carries for `tenant`, or undefined when it belongs
 * to another tenant. R11-08: a payload without the separator is a tenantless
 * legacy string from a mixed-version publisher; it is dropped, never forwarded
 * as a goal id. Consumers catch up safely by polling.
 */
function notifyGoalId(payload: string, tenant: string): string | undefined {
  const cut = payload.indexOf("\t");
  if (cut < 0) return undefined;
  return payload.slice(0, cut) === tenant ? payload.slice(cut + 1) : undefined;
}

function cancelledFlag(row: Record<string, unknown> | undefined): boolean {
  if (row === undefined) return false;
  const named = row["cancelled"];
  if (typeof named === "boolean") return named;
  return row["pg_cancel_backend"] === true;
}

function aborted(opts?: Abortable): void {
  if (stopped(signalOf(opts))) throw new Aborted();
}

function auditOf(audit: Record<string, unknown>, known: readonly string[]): PreparedAudit {
  const kill = audit["kill_id"];
  return prepareAudit({
    role: str(audit["role"]),
    action: str(audit["action"]),
    target: str(audit["target"]),
    request_id: str(audit["request_id"]),
    kill_id: typeof kill === "string" ? kill : null,
    knownSecrets: known,
  });
}

function auditClass(draft: EventDraft): boolean {
  if (AUDIT_TYPES.has(draft.type)) return true;
  return draft.type === "outbox.enqueued" && recordOf(draft.payload)["kind"] === "stop_worker";
}

function asKind(kind: string): CommandKind {
  if (kind === "start_worker" || kind === "stop_worker" || kind === "run_review") return kind;
  throw new InvalidEvent({ errors: [{ path: "/kind", code: "invalid" }] });
}

function asDraft(raw: Record<string, unknown>): EventDraft {
  return canonicalDraft(raw);
}

function snapOf(row: Record<string, unknown>): GoalSnap {
  const state = str(row["state"], "classify");
  const id = str(row["id"]);
  const hash = str(row["last_hash"]);
  return {
    id,
    state,
    outcome: row["outcome"] == null ? null : String(row["outcome"]),
    stop_reason: row["stop_reason"] == null ? null : String(row["stop_reason"]),
    last_seq: num(row["last_seq"]),
    last_hash: hash.length > 0 ? hash : genesisHash(id),
    kill_requested: flag(row["kill_requested"]),
    spent: recordOf(row["spent"]),
    budget: recordOf(row["budget"]),
    terminal: state === "finished" || state === "stopped",
  };
}

function reapRank(kind: unknown): number {
  return kind === "stop_worker" ? 0 : 1;
}

function stopExecutable(state: string, attempts: number, leaseLive: boolean): boolean {
  if (state === "pending") return attempts < 4;
  if (state === "running") return leaseLive || attempts < 4;
  return false;
}

function commandOf(row: Record<string, unknown>): CommandSnap {
  const spawn = row["spawn_intent_at"];
  return {
    id: str(row["id"]),
    goal_id: str(row["goal_id"]),
    task_id: str(row["task_id"]),
    kind: str(row["kind"]),
    state: str(row["state"]),
    claim_token: row["claim_token"] == null ? null : String(row["claim_token"]),
    attempts: num(row["attempts"]),
    slot_held: flag(row["slot_held"]),
    spawn_intent_at: spawn == null ? null : String(spawn),
    last_error: row["last_error"] == null ? null : String(row["last_error"]),
    error_code: row["error_code"] == null ? null : String(row["error_code"]),
    last_outcome: row["last_outcome"] == null ? null : String(row["last_outcome"]),
    last_params_sha256: row["last_params_sha256"] == null ? null : String(row["last_params_sha256"]),
    last_claim_token: row["last_claim_token"] == null ? null : String(row["last_claim_token"]),
    idem_key: str(row["idem_key"]),
    payload: recordOf(row["payload"]),
    fingerprint: str(row["fingerprint"]),
    rearm_count: num(row["rearm_count"]),
    fresh: flag(row["fresh"]),
  };
}

function envelopeOf(row: Record<string, unknown>): Record<string, unknown> {
  return {
    tenant_id: row["tenant_id"], goal_id: row["goal_id"], goal_seq: num(row["goal_seq"]), id: row["id"],
    ts: isoOf(row["ts"]), task_id: row["task_id"], causation_id: row["causation_id"], type: row["type"],
    v: num(row["v"], 1), actor: row["actor"], payload: row["payload"], payload_sha256: row["payload_sha256"],
    idem_key: row["idem_key"], prev_hash: row["prev_hash"], hash: row["hash"],
  };
}

function goalView(row: Record<string, unknown>): Record<string, unknown> {
  const lastSeq = row["last_seq"];
  return {
    ...row,
    id: str(row["id"]),
    goal_id: str(row["id"]),
    ...(lastSeq !== undefined ? { last_seq: num(lastSeq) } : {}),
  };
}

function secretsOf(record: Record<string, unknown>): string[] {
  const named = record["known_secrets"] ?? record["knownSecrets"];
  return Array.isArray(named) ? named.filter((item): item is string => typeof item === "string") : [];
}

function configuredHost(record: Record<string, unknown>, known: readonly string[], fallback: string): string {
  const raw = record["host_id"];
  const hostId = typeof raw === "string" && raw.length > 0 ? raw : fallback;
  assertStructural(hostId, "/host_id", known);
  return hostId;
}

function textField(config: unknown, key: string): string | undefined {
  const value = recordOf(config)[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function recordOf(value: unknown): Record<string, unknown> {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Record<string, unknown>;
  return {};
}

function str(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function persistedClaimTimestamp(value: unknown): string | undefined {
  // Older SQL doubles may omit RETURNING rows or columns. Preserve the optional
  // port contract without inventing a timestamp; consumers must reject missing time.
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(value) || !Number.isFinite(Date.parse(value))) {
    throw new StoreUnavailable();
  }
  return value;
}

function num(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

function flag(value: unknown): boolean {
  return value === true || value === "t" || value === "true" || value === 1;
}

const EVENT_ID = /^e_[0-9A-HJKMNP-TV-Z]{26}$/;
const GOAL_ID = /^g_[0-9A-HJKMNP-TV-Z]{26}$/;
const EVENT_TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

function testHooksEnabled(): boolean {
  // Test-only id and clock. create() already rejects options outside test.
  // eslint-disable-next-line no-restricted-properties
  return process.env["NODE_ENV"] === "test";
}

function hookedEventId(hooks: object | undefined, timeMs: number): string {
  if (!testHooksEnabled() || hooks === undefined) return newEventId(timeMs);
  const idGen = (hooks as { idGen?: unknown }).idGen;
  if (typeof idGen !== "function") return newEventId(timeMs);
  const next = (idGen as () => unknown)();
  if (typeof next === "string" && EVENT_ID.test(next)) return next;
  return newEventId(timeMs);
}

function hookedEventTs(hooks: object | undefined, fallback: string): string {
  if (!testHooksEnabled() || hooks === undefined) return fallback;
  const clockOverride = (hooks as { clockOverride?: unknown }).clockOverride;
  if (typeof clockOverride !== "function") return fallback;
  const next = (clockOverride as () => unknown)();
  if (typeof next === "string" && EVENT_TS.test(next)) return next;
  return fallback;
}

function hookedGoalId(hooks: object | undefined, timeMs: number): string {
  if (!testHooksEnabled() || hooks === undefined) return newGoalId(timeMs);
  const goalIdGen = (hooks as { goalIdGen?: unknown }).goalIdGen;
  if (typeof goalIdGen !== "function") return newGoalId(timeMs);
  const next = (goalIdGen as () => unknown)();
  if (typeof next === "string" && GOAL_ID.test(next)) return next;
  return newGoalId(timeMs);
}

function isoOf(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (!Number.isNaN(parsed)) return new Date(parsed).toISOString();
  }
  return new Date().toISOString();
}

function evidenceShas(evidence: unknown): string[] {
  if (!Array.isArray(evidence)) return [];
  const shas: string[] = [];
  for (const item of evidence) {
    if (typeof item !== "string") return [];
    const match = /^artifact:([0-9a-f]{64})/.exec(item);
    if (match?.[1] === undefined) return [];
    shas.push(match[1]);
  }
  return shas;
}

function sameShas(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const a = [...left].sort();
  const b = [...right].sort();
  return a.every((sha, index) => sha === b[index]);
}

function encodeUtf8(text: string): Uint8Array {
  const host = globalThis as { TextEncoder?: new () => { encode(input: string): Uint8Array } };
  if (host.TextEncoder === undefined) throw new InvalidEvent({ errors: [{ path: "/bytes", code: "artifact_not_utf8" }] });
  return new host.TextEncoder().encode(text);
}

function fatalPrimary(error: unknown): boolean {
  const code = pgCode(error);
  return code !== undefined && FATAL_PRIMARY.has(code);
}

function killTransportFailure(error: unknown): boolean {
  if (error instanceof StoreUnavailable || error instanceof Aborted) return true;
  const code = pgCode(error);
  // FATAL_PRIMARY covers 57P01/57P02/57P03, 08xxx, and the socket codes; a lock
  // or admin shutdown that already committed K1 is a transport loss too.
  if (code !== undefined && (FATAL_PRIMARY.has(code) || code === "55P03" || code === "57014")) return true;
  return error instanceof Error
    && /timeout|timed out|connection terminated|socket hang up|not queryable|connection error/i.test(error.message);
}

function killFailureDetails(error: unknown): {
  goal_id?: string;
  task_id?: string;
  outbox_id?: string;
  kill_id?: string;
  idem_key?: string;
  commit_unknown?: true;
  partial?: true;
  unreferenced_full?: true;
} {
  if (!(error instanceof StoreUnavailable)) return {};
  const data: {
    goal_id?: string;
    task_id?: string;
    outbox_id?: string;
    kill_id?: string;
    idem_key?: string;
    commit_unknown?: true;
    partial?: true;
    unreferenced_full?: true;
  } = {};
  if (error.goal_id !== undefined) data.goal_id = error.goal_id;
  if (error.task_id !== undefined) data.task_id = error.task_id;
  if (error.outbox_id !== undefined) data.outbox_id = error.outbox_id;
  if (error.kill_id !== undefined) data.kill_id = error.kill_id;
  if (error.idem_key !== undefined) data.idem_key = error.idem_key;
  if (error.commit_unknown === true) data.commit_unknown = true;
  if (error.partial === true) data.partial = true;
  if (error.unreferenced_full === true) data.unreferenced_full = true;
  return data;
}

function pgCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as { code?: unknown }).code;
    return typeof code === "string" ? code : undefined;
  }
  return undefined;
}

const PROJECTION_FIELDS = [
  "state", "size", "outcome", "stop_reason", "spent", "needs_turn", "projection_source", "phase",
] as const;

/**
 * Materialize the caller's projection patch as a plain own-property object.
 * Accessor properties and inherited getters that would resolve a field are
 * rejected: they would let validation read one value while a property spread
 * reads another. Only present (non-undefined) own data values survive, so the
 * object can be shared by validation, the accumulator, and the SQL bind.
 */
function normalizeProjectionPatch(patch: ProjectionUpdate): ProjectionUpdate {
  const normalized: Record<string, unknown> = {};
  for (const field of PROJECTION_FIELDS) {
    const descriptor = Object.getOwnPropertyDescriptor(patch, field);
    if (descriptor !== undefined) {
      if (descriptor.get !== undefined || descriptor.set !== undefined) {
        throw new InvalidEvent({ errors: [{ path: `/${field}`, code: "invalid" }] });
      }
      const value = (patch as Record<string, unknown>)[field];
      if (value !== undefined) normalized[field] = value;
      continue;
    }
    // Not an own property: a prototype getter that yields a value is a smuggling vector.
    const value = (patch as Record<string, unknown>)[field];
    if (value !== undefined) {
      throw new InvalidEvent({ errors: [{ path: `/${field}`, code: "invalid" }] });
    }
  }
  return normalized as ProjectionUpdate;
}
