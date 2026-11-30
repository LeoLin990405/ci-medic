// In-memory event store used by kind "fake". Postgres stays a separate backend.
import { createHash, randomBytes } from "node:crypto";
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
  Lease,
  ProjectionUpdate,
  StoredEvent,
} from "../../../orchestration/index.js";
import { checkResultBatch, genesisHash, writePipeline } from "../../../shared-kernel/index.js";
import {
  assertEmergencyCommit,
  assertEmergencyEvent,
  assertEmergencyOrder,
  assertEmergencyProjectionPatch,
  deadLetterFacts,
} from "../common/emergency.js";
import type { CommandKind, StoreEntry } from "../common/entry-matrix.js";
import { assertCommandEntry } from "../common/entry-matrix.js";
import { commandFingerprint } from "../common/fingerprint.js";
import { newEventId, newGoalId, newOutboxId } from "../common/ids.js";
import { assertArtifactKind, assertCommandIdentity, assertEventDraftClear, assertNoSecret, assertPayloadClear, assertProjectionClear, assertSpent, assertStructural, bindKillAudit, canonicalDraft, completeParamsDigest, lastParamsDigest, prepareArtifactText, prepareAudit, prepareEvent, prepareLastError, prepareTaskProjection, replayDigestMatches, replayHmacKeyOf, type CommandFailure, type EventDraft } from "../common/prepare.js";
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
  StoreUnavailable,
  TooManyActiveGoals,
} from "../errors.js";

const BLOB_LEASE_MS = 10 * 60 * 1000;
const DEFAULT_BLOB_LIMIT = 64 * 1024 * 1024;
const COMMAND_KINDS = new Set(["start_worker", "stop_worker", "run_review"]);
const AUDIT_TYPES = new Set([
  "worker.output",
  "worker.progress",
  "worker.exited",
  "task.evidence",
  "review.started",
  "review.passed",
  "review.rejected",
  "outbox.dead",
  "operator.kill",
  "guard.escalated",
]);

export interface FakeHooks {
  afterSeqAllocated?: () => void | Promise<void>;
  beforeFenceCheck?: () => void | Promise<void>;
  afterBulkheadCount?: () => void | Promise<void>;
  afterAdmissionCount?: () => void | Promise<void>;
  beforeCommandDone?: () => void | Promise<void>;
  afterKillMemberCommit?: () => void | Promise<void>;
  inAdvanceFn?: () => void | Promise<void>;
  beforeBlobReclaim?: () => void | Promise<void>;
  beforeCreateArtifactCheck?: () => void | Promise<void>;
  beforeCommit?: () => void | Promise<void>;
}

interface WaitSignal {
  readonly aborted: boolean;
  addEventListener?(type: "abort", listener: () => void): void;
}

function signalOf(opts?: Abortable | WaitSignal): WaitSignal | undefined {
  if (opts === undefined) return undefined;
  if ("signal" in opts) return opts.signal;
  if ("aborted" in opts && typeof opts.aborted === "boolean") return opts;
  return undefined;
}

function stopped(signal?: WaitSignal): boolean {
  return signal?.aborted === true;
}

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

interface Clock {
  now(): number;
}

interface Stored {
  readonly envelope: Record<string, unknown>;
  readonly fingerprint: string;
  readonly ts_ms: number;
}

interface Goal {
  goal_id: string;
  tenant_id: string;
  source: string;
  external_ref: string;
  request_hash: string;
  objective: string;
  state: string;
  outcome: string | null;
  stop_reason: string | null;
  size: "small" | "large" | null;
  spent: Record<string, unknown>;
  needs_turn: boolean;
  projection_source: "normal" | "emergency";
  kill_requested: boolean;
  last_seq: number;
  last_hash: string;
  terminal: boolean;
  max_worker_runs: number;
  updated_at: number;
  created_at: number;
  events: Stored[];
}

interface CommandRow {
  outbox_id: string;
  goal_id: string;
  kind: string;
  task_id: string;
  payload: Record<string, unknown>;
  idem_key: string;
  fingerprint: string;
  state: "pending" | "running" | "done" | "dead";
  attempts: number;
  rearm_count: number;
  next_attempt_at: number;
  claim_token: string | null;
  last_claim_token: string | null;
  claim_expires_at: number;
  claim_holder: string | null;
  slot_held: boolean;
  spawn_intent_at: number | null;
  spawn_host: string | null;
  last_error: string | null;
  error_code: string | null;
  last_op: "complete" | "fail" | null;
  last_params_sha256: string | null;
}

interface TimerRow {
  key: string;
  due_at: number;
  purpose: string;
  ref: string;
  generation: number;
  fired: boolean;
  cancelled: boolean;
}

interface LeaseRow {
  holder: string;
  epoch: number;
  expires_at: number;
}

interface BlobRow {
  sha256: string;
  bytes: Uint8Array;
  leased_until: number;
  /** Last uploader. Informational, the same as blob_leases.tenant_id. */
  tenant_id: string;
  /** Tenants that uploaded these bytes. One leaves only when the physical blob is reclaimed. */
  uploaders: Set<string>;
}

interface ArtifactRef {
  goal_id: string;
  kind: string;
  sha256: string;
  tenant_id: string;
}

interface AuditRow {
  action: string;
  role: string;
  target: string;
  request_id: string;
  kill_id: string | null;
}

interface KillRow {
  kill_id: string;
  target: string;
  actor: string;
  state: "registered" | "completed";
}

interface Buffer {
  events: Stored[];
  projection: ProjectionUpdate;
  tasks: Map<string, Record<string, unknown>>;
  commands: CommandRow[];
  commandUpdates: Map<string, CommandRow>;
  timers: Map<string, TimerRow>;
  cursors: Map<string, number>;
  deadLetters: Set<string>;
  notifyCommands: boolean;
  poisoned: boolean;
}

class Mutex {
  private held = false;
  private readonly waiters: Array<{
    grant: (release: () => void) => void;
    reject: (error: Error) => void;
    signal?: WaitSignal;
  }> = [];

  acquire(signal?: WaitSignal): Promise<() => void> {
    if (signal?.aborted) return Promise.reject(new Aborted());
    if (!this.held) {
      this.held = true;
      return Promise.resolve(this.releaser());
    }
    return new Promise((resolve, reject) => {
      const waiter: {
        grant: (release: () => void) => void;
        reject: (error: Error) => void;
        signal?: WaitSignal;
      } = { grant: resolve, reject };
      if (signal !== undefined) waiter.signal = signal;
      this.waiters.push(waiter);
      signal?.addEventListener?.("abort", () => {
        const index = this.waiters.indexOf(waiter);
        if (index < 0) return;
        this.waiters.splice(index, 1);
        reject(new Aborted());
      });
    });
  }

  private releaser(): () => void {
    let open = true;
    return () => {
      if (!open) return;
      open = false;
      this.handoff();
    };
  }

  private handoff(): void {
    while (this.waiters.length > 0) {
      const next = this.waiters.shift();
      if (next === undefined) break;
      if (next.signal?.aborted) {
        next.reject(new Aborted());
        continue;
      }
      next.grant(this.releaser());
      return;
    }
    this.held = false;
  }

  tryAcquire(): (() => void) | null {
    if (this.held) return null;
    this.held = true;
    return this.releaser();
  }
}

function terminalVisible(goal: Goal, buffer: Buffer): boolean {
  if (goal.terminal) return true;
  return buffer.events.some((event) => {
    const type = event.envelope["type"];
    return type === "goal.stopped" || type === "goal.finished";
  });
}

function sha256(bytes: Uint8Array): string {
  const hash = createHash("sha256");
  const update = hash.update as unknown as (data: Uint8Array) => { digest(encoding: "hex"): string };
  return update.call(hash, bytes).digest("hex");
}

function iso(ms: number): string {
  return new Date(ms).toISOString();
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

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

function encodeUtf8(text: string): Uint8Array {
  const host = globalThis as { TextEncoder?: new () => { encode(input: string): Uint8Array } };
  if (host.TextEncoder === undefined) {
    throw new InvalidEvent({ errors: [{ path: "/bytes", code: "artifact_not_utf8" }] });
  }
  return new host.TextEncoder().encode(text);
}

function asDraft(raw: Record<string, unknown>): EventDraft {
  return canonicalDraft(raw);
}

function payloadRecord(payload: unknown): Record<string, unknown> {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return {};
  return payload as Record<string, unknown>;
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
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return sortedLeft.every((sha, index) => sha === sortedRight[index]);
}

function auditClass(draft: EventDraft): boolean {
  if (AUDIT_TYPES.has(draft.type)) return true;
  if (draft.type !== "outbox.enqueued") return false;
  return payloadRecord(draft.payload)["kind"] === "stop_worker";
}

function emptySpent(): Record<string, unknown> {
  return { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 };
}

function viewOf(goal: Goal): Record<string, unknown> {
  const received = goal.events.find((event) => event.envelope["type"] === "goal.received");
  const receivedPayload = received === undefined ? {} : payloadRecord(received.envelope["payload"]);
  return {
    id: goal.goal_id,
    goal_id: goal.goal_id,
    tenant_id: goal.tenant_id,
    source: goal.source,
    external_ref: goal.external_ref,
    request_hash: goal.request_hash,
    objective: goal.objective,
    target: clone(receivedPayload["target"]),
    budget: clone(receivedPayload["budget"]),
    state: goal.state,
    outcome: goal.outcome,
    stop_reason: goal.stop_reason,
    size: goal.size,
    spent: clone(goal.spent),
    needs_turn: goal.needs_turn,
    projection_source: goal.projection_source,
    kill_requested: goal.kill_requested,
    last_seq: goal.last_seq,
    last_hash: goal.last_hash,
  };
}

function commandView(row: CommandRow): Record<string, unknown> {
  return {
    outbox_id: row.outbox_id,
    id: row.outbox_id,
    goal_id: row.goal_id,
    kind: row.kind,
    task_id: row.task_id,
    payload: clone(row.payload),
    idem_key: row.idem_key,
    state: row.state,
    attempts: row.attempts,
    rearm_count: row.rearm_count,
    reason: row.payload["reason"],
    claim_token: row.claim_token,
    last_claim_token: row.last_claim_token,
    claim_holder: row.claim_holder,
    spawn_intent_at: row.spawn_intent_at === null ? null : iso(row.spawn_intent_at),
    spawn_host: row.spawn_host,
    last_error: row.last_error,
    error_code: row.error_code,
  };
}

function isDeadFailure(failure: CommandFailure): failure is { dead: { error_code: string; error: string } } {
  return "dead" in failure;
}

function sharedBlobs(value: unknown): { blobs: Map<string, BlobRow>; artifacts: ArtifactRef[] } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const blobs = record["blobs"];
  const artifacts = record["artifacts"];
  if (!(blobs instanceof Map) || !Array.isArray(artifacts)) return undefined;
  return { blobs: blobs as Map<string, BlobRow>, artifacts: artifacts as ArtifactRef[] };
}

class Engine {
  private readonly clock: Clock;
  private readonly blobLimit: number;
  private readonly known: string[];
  private readonly replayKey: Uint8Array | string | undefined;
  private readonly tenant: string;
  private hooks: FakeHooks | undefined;
  private readonly goals = new Map<string, Goal>();
  private readonly idem = new Map<string, Map<string, Stored>>();
  private readonly leases = new Map<string, LeaseRow>();
  private readonly timers = new Map<string, Map<string, TimerRow>>();
  private readonly cursors = new Map<string, Map<string, number>>();
  private readonly tasks = new Map<string, Record<string, unknown>>();
  private readonly commands = new Map<string, CommandRow>();
  private readonly commandsByKey = new Map<string, CommandRow>();
  private readonly kills = new Map<string, KillRow>();
  private readonly blobs: Map<string, BlobRow>;
  private readonly artifacts: ArtifactRef[];
  private readonly auditRows: AuditRow[] = [];
  private readonly listeners: Record<"goal_events" | "commands_ready", Set<() => void>> = {
    goal_events: new Set(),
    commands_ready: new Set(),
  };
  private readonly admission = new Mutex();
  private readonly blobsLock = new Mutex();
  private readonly claimLock = new Mutex();
  private readonly goalLocks = new Map<string, Mutex>();
  private readonly maxRunning: number;
  private readonly hostId: string;
  private readonly deliveries = new Map<string, number>();
  private readonly deadLetterKeys = new Set<string>();
  private readonly activityAt: number[] = [];

  constructor(config: unknown, hooks: FakeHooks | undefined) {
    const record = typeof config === "object" && config !== null ? config as Record<string, unknown> : {};
    const clock = record["clock"];
    this.clock = typeof clock === "object" && clock !== null && typeof (clock as Clock).now === "function"
      ? clock as Clock
      : { now: () => Date.parse("2026-11-28T00:00:00.000Z") };
    const limit = record["unreferenced_limit_bytes"];
    this.blobLimit = typeof limit === "number" ? limit : DEFAULT_BLOB_LIMIT;
    const known = record["knownSecrets"];
    this.known = Array.isArray(known) ? known.filter((item): item is string => typeof item === "string") : [];
    this.replayKey = replayHmacKeyOf(record["replayHmacKey"] ?? record["replay_hmac_key"]);
    this.tenant = typeof record["tenant_id"] === "string" ? record["tenant_id"] : "default";
    const maxRunning = record["max_running_start_worker"];
    this.maxRunning = typeof maxRunning === "number" ? maxRunning : 1000;
    const rawHost = record["host_id"];
    const hostId = typeof rawHost === "string" && rawHost.length > 0 ? rawHost : "fake";
    assertStructural(hostId, "/host_id", this.known);
    this.hostId = hostId;
    this.hooks = hooks;
    const shared = sharedBlobs(record["blob_backend"]);
    this.blobs = shared?.blobs ?? new Map<string, BlobRow>();
    this.artifacts = shared?.artifacts ?? [];
  }

  setHooks(hooks: FakeHooks | undefined): void {
    this.hooks = hooks;
  }

  visibleNow(): number {
    return this.now();
  }

  visibleKnown(): string[] {
    return this.known;
  }

  audits(): readonly AuditRow[] {
    return this.auditRows.map((row) => ({ ...row }));
  }

  clearListeners(): void {
    this.listeners.goal_events.clear();
    this.listeners.commands_ready.clear();
  }

  bind(store: EventStore): void {
    store.createGoal = (input, limits, opts) => this.createGoal(input, limits, opts);
    store.findGoalByExternalRef = (source, externalRef, opts) => {
      if (stopped(signalOf(opts))) return Promise.reject(new Aborted());
      const goal = this.findSubmission(source, externalRef);
      return Promise.resolve(goal === undefined ? null : { goal: viewOf(goal), request_hash: goal.request_hash });
    };
    store.countActiveGoals = (opts) => {
      if (stopped(signalOf(opts))) return Promise.reject(new Aborted());
      return Promise.resolve(this.countActive());
    };
    store.getGoal = (goalId) => Promise.resolve(this.goalView(goalId));
    store.listGoalsToAdvance = (holder, limit) => Promise.resolve(this.listGoalsToAdvance(holder, limit));
    store.listKillPending = () => Promise.resolve(this.listKillPending());
    store.requestKill = (target, actor, killId, meta, opts) => {
      if (target === "*") return Promise.reject(new StoreUnavailable());
      return this.requestKill(target, actor, killId, meta, opts);
    };
    store.withGoalTx = (goalId, lease, fn, opts) => this.withGoalTx(goalId, lease, fn, opts);
    store.readEvents = (goalId, after, limit) => Promise.resolve(this.readEvents(goalId, after, limit));
    store.readSnapshot = (goalId) => Promise.resolve(this.readSnapshot(goalId));
    store.subscribe = (channel, onSignal) => this.subscribe(channel, onSignal);
    store.getTask = (taskId) => Promise.resolve(this.taskView(taskId));
    store.getCommand = (outboxId) => Promise.resolve(this.commandOf(outboxId));
    store.findCommandByIdemKey = (idemKey) => Promise.resolve(this.commandByKey(idemKey));
    store.acquireLease = (goalId, holder, ttl) => this.acquireLease(goalId, holder, ttl);
    store.renewLease = (goalId, holder, epoch, ttl) => this.renewLease(goalId, holder, epoch, ttl);
    store.releaseLease = (goalId, holder, epoch) => this.releaseLease(goalId, holder, epoch);
    store.recordHeartbeat = (hostId) => this.recordHeartbeat(hostId);
    store.schedulerAlive = (windowS) => this.schedulerAlive(windowS);
    store.revokeLease = (goalId, holder, epoch, opts) => this.revokeLease(goalId, holder, epoch, opts);
    store.withEmergencyTx = (goalId, lease, fn, opts) => this.withEmergencyTx(goalId, lease, fn, opts);
    store.claimCommands = (query, opts) => this.claimCommands(query, opts);
    store.assertCommandLive = (outboxId, token, opts) => this.assertCommandLive(outboxId, token, opts);
    store.beginSpawn = (outboxId, token, opts) => this.beginSpawn(outboxId, token, opts);
    store.appendCommandEvents = (outboxId, token, drafts) => this.appendCommandEvents(outboxId, token, drafts);
    store.completeCommand = (outboxId, token, drafts, opts) => this.completeCommand(outboxId, token, drafts, opts);
    store.failCommand = (outboxId, token, failure) => this.failCommand(outboxId, token, failure);
    store.noteDelivery = (goalId, lease, consumer, seq) => this.noteDelivery(goalId, lease, consumer, seq);
    store.countRecentEvents = (goalId, windowS, query) => this.countRecentEvents(goalId, windowS, query);
    store.recordOperatorAction = (action) => this.recordOperatorAction(action);
    store.putBlob = (bytes, opts) => this.putBlob(bytes, signalOf(opts));
    store.putArtifact = (goalId, kind, bytes, opts) => this.putArtifact(goalId, kind, bytes, signalOf(opts));
    store.getArtifact = (goalId, sha) => this.getArtifact(goalId, sha);
    const extra = store as EventStore & { reclaimBlobs: () => Promise<void> };
    extra.reclaimBlobs = () => this.reclaimBlobs();
  }

  private now(): number {
    return this.clock.now();
  }

  private clearGoal(goalId: string): void {
    assertNoSecret(goalId, "/goal_id", this.known);
  }

  private goalLock(goalId: string): Mutex {
    const existing = this.goalLocks.get(goalId);
    if (existing !== undefined) return existing;
    const created = new Mutex();
    this.goalLocks.set(goalId, created);
    return created;
  }

  private goalView(goalId: string): Record<string, unknown> | null {
    this.clearGoal(goalId);
    const goal = this.goals.get(goalId);
    return goal === undefined ? null : viewOf(goal);
  }

  private taskView(taskId: string): Record<string, unknown> | null {
    const task = this.tasks.get(taskId);
    return task === undefined ? null : clone(task);
  }

  private commandOf(outboxId: string): Record<string, unknown> | null {
    const row = this.commands.get(outboxId);
    return row === undefined ? null : commandView(row);
  }

  private commandByKey(idemKey: string): Record<string, unknown> | null {
    const row = this.commandsByKey.get(idemKey);
    return row === undefined ? null : commandView(row);
  }

  private notify(channel: "goal_events" | "commands_ready"): void {
    for (const listener of this.listeners[channel]) listener();
  }

  private async createGoal(
    input: CreateGoalInput,
    limits: { max_active: number },
    opts?: Abortable,
  ): Promise<{ created: boolean; goal: Record<string, unknown>; events: readonly Record<string, unknown>[] }> {
    const draft = asDraft(input.draft);
    assertNoSecret(draft.idem_key, "/idem_key", this.known);
    assertPayloadClear(draft.payload, this.known);
    if (draft.idem_key !== "root:goal.received" || draft.type !== "goal.received") {
      throw new InvalidEvent({ idem_key: draft.idem_key, errors: [{ path: "/idem_key", code: "invalid" }] });
    }
    const payload = payloadRecord(draft.payload);
    const source = typeof payload["source"] === "string" ? payload["source"] : "";
    const externalRef = typeof payload["external_ref"] === "string" ? payload["external_ref"] : "";
    assertNoSecret(source, "/source", this.known);
    assertNoSecret(externalRef, "/external_ref", this.known);
    const requestHash = typeof payload["request_hash"] === "string" ? payload["request_hash"] : "";
    const releaseAdmission = await this.admission.acquire(opts?.signal);
    let committed = false;
    try {
      const existing = this.findSubmission(source, externalRef);
      if (existing !== undefined) {
        if (existing.request_hash !== requestHash) {
          throw new IdempotencyConflict({ idem_key: draft.idem_key, goal_id: existing.goal_id });
        }
        this.pushAudit(input.audit, "goal_submit_replay");
        return { created: false, goal: viewOf(existing), events: existing.events.map((event) => clone(event.envelope)) };
      }
      const active = this.countActive();
      await this.hooks?.afterAdmissionCount?.();
      if (stopped(signalOf(opts))) throw new Aborted();
      if (active >= limits.max_active) throw new TooManyActiveGoals();
      await this.hooks?.beforeCreateArtifactCheck?.();
      if (stopped(signalOf(opts))) throw new Aborted();
      const releaseBlobs = await this.blobsLock.acquire(opts?.signal);
      try {
        if (stopped(signalOf(opts))) throw new Aborted();
        // createGoal does not reclaim. An upload whose blob is still present seals even
        // after its lease expired; reclaim and createGoal order themselves by this lock.
        this.assertEvidence(input, payload);
        const goal = this.insertGoal(draft, source, externalRef, requestHash, input.stopped_draft !== undefined);
        try {
          this.pushAudit(input.audit, undefined);
        } catch (error) {
          this.idem.delete(goal.goal_id);
          throw error;
        }
        this.goals.set(goal.goal_id, goal);
        this.attachArtifacts(goal.goal_id, input.artifacts ?? []);
        committed = true;
        return { created: true, goal: viewOf(goal), events: goal.events.map((event) => clone(event.envelope)) };
      } finally {
        releaseBlobs();
      }
    } finally {
      releaseAdmission();
      if (committed) this.notify("goal_events");
    }
  }

  private findSubmission(source: string, externalRef: string): Goal | undefined {
    for (const goal of this.goals.values()) {
      if (goal.tenant_id === this.tenant && goal.source === source && goal.external_ref === externalRef) return goal;
    }
    return undefined;
  }

  private countActive(): number {
    let count = 0;
    for (const goal of this.goals.values()) if (!goal.terminal && goal.tenant_id === this.tenant) count += 1;
    return count;
  }

  private assertEvidence(input: CreateGoalInput, payload: Record<string, unknown>): void {
    const artifacts = input.artifacts ?? [];
    for (const artifact of artifacts) assertArtifactKind(artifact.kind, "createGoal", this.known);
    for (const artifact of artifacts) {
      const blob = this.blobs.get(artifact.sha256);
      if (blob === undefined || sha256(blob.bytes) !== artifact.sha256 || !this.tenantOwns(artifact.sha256)) {
        throw new InvalidEvent({ errors: [{ path: "/artifacts", code: "artifact_missing" }] });
      }
    }
    const wanted = artifacts.map((artifact) => artifact.sha256);
    if (!sameShas(evidenceShas(payload["evidence"]), wanted)) {
      throw new InvalidEvent({ errors: [{ path: "/evidence", code: "evidence_mismatch" }] });
    }
  }

  private insertGoal(draft: EventDraft, source: string, externalRef: string, requestHash: string, stopped: boolean): Goal {
    const now = this.now();
    const goalId = hookedGoalId(this.hooks, now);
    const goal: Goal = {
      goal_id: goalId,
      tenant_id: this.tenant,
      source,
      external_ref: externalRef,
      request_hash: requestHash,
      objective: "",
      state: stopped ? "stopped" : "classify",
      outcome: null,
      stop_reason: stopped ? "sandbox_unavailable" : null,
      size: null,
      spent: emptySpent(),
      needs_turn: !stopped,
      projection_source: "normal",
      kill_requested: false,
      last_seq: 0,
      last_hash: genesisHash(goalId),
      terminal: stopped,
      max_worker_runs: 1,
      updated_at: now,
      created_at: now,
      events: [],
    };
    try {
      const received = this.prepareOnto(goal, draft, "createGoal");
      const receivedPayload = payloadRecord(received.envelope["payload"]);
      goal.objective = String(receivedPayload["objective"] ?? "");
      const maxRuns = payloadRecord(receivedPayload["budget"])["max_worker_runs"];
      goal.max_worker_runs = typeof maxRuns === "number" ? maxRuns : 1;
      if (stopped) {
        const causation = received.envelope["id"];
        this.prepareOnto(goal, {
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
          causation_id: typeof causation === "string" ? causation : null,
        }, "createGoal");
      }
    } catch (error) {
      this.idem.delete(goalId);
      throw error;
    }
    return goal;
  }

  private prepareOnto(goal: Goal, draft: EventDraft, entry: "createGoal" | "withGoalTx", commandKind?: CommandKind): Stored {
    const seq = goal.last_seq + 1;
    const context = {
      entry,
      tenant_id: this.tenant,
      goal_id: goal.goal_id,
      goal_seq: seq,
      id: hookedEventId(this.hooks, this.now()),
      ts: hookedEventTs(this.hooks, iso(this.now())),
      prev_hash: goal.last_hash,
      knownSecrets: this.known,
    };
    const prepared = prepareEvent(draft, commandKind === undefined ? context : { ...context, commandKind });
    const stored: Stored = { envelope: prepared.envelope, fingerprint: prepared.fingerprint, ts_ms: this.now() };
    const byKey = this.idem.get(goal.goal_id) ?? new Map<string, Stored>();
    byKey.set(draft.idem_key, stored);
    this.idem.set(goal.goal_id, byKey);
    goal.events.push(stored);
    goal.last_seq = seq;
    goal.last_hash = String(prepared.envelope["hash"]);
    return stored;
  }

  /** The rule in SQL_BLOB_TENANT: an upload of this tenant whose blob is not reclaimed, or a ref of this tenant. */
  private tenantOwns(sha: string): boolean {
    const blob = this.blobs.get(sha);
    if (blob !== undefined && blob.uploaders.has(this.tenant)) return true;
    return this.artifacts.some((artifact) => artifact.sha256 === sha && artifact.tenant_id === this.tenant);
  }

  private attachArtifacts(goalId: string, artifacts: readonly { kind: "ci_log" | "worker_output"; sha256: string }[]): void {
    for (const artifact of artifacts) {
      this.artifacts.push({ goal_id: goalId, kind: artifact.kind, sha256: artifact.sha256, tenant_id: this.tenant });
    }
  }

  private pushAudit(audit: Record<string, unknown> | undefined, actionOverride: string | undefined): void {
    if (audit === undefined) return;
    const kill = audit["kill_id"];
    const prepared = prepareAudit({
      role: String(audit["role"] ?? ""),
      action: actionOverride ?? String(audit["action"] ?? ""),
      target: String(audit["target"] ?? ""),
      request_id: String(audit["request_id"] ?? ""),
      kill_id: typeof kill === "string" ? kill : null,
      knownSecrets: this.known,
    });
    this.auditRows.push(prepared);
  }

  private async acquireLease(goalId: string, holder: string, ttlMs: number): Promise<{ epoch: number } | null> {
    this.clearGoal(goalId);
    this.struct(holder, "/holder");
    if (!this.goals.has(goalId)) throw new GoalNotFound({ goal_id: goalId });
    const release = await this.goalLock(goalId).acquire();
    try {
      const current = this.leases.get(goalId);
      const now = this.now();
      if (current === undefined || current.expires_at <= now) {
        const epoch = (current?.epoch ?? 0) + 1;
        this.leases.set(goalId, { holder, epoch, expires_at: now + ttlMs });
        return { epoch };
      }
      if (current.holder === holder) {
        current.expires_at = now + ttlMs;
        return { epoch: current.epoch };
      }
      return null;
    } finally {
      release();
    }
  }

  private assertLease(goalId: string, lease: Lease): void {
    this.clearGoal(goalId);
    const current = this.leases.get(goalId);
    if (current === undefined || current.holder !== lease.holder || current.epoch !== lease.epoch || current.expires_at <= this.now()) {
      throw new LeaseLost({ goal_id: goalId });
    }
  }

  private async withGoalTx<T>(goalId: string, lease: Lease, fn: (tx: GoalTx) => T | Promise<T>, opts?: Abortable): Promise<T> {
    this.clearGoal(goalId);
    const goal = this.goals.get(goalId);
    if (goal === undefined) throw new GoalNotFound({ goal_id: goalId });
    const signal = signalOf(opts);
    if (stopped(signal)) throw new Aborted();
    this.assertLease(goalId, lease);
    const release = await this.goalLock(goalId).acquire(signal);
    let notifyCommands = false;
    let committed = false;
    try {
      if (stopped(signal)) throw new Aborted();
      this.assertLease(goalId, lease);
      const buffer = this.emptyBuffer();
      const tx = new GoalTx(this, goal, buffer);
      const result = await fn(tx);
      if (!buffer.poisoned) {
        // Once, after fn and before the pre-commit fence, so an expiry inside the hook rolls the write back.
        if (stopped(signal)) throw new Aborted();
        await this.hooks?.beforeFenceCheck?.();
        this.assertLease(goalId, lease);
        if (stopped(signal)) throw new Aborted();
        await this.hooks?.beforeCommit?.();
        if (stopped(signal)) throw new Aborted();
        this.assertLease(goalId, lease);
        if (stopped(signal)) throw new Aborted();
        this.assertProjection(goal, buffer);
        this.commit(goal, buffer);
        notifyCommands = buffer.notifyCommands;
        committed = true;
      }
      return result;
    } finally {
      release();
      if (committed) this.notify("goal_events");
      if (notifyCommands) this.notify("commands_ready");
    }
  }

  private emptyBuffer(): Buffer {
    return {
      events: [],
      projection: {},
      tasks: new Map(),
      commands: [],
      commandUpdates: new Map(),
      timers: new Map(),
      cursors: new Map(),
      deadLetters: new Set(),
      notifyCommands: false,
      poisoned: false,
    };
  }

  private stopCovers(row: CommandRow, now: number): boolean {
    if (row.state === "pending") return row.attempts < 4;
    if (row.state === "running") return row.claim_expires_at > now || row.attempts < 4;
    return false;
  }

  private rearmExhaustedStops(goal: Goal, buffer: Buffer): void {
    for (const row of this.commands.values()) {
      if (row.goal_id !== goal.goal_id || row.kind !== "stop_worker") continue;
      const current = buffer.commandUpdates.get(row.idem_key) ?? row;
      if (current.state !== "dead" && current.state !== "done") continue;
      buffer.commandUpdates.set(row.idem_key, {
        ...current,
        state: "pending",
        attempts: 0,
        rearm_count: current.rearm_count + 1,
        next_attempt_at: this.now(),
        claim_token: null,
        claim_expires_at: 0,
        claim_holder: null,
        last_op: null,
        last_params_sha256: null,
        last_claim_token: null,
      });
      buffer.notifyCommands = true;
    }
  }

  private async deadLetterExhaustedStops(goal: Goal, buffer: Buffer): Promise<void> {
    const now = this.now();
    for (const row of this.commands.values()) {
      if (row.goal_id !== goal.goal_id || row.kind !== "stop_worker") continue;
      if (buffer.commandUpdates.has(row.idem_key)) continue;
      if (row.attempts < 4 || (row.state !== "pending" && row.state !== "running")) continue;
      if (row.state === "running" && row.claim_expires_at > now) continue;
      if (this.hasExited(goal, buffer, row.task_id)) continue;
      const text = row.last_error ?? "claims exhausted";
      await this.applyDead(goal, buffer, row, "claims_exhausted", text, this.exhaustedDigest(text), true);
    }
  }

  private async assertEmergencyBundle(goal: Goal, buffer: Buffer): Promise<void> {
    const staged = buffer.events.map((event) => ({
      type: String(event.envelope["type"]),
      payload: payloadRecord(event.envelope["payload"]),
    }));
    const deadLetters = deadLetterFacts([...buffer.deadLetters]);
    const cursors = [...buffer.cursors.entries()].map(([consumer, seq]) => ({ consumer, seq }));
    const heldCursors = [...(this.cursors.get(goal.goal_id)?.entries() ?? [])].map(([consumer, seq]) => ({ consumer, seq }));
    const alreadyStopped = goal.state === "stopped";
    const wroteProjection = buffer.projection.state !== undefined
      || buffer.projection.stop_reason !== undefined
      || buffer.projection.projection_source !== undefined;
    const quiet = staged.length === 0 && deadLetters.length === 0 && cursors.length === 0
      && buffer.commands.length === 0 && buffer.commandUpdates.size === 0 && !wroteProjection;
    if (!quiet && !alreadyStopped) {
      await this.deadLetterExhaustedStops(goal, buffer);
      this.rearmExhaustedStops(goal, buffer);
    }
    const commandWrites = buffer.commands.length > 0 || buffer.commandUpdates.size > 0;
    const now = this.now();
    const stopTaskIds = new Set<string>();
    const covered = (row: CommandRow): boolean => row.kind === "stop_worker" && this.stopCovers(row, now);
    for (const row of buffer.commands) {
      if (covered(row)) stopTaskIds.add(row.task_id);
    }
    for (const row of buffer.commandUpdates.values()) {
      if (covered(row)) stopTaskIds.add(row.task_id);
    }
    for (const row of this.commands.values()) {
      if (row.goal_id !== goal.goal_id || buffer.commandUpdates.has(row.idem_key)) continue;
      if (covered(row)) stopTaskIds.add(row.task_id);
    }
    const unexitedTaskIds: string[] = [];
    for (const row of this.commands.values()) {
      if (row.goal_id !== goal.goal_id || row.kind !== "start_worker") continue;
      if (this.hasExited(goal, buffer, row.task_id)) continue;
      unexitedTaskIds.push(row.task_id);
    }
    assertEmergencyCommit({
      goalId: goal.goal_id,
      alreadyStopped,
      staged,
      projection: buffer.projection,
      deadLetters,
      cursors,
      heldCursors,
      commandWrites,
      stopTaskIds: [...stopTaskIds],
      unexitedTaskIds,
    });
  }

  private assertProjection(goal: Goal, buffer: Buffer): void {
    const terminal = buffer.events.filter((event) => {
      const type = event.envelope["type"];
      return type === "goal.finished" || type === "goal.stopped";
    });
    const patch = buffer.projection;
    if (terminal.length > 1) throw new ProjectionMismatch({ goal_id: goal.goal_id });
    const only = terminal[0];
    if (only !== undefined) {
      const payload = payloadRecord(only.envelope["payload"]);
      if (only.envelope["type"] === "goal.finished") {
        if (patch.state !== "finished" || patch.outcome !== payload["outcome"]) throw new ProjectionMismatch({ goal_id: goal.goal_id });
      } else if (patch.state !== "stopped" || patch.stop_reason !== payload["reason"]) {
        throw new ProjectionMismatch({ goal_id: goal.goal_id });
      }
    } else if (!goal.terminal && (patch.state === "finished" || patch.state === "stopped")) {
      throw new ProjectionMismatch({ goal_id: goal.goal_id });
    }
    const state = patch.state ?? goal.state;
    const outcome = patch.outcome !== undefined ? patch.outcome : goal.outcome;
    const stopReason = patch.stop_reason !== undefined ? patch.stop_reason : goal.stop_reason;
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
    buffer.poisoned = true;
    const path = stop && !reasonOk ? "/stop_reason" : done && !outcomeOk ? "/outcome" : outcome !== null ? "/outcome" : "/stop_reason";
    throw new InvalidEvent({ goal_id: goal.goal_id, errors: [{ path, code: "invalid" }] });
  }

  private commit(goal: Goal, buffer: Buffer): void {
    for (const [id, task] of buffer.tasks) {
      const existing = this.tasks.get(id);
      const owner = existing?.["goal_id"];
      const claimed = task["goal_id"];
      if (typeof owner === "string" && owner !== goal.goal_id) {
        throw new ProjectionMismatch({
          goal_id: goal.goal_id,
          errors: [{ path: "/goal_id", code: "ownership_mismatch" }],
        });
      }
      if (typeof claimed === "string" && claimed !== goal.goal_id) {
        throw new ProjectionMismatch({
          goal_id: goal.goal_id,
          errors: [{ path: "/goal_id", code: "ownership_mismatch" }],
        });
      }
    }
    const byKey = this.idem.get(goal.goal_id) ?? new Map<string, Stored>();
    for (const event of buffer.events) {
      goal.events.push(event);
      goal.last_seq = Number(event.envelope["goal_seq"]);
      goal.last_hash = String(event.envelope["hash"]);
      const idemKey = event.envelope["idem_key"];
      if (typeof idemKey === "string") byKey.set(idemKey, event);
      if (event.envelope["type"] === "goal.finished" || event.envelope["type"] === "goal.stopped") goal.terminal = true;
    }
    this.idem.set(goal.goal_id, byKey);
    const patch = buffer.projection;
    if (patch.state !== undefined) goal.state = patch.state;
    if (patch.outcome !== undefined) goal.outcome = patch.outcome;
    if (patch.stop_reason !== undefined) goal.stop_reason = patch.stop_reason;
    if (patch.size !== undefined) goal.size = patch.size;
    if (patch.spent !== undefined) goal.spent = clone(patch.spent);
    if (patch.needs_turn !== undefined) goal.needs_turn = patch.needs_turn;
    if (patch.projection_source !== undefined) goal.projection_source = patch.projection_source;
    for (const [id, task] of buffer.tasks) this.tasks.set(id, task);
    for (const command of buffer.commands) {
      this.commands.set(command.outbox_id, command);
      this.commandsByKey.set(command.idem_key, command);
    }
    for (const command of buffer.commandUpdates.values()) {
      this.commands.set(command.outbox_id, command);
      this.commandsByKey.set(command.idem_key, command);
    }
    const timers = this.timers.get(goal.goal_id) ?? new Map<string, TimerRow>();
    for (const [key, timer] of buffer.timers) timers.set(key, timer);
    this.timers.set(goal.goal_id, timers);
    const cursors = this.cursors.get(goal.goal_id) ?? new Map<string, number>();
    for (const [consumer, seq] of buffer.cursors) cursors.set(consumer, seq);
    this.cursors.set(goal.goal_id, cursors);
    for (const key of buffer.deadLetters) this.deadLetterKeys.add(`${goal.goal_id}:${key}`);
    goal.updated_at = this.now();
  }

  private readEvents(goalId: string, afterSeq: number, limit: number): readonly Record<string, unknown>[] {
    this.clearGoal(goalId);
    if (limit > 500) throw new InvalidEvent({ goal_id: goalId, errors: [{ path: "/limit", code: "invalid" }] });
    const goal = this.goals.get(goalId);
    if (goal === undefined) return [];
    return goal.events
      .filter((event) => Number(event.envelope["goal_seq"]) > afterSeq)
      .slice(0, limit)
      .map((event) => clone(event.envelope));
  }

  private readSnapshot(goalId: string): GoalSnapshot | null {
    this.clearGoal(goalId);
    const goal = this.goals.get(goalId);
    if (goal === undefined) return null;
    return {
      events: goal.events.map((event) => clone(event.envelope)),
      head: { last_seq: goal.last_seq, last_hash: goal.last_hash },
    };
  }

  private async subscribe(channel: "goal_events" | "commands_ready", onSignal: () => void): Promise<() => void> {
    this.listeners[channel].add(onSignal);
    return () => {
      this.listeners[channel].delete(onSignal);
    };
  }

  private listGoalsToAdvance(holder: string, limit: number): string[] {
    const now = this.now();
    const eligible = [...this.goals.values()].filter((goal) => {
      if (goal.terminal || goal.tenant_id !== this.tenant) return false;
      const lease = this.leases.get(goal.goal_id);
      if (lease !== undefined && lease.expires_at > now && lease.holder !== holder) return false;
      const cursor = this.cursors.get(goal.goal_id)?.get("scheduler") ?? 0;
      const due = [...(this.timers.get(goal.goal_id)?.values() ?? [])].some((timer) => !timer.fired && !timer.cancelled && timer.due_at <= now);
      return cursor < goal.last_seq || due || goal.kill_requested || goal.needs_turn;
    });
    eligible.sort((left, right) => left.updated_at - right.updated_at || left.goal_id.localeCompare(right.goal_id));
    return eligible.slice(0, limit).map((goal) => goal.goal_id);
  }

  private listKillPending(): string[] {
    return [...this.goals.values()]
      .filter((goal) => goal.kill_requested && !goal.events.some((event) => event.envelope["type"] === "goal.stopped"))
      .map((goal) => goal.goal_id);
  }

  private async requestKill(
    target: string,
    actor: string,
    killId: string,
    meta: { request_id: string; audit: Record<string, unknown> },
    opts?: Abortable,
  ): Promise<{ goal_ids: string[] }> {
    const signal = signalOf(opts);
    if (target === "*") throw new StoreUnavailable();
    if (stopped(signal)) throw new Aborted();
    assertNoSecret(target, "/target", this.known);
    assertNoSecret(killId, "/kill_id", this.known);
    assertNoSecret(actor, "/actor", this.known);
    assertNoSecret(meta.request_id, "/request_id", this.known);
    const prepared = bindKillAudit(target, killId, meta, this.known);
    const existing = this.kills.get(killId);
    if (existing === undefined) {
      this.kills.set(killId, { kill_id: killId, target, actor, state: "registered" });
    } else if (existing.target !== target || existing.actor !== actor) {
      throw new IdempotencyConflict({ kill_id: killId });
    } else if (existing.state === "completed") {
      return { goal_ids: [target] };
    }
    const goal = this.goals.get(target);
    if (goal === undefined) throw new GoalNotFound({ goal_id: target });
    const release = await this.goalLock(target).acquire(signal);
    let committed = false;
    let notifyCommands = false;
    try {
      if (stopped(signal)) throw new Aborted();
      const current = this.kills.get(killId);
      if (current === undefined || current.target !== target || current.actor !== actor) {
        throw new IdempotencyConflict({ kill_id: killId });
      }
      if (current.state === "completed") return { goal_ids: [target] };
      const buffer = this.emptyBuffer();
      const tx = new GoalTx(this, goal, buffer);
      const root = this.rootCause(goal, buffer);
      this.appendPrepared(goal, buffer, {
        type: "operator.kill",
        v: 1,
        actor,
        payload: { scope: "goal", request_id: meta.request_id, kill_id: killId },
        idem_key: `kill:${killId}`,
        task_id: null,
        causation_id: root,
      }, "requestKill");
      const seen = new Set<string>();
      for (const row of this.commands.values()) {
        if (row.goal_id !== goal.goal_id || row.kind !== "start_worker" || seen.has(row.task_id)) continue;
        if (this.hasExited(goal, buffer, row.task_id)) continue;
        seen.add(row.task_id);
        const idem = `stop_worker:${row.task_id}:kill`;
        const enqueued = await tx.enqueueCommand({
          kind: "stop_worker",
          task_id: row.task_id,
          payload: { task_id: row.task_id, reason: "kill", grace_ms: 2000 },
          idem_key: idem,
        });
        if (enqueued.duplicate && !enqueued.rearmed) continue;
        const rearmCount = "rearm_count" in enqueued && typeof enqueued.rearm_count === "number" ? enqueued.rearm_count : 0;
        const eventIdem = enqueued.rearmed ? `outbox.enqueued:${idem}:${rearmCount}` : `outbox.enqueued:${idem}`;
        this.appendPrepared(goal, buffer, {
          type: "outbox.enqueued",
          v: 1,
          actor: "host",
          payload: { outbox_id: enqueued.outbox_id, kind: "stop_worker", task_id: row.task_id, idem_key: idem },
          idem_key: eventIdem,
          task_id: row.task_id,
          causation_id: root,
        }, "requestKill");
      }
      buffer.notifyCommands = true;
      if (stopped(signal)) throw new Aborted();
      await this.hooks?.beforeCommit?.();
      if (stopped(signal)) throw new Aborted();
      this.commit(goal, buffer);
      goal.kill_requested = true;
      current.state = "completed";
      this.auditRows.push(prepared);
      notifyCommands = true;
      committed = true;
    } finally {
      release();
      if (committed) this.notify("goal_events");
      if (notifyCommands) this.notify("commands_ready");
    }
    await this.hooks?.afterKillMemberCommit?.();
    return { goal_ids: [target] };
  }

  private async recordOperatorAction(action: {
    role: string;
    action: string;
    target: string;
    request_id: string;
    kill_id?: string;
  }): Promise<string> {
    const prepared = prepareAudit({
      role: action.role,
      action: action.action,
      target: action.target,
      request_id: action.request_id,
      kill_id: action.kill_id ?? null,
      knownSecrets: this.known,
    });
    this.auditRows.push(prepared);
    return newEventId(this.now()).replace(/^e_/, "a_");
  }

  private async reclaimBlobs(): Promise<void> {
    await this.hooks?.beforeBlobReclaim?.();
    const release = await this.blobsLock.acquire();
    try {
      this.reclaimUnlocked();
    } finally {
      release();
    }
  }

  private async putBlob(bytes: Uint8Array, signal?: WaitSignal): Promise<{ sha256: string; bytes: number }> {
    if (stopped(signal)) throw new Aborted();
    const stored = encodeUtf8(prepareArtifactText(bytes, this.known));
    const digest = sha256(stored);
    const release = await this.blobsLock.acquire(signal);
    try {
      if (stopped(signal)) throw new Aborted();
      this.reclaimUnlocked();
      const existing = this.blobs.get(digest);
      if (existing !== undefined) {
        existing.leased_until = this.now() + BLOB_LEASE_MS;
        existing.tenant_id = this.tenant;
        existing.uploaders.add(this.tenant);
        return { sha256: digest, bytes: existing.bytes.byteLength };
      }
      if (this.unreferencedBytes() + stored.byteLength > this.blobLimit) {
        throw new StoreUnavailable({ unreferenced_full: true });
      }
      this.blobs.set(digest, {
        sha256: digest,
        bytes: stored,
        leased_until: this.now() + BLOB_LEASE_MS,
        tenant_id: this.tenant,
        uploaders: new Set([this.tenant]),
      });
      return { sha256: digest, bytes: stored.byteLength };
    } finally {
      release();
    }
  }

  private async putArtifact(
    goalId: string,
    kind: "ci_log" | "worker_output" | "diff" | "argv" | "context" | "trace",
    bytes: Uint8Array,
    signal?: WaitSignal,
  ): Promise<{ sha256: string; bytes: number; duplicate: boolean }> {
    if (stopped(signal)) throw new Aborted();
    this.clearGoal(goalId);
    assertArtifactKind(kind, "putArtifact", this.known, goalId);
    if (!this.goals.has(goalId)) throw new GoalNotFound({ goal_id: goalId });
    const written = await this.putBlob(bytes, signal);
    if (stopped(signal)) throw new Aborted();
    const release = await this.blobsLock.acquire(signal);
    try {
      if (stopped(signal)) throw new Aborted();
      const blob = this.blobs.get(written.sha256);
      if (blob === undefined || sha256(blob.bytes) !== written.sha256) {
        throw new InvalidEvent({ goal_id: goalId, errors: [{ path: "/artifacts", code: "artifact_missing" }] });
      }
      // Re-seal under the lock (R12-03): a reclaim that landed between
      // putBlob and this reference must not leave the ref pointing at bytes
      // GC already took. The verified bytes restore lease and upload first.
      blob.leased_until = this.now() + BLOB_LEASE_MS;
      blob.uploaders.add(this.tenant);
      const duplicate = this.artifacts.some((artifact) => artifact.goal_id === goalId && artifact.sha256 === written.sha256 && artifact.kind === kind);
      if (!duplicate) this.artifacts.push({ goal_id: goalId, kind, sha256: written.sha256, tenant_id: this.tenant });
      return { sha256: written.sha256, bytes: written.bytes, duplicate };
    } finally {
      release();
    }
  }

  private async getArtifact(goalId: string, digest: string): Promise<Uint8Array | null> {
    this.clearGoal(goalId);
    if (!/^[0-9a-f]{64}$/.test(digest)) {
      throw new InvalidEvent({ goal_id: goalId, errors: [{ path: "/sha256", code: "invalid" }] });
    }
    if (!this.artifacts.some((artifact) => artifact.goal_id === goalId && artifact.sha256 === digest && artifact.tenant_id === this.tenant)) return null;
    const blob = this.blobs.get(digest);
    if (blob === undefined) return null;
    if (sha256(blob.bytes) !== digest) throw new ArtifactCorrupt({ goal_id: goalId });
    return blob.bytes.slice();
  }

  private referenced(digest: string): boolean {
    return this.artifacts.some((artifact) => artifact.sha256 === digest);
  }

  private unreferencedBytes(): number {
    let total = 0;
    for (const blob of this.blobs.values()) if (!this.referenced(blob.sha256)) total += blob.bytes.byteLength;
    return total;
  }

  private reclaimUnlocked(): void {
    const now = this.now();
    for (const [digest, blob] of [...this.blobs.entries()].sort((left, right) => left[0].localeCompare(right[0]))) {
      if (blob.leased_until <= now && !this.referenced(digest)) this.blobs.delete(digest);
    }
  }

  private touch(): void {
    this.activityAt.push(this.now());
  }

  private newToken(): string {
    return randomBytes(16).toString("hex");
  }

  private copyCommand(row: CommandRow): CommandRow {
    return { ...row, payload: clone(row.payload) };
  }

  private claimValid(row: CommandRow): boolean {
    return row.state === "running" && row.claim_token !== null && row.claim_expires_at > this.now();
  }

  private heldClaim(outboxId: string, token: string): boolean {
    const latest = this.commands.get(outboxId);
    return latest !== undefined && latest.claim_token === token && this.claimValid(latest);
  }

  private slotsUsed(): number {
    let count = 0;
    for (const row of this.commands.values()) if (row.kind === "start_worker" && row.slot_held) count += 1;
    return count;
  }

  private stopRequested(goalId: string, taskId: string): boolean {
    for (const row of this.commands.values()) {
      if (row.goal_id === goalId && row.task_id === taskId && row.kind === "stop_worker") return true;
    }
    return false;
  }

  private bufferDirty(buffer: Buffer): boolean {
    return buffer.events.length > 0
      || Object.keys(buffer.projection).length > 0
      || buffer.tasks.size > 0
      || buffer.commands.length > 0
      || buffer.commandUpdates.size > 0
      || buffer.timers.size > 0
      || buffer.cursors.size > 0
      || buffer.deadLetters.size > 0
      || buffer.notifyCommands;
  }

  private async withGoalBuffer<T>(goalId: string, fn: (goal: Goal, buffer: Buffer) => Promise<T>, signal?: WaitSignal): Promise<T> {
    this.clearGoal(goalId);
    const goal = this.goals.get(goalId);
    if (goal === undefined) throw new GoalNotFound({ goal_id: goalId });
    const release = await this.goalLock(goalId).acquire(signal);
    let notifyCommands = false;
    let committed = false;
    try {
      if (stopped(signal)) throw new Aborted();
      const buffer = this.emptyBuffer();
      const result = await fn(goal, buffer);
      if (!buffer.poisoned && this.bufferDirty(buffer)) {
        if (stopped(signal)) throw new Aborted();
        this.assertProjection(goal, buffer);
        this.commit(goal, buffer);
        notifyCommands = buffer.notifyCommands;
        committed = true;
      }
      return result;
    } finally {
      release();
      if (committed) this.notify("goal_events");
      if (notifyCommands) this.notify("commands_ready");
    }
  }

  private async renewLease(goalId: string, holder: string, epoch: number, ttlMs: number): Promise<boolean> {
    this.clearGoal(goalId);
    this.struct(holder, "/holder");
    const current = this.leases.get(goalId);
    if (current === undefined || current.holder !== holder || current.epoch !== epoch || current.expires_at <= this.now()) return false;
    current.expires_at = this.now() + ttlMs;
    this.touch();
    return true;
  }

  private async releaseLease(goalId: string, holder: string, epoch: number): Promise<boolean> {
    this.clearGoal(goalId);
    this.struct(holder, "/holder");
    const current = this.leases.get(goalId);
    if (current === undefined || current.holder !== holder || current.epoch !== epoch) return false;
    current.expires_at = this.now();
    return true;
  }

  private async revokeLease(goalId: string, holder: string, epoch: number, opts?: Abortable | WaitSignal): Promise<{ epoch: number }> {
    const sig = signalOf(opts);
    if (stopped(sig)) throw new Aborted();
    this.clearGoal(goalId);
    this.struct(holder, "/holder");
    const current = this.leases.get(goalId);
    if (current === undefined || current.holder !== holder || current.epoch !== epoch || current.expires_at <= this.now()) {
      throw new LeaseLost({ goal_id: goalId });
    }
    const next = epoch + 1;
    this.leases.set(goalId, { holder, epoch: next, expires_at: this.now() });
    return { epoch: next };
  }

  private async recordHeartbeat(hostId: string): Promise<void> {
    if (hostId.length === 0) return;
    this.struct(hostId, "/host_id");
    this.touch();
  }

  private async schedulerAlive(windowS: number): Promise<boolean> {
    const cutoff = this.now() - windowS * 1000;
    return this.activityAt.some((at) => at >= cutoff);
  }

  private async withEmergencyTx<T>(goalId: string, lease: Lease, fn: (tx: EmergencyTx) => T | Promise<T>, opts?: Abortable): Promise<T> {
    this.clearGoal(goalId);
    const goal = this.goals.get(goalId);
    if (goal === undefined) throw new GoalNotFound({ goal_id: goalId });
    const signal = signalOf(opts);
    if (stopped(signal)) throw new Aborted();
    this.assertLease(goalId, lease);
    const release = await this.goalLock(goalId).acquire(signal);
    let notifyCommands = false;
    let committed = false;
    try {
      if (stopped(signal)) throw new Aborted();
      this.assertLease(goalId, lease);
      const buffer = this.emptyBuffer();
      const tx = new GoalTx(this, goal, buffer, "emergency");
      const result = await fn(tx);
      if (!buffer.poisoned) {
        if (stopped(signal)) throw new Aborted();
        await this.hooks?.beforeFenceCheck?.();
        this.assertLease(goalId, lease);
        if (stopped(signal)) throw new Aborted();
        await this.hooks?.beforeCommit?.();
        if (stopped(signal)) throw new Aborted();
        this.assertLease(goalId, lease);
        if (stopped(signal)) throw new Aborted();
        await this.assertEmergencyBundle(goal, buffer);
        if (stopped(signal)) throw new Aborted();
        this.assertLease(goalId, lease);
        if (stopped(signal)) throw new Aborted();
        this.assertProjection(goal, buffer);
        this.commit(goal, buffer);
        notifyCommands = buffer.notifyCommands;
        committed = true;
      }
      return result;
    } finally {
      release();
      if (committed) this.notify("goal_events");
      if (notifyCommands) this.notify("commands_ready");
    }
  }

  private claimedView(row: CommandRow, claimedAt: number): ClaimedCommand {
    const goal = this.goals.get(row.goal_id);
    const view = commandView(row);
    view["goal_kill_requested"] = goal?.kill_requested ?? false;
    view["claimed_at"] = iso(claimedAt);
    const event = goal?.events.findLast((stored) => {
      const envelope = stored.envelope;
      if (envelope["type"] !== "outbox.enqueued") return false;
      return payloadRecord(envelope["payload"])["outbox_id"] === row.outbox_id;
    });
    const eventId = event?.envelope["id"];
    if (typeof eventId === "string" && eventId.length > 0) view["enqueued_event_id"] = eventId;
    return view as unknown as ClaimedCommand;
  }

  private eligibleClaim(row: CommandRow, kinds: ReadonlySet<string>, now: number): boolean {
    if (!kinds.has(row.kind) || row.attempts >= 4) return false;
    if (row.state === "pending" && row.next_attempt_at <= now) return true;
    return row.state === "running" && row.claim_expires_at <= now;
  }

  private exhaustedRows(): CommandRow[] {
    return [...this.commands.values()].filter((row) => row.attempts >= 4 && (row.state === "pending" || row.state === "running"));
  }

  private async reapExhausted(): Promise<void> {
    const goalIds = [...new Set(this.exhaustedRows().map((row) => row.goal_id))].sort();
    for (const goalId of goalIds) {
      const release = this.goalLock(goalId).tryAcquire();
      if (release === null) continue;
      let committed = false;
      let notifyCommands = false;
      try {
        const goal = this.goals.get(goalId);
        if (goal === undefined) continue;
        const buffer = this.emptyBuffer();
        const now = this.now();
        const candidates = [...this.commands.values()].filter((row) => {
          if (row.goal_id !== goalId || row.attempts < 4) return false;
          if (row.state !== "pending" && row.state !== "running") return false;
          return !(row.state === "running" && row.claim_expires_at > now);
        });
        candidates.sort((left, right) => (left.kind === "stop_worker" ? 0 : 1) - (right.kind === "stop_worker" ? 0 : 1));
        const newlyExhausted = new Set<string>();
        for (const row of candidates) {
          const latest = buffer.commandUpdates.get(row.idem_key) ?? row;
          if (latest.attempts < 4) continue;
          if (latest.state !== "pending" && latest.state !== "running") continue;
          if (latest.state === "running" && latest.claim_expires_at > now) continue;
          const text = latest.last_error ?? "claims exhausted";
          await this.applyDead(goal, buffer, latest, "claims_exhausted", text, this.exhaustedDigest(text), true);
          if (latest.kind === "start_worker" || latest.kind === "run_review") newlyExhausted.add(latest.task_id);
        }
        await this.ensureStopCoverage(goal, buffer, newlyExhausted);
        if (!buffer.poisoned && this.bufferDirty(buffer)) {
          this.assertProjection(goal, buffer);
          this.commit(goal, buffer);
          notifyCommands = buffer.notifyCommands;
          committed = true;
        }
      } finally {
        release();
        if (committed) this.notify("goal_events");
        if (notifyCommands) this.notify("commands_ready");
      }
    }
  }

  private async claimCommands(query: { holder: string; kinds: readonly string[]; limit: number; lease_ms: number }, opts?: Abortable): Promise<ClaimedCommand[]> {
    this.struct(query.holder, "/holder");
    const signal = signalOf(opts);
    if (stopped(signal)) throw new Aborted();
    await this.reapExhausted();
    const release = await this.claimLock.acquire(signal);
    try {
      if (stopped(signal)) throw new Aborted();
      if (query.kinds.includes("start_worker")) await this.hooks?.afterBulkheadCount?.();
      const now = this.now();
      const kinds = new Set(query.kinds);
      const eligible = [...this.commands.values()].filter((row) => this.eligibleClaim(row, kinds, now));
      eligible.sort((left, right) => {
        const rank = (kind: string) => kind === "stop_worker" ? 0 : 1;
        return rank(left.kind) - rank(right.kind);
      });
      const chosen: CommandRow[] = [];
      for (const row of eligible) {
        if (chosen.length >= query.limit) break;
        if (row.kind === "start_worker" && !row.slot_held && this.slotsUsed() >= this.maxRunning) continue;
        if (row.kind === "start_worker") row.slot_held = true;
        row.state = "running";
        row.attempts += 1;
        row.claim_token = this.newToken();
        row.last_claim_token = null;
        row.claim_holder = query.holder;
        row.claim_expires_at = now + query.lease_ms;
        row.last_op = null;
        row.last_params_sha256 = null;
        chosen.push(row);
      }
      return chosen.map((row) => this.claimedView(row, now));
    } finally {
      release();
    }
  }

  private liveSnapshot(outboxId: string, token: string): { live: boolean; kill_requested: boolean; goal_terminal: boolean; stop_requested: boolean } {
    const row = this.commands.get(outboxId);
    const goal = row === undefined ? undefined : this.goals.get(row.goal_id);
    return {
      live: row !== undefined && row.claim_token === token && this.claimValid(row),
      kill_requested: goal?.kill_requested ?? false,
      goal_terminal: goal?.terminal ?? false,
      stop_requested: row !== undefined && this.stopRequested(row.goal_id, row.task_id),
    };
  }

  private struct(value: string, path: string): void {
    assertStructural(value, path, this.known);
  }

  private async assertCommandLive(
    outboxId: string,
    token: string,
    opts?: { lock?: boolean; signal?: { readonly aborted: boolean } },
  ): Promise<{ live: boolean; kill_requested: boolean; goal_terminal: boolean; stop_requested: boolean }> {
    this.struct(outboxId, "/outbox_id");
    this.struct(token, "/claim_token");
    const peek = this.commands.get(outboxId);
    if (opts?.lock === true && peek !== undefined) {
      const release = await this.goalLock(peek.goal_id).acquire(opts.signal);
      try {
        return this.liveSnapshot(outboxId, token);
      } finally {
        release();
      }
    }
    return this.liveSnapshot(outboxId, token);
  }

  private async beginSpawn(outboxId: string, token: string, opts?: Abortable): Promise<BeginSpawnResult> {
    this.struct(outboxId, "/outbox_id");
    this.struct(token, "/claim_token");
    this.struct(this.hostId, "/host_id");
    const signal = signalOf(opts);
    if (stopped(signal)) throw new Aborted();
    const row = this.commands.get(outboxId);
    if (row === undefined) return { ok: false, reason: "not_live" };
    if (row.kind === "stop_worker") {
      return row.claim_token === token && this.claimValid(row) ? { ok: false, reason: "wrong_kind" } : { ok: false, reason: "not_live" };
    }
    if (row.claim_token !== token || !this.claimValid(row)) return { ok: false, reason: "not_live" };
    return this.withGoalBuffer(row.goal_id, async (goal, buffer) => {
      const current = this.commands.get(outboxId) ?? row;
      if (current.claim_token !== token || !this.claimValid(current)) return { ok: false, reason: "not_live" as const };
      if (goal.kill_requested) return { ok: false, reason: "kill_requested" as const };
      if (goal.terminal) return { ok: false, reason: "goal_terminal" as const };
      if (this.stopRequested(goal.goal_id, current.task_id)) return { ok: false, reason: "stop_requested" as const };
      const spentRuns = goal.spent["worker_runs"];
      const runs = typeof spentRuns === "number" ? spentRuns : 0;
      if (current.kind === "start_worker" && runs >= goal.max_worker_runs) return { ok: false, reason: "budget_exhausted" as const };
      if (current.spawn_intent_at !== null) return { ok: true, already: true as const };
      if (stopped(signal)) throw new Aborted();
      const copy = this.copyCommand(current);
      copy.spawn_intent_at = this.now();
      copy.spawn_host = this.hostId;
      buffer.commandUpdates.set(copy.idem_key, copy);
      return { ok: true as const };
    }, signal);
  }

  private async appendCommandEvents(outboxId: string, token: string, drafts: readonly Record<string, unknown>[]): Promise<StoredEvent[]> {
    this.struct(outboxId, "/outbox_id");
    this.struct(token, "/claim_token");
    const row = this.commands.get(outboxId);
    if (row === undefined) throw new GoalNotFound({ outbox_id: outboxId });
    if (row.claim_token !== token || !this.claimValid(row)) {
      throw new StaleClaim({ goal_id: row.goal_id, outbox_id: outboxId, task_id: row.task_id });
    }
    return this.withGoalBuffer(row.goal_id, async (goal, buffer) => {
      const current = this.commands.get(outboxId) ?? row;
      if (current.claim_token !== token || !this.claimValid(current)) {
        throw new StaleClaim({ goal_id: goal.goal_id, outbox_id: outboxId, task_id: current.task_id });
      }
      const stored = this.writeDrafts(goal, buffer, current, drafts, "appendCommandEvents");
      if (!this.heldClaim(outboxId, token)) {
        buffer.poisoned = true;
        throw new StaleClaim({ goal_id: goal.goal_id, outbox_id: outboxId, task_id: current.task_id });
      }
      return stored;
    });
  }

  private async completeCommand(outboxId: string, token: string, drafts: readonly Record<string, unknown>[], opts?: Abortable): Promise<CompleteCommandResult> {
    this.struct(outboxId, "/outbox_id");
    this.struct(token, "/claim_token");
    const signal = signalOf(opts);
    if (stopped(signal)) throw new Aborted();
    const row = this.commands.get(outboxId);
    if (row === undefined || row.claim_token !== token) return { ok: false, reason: "stale_claim" };
    // Entry-matrix admission before any duplicate/idempotency shortcut
    // (R12-06, H-18 W11 hold): a held worker.progress mix fails uniformly
    // whether the sample is new or a duplicate of an earlier append.
    assertCommandEntry("completeCommand", this.asKind(row.kind), drafts, row.goal_id, row.outbox_id);
    // R11-06/R12-05: keyed HMAC over the raw drafts, or the redacted-metadata
    // digest; only the persisted events are redacted.
    const digest = completeParamsDigest(drafts, { knownSecrets: this.known, replayHmacKey: this.replayKey });
    if (row.last_op === "complete" && replayDigestMatches(row.last_params_sha256, digest) && row.state === "done") return { ok: true, replayed: true };
    if (!this.claimValid(row)) return { ok: false, reason: "stale_claim" };
    if (drafts.length === 0) {
      if (row.kind !== "stop_worker") {
        throw new InvalidEvent({ outbox_id: outboxId, errors: [{ path: "/drafts", code: "exit_required" }] });
      }
      await this.hooks?.beforeCommandDone?.();
      if (stopped(signal)) throw new Aborted();
      const current = this.commands.get(outboxId);
      if (current === undefined || current.claim_token !== token || !this.claimValid(current)) {
        return { ok: false, reason: "stale_claim" };
      }
      current.state = "done";
      current.last_op = "complete";
      current.last_params_sha256 = digest;
      current.claim_expires_at = this.now();
      return { ok: true };
    }
    return this.withGoalBuffer(row.goal_id, async (goal, buffer) => {
      const current = this.commands.get(outboxId) ?? row;
      if (current.claim_token !== token || !this.claimValid(current)) return { ok: false, reason: "stale_claim" as const };
      this.writeDrafts(goal, buffer, current, drafts, "completeCommand");
      if (current.kind === "start_worker" && !this.hasExited(goal, buffer, current.task_id)) {
        throw new InvalidEvent({ outbox_id: outboxId, errors: [{ path: "/drafts", code: "exit_required" }] });
      }
      await this.hooks?.beforeCommandDone?.();
      if (!this.heldClaim(outboxId, token)) {
        buffer.poisoned = true;
        return { ok: false, reason: "stale_claim" as const };
      }
      const latest = this.commands.get(outboxId) ?? current;
      const copy = this.copyCommand(latest);
      copy.state = "done";
      copy.last_op = "complete";
      copy.last_params_sha256 = digest;
      if (this.hasExited(goal, buffer, current.task_id)) this.releaseTaskSlots(goal, buffer, current.task_id, copy);
      buffer.commandUpdates.set(copy.idem_key, copy);
      return { ok: true as const };
    }, signal);
  }

  private async failCommand(outboxId: string, token: string, failure: CommandFailure): Promise<FailCommandResult> {
    this.struct(outboxId, "/outbox_id");
    this.struct(token, "/claim_token");
    if (isDeadFailure(failure)) {
      const code = failure.dead.error_code;
      if (typeof code !== "string" || code.length === 0) {
        throw new InvalidEvent({ outbox_id: outboxId, errors: [{ path: "/error_code", code: "invalid" }] });
      }
    }
    const row = this.commands.get(outboxId);
    if (row === undefined || (row.claim_token !== token && row.last_claim_token !== token)) {
      return { ok: false, reason: "stale_claim" };
    }
    // R11-06/R12-05: keyed HMAC over the raw failure, or the redacted-
    // metadata digest; last_error stays redacted either way.
    const digest = lastParamsDigest(failure, { knownSecrets: this.known, replayHmacKey: this.replayKey });
    if (row.last_op === "fail" && replayDigestMatches(row.last_params_sha256, digest) && (row.state === "pending" || row.state === "dead")) {
      return { ok: true, state: row.state, replayed: true };
    }
    if (row.claim_token !== token || !this.claimValid(row)) return { ok: false, reason: "stale_claim" };
    if (isDeadFailure(failure)) {
      return this.withGoalBuffer(row.goal_id, async (goal, buffer) => {
        const current = this.commands.get(outboxId);
        if (current === undefined || current.claim_token !== token || !this.claimValid(current)) {
          return { ok: false as const, reason: "stale_claim" as const };
        }
        if (this.spawnBlocked(current)) {
          throw new InvalidEvent({ outbox_id: outboxId, goal_id: goal.goal_id, errors: [{ path: "/error_code", code: "dead_after_spawn_intent" }] });
        }
        await this.applyDead(goal, buffer, current, failure.dead.error_code, failure.dead.error, digest);
        if (!this.heldClaim(outboxId, token)) {
          buffer.poisoned = true;
          return { ok: false as const, reason: "stale_claim" as const };
        }
        return { ok: true as const, state: "dead" as const };
      });
    }
    if (row.attempts < 4) {
      return this.withGoalBuffer(row.goal_id, async (_goal, buffer) => {
        const current = this.commands.get(outboxId);
        if (current === undefined || current.claim_token !== token || !this.claimValid(current)) {
          return { ok: false as const, reason: "stale_claim" as const };
        }
        if (current.attempts >= 4) {
          await this.applyDead(_goal, buffer, current, "claims_exhausted", failure.error, digest);
          if (!this.heldClaim(outboxId, token)) {
            buffer.poisoned = true;
            return { ok: false as const, reason: "stale_claim" as const };
          }
          return { ok: true as const, state: "dead" as const };
        }
        await this.hooks?.beforeCommandDone?.();
        if (!this.heldClaim(outboxId, token)) {
          buffer.poisoned = true;
          return { ok: false as const, reason: "stale_claim" as const };
        }
        const copy = this.copyCommand(current);
        copy.state = "pending";
        copy.next_attempt_at = this.now() + failure.retry_in_ms;
        copy.last_error = prepareLastError(failure.error, this.known);
        copy.last_op = "fail";
        copy.last_params_sha256 = digest;
        copy.last_claim_token = current.claim_token;
        copy.claim_token = null;
        copy.claim_holder = null;
        buffer.commandUpdates.set(copy.idem_key, copy);
        return { ok: true as const, state: "pending" as const };
      });
    }
    return this.withGoalBuffer(row.goal_id, async (goal, buffer) => {
      const current = this.commands.get(outboxId);
      if (current === undefined || current.claim_token !== token || !this.claimValid(current)) {
        return { ok: false as const, reason: "stale_claim" as const };
      }
      await this.applyDead(goal, buffer, current, "claims_exhausted", failure.error, digest);
      if (!this.heldClaim(outboxId, token)) {
        buffer.poisoned = true;
        return { ok: false as const, reason: "stale_claim" as const };
      }
      return { ok: true as const, state: "dead" as const };
    });
  }

  private spawnBlocked(row: CommandRow): boolean {
    if (row.kind !== "start_worker" && row.kind !== "run_review") return false;
    const goal = this.goals.get(row.goal_id);
    if (goal === undefined) return row.spawn_intent_at !== null;
    return this.traced(goal, this.emptyBuffer(), row);
  }

  private async noteDelivery(goalId: string, lease: Lease, consumer: string, seq: number): Promise<{ count: number; consumed: boolean }> {
    this.clearGoal(goalId);
    this.struct(lease.holder, "/holder");
    this.struct(consumer, "/consumer");
    this.assertLease(goalId, lease);
    if (!this.goals.has(goalId)) throw new GoalNotFound({ goal_id: goalId });
    const cursor = this.cursors.get(goalId)?.get(consumer) ?? 0;
    const key = `${goalId}:${consumer}:${seq}`;
    if (cursor >= seq) return { count: this.deliveries.get(key) ?? 0, consumed: true };
    const count = (this.deliveries.get(key) ?? 0) + 1;
    this.deliveries.set(key, count);
    return { count, consumed: false };
  }

  private async countRecentEvents(goalId: string, windowS: number, query: { exclude_types: readonly string[] }): Promise<{ count: number }> {
    this.clearGoal(goalId);
    const goal = this.goals.get(goalId);
    if (goal === undefined) throw new GoalNotFound({ goal_id: goalId });
    const exclude = new Set(query.exclude_types);
    const cutoff = this.now() - windowS * 1000;
    let count = 0;
    for (const event of goal.events) {
      const type = event.envelope["type"];
      if (typeof type === "string" && exclude.has(type)) continue;
      if (event.ts_ms >= cutoff) count += 1;
    }
    return { count };
  }

  private asKind(kind: string): CommandKind {
    if (kind === "start_worker" || kind === "stop_worker" || kind === "run_review") return kind;
    throw new InvalidEvent({ errors: [{ path: "/kind", code: "invalid" }] });
  }

  private traced(goal: Goal, buffer: Buffer, row: CommandRow): boolean {
    if (row.spawn_intent_at !== null) return true;
    const type = row.kind === "run_review" ? "review.started" : "worker.started";
    return this.seenIn(goal, buffer, type, row.task_id);
  }

  private reviewClosed(goal: Goal, buffer: Buffer, row: CommandRow): boolean {
    if (this.lookupIdem(goal, buffer, `${row.outbox_id}:review.result`) !== undefined) return true;
    return this.seenIn(goal, buffer, "review.passed", row.task_id) || this.seenIn(goal, buffer, "review.rejected", row.task_id);
  }

  private seenIn(goal: Goal, buffer: Buffer, type: string, taskId: string): boolean {
    return [...goal.events, ...buffer.events].some((event) => {
      if (event.envelope["type"] !== type) return false;
      return event.envelope["task_id"] === taskId || payloadRecord(event.envelope["payload"])["task_id"] === taskId;
    });
  }

  private hasExited(goal: Goal, buffer: Buffer, taskId: string): boolean {
    return this.seenIn(goal, buffer, "worker.exited", taskId);
  }

  private lastCause(goal: Goal, buffer: Buffer): string {
    const source = buffer.events.length > 0 ? buffer.events : goal.events;
    const id = source[source.length - 1]?.envelope["id"];
    if (typeof id !== "string") {
      throw new InvalidEvent({ goal_id: goal.goal_id, errors: [{ path: "/causation_id", code: "causation_required" }] });
    }
    return id;
  }

  private rootCause(goal: Goal, buffer: Buffer): string {
    const found = [...goal.events, ...buffer.events].find((event) => event.envelope["type"] === "goal.received" && event.envelope["goal_seq"] === 1);
    const id = found?.envelope["id"];
    if (typeof id !== "string") {
      throw new InvalidEvent({ goal_id: goal.goal_id, errors: [{ path: "/causation_id", code: "causation_required" }] });
    }
    return id;
  }

  private appendPrepared(goal: Goal, buffer: Buffer, draft: EventDraft, entry: StoreEntry): Stored {
    const prior = this.lookupIdem(goal, buffer, draft.idem_key);
    const prepared = this.prepareBuffered(goal, buffer, draft, entry);
    if (prior !== undefined) {
      if (prior.fingerprint !== prepared.fingerprint) {
        buffer.poisoned = true;
        throw new IdempotencyConflict({ goal_id: goal.goal_id, idem_key: draft.idem_key });
      }
      return prior;
    }
    buffer.events.push(prepared);
    return prepared;
  }

  async exhaustRunningStop(goal: Goal, buffer: Buffer, row: CommandRow): Promise<void> {
    const text = row.last_error ?? "claims exhausted";
    await this.applyDead(goal, buffer, row, "claims_exhausted", text, this.exhaustedDigest(text), true);
  }

  /** The replay digest for a store-written dead letter. The text is already redacted at rest. */
  private exhaustedDigest(text: string): string {
    return lastParamsDigest(
      { dead: { error_code: "claims_exhausted", error: text } },
      { knownSecrets: this.known, replayHmacKey: this.replayKey },
    );
  }

  private stopReady(row: CommandRow): boolean {
    if (row.kind !== "stop_worker") return false;
    if (row.state === "pending") return row.attempts < 4;
    if (row.state === "running") return this.claimValid(row) || row.attempts < 4;
    return false;
  }

  private commandsIn(goal: Goal, buffer: Buffer): CommandRow[] {
    const byKey = new Map<string, CommandRow>();
    for (const row of this.commands.values()) {
      if (row.goal_id === goal.goal_id) byKey.set(row.idem_key, row);
    }
    for (const row of buffer.commands) byKey.set(row.idem_key, row);
    for (const row of buffer.commandUpdates.values()) byKey.set(row.idem_key, row);
    return [...byKey.values()];
  }

  private async ensureStopCoverage(goal: Goal, buffer: Buffer, newlyExhausted: ReadonlySet<string>): Promise<void> {
    const commands = this.commandsIn(goal, buffer);
    const tasks = new Set<string>();
    for (const row of commands) {
      if (!newlyExhausted.has(row.task_id)) continue;
      if (row.kind !== "start_worker" && row.kind !== "run_review") continue;
      if (row.state !== "dead") continue;
      if (!this.traced(goal, buffer, row)) continue;
      const closed = row.kind === "run_review" ? this.reviewClosed(goal, buffer, row) : this.hasExited(goal, buffer, row.task_id);
      if (!closed) tasks.add(row.task_id);
    }
    const tx = new GoalTx(this, goal, buffer);
    for (const taskId of tasks) {
      if (commands.some((row) => row.idem_key === `stop_worker:${taskId}` && this.stopReady(row))) continue;
      await tx.enqueueCommand({
        kind: "stop_worker",
        task_id: taskId,
        payload: { task_id: taskId, reason: "stop", grace_ms: 5000 },
        idem_key: `stop_worker:${taskId}`,
      });
    }
  }

  private releaseTaskSlots(goal: Goal, buffer: Buffer, taskId: string, primary: CommandRow): void {
    primary.slot_held = false;
    for (const row of this.commands.values()) {
      if (row.outbox_id === primary.outbox_id || row.goal_id !== goal.goal_id || row.task_id !== taskId || row.kind !== "start_worker" || !row.slot_held) continue;
      const copy = this.copyCommand(row);
      copy.slot_held = false;
      buffer.commandUpdates.set(copy.idem_key, copy);
    }
  }

  private async applyDead(goal: Goal, buffer: Buffer, row: CommandRow, errorCode: string, errorText: string, digest: string, autoReclaim = false): Promise<void> {
    const redacted = prepareLastError(errorText, this.known);
    this.appendPrepared(goal, buffer, {
      type: "outbox.dead",
      v: 1,
      actor: "host",
      payload: {
        outbox_id: row.outbox_id,
        kind: row.kind,
        task_id: row.task_id,
        attempts: row.attempts,
        error_code: errorCode,
        last_error: redacted,
      },
      idem_key: row.rearm_count > 0 ? `${row.outbox_id}:outbox.dead:${row.rearm_count}` : `${row.outbox_id}:outbox.dead`,
      task_id: row.task_id,
      causation_id: this.rootCause(goal, buffer),
    }, "failCommand");
    const traced = this.traced(goal, buffer, row);
    const closed = row.kind === "run_review" ? this.reviewClosed(goal, buffer, row) : this.hasExited(goal, buffer, row.task_id);
    let release = false;
    if (row.kind === "start_worker" && !traced) {
      const verdict = checkResultBatch(
        null,
        {
          kind: "start_worker",
          outbox_id: row.outbox_id,
          state: "dead",
          error_code: errorCode,
          spawn_intent_at: row.spawn_intent_at === null ? null : iso(row.spawn_intent_at),
          worker_started: traced,
          task_id: row.task_id,
        },
        [
          { type: "outbox.dead", outbox_id: row.outbox_id, error_code: errorCode },
          { type: "worker.exited", reason: "crashed", exit_code: null, outbox_id: row.outbox_id },
        ],
      );
      if (!("ok" in verdict)) {
        throw new InvalidEvent({ goal_id: goal.goal_id, outbox_id: row.outbox_id, errors: [{ path: "/drafts", code: verdict.code }] });
      }
      this.appendPrepared(goal, buffer, {
        type: "worker.exited",
        v: 1,
        actor: "host",
        payload: {
          task_id: row.task_id,
          outbox_id: row.outbox_id,
          exit_code: null,
          signal: null,
          reason: "crashed",
          duration_ms: 0,
          detail: "",
        },
        idem_key: `${row.outbox_id}:worker.exited`,
        task_id: row.task_id,
        causation_id: this.lastCause(goal, buffer),
      }, "failCommand");
      release = true;
    } else if ((row.kind === "start_worker" || row.kind === "run_review") && traced && !closed) {
      const tx = new GoalTx(this, goal, buffer);
      await tx.enqueueCommand({
        kind: "stop_worker",
        task_id: row.task_id,
        payload: { task_id: row.task_id, reason: "stop", grace_ms: 5000 },
        idem_key: `stop_worker:${row.task_id}`,
      });
    }
    await this.hooks?.beforeCommandDone?.();
    const copy = this.copyCommand(row);
    copy.state = "dead";
    copy.error_code = errorCode;
    copy.last_error = redacted;
    copy.claim_expires_at = this.now();
    copy.last_op = "fail";
    copy.last_params_sha256 = digest;
    // R11-06: a store-written dead letter (reap / exhausted stop re-arm) was
    // never committed by a caller. Clear both tokens so no old claimant can
    // be told replayed:true for it.
    if (autoReclaim) {
      copy.claim_token = null;
      copy.last_claim_token = null;
    }
    if (release) copy.slot_held = false;
    buffer.commandUpdates.set(copy.idem_key, copy);
  }

  private writeDrafts(
    goal: Goal,
    buffer: Buffer,
    command: CommandRow,
    drafts: readonly Record<string, unknown>[],
    entry: "appendCommandEvents" | "completeCommand",
  ): StoredEvent[] {
    const kind = this.asKind(command.kind);
    if (entry === "appendCommandEvents") assertCommandEntry(entry, kind, drafts, goal.goal_id, command.outbox_id);
    if (kind !== "stop_worker") {
      for (const raw of drafts) {
        const outbox = payloadRecord(raw["payload"])["outbox_id"];
        if (typeof outbox === "string" && outbox !== command.outbox_id) {
          throw new StaleClaim({ goal_id: goal.goal_id, task_id: command.task_id, outbox_id: command.outbox_id });
        }
      }
    }
    this.gateResultBatch(goal, buffer, command, drafts, entry);
    const stored: StoredEvent[] = [];
    for (const raw of drafts) {
      const draft = asDraft(raw);
      assertEventDraftClear(draft, this.known);
      if (draft.task_id !== command.task_id) {
        throw new StaleClaim({ goal_id: goal.goal_id, task_id: command.task_id, outbox_id: command.outbox_id });
      }
      const payload = payloadRecord(draft.payload);
      const payloadOutbox = payload["outbox_id"];
      if (draft.type === "worker.progress") {
        const expected = `worker.progress:${String(payloadOutbox)}:${String(payload["sample_seq"])}`;
        if (draft.idem_key !== expected) {
          throw new InvalidEvent({ goal_id: goal.goal_id, idem_key: draft.idem_key, errors: [{ path: "/idem_key", code: "invalid" }] });
        }
        const prior = this.lookupIdem(goal, buffer, draft.idem_key);
        if (prior !== undefined) {
          if (payloadRecord(prior.envelope["payload"])["tree_hash"] !== payload["tree_hash"]) {
            buffer.poisoned = true;
            throw new IdempotencyConflict({ goal_id: goal.goal_id, idem_key: draft.idem_key });
          }
          stored.push({ ...clone(prior.envelope), duplicate: true });
          continue;
        }
      }
      const prepared = this.prepareBuffered(goal, buffer, draft, entry, kind);
      if (draft.type !== "worker.progress") {
        const prior = this.lookupIdem(goal, buffer, draft.idem_key);
        if (prior !== undefined) {
          if (prior.fingerprint !== prepared.fingerprint) {
            buffer.poisoned = true;
            throw new IdempotencyConflict({ goal_id: goal.goal_id, idem_key: draft.idem_key });
          }
          stored.push({ ...clone(prior.envelope), duplicate: true });
          continue;
        }
      }
      if (terminalVisible(goal, buffer) && (draft.type === "goal.finished" || draft.type === "goal.stopped" || !auditClass(draft))) {
        throw new GoalTerminal({ goal_id: goal.goal_id, idem_key: draft.idem_key });
      }
      buffer.events.push(prepared);
      stored.push({ ...clone(prepared.envelope), duplicate: false });
    }
    return stored;
  }

  private assertEvidenceExit(goal: Goal, buffer: Buffer, command: CommandRow, drafts: readonly Record<string, unknown>[]): void {
    const reasons: string[] = [];
    const take = (type: unknown, taskId: unknown, payload: Record<string, unknown>): void => {
      if (type !== "worker.exited" || payload["outbox_id"] !== command.outbox_id) return;
      if (taskId !== command.task_id && payload["task_id"] !== command.task_id) return;
      reasons.push(typeof payload["reason"] === "string" ? payload["reason"] : "");
    };
    for (const event of buffer.events) take(event.envelope["type"], event.envelope["task_id"], payloadRecord(event.envelope["payload"]));
    for (const event of goal.events) take(event.envelope["type"], event.envelope["task_id"], payloadRecord(event.envelope["payload"]));
    for (const raw of drafts) {
      if (raw["type"] === "task.evidence") {
        if (reasons.length === 0 || reasons.some((reason) => reason !== "exited")) {
          buffer.poisoned = true;
          throw new InvalidEvent({ goal_id: goal.goal_id, outbox_id: command.outbox_id, errors: [{ path: "/reason", code: "invalid" }] });
        }
      }
      take(raw["type"], raw["task_id"], payloadRecord(raw["payload"]));
    }
  }

  private commandFor(goalId: string, taskId: string, kind: string): CommandRow | undefined {
    for (const row of this.commands.values()) {
      if (row.goal_id === goalId && row.task_id === taskId && row.kind === kind) return row;
    }
    return undefined;
  }

  private gateResultBatch(
    goal: Goal,
    buffer: Buffer,
    command: CommandRow,
    drafts: readonly Record<string, unknown>[],
    entry: "appendCommandEvents" | "completeCommand",
  ): void {
    this.assertEvidenceExit(goal, buffer, command, drafts);
    const types = drafts.map((raw) => raw["type"]);
    const closes = types.some((type) => type === "worker.exited" || type === "review.passed" || type === "review.rejected" || type === "guard.escalated");
    if (entry !== "completeCommand" && !closes) return;
    if (command.kind === "stop_worker") {
      this.gateStopBatch(goal, buffer, command, drafts);
      return;
    }
    const events = drafts.map((raw) => ({ ...payloadRecord(raw["payload"]), type: raw["type"] }));
    const verdict = checkResultBatch(
      { kind: command.kind, outbox_id: command.outbox_id },
      { kind: command.kind, outbox_id: command.outbox_id, task_id: command.task_id },
      events,
    );
    if (!("ok" in verdict)) {
      throw new InvalidEvent({ goal_id: goal.goal_id, outbox_id: command.outbox_id, errors: [{ path: "/drafts", code: verdict.code }] });
    }
    for (const raw of drafts) {
      if (raw["type"] !== "worker.exited") continue;
      if (raw["idem_key"] !== `${command.outbox_id}:worker.exited`) {
        throw new InvalidEvent({ goal_id: goal.goal_id, outbox_id: command.outbox_id, errors: [{ path: "/idem_key", code: "invalid" }] });
      }
    }
  }

  private gateStopBatch(
    goal: Goal,
    buffer: Buffer,
    command: CommandRow,
    drafts: readonly Record<string, unknown>[],
  ): void {
    if (command.idem_key !== `stop_worker:${command.task_id}` || drafts.length !== 1) {
      throw new EntryNotAllowed({ goal_id: goal.goal_id, outbox_id: command.outbox_id });
    }
    for (const raw of drafts) {
      const draft = asDraft(raw);
      const payload = payloadRecord(draft.payload);
      if (draft.type === "review.rejected") {
        const review = this.commandFor(goal.goal_id, command.task_id, "run_review");
        const reviewStarted = review !== undefined && this.seenIn(goal, buffer, "review.started", command.task_id);
        const traced = review !== undefined && (review.spawn_intent_at !== null || reviewStarted);
        if (!traced) {
          throw new InvalidEvent({ goal_id: goal.goal_id, outbox_id: command.outbox_id, errors: [{ path: "/spawn_intent_at", code: "no_start_trace" }] });
        }
        if (review?.state === "running") throw new EntryNotAllowed({ goal_id: goal.goal_id, outbox_id: command.outbox_id });
        const events = drafts.map((item) => ({ ...payloadRecord(item["payload"]), type: item["type"] }));
        const stopClaim: { kind: string; outbox_id: string; task_id: string } = {
          kind: "stop_worker",
          outbox_id: command.outbox_id,
          task_id: command.task_id,
        };
        const verdict = checkResultBatch(
          stopClaim,
          {
            kind: "run_review",
            outbox_id: review?.outbox_id,
            state: review?.state,
            error_code: review?.error_code,
            has_result: review !== undefined && this.reviewClosed(goal, buffer, review),
            spawn_intent_at: review === undefined || review.spawn_intent_at === null ? null : iso(review.spawn_intent_at),
            review_started: reviewStarted,
            task_id: command.task_id,
          },
          events,
        );
        if (!("ok" in verdict)) {
          throw new InvalidEvent({ goal_id: goal.goal_id, outbox_id: command.outbox_id, errors: [{ path: "/drafts", code: verdict.code }] });
        }
        if (review === undefined || draft.idem_key !== `${review.outbox_id}:review.result`) {
          throw new InvalidEvent({ goal_id: goal.goal_id, outbox_id: command.outbox_id, errors: [{ path: "/idem_key", code: "invalid" }] });
        }
        continue;
      }
      if (draft.type !== "worker.exited") continue;
      const start = this.commandFor(goal.goal_id, command.task_id, "start_worker");
      const workerStarted = this.seenIn(goal, buffer, "worker.started", command.task_id);
      const hasExited = this.hasExited(goal, buffer, command.task_id);
      const traced = start !== undefined && (start.spawn_intent_at !== null || workerStarted);
      if (start === undefined || start.state !== "dead" || start.error_code !== "claims_exhausted" || !traced || hasExited) {
        throw new EntryNotAllowed({ goal_id: goal.goal_id, outbox_id: command.outbox_id });
      }
      if (payload["outbox_id"] !== start.outbox_id || payload["reason"] !== "crashed" || draft.idem_key !== `${start.outbox_id}:worker.exited`) {
        throw new InvalidEvent({ goal_id: goal.goal_id, outbox_id: command.outbox_id, errors: [{ path: "/outbox_id", code: "invalid" }] });
      }
      const events = drafts.map((item) => ({ ...payloadRecord(item["payload"]), type: item["type"] }));
      const verdict = checkWorkerExitBatch(
        { kind: "stop_worker", outbox_id: command.outbox_id, task_id: command.task_id },
        {
          kind: "start_worker",
          outbox_id: start.outbox_id,
          state: start.state,
          error_code: start.error_code,
          spawn_intent_at: start.spawn_intent_at === null ? null : iso(start.spawn_intent_at),
          worker_started: workerStarted,
          has_result: hasExited,
          task_id: command.task_id,
        },
        events,
      );
      if (!("ok" in verdict)) {
        throw new InvalidEvent({ goal_id: goal.goal_id, outbox_id: command.outbox_id, errors: [{ path: "/drafts", code: verdict.code }] });
      }
    }
  }

  taskGoal(id: string): unknown {
    return this.tasks.get(id)?.["goal_id"];
  }

  lookupIdem(goal: Goal, buffer: Buffer, idemKey: string): Stored | undefined {
    const buffered = buffer.events.find((event) => event.envelope["idem_key"] === idemKey);
    if (buffered !== undefined) return buffered;
    return this.idem.get(goal.goal_id)?.get(idemKey);
  }

  prepareBuffered(goal: Goal, buffer: Buffer, draft: EventDraft, entry: StoreEntry = "withGoalTx", commandKind?: CommandKind): Stored {
    const seq = goal.last_seq + buffer.events.length + 1;
    const prev = buffer.events.length > 0
      ? String(buffer.events[buffer.events.length - 1]?.envelope["hash"])
      : goal.last_hash;
    const context = {
      entry,
      tenant_id: this.tenant,
      goal_id: goal.goal_id,
      goal_seq: seq,
      id: hookedEventId(this.hooks, this.now()),
      ts: hookedEventTs(this.hooks, iso(this.now())),
      prev_hash: prev,
      knownSecrets: this.known,
    };
    const prepared = prepareEvent(draft, commandKind === undefined ? context : { ...context, commandKind });
    return { envelope: prepared.envelope, fingerprint: prepared.fingerprint, ts_ms: this.now() };
  }

  cursorOf(goal: Goal, buffer: Buffer, consumer: string): number {
    return buffer.cursors.get(consumer) ?? this.cursors.get(goal.goal_id)?.get(consumer) ?? 0;
  }

  visibleLastSeq(goal: Goal, buffer: Buffer): number {
    return goal.last_seq + buffer.events.length;
  }

  commandByIdem(buffer: Buffer, idemKey: string): CommandRow | undefined {
    const updated = buffer.commandUpdates.get(idemKey);
    if (updated !== undefined) return updated;
    const buffered = buffer.commands.find((command) => command.idem_key === idemKey);
    if (buffered !== undefined) return buffered;
    for (const row of this.commands.values()) {
      if (row.idem_key === idemKey) return row;
    }
    return undefined;
  }

  timersOf(goal: Goal, buffer: Buffer): Map<string, TimerRow> {
    const merged = new Map(this.timers.get(goal.goal_id) ?? []);
    for (const [key, timer] of buffer.timers) merged.set(key, timer);
    return merged;
  }
}

class GoalTx {
  private readonly engine: Engine;
  private readonly goal: Goal;
  private readonly buffer: Buffer;
  private readonly mode: "normal" | "emergency";

  constructor(engine: Engine, goal: Goal, buffer: Buffer, mode: "normal" | "emergency" = "normal") {
    this.engine = engine;
    this.goal = goal;
    this.buffer = buffer;
    this.mode = mode;
  }

  async appendEvents(drafts: readonly Record<string, unknown>[]): Promise<StoredEvent[]> {
    const stored: StoredEvent[] = [];
    for (const raw of drafts) {
      const draft = asDraft(raw);
      assertEventDraftClear(draft, this.engineKnown());
      const entry: StoreEntry = this.mode === "emergency" ? "withEmergencyTx" : "withGoalTx";
      const prepared = this.engine.prepareBuffered(this.goal, this.buffer, draft, entry);
      if (this.mode === "emergency") assertEmergencyEvent(draft, this.goal.goal_id);
      const prior = this.engine.lookupIdem(this.goal, this.buffer, draft.idem_key);
      if (prior !== undefined) {
        if (prior.fingerprint !== prepared.fingerprint) {
          this.buffer.poisoned = true;
          throw new IdempotencyConflict({ goal_id: this.goal.goal_id, idem_key: draft.idem_key });
        }
        stored.push({ ...clone(prior.envelope), duplicate: true });
        continue;
      }
      if (this.mode === "emergency") {
        const types = this.buffer.events.map((event) => String(event.envelope["type"]));
        types.push(draft.type);
        assertEmergencyOrder(types, this.goal.goal_id);
      }
      const isTerminal = draft.type === "goal.finished" || draft.type === "goal.stopped";
      if (this.mode === "normal" && isTerminal && !this.goal.terminal && terminalVisible(this.goal, this.buffer)) {
        this.buffer.poisoned = true;
        throw new ProjectionMismatch({ goal_id: this.goal.goal_id });
      }
      if (terminalVisible(this.goal, this.buffer) && (isTerminal || !auditClass(draft))) {
        throw new GoalTerminal({ goal_id: this.goal.goal_id, idem_key: draft.idem_key });
      }
      this.buffer.events.push(prepared);
      stored.push({ ...clone(prepared.envelope), duplicate: false });
    }
    return stored;
  }

  async updateGoalProjection(patch: ProjectionUpdate): Promise<void> {
    const known = this.engineKnown();
    assertProjectionClear(patch, known);
    if (patch.spent !== undefined) assertSpent(patch.spent, known);
    if (this.mode === "emergency") assertEmergencyProjectionPatch(patch, this.goal.goal_id);
    if (this.goal.terminal) {
      if (patch.state !== undefined && patch.state !== this.goal.state) throw new GoalTerminal({ goal_id: this.goal.goal_id });
      if (patch.outcome !== undefined && patch.outcome !== this.goal.outcome) throw new GoalTerminal({ goal_id: this.goal.goal_id });
      if (patch.stop_reason !== undefined && patch.stop_reason !== this.goal.stop_reason) throw new GoalTerminal({ goal_id: this.goal.goal_id });
    }
    this.buffer.projection = { ...this.buffer.projection, ...patch };
  }

  async upsertTaskProjection(task: Record<string, unknown>): Promise<void> {
    if (this.mode === "emergency") throw new EntryNotAllowed({ goal_id: this.goal.goal_id });
    const prepared = prepareTaskProjection(task, this.engineKnown());
    const pending = this.buffer.tasks.get(prepared.id);
    const owner = pending?.["goal_id"] ?? this.engine.taskGoal(prepared.id);
    if (typeof owner === "string" && owner !== this.goal.goal_id) {
      throw new ProjectionMismatch({
        goal_id: this.goal.goal_id,
        errors: [{ path: "/goal_id", code: "ownership_mismatch" }],
      });
    }
    this.buffer.tasks.set(prepared.id, {
      id: prepared.id,
      goal_id: this.goal.goal_id,
      tenant_id: typeof task["tenant_id"] === "string" ? task["tenant_id"] : this.goal.tenant_id,
      role: prepared.role,
      step_id: prepared.step_id,
      plan_version: prepared.plan_version,
      executor: prepared.executor,
      objective: prepared.objective,
      scope_globs: [...prepared.scope_globs],
      state: prepared.state,
      attempt: prepared.attempt,
      retry_of: prepared.retry_of,
      result: prepared.result,
      failure: prepared.failure,
    });
  }

  async enqueueCommand(command: { kind: string; task_id: string; payload: Record<string, unknown>; idem_key: string }): Promise<EnqueueResult & { rearm_count?: number }> {
    const known = this.engineKnown();
    assertNoSecret(command.task_id, "/task_id", known);
    assertNoSecret(command.idem_key, "/idem_key", known);
    assertPayloadClear(command.payload, known);
    if (this.mode === "emergency" && command.kind !== "stop_worker") {
      throw new EntryNotAllowed({ goal_id: this.goal.goal_id });
    }
    if (!COMMAND_KINDS.has(command.kind)) {
      throw new InvalidEvent({ goal_id: this.goal.goal_id, errors: [{ path: "/kind", code: "invalid" }] });
    }
    const piped = writePipeline(`commands/${command.kind}.v1.schema.json`, command.payload, { known: this.engineKnown() });
    if (!piped.ok) {
      throw new InvalidEvent({
        goal_id: this.goal.goal_id,
        idem_key: command.idem_key,
        errors: piped.errors.map((error) => {
          const path = error.path === "" || error.path === "/" ? "/payload" : error.path;
          return error.code === undefined ? { path } : { path, code: error.code };
        }),
      });
    }
    const payload = piped.value as Record<string, unknown>;
    if ((command.kind === "start_worker" || command.kind === "run_review") && this.goal.kill_requested) {
      throw new KillRequested({ goal_id: this.goal.goal_id });
    }
    if ((command.kind === "start_worker" || command.kind === "run_review") && terminalVisible(this.goal, this.buffer)) {
      throw new GoalTerminal({ goal_id: this.goal.goal_id });
    }
    const fingerprint = commandFingerprint({ kind: command.kind, task_id: command.task_id, payload });
    assertCommandIdentity(this.goal.goal_id, { kind: command.kind, task_id: command.task_id, payload, idem_key: command.idem_key });
    const existing = this.engine.commandByIdem(this.buffer, command.idem_key);
    if (existing !== undefined) {
      if (existing.goal_id !== this.goal.goal_id || existing.task_id !== command.task_id || existing.kind !== command.kind) {
        this.buffer.poisoned = true;
        throw new IdempotencyConflict({ goal_id: this.goal.goal_id, idem_key: command.idem_key });
      }
      if (command.kind === "stop_worker") {
        const fresh = existing.state === "running" && existing.claim_token !== null && existing.claim_expires_at > this.engineNow();
        const claimable = existing.state === "pending" || (existing.state === "running" && (fresh || existing.attempts < 4));
        if (claimable) return { outbox_id: existing.outbox_id, duplicate: true, rearmed: false };
        if (existing.state === "running" && existing.attempts >= 4 && !fresh) {
          await this.engine.exhaustRunningStop(this.goal, this.buffer, existing);
        }
        const rearmed: CommandRow = {
          ...existing,
          state: "pending",
          attempts: 0,
          rearm_count: existing.rearm_count + 1,
          next_attempt_at: this.engineNow(),
          claim_token: null,
          claim_expires_at: 0,
          claim_holder: null,
          last_op: null,
          last_params_sha256: null,
          last_claim_token: null,
        };
        this.buffer.commandUpdates.set(existing.idem_key, rearmed);
        this.buffer.notifyCommands = true;
        const outcome: EnqueueResult & { rearm_count?: number } = { outbox_id: existing.outbox_id, duplicate: false, rearmed: true };
        outcome.rearm_count = rearmed.rearm_count;
        return outcome;
      }
      if (existing.fingerprint !== fingerprint) {
        this.buffer.poisoned = true;
        throw new IdempotencyConflict({ goal_id: this.goal.goal_id, idem_key: command.idem_key });
      }
      return { outbox_id: existing.outbox_id, duplicate: true, rearmed: false };
    }
    const row: CommandRow = {
      outbox_id: newOutboxId(this.engineNow()),
      goal_id: this.goal.goal_id,
      kind: command.kind,
      task_id: command.task_id,
      payload,
      idem_key: command.idem_key,
      fingerprint,
      state: "pending",
      attempts: 0,
      rearm_count: 0,
      next_attempt_at: this.engineNow(),
      claim_token: null,
      last_claim_token: null,
      claim_expires_at: 0,
      claim_holder: null,
      slot_held: false,
      spawn_intent_at: null,
      spawn_host: null,
      last_error: null,
      error_code: null,
      last_op: null,
      last_params_sha256: null,
    };
    this.buffer.commands.push(row);
    this.buffer.notifyCommands = true;
    return { outbox_id: row.outbox_id, duplicate: false, rearmed: false };
  }

  async scheduleTimer(timer: { key: string; due_in_ms: number; purpose: string; ref: string }): Promise<{ generation: number }> {
    const known = this.engineKnown();
    assertStructural(timer.key, "/key", known);
    assertStructural(timer.purpose, "/purpose", known);
    assertStructural(timer.ref, "/ref", known);
    if (this.mode === "emergency") throw new EntryNotAllowed({ goal_id: this.goal.goal_id });
    const existing = this.engine.timersOf(this.goal, this.buffer).get(timer.key);
    if (existing !== undefined && !existing.fired && !existing.cancelled) return { generation: existing.generation };
    const generation = existing === undefined ? 1 : existing.generation + 1;
    this.buffer.timers.set(timer.key, {
      key: timer.key,
      due_at: this.engineNow() + timer.due_in_ms,
      purpose: timer.purpose,
      ref: timer.ref,
      generation,
      fired: false,
      cancelled: false,
    });
    return { generation };
  }

  async getCursor(consumer: string): Promise<number> {
    return this.engine.cursorOf(this.goal, this.buffer, consumer);
  }

  async advanceCursor(consumer: string, seq: number): Promise<void> {
    assertStructural(consumer, "/consumer", this.engineKnown());
    const current = this.engine.cursorOf(this.goal, this.buffer, consumer);
    if (seq === current) return;
    if (seq < current || seq > this.engine.visibleLastSeq(this.goal, this.buffer)) {
      throw new CursorRegression({ goal_id: this.goal.goal_id });
    }
    if (this.mode === "emergency") {
      const dead = [...this.buffer.deadLetters].some((key) => key.startsWith(`${consumer}:${seq}:`));
      if (!dead) throw new CursorRegression({ goal_id: this.goal.goal_id });
    }
    this.buffer.cursors.set(consumer, seq);
  }

  async dueTimers(): Promise<readonly Record<string, unknown>[]> {
    const now = this.engineNow();
    return [...this.engine.timersOf(this.goal, this.buffer).values()]
      .filter((timer) => !timer.fired && !timer.cancelled && timer.due_at <= now)
      .map((timer) => ({ key: timer.key, generation: timer.generation, purpose: timer.purpose, ref: timer.ref }));
  }

  async cancelTimer(key: string): Promise<void> {
    assertStructural(key, "/key", this.engineKnown());
    if (this.mode === "emergency") throw new EntryNotAllowed({ goal_id: this.goal.goal_id });
    const existing = this.engine.timersOf(this.goal, this.buffer).get(key);
    if (existing === undefined) return;
    this.buffer.timers.set(key, { ...existing, cancelled: true });
  }

  async markTimerFired(key: string, generation: number): Promise<void> {
    assertStructural(key, "/key", this.engineKnown());
    if (this.mode === "emergency") throw new EntryNotAllowed({ goal_id: this.goal.goal_id });
    const existing = this.engine.timersOf(this.goal, this.buffer).get(key);
    if (existing === undefined || existing.generation !== generation || existing.cancelled) return;
    this.buffer.timers.set(key, { ...existing, fired: true });
  }

  async deadLetter(consumer: string, goalSeq: number, detector: string): Promise<void> {
    const known = this.engineKnown();
    assertStructural(consumer, "/consumer", known);
    assertStructural(detector, "/detector", known);
    if (this.mode !== "emergency") throw new EntryNotAllowed({ goal_id: this.goal.goal_id });
    if (goalSeq < 1 || goalSeq > this.engine.visibleLastSeq(this.goal, this.buffer)) {
      throw new CursorRegression({ goal_id: this.goal.goal_id });
    }
    this.buffer.deadLetters.add(`${consumer}:${goalSeq}:${detector}`);
  }

  async now(): Promise<string> {
    return iso(this.engineNow());
  }

  async readGoal(): Promise<Record<string, unknown>> {
    return viewOf(this.goal);
  }

  async listTasks(): Promise<readonly Record<string, unknown>[]> {
    return [...this.buffer.tasks.values()].filter((row) => {
      if (row["goal_id"] !== this.goal.goal_id) return false;
      const tenant = row["tenant_id"];
      return tenant === undefined || tenant === this.goal.tenant_id;
    });
  }

  private engineNow(): number {
    return this.engine.visibleNow();
  }

  private engineKnown(): string[] {
    return this.engine.visibleKnown();
  }
}

const engines = new WeakMap<object, Engine>();

export async function startFake(store: EventStore, config: unknown, hooks?: FakeHooks): Promise<void> {
  let engine = engines.get(store);
  if (engine === undefined) {
    engine = new Engine(config, hooks);
    engines.set(store, engine);
  } else {
    engine.setHooks(hooks);
  }
  engine.bind(store);
}

export async function disposeFake(store: EventStore): Promise<void> {
  engines.get(store)?.clearListeners();
}

export function operatorAudits(store: object): readonly AuditRow[] {
  return engines.get(store)?.audits() ?? [];
}
