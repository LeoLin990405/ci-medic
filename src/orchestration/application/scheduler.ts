// Advance one Goal from injected store and state-machine ports.
// C2 and C3 are not in this tree; callers pass fakes or the real ports later.
import {
  GUARD_CAUSATION_DEPTH_MAX,
  GUARD_DELIVERY_MAX,
  systemLoopBreach,
  type SystemLoopHit,
  type SystemLoopObservation,
} from "./guards.js";
import { sealEvent } from "./seal.js";
import { TIMED_OUT, withinDeadline } from "./deadline.js";
import { combineAbortSignals, TxAbortController, type TxAbortSignal } from "./tx-abort.js";
import { effectTagOf } from "./effect-tags.js";

export interface StoredEvent {
  goal_seq: number;
  type: string;
  id?: string;
  ts?: string;
  turn_id?: string;
  causation_id?: string | null;
  timer_key?: string;
  purpose?: string;
  ref?: string;
  generation?: number;
  idem_key?: string;
  level?: string;
  detector?: string;
  observed?: number;
  threshold?: number;
  reason?: string;
  summary?: string;
  side_effects?: unknown;
  task_id?: string;
  duplicate?: boolean;
  payload?: unknown;
}

export interface DueTimer {
  key: string;
  purpose: string;
  ref: string;
  generation: number;
}

export interface GoalHead {
  goal_id: string;
  cursor: number;
  last_seq: number;
  kill_requested: boolean;
  /** Thresholds copied from the Goal `limits_snapshot`. Omitted fields keep the guard defaults. */
  limits?: {
    guard_delivery_max?: number | undefined;
    guard_causation_depth_max?: number | undefined;
    guard_events_per_minute_max?: number | undefined;
  };
}

export interface AdvanceOptions {
  nowMs?: number | (() => number);
  renewFailedAtMs?: number | null | (() => number | undefined);
  leaseWritable?: () => boolean;
  lockSignal?: TxAbortSignal;
  /**
   * R40-03: the row-lock acquisition budget. It starts when `withGoalTx` is issued and ends when
   * the transaction callback runs; pagination, `noteDelivery` and the commit receipt are NOT part
   * of it. A timeout fences the epoch through `onLockTimeout`.
   */
  lockWaitMs?: number;
  onLockTimeout?: () => void;
  /** R40-03: per-page read wait. A page that never answers is fenced; a slow healthy batch is not. */
  readWaitMs?: number;
}

export interface EffectFoldContext {
  machine: AdvanceMachine;
  state: unknown;
  setState: (state: unknown) => void;
  setCursor: (cursor: number) => void;
  cursor: number;
  causationById: Map<string, string | null>;
  maxDepth: number;
  poisonSeq: number;
  triggerId: string | null;
  /** When set, `enqueue` persists `outbox.enqueued` without stepping it (partial batch commit). */
  partialBatch?: boolean;
}

export interface GoalTx {
  append(event: StoredEvent): unknown;
  enqueue?(
    command: string | { kind: string; task_id?: string; command_id?: string; outbox_id?: string; idem_key?: string; payload?: unknown },
  ): unknown | Promise<unknown>;
  killRequested?(): boolean | Promise<boolean>;
  writeProjection?(projection: unknown, source: string): unknown;
  writeCursor?(cursor: number): unknown;
  dueTimers?(): readonly DueTimer[] | Promise<readonly DueTimer[]>;
  markTimerFired?(key: string, generation?: number): void;
  cancelTimer?(key: string): void;
  startTimer?(timer: { key: string; purpose?: string; ref?: string; generation?: number; due_in_ms?: number }): void;
  deadLetter?(row: { goal_id: string; seq: number; detector: string }): void;
  readGoal?(): unknown | Promise<unknown>;
  /** R19-03: the consumer cursor as it is persisted right now, read under the Goal row lock. */
  getCursor?(consumer: string): unknown;
}

/** Persisted facts only (R29): what C4 reads from the command table and the event stream. */
export interface EmergencyWorkerTask {
  task_id: string;
  has_spawn_intent: boolean;
  workspace_ref?: string;
  /** The process handle `worker.started` recorded, when the Worker was started. */
  handle?: string | null | undefined;
  command_id?: string | undefined;
  outbox_id?: string | undefined;
}

export interface EmergencyFacts {
  open_worker_tasks: readonly EmergencyWorkerTask[];
  active_timer_keys: readonly string[];
}

export interface AdvanceStore {
  readEvents(goalId: string, fromSeq: number, limit: number, signal?: TxAbortSignal): StoredEvent[] | Promise<StoredEvent[]>;
  noteDelivery(goalId: string, seq: number): { count: number; consumed?: boolean } | undefined | Promise<{ count: number; consumed?: boolean } | undefined>;
  withGoalTx(
    goalId: string,
    run: (tx: GoalTx) => void | Promise<void> | unknown,
    signal?: TxAbortSignal,
  ): string | unknown | Promise<string | unknown>;
  log?(line: string): void;
  /** Read inside the emergency transaction; a frozen store answers with a promise. */
  readEmergencyFacts?(goalId: string): EmergencyFacts | Promise<EmergencyFacts>;
  withEmergencyTx?(goalId: string, run: (tx: GoalTx) => void | Promise<void>): void;
  cancelTimer?(key: string): void;
  dueTimers?(goalId: string): readonly DueTimer[];
  /** L3 observation of one event: causation depth, events in the last minute, delivery count. */
  observeLoop?(goalId: string, seq: number): SystemLoopObservation | Promise<SystemLoopObservation> | undefined;
  onCommitted?(
    goalId: string,
    events: readonly StoredEvent[],
    committed?: { state: unknown; cursor: number },
  ): void | Promise<void>;
  faults?: { hit(point: string): void };
  knownSecrets?: readonly string[];
}

export interface StepResult {
  state: unknown;
  effects: unknown[];
}

export interface AdvanceMachine {
  rehydrate(events: StoredEvent[]): unknown;
  step(state: unknown, event: StoredEvent): StepResult;
  emergencyStop?(facts: EmergencyFacts, reason: string, summary: string, causationId?: string): { events: Array<{ type: string }> };
  project?(state: unknown): unknown;
}

const PAGE = 500;
const BATCH = 200;
const CASCADE_LIMIT = 16;

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";
}

/** `min(30s, 1s × 2^(n−1)) × U(0.5, 1.5)`. `unitRandom` is in [0, 1]. */
export function backoffDelayMs(n: number, unitRandom: number): number {
  const base = Math.min(30_000, 1_000 * 2 ** (n - 1));
  return base * (0.5 + unitRandom);
}

/**
 * R21-01: the highest consumer cursor this host has committed for a Goal, keyed by the advance
 * store object. A local monotonic watermark only short-circuits a stale exceeded receipt this host
 * itself already consumed; the frozen GoalTx read under the row lock is the authority.
 */
const committedCursorWatermarks = new WeakMap<object, Map<string, number>>();

/**
 * R23-05: the watermark is keyed by the UNDERLYING frozen store, not by each advance adapter.
 * Several adapters of one store (the normal/kill tracks, a turn, an interleaved batch) share one
 * committed-cursor watermark, so a commit through any of them is visible to the fail-closed
 * re-checks of every other. Adapters stamp this symbol with the store they wrap.
 */
export const watermarkStoreKey = Symbol("c4.committedCursorWatermarkStore");

function watermarkStoreOf(store: object): object {
  const target = (store as Record<symbol, unknown>)[watermarkStoreKey];
  return typeof target === "object" && target !== null ? target : store;
}

function noteCommittedCursor(store: object, goalId: string, cursor: number): void {
  const key = watermarkStoreOf(store);
  let marks = committedCursorWatermarks.get(key);
  if (marks === undefined) {
    marks = new Map<string, number>();
    committedCursorWatermarks.set(key, marks);
  }
  marks.set(goalId, Math.max(marks.get(goalId) ?? 0, cursor));
}

function committedCursorOf(store: object, goalId: string): number {
  return committedCursorWatermarks.get(watermarkStoreOf(store))?.get(goalId) ?? 0;
}

function errorCode(error: unknown): string {
  if (typeof error !== "object" || error === null || !("code" in error)) return "";
  const code = (error as { code: unknown }).code;
  return typeof code === "string" ? code : "";
}

function idemKey(error: unknown): string {
  if (typeof error !== "object" || error === null || !("idem_key" in error)) return "";
  const key = (error as { idem_key: unknown }).idem_key;
  return typeof key === "string" ? key : "";
}

/**
 * Run `body` in a Goal transaction. The callback hands the store the body's own promise, so a
 * store that commits when the callback's result resolves never commits before the body is done
 * (C2 `withGoalTx(goal_id, lease, fn) → T`). A synchronous test double that ignores the callback's
 * result is still waited for through `started`.
 */
async function inGoalTx(
  store: Pick<AdvanceStore, "withGoalTx">,
  goalId: string,
  body: (tx: GoalTx) => void | Promise<void>,
  signal?: TxAbortSignal,
  lock?: { waitMs: number; onTimeout?: () => void },
): Promise<void> {
  let started: Promise<void> | undefined;
  if (lock === undefined) {
    const outcome = store.withGoalTx(goalId, (tx) => {
      started = Promise.resolve(body(tx));
      return started;
    }, signal);
    await Promise.resolve(outcome);
    if (started !== undefined) await started;
    return;
  }
  // R40-03: only the wait for the Goal row lock is bounded here. The timer stops the moment the
  // store runs the callback (the lock was acquired); reads, deliveries and the commit receipt keep
  // their own budgets. The underlying promise stays alive and is drained by the host's shutdown set.
  let lockTimedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new TxAbortController();
  const timeout = new Promise<never>((_, reject) => {
    timer = globalThis.setTimeout(() => {
      lockTimedOut = true;
      controller.abort();
      try {
        lock.onTimeout?.();
      } catch {
        // Fencing is best-effort; the race-reject and callback guard still stop this wait.
      }
      reject(Object.assign(new Error("lock wait timed out"), { code: "LockTimeout" }));
    }, lock.waitMs) as ReturnType<typeof setTimeout>;
    (timer as { unref?: () => void }).unref?.();
  });
  const combined = combineAbortSignals(signal, controller.signal);
  const invoked = Promise.resolve().then(() => store.withGoalTx(goalId, (tx) => {
    if (timer !== undefined) {
      globalThis.clearTimeout(timer);
      timer = undefined;
    }
    if (lockTimedOut) throw Object.assign(new Error("lock wait timed out"), { code: "LockTimeout" });
    started = Promise.resolve(body(tx));
    return started;
  }, combined.signal));
  void invoked.then(() => combined.dispose(), () => combined.dispose());
  let outcome: unknown;
  try {
    outcome = await Promise.race([invoked, timeout]);
  } finally {
    if (timer !== undefined) globalThis.clearTimeout(timer);
  }
  await Promise.resolve(outcome);
  if (started !== undefined) await started;
}

async function inEmergencyTx(
  emergency: (goalId: string, run: (tx: GoalTx) => void | Promise<void>) => unknown,
  goalId: string,
  body: (tx: GoalTx) => void | Promise<void>,
): Promise<void> {
  let started: Promise<void> | undefined;
  const outcome = emergency(goalId, (tx) => {
    started = Promise.resolve(body(tx));
    return started;
  });
  await Promise.resolve(outcome);
  if (started !== undefined) await started;
}

function batchReachedEnd(backlog: readonly StoredEvent[], head: GoalHead): boolean {
  if (backlog.length === 0) return head.cursor >= head.last_seq;
  const last = backlog[backlog.length - 1];
  return last !== undefined && last.goal_seq === head.last_seq;
}

function asStoredEvent(value: unknown): StoredEvent | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as { goal_seq?: unknown; type?: unknown };
  if (typeof record.goal_seq !== "number" || typeof record.type !== "string") return undefined;
  return record as StoredEvent;
}

interface PendingEmit {
  type: string;
  draft: Record<string, unknown>;
  /** The trigger event whose step produced this emit (its causation when the draft carries none). */
  causationId?: string | null;
}

function effectRecord(effect: unknown): Record<string, unknown> | undefined {
  if (typeof effect !== "object" || effect === null) return undefined;
  return effect as Record<string, unknown>;
}

function effectTag(record: Record<string, unknown>): string | undefined {
  return effectTagOf(record);
}

function commandText(command: string | { kind?: string; command?: string }): string {
  if (typeof command === "string") return command;
  if (typeof command.command === "string") return command.command;
  if (typeof command.kind === "string") return command.kind;
  return "";
}

function isStopWorker(command: string | { kind?: string; command?: string }): boolean {
  const text = commandText(command);
  return text === "stop_worker" || text.startsWith("stop_worker:");
}

function emitOf(record: Record<string, unknown>): PendingEmit | undefined {
  if (record.type === "emit") {
    if (typeof record.draft === "object" && record.draft !== null) {
      const draft = record.draft as Record<string, unknown>;
      const eventType = typeof draft.type === "string" ? draft.type : "emit";
      return { type: eventType, draft: { ...draft } };
    }
    return undefined;
  }
  if (typeof record.type === "string") {
    const draft = record.draft === undefined || typeof record.draft !== "object" || record.draft === null
      ? { type: record.type }
      : { ...(record.draft as Record<string, unknown>), type: record.type };
    return { type: record.type, draft };
  }
  if (typeof record.draft === "object" && record.draft !== null) {
    const draft = record.draft as Record<string, unknown>;
    if (typeof draft.type === "string") return { type: draft.type, draft: { ...draft } };
  }
  return undefined;
}

function enqueueReceiptOf(
  value: unknown,
): { outbox_id?: string; duplicate?: boolean; rearmed?: boolean; rearm_count?: number } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  const receipt: { outbox_id?: string; duplicate?: boolean; rearmed?: boolean; rearm_count?: number } = {};
  if (typeof record.outbox_id === "string") receipt.outbox_id = record.outbox_id;
  if (record.duplicate === true) receipt.duplicate = true;
  if (record.rearmed === true) receipt.rearmed = true;
  if (typeof record.rearm_count === "number") receipt.rearm_count = record.rearm_count;
  return receipt;
}

function commandRecord(command: unknown): Record<string, unknown> {
  if (typeof command === "string") return { kind: command, idem_key: command };
  if (typeof command === "object" && command !== null) return command as Record<string, unknown>;
  return {};
}

/**
 * Idempotency key of the `outbox.enqueued` for a (re)armed command (R17-06). The frozen C2 receipt
 * carries only `{outbox_id, duplicate, rearmed}` — no `rearm_count`. A legal re-activation is then
 * distinguished by the trigger that caused it: replaying one trigger keeps the same key (dedupe),
 * while a different trigger earns a fresh key instead of an `IdempotencyConflict` (C2-CMD-08).
 */
function rearmEventIdem(idemKey: string, parsed: { rearmed?: boolean; rearm_count?: number }, fallback: string | number): string {
  if (parsed.rearmed !== true) return `outbox.enqueued:${idemKey}`;
  const label = parsed.rearm_count !== undefined ? String(parsed.rearm_count) : `rearm:${fallback}`;
  return `outbox.enqueued:${idemKey}:${label}`;
}

export async function foldOutboxEnqueuedEvent(
  receipt: unknown,
  command: unknown,
  triggerId: string | null,
  tx: GoalTx,
  machine: AdvanceMachine,
  state: unknown,
  causationById: Map<string, string | null>,
  maxDepth: number,
  poisonSeq: number,
  expectedCursor?: number,
): Promise<{ state: unknown; cursor?: number }> {
  const parsed = enqueueReceiptOf(receipt);
  if (parsed === undefined || typeof parsed.outbox_id !== "string") return { state };
  if (parsed.duplicate === true && parsed.rearmed !== true) return { state };
  const cmd = commandRecord(command);
  const kind = typeof cmd.kind === "string" ? cmd.kind : "start_worker";
  const taskId = typeof cmd.task_id === "string" ? cmd.task_id : null;
  const idemKey = typeof cmd.idem_key === "string" ? cmd.idem_key : `${kind}:${taskId ?? "none"}`;
  const eventIdem = rearmEventIdem(idemKey, parsed, triggerId ?? expectedCursor ?? poisonSeq);
  const payload = {
    outbox_id: parsed.outbox_id,
    kind,
    task_id: taskId,
    idem_key: idemKey,
  };
  const flat = {
    goal_seq: 0,
    type: "outbox.enqueued",
    v: 1,
    actor: "host",
    idem_key: eventIdem,
    causation_id: triggerId,
    task_id: taskId,
    payload,
  };
  assertDraftCausationDepth(causationById, flat, maxDepth, poisonSeq);
  const stored = asStoredEvent(await Promise.resolve(tx.append(flat as StoredEvent)));
  if (stored === undefined || stored.duplicate === true) return { state, ...(stored !== undefined ? { cursor: stored.goal_seq } : {}) };
  const cursorBasis = expectedCursor ?? poisonSeq - 1;
  if (acceptStored(stored, cursorBasis) === "replay") return { state, cursor: stored.goal_seq };
  recordCausation(causationById, stored);
  const stepped = machine.step(state, stored);
  return { state: stepped.state, cursor: stored.goal_seq };
}

function enqueueOf(record: Record<string, unknown>): string | { kind: string; task_id?: string; payload?: unknown; idem_key?: string; command_id?: string; outbox_id?: string } | undefined {
  if (typeof record.command === "string") return record.command;
  if (typeof record.command === "object" && record.command !== null) {
    return record.command as { kind: string; command_id?: string; outbox_id?: string };
  }
  if (typeof record.task_id !== "string" || typeof record.idem_key !== "string") return undefined;
  // Domain effects use `type: "enqueue"` plus `kind: "run_review" | "stop_worker" | "start_worker"`.
  // `kind` is the command only when it is one of those three; an effect-tag `kind: "enqueue"` stays on command_kind.
  const kind = typeof record.command_kind === "string"
    ? record.command_kind
    : typeof record.kind === "string" && (record.kind === "start_worker" || record.kind === "stop_worker" || record.kind === "run_review")
      ? record.kind
      : "start_worker";
  const command: { kind: string; task_id: string; payload?: unknown; idem_key: string } = {
    kind,
    task_id: record.task_id,
    idem_key: record.idem_key,
  };
  if (record.payload !== undefined) command.payload = record.payload;
  return command;
}

/** Apply one C3 effect. Every write it makes is awaited, so a failure rolls the transaction back whole. */
async function collectEffect(
  effect: unknown,
  killed: boolean,
  tx: GoalTx,
  store: AdvanceStore,
  pending: PendingEmit[],
  fold?: EffectFoldContext,
): Promise<void> {
  const record = effectRecord(effect);
  const tag = record === undefined ? undefined : effectTag(record);
  if (record === undefined || tag === undefined) {
    throw Object.assign(new Error("unrecognized effect"), { code: "UnrecognizedEffect" });
  }
  if (tag === "need_decision") {
    const phase = typeof record.phase === "string" ? record.phase : "";
    store.log?.(`effect.need_decision ${phase}`);
    return;
  }
  if (tag === "emit") {
    const emit = emitOf(record);
    if (!emit) throw Object.assign(new Error("unrecognized effect"), { code: "UnrecognizedEffect" });
    pending.push({ type: emit.type, draft: emit.draft, causationId: fold?.triggerId ?? null });
    return;
  }
  if (tag === "schedule_timer") {
    if (typeof record.key !== "string") throw Object.assign(new Error("unrecognized effect"), { code: "UnrecognizedEffect" });
    if (typeof tx.startTimer !== "function") throw Object.assign(new Error("tx port startTimer"), { code: "TxPortRequired" });
    await Promise.resolve(tx.startTimer({
      key: record.key,
      ...(typeof record.purpose === "string" ? { purpose: record.purpose } : {}),
      ...(typeof record.ref === "string" ? { ref: record.ref } : {}),
      ...(typeof record.generation === "number" ? { generation: record.generation } : {}),
      ...(typeof record.due_in_ms === "number" ? { due_in_ms: record.due_in_ms } : {}),
    }));
    return;
  }
  if (tag === "cancel_timer") {
    if (typeof record.key !== "string") throw Object.assign(new Error("unrecognized effect"), { code: "UnrecognizedEffect" });
    if (typeof tx.cancelTimer !== "function") throw Object.assign(new Error("tx port cancelTimer"), { code: "TxPortRequired" });
    await Promise.resolve(tx.cancelTimer(record.key));
    return;
  }
  const command = enqueueOf(record);
  if (command === undefined) throw Object.assign(new Error("unrecognized effect"), { code: "UnrecognizedEffect" });
  if (killed && !isStopWorker(command)) {
    store.log?.("effect.dropped_after_kill");
    return;
  }
  if (typeof tx.enqueue !== "function") throw Object.assign(new Error("tx port enqueue"), { code: "TxPortRequired" });
  const receipt = await Promise.resolve(tx.enqueue(command));
  if (fold !== undefined) {
    if (fold.partialBatch === true) {
      const parsed = enqueueReceiptOf(receipt);
      if (parsed !== undefined && typeof parsed.outbox_id === "string" && !(parsed.duplicate === true && parsed.rearmed !== true)) {
        const cmd = commandRecord(command);
        const kind = typeof cmd.kind === "string" ? cmd.kind : "start_worker";
        const task = typeof cmd.task_id === "string" ? cmd.task_id : null;
        const idemKey = typeof cmd.idem_key === "string" ? cmd.idem_key : `${kind}:${task ?? "none"}`;
        const eventIdem = rearmEventIdem(idemKey, parsed, fold.triggerId ?? fold.cursor);
        const flat = {
          goal_seq: 0,
          type: "outbox.enqueued",
          v: 1,
          actor: "host",
          idem_key: eventIdem,
          causation_id: fold.triggerId,
          task_id: task,
          payload: {
            outbox_id: parsed.outbox_id,
            kind,
            task_id: task,
            idem_key: idemKey,
          },
        };
        assertDraftCausationDepth(fold.causationById, flat, fold.maxDepth, fold.poisonSeq);
        const stored = asStoredEvent(await Promise.resolve(tx.append(flat as StoredEvent)));
        if (stored !== undefined && stored.duplicate !== true) {
          recordCausation(fold.causationById, stored);
        }
      }
      return;
    }
    const folded = await foldOutboxEnqueuedEvent(
      receipt,
      command,
      fold.triggerId,
      tx,
      fold.machine,
      fold.state,
      fold.causationById,
      fold.maxDepth,
      fold.poisonSeq,
      fold.partialBatch ? undefined : fold.cursor,
    );
    fold.setState(folded.state);
    if (folded.cursor !== undefined) fold.setCursor(folded.cursor);
  }
}

function isTerminal(state: unknown, machine?: AdvanceMachine): boolean {
  if (typeof state === "object" && state !== null) {
    const record = state as { terminal?: unknown; phase?: unknown };
    if (record.terminal === true) return true;
    if (record.phase === "finished" || record.phase === "stopped") return true;
  }
  if (machine !== undefined && typeof machine.project === "function") {
    const projected = machine.project(state);
  if (projected === "finished" || projected === "stopped") return true;
    if (typeof projected === "object" && projected !== null) {
      const row = projected as { state?: unknown };
      if (row.state === "finished" || row.state === "stopped") return true;
    }
  }
  return false;
}

export function seedCausationMap(events: readonly StoredEvent[]): Map<string, string | null> {
  const map = new Map<string, string | null>();
  for (const event of events) {
    if (typeof event.id === "string") map.set(event.id, event.causation_id ?? null);
  }
  return map;
}

function payloadOf(event: StoredEvent): Record<string, unknown> {
  const body = event.payload;
  return typeof body === "object" && body !== null && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
}

/** Persisted trigger event id for a due timer (C1-CON-03 / C4-TMR-01). */
export function causationIdForTimer(events: readonly StoredEvent[], timer: DueTimer): string | null {
  const key = timer.key;
  const sorted = [...events].sort((left, right) => left.goal_seq - right.goal_seq);
  const lastId = sorted.length > 0 ? sorted[sorted.length - 1]?.id ?? null : null;
  if (key === "goal:wallclock") {
    const received = sorted.find((row) => row.type === "goal.received");
    return typeof received?.id === "string" ? received.id : lastId;
  }
  if (key.startsWith("turn:")) {
    const turnId = key.slice("turn:".length);
    const started = sorted.find((row) => row.type === "agent.turn.started" && payloadOf(row)["turn_id"] === turnId);
    return typeof started?.id === "string" ? started.id : lastId;
  }
  if (key.startsWith("worker:")) {
    const taskId = key.slice("worker:".length);
    const started = sorted.find((row) => row.type === "worker.started" && payloadOf(row)["task_id"] === taskId);
    if (typeof started?.id === "string") return started.id;
    const created = sorted.find((row) => row.type === "task.created" && payloadOf(row)["task_id"] === taskId);
    return typeof created?.id === "string" ? created.id : lastId;
  }
  if (key.startsWith("review:")) {
    const taskId = key.slice("review:".length);
    const created = sorted.find((row) => row.type === "task.created" && payloadOf(row)["task_id"] === taskId);
    return typeof created?.id === "string" ? created.id : lastId;
  }
  return lastId;
}

function recordCausation(map: Map<string, string | null>, stored: StoredEvent): void {
  if (typeof stored.id === "string") map.set(stored.id, stored.causation_id ?? null);
}

function causationDepthOfDraft(map: Map<string, string | null>, draft: Record<string, unknown>): number {
  const cause = draft["causation_id"];
  if (cause === null || cause === undefined) return 0;
  if (typeof cause !== "string") return 0;
  let depth = 1;
  let current: string | null | undefined = map.get(cause) ?? null;
  const seen = new Set<string>([cause]);
  while (current !== null && current !== undefined) {
    if (seen.has(current)) break;
    seen.add(current);
    depth += 1;
    const parent = map.get(current);
    if (parent === undefined) break;
    current = parent;
  }
  return depth;
}

export function assertDraftCausationDepth(
  map: Map<string, string | null>,
  draft: Record<string, unknown>,
  maxDepth: number,
  poisonSeq: number,
): void {
  const depth = causationDepthOfDraft(map, draft);
  if (depth > maxDepth) {
    throw Object.assign(new Error("system loop"), {
      code: "SystemLoop",
      detector: "causation_depth",
      observed: depth,
      threshold: maxDepth,
      seq: poisonSeq,
    });
  }
}

async function cascadeFrom(
  pending: PendingEmit[],
  from: number,
  machine: AdvanceMachine,
  tx: GoalTx,
  store: AdvanceStore,
  killed: boolean,
  cursor: number,
  current: unknown,
  steppedEvents: StoredEvent[],
  depth: number,
  causationById: Map<string, string | null>,
  maxDepth: number,
  poisonSeq: number,
): Promise<{ cursor: number; current: unknown; depth: number }> {
  let nextCursor = cursor;
  let nextState = current;
  let nextDepth = depth;
  while (pending.length > from) {
    if (nextDepth >= CASCADE_LIMIT) throw Object.assign(new Error("cascade limit"), { code: "CascadeLimit" });
    const effect = pending.splice(from, 1)[0];
    if (!effect) break;
  const flat = { goal_seq: 0, ...effect.draft, type: effect.type };
  assertDraftCausationDepth(causationById, flat, maxDepth, poisonSeq);
    const stored = asStoredEvent(await Promise.resolve(tx.append(flat)));
    if (stored?.duplicate === true && stored.type !== effect.type) {
      throw Object.assign(new Error("idempotency conflict"), { code: "IdempotencyConflict", idem_key: stored.idem_key ?? "" });
    }
    if (acceptStored(stored, nextCursor) === "replay") continue;
    recordCausation(causationById, stored!);
    const stepped = machine.step(nextState, stored!);
    nextState = stepped.state;
    nextCursor = stored!.goal_seq;
    steppedEvents.push(stored!);
    nextDepth += 1;
    for (const next of stepped.effects) {
      await collectEffect(next, killed, tx, store, pending, {
        machine,
        state: nextState,
        setState: (value) => {
          nextState = value;
        },
        setCursor: (value) => {
          nextCursor = value;
        },
        cursor: nextCursor,
        causationById,
        maxDepth,
        poisonSeq,
        triggerId: typeof stored!.id === "string" ? stored!.id : null,
        partialBatch: false,
      });
    }
  }
  return { cursor: nextCursor, current: nextState, depth: nextDepth };
}

/**
 * Append drafts C4 itself authored inside an already open Goal transaction: each draft is appended,
 * stepped exactly once and its effects cascaded, and the fold is returned. The caller writes the
 * projection and the cursor (C4-SCH-04: both equal the fold at the cursor). Used for the runaway
 * guard record (C4-GRD-03) and for the turn's own events (C4-TURN-02/03).
 */
export async function appendCascaded(
  tx: GoalTx,
  machine: AdvanceMachine,
  state: unknown,
  cursor: number,
  drafts: readonly StoredEvent[],
  killed: boolean,
  store: AdvanceStore,
  depth = 0,
  causationById: Map<string, string | null> = new Map(),
  maxDepth: number = GUARD_CAUSATION_DEPTH_MAX,
  poisonSeq = cursor + 1,
): Promise<{ cursor: number; state: unknown }> {
  let nextCursor = cursor;
  let nextState = state;
  let nextDepth = depth;
  for (const draft of drafts) {
    if (nextDepth >= CASCADE_LIMIT) throw Object.assign(new Error("cascade limit"), { code: "CascadeLimit" });
    const flat = { ...draft, goal_seq: 0 };
    assertDraftCausationDepth(causationById, flat as Record<string, unknown>, maxDepth, poisonSeq);
    const stored = asStoredEvent(await Promise.resolve(tx.append(flat)));
    if (stored === undefined) throw Object.assign(new Error("cursor gap"), { code: "CursorGap" });
    if (stored.duplicate === true) {
      // Already in the stream and already folded: nothing to step again.
      continue;
    }
    if (stored.goal_seq !== nextCursor + 1) throw Object.assign(new Error("cursor gap"), { code: "CursorGap" });
    recordCausation(causationById, stored);
    const stepped = machine.step(nextState, stored);
    nextState = stepped.state;
    nextCursor = stored.goal_seq;
    nextDepth += 1;
    const pending: PendingEmit[] = [];
    const foldCtx: EffectFoldContext = {
      machine,
      state: nextState,
      setState: (value: unknown) => {
        nextState = value;
      },
      setCursor: (value: number) => {
        nextCursor = value;
        foldCtx.cursor = value;
      },
      cursor: nextCursor,
      causationById,
      maxDepth,
      poisonSeq,
      triggerId: typeof stored.id === "string" ? stored.id : null,
      partialBatch: false,
    };
    const enqueueEffects: unknown[] = [];
    for (const effect of stepped.effects) {
      const record = effectRecord(effect);
      const tag = record === undefined ? undefined : effectTag(record);
      if (tag === "enqueue") enqueueEffects.push(effect);
      else await collectEffect(effect, killed, tx, store, pending, foldCtx);
    }
    const drained = await cascadeFrom(
      pending,
      0,
      machine,
      tx,
      store,
      killed,
      nextCursor,
      nextState,
      [],
      nextDepth,
      causationById,
      maxDepth,
      poisonSeq,
    );
    nextCursor = drained.cursor;
    nextState = drained.current;
    nextDepth = drained.depth;
    for (const effect of enqueueEffects) {
      await collectEffect(effect, killed, tx, store, pending, {
        ...foldCtx,
        state: nextState,
        setState: (value: unknown) => {
          nextState = value;
        },
        setCursor: (value: number) => {
          nextCursor = value;
        },
      });
    }
  }
  return { cursor: nextCursor, state: nextState };
}

async function fireDueTimers(
  head: GoalHead,
  store: AdvanceStore,
  machine: AdvanceMachine,
  tx: GoalTx,
  killed: boolean,
  pending: PendingEmit[],
  cursor: number,
  current: unknown,
  steppedEvents: StoredEvent[],
  causationById: Map<string, string | null>,
  maxDepth: number,
  poisonSeq: number,
  streamEvents: readonly StoredEvent[],
): Promise<{ cursor: number; current: unknown; depth: number }> {
  const fromTx = typeof tx.dueTimers === "function" ? await Promise.resolve(tx.dueTimers()) : undefined;
  const due = [...(fromTx ?? store.dueTimers?.(head.goal_id) ?? [])].sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
  let nextCursor = cursor;
  let nextState = current;
  let depth = 0;
  for (const timer of due) {
    if (isTerminal(nextState, machine)) {
      if (typeof tx.cancelTimer !== "function") throw Object.assign(new Error("tx port cancelTimer"), { code: "TxPortRequired" });
      await Promise.resolve(tx.cancelTimer(timer.key));
      continue;
    }
    if (typeof tx.markTimerFired !== "function") {
      throw Object.assign(new Error("tx port markTimerFired"), { code: "TxPortRequired" });
    }
    await Promise.resolve(tx.markTimerFired(timer.key, timer.generation));
    const timerDraft = {
      goal_seq: 0,
      type: "timer.fired",
      timer_key: timer.key,
      purpose: timer.purpose,
      ref: timer.ref,
      generation: timer.generation,
      ...(causationIdForTimer(streamEvents, timer) !== null
        ? { causation_id: causationIdForTimer(streamEvents, timer) }
        : {}),
      idem_key: `timer:${timer.key}:${timer.generation}:timer.fired`,
    };
    assertDraftCausationDepth(causationById, timerDraft, maxDepth, poisonSeq);
    const stored = asStoredEvent(await Promise.resolve(tx.append(timerDraft)));
    if (stored === undefined) throw Object.assign(new Error("cursor gap"), { code: "CursorGap" });
    if (acceptStored(stored, nextCursor) === "replay") continue;
    const stepped = machine.step(nextState, stored);
    nextState = stepped.state;
    nextCursor = stored.goal_seq;
    steppedEvents.push(stored);
    recordCausation(causationById, stored);
    const foldCtx: EffectFoldContext = {
      machine,
      state: nextState,
      setState: (value: unknown) => {
        nextState = value;
      },
      setCursor: (value: number) => {
        nextCursor = value;
        foldCtx.cursor = value;
      },
      cursor: nextCursor,
      causationById,
      maxDepth,
      poisonSeq,
      triggerId: typeof stored.id === "string" ? stored.id : null,
      partialBatch: false,
    };
    const mark = pending.length;
    for (const effect of stepped.effects) {
      const record = effectRecord(effect);
      const tag = record === undefined ? undefined : effectTag(record);
      if (tag === "enqueue") {
        await collectEffect(effect, killed, tx, store, pending, foldCtx);
      } else {
        await collectEffect(effect, killed, tx, store, pending);
      }
    }
    const drained = await cascadeFrom(
      pending,
      mark,
      machine,
      tx,
      store,
      killed,
      nextCursor,
      nextState,
      steppedEvents,
      depth,
      causationById,
      maxDepth,
      poisonSeq,
    );
    nextCursor = drained.cursor;
    nextState = drained.current;
    depth = drained.depth;
  }
  return { cursor: nextCursor, current: nextState, depth };
}

function acceptStored(stored: StoredEvent | undefined, cursor: number): "step" | "replay" {
  if (!stored) throw Object.assign(new Error("cursor gap"), { code: "CursorGap" });
  if (stored.duplicate === true) return "replay";
  if (stored.goal_seq !== cursor + 1) throw Object.assign(new Error("cursor gap"), { code: "CursorGap" });
  return "step";
}

function contiguousPrefix(events: readonly StoredEvent[], startSeq: number): StoredEvent[] {
  const prefix: StoredEvent[] = [];
  let expected = startSeq;
  for (const event of events) {
    if (event.goal_seq !== expected) break;
    prefix.push(event);
    expected += 1;
  }
  return prefix;
}

async function readThrough(
  store: AdvanceStore,
  goalId: string,
  fromSeq: number,
  throughSeq: number,
  maxEvents: number,
  signal?: TxAbortSignal,
  wait?: { ms: number; onTimeout?: () => void },
): Promise<StoredEvent[]> {
  if (fromSeq > throughSeq || maxEvents <= 0) return [];
  // R23-01: the kill deadline aborts this signal; a paged read that wakes after the abort must
  // throw before it folds or commits anything, never advance a fenced epoch.
  const assertLive = (): void => {
    if (signal?.aborted === true) throw Object.assign(new Error("aborted"), { code: "Aborted" });
  };
  const events: StoredEvent[] = [];
  let from = fromSeq;
  while (from <= throughSeq && events.length < maxEvents) {
    assertLive();
    const limit = Math.min(PAGE, maxEvents - events.length);
    const pending = Promise.resolve(store.readEvents(goalId, from, limit, signal));
    // R40-03: the read wait is per page. A healthy multi-page batch may take longer than the lock
    // budget in total without being mistaken for a lock timeout; a page that never answers is fenced.
    const raw = wait === undefined ? await pending : await withinDeadline(wait.ms, pending);
    if (raw === TIMED_OUT) {
      try {
        wait?.onTimeout?.();
      } catch {
        // Fencing is best-effort; the local timeout still ends this read.
      }
      throw Object.assign(new Error("read wait timed out"), { code: "LockTimeout" });
    }
    const page = raw.filter((event) => event.goal_seq >= from && event.goal_seq <= throughSeq);
    assertLive();
    if (page.length === 0) break;
    events.push(...page);
    const last = page[page.length - 1];
    if (!last || last.goal_seq < from) break;
    from = last.goal_seq + 1;
  }
  return events;
}

function resolveNowMs(options: AdvanceOptions | undefined): number | undefined {
  const raw = options?.nowMs;
  if (typeof raw === "function") return raw();
  if (typeof raw === "number") return raw;
  return undefined;
}

function resolveRenewFailedAt(options: AdvanceOptions | undefined): number | undefined {
  const raw = options?.renewFailedAtMs;
  if (typeof raw === "function") return raw();
  if (typeof raw === "number") return raw;
  return undefined;
}

function leaseBlocksWrite(options: AdvanceOptions | undefined): boolean {
  const failedAt = resolveRenewFailedAt(options);
  const now = resolveNowMs(options);
  if (failedAt === undefined || now === undefined) return false;
  return now - failedAt > 1_000;
}

function assertLeaseWritable(options: AdvanceOptions | undefined): void {
  if (options?.leaseWritable !== undefined) {
    if (!options.leaseWritable()) {
      throw Object.assign(new Error("lease lost"), { code: "LeaseLost" });
    }
    return;
  }
  if (leaseBlocksWrite(options)) {
    throw Object.assign(new Error("lease lost"), { code: "LeaseLost" });
  }
}

type DeliveryScan =
  | { status: "ok" }
  | { status: "missing" }
  /**
   * R19-03: the consumer cursor already passed an event of the batch (C2 answers `consumed: true`).
   * The batch was prepared from a cursor another advance has moved since: a stale batch.
   */
  | { status: "stale" }
  | { status: "breach"; detector: string; observed: number; threshold: number; seq: number };
export type { DeliveryScan };

function goalLimits(head: GoalHead): Pick<SystemLoopObservation, "causationDepthMax" | "eventsPerMinuteMax" | "deliveryMax"> {
  const limits = head.limits;
  const filled: Pick<SystemLoopObservation, "causationDepthMax" | "eventsPerMinuteMax" | "deliveryMax"> = {};
  if (limits?.guard_causation_depth_max !== undefined) filled.causationDepthMax = limits.guard_causation_depth_max;
  if (limits?.guard_events_per_minute_max !== undefined) filled.eventsPerMinuteMax = limits.guard_events_per_minute_max;
  if (limits?.guard_delivery_max !== undefined) filled.deliveryMax = limits.guard_delivery_max;
  return filled;
}

function deliveryMaxOf(head: GoalHead): number {
  return head.limits?.guard_delivery_max ?? GUARD_DELIVERY_MAX;
}

async function loopBreach(head: GoalHead, store: AdvanceStore, seq: number, deliveryCount: number): Promise<SystemLoopHit | undefined> {
  const observation = await Promise.resolve(store.observeLoop?.(head.goal_id, seq));
  if (!observation) return undefined;
  return systemLoopBreach({ ...observation, deliveryCount, ...goalLimits(head) });
}

/** R30: note the delivery of each event of `backlog` before any of them is stepped; the `guard_delivery_max + 1`-th is a breach. */
export async function scanDeliveries(head: GoalHead, store: AdvanceStore, backlog: readonly StoredEvent[]): Promise<DeliveryScan> {
  const deliveryMax = deliveryMaxOf(head);
  for (const event of backlog) {
    const noted = await Promise.resolve(store.noteDelivery(head.goal_id, event.goal_seq));
    if (!noted) return { status: "missing" };
    // R19-03: the store no longer counts a delivery the cursor already passed. Such an event was
    // consumed by another advance of this Goal: the batch is stale and none of it is processed.
    if (noted.consumed === true) return { status: "stale" };
    if (noted.count > deliveryMax) {
      return {
        status: "breach",
        detector: "delivery_count",
        observed: noted.count,
        threshold: deliveryMax,
        seq: event.goal_seq,
      };
    }
    const hit = await loopBreach(head, store, event.goal_seq, noted.count);
    if (hit) return { status: "breach", detector: hit.detector, observed: hit.observed, threshold: hit.threshold, seq: event.goal_seq };
  }
  return { status: "ok" };
}

async function commitBatch(
  head: GoalHead,
  store: AdvanceStore,
  machine: AdvanceMachine,
  backlog: readonly StoredEvent[],
  state: unknown,
  causationSeed: readonly StoredEvent[],
  options?: AdvanceOptions,
): Promise<{ cursor: number; state: unknown }> {
  let cursor = head.cursor;
  let current = state;
  const steppedEvents: StoredEvent[] = [];
  const maxDepth = head.limits?.guard_causation_depth_max ?? GUARD_CAUSATION_DEPTH_MAX;
  await inGoalTx(store, head.goal_id, async (tx) => {
    assertLeaseWritable(options);
    // R19-03: this batch was prepared from the cursor read before the lock. The normal slot and the
    // kill slot of one host share an epoch and may both prepare a batch from the same cursor, and
    // nothing else would stop the later one: C2 dedupes a keyed append and lets an equal cursor
    // write through (C2-TX-02), so it would step the committed range again and repeat its unkeyed
    // side effects. The persisted cursor is read again under the Goal row lock; one that differs
    // from the batch's start cursor abandons the batch before anything is stepped or written.
    if (typeof tx.getCursor === "function") {
      const persisted = await Promise.resolve(tx.getCursor("scheduler"));
      if (typeof persisted === "number" && Number.isFinite(persisted) && persisted !== head.cursor) {
        throw Object.assign(new Error("cursor moved"), { code: "CursorMoved", cursor: persisted });
      }
    }
    let lockedLastSeq = head.last_seq;
  if (typeof tx.readGoal === "function") {
    const locked = await Promise.resolve(tx.readGoal());
    if (typeof locked === "object" && locked !== null && typeof (locked as { last_seq?: unknown }).last_seq === "number") {
      lockedLastSeq = (locked as { last_seq: number }).last_seq;
    }
  }
  const batchEndSeq = backlog.length > 0 ? backlog[backlog.length - 1]!.goal_seq : head.cursor;
  const tailSuffix = lockedLastSeq > head.last_seq && lockedLastSeq > batchEndSeq;
    const causationById = seedCausationMap(causationSeed);
    const pending: PendingEmit[] = [];
    let backlogKilled = (await Promise.resolve(tx.killRequested?.())) ?? head.kill_requested;
    const orderedEffects: { effect: unknown; foldCtx: EffectFoldContext }[] = [];
    for (const event of backlog) {
      backlogKilled = backlogKilled || event.type === "operator.kill";
      const stepped = machine.step(current, event);
      current = stepped.state;
      cursor = event.goal_seq;
      steppedEvents.push(event);
      const foldCtx: EffectFoldContext = {
        machine,
        state: current,
        setState: (value: unknown) => {
          current = value;
        },
        setCursor: (value: number) => {
          cursor = value;
          foldCtx.cursor = value;
        },
        cursor,
        causationById,
        maxDepth,
        poisonSeq: head.cursor + 1,
        triggerId: typeof event.id === "string" ? event.id : null,
        partialBatch: tailSuffix || !batchReachedEnd(backlog, head),
      };
      const enqueueEffects: unknown[] = [];
      for (const effect of stepped.effects) {
        const record = effectRecord(effect);
        const tag = record === undefined ? undefined : effectTag(record);
        if (tag === "enqueue") enqueueEffects.push(effect);
        else orderedEffects.push({ effect, foldCtx: { ...foldCtx, state: current, setState: foldCtx.setState, setCursor: foldCtx.setCursor } });
      }
      for (const effect of enqueueEffects) {
        orderedEffects.push({ effect, foldCtx: { ...foldCtx, state: current, setState: foldCtx.setState, setCursor: foldCtx.setCursor } });
      }
    }
    const atEnd = !tailSuffix && batchReachedEnd(backlog, head);
    const enqueueLater: typeof orderedEffects = [];
    for (const item of orderedEffects) {
      const record = effectRecord(item.effect);
      const tag = record === undefined ? undefined : effectTag(record);
      if (tag === "enqueue") {
        enqueueLater.push(item);
        continue;
      }
      const foldCtx = {
        ...item.foldCtx,
        state: current,
        setState: (value: unknown) => {
          current = value;
        },
        setCursor: (value: number) => {
          cursor = value;
        },
        partialBatch: !atEnd,
      };
      await collectEffect(item.effect, backlogKilled, tx, store, pending, foldCtx);
    }
    const killed = backlogKilled;
    const writeNormal = async (projectedOverride?: unknown) => {
      assertLeaseWritable(options);
      if (typeof machine.project !== "function") throw Object.assign(new Error("projection required"), { code: "ProjectionRequired" });
      const projected = projectedOverride !== undefined ? projectedOverride : machine.project(current);
      if (projected === undefined) throw Object.assign(new Error("projection required"), { code: "ProjectionRequired" });
      if (typeof tx.writeProjection !== "function" || typeof tx.writeCursor !== "function") {
        throw Object.assign(new Error("cursor port required"), { code: "CursorPortRequired" });
      }
      await Promise.resolve(tx.writeProjection(projected, "normal"));
      await Promise.resolve(tx.writeCursor(cursor));
    };
    if (tailSuffix || !batchReachedEnd(backlog, head)) {
      // R18-01: a checkpoint batch commits the SAME prefix it stepped — every emit (including the
      // terminal one) plus the true projection at the batch-end cursor. C2-PORT-04 pairs a terminal
      // projection with its terminal event in the same transaction and C4-SCH-04 requires
      // projection = fold(events[1..cursor]); deferring the terminal emit while the fold is already
      // terminal would persist a projection that disagrees with the cursor. Appended events are not
      // stepped here (C4-SCH-03: only a batch that reached the last existing event steps its appends);
      // the live host's catch-up loop folds them in the next batch of the same advance.
      for (const effect of pending) {
        const flat: Record<string, unknown> = { goal_seq: 0, ...effect.draft, type: effect.type };
        if (effect.type === "goal.stopped" || effect.type === "goal.finished") {
          if (flat["causation_id"] === undefined) flat["causation_id"] = effect.causationId ?? null;
          if (typeof flat["idem_key"] !== "string") flat["idem_key"] = `${effect.type}:${effect.causationId ?? head.goal_id}`;
        }
        assertDraftCausationDepth(causationById, flat, maxDepth, cursor);
        const stored = asStoredEvent(await Promise.resolve(tx.append(flat as unknown as StoredEvent)));
        if (stored !== undefined && stored.duplicate !== true) recordCausation(causationById, stored);
      }
      for (const item of enqueueLater) {
        const foldCtx: EffectFoldContext = {
          ...item.foldCtx,
          state: current,
          cursor,
          setState: (value: unknown) => {
            current = value;
          },
          setCursor: (value: number) => {
            cursor = value;
            foldCtx.cursor = value;
          },
          partialBatch: true,
        };
        await collectEffect(item.effect, backlogKilled, tx, store, pending, foldCtx);
      }
      await writeNormal();
      store.faults?.hit("sched.before_tx_commit");
      return;
    }
    const fired = await fireDueTimers(
      head,
      store,
      machine,
      tx,
      killed,
      pending,
      cursor,
      current,
      steppedEvents,
      causationById,
      maxDepth,
      head.cursor + 1,
      [...causationSeed, ...steppedEvents],
    );
    cursor = fired.cursor;
    current = fired.current;
    const beforeCascade = await loopBreach(head, store, cursor, 0);
    if (beforeCascade) {
      throw Object.assign(new Error("system loop"), {
        code: "SystemLoop",
        detector: beforeCascade.detector,
        observed: beforeCascade.observed,
        threshold: beforeCascade.threshold,
        seq: cursor,
      });
    }
    const drained = await cascadeFrom(
      pending,
      0,
      machine,
      tx,
      store,
      killed,
      cursor,
      current,
      steppedEvents,
      fired.depth,
      causationById,
      maxDepth,
      head.cursor + 1,
    );
    cursor = drained.cursor;
    current = drained.current;
    for (const item of enqueueLater) {
      const foldCtx: EffectFoldContext = {
        ...item.foldCtx,
        state: current,
        cursor,
        setState: (value: unknown) => {
          current = value;
        },
        setCursor: (value: number) => {
          cursor = value;
          foldCtx.cursor = value;
        },
        partialBatch: false,
      };
      await collectEffect(item.effect, killed, tx, store, pending, foldCtx);
    }
    if (pending.length > 0) {
      const postEnqueue = await cascadeFrom(
        pending,
        0,
        machine,
        tx,
        store,
        killed,
        cursor,
        current,
        steppedEvents,
        drained.depth,
        causationById,
        maxDepth,
        head.cursor + 1,
      );
      cursor = postEnqueue.cursor;
      current = postEnqueue.current;
    }
    // R18-01: the terminal emit is committed by the same batch that steps its trigger (the partial
    // branch above persists it; a full batch cascades it). There is no read-only re-fold of the
    // committed prefix here — the projection is simply fold(events[1..cursor]) (C4-SCH-04).
    await writeNormal();
    store.faults?.hit("sched.before_tx_commit");
  }, options?.lockSignal, options?.lockWaitMs === undefined
    ? undefined
    : { waitMs: options.lockWaitMs, ...(options.onLockTimeout !== undefined ? { onTimeout: options.onLockTimeout } : {}) });
  noteCommittedCursor(store, head.goal_id, cursor);
  store.faults?.hit("sched.after_tx_commit");
  try {
    const committed = store.onCommitted?.(head.goal_id, steppedEvents, { state: current, cursor });
    if (isThenable(committed)) await committed;
  } catch {
    store.log?.("onCommitted.failed");
  }
  return { cursor, state: current };
}

/** What one advance produced: the committed cursor, and the folded state when a batch committed. */
export interface AdvanceOutcome {
  cursor: number;
  state?: unknown;
  /**
   * R19-03: the batch was prepared from a cursor another advance of the same Goal has already
   * moved. Nothing was stepped, appended or written, and the cursor did not move: the caller
   * re-reads the cursor under the lock and advances again from there.
   */
  stale?: true;
}

export async function advanceGoal(
  head: GoalHead,
  store: AdvanceStore,
  machine: AdvanceMachine,
  options?: AdvanceOptions,
): Promise<AdvanceOutcome> {
  assertLeaseWritable(options);
  const readWait = options?.readWaitMs === undefined
    ? undefined
    : { ms: options.readWaitMs, ...(options.onLockTimeout !== undefined ? { onTimeout: options.onLockTimeout } : {}) };
  const history = await readThrough(store, head.goal_id, 1, head.cursor, head.cursor, options?.lockSignal, readWait);
  let state = machine.rehydrate(history);
  const backlog = contiguousPrefix(await readThrough(store, head.goal_id, head.cursor + 1, head.last_seq, BATCH, options?.lockSignal, readWait), head.cursor + 1);
  if (backlog.length === 0) {
    const idle = await loopBreach(head, store, head.cursor, 0);
    if (idle) return await emergencyStopForBreach(head, store, machine, { ...idle, seq: Math.max(head.cursor, 1) });
  }
  const deliveries = await scanDeliveries(head, store, backlog);
  if (deliveries.status === "missing") return { cursor: head.cursor };
  // R19-03: an event of the batch is already consumed — the cursor moved since it was prepared.
  if (deliveries.status === "stale") return { cursor: head.cursor, stale: true };
  if (deliveries.status === "breach") return await emergencyStopForBreach(head, store, machine, deliveries);
  const commit = async (): Promise<AdvanceOutcome> => {
    assertLeaseWritable(options);
    try {
      const committed = await commitBatch(head, store, machine, backlog, state, [...history, ...backlog], options);
      state = committed.state;
      return { cursor: committed.cursor, state: committed.state };
    } catch (error) {
      // R19-03: the cursor read under the lock showed another advance of this Goal committed first.
      if (errorCode(error) === "CursorMoved") return { cursor: head.cursor, stale: true };
      throw error;
    }
  };
  try {
    return await commit();
  } catch (error) {
    if (errorCode(error) === "KillRequested") return await commit();
    if (errorCode(error) === "CascadeLimit") return await stopForEmergency(head, store, machine, "cascade limit");
    if (errorCode(error) === "IdempotencyConflict") return await stopForEmergency(head, store, machine, `idempotency conflict ${idemKey(error)}`);
    if (errorCode(error) === "SystemLoop") {
      const breach = error as { detector?: unknown; observed?: unknown; threshold?: unknown; seq?: unknown };
      return await emergencyStopForBreach(head, store, machine, {
        detector: typeof breach.detector === "string" ? breach.detector : "causation_depth",
        observed: typeof breach.observed === "number" ? breach.observed : 0,
        threshold: typeof breach.threshold === "number" ? breach.threshold : 1,
        seq: typeof breach.seq === "number" ? breach.seq : head.cursor,
      });
    }
    throw error;
  }
}

function stopCommand(task: EmergencyFacts["open_worker_tasks"][number]): { kind: string; task_id: string; idem_key: string; payload: { task_id: string; reason: "stop"; grace_ms: 5000 }; command_id?: string; outbox_id?: string } {
  const command: { kind: string; task_id: string; idem_key: string; payload: { task_id: string; reason: "stop"; grace_ms: 5000 }; command_id?: string; outbox_id?: string } = {
    kind: "stop_worker",
    task_id: task.task_id,
    idem_key: `stop_worker:${task.task_id}`,
    payload: { task_id: task.task_id, reason: "stop", grace_ms: 5000 },
  };
  if (task.command_id !== undefined) command.command_id = task.command_id;
  if (task.outbox_id !== undefined) command.outbox_id = task.outbox_id;
  return command;
}

function emergencyProjection(facts: EmergencyFacts, summary: string): { reason: "internal_error"; summary: string; open_worker_tasks: EmergencyFacts["open_worker_tasks"]; active_timer_keys: readonly string[] } {
  return {
    reason: "internal_error",
    summary,
    open_worker_tasks: facts.open_worker_tasks,
    active_timer_keys: facts.active_timer_keys,
  };
}

function resourceRows(facts: EmergencyFacts): Array<{ kind: "workspace" | "process_group"; ref: string; final_state: "retained" | "terminating" | "unknown" }> {
  const rows: Array<{ kind: "workspace" | "process_group"; ref: string; final_state: "retained" | "terminating" | "unknown" }> = [];
  for (const task of facts.open_worker_tasks) {
    rows.push({
      kind: "workspace",
      ref: task.workspace_ref ?? `ws/${task.task_id}`,
      final_state: "retained",
    });
    const handle = task.handle;
    if (typeof handle === "string" && handle.length > 0) {
      rows.push({ kind: "process_group", ref: handle, final_state: "terminating" });
    } else {
      rows.push({ kind: "process_group", ref: `pending:${task.task_id}`, final_state: "unknown" });
    }
  }
  return rows.slice(0, 20);
}

function requireEmergency(store: AdvanceStore): NonNullable<AdvanceStore["withEmergencyTx"]> {
  if (typeof store.withEmergencyTx !== "function") {
    throw Object.assign(new Error("emergency tx required"), { code: "EmergencyTxRequired" });
  }
  return store.withEmergencyTx.bind(store);
}

function requireEmergencyFacts(store: AdvanceStore): NonNullable<AdvanceStore["readEmergencyFacts"]> {
  if (typeof store.readEmergencyFacts !== "function") {
    throw Object.assign(new Error("emergency facts required"), { code: "EmergencyFactsRequired" });
  }
  return store.readEmergencyFacts.bind(store);
}

function requireEmergencyPorts(tx: GoalTx): void {
  if (typeof tx.deadLetter !== "function" || typeof tx.enqueue !== "function" || typeof tx.writeProjection !== "function" || typeof tx.writeCursor !== "function") {
    throw Object.assign(new Error("emergency port required"), { code: "TxPortRequired" });
  }
}

function emergencyEffects(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (typeof value === "object" && value !== null) {
    const record = value as { effects?: unknown; events?: unknown };
    if (Array.isArray(record.effects)) return record.effects;
    if (Array.isArray(record.events)) return record.events;
  }
  return [];
}

function sealedPayload(type: string, goalId: string, goalSeq: number, payload: Record<string, unknown>): Record<string, unknown> {
  const sealed = sealEvent({ type, goalId, goalSeq: Math.max(1, goalSeq), payload });
  if (!sealed.ok) throw Object.assign(new Error(sealed.detail), { code: "EventSchema" });
  return payload;
}

function effectStopsGoal(effect: unknown): boolean {
  const record = effectRecord(effect);
  if (record === undefined) return false;
  if (record.type === "goal.stopped") return true;
  return typeof record.draft === "object" && record.draft !== null && (record.draft as { type?: unknown }).type === "goal.stopped";
}

/** Emergency stop for a persisted poison / causation-depth breach (C4-SCH-03c). */
export async function emergencyStopForBreach(
  head: GoalHead,
  store: AdvanceStore,
  machine: AdvanceMachine,
  breach: { detector: string; observed: number; threshold: number; seq: number },
): Promise<{ cursor: number; stale?: true }> {
  // R21-01: a delivery_count breach may be a stale exceeded receipt from an overlapping same-epoch
  // track. The frozen EmergencyTx has NO cursor read; re-verify the event is still unconsumed
  // BEFORE opening it — first the local committed-cursor watermark, then a fresh frozen GoalTx read
  // under the Goal row lock (C2-GUARD-01, C2-TX-02). An already-consumed event is a noop: no
  // dead-letter, no emergency stop, no cursor write. Other detectors are not delivery races.
  if (breach.detector === "delivery_count") {
    if (committedCursorOf(store, head.goal_id) >= breach.seq) {
      return { cursor: head.cursor, stale: true };
    }
    // R23-05: fail closed UNLESS `withGoalTx` AND `tx.getCursor` BOTH execute under the Goal row
    // lock and return a finite number < breach.seq. A missing port, an undefined/non-finite
    // cursor, or ANY throw from the pre-read (coded OR uncoded) rethrows and NEVER opens the
    // EmergencyTx. The cross-host atomic cursor guard inside the frozen C2 EmergencyTx stays on
    // HOLD (Q-C4-C2-EMERGENCY-TX-CURSOR-FENCE); this is the C4-side confirmation only.
    if (typeof store.withGoalTx !== "function") {
      throw Object.assign(new Error("delivery cursor unconfirmed"), { code: "StoreUnavailable" });
    }
    let persisted: number | undefined;
    await inGoalTx(store, head.goal_id, async (tx) => {
      if (typeof tx.getCursor !== "function") {
        throw Object.assign(new Error("delivery cursor unconfirmed"), { code: "StoreUnavailable" });
      }
      const value = await Promise.resolve(tx.getCursor("scheduler"));
      if (typeof value !== "number" || !Number.isFinite(value)) {
        throw Object.assign(new Error("delivery cursor unconfirmed"), { code: "StoreUnavailable" });
      }
      persisted = value;
    });
    if (persisted === undefined) {
      throw Object.assign(new Error("delivery cursor unconfirmed"), { code: "StoreUnavailable" });
    }
    if (persisted >= breach.seq) {
      noteCommittedCursor(store, head.goal_id, persisted);
      return { cursor: head.cursor, stale: true };
    }
  }
  const emergency = requireEmergency(store);
  const readFacts = requireEmergencyFacts(store);
  const summary = `${breach.detector} ${breach.observed}`;
  const stream = await Promise.resolve(store.readEvents(head.goal_id, Math.max(0, breach.seq - 1), 5));
  const poison = stream.find((row) => row.goal_seq === breach.seq);
  const poisonId = typeof poison?.id === "string"
    ? poison.id
    : (stream.length > 0 ? stream[stream.length - 1]?.id : undefined);
  // R23-05: an interleaved batch may have consumed the breach seq since the pre-read (the shared
  // watermark moved). Re-check immediately before opening the EmergencyTx.
  if (breach.detector === "delivery_count" && committedCursorOf(store, head.goal_id) >= breach.seq) {
    return { cursor: head.cursor, stale: true };
  }
  let cursor = head.cursor;
  let staleInside = false;
  // C2 `withEmergencyTx`: every write of the whitelist below is awaited, so they commit together or not at all.
  await inEmergencyTx(emergency, head.goal_id, async (tx) => {
    requireEmergencyPorts(tx);
    // R23-05: re-check inside the transaction before deadLetter — a commit that landed between
    // the pre-read and this lock makes the breach stale; write nothing.
    if (breach.detector === "delivery_count" && committedCursorOf(store, head.goal_id) >= breach.seq) {
      staleInside = true;
      return;
    }
    const facts = await Promise.resolve(readFacts(head.goal_id));
    const rows = resourceRows(facts);
    await Promise.resolve(tx.deadLetter?.({ goal_id: head.goal_id, seq: breach.seq, detector: breach.detector }));
    const escalatedPayload = sealedPayload("guard.escalated", head.goal_id, cursor + 1, {
      level: "stop",
      detector: breach.detector,
      task_id: null,
      turn_id: null,
      observed: breach.observed,
      threshold: breach.threshold,
      detail: summary,
    });
    const escalated = asStoredEvent(await Promise.resolve(tx.append({
      goal_id: head.goal_id,
      goal_seq: 0,
      type: "guard.escalated",
      causation_id: poisonId ?? null,
      idem_key: `guard:${head.goal_id}:stop:${breach.seq}`,
      task_id: null,
      ...escalatedPayload,
      payload: escalatedPayload,
    } as unknown as StoredEvent)));
    if (escalated) cursor = escalated.goal_seq;
    const produced = machine.emergencyStop?.(facts, "internal_error", summary, poisonId);
    const stoppedByMachine = produced !== undefined && emergencyEffects(produced).some(effectStopsGoal);
    if (produced !== undefined) await appendProduced(head, store, tx, facts, summary, produced, breach.seq);
    if (!stoppedByMachine) {
      const stoppedPayload = sealedPayload("goal.stopped", head.goal_id, cursor + 1, {
        reason: "internal_error",
        summary,
        side_effects: rows,
      });
      const stopped = asStoredEvent(await Promise.resolve(tx.append({
        goal_id: head.goal_id,
        goal_seq: 0,
        type: "goal.stopped",
        causation_id: (typeof escalated?.id === "string" ? escalated.id : poisonId) ?? null,
        idem_key: `goal:${head.goal_id}:stopped:${breach.seq}`,
        task_id: null,
        ...stoppedPayload,
        payload: stoppedPayload,
      } as unknown as StoredEvent)));
      if (stopped) cursor = stopped.goal_seq;
    }
    for (const task of facts.open_worker_tasks) await Promise.resolve(tx.enqueue?.(stopCommand(task)));
    await Promise.resolve(tx.writeProjection?.(emergencyProjection(facts, summary), "emergency"));
    await Promise.resolve(tx.writeCursor?.(breach.seq));
    store.faults?.hit("sched.before_tx_commit");
  });
  if (staleInside) return { cursor: head.cursor, stale: true };
  noteCommittedCursor(store, head.goal_id, breach.seq);
  store.faults?.hit("sched.after_tx_commit");
  return { cursor: breach.seq };
}

const EMERGENCY_EVENT_TYPES = new Set(["goal.stopped", "guard.escalated"]);

function emergencyStopCommand(record: Record<string, unknown>):
  | string
  | { kind: "stop_worker"; task_id: string; payload?: unknown; idem_key: string; command_id?: string; outbox_id?: string }
  | { kind: "stop_worker" }
  | undefined {
  if (typeof record.command === "string") {
    return record.command === "stop_worker" || record.command.startsWith("stop_worker:") ? record.command : undefined;
  }
  if (typeof record.command === "object" && record.command !== null) {
    const command = record.command as { kind?: unknown };
    return command.kind === "stop_worker" ? command as { kind: "stop_worker" } : undefined;
  }
  if (record.command_kind !== "stop_worker") return undefined;
  if (typeof record.task_id !== "string" || typeof record.idem_key !== "string") return undefined;
  const command: { kind: "stop_worker"; task_id: string; idem_key: string; payload?: unknown } = {
    kind: "stop_worker",
    task_id: record.task_id,
    idem_key: record.idem_key,
  };
  if (record.payload !== undefined) command.payload = record.payload;
  return command;
}

async function appendProduced(
  head: GoalHead,
  _store: AdvanceStore,
  tx: GoalTx,
  facts: EmergencyFacts,
  summary: string,
  produced: unknown,
  cursor: number,
): Promise<{ cursor: number; stopped: boolean }> {
  const rows = resourceRows(facts);
  let next = cursor;
  let stopped = false;
  for (const effect of emergencyEffects(produced)) {
    const record = effectRecord(effect);
    const tag = record === undefined ? undefined : effectTag(record);
    if (tag === "cancel_timer" || tag === "schedule_timer" || tag === "need_decision") continue;
    if (tag === "emit" && record !== undefined) {
      const emit = emitOf(record);
      if (!emit) throw Object.assign(new Error("unrecognized effect"), { code: "UnrecognizedEffect" });
      if (!EMERGENCY_EVENT_TYPES.has(emit.type)) continue;
      if (emit.type === "goal.stopped") stopped = true;
      const stored = asStoredEvent(await Promise.resolve(tx.append({ goal_seq: 0, ...emit.draft, type: emit.type })));
      if (stored) next = stored.goal_seq;
      continue;
    }
    if (tag === "enqueue" && record !== undefined) {
      const command = emergencyStopCommand(record);
      if (command !== undefined) await Promise.resolve(tx.enqueue?.(command));
      continue;
    }
    if (tag !== undefined || record === undefined || typeof record.type !== "string") continue;
    if (!EMERGENCY_EVENT_TYPES.has(record.type)) continue;
    if (record.type === "goal.stopped") stopped = true;
    const sideEffects = Array.isArray(record.side_effects) ? record.side_effects : rows;
    const payload = record.type === "goal.stopped"
      ? sealedPayload("goal.stopped", head.goal_id, next + 1, {
          reason: "internal_error",
          summary,
          side_effects: sideEffects,
        })
      : undefined;
    const draft = payload === undefined
      ? { ...record, type: record.type }
      : { ...record, ...payload, payload, type: record.type };
    const stored = asStoredEvent(await Promise.resolve(tx.append({ ...draft, goal_seq: 0 })));
    if (stored) next = stored.goal_seq;
  }
  return { cursor: next, stopped };
}

async function stopForEmergency(head: GoalHead, store: AdvanceStore, machine: AdvanceMachine, summary: string): Promise<{ cursor: number }> {
  const emergency = requireEmergency(store);
  const readFacts = requireEmergencyFacts(store);
  let cursor = head.cursor;
  await inEmergencyTx(emergency, head.goal_id, async (tx) => {
    requireEmergencyPorts(tx);
    const facts = await Promise.resolve(readFacts(head.goal_id));
    const prior = await Promise.resolve(store.readEvents(head.goal_id, Math.max(0, head.last_seq - 1), 5));
    const cause = [...prior].reverse().find((row) => typeof row.id === "string" && row.id.length > 0)?.id;
    const produced = machine.emergencyStop?.(facts, "internal_error", summary, cause) ?? [];
    const written = await appendProduced(head, store, tx, facts, summary, produced, cursor);
    if (!written.stopped) {
      throw Object.assign(new Error("emergency stop required"), { code: "EmergencyStoppedRequired" });
    }
    cursor = written.cursor;
    for (const task of facts.open_worker_tasks) await Promise.resolve(tx.enqueue?.(stopCommand(task)));
    await Promise.resolve(tx.writeProjection?.(emergencyProjection(facts, summary), "emergency"));
    await Promise.resolve(tx.writeCursor?.(cursor));
    store.faults?.hit("sched.before_tx_commit");
  });
  noteCommittedCursor(store, head.goal_id, cursor);
  store.faults?.hit("sched.after_tx_commit");
  return { cursor };
}

export interface RetryOptions {
  random: () => number;
  sleep: (ms: number) => Promise<void>;
  log?: (line: string) => void;
  nowMs?: () => number;
  renewFailedAtMs?: number | null | (() => number | undefined);
  leaseWritable?: () => boolean;
  lockSignal?: TxAbortSignal;
  /** R40-03: per-lock acquisition budget, not a whole-batch budget. */
  lockWaitMs?: number;
  onLockTimeout?: () => void;
  /** R40-03: per-page read wait, distinct from the row-lock budget. */
  readWaitMs?: number;
}

export async function advanceWithRetry(
  head: GoalHead,
  store: AdvanceStore,
  machine: AdvanceMachine,
  options: RetryOptions,
): Promise<AdvanceOutcome> {
  let attempt = 0;
  for (;;) {
    try {
      const advanceOptions: AdvanceOptions = {
        renewFailedAtMs: options.renewFailedAtMs ?? null,
        ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
        ...(options.leaseWritable !== undefined ? { leaseWritable: options.leaseWritable } : {}),
        ...(options.lockSignal !== undefined ? { lockSignal: options.lockSignal } : {}),
        ...(options.lockWaitMs !== undefined ? { lockWaitMs: options.lockWaitMs } : {}),
        ...(options.onLockTimeout !== undefined ? { onLockTimeout: options.onLockTimeout } : {}),
        ...(options.readWaitMs !== undefined ? { readWaitMs: options.readWaitMs } : {}),
      };
      return await advanceGoal(head, store, machine, advanceOptions);
    } catch (error) {
      if (errorCode(error) !== "StoreUnavailable") throw error;
      attempt += 1;
      options.log?.("advance.store_unavailable");
      await options.sleep(backoffDelayMs(attempt, options.random()));
    }
  }
}

export interface KillPendingGoal {
  goal_id: string;
  kill_id: string;
  lease_holder?: string | null;
  /** Goal-only pending rows after K2 need takeover when this host does not already hold the lease. */
  force_takeover?: boolean;
}

export interface KillSlotStore {
  holder: string;
  listKillPending(): readonly KillPendingGoal[] | Promise<readonly KillPendingGoal[]>;
  /**
   * R19-01: complete one listed Goal's row on that Goal's own track — its kill id and its lease
   * holder — bounded by the store. `undefined`: the row could not be read in time; the next scan
   * asks again.
   */
  resolveKillGoal?(goal: KillPendingGoal): KillPendingGoal | undefined | Promise<KillPendingGoal | undefined>;
  /** Epoch when this host already holds the Goal lease; no `tryLock` on frozen C2 stores. */
  heldLeaseEpoch?(goalId: string): number | undefined;
  /** Optional test double for row-lock denial; real frozen stores omit this. */
  tryLock?(goalId: string): boolean;
  takeOverForKill(goalId: string, killId: string, taker: string): void | { epoch: number } | Promise<void | { epoch: number }>;
  advance?(goalId: string, epoch?: number, killId?: string): void;
}

export async function pollKillSlot(store: KillSlotStore): Promise<void> {
  let pending: readonly KillPendingGoal[];
  try {
    pending = await Promise.resolve(store.listKillPending());
  } catch {
    return;
  }
  // R18-03: schedule bounded kill progress independently per Goal — concurrent across Goals and
  // deduplicated per Goal by the store's advance/takeover — so a stalled takeover on one Goal never
  // delays another Goal's kill (C4-KILL-03, C2-LEASE-03a). The scan launches every Goal at once.
  // R19-01: the frozen list answers `goal_id[]`, so the kill id and the lease holder of a Goal are
  // read here, on that Goal's own track and bounded by the store — never in front of the scan,
  // where one Goal's stalled read held every other Goal out of the slot.
  const processGoal = async (listed: KillPendingGoal): Promise<void> => {
    let goal = listed;
    try {
      if (listed.kill_id === "" || listed.lease_holder === undefined) {
        const resolved = store.resolveKillGoal === undefined ? undefined : await Promise.resolve(store.resolveKillGoal(listed));
        if (resolved !== undefined) goal = resolved;
      }
      if (goal.kill_id === "") return;
      const localEpoch = store.heldLeaseEpoch?.(goal.goal_id);
      const locked = store.tryLock?.(goal.goal_id) ?? true;
      const heldByOther = goal.lease_holder != null && goal.lease_holder !== "" && goal.lease_holder !== store.holder;
      const mayAdvanceLocally = localEpoch !== undefined && !heldByOther && locked;
      if (mayAdvanceLocally) {
        try {
          await Promise.resolve(store.advance?.(goal.goal_id, localEpoch, goal.kill_id));
        } catch (error) {
          const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
          const lockErr = code === "LeaseLost" || code === "lease_lost" || code === "LockTimeout" || code === "LockUnavailable" || /lock/i.test(code);
          if (typeof store.takeOverForKill === "function" && lockErr) {
            const taken = await Promise.resolve(store.takeOverForKill(goal.goal_id, goal.kill_id, store.holder));
            const epoch = typeof taken === "object" && taken !== null ? taken.epoch : undefined;
            await Promise.resolve(store.advance?.(goal.goal_id, epoch, goal.kill_id));
          } else {
            throw error;
          }
        }
        return;
      }
      // R17-01: the frozen `listKillPending()` is `goal_id[]` — no lease_holder. With no local epoch
      // and an unknown holder, a plain advance would wait on `acquireLease` behind the old holder's
      // stalled transaction; take over first. A known-free lease (`lease_holder === null`) still
      // advances normally. A void takeover receipt falls back to the plain advance below.
      const needsTakeover = heldByOther || !locked || goal.force_takeover === true
        || (localEpoch === undefined && goal.lease_holder === undefined);
      if (needsTakeover && typeof store.takeOverForKill === "function") {
        const taken = await Promise.resolve(store.takeOverForKill(goal.goal_id, goal.kill_id, store.holder));
        const epoch = typeof taken === "object" && taken !== null ? taken.epoch : localEpoch;
        await Promise.resolve(store.advance?.(goal.goal_id, epoch, goal.kill_id));
        return;
      }
      try {
        await Promise.resolve(store.advance?.(goal.goal_id, undefined, goal.kill_id));
      } catch (error) {
        const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
        const lockErr = code === "LeaseLost" || code === "lease_lost" || code === "LockTimeout" || code === "LockUnavailable" || /lock/i.test(code);
        if (lockErr && typeof store.takeOverForKill === "function") {
          const taken = await Promise.resolve(store.takeOverForKill(goal.goal_id, goal.kill_id, store.holder));
          const epoch = typeof taken === "object" && taken !== null ? taken.epoch : undefined;
          await Promise.resolve(store.advance?.(goal.goal_id, epoch, goal.kill_id));
        }
      }
    } catch {
      // One kill takeover must not skip the next goal on this scan.
    }
  };
  await Promise.allSettled(pending.map((goal) => processGoal(goal)));
}

export interface IncompleteKill {
  kill_id: string;
  /** Database clock. `registered_at_ms` is not a store field. */
  registered_at?: string;
}

export interface IncompleteKillStore {
  listIncompleteKills(input?: { signal?: TxAbortSignal }): readonly IncompleteKill[] | Promise<readonly IncompleteKill[]>;
  /** C2 `resumeKill(kill_id)`; awaited so a failed resume is seen before the scan goes on. */
  resumeKill(killId: string, opts?: { signal?: TxAbortSignal }): unknown;
  /** R21-04: a test time scale multiplies the bounded resume wait and its retry cooldown. */
  timeScale?: number;
  /** R22-03: the store clock, used to measure the retry cooldown from the failure completion. */
  nowMs?(): number;
}

/**
 * R20-01: the resume attempts a store has in flight, by kill_id. One stalled resumeKill must
 * neither block another registration nor be re-issued by a later scan while its attempt is still
 * outstanding (A2 Imp #1, C4-KILL-04). Keyed by the store object so each host tracks its own.
 */
const resumeInFlight = new WeakMap<object, Map<string, Promise<ResumeKillOutcome>>>();

/**
 * R21-04: per-kill_id retry cooldown after a bounded resume wait timed out (or the resume failed).
 * A hung resumeKill releases its tracked entry at the deadline so a later scan after the store
 * recovers can retry the idempotent resume; the cooldown stops a healthy slow store being
 * double-called on the very next tick (C4-KILL-01/04).
 */
const resumeRetryNotBefore = new WeakMap<object, Map<string, number>>();

/**
 * R22-03: the still-pending underlying resumeKill promises per kill_id, bounded so consecutive
 * post-cooldown retries cannot stack an unbounded number of hung calls (C4-KILL-04).
 */
const resumeUnderlyingPending = new WeakMap<object, Map<string, Set<Promise<ResumeKillSettled>>>>();
/**
 * R27-03 / R28-03: C2's own budget for ONE Goal's `resumeKill` transaction (c2 design §4: 每个 Goal
 * 事务 5 s). C2 enforces it per transaction; the host does NOT turn it into a whole-operation cancel
 * timer. Here it only paces the post-`unsettled` retry cooldown so a later scan does not duplicate a
 * write that may still be committing inside C2's budget.
 */
const RESUME_WRITE_BUDGET_MS = 5_000;
/**
 * R30-04: how long an underlying `resumeKill` may stay unsettled before a later sweep treats it as
 * an ABANDONED slot instead of a live in-flight write. Past this window the sweep re-probes C2's
 * authoritative `listIncompleteKills`; only when the kill is still incomplete does it retire the old
 * slot and issue exactly one replacement. Without it a single never-settling request starves that
 * kill_id as `skipped: inflight` forever, even after the transport recovers (A1 #4 / A2 #4,
 * C4-KILL-04, C2-KILL-01/02).
 */
const RESUME_ABANDONED_AFTER_MS = 15_000;
/**
 * R32-02: C2's read budget for one `listIncompleteKills` (design §4, 5s). Scaled by `timeScale`
 * only when the store configures one. A reply inside this budget is kept; the caller does not
 * drop it at 500ms. The signal still combines this deadline with the host shutdown abort.
 */
const LIST_INCOMPLETE_BUDGET_MS = 5_000;
/** R32-02: underlying listIncompleteKills calls that have not settled, shared across kill ids. */
const MAX_UNSETTLED_KILL_LIST_READS = 2;
/** R33-04: capped scans in a row before the host must hand off instead of serving a stale list. */
const KILL_LIST_CAP_STREAK = 3;
/** R32-02: unsettled resumeKill writes kept per kill_id, and across every kill_id of one store. */
const MAX_UNSETTLED_RESUME_WRITES_PER_KILL = 2;
const MAX_TOTAL_UNSETTLED_RESUME_WRITES = 8;
/** The issue time and generation of each still-pending underlying `resumeKill` promise. */
const resumeAttemptFacts = new WeakMap<object, { issuedAt: number; epoch: number; retired?: boolean }>();
/**
 * R31-02: one recovery probe per kill_id. Distinct from the unsettled-write drain: taking the slot
 * does not drop an older write that has not settled.
 */
interface ResumeRecoverySlot {
  inFlight: boolean;
  notBefore: number;
  epoch: number;
}
const resumeRecovery = new WeakMap<object, Map<string, ResumeRecoverySlot>>();
/** The one replacement-eligible write per kill_id. Older unsettled writes stay in the drain set. */
const resumeLiveSlot = new WeakMap<object, Map<string, Promise<ResumeKillSettled>>>();

function recoverySlotOf(store: object, killId: string): ResumeRecoverySlot {
  let slots = resumeRecovery.get(store);
  if (slots === undefined) {
    slots = new Map();
    resumeRecovery.set(store, slots);
  }
  let slot = slots.get(killId);
  if (slot === undefined) {
    slot = { inFlight: false, notBefore: 0, epoch: 0 };
    slots.set(killId, slot);
  }
  return slot;
}

interface SharedKillList {
  promise: Promise<readonly IncompleteKill[]>;
  joinable: boolean;
}

interface KillListBook {
  current?: SharedKillList;
  unsettled: Set<Promise<unknown>>;
  /** R34-02: wall-clock deadline of each unsettled read. A slot still inside it is not exhaustion. */
  deadlines: Map<Promise<unknown>, number>;
  /** R33-04: consecutive scans refused because both unsettled slots were still held past their deadlines. */
  capStreak: number;
  exhausted: boolean;
  onDegraded?: () => void;
  onExhausted?: () => void;
}

const killListBooks = new WeakMap<object, KillListBook>();

function killListBookOf(store: object): KillListBook {
  let book = killListBooks.get(store);
  if (book === undefined) {
    book = { unsettled: new Set(), deadlines: new Map(), capStreak: 0, exhausted: false };
    killListBooks.set(store, book);
  }
  return book;
}

/** R33-04: C2's listIncompleteKills budget. Scaled only when the caller configures a time scale. */
export function incompleteKillListBudgetMs(scale?: number): number {
  const factor = typeof scale === "number" && Number.isFinite(scale) && scale > 0 ? scale : 1;
  return Math.max(15, Math.round(LIST_INCOMPLETE_BUDGET_MS * factor));
}

/**
 * R33-04: the host registers this on the store whose `listIncompleteKills` is counted.
 * Repeated refusals at the shared ceiling report degradation, then ask the host to stop.
 */
export function watchKillListExhaustion(
  store: object,
  handlers: { onDegraded?: () => void; onExhausted?: () => void },
): void {
  const book = killListBookOf(store);
  if (handlers.onDegraded !== undefined) book.onDegraded = handlers.onDegraded;
  if (handlers.onExhausted !== undefined) book.onExhausted = handlers.onExhausted;
}

function noteKillListCapped(book: KillListBook): void {
  book.capStreak += 1;
  if (book.capStreak === 1) {
    try {
      book.onDegraded?.();
    } catch {
      // Reporting must not wedge the scan that discovered the full book.
    }
  }
  if (book.capStreak >= KILL_LIST_CAP_STREAK && book.exhausted !== true) {
    book.exhausted = true;
    try {
      book.onExhausted?.();
    } catch {
      // The host stop must still be reachable from the caller's own fatal path.
    }
  }
}

/** Both unsettled reads are past their own storage deadlines and still have not settled. */
function killListSlotsPastDeadline(book: KillListBook, now: number): boolean {
  if (book.unsettled.size < MAX_UNSETTLED_KILL_LIST_READS) return false;
  for (const pending of book.unsettled) {
    const deadline = book.deadlines.get(pending);
    if (deadline === undefined || now < deadline) return false;
  }
  return true;
}

/** A slot in the shared unsettled-list ceiling. `track` replaces the placeholder once the call exists. */
export interface KillListReservation {
  track(call: Promise<unknown>, deadlineAt?: number): void;
  cancel(): void;
}

/**
 * R32-02: reserve one of the two unsettled `listIncompleteKills` slots before issuing the call.
 * The placeholder counts immediately so overlapping ticks cannot slip past the ceiling.
 */
export function reserveUnsettledKillList(store: object): KillListReservation | "capped" {
  const book = killListBookOf(store);
  if (book.unsettled.size >= MAX_UNSETTLED_KILL_LIST_READS) {
    // R34-02: a full book is fatal only once every occupied read has passed its own 5s budget.
    // The caller's 500 ms wait must not count toward kill_list.unrecoverable.
    if (killListSlotsPastDeadline(book, Date.now())) noteKillListCapped(book);
    return "capped";
  }
  const placeholder = new Promise<void>(() => undefined);
  book.unsettled.add(placeholder);
  let tracked: Promise<unknown> | undefined;
  return {
    track(call, deadlineAt) {
      tracked = call;
      book.capStreak = 0;
      book.unsettled.delete(placeholder);
      book.deadlines.delete(placeholder);
      book.unsettled.add(call);
      if (deadlineAt !== undefined) book.deadlines.set(call, deadlineAt);
      const drop = (): void => {
        book.unsettled.delete(call);
        book.deadlines.delete(call);
      };
      void call.then(drop, drop);
    },
    cancel() {
      book.unsettled.delete(placeholder);
      book.deadlines.delete(placeholder);
      if (tracked !== undefined) {
        book.unsettled.delete(tracked);
        book.deadlines.delete(tracked);
      }
    },
  };
}

/**
 * R32-02: one joinable `listIncompleteKills` per store. Every kill_id in this scan shares it.
 * After the budget the flight is no longer joinable, but the underlying call stays in the
 * unsettled set until it settles. A third call is refused while two are still unsettled.
 */
function beginSharedKillList(
  store: IncompleteKillStore,
  external: TxAbortSignal | undefined,
  budgetMs: number,
): Promise<readonly IncompleteKill[]> | "capped" {
  const book = killListBookOf(store);
  if (book.current?.joinable === true) return book.current.promise;
  if (typeof store.listIncompleteKills !== "function") return "capped";
  const reserved = reserveUnsettledKillList(store);
  if (reserved === "capped") return "capped";
  const listCtrl = new TxAbortController();
  const listed = combineAbortSignals(external, listCtrl.signal);
  const flight: SharedKillList = { promise: Promise.resolve([]), joinable: true };
  book.current = flight;
  const timer = globalThis.setTimeout(() => {
    listCtrl.abort();
    flight.joinable = false;
  }, budgetMs) as ReturnType<typeof setTimeout>;
  (timer as { unref?: () => void }).unref?.();
  const finish = (): void => {
    globalThis.clearTimeout(timer);
    flight.joinable = false;
    listed.dispose();
    if (book.current === flight) delete book.current;
  };
  let promise: Promise<readonly IncompleteKill[]>;
  try {
    const signal = listed.signal;
    const listIncompleteKills = store.listIncompleteKills.bind(store);
    const probe = signal === undefined ? listIncompleteKills() : listIncompleteKills({ signal });
    promise = Promise.resolve(probe);
  } catch (error) {
    reserved.cancel();
    flight.joinable = false;
    if (book.current === flight) delete book.current;
    globalThis.clearTimeout(timer);
    listed.dispose();
    promise = Promise.reject(error);
    flight.promise = promise;
    return promise;
  }
  flight.promise = promise;
  reserved.track(promise, Date.now() + budgetMs);
  void promise.then(finish, finish);
  return promise;
}

function resumeWritesAtCap(store: object, pending: { size: number }): boolean {
  return pending.size >= MAX_UNSETTLED_RESUME_WRITES_PER_KILL
    || pendingResumeWrites(store).length >= MAX_TOTAL_UNSETTLED_RESUME_WRITES;
}

function liveSlotsOf(store: object): Map<string, Promise<ResumeKillSettled>> {
  let slots = resumeLiveSlot.get(store);
  if (slots === undefined) {
    slots = new Map();
    resumeLiveSlot.set(store, slots);
  }
  return slots;
}
let resumeAttemptEpoch = 0;

/**
 * R27-03: how one bounded `resumeKill` ended for THIS caller. The local wait and the write are two
 * different things: `unsettled` means the caller stopped waiting while the write is still inside
 * C2's budget — neither a failure nor a success. A write that then fails is reported through
 * `onFailure`.
 */
export type ResumeKillOutcome =
  | { kind: "committed" }
  | { kind: "unsettled" }
  | { kind: "skipped"; reason: "no_port" | "inflight" | "cooldown" | "shutdown" }
  | { kind: "failed"; reason: "rejected" | "partial" | "commit_unknown" | "cancelled" | "timeout"; code?: string };

/** The write itself settled: what C2 answered, or why it failed. */
export type ResumeKillSettled =
  | { kind: "committed" }
  | { kind: "failed"; reason: "rejected" | "partial" | "commit_unknown" | "cancelled" | "timeout"; code?: string };

/** A resume the store did not complete: a rejection, a partial completion, an unknown commit, a cancel or C2's budget expiring. */
export type ResumeKillFailure = Extract<ResumeKillSettled, { kind: "failed" }>;

function resumeErrorCodeOf(value: unknown): string | undefined {
  const code = typeof value === "object" && value !== null ? (value as { code?: unknown }).code : undefined;
  return typeof code === "string" && code.length > 0 ? code.slice(0, 64) : undefined;
}

function resumeFlagged(value: unknown, flag: "partial" | "commit_unknown"): boolean {
  return typeof value === "object" && value !== null && (value as Record<string, unknown>)[flag] === true;
}

/** The failure as a settled outcome; `code` is present only when C2 gave one (exact optional properties). */
function resumeKillFailure(reason: ResumeKillFailure["reason"], value: unknown): ResumeKillFailure {
  const code = resumeErrorCodeOf(value);
  return { kind: "failed", reason, ...(code !== undefined ? { code } : {}) };
}

/**
 * C2 reports a partial completion or an unknown commit as `StoreUnavailable{partial | commit_unknown,
 * kill_id}` (c2 store-port.md:52, design §4); a resolved answer may carry the same flags. The safe
 * correlation fields only — never the message — are kept (C2-PORT-02).
 */
function classifyResumeKill(answer: unknown): ResumeKillSettled {
  if (answer === undefined) return { kind: "committed" };
  if (resumeFlagged(answer, "partial")) return resumeKillFailure("partial", answer);
  if (resumeFlagged(answer, "commit_unknown")) return resumeKillFailure("commit_unknown", answer);
  return resumeKillFailure("rejected", answer);
}

function resumeScale(store: IncompleteKillStore): number {
  return typeof store.timeScale === "number" && Number.isFinite(store.timeScale) && store.timeScale > 0 ? store.timeScale : 1;
}

function resumeMaps(store: IncompleteKillStore): {
  tracked: Map<string, Promise<ResumeKillOutcome>>;
  cooldowns: Map<string, number>;
  pendingByKill: Map<string, Set<Promise<ResumeKillSettled>>>;
} {
  let inflight = resumeInFlight.get(store);
  if (inflight === undefined) {
    inflight = new Map<string, Promise<ResumeKillOutcome>>();
    resumeInFlight.set(store, inflight);
  }
  let cooldowns = resumeRetryNotBefore.get(store);
  if (cooldowns === undefined) {
    cooldowns = new Map<string, number>();
    resumeRetryNotBefore.set(store, cooldowns);
  }
  let pendingByKill = resumeUnderlyingPending.get(store);
  if (pendingByKill === undefined) {
    pendingByKill = new Map<string, Set<Promise<ResumeKillSettled>>>();
    resumeUnderlyingPending.set(store, pendingByKill);
  }
  return { tracked: inflight, cooldowns, pendingByKill };
}

/**
 * R28-03: the ACTUAL underlying `resumeKill` write promises still pending for a store — not the
 * bounded caller's local wait, which may already have returned `unsettled`. Shutdown drains these
 * so `store.dispose()` never runs while a resume transaction is still committing (A1 Imp #1 / A2 #5,
 * C4-SHUT-01/01a). Each promise settles exactly once and removes itself from the pending set.
 */
export function pendingResumeWrites(store: object): Array<Promise<ResumeKillSettled>> {
  const byKill = resumeUnderlyingPending.get(store);
  if (byKill === undefined) return [];
  const pending: Array<Promise<ResumeKillSettled>> = [];
  for (const set of byKill.values()) pending.push(...set);
  return pending;
}

/**
 * R26-04 / R27-03 / R28-03: THE one bounded `resumeKill` write — the same per-kill_id dedup, pending
 * cap, cooldown and cancel path for the incomplete-kill sweep and for late-decision arbitration
 * (C4-KILL-04). Two budgets are kept apart:
 *  - `waitMs` (1 s) is LOCAL PACING: how long this caller waits for the write. When it ends the
 *    caller gets `unsettled` and the write goes on.
 *  - C2's own budget (5 s PER Goal transaction) is enforced by C2 itself. The host installs NO
 *    whole-operation cancel timer: a multi-member sweep runs its members' transactions one after
 *    another, so a legitimate resume whose members EACH stay inside the per-Goal budget may
 *    cumulatively exceed 5 s and must still commit (A1 #2 / A2 #4, C2-KILL-02 G3/G4, design §4).
 *    Only the caller/shutdown signal cancels the write from this side.
 * The signal handed to the store is the NATIVE combined `.signal` — never the `{signal, dispose}`
 * wrapper, which C2's `AbortSignal.any()` rejects with ERR_INVALID_ARG_TYPE — and the forwarded
 * listeners are detached with `dispose()` when the write settles (A1 #3, C2 store-port.md:3).
 * A genuine C2 failure (rejection, `partial`, `commit_unknown`) is reported through `onFailure`,
 * never swallowed as success.
 */
export async function boundedResumeKill(
  store: IncompleteKillStore & { resumeKill?(killId: string, opts?: { signal?: TxAbortSignal }): unknown },
  killId: string,
  nowMs: number,
  externalSignal?: TxAbortSignal,
  onFailure?: (failed: ResumeKillFailure) => void,
): Promise<ResumeKillOutcome> {
  if (typeof store.resumeKill !== "function") return { kind: "skipped", reason: "no_port" };
  const { tracked, cooldowns, pendingByKill } = resumeMaps(store);
  const scale = resumeScale(store);
  const waitMs = Math.max(1, Math.round(1_000 * scale));
  const writeBudgetMs = Math.max(waitMs, Math.round(RESUME_WRITE_BUDGET_MS * scale));
  const cooldownMs = Math.max(1, Math.round(200 * scale));
  const clock = (): number => {
    const storeNow = store.nowMs?.();
    return typeof storeNow === "number" && Number.isFinite(storeNow) ? storeNow : nowMs;
  };
  const write = store.resumeKill.bind(store);
  const inflight = tracked.get(killId);
  if (inflight !== undefined) {
    const joined = await inflight;
    return joined.kind === "unsettled" ? { kind: "skipped", reason: "inflight" } : joined;
  }
  const notBefore = cooldowns.get(killId);
  if (notBefore !== undefined && nowMs < notBefore) return { kind: "skipped", reason: "cooldown" };
  let pending = pendingByKill.get(killId);
  if (pending === undefined) {
    pending = new Set<Promise<ResumeKillSettled>>();
    pendingByKill.set(killId, pending);
  }
  const liveSlots = liveSlotsOf(store);
  const live = liveSlots.get(killId);
  if (live !== undefined) {
    // R30-04 / R31-02: one replacement-eligible write per kill_id. Past the staleness window a
    // single listIncompleteKills probe may allow a replacement. The probe slot is taken BEFORE the
    // call. The older write stays in the shutdown drain until THAT promise settles.
    const facts = resumeAttemptFacts.get(live);
    const abandonedAfterMs = Math.max(1, Math.round(RESUME_ABANDONED_AFTER_MS * scale));
    if (facts === undefined || facts.retired === true || clock() - facts.issuedAt < abandonedAfterMs) {
      return { kind: "skipped", reason: "inflight" };
    }
    if (typeof store.listIncompleteKills !== "function") return { kind: "skipped", reason: "inflight" };
    const slot = recoverySlotOf(store, killId);
    const probeNow = clock();
    if (slot.inFlight || probeNow < slot.notBefore) return { kind: "skipped", reason: "inflight" };
    const listTimeoutMs = Math.max(15, Math.round(LIST_INCOMPLETE_BUDGET_MS * scale));
    const shared = beginSharedKillList(store, externalSignal, listTimeoutMs);
    if (shared === "capped") return { kind: "skipped", reason: "inflight" };
    slot.inFlight = true;
    slot.notBefore = probeNow + listTimeoutMs;
    const epoch = ++slot.epoch;
    let stillIncomplete = false;
    let probeFailed = false;
    try {
      // The budget is C2's 5s read (scaled only when timeScale is set). A reply at 650ms is
      // inside it and is honored; the underlying call stays unsettled if it ignores abort.
      const rows = await withinDeadline(listTimeoutMs, shared);
      if (rows === TIMED_OUT) probeFailed = true;
      else stillIncomplete = rows.some((row) => row.kill_id === killId);
    } catch {
      probeFailed = true;
    } finally {
      if (slot.epoch === epoch) slot.inFlight = false;
    }
    // Re-check after the await: a shutdown abort or a superseded probe must not start a write.
    if (slot.epoch !== epoch) return { kind: "skipped", reason: "inflight" };
    if (externalSignal?.aborted === true) return { kind: "skipped", reason: "shutdown" };
    if (probeFailed) return { kind: "skipped", reason: "inflight" };
    if (liveSlots.get(killId) !== live) return { kind: "skipped", reason: "inflight" };
    if (!stillIncomplete) return { kind: "committed" };
    // R32-02: A and B both still unsettled block C, D, E. The live slot stays until a write settles.
    if (resumeWritesAtCap(store, pending)) return { kind: "skipped", reason: "inflight" };
    const retired = resumeAttemptFacts.get(live);
    if (retired !== undefined) retired.retired = true;
    liveSlots.delete(killId);
  }
  // R29-04: ONE replacement-eligible write per kill_id. Unsettled older writes do not block the
  // replacement and are not removed from the drain by it (R31-02, C4-SHUT-01/01a, C2-KILL-02).
  if (liveSlots.has(killId)) return { kind: "skipped", reason: "inflight" };
  if (resumeWritesAtCap(store, pending)) return { kind: "skipped", reason: "inflight" };
  const pendingSet = pending;
  const attempt = (async (): Promise<ResumeKillOutcome> => {
    if (externalSignal?.aborted === true) return { kind: "skipped", reason: "shutdown" };
    const controller = new TxAbortController();
    const combined = externalSignal !== undefined
      ? combineAbortSignals(externalSignal, controller.signal)
      : undefined;
    // The native `.signal` only: the wrapper object itself is not an AbortSignal.
    const signal = combined?.signal ?? controller.signal;
    const issuedAt = clock();
    const rejected = (error: unknown): ResumeKillSettled => {
      if (externalSignal?.aborted === true) return { kind: "failed", reason: "cancelled" };
      return classifyResumeKill(error);
    };
    let outcome: Promise<ResumeKillSettled>;
    try {
      outcome = Promise.resolve(write(killId, { signal })).then(
        (answer) => (resumeFlagged(answer, "partial") || resumeFlagged(answer, "commit_unknown")
          ? classifyResumeKill(answer)
          : { kind: "committed" as const }),
        rejected,
      );
    } catch (error) {
      outcome = Promise.resolve(rejected(error));
    }
    // R22-03: a pending underlying write counts against the cap until IT settles — not until the
    // local wait, and not until a cancel that the store may ignore.
    pendingSet.add(outcome);
    liveSlots.set(killId, outcome);
    // R30-04: the attempt's issue time and generation drive the bounded abandoned-slot decision.
    resumeAttemptFacts.set(outcome, { issuedAt, epoch: ++resumeAttemptEpoch });
    // R28-03: no whole-operation cancel timer. C2 enforces its own per-Goal transaction budget; a
    // multi-member sweep that cumulatively exceeds 5s while each member stays inside it must commit.
    void outcome.then((settled) => {
      pendingSet.delete(outcome);
      const settledFacts = resumeAttemptFacts.get(outcome);
      const retiredWrite = settledFacts === undefined || settledFacts.retired === true;
      resumeAttemptFacts.delete(outcome);
      if (liveSlots.get(killId) === outcome) liveSlots.delete(killId);
      // R30-04 / R31-02: a retired attempt's late result never mutates the replacement's bookkeeping.
      // The drain membership above is removed only because THIS write settled.
      if (retiredWrite) {
        combined?.dispose();
        return;
      }
      combined?.dispose();
      // The write is over: a committed one clears the cooldown, a failed one starts the short
      // retry cooldown from its completion (R22-03).
      if (settled.kind === "committed") cooldowns.delete(killId);
      else cooldowns.set(killId, clock() + cooldownMs);
      if (settled.kind === "failed") {
        try {
          onFailure?.(settled);
        } catch {
          // Reporting must never turn a settled write into a rejection.
        }
      }
    });
    const local = await withinDeadline(waitMs, outcome);
    if (local !== TIMED_OUT) return local;
    // The local wait ended while the write is still inside C2's budget. Until that budget has
    // passed, a later scan must neither cancel nor duplicate a write that may still commit.
    cooldowns.set(killId, Math.max(clock(), issuedAt + writeBudgetMs) + cooldownMs);
    return { kind: "unsettled" };
  })().finally(() => {
    if (tracked.get(killId) === attempt) tracked.delete(killId);
  });
  tracked.set(killId, attempt);
  return attempt;
}

/**
 * R27-03: `resumeIncomplete` calls the injected `resumeKill` directly when it is already THE one
 * bounded write (the live host port). Wrapping it a second time is what handed C2 the outer
 * wrapper object instead of a signal.
 */
export interface ResumeSweepStore extends IncompleteKillStore {
  resumeKillBounded?: boolean;
}

export async function resumeIncomplete(store: ResumeSweepStore, nowMs: number): Promise<void> {
  const budgetMs = incompleteKillListBudgetMs(resumeScale(store));
  const listCtrl = new TxAbortController();
  const timer = globalThis.setTimeout(() => {
    listCtrl.abort();
  }, budgetMs) as ReturnType<typeof setTimeout>;
  (timer as { unref?: () => void }).unref?.();
  let kills: readonly IncompleteKill[];
  try {
    const listIncompleteKills = store.listIncompleteKills.bind(store);
    kills = await Promise.resolve(listIncompleteKills({ signal: listCtrl.signal }));
  } catch {
    return;
  } finally {
    globalThis.clearTimeout(timer);
  }
  const { tracked, cooldowns, pendingByKill } = resumeMaps(store);
  const started: Promise<void>[] = [];
  for (const kill of kills) {
    const registered = typeof kill.registered_at === "string" ? Date.parse(kill.registered_at) : Number.NaN;
    if (Number.isNaN(registered) || nowMs - registered <= 1_000) continue;
    if (store.resumeKillBounded === true) {
      // One boundary: the port's own bounded write dedups, caps, waits and reports per kill_id.
      started.push(Promise.resolve(store.resumeKill(kill.kill_id)).then(() => undefined, () => undefined));
      continue;
    }
    if (tracked.has(kill.kill_id)) continue;
    const notBefore = cooldowns.get(kill.kill_id);
    if (notBefore !== undefined && nowMs < notBefore) continue;
    const pending = pendingByKill.get(kill.kill_id);
    if (pending !== undefined && pending.size > 0) continue;
    started.push(boundedResumeKill(store, kill.kill_id, nowMs).then(() => undefined));
  }
  // Every registration runs on its own track: a stalled one holds only its own kill_id, never the
  // others. The scan still awaits them so a failed resume is seen before it returns.
  await Promise.allSettled(started);
}

const POLL_MS = 1_000;
const HEARTBEAT_MS = 10_000;
const HELD_LEASE_RENEW_MS = 10_000;
const KILL_POLL_MS = 200;
const INCOMPLETE_MS = 500;

export interface SchedulerLoopDeps extends KillSlotStore, ResumeSweepStore {
  /** C2 answers asynchronously; a promise is delivered to the loop when it resolves. */
  listGoalsToAdvance(): readonly unknown[] | Promise<readonly unknown[]>;
  writeHeartbeat(): void;
  schedulerHealthy?(): boolean;
  advanceGoal?(goalId: string): void;
  renewLease?(goalId: string): void;
  renewAllHeldLeases?(): void;
}

export function createSchedulerLoops(deps: SchedulerLoopDeps): { tick(nowMs: number): void; wake(): void } {
  let lastPoll: number | undefined;
  let lastHeartbeat: number | undefined;
  let lastHeldRenew: number | undefined;
  let lastKill: number | undefined;
  let lastIncomplete: number | undefined;
  const due = (last: number | undefined, interval: number, nowMs: number): boolean => last === undefined || nowMs - last >= interval;
  const isolate = (run: () => void): void => {
    try {
      run();
    } catch {
      // One loop failing must not skip kill takeover or the rest of this tick.
    }
  };
  const advanceListed = (goals: readonly unknown[]): void => {
    for (const goal of goals) {
      const goalId = typeof goal === "string"
        ? goal
        : typeof goal === "object" && goal !== null && "goal_id" in goal
          ? (goal as { goal_id?: unknown }).goal_id
          : undefined;
      if (typeof goalId !== "string" || goalId.length === 0) continue;
      try {
        deps.renewLease?.(goalId);
        deps.advanceGoal?.(goalId);
      } catch {
        // A normal Goal failure must not skip kill takeover on this tick.
      }
    }
  };
  // A synchronous store is served before the call returns; an asynchronous one when its list
  // resolves. The result goes to the loop itself: a non-empty list is never a reason to list again.
  const pollGoals = (): void => {
    let listed: readonly unknown[] | Promise<readonly unknown[]>;
    try {
      listed = deps.listGoalsToAdvance();
    } catch {
      return;
    }
    if (isThenable(listed)) {
      void Promise.resolve(listed).then(advanceListed, () => undefined);
      return;
    }
    advanceListed(listed);
  };
  return {
    wake() {
      pollGoals();
    },
    tick(nowMs: number) {
      if (due(lastPoll, POLL_MS, nowMs)) {
        isolate(pollGoals);
        lastPoll = nowMs;
      }
      if (due(lastHeartbeat, HEARTBEAT_MS, nowMs)) {
        isolate(() => {
          if (deps.schedulerHealthy?.() !== false) deps.writeHeartbeat();
        });
        lastHeartbeat = nowMs;
      }
      if (due(lastHeldRenew, HELD_LEASE_RENEW_MS, nowMs)) {
        isolate(() => deps.renewAllHeldLeases?.());
        lastHeldRenew = nowMs;
      }
      // The kill slot and the resume of registered kills are independent: a slow takeover
      // (a stalled holder) must not delay a global kill whose requester is gone.
      if (due(lastKill, KILL_POLL_MS, nowMs)) {
        isolate(() => {
          void pollKillSlot(deps);
        });
        lastKill = nowMs;
      }
      if (due(lastIncomplete, INCOMPLETE_MS, nowMs)) {
        isolate(() => {
          void resumeIncomplete(deps, nowMs);
        });
        lastIncomplete = nowMs;
      }
    },
  };
}
