// Turn preflight and result arbitration. C3 and C5 are injected.
import { redact, writePipeline } from "../../shared-kernel/index.js";
import { causationDepthLimitOf, guardLevelIndex, openTurnOf, recordedGuardLevelOf } from "./advance-view.js";
import {
  assertDraftCausationDepth,
  causationIdForTimer,
  foldOutboxEnqueuedEvent,
  seedCausationMap,
  type StepResult,
  type StoredEvent,
} from "./scheduler.js";
import { GUARD_CAUSATION_DEPTH_MAX } from "./guards.js";
import { assertPayload } from "./seal.js";
import { effectTagOf } from "./effect-tags.js";

const TOKEN_FLOOR = 2_000;
const EVENT_ID = /^e_[0-9A-HJKMNP-TV-Z]{26}$/;
const POLICY_TOOLS = ["classify", "submit_plan", "dispatch", "retry", "replan", "finish", "stop"] as const;
const PHASE_TOOLS: Readonly<Record<string, readonly string[]>> = {
  classify: ["classify", "stop"],
  plan: ["submit_plan", "stop"],
  dispatch: ["dispatch", "stop"],
  finalize: ["finish", "stop"],
  recover: ["retry", "replan", "stop"],
};
const CASCADE_LIMIT = 16;
/** One turn transaction steps at most this many persisted events: the advance batch bound (C4-SCH-03). */
const TURN_BACKLOG_MAX = 200;
/** A settle deferred by a larger backlog is retried this many times, each after a full advance. */
const TURN_RETRY_MAX = 4;

export interface TurnEvent {
  type: string;
  reason?: string;
  turn_id?: string;
  phase?: string;
  attempt?: number;
  awaiting_seq?: number;
  prompt_version?: string;
  reserved_tokens?: number;
  name?: string;
  usage?: number | { input_tokens: number; output_tokens: number };
  decision?: unknown;
  dimension?: string;
  limit?: number;
  spent?: number;
  detail?: string;
  invalid_args_preview?: string | null;
  step?: number;
  tool?: string;
  args_preview?: string;
  ok?: boolean;
  result_preview?: string;
  decision_event_id?: string;
  flags?: readonly string[];
  rule?: string;
  overreach?: boolean;
  rejections_in_phase?: number;
  kind?: string;
  timer_key?: string;
  purpose?: string;
  ref?: string;
  generation?: number;
  idem_key?: string;
  causation_id?: string | null;
}

/** Why an in-flight turn is aborted. `reason` is what the runtime reads off the signal (C4-TURN-04). */
export type TurnAbortReason = "turn_timeout" | "kill" | "runaway" | "lease_lost" | "shutdown";

/** Node's `AbortSignal` satisfies this without a DOM lib. */
export interface TurnSignal {
  readonly aborted: boolean;
  readonly reason?: string;
  addEventListener(type: "abort", listener: () => void): void;
}

/** What the runtime reports for one tool call (C5 `TurnEvent`). */
export interface ToolReport {
  kind: "tool_called" | "tool_returned";
  step: number;
  tool: string;
  preview: string;
  /** A returned tool that failed; the C1 event records `ok`. */
  ok?: boolean;
}

export interface TurnRequest {
  goal_id: string;
  turn_id: string;
  phase: string;
  attempt: number;
  awaiting_seq: number;
  context: { prompt_version: string; system: string; user: string };
  allowed_tools: readonly string[];
  budget_remaining_tokens: number;
  deadline_ms: number;
  tool_mode: "normal" | "narrowed";
  signal: TurnSignal;
  /** Resolves once the report is committed; rejects when the write is refused (C4-TURN-02). */
  onEvent?: (event: ToolReport, sink_signal?: TurnSignal) => void | Promise<void>;
}

interface BuiltContext {
  prompt_version: string;
  allowed_tools?: readonly string[];
  context?: unknown;
  system?: string;
  user?: string;
}

/** What a transaction answers `readState()` with in simple mode. */
export interface TxState {
  lease_valid?: boolean;
  open_turn_id?: string | null;
  kill_requested?: boolean;
  terminal?: boolean;
  operator_kill_written?: boolean;
}

export interface DueTimerRow {
  key: string;
  purpose: string;
  ref: string;
  generation: number;
}

/** The transaction surface every turn write goes through: a synchronous test double or a bridged C2 transaction. */
export interface GoalTx {
  append(event: TurnEvent): unknown;
  /** The persisted turn state; a frozen store answers with a promise. */
  readState?(): TxState | Promise<TxState>;
  /** Every port below may answer with a promise; a frozen store does. */
  dueTimers?(): readonly DueTimerRow[] | Promise<readonly DueTimerRow[]>;
  markTimerFired?(key: string, generation?: number): unknown;
  cancelTimer?(key: string): unknown;
  enqueue?(command: unknown): unknown;
  startTimer?(timer: { key: string }): unknown;
  writeProjection?(projection: unknown, source: string): unknown;
  writeCursor?(cursor: number): unknown;
}

/** The transaction surface plus the two persisted reads a frozen store offers inside its transaction. */
export interface TurnReadTx extends GoalTx {
  /** The scheduler consumer cursor. */
  getCursor?(): unknown;
  /** The Goal row. */
  readGoal?(): unknown;
}

/**
 * The persisted facts one turn transaction read under the Goal row lock. C2 allocates every
 * `goal_seq` under that lock, so the stream cannot change while the transaction is open.
 */
export interface PersistedRead {
  /** The scheduler consumer cursor. */
  cursor: number;
  /**
   * The fold at exactly this `cursor`, when the reader computed it before (the same prefix of an
   * append-only stream always folds to the same state); otherwise the fold is rehydrated.
   */
  state?: unknown;
  /** The Goal row. */
  row: Record<string, unknown>;
  /** The whole event stream, in `goal_seq` order. */
  events: readonly StoredEvent[];
  /** The turn the events still record as open. */
  open_turn_id: string | null;
}

/** C3 and the frozen store as one turn transaction uses them under the Goal row lock. */
export interface PersistedFold {
  read(tx: TurnReadTx): Promise<PersistedRead>;
  /**
   * R30: note the delivery of each event about to be stepped, before it is stepped. A rejection
   * (a poisoned event) defers the whole transaction to the advance.
   */
  noteDeliveries(tx: GoalTx, events: readonly StoredEvent[]): Promise<void>;
  rehydrate(events: readonly StoredEvent[]): unknown;
  step(state: unknown, event: StoredEvent): StepResult;
  projection(state: unknown): unknown;
  /** A turn transaction moved the fold: the host's view of the Goal follows it. */
  folded?(state: unknown, cursor: number): void;
}

export interface PersistedTurnDeps extends PersistedFold {
  /** The view C4 arbitrates on: the projection of the caught-up fold and the Goal row. */
  view(input: { projection: unknown; events: readonly StoredEvent[]; row: Record<string, unknown>; cursor: number }): Partial<TurnView>;
  /** A backlog larger than one turn transaction: advance it in bounded batches so a retry fits. */
  advance?(): Promise<void>;
}

interface TurnView {
  goal_id: string;
  kill_requested: boolean;
  terminal: boolean;
  needs_turn: boolean;
  narrow_tools: boolean;
  phase: string;
  attempt: number;
  awaiting_seq: number;
  max_tokens: number;
  spent_tokens: number;
  max_agent_turns: number;
  spent_agent_turns: number;
  turn_token_reserve: number;
  turn_timeout_ms: number;
  /** R22-04: the Goal's tenant, read from goal.received; passed to the context builder. */
  tenant_id?: string;
}

export interface PrepareTurnDeps {
  view: TurnView;
  newTurnId: string;
  store: {
    withGoalTx(goalId: string, run: (tx: GoalTx) => void): void | Promise<void>;
    dueTimers?(goalId: string): readonly { key: string; purpose: string; ref: string; generation: number }[];
    log?(line: string): void;
    /** Asks C2 to write a registered kill's missing member event; `killId` is omitted when unknown. */
    resumeKill?(killId?: string): unknown;
  };
  builder: { build(input: unknown, signal?: TurnSignal): unknown | Promise<unknown> };
  /** C3 `allowedTools(foldedState)`, or a phase table. The caught-up state is the argument. */
  allowedTools?: (state: unknown) => readonly string[];
  runtime: {
    runTurn(
      request: TurnRequest,
      opts?: { signal?: TurnSignal; onEvent?: TurnRequest["onEvent"] },
    ): void | Promise<unknown>;
  };
  onEvent?: TurnRequest["onEvent"];
  catchUp?(view: TurnView): void;
  step?: SettleDeps["step"];
  policy?: SettleDeps["policy"];
  faults?: { pause(point: string): void | Promise<void>; hit?(point: string): void };
  gate?: TurnGate;
  knownSecrets?: readonly string[];
  /** Frozen store: every turn transaction arbitrates on the persisted state under the Goal row lock. */
  persisted?: PersistedTurnDeps;
  /**
   * R35-03: the full folded state for the out-of-lock `allowedTools` call. When absent and a
   * persisted port is present, `prepareTurn` reads that fold before building tools.
   */
  foldedState?: unknown;
}

export interface PrepareResult {
  started: boolean;
  /** Resolves once the turn's result was settled, dropped or given up on. */
  done?: Promise<SettleOutcome>;
  /** Abort the turn where the context builder and the runtime both see it (C4-TURN-04). */
  abort?: (reason: TurnAbortReason) => void;
}

export interface TurnGate {
  holds(goalId: string): boolean;
  hold(goalId: string, turnId?: string): void;
  /** Release this goal. A turn id releases only the latch held by that turn. */
  release(goalId: string, turnId?: string): void;
  releaseAll(): void;
  /** Register the abort of one open turn; the returned function forgets it once that turn is over. */
  track(goalId: string, abort: (reason: TurnAbortReason) => void): () => void;
  abortGoal(goalId: string, reason: TurnAbortReason): void;
  abortInFlight(reason: TurnAbortReason): void;
}

export function createTurnGate(): TurnGate {
  const open = new Map<string, string | undefined>();
  const aborts = new Map<string, Set<(reason: TurnAbortReason) => void>>();
  return {
    holds(goalId) {
      return open.has(goalId);
    },
    hold(goalId, turnId) {
      open.set(goalId, turnId);
    },
    release(goalId, turnId) {
      if (!open.has(goalId)) return;
      const held = open.get(goalId);
      if (turnId !== undefined && held !== undefined && held !== turnId) return;
      open.delete(goalId);
    },
    releaseAll() {
      open.clear();
    },
    track(goalId, abort) {
      const list = aborts.get(goalId);
      if (list === undefined) aborts.set(goalId, new Set([abort]));
      else list.add(abort);
      return () => {
        const current = aborts.get(goalId);
        current?.delete(abort);
        if (current !== undefined && current.size === 0) aborts.delete(goalId);
      };
    },
    abortGoal(goalId, reason) {
      const list = aborts.get(goalId);
      if (list === undefined) return;
      for (const abort of [...list]) abort(reason);
    },
    abortInFlight(reason) {
      for (const list of [...aborts.values()]) {
        for (const abort of [...list]) abort(reason);
      }
    },
  };
}

interface Abortable {
  abort(reason?: unknown): void;
  signal: { readonly aborted: boolean };
}

/**
 * One real `AbortController` per turn. The context builder, the runtime, the gate and the local
 * turn timer all hold the same `signal`, so an abort is seen where the work happens, with its
 * reason on the signal (C4-TURN-04).
 */
export function createTurnSignal(): { signal: TurnSignal; abort(reason: TurnAbortReason): void } {
  const Factory = (globalThis as { AbortController?: new () => Abortable }).AbortController;
  if (typeof Factory === "function") {
    const controller = new Factory();
    const signal = controller.signal as TurnSignal;
    return {
      signal,
      abort(reason) {
        if (!signal.aborted) controller.abort(reason);
      },
    };
  }
  // Without a global AbortController the same surface is kept, minus the event dispatch.
  const listeners = new Set<() => void>();
  const signal: { aborted: boolean; reason?: string; addEventListener(type: "abort", listener: () => void): void } = {
    aborted: false,
    addEventListener(_type, listener) {
      listeners.add(listener);
    },
  };
  return {
    signal,
    abort(reason) {
      if (signal.aborted) return;
      signal.aborted = true;
      signal.reason = reason;
      for (const listener of listeners) listener();
    },
  };
}

function persist(type: string, _goalId: string, payload: Record<string, unknown>, known?: readonly string[]): TurnEvent {
  const cleaned = assertPayload(type, payload, known);
  if (typeof cleaned !== "object" || cleaned === null || Array.isArray(cleaned)) {
    throw Object.assign(new Error("event schema /:type"), { code: "EventSchema" });
  }
  return { type, ...(cleaned as Record<string, unknown>) };
}

function isPromise(value: unknown): value is Promise<unknown> {
  return typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";
}

function errorCode(error: unknown): string {
  if (typeof error !== "object" || error === null || !("code" in error)) return "";
  const code = (error as { code: unknown }).code;
  return typeof code === "string" ? code : "";
}

/** The turn transaction cannot arbitrate yet: nothing was written and the advance goes first. */
function deferred(detail: string): Error {
  return Object.assign(new Error(`turn deferred: ${detail}`), { code: "TurnDeferred" });
}

function budgetEvent(view: TurnView): Record<string, unknown> | undefined {
  if (view.spent_agent_turns + 1 > view.max_agent_turns) {
    return { dimension: "agent_turns", limit: view.max_agent_turns, spent: view.spent_agent_turns };
  }
  if (tokenReserve(view) < TOKEN_FLOOR) {
    return { dimension: "tokens", limit: view.max_tokens, spent: view.spent_tokens };
  }
  return undefined;
}

function tokenReserve(view: TurnView): number {
  return Math.min(view.max_tokens - view.spent_tokens, view.turn_token_reserve);
}

function asToolList(value: unknown): readonly string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((tool): tool is string => typeof tool === "string");
}

function phaseTools(
  view: { phase: string; narrow_tools: boolean },
  injected?: (state: unknown) => readonly string[],
  state?: unknown,
): readonly string[] {
  const listed = injected !== undefined
    ? asToolList(injected(state ?? view))
    : [...(PHASE_TOOLS[view.phase] ?? [])];
  if (!view.narrow_tools) return [...listed];
  return listed.filter((tool) => tool === "finish" || tool === "stop");
}

/** Tools the builder named, kept only when they are inside the caught-up permission set. */
function grantTools(requested: readonly string[] | undefined, effective: readonly string[]): readonly string[] {
  if (requested === undefined) return [...effective];
  const allowed = new Set(effective);
  return requested.filter((tool) => allowed.has(tool));
}

function toolListEquals(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (left[index] !== right[index]) return false;
  }
  return true;
}

function isBuilt(value: unknown): value is BuiltContext {
  if (typeof value !== "object" || value === null) return false;
  const record = value as { prompt_version?: unknown; allowed_tools?: unknown; system?: unknown; user?: unknown };
  if (typeof record.prompt_version !== "string") return false;
  if (Array.isArray(record.allowed_tools)) return true;
  return typeof record.system === "string" && typeof record.user === "string";
}

function textOf(raw: unknown, key: string): string | undefined {
  if (typeof raw !== "object" || raw === null || !(key in raw)) return undefined;
  const value = (raw as Record<string, unknown>)[key];
  return typeof value === "string" ? value : undefined;
}

function runtimeContext(built: BuiltContext): { prompt_version: string; system: string; user: string } {
  const system = textOf(built.context, "system") ?? built.system ?? "";
  const user = textOf(built.context, "user") ?? built.user ?? "";
  return { prompt_version: built.prompt_version, system, user };
}

function assignedEventId(stored: unknown): string | undefined {
  if (typeof stored !== "object" || stored === null) return undefined;
  const id = (stored as { id?: unknown }).id;
  return typeof id === "string" && EVENT_ID.test(id) ? id : undefined;
}

function viewKillId(view: object): string | undefined {
  if (!Object.prototype.hasOwnProperty.call(view, "kill_id")) return undefined;
  const value = (view as { kill_id?: unknown }).kill_id;
  return typeof value === "string" ? value : undefined;
}

function asSettleView(view: TurnView): SettleDeps["view"] {
  const record = view as unknown as SettleDeps["view"];
  if (record.open_turn_id === undefined) record.open_turn_id = null;
  if (record.operator_kill_written === undefined) record.operator_kill_written = false;
  if (record.stop_reason === undefined) record.stop_reason = "";
  return record;
}

function bySeq(left: StoredEvent, right: StoredEvent): number {
  return left.goal_seq - right.goal_seq;
}

function duplicateOf(stored: unknown): boolean {
  return typeof stored === "object" && stored !== null && (stored as { duplicate?: unknown }).duplicate === true;
}

function sequenceOf(stored: unknown): number | undefined {
  if (typeof stored !== "object" || stored === null) return undefined;
  const seq = (stored as { goal_seq?: unknown }).goal_seq;
  return typeof seq === "number" ? seq : undefined;
}

/** The row a store returned for a draft; a store that answered without one keeps the draft's facts. */
function storedRow(stored: unknown, draft: TurnEvent, seq: number | undefined): StoredEvent {
  if (typeof stored === "object" && stored !== null && typeof (stored as { type?: unknown }).type === "string") {
    return stored as StoredEvent;
  }
  return { ...(draft as unknown as StoredEvent), goal_seq: seq ?? 0 };
}

/**
 * Run `body` in a Goal transaction. The callback hands the store the body's own promise, so a store
 * that commits when the callback's result resolves never commits before the body is done. A
 * synchronous test double that ignores the callback's result is still waited for through `started`.
 */
async function inGoalTx(
  store: { withGoalTx(goalId: string, run: (tx: GoalTx) => unknown): unknown },
  goalId: string,
  body: (tx: GoalTx) => void | Promise<void>,
): Promise<void> {
  let started: Promise<void> | undefined;
  const outcome = store.withGoalTx(goalId, (tx) => {
    started = Promise.resolve(body(tx));
    return started;
  });
  await Promise.resolve(outcome);
  if (started !== undefined) await started;
}

/** What every C3 call of one turn transaction steps on, and where the transaction writes. */
interface FoldPorts {
  view: { goal_id: string; kill_requested: boolean; terminal: boolean };
  step?: (state: unknown, event: TurnEvent) => unknown;
  store: { log?(line: string): void };
  knownSecrets?: readonly string[];
  persisted?: PersistedFold;
  causationById?: Map<string, string | null>;
  maxDepth?: number;
}

/** The fold of one open turn transaction. */
interface TurnFold {
  /** The C3 state after everything stepped so far. */
  state: unknown;
  /** The last `goal_seq` that was stepped. */
  cursor: number;
  /** This transaction appended and stepped an event of its own. */
  appended: boolean;
  /** The stream of this transaction: what the lock showed, plus what was appended since. */
  events: StoredEvent[];
}

function stepOf(ports: FoldPorts, state: unknown, event: TurnEvent | StoredEvent): unknown {
  if (ports.step !== undefined) return ports.step(state, event as TurnEvent);
  if (ports.persisted !== undefined) return ports.persisted.step(state, event as StoredEvent);
  return undefined;
}

interface StepFold {
  terminal: boolean;
  state: unknown;
  effects: unknown[];
}

function projectionTerminal(state: unknown, projection?: (value: unknown) => unknown): boolean {
  if (typeof state === "object" && state !== null) {
    const record = state as { terminal?: unknown; phase?: unknown; state?: unknown };
    if (record.terminal === true) return true;
    if (record.phase === "finished" || record.phase === "stopped") return true;
    if (record.state === "finished" || record.state === "stopped") return true;
  }
  if (projection !== undefined) {
    const projected = projection(state);
    if (projected === "finished" || projected === "stopped") return true;
    if (typeof projected === "object" && projected !== null) {
      const row = projected as { state?: unknown; phase?: unknown };
      if (row.state === "finished" || row.state === "stopped") return true;
      if (row.phase === "finished" || row.phase === "stopped") return true;
    }
  }
  return false;
}

function stepOutcome(value: unknown, fallback: unknown, projection?: (value: unknown) => unknown): StepFold {
  if (typeof value !== "object" || value === null) return { terminal: false, state: fallback, effects: [] };
  const record = value as { terminal?: unknown; state?: unknown; effects?: unknown };
  const machine = "state" in record || "effects" in record;
  if (!machine) return { terminal: record.terminal === true, state: fallback, effects: [] };
  const state = "state" in record ? record.state : fallback;
  const effects = Array.isArray(record.effects) ? record.effects : [];
  const stateTerminal = typeof state === "object" && state !== null && (state as { terminal?: unknown }).terminal === true;
  const terminal = record.terminal === true || stateTerminal || projectionTerminal(state, projection);
  return { terminal, state, effects };
}

interface SeqBox {
  seq?: number;
}

/** Step one event on the fold and cascade what it emits (C3 V-13: one effect at a time). */
async function stepStored(ports: FoldPorts, tx: GoalTx, fold: TurnFold, box: SeqBox, event: StoredEvent): Promise<void> {
  const projection = ports.persisted?.projection;
  const stepped = stepOutcome(stepOf(ports, fold.state, event), fold.state, projection);
  if (stepped.terminal) ports.view.terminal = true;
  fold.state = stepped.state;
  if (stepped.effects.length > 0) {
    fold.state = (await foldEffects(stepped.effects, ports, tx, fold, fold.state, box, event)).state;
  }
}

/**
 * Under the Goal row lock: note the delivery of every event after the cursor, rehydrate the fold
 * at the cursor and step each of them exactly once, in `goal_seq` order, cascading their effects
 * (C4-TURN-01, C4-TURN-03). More unfolded events than one turn transaction may step defer it to
 * the advance, which folds them in bounded batches; the cursor never passes an unfolded event.
 */
async function catchUpUnderLock(ports: FoldPorts, tx: GoalTx, fold: TurnFold, box: SeqBox, read: PersistedRead): Promise<StoredEvent[]> {
  const persisted = ports.persisted;
  if (persisted === undefined) throw new Error("persisted turn deps required");
  const events = [...read.events].sort(bySeq);
  const backlog: StoredEvent[] = [];
  let expected = read.cursor + 1;
  for (const event of events) {
    if (event.goal_seq < expected) continue;
    if (event.goal_seq !== expected || backlog.length >= TURN_BACKLOG_MAX) break;
    backlog.push(event);
    expected += 1;
  }
  const unfolded = events.filter((event) => event.goal_seq > read.cursor).length;
  if (backlog.length !== unfolded) throw deferred("backlog");
  fold.state = read.state ?? persisted.rehydrate(events.filter((event) => event.goal_seq <= read.cursor));
  fold.cursor = read.cursor;
  fold.events = events;
  if (backlog.length === 0) return backlog;
  // INV-GOAL-6: while the Goal is killed, a stepped event enqueues stop commands only.
  ports.view.kill_requested = ports.view.kill_requested || read.row["kill_requested"] === true;
  await persisted.noteDeliveries(tx, backlog);
  const projection = ports.persisted?.projection;
  const orderedEffects: { effect: unknown; trigger: StoredEvent }[] = [];
  for (const event of backlog) {
    fold.events.push(event);
    const stepped = stepOutcome(stepOf(ports, fold.state, event), fold.state, projection);
    if (stepped.terminal) ports.view.terminal = true;
    fold.state = stepped.state;
    ports.view.kill_requested = ports.view.kill_requested || event.type === "operator.kill";
    fold.cursor = Math.max(fold.cursor, event.goal_seq);
    const enqueueEffects: unknown[] = [];
    for (const effect of stepped.effects) {
      if (effectKind(effect) === "enqueue") enqueueEffects.push(effect);
      else orderedEffects.push({ effect, trigger: event });
    }
    for (const effect of enqueueEffects) orderedEffects.push({ effect, trigger: event });
  }
  for (const item of orderedEffects) {
    fold.state = (await applyEffect(item.effect, ports, tx, fold, box, fold.state, 0, item.trigger)).state;
  }
  return backlog;
}

interface Appended {
  stored: unknown;
  /** The idempotency key was already in the stream: the event is not stepped a second time. */
  duplicate: boolean;
}

function recordStoredCausation(map: Map<string, string | null> | undefined, stored: StoredEvent | undefined): void {
  if (map === undefined || stored === undefined || typeof stored.id !== "string") return;
  map.set(stored.id, stored.causation_id ?? null);
}

/** Append one event the turn authored; the sequence the store assigned is noted for the cursor. */
async function appendEvent(ports: FoldPorts, tx: GoalTx, event: TurnEvent, box: SeqBox, poisonSeq: number): Promise<Appended> {
  if (ports.causationById !== undefined) {
    const maxDepth = ports.maxDepth ?? GUARD_CAUSATION_DEPTH_MAX;
    assertDraftCausationDepth(ports.causationById, event as unknown as Record<string, unknown>, maxDepth, poisonSeq);
  }
  const stored = await Promise.resolve(tx.append(event));
  const duplicate = ports.persisted !== undefined && duplicateOf(stored);
  const seq = sequenceOf(stored);
  if (!duplicate && seq !== undefined) box.seq = seq;
  return { stored, duplicate };
}

/**
 * Append one event of the turn. Persisted mode folds the row into `fold.events`/`fold.cursor`
 * BEFORE stepping it: the row's own effects (a `timer.fired` enqueueing `stop_worker`) append
 * `outbox.enqueued` against the cursor that already includes this row, so the contiguous-sequence
 * check sees n+1 rather than n (R17-05). The cursor never passes an event the machine has not seen.
 */
async function appendStepped(ports: FoldPorts, tx: GoalTx, fold: TurnFold, box: SeqBox, event: TurnEvent): Promise<Appended> {
  const appended = await appendEvent(ports, tx, event, box, fold.cursor);
  if (ports.persisted === undefined || appended.duplicate) return appended;
  const row = storedRow(appended.stored, event, sequenceOf(appended.stored) ?? box.seq ?? fold.cursor + 1);
  recordStoredCausation(ports.causationById, row);
  fold.events.push(row);
  if (row.goal_seq > fold.cursor) fold.cursor = row.goal_seq;
  await stepStored(ports, tx, fold, box, row);
  fold.appended = true;
  return appended;
}

async function commitTurn(
  tx: GoalTx,
  ports: Pick<FoldPorts, "persisted">,
  state: unknown,
  cursor: number | undefined,
  leaseHealthy?: () => boolean,
): Promise<void> {
  if (leaseHealthy?.() === false) {
    throw Object.assign(new Error("lease lost"), { code: "LeaseLost" });
  }
  // C4-SCH-04: after every normal commit the projection is C3 `projection(fold(events[1..cursor]))`.
  const projection = ports.persisted !== undefined ? ports.persisted.projection(state) : state;
  if (typeof tx.writeProjection === "function") await Promise.resolve(tx.writeProjection(projection, "normal"));
  if (leaseHealthy?.() === false) {
    throw Object.assign(new Error("lease lost"), { code: "LeaseLost" });
  }
  if (typeof tx.writeCursor === "function" && cursor !== undefined) await Promise.resolve(tx.writeCursor(cursor));
}

/** The arbitration view of the fold a turn transaction just caught up (persisted mode). */
function lockedView(deps: { persisted?: PersistedTurnDeps }, fold: TurnFold, read: PersistedRead): Partial<TurnView> {
  const persisted = deps.persisted;
  if (persisted === undefined) return {};
  return persisted.view({
    projection: persisted.projection(fold.state),
    events: fold.events,
    row: read.row,
    cursor: fold.cursor,
  });
}

/** R22-04: the tenant recorded on the Goal's goal.received event (payload or envelope), if any. */
function tenantOfEvents(events: readonly StoredEvent[]): string | undefined {
  for (const event of events) {
    if (event.type !== "goal.received") continue;
    const payload = typeof event.payload === "object" && event.payload !== null ? (event.payload as Record<string, unknown>) : {};
    const tenant = payload["tenant_id"] ?? (event as unknown as Record<string, unknown>)["tenant_id"];
    if (typeof tenant === "string" && tenant.length > 0) return tenant;
  }
  return undefined;
}

export async function prepareTurn(deps: PrepareTurnDeps): Promise<PrepareResult> {
  const goalId = deps.view.goal_id;
  if (deps.gate?.holds(goalId)) return { started: false };
  let started = false;
  let untrack: (() => void) | undefined;
  try {
    const persisted = deps.persisted;
    const awaitedSeq = deps.view.awaiting_seq;
    const fold: TurnFold = { state: undefined, cursor: 0, appended: false, events: [] };
    const box: SeqBox = {};
    const ports: FoldPorts = {
      view: { goal_id: goalId, kill_requested: false, terminal: false },
      ...(deps.step !== undefined ? { step: deps.step } : {}),
      store: deps.store.log !== undefined ? { log: deps.store.log } : {},
      ...(deps.knownSecrets !== undefined ? { knownSecrets: deps.knownSecrets } : {}),
      ...(persisted !== undefined ? { persisted } : {}),
    };
    deps.catchUp?.(deps.view);
    if (deps.view.kill_requested || deps.view.terminal || !deps.view.needs_turn) return { started: false };
    deps.gate?.hold(goalId, deps.newTurnId);
    /**
     * One turn transaction. Simple mode runs `body` on the caller's view. Persisted mode steps the
     * backlog under the lock first, answers with the caught-up view, and writes the projection and
     * the cursor for everything the transaction stepped, in the same transaction.
     */
    const inTurnTx = async (body: (tx: GoalTx, current: TurnView) => Promise<void>): Promise<void> => {
      await inGoalTx(deps.store, goalId, async (tx) => {
        deps.catchUp?.(deps.view);
        if (persisted === undefined) {
          await body(tx, deps.view);
          return;
        }
        const read = await persisted.read(tx);
        // R19-05: the threshold comes from the `goal.received` of the stream read under the lock.
        ports.causationById = seedCausationMap(read.events);
        ports.maxDepth = causationDepthLimitOf(read.events);
        const backlog = await catchUpUnderLock(ports, tx, fold, box, read);
        await body(tx, { ...deps.view, ...lockedView(deps, fold, read) });
        if (backlog.length > 0 || fold.appended) {
          await commitTurn(tx, ports, fold.state, fold.cursor);
          persisted.folded?.(fold.state, fold.cursor);
        }
      });
    };
    /** Nothing this transaction wrote survives a deferral; the advance folds the backlog first. */
    const guarded = async (run: () => Promise<void>): Promise<"ran" | "deferred"> => {
      try {
        await run();
        return "ran";
      } catch (error) {
        if (errorCode(error) !== "TurnDeferred") throw error;
        return "deferred";
      }
    };
    const budgetCause = (events: readonly StoredEvent[], awaitingSeq: number): string | null => {
      const bySeq = events.find((row) => row.goal_seq === awaitingSeq);
      if (typeof bySeq?.id === "string") return bySeq.id;
      const last = events[events.length - 1];
      return typeof last?.id === "string" ? last.id : null;
    };
    if (budgetEvent(deps.view) !== undefined) {
      let stillBlocked = false;
      const outcome = await guarded(() => inTurnTx(async (tx, current) => {
        if (current.kill_requested || current.terminal || !current.needs_turn) {
          stillBlocked = true;
          return;
        }
        const blocked = budgetEvent(current);
        if (blocked === undefined) return;
        stillBlocked = true;
        const cause = budgetCause(fold.events, current.awaiting_seq);
        await appendStepped(ports, tx, fold, box, {
          ...persist("budget.exhausted", goalId, blocked),
          ...(cause !== null ? { causation_id: cause } : {}),
        });
      }));
      if (stillBlocked || outcome === "deferred") return { started: false };
    }
    let toolState: unknown = deps.foldedState;
    if (toolState === undefined && persisted !== undefined) {
      await inGoalTx(deps.store, goalId, async (tx) => {
        const read = await persisted.read(tx);
        const prefix = read.events.filter((event) => event.goal_seq <= read.cursor);
        toolState = read.state ?? persisted.rehydrate(prefix);
      });
    }
    let tools = phaseTools(deps.view, deps.allowedTools, toolState ?? deps.view);
    let carriedTools: readonly string[] | undefined;
    let builtMode: "normal" | "narrowed" = deps.view.narrow_tools ? "narrowed" : "normal";
    const turn = createTurnSignal();
    const signal = turn.signal;
    let settleAbort: ((reason: TurnAbortReason) => void) | undefined;
    const abortPromise = new Promise<{ kind: "aborted"; reason: string }>((resolve) => {
      settleAbort = (reason) => {
        resolve({ kind: "aborted", reason });
      };
    });
    const abortTurn = (reason: TurnAbortReason): void => {
      turn.abort(reason);
      settleAbort?.(reason);
    };
    untrack = deps.gate?.track(goalId, abortTurn);
    // R22-04: the builder receives the Goal's tenant (goal.received), never a fabricated ownership.
    const tenantId = deps.view.tenant_id ?? tenantOfEvents(fold.events) ?? "default";
    const firstBuilt = await deps.builder.build({
      tenant_id: tenantId,
      goal_id: goalId,
      phase: deps.view.phase,
      attempt: deps.view.attempt,
      awaiting_seq: deps.view.awaiting_seq,
      allowed_tools: tools,
    }, signal);
    if (!isBuilt(firstBuilt)) return { started: false };
    let prompt: BuiltContext = firstBuilt;
    await deps.faults?.pause("turn.after_context_build");
    let request: TurnRequest | undefined;
    let deferredOpen = false;
    // R33-05: context and allowed_tools were built outside the lock. If catch-up narrowed the
    // tool mode, release the lock, rebuild against that state, and check again before runTurn.
    for (let round = 0; round < 3 && request === undefined && !deferredOpen; round += 1) {
      let rebuildFrom: TurnView | undefined;
      const opened = await guarded(() => inTurnTx(async (tx, current) => {
        // C4-TURN-01: the same awaiting decision must still be open, on the caught-up state.
        if (current.awaiting_seq !== awaitedSeq) return;
        if (deps.gate?.holds(goalId) === false) return;
        if (recordedGuardLevelOf(fold.events) >= guardLevelIndex("abort")) return;
        if (current.kill_requested || current.terminal || !current.needs_turn) return;
        // The reserve is computed from the caught-up spent tokens (R24); anything earlier is advisory.
        const blocked = budgetEvent(current);
        if (blocked !== undefined) {
          const cause = budgetCause(fold.events, current.awaiting_seq);
          await appendStepped(ports, tx, fold, box, {
            ...persist("budget.exhausted", goalId, blocked),
            ...(cause !== null ? { causation_id: cause } : {}),
          });
          return;
        }
        const effective = phaseTools(current, deps.allowedTools, fold.state ?? current);
        const mode = current.narrow_tools ? "narrowed" : "normal";
        if (mode !== builtMode || !toolListEquals(effective, tools)) {
          // R35-03: the in-lock effective list is the one the rebuild must use. Recomputing it
          // from the truncated view would drop size, retries, and the current task.
          carriedTools = [...effective];
          rebuildFrom = { ...current };
          return;
        }
        const reserved = tokenReserve(current);
        const cause = current.awaiting_seq > 0
          ? fold.events.find((row) => row.goal_seq === current.awaiting_seq)?.id ?? null
          : null;
        await appendStepped(ports, tx, fold, box, {
          ...persist("agent.turn.started", goalId, {
            turn_id: deps.newTurnId,
            phase: current.phase,
            attempt: current.attempt,
            awaiting_seq: current.awaiting_seq,
            prompt_version: prompt.prompt_version,
            reserved_tokens: reserved,
          }),
          idem_key: `turn:${deps.newTurnId}:started`,
          causation_id: cause,
        });
        request = {
          goal_id: goalId,
          turn_id: deps.newTurnId,
          phase: current.phase,
          attempt: current.attempt,
          awaiting_seq: current.awaiting_seq,
          context: runtimeContext(prompt),
          allowed_tools: grantTools(
            Array.isArray(prompt.allowed_tools) ? prompt.allowed_tools : undefined,
            effective,
          ),
          budget_remaining_tokens: reserved,
          deadline_ms: current.turn_timeout_ms,
          tool_mode: mode,
          signal,
        };
        if (deps.onEvent !== undefined) {
          request.onEvent = (event, sinkSignal) => {
            const preview = redact(event.preview, deps.knownSecrets ?? []).text;
            const published = preview === event.preview ? event : { ...event, preview };
            return deps.onEvent?.(published, sinkSignal ?? signal);
          };
        }
      }));
      if (opened === "deferred") deferredOpen = true;
      if (request !== undefined || deferredOpen || rebuildFrom === undefined) break;
      const next = rebuildFrom;
      tools = carriedTools ?? phaseTools(next, deps.allowedTools, next);
      carriedTools = undefined;
      builtMode = next.narrow_tools ? "narrowed" : "normal";
      const rebuilt = await deps.builder.build({
        tenant_id: next.tenant_id ?? tenantId,
        goal_id: goalId,
        phase: next.phase,
        attempt: next.attempt,
        awaiting_seq: next.awaiting_seq,
        allowed_tools: tools,
      }, signal);
      if (!isBuilt(rebuilt)) return { started: false };
      prompt = rebuilt;
    }
    if (!request || deferredOpen) return { started: false };
    deps.faults?.hit?.("turn.after_started");
    const outcome = deps.runtime.runTurn(request, { signal, onEvent: request.onEvent });
    started = true;
    const turnId = request.turn_id;
    const runOutcome = isPromise(outcome) ? outcome : Promise.resolve(outcome);
    const done = Promise.race([runOutcome, abortPromise]).then(
      async (value): Promise<SettleOutcome> => {
        if (typeof value !== "object" || value === null || !("kind" in value)) return "dropped";
        const kind = (value as { kind?: unknown }).kind;
        if (kind === "event_sink_failed" || kind === "event_sink_timeout" || kind === "lease_lost" || kind === "shutdown") {
          deps.gate?.release(goalId, turnId);
          return "dropped";
        }
        if (typeof kind !== "string") return "dropped";
        const view = asSettleView(deps.view);
        const killId = viewKillId(deps.view);
        const settle = (): Promise<SettleOutcome> => settleTurn({
          view,
          turnId,
          result: value as SettleDeps["result"],
          store: deps.store,
          ...(deps.catchUp !== undefined ? { catchUp: (current) => deps.catchUp?.(current as unknown as TurnView) } : {}),
          ...(deps.step !== undefined ? { step: deps.step } : {}),
          ...(deps.policy !== undefined ? { policy: deps.policy } : {}),
          ...(deps.gate !== undefined ? { gate: deps.gate } : {}),
          ...(deps.faults !== undefined ? { faults: deps.faults } : {}),
          ...(deps.knownSecrets !== undefined ? { knownSecrets: deps.knownSecrets } : {}),
          ...(killId !== undefined ? { killId } : {}),
          ...(deps.persisted !== undefined ? { persisted: deps.persisted } : {}),
        });
        let outcome = await settle();
        for (let attempt = 0; outcome === "deferred" && attempt < TURN_RETRY_MAX; attempt += 1) {
          await deps.persisted?.advance?.();
          outcome = await settle();
        }
        if (outcome === "deferred") {
          deps.store.log?.("turn.result_dropped{reason: backlog}");
          deps.gate?.release(goalId, turnId);
          return "dropped";
        }
        return outcome;
      },
      (): SettleOutcome => {
        deps.gate?.release(goalId, turnId);
        return "dropped";
      },
    ).catch((error: unknown): SettleOutcome => {
      // The result could not be arbitrated. A lost lease ends the turn where the runtime works;
      // the stream keeps the turn open until C3's timer closes it, and a rerun follows.
      const code = errorCode(error);
      deps.store.log?.(code === "LeaseLost" ? "turn.result_dropped{reason: lease}" : `turn.settle_failed{code: ${code || "unknown"}}`);
      if (code === "LeaseLost") abortTurn("lease_lost");
      throw error;
    }).finally(() => {
      // The turn is over for this host: its abort is forgotten and its latch is free.
      untrack?.();
      deps.gate?.release(goalId, turnId);
    });
    return { started: true, done, abort: abortTurn };
  } finally {
    if (!started) {
      untrack?.();
      deps.gate?.release(goalId, deps.newTurnId);
    }
  }
}

export interface RecordToolDeps {
  view: { goal_id: string; open_turn_id: string | null };
  event: { kind: "called" | "returned"; name: string; turn_id: string; step?: number; preview?: string; ok?: boolean };
  sink: { readonly aborted: boolean };
  leaseValid: boolean | (() => boolean);
  abandoned?: Set<string>;
  faults?: { hit(point: string): void };
  onEvent?: (event: ToolReport, sink_signal?: { aborted: boolean }, committedSeq?: number) => void | Promise<void>;
  knownSecrets?: readonly string[];
  store: {
    /** Resolves after the transaction committed when the store is async. */
    withGoalTx(goalId: string, run: (tx: GoalTx) => unknown, signal?: { readonly aborted?: boolean }): unknown;
  };
  /** Frozen store: the write is arbitrated on the persisted state under the Goal row lock. */
  persisted?: PersistedFold;
}

function leaseOk(deps: RecordToolDeps): boolean {
  const raw = deps.leaseValid;
  return typeof raw === "function" ? raw() : raw;
}

function toolWriteOpen(deps: RecordToolDeps): boolean {
  return !deps.sink.aborted && leaseOk(deps) && deps.view.open_turn_id === deps.event.turn_id;
}

/** Whether the transaction still holds the lease and the open turn; a frozen store answers with a promise. */
function writeOpen(tx: GoalTx, deps: RecordToolDeps): boolean | Promise<boolean> {
  if (deps.sink.aborted) return false;
  if (typeof tx.readState === "function") {
    const state = tx.readState();
    const open = (read: TxState): boolean => read.lease_valid === true && read.open_turn_id === deps.event.turn_id;
    return isPromise(state) ? Promise.resolve(state).then(open) : open(state);
  }
  return toolWriteOpen(deps);
}

function toolCausationId(events: readonly StoredEvent[], event: RecordToolDeps["event"]): string | null {
  const step = Math.max(1, event.step ?? 1);
  if (event.kind === "returned") {
    const called = events.find((row) => {
      if (row.type !== "agent.tool.called") return false;
      const body = typeof row.payload === "object" && row.payload !== null
        ? (row.payload as Record<string, unknown>)
        : (row as unknown as Record<string, unknown>);
      return body["turn_id"] === event.turn_id && body["step"] === step;
    });
    if (typeof called?.id === "string") return called.id;
  }
  const started = events.find((row) => {
    if (row.type !== "agent.turn.started") return false;
    const payload = typeof row.payload === "object" && row.payload !== null ? (row.payload as Record<string, unknown>) : row;
    return payload["turn_id"] === event.turn_id;
  });
  return typeof started?.id === "string" ? started.id : null;
}

/** The C1 draft of one tool report: its payload through the write pipeline, and its own idempotency key. */
function toolEventDraft(
  deps: Pick<RecordToolDeps, "event" | "knownSecrets">,
  goalId: string,
  events: readonly StoredEvent[],
): TurnEvent {
  const step = Math.max(1, deps.event.step ?? 1);
  const payload = deps.event.kind === "called"
    ? { turn_id: deps.event.turn_id, step, tool: deps.event.name, args_preview: deps.event.preview ?? "" }
    : {
        turn_id: deps.event.turn_id,
        step,
        tool: deps.event.name,
        ok: deps.event.ok ?? true,
        result_preview: deps.event.preview ?? "",
      };
  const type = deps.event.kind === "called" ? "agent.tool.called" : "agent.tool.returned";
  const kind = deps.event.kind === "called" ? "called" : "returned";
  const cause = toolCausationId(events, deps.event);
  return {
    ...persist(type, goalId, payload, deps.knownSecrets),
    idem_key: `tool:${deps.event.turn_id}:${step}:${kind}`,
    ...(cause !== null ? { causation_id: cause } : {}),
  };
}

function toolWriteRejected(): never {
  throw Object.assign(new Error("late tool write"), { code: "ToolWriteRejected" });
}

/** What the caller's hook hears once the report is committed: the runtime's report, under its event name. */
function publishedReport(event: RecordToolDeps["event"]): ToolReport {
  return {
    kind: event.kind === "called" ? "tool_called" : "tool_returned",
    step: event.step ?? 0,
    tool: event.name,
    preview: event.preview ?? "",
    ...(event.ok !== undefined ? { ok: event.ok } : {}),
  };
}

/**
 * C4-TURN-02 on a frozen store. Under the Goal row lock the report is written only while the
 * sink signal is not aborted, the events still record this turn as the open one and the Goal is
 * not killed. It is a C1 draft with its own idempotency key; what precedes it is stepped first,
 * then the report itself, and the caller hears of the report only after the commit.
 */
async function recordToolEventPersisted(deps: RecordToolDeps & { persisted: PersistedFold }): Promise<void> {
  const { event, sink } = deps;
  const published = publishedReport(event);
  const ports: FoldPorts = {
    view: { goal_id: deps.view.goal_id, kill_requested: false, terminal: false },
    store: {},
    ...(deps.knownSecrets !== undefined ? { knownSecrets: deps.knownSecrets } : {}),
    persisted: deps.persisted,
  };
  let committedSeq: number | undefined;
  await deps.store.withGoalTx(deps.view.goal_id, async (tx) => {
    const read = await deps.persisted.read(tx);
    /**
     * C4-TURN-02: the write is open only while the sink signal is not aborted, the events still
     * record this turn as the open one, and the Goal is neither killed nor terminal. It is checked
     * when the lock is taken and again before the transaction may commit.
     */
    const open = (): boolean => !sink.aborted
      && read.open_turn_id === event.turn_id
      && read.row["kill_requested"] !== true
      && read.row["state"] !== "finished"
      && read.row["state"] !== "stopped";
    if (read.open_turn_id !== event.turn_id) {
      // The stream closed this turn: a late report is refused, and the turn need not be remembered as abandoned any longer.
      deps.abandoned?.delete(event.turn_id);
    }
    if (!open() || !leaseOk(deps)) toolWriteRejected();
    const box: SeqBox = {};
    // R19-05: the threshold comes from the `goal.received` of the stream read under the lock.
    ports.causationById = seedCausationMap(read.events);
    ports.maxDepth = causationDepthLimitOf(read.events);
    const fold: TurnFold = { state: undefined, cursor: read.cursor, appended: false, events: [...read.events] };
    try {
      await catchUpUnderLock(ports, tx, fold, box, read);
    } catch (error) {
      if (errorCode(error) !== "TurnDeferred") throw error;
      deps.abandoned?.add(event.turn_id);
      throw Object.assign(new Error("turn deferred"), { code: "TurnDeferred" });
    }
    const eventsAfterCatchUp = fold.events;
    const openTurnId = openTurnOf(eventsAfterCatchUp);
    if (openTurnId !== event.turn_id) {
      deps.abandoned?.delete(event.turn_id);
      toolWriteRejected();
    }
    const terminal = projectionTerminal(fold.state, deps.persisted.projection);
    if (terminal || read.row["kill_requested"] === true) toolWriteRejected();
    const draft = toolEventDraft(deps, deps.view.goal_id, eventsAfterCatchUp);
    const appended = await appendStepped(ports, tx, fold, box, draft);
    if (appended.duplicate) return;
    // appendStepped already folded the row into fold.events/fold.cursor and stepped it.
    fold.appended = true;
  if (!open() || !leaseOk(deps)) toolWriteRejected();
    const leaseHealthy = (): boolean => leaseOk(deps) && open();
    try {
      await commitTurn(tx, ports, fold.state, fold.cursor, leaseHealthy);
    } catch (error) {
      if (errorCode(error) === "LeaseLost" || errorCode(error) === "lease_lost") toolWriteRejected();
      throw error;
    }
    // The sink may have been aborted while this transaction was open: its report is not committed.
    if (!open() || !leaseOk(deps)) toolWriteRejected();
    deps.persisted.folded?.(fold.state, fold.cursor);
    committedSeq = fold.cursor;
  }, deps.sink);
  deps.faults?.hit("turn.mid_tools");
  // R39-02: hand the committed seq to the caller so its guard hook can await an evaluation
  // that actually covers this tool event.
  await Promise.resolve(deps.onEvent?.(published, sink, committedSeq));
}

/**
 * Append one tool event in its own transaction (C4-TURN-02). The callback hands the store the
 * append's promise, and the caller's hook runs only once that transaction committed. With a
 * synchronous store the call completes synchronously; with an async one it returns the promise.
 */
export function recordToolEvent(deps: RecordToolDeps): void | Promise<void> {
  if (deps.abandoned?.has(deps.event.turn_id)) {
    throw Object.assign(new Error("turn abandoned"), { code: "TurnAbandoned" });
  }
  const abandon = (error: unknown): void => {
    if (errorCode(error) !== "ToolWriteRejected") deps.abandoned?.add(deps.event.turn_id);
  };
  if (deps.persisted !== undefined) {
    return recordToolEventPersisted({ ...deps, persisted: deps.persisted }).catch((error: unknown) => {
      abandon(error);
      throw error;
    });
  }
  const published = publishedReport(deps.event);
  let appended: unknown;
  let body: unknown;
  let outcome: unknown;
  try {
    outcome = deps.store.withGoalTx(deps.view.goal_id, (tx) => {
      const write = (): unknown => {
        const step = Math.max(1, deps.event.step ?? 1);
        const toolPayload = deps.event.kind === "called"
          ? { turn_id: deps.event.turn_id, step, tool: deps.event.name, args_preview: deps.event.preview ?? "" }
          : {
              turn_id: deps.event.turn_id,
              step,
              tool: deps.event.name,
              ok: deps.event.ok ?? true,
              result_preview: deps.event.preview ?? "",
            };
        const type = deps.event.kind === "called" ? "agent.tool.called" : "agent.tool.returned";
        appended = tx.append({ ...persist(type, deps.view.goal_id, toolPayload, deps.knownSecrets), idem_key: `tool:${deps.event.turn_id}:${step}:${deps.event.kind === "called" ? "called" : "returned"}` });
        return appended;
      };
      const rejected = (): never => toolWriteRejected();
      const open = writeOpen(tx, deps);
      // Synchronous store: the decision and the write happen before the callback returns.
      if (!isPromise(open)) return open === true ? write() : rejected();
      // Frozen store: the callback returns the check-then-write promise for the store to await.
      body = Promise.resolve(open).then((allowed) => (allowed === true ? write() : rejected()), (error: unknown) => {
        throw error;
      });
      return body;
    });
  } catch (error) {
    abandon(error);
    throw error;
  }
  const settled = [outcome, body, appended].find(isPromise);
  if (settled === undefined) {
    if (deps.sink.aborted) toolWriteRejected();
    deps.faults?.hit("turn.mid_tools");
    deps.onEvent?.(published, deps.sink);
    return;
  }
  return Promise.resolve(settled).then(
    () => {
      if (deps.sink.aborted) toolWriteRejected();
      deps.faults?.hit("turn.mid_tools");
      deps.onEvent?.(published, deps.sink);
    },
    (error: unknown) => {
      abandon(error);
      throw error;
    },
  );
}

export interface SettleDeps {
  view: {
    goal_id: string;
    kill_requested: boolean;
    terminal: boolean;
    open_turn_id: string | null;
    operator_kill_written: boolean;
    stop_reason: string;
    phase?: string;
    /** Goal token budget. `budget_insufficient` records this limit. */
    max_tokens?: number;
  };
  turnId: string;
  killId?: string;
  result: {
    kind: string;
    name?: string;
    usage?: number | { input_tokens?: number; output_tokens?: number };
    reason?: string;
    abort_reason?: string;
    failure?: string;
    detail?: string;
    decision?: unknown;
    duplicate_turn?: boolean;
  };
  store: {
    withGoalTx(goalId: string, run: (tx: GoalTx) => void): void | Promise<void>;
    dueTimers?(goalId: string): readonly { key: string; purpose: string; ref: string; generation: number }[];
    log?(line: string): void;
    /** Asks C2 to write a registered kill's missing member event; `killId` is omitted when unknown. */
    resumeKill?(killId?: string): unknown;
  };
  catchUp?(view: SettleDeps["view"]): void;
  step?(state: unknown, event: TurnEvent): unknown;
  policy?: { check(state: unknown, decision: unknown, config: unknown): unknown };
  policyConfig?: unknown;
  knownSecrets?: readonly string[];
  faults?: { hit?(point: string): void };
  gate?: TurnGate;
  /** Frozen store: the decision is arbitrated on the persisted state under the Goal row lock. */
  persisted?: PersistedTurnDeps;
  /** Seeded from the persisted read so a timer's stop command folds its `outbox.enqueued` (R17-05). */
  causationById?: Map<string, string | null>;
  maxDepth?: number;
}

/**
 * `settled`: the result was written. `dropped`: nothing of it was written.
 * `deferred`: a backlog the advance must fold first; nothing was written and a retry is expected.
 */
export type SettleOutcome = "settled" | "dropped" | "deferred";

function closeOpenTurn(deps: SettleDeps): void {
  deps.view.open_turn_id = null;
  deps.gate?.release(deps.view.goal_id, deps.turnId);
}

function usageOf(usage: SettleDeps["result"]["usage"]): { input_tokens: number; output_tokens: number } {
  if (typeof usage === "number") return { input_tokens: usage, output_tokens: 0 };
  if (typeof usage === "object" && usage !== null) {
    return { input_tokens: usage.input_tokens ?? 0, output_tokens: usage.output_tokens ?? 0 };
  }
  return { input_tokens: 0, output_tokens: 0 };
}

function turnStartedId(events: readonly StoredEvent[], turnId: string): string | null {
  const started = events.find((row) => {
    if (row.type !== "agent.turn.started") return false;
    const payload = typeof row.payload === "object" && row.payload !== null ? (row.payload as Record<string, unknown>) : row;
    return payload["turn_id"] === turnId;
  });
  return typeof started?.id === "string" ? started.id : null;
}

function failedTurn(deps: SettleDeps, kind: string, events: readonly StoredEvent[] = []): TurnEvent {
  const phase = deps.view.phase ?? "classify";
  const detail = deps.result.detail ?? deps.result.reason ?? kind;
  return {
    ...persist("agent.turn.failed", deps.view.goal_id, {
      turn_id: deps.turnId,
      phase,
      kind,
      detail,
      invalid_args_preview: null,
      usage: usageOf(deps.result.usage),
    }, deps.knownSecrets),
    ...(turnStartedId(events, deps.turnId) !== null ? { causation_id: turnStartedId(events, deps.turnId) } : {}),
  };
}

const SINK_ABORTS = new Set(["event_sink_failed", "event_sink_timeout", "lease_lost", "shutdown"]);

function policyTool(result: SettleDeps["result"]): (typeof POLICY_TOOLS)[number] {
  const decision = result.decision;
  const fromDecision = typeof decision === "object" && decision !== null && "tool" in decision ? decision.tool : undefined;
  const candidate = typeof fromDecision === "string" ? fromDecision : result.name;
  if (typeof candidate === "string" && (POLICY_TOOLS as readonly string[]).includes(candidate)) {
    return candidate as (typeof POLICY_TOOLS)[number];
  }
  return "finish";
}

function abortFailureKind(reason: string | undefined): string | undefined {
  if (reason === "turn_timeout") return "turn_timeout";
  if (reason === "kill" || reason === "runaway") return "aborted";
  return undefined;
}

function abortedReason(result: SettleDeps["result"]): string | undefined {
  if (typeof result.abort_reason === "string") return result.abort_reason;
  if (typeof result.reason === "string") return result.reason;
  return undefined;
}

interface PolicyVerdict {
  kind: "allowed" | "rejected" | "none";
  flags: readonly string[];
  rule: string;
  detail: string;
  overreach: boolean;
  count: number;
}

function effectKind(effect: unknown): string | undefined {
  if (typeof effect !== "object" || effect === null) return undefined;
  return effectTagOf(effect as Record<string, unknown>);
}

function commandText(command: unknown): string | undefined {
  if (typeof command === "string") return command;
  if (typeof command !== "object" || command === null) return undefined;
  const record = command as { command?: unknown; kind?: unknown; command_kind?: unknown; idem_key?: unknown };
  for (const key of ["command", "kind", "command_kind"] as const) {
    if (typeof record[key] === "string") return record[key];
  }
  return typeof record.idem_key === "string" ? record.idem_key : undefined;
}

function isStopWorker(command: unknown): boolean {
  const text = commandText(command);
  return text === "stop_worker" || (text !== undefined && text.startsWith("stop_worker"));
}

function policyVerdict(value: unknown): PolicyVerdict {
  if (value === "allowed") return { kind: "allowed", flags: [], rule: "", detail: "", overreach: false, count: 0 };
  if (value === "rejected") return { kind: "rejected", flags: [], rule: "schema", detail: "rejected", overreach: false, count: 1 };
  if (typeof value === "object" && value !== null && "allow" in value) {
    const record = value as {
      allow?: unknown;
      flags?: unknown;
      rule?: unknown;
      detail?: unknown;
      reason?: unknown;
      overreach?: unknown;
      count?: unknown;
      rejections_in_phase?: unknown;
    };
    if (record.allow === true) {
      const flags = Array.isArray(record.flags) ? record.flags.filter((item): item is string => typeof item === "string") : [];
      return { kind: "allowed", flags, rule: "", detail: "", overreach: false, count: 0 };
    }
    const count = typeof record.rejections_in_phase === "number"
      ? record.rejections_in_phase
      : typeof record.count === "number"
        ? record.count
        : 1;
    const detail = typeof record.detail === "string" ? record.detail : typeof record.reason === "string" ? record.reason : "rejected";
    return {
      kind: "rejected",
      flags: [],
      rule: typeof record.rule === "string" ? record.rule : "schema",
      detail,
      overreach: record.overreach === true,
      count,
    };
  }
  return { kind: "none", flags: [], rule: "", detail: "", overreach: false, count: 0 };
}

async function dueTimersOf(tx: GoalTx, readStore: () => readonly DueTimerRow[]): Promise<DueTimerRow[]> {
  const fromTx = typeof tx.dueTimers === "function" ? await Promise.resolve(tx.dueTimers()) : undefined;
  const due = fromTx ?? readStore();
  return [...due].sort((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));
}

/** Apply one C3 effect inside the turn transaction; every write is awaited. */
async function applyEffect(
  effect: unknown,
  ports: FoldPorts,
  tx: GoalTx,
  fold: TurnFold,
  box: SeqBox,
  state: unknown,
  depth: number,
  triggerEvent?: StoredEvent,
): Promise<StepFold> {
  if (depth >= CASCADE_LIMIT) throw Object.assign(new Error("cascade limit"), { code: "CascadeLimit" });
  const kind = effectKind(effect);
  const record = typeof effect === "object" && effect !== null ? effect as Record<string, unknown> : undefined;
  if (kind === "emit" && record !== undefined) {
    const draftRecord = typeof record.draft === "object" && record.draft !== null
      ? (record.draft as Record<string, unknown>)
      : record;
    const eventType = typeof draftRecord.type === "string"
      ? draftRecord.type
      : typeof record.type === "string"
        ? record.type
        : undefined;
    if (eventType === undefined) throw Object.assign(new Error("unrecognized effect"), { code: "UnrecognizedEffect" });
    const envelopeStrip = new Set(["type", "v", "id", "tenant_id", "goal_id", "goal_seq", "ts", "actor", "task_id", "causation_id", "idem_key", "payload_sha256", "prev_hash", "hash"]);
    const nestedPayload = typeof draftRecord.payload === "object" && draftRecord.payload !== null && !Array.isArray(draftRecord.payload)
      ? { ...(draftRecord.payload as Record<string, unknown>) }
      : (() => {
          const body: Record<string, unknown> = {};
          for (const [key, value] of Object.entries(draftRecord)) {
            if (!envelopeStrip.has(key)) body[key] = value;
          }
          return body;
        })();
    const triggerId = (triggerEvent?.id ?? fold.events[fold.events.length - 1]?.id) ?? null;
    const event = {
      ...persist(eventType, ports.view.goal_id, nestedPayload, ports.knownSecrets),
      ...(typeof draftRecord.idem_key === "string" ? { idem_key: draftRecord.idem_key } : {}),
      ...(typeof draftRecord.task_id === "string" ? { task_id: draftRecord.task_id } : {}),
      causation_id: triggerId,
    };
    const appended = await appendStepped(ports, tx, fold, box, event);
    // Persisted mode stepped the emitted row inside the append, on the fold so far.
    let next = ports.persisted !== undefined ? fold.state : state;
    if (ports.persisted === undefined || appended.duplicate) {
      const stepped = stepOutcome(appended.duplicate ? undefined : stepOf(ports, state, event), state, ports.persisted?.projection);
      next = stepped.state;
      if (stepped.terminal) ports.view.terminal = true;
      for (const child of stepped.effects) {
        const childKind = effectKind(child);
        if (ports.view.terminal && childKind === "emit") continue;
        if (ports.view.terminal && childKind === "enqueue" && !isStopWorker(typeof child === "object" && child !== null && "command" in (child as { command?: unknown })
          ? (child as { command?: unknown }).command
          : child)) continue;
        const nested = await applyEffect(child, ports, tx, fold, box, next, depth + 1, triggerEvent);
        next = nested.state;
      }
    }
    return { terminal: ports.view.terminal, state: next, effects: [] };
  }
  if (kind === "enqueue") {
    if (typeof tx.enqueue !== "function") throw Object.assign(new Error("tx port enqueue"), { code: "TxPortRequired" });
    const command = record?.command !== undefined ? record.command : record;
    // INV-GOAL-6: a killed Goal enqueues nothing but stop commands.
    if (ports.view.kill_requested && !isStopWorker(command)) {
      ports.store.log?.("effect.dropped_after_kill");
      return { terminal: false, state, effects: [] };
    }
    const receipt = await Promise.resolve(tx.enqueue(command));
    const machine = ports.persisted !== undefined
      ? { step: (value: unknown, ev: StoredEvent) => stepOf(ports, value, ev) }
      : undefined;
    if (machine !== undefined && ports.causationById !== undefined) {
      const cmd = typeof command === "object" && command !== null ? command : { kind: "start_worker" };
      const triggerId = (triggerEvent?.id ?? fold.events[fold.events.length - 1]?.id) ?? null;
      const folded = await foldOutboxEnqueuedEvent(
        receipt,
        cmd,
        typeof triggerId === "string" ? triggerId : null,
        tx,
        {
          rehydrate() {
            return state;
          },
          step(value: unknown, ev: StoredEvent): StepResult {
            return stepOf(ports, value, ev) as StepResult;
          },
        },
        state,
        ports.causationById,
        ports.maxDepth ?? GUARD_CAUSATION_DEPTH_MAX,
        fold.cursor + 1,
      );
      state = folded.state;
      if (folded.cursor !== undefined) fold.cursor = folded.cursor;
    }
    return { terminal: false, state, effects: [] };
  }
  if (kind === "cancel_timer" && record !== undefined && typeof record.key === "string") {
    await Promise.resolve(tx.cancelTimer?.(record.key));
    return { terminal: false, state, effects: [] };
  }
  if (kind === "schedule_timer" && record !== undefined && typeof record.key === "string") {
    if (typeof tx.startTimer !== "function") throw Object.assign(new Error("tx port startTimer"), { code: "TxPortRequired" });
    await Promise.resolve(tx.startTimer({
      key: record.key,
      ...(typeof record.due_in_ms === "number" ? { due_in_ms: record.due_in_ms } : {}),
      ...(typeof record.purpose === "string" ? { purpose: record.purpose } : {}),
      ...(typeof record.ref === "string" ? { ref: record.ref } : {}),
      ...(typeof record.generation === "number" ? { generation: record.generation } : {}),
    }));
    return { terminal: false, state, effects: [] };
  }
  if (kind === "need_decision") {
    const phase = record !== undefined && typeof record.phase === "string" ? record.phase : "";
    ports.store.log?.(`effect.need_decision ${phase}`);
    return { terminal: false, state, effects: [] };
  }
  throw Object.assign(new Error("unrecognized effect"), { code: "UnrecognizedEffect" });
}

async function foldEffects(
  effects: readonly unknown[],
  ports: FoldPorts,
  tx: GoalTx,
  fold: TurnFold,
  state: unknown,
  box: SeqBox,
  triggerEvent?: StoredEvent,
): Promise<StepFold> {
  let next = state;
  let terminalEmitSeen = false;
  for (const effect of effects) {
    const kind = effectKind(effect);
    if (terminalEmitSeen && kind === "emit") continue;
    if (terminalEmitSeen && kind === "enqueue" && !isStopWorker(typeof effect === "object" && effect !== null && "command" in (effect as { command?: unknown })
      ? (effect as { command?: unknown }).command
      : effect)) continue;
    const nested = await applyEffect(effect, ports, tx, fold, box, next, 0, triggerEvent);
    next = nested.state;
    if (ports.view.terminal && kind === "emit") terminalEmitSeen = true;
  }
  return { terminal: ports.view.terminal, state: next, effects: [] };
}

async function overlayTxState(deps: SettleDeps, tx: GoalTx): Promise<"ok" | "lease" | "turn"> {
  if (typeof tx.readState !== "function") return "ok";
  const state = await Promise.resolve(tx.readState());
  if (typeof state.kill_requested === "boolean") deps.view.kill_requested = state.kill_requested;
  if (typeof state.terminal === "boolean") deps.view.terminal = state.terminal;
  if (typeof state.operator_kill_written === "boolean") deps.view.operator_kill_written = state.operator_kill_written;
  if ("open_turn_id" in state) deps.view.open_turn_id = state.open_turn_id ?? null;
  if (state.lease_valid !== true) return "lease";
  if (state.open_turn_id !== deps.turnId) return "turn";
  return "ok";
}

/** C4-TMR-01 inside the decision transaction: due timers in key order, each fired and stepped before the result is arbitrated. */
async function fireDueTimers(deps: SettleDeps, tx: GoalTx, fold: TurnFold, box: SeqBox): Promise<void> {
  const due = await dueTimersOf(tx, () => deps.store.dueTimers?.(deps.view.goal_id) ?? []);
  for (const timer of due) {
    const terminal = deps.view.terminal || projectionTerminal(fold.state, deps.persisted?.projection);
    if (terminal) {
      deps.view.terminal = true;
      await Promise.resolve(tx.cancelTimer?.(timer.key));
      continue;
    }
    if (typeof tx.markTimerFired !== "function") {
      throw Object.assign(new Error("tx port markTimerFired"), { code: "TxPortRequired" });
    }
    await Promise.resolve(tx.markTimerFired(timer.key, timer.generation));
    const fired: TurnEvent = {
      type: "timer.fired",
      timer_key: timer.key,
      purpose: timer.purpose,
      ref: timer.ref,
      generation: timer.generation,
      idem_key: `timer:${timer.key}:${timer.generation}:timer.fired`,
      ...(causationIdForTimer(fold.events, timer) !== null
        ? { causation_id: causationIdForTimer(fold.events, timer) }
        : {}),
    };
    const appended = await appendStepped(deps, tx, fold, box, fired);
    if (deps.persisted !== undefined && !appended.duplicate) continue;
    const stepped = stepOutcome(appended.duplicate ? undefined : stepOf(deps, fold.state, fired), fold.state);
    fold.state = stepped.state;
    if (stepped.effects.length > 0) {
      fold.state = (await foldEffects(stepped.effects, deps, tx, fold, fold.state, box)).state;
    }
    if (stepped.terminal || deps.view.terminal) deps.view.terminal = true;
  }
}

function budgetLimit(view: SettleDeps["view"]): number {
  if (typeof view.max_tokens !== "number" || !Number.isFinite(view.max_tokens)) {
    throw Object.assign(new Error("budget limit required"), { code: "BudgetLimitRequired" });
  }
  return view.max_tokens;
}

function killedDuring(deps: SettleDeps): "resume" | "stop" {
  deps.store.log?.("turn.result_dropped{reason: kill}");
  return deps.view.operator_kill_written ? "stop" : "resume";
}

/**
 * The decision transaction. Under the Goal row lock the result is arbitrated against the
 * persisted state (C4-TURN-03): a kill wins over the result, the backlog and the due timers are
 * processed first, and only a result for the turn still open on a Goal that is not terminal is
 * appended, stepped and cascaded. In persisted mode the projection and the cursor are written once
 * by the caller, for everything this transaction stepped.
 */
export async function settleTurn(deps: SettleDeps): Promise<SettleOutcome> {
  deps.faults?.hit?.("turn.before_decision_commit");
  let resume = false;
  let closeAfter = false;
  let settled = false;
  const box: SeqBox = {};
  const persisted = deps.persisted;
  const fold: TurnFold = { state: deps.view, cursor: 0, appended: false, events: [] };
  const noteKill = (): void => {
    if (killedDuring(deps) === "resume") {
      resume = true;
      throw Object.assign(new Error("resume kill"), { code: "ResumeKill" });
    }
  };
  const dropReason = (): string => deps.view.stop_reason === "kill_switch"
    ? "kill"
    : deps.view.terminal
      ? "terminal"
      : "turn_closed";
  const arbitrate = async (tx: GoalTx): Promise<void> => {
    /** Simple mode writes the projection and the cursor where the result lands; persisted mode writes both once, when the transaction ends. */
    const commit = async (state: unknown, cursor: number | undefined): Promise<void> => {
      if (persisted === undefined) await commitTurn(tx, deps, state, cursor);
    };
    const gate = persisted !== undefined
      ? (deps.view.open_turn_id === deps.turnId ? "ok" : "turn")
      : await overlayTxState(deps, tx);
    if (gate === "lease") {
      deps.store.log?.("turn.result_dropped{reason: lease}");
      return;
    }
    if (gate === "turn") {
      deps.store.log?.("turn.result_dropped{reason: turn_closed}");
      // The stream no longer has this turn open: its latch in this host is free as well.
      deps.gate?.release(deps.view.goal_id, deps.turnId);
      return;
    }
    if (deps.view.kill_requested) {
      noteKill();
      return;
    }
    deps.catchUp?.(deps.view);
    if (deps.view.kill_requested) {
      noteKill();
      return;
    }
    if (deps.view.terminal || deps.view.open_turn_id !== deps.turnId) {
      if (deps.result.kind === "decision") deps.store.log?.(`turn.result_dropped{reason: ${dropReason()}}`);
      return;
    }
    // R18-02: the due timers share the transaction's causation map and cursor (seeded from the
    // persisted read above), so a timer's stop command and the result's own enqueue both fold their
    // outbox.enqueued against the same caught-up, contiguous cursor.
    await fireDueTimers(deps, tx, fold, box);
    if (persisted !== undefined) deps.view.open_turn_id = openTurnOf(fold.events);
    if (deps.view.terminal || projectionTerminal(fold.state, persisted?.projection) || deps.view.open_turn_id !== deps.turnId) {
      if (projectionTerminal(fold.state, persisted?.projection)) deps.view.terminal = true;
      if (deps.result.kind === "decision") deps.store.log?.(`turn.result_dropped{reason: ${dropReason()}}`);
      if (deps.view.terminal) await commit(persisted !== undefined ? fold.state : deps.view, box.seq);
      closeAfter = true;
      return;
    }
    /** Append the result's own event; persisted mode also steps it on the caught-up fold. */
    const record = async (event: TurnEvent): Promise<void> => {
      await appendStepped(deps, tx, fold, box, event);
      closeAfter = true;
      settled = true;
      await commit(persisted !== undefined ? fold.state : deps.view, box.seq);
    };
    if (typeof deps.result !== "object" || deps.result === null) return;
    if (deps.result.kind === "aborted") {
      const reason = abortedReason(deps.result);
      if (reason !== undefined && SINK_ABORTS.has(reason)) {
        deps.gate?.release(deps.view.goal_id, deps.turnId);
        return;
      }
      if (deps.result.duplicate_turn === true) return;
      const kind = abortFailureKind(reason);
      if (kind === undefined) return;
      await record(failedTurn(deps, kind, fold.events));
      return;
    }
    if (deps.result.kind === "failed" && deps.result.detail === "budget_insufficient") {
      const cause = turnStartedId(fold.events, deps.turnId) ?? fold.events[fold.events.length - 1]?.id ?? null;
      await record({
        ...persist("budget.exhausted", deps.view.goal_id, {
          dimension: "tokens",
          limit: budgetLimit(deps.view),
          spent: usageOf(deps.result.usage).input_tokens,
        }, deps.knownSecrets),
        ...(typeof cause === "string" ? { causation_id: cause } : {}),
      });
      return;
    }
    if (deps.result.kind === "failed" && deps.result.detail === "adapter_internal_error") {
      await record(failedTurn(deps, "adapter_error", fold.events));
      return;
    }
    const failedKind = deps.result.kind === "failed" ? deps.result.failure : deps.result.kind;
    if (failedKind === "invalid_decision" || failedKind === "agent_step_limit" || failedKind === "llm_unavailable") {
      await record(failedTurn(deps, failedKind, fold.events));
      return;
    }
    if (deps.result.kind !== "decision") return;
    const rawDecision = deps.result.decision !== undefined ? deps.result.decision : { tool: policyTool(deps.result) };
    const piped = writePipeline("decision.v1.schema.json", rawDecision, {
      known: [...(deps.knownSecrets ?? [])],
    });
    if (!piped.ok) {
      const detail = piped.errors.map((error) => `${error.path}:${error.code}`).join(",");
      await record({
        ...persist("agent.turn.failed", deps.view.goal_id, {
          turn_id: deps.turnId,
          phase: deps.view.phase ?? "classify",
          kind: "invalid_decision",
          detail,
          invalid_args_preview: null,
          usage: usageOf(deps.result.usage),
        }, deps.knownSecrets),
        ...(turnStartedId(fold.events, deps.turnId) !== null
          ? { causation_id: turnStartedId(fold.events, deps.turnId) }
          : {}),
      });
      return;
    }
    const decision = piped.value;
    const startedId = turnStartedId(fold.events, deps.turnId);
    const event: TurnEvent = {
      ...persist("agent.decision", deps.view.goal_id, {
        turn_id: deps.turnId,
        decision,
        usage: usageOf(deps.result.usage),
      }, deps.knownSecrets),
      idem_key: `turn:${deps.turnId}:decision`,
      ...(startedId !== null ? { causation_id: startedId } : {}),
    };
    const appended = await appendStepped(deps, tx, fold, box, event);
    let charged: unknown;
    if (persisted !== undefined && !appended.duplicate) {
      // Stepped inside the append, on the fold that includes every event before the decision.
      charged = fold.state;
      if (deps.view.terminal) {
        closeAfter = true;
        settled = true;
        await commit(charged, box.seq);
        return;
      }
    } else {
      // Simple mode steps the decision on the caller's view, as it always has.
      const base = persisted !== undefined ? fold.state : deps.view;
      const stepped = stepOutcome(appended.duplicate ? undefined : stepOf(deps, base, event), base);
      charged = stepped.state;
      if (stepped.effects.length > 0) {
        const folded = await foldEffects(stepped.effects, deps, tx, fold, charged, box);
        charged = folded.state;
        if (deps.view.terminal || folded.terminal) {
          closeAfter = true;
          settled = true;
          await commit(charged, box.seq);
          return;
        }
      } else if (stepped.terminal) {
        deps.view.terminal = true;
        closeAfter = true;
        settled = true;
        await commit(charged, box.seq);
        return;
      }
      fold.state = charged;
    }
    // C4-TURN-03: `check` and `policy.*` only for a Goal the cascade left open.
    if (projectionTerminal(charged, deps.persisted?.projection)) {
      deps.view.terminal = true;
      closeAfter = true;
      settled = true;
      await commit(charged, box.seq);
      return;
    }
    const config = deps.policyConfig ?? { schema_ok: true };
    const verdict = policyVerdict(deps.policy?.check(charged, decision, config));
    if (verdict.kind === "none") {
      closeAfter = true;
      settled = true;
      await commit(charged, box.seq);
      return;
    }
    const decisionEventId = assignedEventId(appended.stored);
    if (decisionEventId === undefined) {
      throw Object.assign(new Error("event schema /decision_event_id:required"), { code: "EventSchema" });
    }
    const tool = policyTool(deps.result);
    const policyEvent: TurnEvent = verdict.kind === "allowed"
      ? {
          ...persist("policy.allowed", deps.view.goal_id, {
            decision_event_id: decisionEventId,
            turn_id: deps.turnId,
            tool,
            flags: [...verdict.flags],
          }, deps.knownSecrets),
          causation_id: decisionEventId,
        }
      : {
          ...persist("policy.rejected", deps.view.goal_id, {
            decision_event_id: decisionEventId,
            turn_id: deps.turnId,
            tool,
            rule: verdict.rule,
            detail: verdict.detail,
            overreach: verdict.overreach,
            rejections_in_phase: verdict.count,
          }, deps.knownSecrets),
          causation_id: decisionEventId,
        };
    const policyAppended = await appendStepped(deps, tx, fold, box, policyEvent);
    let after: unknown;
    if (persisted !== undefined && !policyAppended.duplicate) {
      after = fold.state;
    } else {
      const policyStep = stepOutcome(policyAppended.duplicate ? undefined : stepOf(deps, charged, policyEvent), charged);
      after = policyStep.state;
      if (policyStep.terminal) deps.view.terminal = true;
      if (policyStep.effects.length > 0 && !deps.view.terminal) {
        after = (await foldEffects(policyStep.effects, deps, tx, fold, after, box)).state;
      }
      fold.state = after;
    }
    closeAfter = true;
    settled = true;
    await commit(after, box.seq);
  };
  try {
    await inGoalTx(deps.store, deps.view.goal_id, async (tx) => {
      if (persisted === undefined) {
        await arbitrate(tx);
        return;
      }
      const read = await persisted.read(tx);
      // R18-02: one shared in-transaction causation map and contiguous cursor for the whole
      // settlement (backlog, due timers, decision and policy), so every enqueue — including a normal
      // dispatch's start_worker — folds its outbox.enqueued atomically with the command row.
      // R19-05: the depth threshold comes from the `goal.received` of the stream read under the lock.
      deps.causationById = seedCausationMap(read.events);
      deps.maxDepth = causationDepthLimitOf(read.events);
      deps.view.kill_requested = read.row["kill_requested"] === true;
      deps.view.operator_kill_written = read.events.some((event) => event.type === "operator.kill");
      // A registered kill whose member event is missing: nothing is written here; C2 resumes the
      // kill and the advance steps it, so no later result can pick another terminal state (R50).
      if (deps.view.kill_requested && !deps.view.operator_kill_written) {
        noteKill();
        return;
      }
      const backlog = await catchUpUnderLock(deps, tx, fold, box, read);
      Object.assign(deps.view, lockedView(deps, fold, read));
      await arbitrate(tx);
      if (backlog.length > 0 || fold.appended) {
        await commitTurn(tx, deps, fold.state, fold.cursor);
        deps.faults?.hit?.("sched.before_tx_commit");
        persisted.folded?.(fold.state, fold.cursor);
      }
    });
  } catch (error) {
    const code = errorCode(error);
    if (code === "TurnDeferred") return "deferred";
    if (code !== "ResumeKill") throw error;
    closeAfter = false;
  }
  if (closeAfter) closeOpenTurn(deps);
  if (resume) {
    await Promise.resolve(deps.store.resumeKill?.(viewKillId(deps.view) ?? deps.killId));
  }
  return settled ? "settled" : "dropped";
}

export async function observeTurnKill(
  view: { kill_requested: boolean },
  signal: { aborted: boolean; reason?: string },
  faults?: { pause(point: string): void | Promise<void> },
): Promise<void> {
  await faults?.pause("turn.inprocess_poll");
  if (!view.kill_requested) return;
  signal.aborted = true;
  signal.reason = "kill";
}
