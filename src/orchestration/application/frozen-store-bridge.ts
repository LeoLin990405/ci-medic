// Maps frozen C2 EventStore ports to scheduler advance and turn transaction shapes.
// Two contracts meet here and they count differently: a C4 cursor is inclusive (cursor 0 means
// "from seq 1"), while C2 `readEvents(goal_id, after_seq, limit)` is exclusive (store-port.md:36).
import { c1DraftFromFlat } from "./c1-event-draft.js";
import { watermarkStoreKey, type EmergencyFacts, type EmergencyWorkerTask, type StoredEvent } from "./scheduler.js";
import type { SystemLoopObservation } from "./guards.js";
import type { DueTimerRow, GoalTx, TxState } from "./turn.js";
import { combineAbortSignals, type TxAbortSignal } from "./tx-abort.js";

export interface FrozenLease {
  holder: string;
  epoch: number;
}

export interface FrozenWireStore {
  readEvents?(goalId: string, afterSeq: number, limit: number, signal?: { readonly aborted?: boolean }): unknown;
  readSnapshot?(goalId: string): unknown;
  noteDelivery?(
    goalId: string,
    lease: FrozenLease,
    consumer: string,
    goalSeq: number,
    signal?: { readonly aborted?: boolean },
  ): { count: number; consumed?: boolean } | Promise<{ count: number; consumed?: boolean }>;
  withGoalTx<T>(
    goalId: string,
    lease: FrozenLease,
    run: (tx: FrozenGoalTx) => T | Promise<T>,
    signal?: { readonly aborted?: boolean },
  ): T | Promise<T>;
  withEmergencyTx?<T>(
    goalId: string,
    lease: FrozenLease,
    run: (tx: FrozenEmergencyTx) => T | Promise<T>,
    signal?: { readonly aborted?: boolean },
  ): T | Promise<T>;
  countRecentEvents?(
    goalId: string,
    windowS: number,
    filter: { exclude_types: string[] },
  ): { count: number } | Promise<{ count: number }>;
  getGoal?(goalId: string): unknown;
  getTask?(taskId: string): unknown;
  /** The command row: `spawn_intent_at` is the trace an emergency stop must know about (R22). */
  getCommand?(outboxId: string): unknown;
  findCommandByIdemKey?(idemKey: string): unknown;
  listGoalsToAdvance?(holder?: string, limit?: number): unknown;
  assertCommandLive?(
    outboxId: string,
    token: string,
    opts?: { lock?: boolean },
  ): unknown;
  beginSpawn?(outboxId: string, token: string): unknown;
  appendCommandEvents?(outboxId: string, token: string, drafts: readonly unknown[]): unknown;
}

/** C2 `readEvents` never returns more than 500 rows. */
const READ_PAGE_MAX = 500;

/** C4-GRD-02 (b): the event-rate window and the one event type it does not count. */
const LOOP_WINDOW_S = 60;
const LOOP_EXCLUDED_TYPES: readonly string[] = ["worker.output"];

/** Inclusive C4 start → exclusive C2 boundary: cursor 0 asks for everything after 0. */
export function afterSeqOf(fromSeq: number): number {
  return Math.max(0, fromSeq - 1);
}

function recordOf(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : undefined;
}

function textOf(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

function payloadOf(event: StoredEvent): Record<string, unknown> {
  return recordOf(event.payload) ?? {};
}

export interface FrozenGoalTx {
  appendEvents(drafts: readonly unknown[]): unknown;
  updateGoalProjection?(patch: unknown): unknown;
  upsertTaskProjection?(task: unknown): unknown;
  enqueueCommand?(command: unknown): unknown;
  scheduleTimer?(timer: unknown): unknown;
  cancelTimer?(key: string): unknown;
  dueTimers?(): unknown;
  markTimerFired?(key: string, generation?: unknown): unknown;
  getCursor?(consumer: string): unknown;
  advanceCursor?(consumer: string, seq: number): unknown;
  now?(): unknown;
  readGoal?(): unknown;
  listTasks?(): unknown;
}

export interface FrozenEmergencyTx {
  deadLetter?(consumer: string, goalSeq: number, detector: string): unknown;
  appendEvents(drafts: readonly unknown[]): unknown;
  enqueueCommand?(command: unknown): unknown;
  updateGoalProjection?(patch: unknown): unknown;
  advanceCursor?(consumer: string, seq: number): unknown;
}

function asSeq(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (typeof value === "string" && /^[0-9]+$/.test(value)) {
    const parsed = Number(value);
    if (Number.isSafeInteger(parsed)) return parsed;
  }
  return undefined;
}

function asStoredEvent(value: unknown): StoredEvent | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as { goal_seq?: unknown; type?: unknown };
  const seq = asSeq(record.goal_seq);
  if (seq === undefined || typeof record.type !== "string") return undefined;
  if (record.goal_seq === seq) return value as StoredEvent;
  return { ...(value as StoredEvent), goal_seq: seq };
}

function asStoredEvents(value: unknown): StoredEvent[] {
  if (!Array.isArray(value)) return [];
  const rows: StoredEvent[] = [];
  for (const item of value) {
    const row = asStoredEvent(item);
    if (row !== undefined) rows.push(row);
  }
  return rows;
}

async function goalKillRequested(tx: FrozenGoalTx): Promise<boolean> {
  if (typeof tx.readGoal !== "function") return false;
  const goal = await Promise.resolve(tx.readGoal());
  if (typeof goal !== "object" || goal === null) return false;
  return (goal as { kill_requested?: unknown }).kill_requested === true;
}

async function frozenAppend(
  tx: FrozenGoalTx & { append?: (event: StoredEvent) => unknown },
  event: StoredEvent,
  knownSecrets?: readonly string[],
): Promise<StoredEvent | undefined> {
  if (typeof tx.append === "function") {
    return asStoredEvent(await Promise.resolve(tx.append(event)));
  }
  const raw = event as unknown as Record<string, unknown>;
  const drafted = typeof raw["payload"] === "object" && raw["payload"] !== null
    && typeof raw["type"] === "string"
    && typeof raw["v"] === "number"
    && typeof raw["actor"] === "string"
    && typeof raw["idem_key"] === "string"
    ? raw
    : c1DraftFromFlat(raw, knownSecrets);
  const rows = await Promise.resolve(tx.appendEvents([drafted]));
  const list = asStoredEvents(rows);
  const row = list[0];
  if (row === undefined) return undefined;
  if (typeof (row as { ts?: unknown }).ts === "string") return row;
  const now = typeof tx.now === "function" ? await Promise.resolve(tx.now()) : undefined;
  if (typeof now === "string") return { ...row, ts: now };
  return row;
}

/** The Goal fields C2 `updateGoalProjection` accepts (store-port.md:21). */
const GOAL_PROJECTION_FIELDS = ["state", "size", "outcome", "stop_reason", "spent", "needs_turn"] as const;

/**
 * Write a projection as C2 rows: `updateGoalProjection` with the Goal fields only, then one
 * `upsertTaskProjection` per Task. An emergency projection is the terminal shape
 * `stopped/<reason>/emergency` (C2-PORT-04, C2-GUARD-01), not C4's facts record.
 */
async function writeProjectionRows(
  tx: { updateGoalProjection?(patch: unknown): unknown; upsertTaskProjection?(task: unknown): unknown },
  projection: unknown,
  source: "normal" | "emergency",
): Promise<void> {
  const record = typeof projection === "object" && projection !== null ? (projection as Record<string, unknown>) : undefined;
  const patch: Record<string, unknown> = {};
  if (source === "emergency") {
    patch.state = "stopped";
    patch.stop_reason = typeof record?.["reason"] === "string" ? record["reason"] : "internal_error";
  } else {
    for (const key of GOAL_PROJECTION_FIELDS) {
      if (record !== undefined && key in record && record[key] !== null && record[key] !== undefined) patch[key] = record[key];
    }
  }
  patch.projection_source = source;
  await Promise.resolve(tx.updateGoalProjection?.(patch));
  const tasks = Array.isArray(record?.["tasks"]) ? (record["tasks"] as readonly unknown[]) : [];
  for (const task of tasks) await Promise.resolve(tx.upsertTaskProjection?.(task));
}

function bridgeGoalTx(
  tx: FrozenGoalTx,
  kill: boolean,
): import("./scheduler.js").GoalTx {
  return {
    append(event) {
      return frozenAppend(tx, event);
    },
    async enqueue(command) {
      return Promise.resolve(tx.enqueueCommand?.(command));
    },
    killRequested() {
      return kill;
    },
    async writeProjection(projection, source) {
      const legacy = tx as { writeProjection?: (value: unknown, src: string) => unknown };
      if (typeof legacy.writeProjection === "function") await Promise.resolve(legacy.writeProjection(projection, source));
      else await writeProjectionRows(tx, projection, source === "emergency" ? "emergency" : "normal");
    },
    async writeCursor(cursor) {
      const legacy = tx as { writeCursor?: (value: number) => unknown };
      if (typeof legacy.writeCursor === "function") await Promise.resolve(legacy.writeCursor(cursor));
      else await Promise.resolve(tx.advanceCursor?.("scheduler", cursor));
    },
    dueTimers() {
      return Promise.resolve(tx.dueTimers?.() ?? []).then((due) => due as import("./scheduler.js").DueTimer[]);
    },
    async markTimerFired(key, generation) {
      await Promise.resolve(tx.markTimerFired?.(key, generation));
    },
    async cancelTimer(key) {
      await Promise.resolve(tx.cancelTimer?.(key));
    },
    async startTimer(timer) {
      await Promise.resolve(tx.scheduleTimer?.(timer));
    },
    ...(typeof tx.getCursor === "function"
      ? {
          // R19-03: the persisted consumer cursor, read under the Goal row lock this transaction holds.
          getCursor(consumer: string) {
            return Promise.resolve(tx.getCursor?.(consumer));
          },
        }
      : {}),
    ...(typeof tx.readGoal === "function"
      ? {
          readGoal() {
            return Promise.resolve(tx.readGoal?.());
          },
        }
      : {}),
  };
}

function requireEmergencyTxPorts(etx: FrozenEmergencyTx): void {
  if (typeof etx.deadLetter !== "function"
    || typeof etx.enqueueCommand !== "function"
    || typeof etx.updateGoalProjection !== "function"
    || typeof etx.advanceCursor !== "function") {
    throw Object.assign(new Error("emergency tx port required"), { code: "TxPortRequired" });
  }
}

function bridgeEmergencyTx(etx: FrozenEmergencyTx, knownSecrets?: readonly string[]): import("./scheduler.js").GoalTx {
  requireEmergencyTxPorts(etx);
  const enqueueCommandPort = etx.enqueueCommand!.bind(etx);
  const deadLetterPort = etx.deadLetter!.bind(etx);
  const advanceCursorPort = etx.advanceCursor!.bind(etx);
  return {
    async append(event) {
      const raw = event as unknown as Record<string, unknown>;
      const drafted = typeof raw["payload"] === "object" && raw["payload"] !== null
        && typeof raw["type"] === "string"
        && typeof raw["actor"] === "string"
        && typeof raw["idem_key"] === "string"
        ? raw
        : c1DraftFromFlat(raw, knownSecrets);
      const merged = { ...drafted };
      for (const key of [
        "level", "detector", "observed", "threshold", "detail", "turn_id", "task_id", "reason", "summary",
      ] as const) {
        if (Object.prototype.hasOwnProperty.call(raw, key)) merged[key] = raw[key];
      }
      const rows = await Promise.resolve(etx.appendEvents([merged]));
      const first = asStoredEvents(rows)[0];
      if (first === undefined) {
        throw Object.assign(new Error("emergency append failed"), { code: "EmergencyAppendFailed" });
      }
      return first;
    },
    async enqueue(command) {
      await Promise.resolve(enqueueCommandPort(command));
    },
    async deadLetter(row) {
      await Promise.resolve(deadLetterPort("scheduler", row.seq, row.detector));
    },
    async writeProjection(projection, source) {
      await writeProjectionRows(etx, projection, source === "emergency" ? "emergency" : "normal");
    },
    async writeCursor(cursor) {
      await Promise.resolve(advanceCursorPort("scheduler", cursor));
    },
  };
}

/** The timers the persisted events show as scheduled and not yet released (C3 rows 1, 4, 27, 30). */
function activeTimerKeysOf(events: readonly StoredEvent[]): string[] {
  const keys = new Set<string>();
  for (const event of events) {
    const payload = payloadOf(event);
    const taskId = textOf(payload["task_id"]);
    const turnId = textOf(payload["turn_id"]);
    switch (event.type) {
      case "goal.received":
        keys.add("goal:wallclock");
        break;
      case "agent.turn.started":
        if (turnId !== undefined) keys.add(`turn:${turnId}`);
        break;
      case "agent.decision":
      case "agent.turn.failed":
        if (turnId !== undefined) keys.delete(`turn:${turnId}`);
        break;
      case "worker.started":
        if (taskId !== undefined) keys.add(`worker:${taskId}`);
        break;
      case "worker.exited":
        if (taskId !== undefined) keys.delete(`worker:${taskId}`);
        break;
      case "task.created":
        if (payload["role"] === "reviewer" && taskId !== undefined) keys.add(`review:${taskId}`);
        break;
      case "review.passed":
      case "review.rejected":
        if (taskId !== undefined) keys.delete(`review:${taskId}`);
        break;
      case "timer.fired": {
        const timerKey = textOf(payload["timer_key"]) ?? textOf(event.timer_key);
        if (timerKey !== undefined) keys.delete(timerKey);
        break;
      }
      case "goal.finished":
      case "goal.stopped":
        keys.clear();
        break;
      default:
        break;
    }
  }
  return [...keys];
}

/**
 * Emergency facts from persisted facts only (R29, C4-SCH-03c): every Worker task whose
 * `start_worker` was enqueued and that has no `worker.exited` — including one whose start command
 * is already dead — with its workspace, its handle and whether a spawn intent was recorded.
 */
export async function readEmergencyFactsOf(store: FrozenWireStore, goalId: string): Promise<EmergencyFacts> {
  const events = await readEventsPaged(store, goalId);
  const workers = new Map<string, {
    task_id: string;
    workspace_ref: string;
    handle: string | null;
    started: boolean;
    exited: boolean;
    command_id?: string | undefined;
    outbox_id?: string | undefined;
  }>();
  for (const event of events) {
    const payload = payloadOf(event);
    const taskId = textOf(payload["task_id"]);
    const task = taskId !== undefined ? workers.get(taskId) : undefined;
    switch (event.type) {
      case "task.created":
        if (payload["role"] === "worker" && taskId !== undefined) {
          workers.set(taskId, {
            task_id: taskId,
            workspace_ref: textOf(payload["workspace_ref"]) ?? `ws/${taskId}`,
            handle: null,
            started: false,
            exited: false,
          });
        }
        break;
      case "outbox.enqueued":
        if (payload["kind"] === "start_worker" && task !== undefined) {
          task.command_id = textOf(payload["idem_key"]) ?? textOf(event.idem_key) ?? `start_worker:${taskId}`;
          task.outbox_id = textOf(payload["outbox_id"]);
        }
        break;
      case "worker.started":
        if (task !== undefined) {
          task.started = true;
          const handle = payload["handle"];
          if (typeof handle === "string") task.handle = handle;
          else if (typeof handle === "object" && handle !== null) task.handle = JSON.stringify(handle);
        }
        break;
      case "worker.exited":
        if (task !== undefined) task.exited = true;
        break;
      default:
        break;
    }
  }
  const open: EmergencyWorkerTask[] = [];
  for (const task of workers.values()) {
    if (task.exited) continue;
    // R18-02: reconcile against the authoritative command row when the event stream lacks the
    // outbox.enqueued, so an already-enqueued Worker is never missed by emergency cleanup.
    if (task.outbox_id === undefined && typeof store.findCommandByIdemKey === "function") {
      const row = recordOf(await Promise.resolve(store.findCommandByIdemKey(`start_worker:${task.task_id}`)));
      const oid = textOf(row?.["outbox_id"]);
      if (oid !== undefined) {
        task.outbox_id = oid;
        task.command_id = textOf(row?.["idem_key"]) ?? `start_worker:${task.task_id}`;
      }
    }
    if (task.outbox_id === undefined) continue;
    let hasSpawnIntent = task.started;
    if (!hasSpawnIntent && typeof store.getCommand === "function") {
      const row = recordOf(await Promise.resolve(store.getCommand(task.outbox_id)));
      hasSpawnIntent = row?.["spawn_intent_at"] != null;
    }
    open.push({
      task_id: task.task_id,
      workspace_ref: task.workspace_ref,
      handle: task.handle,
      has_spawn_intent: hasSpawnIntent,
      command_id: task.command_id,
      outbox_id: task.outbox_id,
    });
  }
  let activeTimerKeys = activeTimerKeysOf(events);
  const storeAny = store as { listTimers?: (goalId: string) => unknown };
  if (typeof storeAny.listTimers === "function") {
    const listed = await Promise.resolve(storeAny.listTimers(goalId));
    const keys: string[] = [];
    if (Array.isArray(listed)) {
      for (const row of listed) {
        if (typeof row === "string") keys.push(row);
        else if (typeof row === "object" && row !== null && typeof (row as { key?: unknown }).key === "string") {
          keys.push((row as { key: string }).key);
        }
      }
    }
    activeTimerKeys = keys.sort();
  }
  return { open_worker_tasks: open, active_timer_keys: activeTimerKeys };
}

/** Hops from the event at `seq` back to the event without a cause; 0 when the chain cannot be followed. */
function causationDepthOf(events: readonly StoredEvent[], seq: number): number {
  const byId = new Map<string, StoredEvent>();
  for (const event of events) {
    if (typeof event.id === "string") byId.set(event.id, event);
  }
  let current: StoredEvent | undefined = events.find((event) => event.goal_seq === seq);
  if (current === undefined) return 0;
  let depth = 0;
  const seen = new Set<number>();
  for (;;) {
    const cause = current.causation_id;
    if (cause === null || cause === undefined) return depth;
    const next = byId.get(cause);
    if (next === undefined || seen.has(next.goal_seq)) return 0;
    seen.add(next.goal_seq);
    depth += 1;
    current = next;
  }
}

/**
 * L3 observation (C4-GRD-02): the store counts the minute; the chain depth comes from the
 * events this advance already read. Only an event that is not among them costs a read.
 */
async function observeLoopOf(
  store: FrozenWireStore,
  goalId: string,
  seq: number,
  seen: Map<number, StoredEvent>,
): Promise<SystemLoopObservation> {
  const recent = typeof store.countRecentEvents === "function"
    ? await Promise.resolve(store.countRecentEvents(goalId, LOOP_WINDOW_S, { exclude_types: [...LOOP_EXCLUDED_TYPES] }))
    : undefined;
  // The causes of an event precede it: a row the advance has not read costs the history up to it.
  const events = seen.has(seq)
    ? [...seen.values()].sort((left, right) => left.goal_seq - right.goal_seq)
    : await readEventsPaged(store, goalId, 1, READ_PAGE_MAX, seq);
  if (!seen.has(seq)) for (const row of events) seen.set(row.goal_seq, row);
  return {
    causationDepth: causationDepthOf(events, seq),
    recentEventCount: typeof recent?.count === "number" ? recent.count : 0,
    deliveryCount: 0,
  };
}

export function createFrozenAdvanceStore(
  store: FrozenWireStore,
  lease: FrozenLease,
  faults?: { hit(point: string): void },
  knownSecrets?: readonly string[],
  leaseWritable?: () => boolean,
  leaseAbortSignal?: () => TxAbortSignal | undefined,
): {
  readEvents(goalId: string, fromSeq: number, limit: number, signal?: { readonly aborted?: boolean }): StoredEvent[] | Promise<StoredEvent[]>;
  noteDelivery(goalId: string, seq: number): { count: number; consumed?: boolean } | undefined | Promise<{ count: number; consumed?: boolean } | undefined>;
  withGoalTx(
    goalId: string,
    run: (tx: import("./scheduler.js").GoalTx) => void | Promise<void> | unknown,
  ): string | unknown | Promise<string | unknown>;
  withEmergencyTx(goalId: string, run: (tx: import("./scheduler.js").GoalTx) => void | Promise<void>): void | Promise<void>;
  readEmergencyFacts(goalId: string): Promise<EmergencyFacts>;
  observeLoop(goalId: string, seq: number): Promise<SystemLoopObservation>;
  faults?: { hit(point: string): void };
  knownSecrets?: readonly string[];
  onCommitted?(
    goalId: string,
    events: readonly StoredEvent[],
    committed?: { state: unknown; cursor: number },
  ): void | Promise<void>;
} {
  // Every row this advance read through the adapter, by seq: the fold already has them.
  const seen = new Map<number, StoredEvent>();
  const adapter: {
    readEvents(goalId: string, fromSeq: number, limit: number, signal?: { readonly aborted?: boolean }): Promise<StoredEvent[]>;
    noteDelivery(goalId: string, seq: number): Promise<{ count: number; consumed?: boolean } | undefined>;
    withGoalTx(
      goalId: string,
      run: (tx: import("./scheduler.js").GoalTx) => void | Promise<void> | unknown,
    ): Promise<string | unknown>;
    withEmergencyTx(goalId: string, run: (tx: import("./scheduler.js").GoalTx) => void | Promise<void>): Promise<void>;
    readEmergencyFacts(goalId: string): Promise<EmergencyFacts>;
    observeLoop(goalId: string, seq: number): Promise<SystemLoopObservation>;
    faults?: { hit(point: string): void };
    knownSecrets?: readonly string[];
    onCommitted?(
      goalId: string,
      events: readonly StoredEvent[],
      committed?: { state: unknown; cursor: number },
    ): void | Promise<void>;
  } = {
    /** `fromSeq` is inclusive (the C4 cursor + 1); the store is asked for everything after `fromSeq - 1`. */
    async readEvents(goalId: string, fromSeq: number, limit: number, signal?: { readonly aborted?: boolean }) {
      // R23-01: an aborted kill deadline rejects the page before and after the store read, so a
      // late wake of a fenced epoch never folds or commits.
      const aborted = (): boolean => signal?.aborted === true;
      if (aborted()) throw Object.assign(new Error("aborted"), { code: "Aborted" });
      const size = Math.min(Math.max(1, limit), READ_PAGE_MAX);
      const raw = await Promise.resolve(store.readEvents?.(goalId, afterSeqOf(fromSeq), size, signal) ?? []);
      if (aborted()) throw Object.assign(new Error("aborted"), { code: "Aborted" });
      const rows = asStoredEvents(raw).filter((event) => event.goal_seq >= fromSeq);
      for (const row of rows) seen.set(row.goal_seq, row);
      return rows;
    },
    async noteDelivery(goalId: string, seq: number, signal?: { readonly aborted?: boolean }) {
      const composite = combineAbortSignals(signal, leaseAbortSignal?.());
      try {
        const merged = composite.signal;
        const assertWritable = (): void => {
          if (leaseWritable !== undefined && !leaseWritable()) {
            throw Object.assign(new Error("lease lost"), { code: "LeaseLost" });
          }
          if (merged?.aborted === true) {
            throw Object.assign(new Error("aborted"), { code: "Aborted" });
          }
        };
        assertWritable();
        const noted = await Promise.resolve(
          store.noteDelivery?.(goalId, lease, "scheduler", seq, merged),
        );
        assertWritable();
        if (noted === undefined) return undefined;
        // R19-03: `consumed` is part of the frozen receipt (C2-GUARD-01): the cursor already passed
        // this event, so the delivery belongs to a batch another advance of this Goal has consumed.
        return {
          count: typeof noted.count === "number" ? noted.count : 1,
          ...(noted.consumed === true ? { consumed: true } : {}),
        };
      } finally {
        composite.dispose();
      }
    },
    async withGoalTx(
      goalId: string,
      run: (tx: import("./scheduler.js").GoalTx) => void | Promise<void> | unknown,
      signal?: { readonly aborted?: boolean },
    ) {
      const composite = combineAbortSignals(signal, leaseAbortSignal?.());
      try {
        const merged = composite.signal;
        const assertWritable = (): void => {
          if (leaseWritable !== undefined && !leaseWritable()) {
            throw Object.assign(new Error("lease lost"), { code: "LeaseLost" });
          }
          if (merged?.aborted === true) {
            throw Object.assign(new Error("aborted"), { code: "Aborted" });
          }
        };
        assertWritable();
        const outcome = await Promise.resolve(
          store.withGoalTx(goalId, lease, async (tx) => {
            const lockSignal = signal as { _clearLockTimer?: () => void } | undefined;
            lockSignal?._clearLockTimer?.();
            assertWritable();
            const kill = await goalKillRequested(tx);
            const bridged = bridgeGoalTx(tx, kill);
            const value = await Promise.resolve(run(bridged));
            assertWritable();
            return value;
          }, merged),
        );
        assertWritable();
        if (typeof outcome === "string") return outcome;
        if (outcome !== undefined) return outcome;
        return "committed";
      } finally {
        composite.dispose();
      }
    },
    async withEmergencyTx(
      goalId: string,
      run: (tx: import("./scheduler.js").GoalTx) => void | Promise<void>,
      signal?: { readonly aborted?: boolean },
    ) {
      if (typeof store.withEmergencyTx !== "function") {
        throw Object.assign(new Error("emergency tx required"), { code: "EmergencyTxRequired" });
      }
      const composite = combineAbortSignals(signal, leaseAbortSignal?.());
      try {
        const merged = composite.signal;
        const assertWritable = (): void => {
          if (leaseWritable !== undefined && !leaseWritable()) {
            throw Object.assign(new Error("lease lost"), { code: "LeaseLost" });
          }
          if (merged?.aborted === true) {
            throw Object.assign(new Error("aborted"), { code: "Aborted" });
          }
        };
        assertWritable();
        await Promise.resolve(
          store.withEmergencyTx(goalId, lease, async (etx) => {
            assertWritable();
            const bridged = bridgeEmergencyTx(etx, knownSecrets);
            await Promise.resolve(run(bridged));
            assertWritable();
          }, merged),
        );
        assertWritable();
      } finally {
        composite.dispose();
      }
    },
    readEmergencyFacts(goalId: string) {
      return readEmergencyFactsOf(store, goalId);
    },
    observeLoop(goalId: string, seq: number) {
      return observeLoopOf(store, goalId, seq, seen);
    },
  };
  if (faults !== undefined) adapter.faults = faults;
  if (knownSecrets !== undefined) adapter.knownSecrets = knownSecrets;
  // R23-05: every adapter of one frozen store shares its committed-cursor watermark.
  (adapter as Record<symbol, unknown>)[watermarkStoreKey] = store;
  return adapter;
}

/**
 * Read the whole event stream from the inclusive `fromSeq` in pages of at most 500, asking the
 * store for everything after the last row read. The frozen port is always called with its three
 * arguments; a C2 implementation written with default parameters is not a different contract.
 */
export async function readEventsPaged(
  store: Pick<FrozenWireStore, "readEvents">,
  goalId: string,
  fromSeq = 1,
  pageSize = READ_PAGE_MAX,
  throughSeq = Number.MAX_SAFE_INTEGER,
  signal?: { readonly aborted?: boolean },
  /** R39-01: the rows observed so far, so a later page failure can keep the partial evidence. */
  onPage?: (rows: readonly StoredEvent[]) => void,
): Promise<StoredEvent[]> {
  const reader = store.readEvents;
  if (typeof reader !== "function") return [];
  const rows: StoredEvent[] = [];
  const size = Math.min(Math.max(1, pageSize), READ_PAGE_MAX);
  let afterSeq = afterSeqOf(fromSeq);
  const aborted = (): boolean => signal?.aborted === true;
  for (;;) {
    // R23-01: the kill read budget aborts this signal; every page boundary re-checks it so a hung
    // or late page of a fenced epoch throws instead of feeding the fold.
    if (aborted()) throw Object.assign(new Error("aborted"), { code: "Aborted" });
    const raw = await Promise.resolve(reader.call(store, goalId, afterSeq, size, signal));
    if (aborted()) throw Object.assign(new Error("aborted"), { code: "Aborted" });
    const page = asStoredEvents(raw).filter((event) => event.goal_seq > afterSeq && event.goal_seq <= throughSeq);
    if (page.length === 0) break;
    rows.push(...page);
    onPage?.(rows);
    const last = page[page.length - 1];
    if (last === undefined || page.length < size || last.goal_seq >= throughSeq) break;
    afterSeq = last.goal_seq;
  }
  return rows;
}

/** A C2 Goal transaction as the turn code's `tx`, plus the two reads a turn makes inside it. */
export type TurnTx = GoalTx & {
  /** The consumer cursor, read inside this transaction. */
  getCursor?(): unknown;
  /** The Goal row, read inside this transaction. */
  readGoal?(): unknown;
};

/**
 * A C2 Goal transaction as the turn code's `tx`: `append` returns the row the store persisted.
 * Without `state`, `readState()` answers from the Goal row the transaction reads; a caller that
 * arbitrates on the persisted stream (R7-06) does not call it at all.
 */
export function frozenTurnTx(
  tx: FrozenGoalTx,
  state?: {
    open_turn_id?: string | null;
    kill_requested?: boolean;
    terminal?: boolean;
    operator_kill_written?: boolean;
    knownSecrets?: readonly string[];
  },
): TurnTx {
  let killLoaded: boolean | undefined;
  const openTurnId = state?.open_turn_id ?? null;
  const killed = state?.kill_requested === true;
  const terminal = state?.terminal === true;
  const written = state?.operator_kill_written === true;
  const answered = (row: Record<string, unknown>): TxState => ({
    lease_valid: true,
    open_turn_id: openTurnId,
    kill_requested: row["kill_requested"] === true || killed,
    terminal: row["terminal"] === true || terminal,
    ...(written ? { operator_kill_written: true } : {}),
  });
  const bridged: TurnTx = {
    append(event) {
      const legacy = tx as { append?: (value: unknown) => unknown };
      if (typeof legacy.append === "function") return Promise.resolve(legacy.append(event));
      return frozenAppend(tx, event as StoredEvent, state?.knownSecrets);
    },
    readState() {
      if (killLoaded !== undefined) return answered({ kill_requested: killLoaded });
      return Promise.resolve(tx.readGoal?.()).then((goal) => {
        const record = typeof goal === "object" && goal !== null ? goal as Record<string, unknown> : {};
        killLoaded = record.kill_requested === true;
        return answered(record);
      });
    },
    ...(typeof tx.getCursor === "function"
      ? { getCursor: () => Promise.resolve(tx.getCursor?.("scheduler")) }
      : {}),
    ...(typeof tx.readGoal === "function"
      ? { readGoal: () => Promise.resolve(tx.readGoal?.()) }
      : {}),
    async dueTimers() {
      return (await Promise.resolve(tx.dueTimers?.() ?? [])) as DueTimerRow[];
    },
    markTimerFired(key, generation) {
      return Promise.resolve(tx.markTimerFired?.(key, generation));
    },
    cancelTimer(key) {
      return Promise.resolve(tx.cancelTimer?.(key));
    },
    enqueue(command) {
      return Promise.resolve(tx.enqueueCommand?.(command));
    },
    startTimer(timer) {
      return Promise.resolve(tx.scheduleTimer?.(timer));
    },
    writeProjection(projection, source) {
      const legacy = tx as { writeProjection?: (value: unknown, src: string) => unknown };
      if (typeof legacy.writeProjection === "function") return Promise.resolve(legacy.writeProjection(projection, source));
      return writeProjectionRows(tx, projection, source === "emergency" ? "emergency" : "normal");
    },
    writeCursor(cursor) {
      const legacy = tx as { writeCursor?: (value: number) => unknown };
      if (typeof legacy.writeCursor === "function") return Promise.resolve(legacy.writeCursor(cursor));
      return Promise.resolve(tx.advanceCursor?.("scheduler", cursor));
    },
  };
  return bridged;
}
