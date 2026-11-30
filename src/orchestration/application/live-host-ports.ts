// Wires a frozen C2 store into HostPorts with async queries and batch advancement.
// Imports only port types from host-ports.ts, never from the composition root (host.ts).
import { EXECUTOR_KINDS, type ExecutorKind } from "../ports/command-executor.js";
import {
  EXECUTOR_WAKE_MS,
  laneLimits,
  leaseTtlMs,
  retryDelayMs,
  scaleDuration,
  scrubPublicFailure,
} from "./dispatcher.js";
import {
  advanceWithRetry,
  emergencyStopForBreach,
  scanDeliveries,
  type GoalHead,
  type StoredEvent,
} from "./scheduler.js";
import {
  createFrozenAdvanceStore,
  frozenTurnTx,
  readEmergencyFactsOf,
  readEventsPaged,
  type FrozenWireStore,
  type TurnTx,
} from "./frozen-store-bridge.js";
import {
  advanceView,
  GUARD_LEVELS,
  guardLevelIndex,
  guardLimitsOf,
  limitsSnapshotOf,
  machineDeps,
  openTurnOf,
  recordedGuardLevelOf,
  type AdvanceView,
} from "./advance-view.js";
import { sealEvent } from "./seal.js";
import { generateTurnId } from "./turn-id.js";
import { createTurnGate, observeTurnKill, prepareTurn, recordToolEvent, type PersistedTurnDeps, type TurnReadTx } from "./turn.js";
import { bindClaimArtifacts as artifactsForGoal, type ClaimedCommand, type ClaimSignal, type HostPorts, type LiveFacts, type PriorTrace, type WireDeps } from "./host-ports.js";
import {
  appendCascaded,
  boundedResumeKill,
  incompleteKillListBudgetMs,
  pendingResumeWrites,
  reserveUnsettledKillList,
  watchKillListExhaustion,
  seedCausationMap,
  type AdvanceMachine,
  type AdvanceOutcome,
  type IncompleteKillStore,
  type ResumeKillFailure,
  type ResumeKillOutcome,
  type RetryOptions,
} from "./scheduler.js";
import { GUARD_CAUSATION_DEPTH_MAX } from "./guards.js";
import type { KillPendingGoal } from "./scheduler.js";
import { combineAbortSignals, TxAbortController, type TxAbortSignal } from "./tx-abort.js";
import { TIMED_OUT, withinDeadline } from "./deadline.js";

type ClaimLane = "normal" | "stop";

export interface LivePortHooks {
  wake: () => void;
  unsubs: Array<() => void>;
  /** Ports the composition root created for this host; disposed after the store (C1-ARCH-02). */
  dispose?: Array<() => unknown>;
}

const GOAL_LEASE_MS = 30_000;
/** R19-01: the budget of one Goal's kill row read (its event pages and its Goal row). */
const KILL_RESOLVE_MS = 500;
/** R22-01: the kill batch's wait budget, started at ENQUEUE time (not after the prior batch). */
const KILL_LOCK_WAIT_MS = 500;
/**
 * R40-03: the kill stream read has its OWN per-PAGE budget. It is not the row-lock budget: a healthy
 * multi-page batch may exceed 500 ms in total, while one page that never answers is still fenced.
 */
const KILL_READ_PAGE_TIMEOUT_MS = 500;
/** R19-02: how long the release stage waits for a lease operation the drain ran out of time for. */
const LEASE_SETTLE_MS = 1_000;
/** R24-01: the bounded wait of one claimCommands pull; a dropped link aborts and frees the lane here. */
const CLAIM_CALL_TIMEOUT_MS = 5_000;
/** R25-03: the stop lane's own claim budget — a hung stop connection frees the lane in 250ms, not 5s (C4-KILL-01/02). */
const STOP_CLAIM_CALL_TIMEOUT_MS = 250;
/** R25-03 / R27-01: the bounded verification of a late claim receipt through C2's `assertCommandLive` fence (C2-CMD-07). */
const LATE_CLAIM_VERIFY_MS = 500;
/**
 * R28-01: the stop lane verifies within C2's own 5 s port budget — a slow-but-live fence answer
 * inside that budget is valid, never dropped on the local 500 ms retry cap while the claim is still
 * live (A1 #1, C2-CMD-01/07, C4-KILL-01/02).
 */
const STOP_LATE_CLAIM_VERIFY_MS = 5_000;
/** R25-03: per-lane cap of timed-out claim pulls that may stay unsettled before new pulls wait. */
const UNSETTLED_TIMED_OUT_PULL_CAP = 2;
/** R26-02: retire a timed-out claim pull that never settles so it cannot pin the lane forever. */
const ORPHAN_UNSETTLED_RETIRE_MS = 500;
/** R26-01: bounded queue of late stop receipts awaiting a slow getCommand reread. */
const LATE_VERIFY_MAX_ATTEMPTS = 8;
const LATE_VERIFY_QUEUE_CAP = 16;
/**
 * R27-04: late-verification fence reads (`assertCommandLive`) that may be outstanding at once, over
 * the drain and every late receipt. A receipt is admitted — its read issued — only while a slot is
 * free, and a slot returns when the read SETTLES, never when its budget ends (A2 Imp #1).
 * R28-01: the cap is PER LANE — the stop lane's verification capacity is reserved, so a backlog of
 * normal receipts (whose fence reads may never settle) can never starve stop_worker verification.
 */
const LATE_VERIFY_READ_CAP = 4;
/**
 * R32-01: a queued late stop may take one paced recovery `assertCommandLive` per
 * `STOP_LANE_RECOVERY_MS` while the 4 normal slots are held by locally timed-out reads.
 * Unsettled fence reads never exceed 4 normal + 2 recovery. `claimCommands []` does not
 * refund either kind (C4-DSP-01/07, C4-KILL-02).
 */
const MAX_RECOVERY_VERIFY_READS = 2;
const MAX_TOTAL_UNSETTLED_VERIFY_READS = LATE_VERIFY_READ_CAP + MAX_RECOVERY_VERIFY_READS;
/**
 * R27-04: claim pulls whose underlying request timed out and has NOT settled. Unlike the orphan
 * pacing counter they are not retired by a timer: a lane issues no further pull while this many of its
 * connections are genuinely unsettled, so a sustained outage cannot stack requests (A2 Imp #1).
 */
const UNSETTLED_PULL_HARD_CAP = 4;
/**
 * R28-02: wall-clock recovery boundary for the stop lane's aborted claim connections. Connection
 * recovery is a backend phenomenon, not host pacing, so it is not time-scaled (like LEASE_SETTLE_MS).
 * Past it, a stop lane wedged at the hard cap asks the backend once per boundary window whether it
 * answers again, instead of staying silently wedged at zero pulls forever (A2 #2).
 */
const STOP_LANE_RECOVERY_MS = 2_000;
/** R28-02: consecutive failed recovery probes before the stop lane is explicitly reported unrecoverable. */
const STOP_LANE_PROBE_FAILURES = 3;
/**
 * R37-01/R37-04: bound ONE Goal's guard stream read. The guard is per-Goal and must never pin its
 * batch chain, the periodic scan, or the kill slot on a hung page.
 */
const GUARD_READ_BUDGET_MS = 5_000;
/**
 * R38-04: one Goal's database-clock refresh. Bounded and cancellable, and its slot stays held
 * until the underlying `tx.now()` really settles so a hung read never stacks repeated queries.
 */
const GUARD_CLOCK_READ_MS = 1_000;
/**
 * R38-05: `ctx.getTaskContext()` reads only the persisted start/task facts it needs, under the
 * claim signal and a tight local deadline inside the C6 M5 budget. A stalled early page is
 * cancelled and the task row still answers, so a recover never loses the 5 s window.
 */
const TASK_CONTEXT_READ_MS = 1_200;
/** R37-03: bound a reclaimed start_worker/run_review trace read; stop_worker reads no stream at all. */
const PRIOR_TRACE_READ_MS = 5_000;
/**
 * R34-01: recovery `claimCommands` reserved beside the ordinary stop-lane hard cap.
 * Ordinary unsettled pulls stay at 4; recovery adds at most 2. The combined ceiling is 6.
 */
const MAX_RECOVERY_CLAIM_SLOTS = 2;
const MAX_STOP_LANE_UNSETTLED_CLAIMS = UNSETTLED_PULL_HARD_CAP + MAX_RECOVERY_CLAIM_SLOTS;
/** R24-02: the bounded wait of one takeOverForKill receipt; a dropped link aborts and frees the slot. */
const TAKEOVER_CALL_TIMEOUT_MS = 2_000;
/** R19-03: how many times one advance re-reads the cursor for a batch another advance made stale. */
const STALE_BATCH_RESTARTS = 3;
const DEAD_LIVE: LiveFacts = { live: false, kill_requested: false, goal_terminal: false, stop_requested: false };

type LockSignal = TxAbortSignal & { _clearLockTimer?: () => void };

async function withKillLockDeadline<T>(
  waitMs: number,
  invoke: (signal: LockSignal, onLockAcquired: () => void) => Promise<T>,
  onTimeout?: () => void,
): Promise<T> {
  const controller = new TxAbortController();
  let settled = false;
  let lockTimedOut = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  // R23-01: the budget covers lock acquisition AND the commit receipt. When it expires the epoch
  // is fenced (onTimeout), the signal aborts, and the wait race-rejects AT ONCE — the hung
  // underlying promise is never awaited past the budget, and its late wake is swallowed so it
  // neither writes nor surfaces an unhandled rejection.
  const timeout = new Promise<never>((_, reject) => {
    timer = globalThis.setTimeout(() => {
      if (settled) return;
      lockTimedOut = true;
      controller.abort();
      try {
        onTimeout?.();
      } catch {
        // Fencing is best-effort; the abort and the race-reject still stop this wait.
      }
      reject(Object.assign(new Error("lock wait timed out"), { code: "LockTimeout" }));
    }, waitMs) as ReturnType<typeof setTimeout>;
    (timer as { unref?: () => void }).unref?.();
  });
  const signal = controller.signal as LockSignal;
  signal._clearLockTimer = () => {
    // The deadline stays armed through the commit (R23-01); acquiring the lock no longer ends it.
  };
  const invoked = Promise.resolve().then(() => invoke(signal, () => {}));
  void invoked.catch(() => {});
  try {
    const result = await Promise.race([invoked, timeout]);
    settled = true;
    return result;
  } catch (error) {
    settled = true;
    if (lockTimedOut) {
      throw Object.assign(new Error("lock wait timed out"), { code: "LockTimeout" });
    }
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function isThenable(value: unknown): value is Promise<unknown> {
  return typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";
}

function claimKeyOf(command: ClaimedCommand): string {
  return `${command.outbox_id ?? ""}:${command.claim_token ?? ""}`;
}

function normalizeClaim(row: unknown): ClaimedCommand | undefined {
  if (typeof row !== "object" || row === null) return undefined;
  const record = row as ClaimedCommand;
  const goalId = record.goalId ?? record.goal_id;
  if (typeof goalId !== "string" || typeof record.kind !== "string") return undefined;
  return { ...record, goalId, goal_id: record.goal_id ?? goalId };
}

function goalRows(value: unknown): { goal_id: string }[] {
  if (!Array.isArray(value)) return [];
  const rows: { goal_id: string }[] = [];
  for (const item of value) {
    if (typeof item === "string" && item.length > 0) rows.push({ goal_id: item });
    else if (typeof item === "object" && item !== null && typeof (item as { goal_id?: unknown }).goal_id === "string") {
      rows.push({ goal_id: (item as { goal_id: string }).goal_id });
    }
  }
  return rows;
}

function recordOf(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};
}

function lastSeqOf(events: readonly StoredEvent[]): number {
  return events.reduce((max, event) => Math.max(max, event.goal_seq), 0);
}

function bySeq(left: StoredEvent, right: StoredEvent): number {
  return left.goal_seq - right.goal_seq;
}

interface StoredKill {
  kill_id?: unknown;
  registered_at?: unknown;
  pending_goal_ids?: unknown;
}

function goalRowsIfSettled(listed: unknown): { goal_id: string }[] | undefined {
  return isThenable(listed) ? undefined : goalRows(listed);
}

/**
 * The kill id C2 registered for a Goal. A registration that is already complete is absent from
 * listIncompleteKills(), so the authoritative source is the Goal's own operator.kill event: its
 * kill_id, or the idem_key kill:<kill_id> (C2-KILL-01), read from the persisted events.
 */
export async function killIdOfGoal(store: FrozenWireStore, goalId: string): Promise<string | undefined> {
  const rows = await readEventsPaged(store, goalId, 0);
  let latest: string | undefined;
  for (const row of rows) {
    if (row.type !== "operator.kill") continue;
    const payload = typeof row.payload === "object" && row.payload !== null
      ? (row.payload as { kill_id?: unknown })
      : {};
    if (typeof payload.kill_id === "string" && payload.kill_id !== "") {
      latest = payload.kill_id;
      continue;
    }
    const idem = row.idem_key;
    if (typeof idem === "string" && idem.startsWith("kill:") && idem.length > 5) latest = idem.slice(5);
  }
  return latest;
}

/**
 * The kill row of one listed item. The frozen `listKillPending()` answers `goal_id[]`: a bare id
 * then carries only the kill id this host already knows, and nothing is read here. The kill id and
 * the lease holder a listed Goal is missing are read per Goal, bounded, by `resolveKillGoal` inside
 * the per-Goal kill scheduling (R19-01) — never in front of it, where one Goal's stalled read held
 * every other Goal out of the slot.
 */
function killRowOf(item: unknown, knownKillId: (goalId: string) => string | undefined): KillPendingGoal | undefined {
  if (typeof item !== "object" || item === null) {
    if (typeof item !== "string" || item.length === 0) return undefined;
    return { goal_id: item, kill_id: knownKillId(item) ?? "" };
  }
  const record = item as { goal_id?: unknown; kill_id?: unknown; lease_holder?: unknown };
  if (typeof record.goal_id !== "string" || record.goal_id.length === 0) return undefined;
  const row: KillPendingGoal = {
    goal_id: record.goal_id,
    kill_id: typeof record.kill_id === "string" && record.kill_id !== "" ? record.kill_id : (knownKillId(record.goal_id) ?? ""),
  };
  if (record.lease_holder === null || typeof record.lease_holder === "string") row.lease_holder = record.lease_holder;
  return row;
}

function incompleteRows(value: unknown): StoredKill[] {
  if (!Array.isArray(value)) return [];
  const rows: StoredKill[] = [];
  for (const item of value) {
    if (typeof item !== "object" || item === null) continue;
    rows.push(item as StoredKill);
  }
  return rows;
}

export function buildLiveHostPorts(deps: WireDeps, hooks: LivePortHooks): HostPorts {
  const holder = deps.holder ?? "local";
  const store = deps.store as FrozenWireStore & WireDeps["store"];
  /**
   * The store clock when the store offers one (the resumeKill retry cooldown, R22-03), else the host
   * clock. This paces LOCAL retries only: it never judges a claim — C2's `assertCommandLive` fence
   * does, under the database clock (R27-01).
   */
  const storeNowMs = (store as { nowMs?: () => number }).nowMs;
  const dbNowMs = (): number => {
    const raw = storeNowMs?.();
    return typeof raw === "number" && Number.isFinite(raw) ? raw : Date.now();
  };
  const gate = createTurnGate();
  const queues: Record<ClaimLane, ClaimedCommand[]> = { normal: [], stop: [] };
  const inflight = { normal: 0, stop: 0 };
  const claiming = { normal: 0, stop: 0 };
  /** R25-03: C2-granted receipts that did not fit the lane park here and drain as slots finish. */
  const overflowClaims: Record<ClaimLane, ClaimedCommand[]> = { normal: [], stop: [] };
  /** R25-03: timed-out pulls whose underlying connection has not settled yet, per lane. */
  const unsettledTimedOut = { normal: 0, stop: 0 };
  /** R27-04: timed-out pulls whose underlying request is genuinely still unsettled, per lane. */
  const unsettledPulls = { normal: 0, stop: 0 };
  /** R28-02: stop-lane recovery bookkeeping — one bounded probe per recovery boundary window. */
  let stopProbeInFlight = false;
  let stopProbeCtrl: TxAbortController | undefined;
  /**
   * R29-01: per-request slot accounting. Each timed-out stop pull (and each timed-out recovery
   * probe) holds ONE dead pull slot token until THAT underlying request really settles. Recovery
   * never zeroes a global counter: a late-settling probe A can neither clear probe B's in-flight
   * marker nor free slots that belong to still-hung pulls (A1 #1 / A2 #1, C4-DSP-01, C4-KILL-01).
   */
  const deadPullSlots = new Set<object>();
  /**
   * R35-02: a stop-claim slot stays occupied until THAT request settles. A recovery probe that
   * answers `[]` confirms only itself. Ordinary hung requests stay in the unified ledger shadowed
   * by this set, so a late probe can never free a slot it does not own.
   */
  const heldStopTokens = new Set<object>();
  /** R29-02: stop-lane `assertCommandLive` verifications aborted at budget end and not yet settled. */
  const abortedVerifyTokens = new Set<object>();
  /**
   * R31-01: degradation of the verification channel, counted only from `assertCommandLive`.
   * A `claimCommands` success — including `[]` — must not clear it or refund these slots.
   * The next look is `nextVerifyProbeAt`; 0 reclaimed slots always arm a full interval timer.
   */
  let verifyProbeFailures = 0;
  let nextVerifyProbeAt = 0;
  /** R32-01: recovery fence probes still unsettled. */
  let recoveryVerifyOutstanding = 0;
  /**
   * R33-02: one failure episode. A settled probe closes it; the next recovery read opens another.
   * Fatal exhaustion looks at the probes of the open episode, each with its own deadline.
   */
  let recoveryEpisode = 0;
  let recoveryEpisodeSettled = false;
  interface RecoveryVerifyProbe {
    episode: number;
    deadlineAt: number;
    settled: boolean;
  }
  const recoveryVerifyProbes: RecoveryVerifyProbe[] = [];
  let verifyFatalReported = false;
  let controlledStopStarted = false;
  let controlledShutdown: (() => void) | undefined;
  let releaseLeasesFn: (() => Promise<void>) | undefined;
  let requestVerifyFatal: () => void = () => undefined;
  /** R29-01: the identity of the probe that currently owns the one in-flight probe slot. */
  let stopProbeToken: object | undefined;
  let lastStopAbortMs = 0;
  let stopProbeFailures = 0;
  /**
   * R37-02 / R38-03: every failed recovery probe — timeout, rejection, or sync throw — increments
   * `stopProbeFailures` once per window. The R29-01c three-window budget is shared by all three.
   */
  let syncProbeFailures = 0;
  let stopDegradedReported = false;
  const laneByClaim = new Map<string, ClaimLane>();
  const held = new Map<string, number>();
  /**
   * R39-03: the epoch whose `guard.escalated(revoke_lease)` this RUNNING host persisted but whose
   * C2 self-revoke has not been confirmed. `stop` may not commit while the held epoch is still at
   * or below it; later ticks re-issue the revoke until a strictly higher fresh lease is held.
   */
  const pendingSelfRevoke = new Map<string, number>();
  const turning = new Set<string>();
  const killAdvancing = new Set<string>();
  /**
   * R21-01: serialize same-Goal batch fold/delivery/commit between this host's normal and kill
   * tracks. They share an epoch and would otherwise noteDelivery the same unconsumed seq
   * concurrently, manufacturing a false delivery_count breach. One batch chain per Goal; an
   * incoming kill preempts the normal catch-up BETWEEN batches (killPending) via the Goal abort
   * signal, never by racing an in-flight batch's delivery accounting.
   */
  const goalBatchChains = new Map<string, Promise<unknown>>();
  /**
   * R23-05: the chain generation of each Goal, bumped whenever a kill quarantines (detaches +
   * fences) a prior chain. Guard catch-up, normal batches and turn delivery capture the generation
   * at enqueue time and refuse to read/advance/escalate on a stale one, so a callback queued on a
   * detached chain never writes on the successor epoch.
   */
  const chainGenByGoal = new Map<string, number>();
  const killPending = new Set<string>();
  const runGoalBatchExclusive = <T>(goalId: string, run: () => Promise<T>): Promise<T> => {
    const prior = goalBatchChains.get(goalId) ?? Promise.resolve();
    const next = prior.then(run, run);
    const tail = next.then(() => undefined, () => undefined);
    goalBatchChains.set(goalId, tail);
    void tail.finally(() => {
      if (goalBatchChains.get(goalId) === tail) goalBatchChains.delete(goalId);
    });
    return next;
  };
  const watched = new Set<Promise<unknown>>();
  const settleWrites = new Set<Promise<unknown>>();
  /** R32-03: stop-lane recovery `claimCommands` promises, kept until the call itself settles. */
  const recoveryClaimInflight = new Set<Promise<unknown>>();
  /** R34-01: each unsettled recovery claim, with the budget that claim itself was given. */
  const recoveryClaimSlots: Array<{ deadlineAt: number; settled: boolean }> = [];
  /** R33-03: ordinary `claimCommands` promises, kept until that same underlying request settles. */
  const ordinaryClaimInflight = new Set<Promise<unknown>>();
  const gone = new Map<string, boolean>();
  const advancing = new Set<Promise<void>>();
  /**
   * R40-06: every underlying C2 `withGoalTx` this host issued, removed only in `.finally()` when the
   * transaction itself settles. An outer local timeout (a lock wait, a kill advance budget) only ends
   * the WAIT; the store must still not be disposed while this set is non-empty.
   */
  const c2TxInflight = new Set<Promise<void>>();
  const trackC2Tx = <T>(pending: Promise<T>): Promise<T> => {
    const tracked: Promise<void> = pending.then(() => undefined, () => undefined);
    c2TxInflight.add(tracked);
    void tracked.finally(() => {
      c2TxInflight.delete(tracked);
    });
    return pending;
  };
  /**
   * Wrap an advance adapter so the real C2 transaction is drained by shutdown even when the caller
   * already returned at its own lock/advance deadline.
   */
  const trackAdvanceStoreTx = <T extends object>(adapter: T): T => {
    const target = adapter as unknown as { withGoalTx: (...args: never[]) => unknown };
    const original = target.withGoalTx.bind(adapter);
    target.withGoalTx = (...args: never[]) => trackC2Tx(Promise.resolve(original(...args)));
    return adapter;
  };
  let claimsClosed = false;
  let advanceClosed = false;
  let turnClosed = false;
  /** R19-02: set by the first shutdown step; a listing or receipt that answers later starts no write. */
  let shutdownClosed = false;
  /** R31-02: aborted with the write gate so an in-flight listIncompleteKills cannot start a resume. */
  const shutdownAbort = new TxAbortController();
  let jitterRandom = Math.random;

  const watch = (value: unknown): void => {
    if (!isThenable(value)) return;
    const pending = Promise.resolve(value).then(
      () => undefined,
      (error) => {
        note(error);
        return undefined;
      },
    );
    watched.add(pending);
    void pending.finally(() => {
      watched.delete(pending);
    });
  };

  /**
   * R30-03: register an ACTUAL C2 write transaction in the shutdown write drain. `beginSpawn` and
   * `appendCommandEvents` (appendProgress) are not fire-and-forget: an unsettled one keeps
   * `waitTransactions` (and `store.dispose`) waiting, and every issued write keeps its slot in
   * `settleWrites` until the underlying request really settles — never until a local wait returns
   * (A1 #3 / A2 #3, C4-SHUT-01/01a, C2-CMD-09/10).
   */
  const trackWrite = (issue: () => unknown): Promise<unknown> => {
    const tracked = Promise.resolve(issue());
    const safe = tracked.then(
      () => {
        settleWrites.delete(safe);
      },
      () => {
        settleWrites.delete(safe);
      },
    );
    settleWrites.add(safe);
    watch(tracked);
    return tracked;
  };

  type LateVerifyEntry = { command: ClaimedCommand; lane: ClaimLane; attempts: number };  /**
   * R28-01: each lane owns its late-verification queue, drain and read cap. The stop lane's
   * reserved capacity is independent of whatever the normal lane's fence reads hold, so normal
   * claims never starve stop_worker verification (A1 #1 / A2 #1, C4-KILL-01/02).
   */
  const lateVerifyQueue: Record<ClaimLane, LateVerifyEntry[]> = { normal: [], stop: [] };
  const lateVerifyDrain: Record<ClaimLane, Promise<void> | undefined> = { normal: undefined, stop: undefined };
  /** R27-04: fence reads issued and not yet settled; a slot returns on a real settlement or on shutdown cleanup. */
  const lateVerifyReads = { normal: 0, stop: 0 };
  const lateVerifyReadWaiter: Record<ClaimLane, (() => void) | undefined> = { normal: undefined, stop: undefined };
  const releaseLateVerifyRead = (lane: ClaimLane): void => {
    lateVerifyReads[lane] = Math.max(0, lateVerifyReads[lane] - 1);
    const waiter = lateVerifyReadWaiter[lane];
    lateVerifyReadWaiter[lane] = undefined;
    waiter?.();
  };
  /**
   * R30-02: a wait for a verification read slot is BOUNDED. When every slot is held by a read that
   * never settles, only the stop lane's independent recovery probe can unblock the drain; the
   * bounded wake lets the drain re-check the recovery boundary and issue that probe instead of
   * parking on `Promise.race` over reads that may never settle (A1 #2 / A2 #1, C4-DSP-01/07).
   */
  const lateVerifyReadWaitMs = Math.max(15, Math.min(250, STOP_LANE_RECOVERY_MS));
  const waitForLateVerifyRead = (lane: ClaimLane, delayMs = lateVerifyReadWaitMs): Promise<void> => new Promise<void>((resolve) => {
    // Each lane's drain is single, so one waiter at a time per lane is enough.
    let done = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (): void => {
      if (done) return;
      done = true;
      if (timer !== undefined) clearTimeout(timer);
      if (lateVerifyReadWaiter[lane] === finish) lateVerifyReadWaiter[lane] = undefined;
      resolve();
    };
    lateVerifyReadWaiter[lane] = finish;
    timer = globalThis.setTimeout(finish, delayMs) as ReturnType<typeof setTimeout>;
    (timer as { unref?: () => void }).unref?.();
  });
  /** R28-02: the cancel controllers of issued fence reads, aborted on budget miss and on shutdown. */
  const lateVerifyCtrls = new Set<TxAbortController>();

  const closeAllGates = (reason: "shutdown" | "kill"): void => {
    claimsClosed = true;
    advanceClosed = true;
    turnClosed = true;
    if (reason === "shutdown") {
      shutdownClosed = true;
      shutdownAbort.abort();
    }
    // R27-04: a closing host keeps no late verification. Queued receipts are dropped, a late
    // re-enqueue is refused (`queueLateVerify`), the read and pull caps are released by this
    // cleanup, and the drain ends instead of re-arming from `finally` on a queue it may never
    // empty — a microtask cycle that starved every timer and the second-signal handler
    // (C4-SHUT-01/01a).
    for (const lane of ["normal", "stop"] as const) {
      lateVerifyQueue[lane].length = 0;
      lateVerifyReads[lane] = 0;
      const waiter = lateVerifyReadWaiter[lane];
      lateVerifyReadWaiter[lane] = undefined;
      waiter?.();
    }
    unsettledPulls.normal = 0;
    unsettledPulls.stop = 0;
    deadPullSlots.clear();
    heldStopTokens.clear();
    syncProbeFailures = 0;
    abortedVerifyTokens.clear();
    // R28-02: cancel every issued fence read and any recovery probe so a closing host leaves no
    // timed-out verification running against the store.
    for (const ctrl of lateVerifyCtrls) ctrl.abort();
    lateVerifyCtrls.clear();
    stopProbeCtrl?.abort();
    stopProbeCtrl = undefined;
    stopProbeInFlight = false;
    stopProbeToken = undefined;
    gate.abortInFlight(reason === "kill" ? "kill" : "shutdown");
  };

  const note = (error: unknown): void => {
    const message = error instanceof Error ? error.message : "advance failed";
    deps.onExecutorError?.(scrubPublicFailure(message, deps.knownSecrets ?? []));
  };
  /**
   * R32-01: both recovery probes hung and the unsettled fence total is at the ceiling.
   * Log once and stop the host. Do not keep calling `claimCommands` until the claim lease expires.
   */
  /**
   * R33-02 / R33-04: one idempotent stop. The served host's callback is the formal pipeline
   * (stop ticker, waitTransactions, releaseLeases, dispose). Without that binding, release the
   * leases directly so a host that is not being served still stops.
   */
  const requestControlledStop = (line: string, code: string): void => {
    // One fatal stop, one line. A later probe must not print the same refusal again.
    if (controlledStopStarted) return;
    controlledStopStarted = true;
    try {
      deps.executorLogger?.error(line);
    } catch {
      // A logger failure must not skip the controlled stop.
    }
    note(Object.assign(new Error(line), { code }));
    closeAllGates("shutdown");
    const notify = controlledShutdown;
    if (notify !== undefined) {
      notify();
      return;
    }
    const release = releaseLeasesFn;
    if (release !== undefined) void release().catch(() => undefined);
  };
  requestVerifyFatal = (): void => {
    if (verifyFatalReported) return;
    verifyFatalReported = true;
    const line = `stop_verify.unrecoverable{unsettled: ${lateVerifyReads.stop}, recovery: ${recoveryVerifyOutstanding}, cap: ${MAX_TOTAL_UNSETTLED_VERIFY_READS}}`;
    requestControlledStop(line, "StopVerifyUnrecoverable");
  };

  const hasClaimReceipt = (lane: ClaimLane, command: ClaimedCommand): boolean => {
    const key = claimKeyOf(command);
    if (queues[lane].some((row) => claimKeyOf(row) === key)) return true;
    if (overflowClaims[lane].some((row) => claimKeyOf(row) === key)) return true;
    return laneByClaim.has(key) && laneByClaim.get(key) === lane;
  };

  /**
   * R27-02: a newer store token replaces only the QUEUED receipts of an older token of the same
   * outbox (C2-CMD-07/07a). Queued receipts and execution slots are two separate books: an older
   * token that is already executing keeps its own slot lease in `laneByClaim` until its execution
   * settles, and `releaseSlot` then returns that one slot — exactly once. Deleting the lease here
   * left the older execution with nothing to return and leaked its stop-lane slot for good
   * (C4-DSP-01/04/08, C4-KILL-01).
   */
  const evictOlderTokensForOutbox = (lane: ClaimLane, outboxId: string, token: string): void => {
    queues[lane] = queues[lane].filter((row) => row.outbox_id !== outboxId || row.claim_token === token);
    overflowClaims[lane] = overflowClaims[lane].filter((row) => row.outbox_id !== outboxId || row.claim_token === token);
  };

  /**
   * R28-01: the newest claim generation admitted per outbox — `rearm_count` first, then `attempts`;
   * both only grow across C2 re-claims and rearms. A delayed late verification of an OLDER
   * generation must never displace a newer receipt already queued or active for the same outbox
   * (A2 #1, C2-CMD-01/07, C4-DSP-01/04).
   */
  const claimGenByOutbox = new Map<string, { rearm: number; attempts: number }>();
  const generationOf = (command: ClaimedCommand): { rearm: number; attempts: number } => ({
    rearm: typeof command.rearm_count === "number" ? command.rearm_count : 0,
    attempts: typeof command.attempts === "number" ? command.attempts : 0,
  });
  const noteClaimGeneration = (command: ClaimedCommand): void => {
    if (typeof command.outbox_id !== "string") return;
    const gen = generationOf(command);
    const prev = claimGenByOutbox.get(command.outbox_id);
    if (prev === undefined || gen.rearm > prev.rearm || (gen.rearm === prev.rearm && gen.attempts > prev.attempts)) {
      claimGenByOutbox.set(command.outbox_id, gen);
    }
  };

  type VerifyVerdict = "valid" | "stale" | "retry";
  /**
   * R27-01: a late receipt is verified by C2's own fence. `assertCommandLive(outbox_id,
   * claim_token)` answers, under the DATABASE clock, that the row is `running`, carries exactly this
   * token and its `claim_expires_at` has not passed (C2-CMD-01/07). The host reads no row field and
   * no local clock for this: `lease_expires_at` is not a C2 command column, and a host `Date.now()`
   * cannot judge a database deadline. A store without the fence cannot vouch for a late receipt, so
   * the receipt is dropped and C2 re-claims the command after its lease (fail closed). A read that
   * missed its budget, or a fence that failed, is `retry` — never `valid` (C4-DSP-01, C4-KILL-02).
   */
  const verifyClaimRow = async (command: ClaimedCommand, lane: ClaimLane, recovery = false): Promise<VerifyVerdict> => {
    const outboxId = command.outbox_id;
    const token = command.claim_token;
    if (typeof outboxId !== "string" || typeof token !== "string") return "stale";
    const fence: WireDeps["store"]["assertCommandLive"] = store.assertCommandLive;
    if (typeof fence !== "function") return "stale";
    // R28-01: the stop lane waits inside C2's own 5s port budget — a slow-but-live answer is valid,
    // not a local-cap retry that drops a still-live stop claim (A1 #1).
    const deadlineMs = lane === "stop"
      ? Math.max(15, scaleDuration(STOP_LATE_CLAIM_VERIFY_MS, deps.timeScale))
      : Math.max(15, scaleDuration(LATE_CLAIM_VERIFY_MS, deps.timeScale));
    let read: Promise<LiveFacts>;
    // R28-02: the fence read carries a genuine cancel signal so C2 can recycle a verification whose
    // local budget ended (A2 #2, C2 store-port.md:3).
    const ctrl = new TxAbortController();
    lateVerifyCtrls.add(ctrl);
    // R27-04: the read slot is taken BEFORE the store is asked, and returned only when this read
    // settles — a read that outlives its budget keeps its slot (A2 Imp #1).
    let probeRec: RecoveryVerifyProbe | undefined;
    if (recovery) {
      recoveryVerifyOutstanding += 1;
      if (recoveryEpisodeSettled) {
        recoveryEpisode += 1;
        recoveryEpisodeSettled = false;
      }
      probeRec = { episode: recoveryEpisode, deadlineAt: clock() + deadlineMs, settled: false };
      recoveryVerifyProbes.push(probeRec);
    }
    lateVerifyReads[lane] += 1;
    // R29-02: a stop verification that misses its budget and is aborted is tracked by its own token.
    // A confirmed backend recovery reclaims those aborted-and-still-unsettled slots, so four
    // never-settling verifications cannot wedge a recovered connection's late valid stop claim
    // (A1 #2 / A2 #3, C4-DSP-01/07, C4-KILL-02).
    const verifyToken: object | undefined = lane === "stop" ? {} : undefined;
    let aborted = false;
    // R30-02: a fence read that rejects (or resolves) BEFORE its local budget already returned its
    // slot in `settleRead`. It must never be registered as an aborted-unsettled token afterwards —
    // a recovery reclaim would subtract that slot a second time and let the drain over-issue past
    // the read cap (A2 Imp #1, C4-DSP-01/07).
    let readSettled = false;
    try {
      read = Promise.resolve(fence.call(store, outboxId, token, { signal: ctrl.signal }));
    } catch {
      lateVerifyCtrls.delete(ctrl);
      if (recovery) {
        recoveryVerifyOutstanding = Math.max(0, recoveryVerifyOutstanding - 1);
        if (probeRec !== undefined) {
          probeRec.settled = true;
          if (probeRec.episode === recoveryEpisode) recoveryEpisodeSettled = true;
        }
      }
      releaseLateVerifyRead(lane);
      return "retry";
    }
    const settleRead = (): void => {
      readSettled = true;
      lateVerifyCtrls.delete(ctrl);
      if (recovery) {
        recoveryVerifyOutstanding = Math.max(0, recoveryVerifyOutstanding - 1);
        if (probeRec !== undefined) {
          probeRec.settled = true;
          if (probeRec.episode === recoveryEpisode) recoveryEpisodeSettled = true;
        }
      }
      // R29-02: an aborted stop read that a recovery already reclaimed had its slot returned then;
      // a read still tracked (or a normal-lane read) returns its own slot on settlement.
      if (!aborted || abortedVerifyTokens.delete(verifyToken as object)) {
        releaseLateVerifyRead(lane);
      }
      // R31-01: only a settled assertCommandLive restores the verification channel.
      if (lane === "stop") verifyProbeFailures = 0;
    };
    void read.then(settleRead, settleRead);
    const facts = await withinDeadline(deadlineMs, read.then((row) => row, () => undefined));
    if (facts === TIMED_OUT || facts === undefined) {
      // The budget ended: cancel the read. Its slot still returns only on real settlement.
      ctrl.abort();
      if (verifyToken !== undefined && !readSettled) {
        aborted = true;
        abortedVerifyTokens.add(verifyToken);
        // R31-01: the verification channel records its own stuck reads. claimCommands does not
        // clear this, and it does not refund the slot the read still holds (C4-DSP-01/07).
        verifyProbeFailures += 1;
        lastStopAbortMs = clock();
        // R33-02: fatal only when every probe in THIS episode is still unsettled and past its own
        // deadline. Probe 1 timing out must not abort probe 2 while probe 2's budget remains.
        // A later episode is judged on its own probes, even if an earlier episode settled.
        if (recovery && probeRec !== undefined) {
          // R34-01: exhaustion is the slots actually occupied, across failure episodes.
          // A settled live:false probe frees its slot; every remaining recovery probe
          // must have passed its own deadline, and the lane must be at the ceiling.
          const now = clock();
          const occupied = recoveryVerifyProbes.filter((row) => !row.settled);
          // The probe whose own timer just fired counts as past its deadline. `setTimeout`
          // can run a few milliseconds before `clock()`, and this check does not run again.
          const hungPastCeiling = occupied.length >= MAX_RECOVERY_VERIFY_READS
            && occupied.every((row) => row === probeRec || now >= row.deadlineAt)
            && lateVerifyReads.stop >= MAX_TOTAL_UNSETTLED_VERIFY_READS;
          if (hungPastCeiling) requestVerifyFatal();
        }
      }
      return "retry";
    }
    return facts.live === true ? "valid" : "stale";
  };

  const enqueueVerified = (lane: ClaimLane, command: ClaimedCommand): void => {
    if (claimsClosed || hasClaimReceipt(lane, command)) return;
    const outboxId = command.outbox_id;
    const token = command.claim_token;
    if (typeof outboxId === "string" && typeof token === "string") {
      // R28-01: a delayed older-generation verification never evicts a newer valid token already
      // queued or active for the same outbox — the stale late receipt is dropped (A2 #1).
      const newest = claimGenByOutbox.get(outboxId);
      const gen = generationOf(command);
      if (newest !== undefined && (gen.rearm < newest.rearm || (gen.rearm === newest.rearm && gen.attempts < newest.attempts))) return;
      noteClaimGeneration(command);
      evictOlderTokensForOutbox(lane, outboxId, token);
    }
    const limits = laneLimits(deps.maxWorkers ?? 2);
    if (inflight[lane] + queues[lane].length < limits[lane]) {
      queues[lane].push(command);
      hooks.wake();
    } else {
      overflowClaims[lane].push(command);
    }
  };

  const verifyLateEntry = async (entry: LateVerifyEntry, recovery = false): Promise<void> => {
    let verdict: VerifyVerdict;
    try {
      verdict = await verifyClaimRow(entry.command, entry.lane, recovery);
    } catch {
      verdict = "retry";
    }
    // R27-04: a host that closed while this read was in flight keeps nothing of it.
    if (claimsClosed) return;
    if (verdict === "valid") {
      enqueueVerified(entry.lane, entry.command);
    } else if (verdict === "retry") {
      entry.attempts += 1;
      if (entry.attempts < LATE_VERIFY_MAX_ATTEMPTS && lateVerifyQueue[entry.lane].length < LATE_VERIFY_QUEUE_CAP) {
        lateVerifyQueue[entry.lane].push(entry);
      }
    }
  };

  /**
   * R31-01: when the stop verification cap is held by reads that have not settled, do not ask
   * `claimCommands` and do not refund those slots. This pass reclaims 0 slots, so the next look is
   * always `now + probeIntervalMs` on a timer. A 0ms re-probe would spin microtasks and starve
   * host timers and SIGTERM (A1 #1, A2 Imp #1, C4-DSP-01, C4-SHUT-01).
   */
  const paceStopVerify = async (): Promise<void> => {
    const now = clock();
    const degraded = verifyProbeFailures > 0 || abortedVerifyTokens.size > 0;
    let delayMs: number;
    if (!degraded || now >= nextVerifyProbeAt) {
      nextVerifyProbeAt = now + STOP_LANE_RECOVERY_MS;
      delayMs = STOP_LANE_RECOVERY_MS;
    } else {
      delayMs = Math.max(1, nextVerifyProbeAt - now);
    }
    await waitForLateVerifyRead("stop", delayMs);
  };

  /** Normal-lane slots still held. Recovery probes are outside this cap and inside the total ceiling. */
  const normalVerifyOutstanding = (lane: ClaimLane): number =>
    lateVerifyReads[lane] - (lane === "stop" ? recoveryVerifyOutstanding : 0);

  /**
   * R32-01: one recovery fence for the queued late stop. The 4 normal slots stay occupied.
   * The next probe waits a full `STOP_LANE_RECOVERY_MS` window — never a 0ms re-entry.
   */
  const issueStopRecoveryVerify = (active: Set<Promise<void>>): boolean => {
    if (verifyFatalReported || claimsClosed) return false;
    if (lateVerifyQueue.stop.length === 0) return false;
    if (normalVerifyOutstanding("stop") < LATE_VERIFY_READ_CAP) return false;
    if (abortedVerifyTokens.size < LATE_VERIFY_READ_CAP) return false;
    if (recoveryVerifyOutstanding >= MAX_RECOVERY_VERIFY_READS) return false;
    if (lateVerifyReads.stop >= MAX_TOTAL_UNSETTLED_VERIFY_READS) return false;
    const now = clock();
    if (now < nextVerifyProbeAt) return false;
    const entry = lateVerifyQueue.stop.shift();
    if (entry === undefined) return false;
    nextVerifyProbeAt = now + STOP_LANE_RECOVERY_MS;
    const task = verifyLateEntry(entry, true).finally(() => {
      active.delete(task);
    });
    active.add(task);
    return true;
  };

  /**
   * R27-04: THE one drain of a lane's late-verification queue. A receipt is admitted — and its fence
   * read issued — only while a read slot is free (`LATE_VERIFY_READ_CAP` reads outstanding on the
   * lane); a slot returns when a read settles, not when its budget ends, and the drain waits for that
   * instead of spinning. It re-arms from `finally` only while the host is open and something is
   * queued: after `closeAllGates` it ends (C4-SHUT-01/01a, A1 #4 / A2 #2).
   * R28-01: each lane drains its own queue against its own reserved read cap.
   */
  const drainLateVerifyQueue = (lane: ClaimLane): void => {
    if (lateVerifyDrain[lane] !== undefined || claimsClosed) return;
    lateVerifyDrain[lane] = (async () => {
      const active = new Set<Promise<void>>();
      while (!claimsClosed) {
        const totalCap = lane === "stop" ? MAX_TOTAL_UNSETTLED_VERIFY_READS : LATE_VERIFY_READ_CAP;
        while (
          !claimsClosed
          && lateVerifyQueue[lane].length > 0
          && normalVerifyOutstanding(lane) < LATE_VERIFY_READ_CAP
          && lateVerifyReads[lane] < totalCap
        ) {
          const entry = lateVerifyQueue[lane].shift();
          if (entry === undefined) break;
          const task = verifyLateEntry(entry).finally(() => {
            active.delete(task);
          });
          active.add(task);
        }
        if (claimsClosed) break;
        const queued = lateVerifyQueue[lane].length > 0;
        if (queued && normalVerifyOutstanding(lane) >= LATE_VERIFY_READ_CAP) {
          // R32-01: the normal cap stays 4. One paced recovery fence may still verify the queued
          // stop. claimCommands [] does not refund the hung slots (A1 #1, A2 #1).
          if (lane === "stop" && issueStopRecoveryVerify(active)) continue;
          if (lane === "stop") await paceStopVerify();
          else await waitForLateVerifyRead(lane);
          continue;
        }
        if (active.size === 0) {
          // Nothing running and something queued: every read slot is held by an unsettled read.
          if (!queued) break;
          if (lane === "stop") await paceStopVerify();
          else await waitForLateVerifyRead(lane);
          continue;
        }
        // R30-02: race a read settlement against a bounded wake so a verification-only wedge still
        // reaches the recovery probe above even while the in-flight reads never settle.
        await Promise.race([...active, waitForLateVerifyRead(lane)]);
      }
    })().finally(() => {
      lateVerifyDrain[lane] = undefined;
      if (!claimsClosed && lateVerifyQueue[lane].length > 0) drainLateVerifyQueue(lane);
    });
  };

  const queueLateVerify = (lane: ClaimLane, command: ClaimedCommand): void => {
    // R27-04: nothing is queued for a closed host — the drain could only re-arm on it.
    if (claimsClosed || lateVerifyQueue[lane].length >= LATE_VERIFY_QUEUE_CAP) return;
    lateVerifyQueue[lane].push({ command, lane, attempts: 0 });
    drainLateVerifyQueue(lane);
  };

  const acceptClaims = (lane: ClaimLane, rows: unknown): boolean => {
    if (claimsClosed || !Array.isArray(rows) || rows.length === 0) return false;
    const limits = laneLimits(deps.maxWorkers ?? 2);
    for (const row of rows) {
      const command = normalizeClaim(row);
      if (command === undefined || hasClaimReceipt(lane, command)) continue;
      if (typeof command.outbox_id === "string" && typeof command.claim_token === "string") {
        noteClaimGeneration(command);
        evictOlderTokensForOutbox(lane, command.outbox_id, command.claim_token);
      }
      // R25-03: active+queued never exceeds the lane limit; a C2-granted excess parks in overflow
      // and drains as slots finish — never dropped, never double-counted against the lane.
      if (inflight[lane] + queues[lane].length < limits[lane]) queues[lane].push(command);
      else overflowClaims[lane].push(command);
    }
    return rows.length > 0;
  };

  const availableSlots = (lane: ClaimLane): number => {
    const limits = laneLimits(deps.maxWorkers ?? 2);
    return Math.max(0, limits[lane] - inflight[lane] - claiming[lane] - queues[lane].length - overflowClaims[lane].length);
  };

  /** R25-03: parked verified receipts enter the queue as inflight slots finish, BEFORE any new pull. */
  const drainOverflow = (lane: ClaimLane): void => {
    const limits = laneLimits(deps.maxWorkers ?? 2);
    while (overflowClaims[lane].length > 0 && inflight[lane] + queues[lane].length < limits[lane]) {
      const next = overflowClaims[lane].shift();
      if (next === undefined) break;
      queues[lane].push(next);
      hooks.wake();
    }
  };

  const pull = (kind: ExecutorKind, limit: number, handoff = false): void => {
    if (claimsClosed || limit <= 0) return;
    const lane: ClaimLane = kind === "stop_worker" ? "stop" : "normal";
    // R24-01: each pull owns a bounded, abortable wait. A dropped link that never answers must not
    // pin the lane's pre-allocated slots forever: at the timeout the signal aborts and the slots are
    // released ONCE, so a recovered store's next poll/doorbell claims fresh commands (C4-DSP-01).
    const claimCtrl = new TxAbortController();
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const releaseOnce = (): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      claiming[lane] = Math.max(0, claiming[lane] - limit);
    };
    let result: unknown;
    try {
      result = store.claimCommands({
        holder,
        kinds: [kind],
        limit,
        lease_ms: leaseTtlMs(kind, deps.timeScale),
        signal: claimCtrl.signal,
      });
    } catch (error) {
      releaseOnce();
      note(error);
      return;
    }
    const acceptLate = (rows: unknown): void => {
      // R24-01 / R26-01 / R27-01: a timed-out pull's late receipt is verified by C2's
      // `assertCommandLive(outbox_id, claim_token)` fence — the store alone judges the token and the
      // claim's expiry under its own clock (C2-CMD-07/07a). A slow or failed fence read is retried
      // in a bounded queue — never dropped at the first miss. Newer store tokens replace older
      // local receipts of the same outbox (C4-DSP-01).
      if (claimsClosed || !Array.isArray(rows)) return;
      for (const row of rows) {
        const command = normalizeClaim(row);
        if (command === undefined || hasClaimReceipt(lane, command)) continue;
        // R27-04: every late receipt goes through the bounded drain — never a parallel read per row.
        queueLateVerify(lane, command);
      }
    };
    const finish = (rows: unknown): void => {
      if (settled) {
        acceptLate(rows);
        return;
      }
      releaseOnce();
      const accepted = acceptClaims(lane, rows);
      const count = Array.isArray(rows) ? rows.length : 0;
      const spare = limit - count;
      if (spare > 0 && !claimsClosed && !handoff && lane === "normal") {
        const other: ExecutorKind = kind === "start_worker" ? "run_review" : "start_worker";
        claiming[lane] += spare;
        pull(other, spare, true);
      }
      if (accepted) {
        hooks.wake();
        for (let extra = 1; extra < count; extra += 1) hooks.wake();
      }
    };
    if (isThenable(result)) {
      watch(result);
      // R25-03: the stop lane's dedicated fast budget (floor 15ms); normal keeps the 5s budget.
      const timeoutMs = lane === "stop"
        ? Math.max(15, scaleDuration(STOP_CLAIM_CALL_TIMEOUT_MS, deps.timeScale))
        : scaleDuration(CLAIM_CALL_TIMEOUT_MS, deps.timeScale);
      let unsettledReleased = false;
      // R29-01: this stop pull's own dead-slot token — added on timeout, removed only when THIS
      // request really settles. A recovery reclaim may already have cleared it (the backend proved
      // the connection dead), in which case this late settle frees nothing of a newer request.
      const pullToken: object | undefined = lane === "stop" ? {} : undefined;
      const releaseUnsettledOnce = (): void => {
        if (!timedOut || unsettledReleased) return;
        unsettledReleased = true;
        unsettledTimedOut[lane] = Math.max(0, unsettledTimedOut[lane] - 1);
        hooks.wake();
      };
      timer = globalThis.setTimeout(() => {
        if (settled) return;
        timedOut = true;
        unsettledTimedOut[lane] += 1;
        // R27-04: from here the request is genuinely unsettled until it really settles.
        unsettledPulls[lane] += 1;
        if (pullToken !== undefined) {
          deadPullSlots.add(pullToken);
          heldStopTokens.add(pullToken);
        }
        // R28-02: the stop lane's recovery boundary runs from the latest aborted connection.
        if (lane === "stop") lastStopAbortMs = clock();
        claimCtrl.abort();
        releaseOnce();
        hooks.wake();
        const retireMs = Math.max(15, scaleDuration(ORPHAN_UNSETTLED_RETIRE_MS, deps.timeScale));
        const orphanTimer = globalThis.setTimeout(releaseUnsettledOnce, retireMs) as ReturnType<typeof setTimeout>;
        (orphanTimer as { unref?: () => void }).unref?.();
      }, timeoutMs) as ReturnType<typeof setTimeout>;
      (timer as { unref?: () => void }).unref?.();
      // R25-03 / R26-02 / R27-04: the PACING counter is retired by a timer so a recovered lane is
      // not pinned, but a truly unsettled request keeps its hard-cap slot until it settles.
      // R29-01: a stop pull only decrements the hard-cap count while its OWN token is still tracked;
      // a token already reclaimed by recovery never lowers a newer request's slot.
      const settleTimedOut = (): void => {
        if (timedOut) {
          if (pullToken !== undefined) {
            heldStopTokens.delete(pullToken);
          }
          if (pullToken !== undefined ? deadPullSlots.delete(pullToken) : true) {
            unsettledPulls[lane] = Math.max(0, unsettledPulls[lane] - 1);
          }
        }
        releaseUnsettledOnce();
      };
      // R33-03: track the underlying claim, and attach the handler to THAT promise. A wrapper
      // from Promise.resolve does not mark the store's promise handled when C2 rejects on abort.
      ordinaryClaimInflight.add(result);
      void result.then(
        (rows) => {
          ordinaryClaimInflight.delete(result);
          settleTimedOut();
          finish(rows);
        },
        () => {
          ordinaryClaimInflight.delete(result);
          settleTimedOut();
          releaseOnce();
        },
      );
      return;
    }
    finish(result);
  };

  /**
   * R28-02: a stop lane wedged at the hard cap by aborted connections that never settle recovers
   * boundedly. Past the wall-clock recovery boundary ONE probe asks the backend whether it answers
   * again; a settled probe recycles the dead connections' cap slots and admits its receipt, so the
   * next poll claims and executes the stop. A store that keeps refusing is explicitly reported
   * unrecoverable for a controlled restart — never a silent wedge at zero pulls after recovery
   * (A2 #2, C4-DSP-01, C4-KILL-01/02).
   */
  const reportStopLaneDegraded = (): void => {
    if (stopProbeFailures < STOP_LANE_PROBE_FAILURES || stopDegradedReported) return;
    stopDegradedReported = true;
    note(Object.assign(
      new Error(`stop_lane.unrecoverable{unsettled: ${deadPullSlots.size}, probe_failures: ${stopProbeFailures}}`),
      { code: "StopLaneUnrecoverable" },
    ));
  };
  /**
   * R29-01: the CONFIRMING probe — the one still owning the in-flight marker when it settles —
   * proves the backend answered again, so the aborted connections' dead pull slots are recycled and
   * the failure accounting is reset. The reclaim happens exactly once per confirmed recovery, never
   * on a stale late probe receipt (A1 #1 / A2 #1, C4-DSP-01, C4-KILL-01).
   */
  const confirmStopRecovery = (): void => {
    // R35-02: drop only slots whose request has already settled. A probe must not zero tokens
    // that still belong to hung ordinary claims or to another probe.
    for (const token of [...deadPullSlots]) {
      if (!heldStopTokens.has(token)) deadPullSlots.delete(token);
    }
    unsettledPulls.stop = deadPullSlots.size;
    if (deadPullSlots.size === 0) {
      unsettledTimedOut.stop = 0;
      stopProbeFailures = 0;
      syncProbeFailures = 0;
      stopDegradedReported = false;
    }
  };
  /**
   * R35-02 / R36-01 / R38-03: the SAME unified ledger (ordinary hung + hung probes) that blocks
   * the lane also decides exhaustion. A probe that timed out, rejected, or threw counts once per
   * window; when the channel is still at the cap after the recovery budget is spent, the host
   * enters controlled shutdown instead of stranding a queued stop_worker.
   */
  const considerStopLaneExhausted = (): void => {
    if (controlledStopStarted) return;
    if (deadPullSlots.size < UNSETTLED_PULL_HARD_CAP) return;
    // R38-03: three failed probes (one per window) spend the shared recovery budget. A settled
    // probe that answers rows resets the budget and proves the backend recovered.
    if (stopProbeFailures < STOP_LANE_PROBE_FAILURES) return;
    const line = `stop_lane.unrecoverable{unsettled: ${deadPullSlots.size}, probe_failures: ${stopProbeFailures}}`;
    requestControlledStop(line, "StopLaneUnrecoverable");
  };
  /**
   * R36-01: a settled rejection spends the same budget as an empty receipt.
   * A cancel after the local timer is one attempt, not two. The caller releases only this probe's slot.
   * Two probes that are still open past their budgets keep the separate hung-slot stop.
   */
  const noteRecoveryFailure = (): void => {
    stopProbeFailures += 1;
    lastStopAbortMs = clock();
    considerStopLaneExhausted();
    reportStopLaneDegraded();
  };
  /**
   * R29-01: a late probe receipt is verified like ANY other late pull receipt — through C2's
   * `assertCommandLive` fence and the generation guard, never a direct `acceptClaims` that could
   * evict a newer queued stop token for the same outbox (A1 #1 / A2 #2, C2-CMD-01/07, C4-DSP-04).
   */
  const acceptLateStopRows = (rows: unknown): void => {
    if (!Array.isArray(rows)) return;
    for (const row of rows) {
      const command = normalizeClaim(row);
      if (command === undefined || hasClaimReceipt("stop", command)) continue;
      queueLateVerify("stop", command);
    }
  };
  const probeStopLaneRecovery = (): void => {
    if (claimsClosed || stopProbeInFlight) return;
    considerStopLaneExhausted();
    if (controlledStopStarted) return;
    const openRecovery = recoveryClaimSlots.filter((row) => !row.settled);
    if (
      openRecovery.length >= MAX_RECOVERY_CLAIM_SLOTS
      || deadPullSlots.size >= MAX_STOP_LANE_UNSETTLED_CLAIMS
    ) {
      const now = clock();
      const hungPastBudget = openRecovery.length >= MAX_RECOVERY_CLAIM_SLOTS
        && openRecovery.every((row) => now >= row.deadlineAt);
      if (hungPastBudget) {
        const line = `stop_lane.unrecoverable{unsettled: ${deadPullSlots.size}, probe_failures: ${stopProbeFailures}}`;
        requestControlledStop(line, "StopLaneUnrecoverable");
      }
      return;
    }
    if (clock() - lastStopAbortMs < STOP_LANE_RECOVERY_MS) return;
    const ctrl = new TxAbortController();
    const probeToken: object = {};
    let result: unknown;
    try {
      result = store.claimCommands({
        holder,
        kinds: ["stop_worker"],
        limit: 1,
        lease_ms: leaseTtlMs("stop_worker", deps.timeScale),
        signal: ctrl.signal,
      });
    } catch {
      // R29-01 / R37-02: a synchronous throw is a failed recovery attempt. It advances the
      // boundary (one probe per window) and enters the SAME bounded ledger as a rejected or
      // timed-out probe, so persistent throws cannot leave the stop lane wedged forever.
      // R29-01c keeps its three-window budget: three throws exhaust it, not two.
      stopProbeFailures += 1;
      syncProbeFailures += 1;
      lastStopAbortMs = clock();
      if (syncProbeFailures >= STOP_LANE_PROBE_FAILURES && deadPullSlots.size >= UNSETTLED_PULL_HARD_CAP) {
        const line = `stop_lane.unrecoverable{unsettled: ${deadPullSlots.size}, probe_failures: ${stopProbeFailures}}`;
        // One fatal line: the controlled stop is this attempt's report, so do not emit the
        // degraded line a second time (R29-01c asserts exactly one).
        stopDegradedReported = true;
        requestControlledStop(line, "StopLaneUnrecoverable");
      } else {
        reportStopLaneDegraded();
      }
      return;
    }
    if (!isThenable(result)) {
      const empty = !Array.isArray(result) || result.length === 0;
      if (empty && deadPullSlots.size > 0) {
        // R38-03: a synchronous empty receipt is a failed recovery attempt too.
        stopProbeFailures += 1;
        lastStopAbortMs = clock();
        considerStopLaneExhausted();
        return;
      }
      confirmStopRecovery();
      acceptClaims("stop", result);
      hooks.wake();
      return;
    }
    const probe = Promise.resolve(result);
    // R32-03: the local budget may give the slot back, but shutdown still drains THIS promise.
    // `claimCommands([])` and `closeAllGates` do not remove it; only settlement does.
    recoveryClaimInflight.add(probe);
    stopProbeInFlight = true;
    stopProbeCtrl = ctrl;
    stopProbeToken = probeToken;
    let probeSettled = false;
    // R30-01: THIS probe's own timed-out fact, tracked independently of `deadPullSlots` slot
    // reclamation. A confirming probe B that recycles the dead slots must not erase A's timed-out
    // status — A's late non-empty receipt still has to take the shared fence/generation path
    // (A1 #1 / A2 #2, C2-CMD-01/07, C4-DSP-01/04, C4-KILL-01/02).
    let probeTimedOut = false;
    let failureCounted = false;
    const countThisProbe = (): void => {
      if (failureCounted) return;
      failureCounted = true;
      noteRecoveryFailure();
    };
    const budget = Math.max(15, scaleDuration(STOP_CLAIM_CALL_TIMEOUT_MS, deps.timeScale));
    const slot = { deadlineAt: clock() + budget, settled: false };
    recoveryClaimSlots.push(slot);
    const timer = globalThis.setTimeout(() => {
      ctrl.abort();
      // R29-01: the timed-out probe holds ONE dead slot until IT settles. The in-flight marker is
      // released so a later boundary may probe again, but `stopProbeToken` stays until this probe
      // actually settles or a newer probe takes the marker — so a stale A never clobbers B.
      probeTimedOut = true;
      deadPullSlots.add(probeToken);
      heldStopTokens.add(probeToken);
      unsettledPulls.stop += 1;
      stopProbeInFlight = false;
      stopProbeCtrl = undefined;
      // R38-03: a timeout is a failed recovery probe like a rejection or a sync throw. It is
      // counted EXACTLY ONCE for this probe; a later rejection of the same probe must not add a
      // second attempt. It stays in the unified unsettled ledger until it really settles.
      if (!failureCounted) failureCounted = true;
      lastStopAbortMs = clock();
      stopProbeFailures += 1;
      considerStopLaneExhausted();
      reportStopLaneDegraded();
    }, budget) as ReturnType<typeof setTimeout>;
    (timer as { unref?: () => void }).unref?.();
    const onProbeSettled = (rows: unknown): void => {
      slot.settled = true;
      if (probeSettled) return;
      probeSettled = true;
      globalThis.clearTimeout(timer);
      // R30-01: the timed-out fact is this probe's own, never a slot that a confirming probe B may
      // have recycled — a stale A whose valid receipt lands after B is still fence-verified.
      const wasTimedOut = probeTimedOut;
      const isOwner = stopProbeToken === probeToken;
      // Only THIS probe's marker is cleared, and only while it is still the owner: a late-settling
      // probe A never clears a newer probe B's marker (A1 #1 / A2 #1).
      if (isOwner) {
        stopProbeInFlight = false;
        stopProbeCtrl = undefined;
        stopProbeToken = undefined;
      }
      // Return this probe's own dead slot (if it held one) — never another request's slot.
      heldStopTokens.delete(probeToken);
      if (deadPullSlots.delete(probeToken)) unsettledPulls.stop = Math.max(0, unsettledPulls.stop - 1);
      if (claimsClosed) return;
      let wake = true;
      if (isOwner) {
        const empty = !Array.isArray(rows) || rows.length === 0;
        // R35-02 / R38-03: `[]` confirms this probe only. Any still-unsettled request — ordinary
        // or another hung probe — keeps its slot. Do not wake: the lane is still at the hard cap.
        if (empty && deadPullSlots.size > 0) {
          // R35-02 / R38-03: an empty receipt that leaves blocking requests still unsettled is a
          // failed recovery attempt (exactly once; a timeout already recorded it). It advances the
          // window and spends the same shared budget as a rejection.
          if (!failureCounted) {
            failureCounted = true;
            stopProbeFailures += 1;
          }
          lastStopAbortMs = clock();
          considerStopLaneExhausted();
          wake = false;
        } else {
          // R38-03: a non-empty receipt proves the backend answered; the shared budget restarts.
          // R39-05: reset BOTH counters together, and only while no prior unsettled request still
          // contaminates this window. A partial reset left the sync-throw count to trigger the next
          // exhaustion one failure early.
          if (Array.isArray(rows) && rows.length > 0 && deadPullSlots.size === 0) {
            stopProbeFailures = 0;
            syncProbeFailures = 0;
          }
          confirmStopRecovery();
          if (wasTimedOut) acceptLateStopRows(rows);
          else acceptClaims("stop", rows);
        }
      } else if (wasTimedOut) {
        // A stale late probe receipt: never reclaims, never touches B; its rows are fence-verified.
        acceptLateStopRows(rows);
      }
      if (wake) hooks.wake();
    };
    // R33-01: one handler for both outcomes. `finally` would reject again when `probe` rejects,
    // and voiding that derived promise is an unhandled rejection that skips the shutdown drain.
    void probe.then(
      (rows) => {
        recoveryClaimInflight.delete(probe);
        onProbeSettled(rows);
      },
      (error: unknown) => {
        recoveryClaimInflight.delete(probe);
        slot.settled = true;
        note(error);
        if (probeSettled) return;
        probeSettled = true;
        globalThis.clearTimeout(timer);
        if (stopProbeToken === probeToken) {
          stopProbeInFlight = false;
          stopProbeCtrl = undefined;
          stopProbeToken = undefined;
        }
        heldStopTokens.delete(probeToken);
        if (deadPullSlots.delete(probeToken)) unsettledPulls.stop = Math.max(0, unsettledPulls.stop - 1);
        // A cancel rejection spends one shared attempt. The timer above did not.
        countThisProbe();
      },
    );
  };

  const refillLane = (lane: ClaimLane): void => {
    if (claimsClosed) return;
    // R25-03: parked verified receipts are used BEFORE issuing a new claimCommands pull, and no
    // new pull starts while the cap of timed-out unsettled connections is reached.
    drainOverflow(lane);
    if (queues[lane].length > 0) return;
    if (claiming[lane] > 0) return;
    if (unsettledTimedOut[lane] >= UNSETTLED_TIMED_OUT_PULL_CAP) return;
    // R27-04: the hard cap is decided before another request is issued, on connections that are
    // genuinely unsettled — a retire timer never frees it (A2 Imp #1). R29-01: the stop lane counts
    // its genuinely-unsettled pulls PER REQUEST (each timed-out pull/probe holds one token), so a
    // stale late probe can never zero slots that belong to other in-flight requests.
    const atHardCap = lane === "stop" ? deadPullSlots.size >= UNSETTLED_PULL_HARD_CAP : unsettledPulls[lane] >= UNSETTLED_PULL_HARD_CAP;
    if (atHardCap) {
      // R28-02: a wedged stop lane probes recovery boundedly instead of staying silent forever.
      if (lane === "stop") probeStopLaneRecovery();
      return;
    }
    const budget = availableSlots(lane);
    if (budget <= 0) return;
    claiming[lane] += budget;
    if (lane === "stop") {
      pull("stop_worker", budget);
      return;
    }
    const reviewSlice = Math.min(1, budget);
    const workerSlice = budget - reviewSlice;
    if (reviewSlice > 0) pull("run_review", reviewSlice);
    if (workerSlice > 0) pull("start_worker", workerSlice);
  };

  /**
   * R27-02: the execution of `(outboxId, token)` returns ITS OWN slot — the lease `claim` recorded,
   * which no newer token of the same outbox can have removed. The lease is deleted here, so a
   * repeated release of the same execution is a no-op (returned at most once).
   */
  const releaseSlot = (outboxId: string, token: string): void => {
    const lane = laneByClaim.get(`${outboxId}:${token}`);
    if (lane === undefined) return;
    laneByClaim.delete(`${outboxId}:${token}`);
    inflight[lane] = Math.max(0, inflight[lane] - 1);
    drainOverflow(lane);
    hooks.wake();
  };

  // R17-03: renewal failure time is keyed by (goal, epoch) only — a dead epoch's failure must never
  // revoke a healthy successor's successful renewal.
  const renewFailedByEpoch = new Map<string, number>();
  const deadEpochs = new Map<string, number>();
  const renewCutoffTimers = new Map<string, ReturnType<typeof setTimeout>>();
  const clockSource = deps.nowMs ?? (() => {
    const perf = globalThis as { performance?: { now(): number } };
    return perf.performance?.now() ?? Date.now();
  });
  const clock = (): number => clockSource();
  const renewEpochKey = (goalId: string, epoch: number): string => `${goalId}:${epoch}`;
  const leaseEpochAbort = new Map<string, TxAbortController>();
  const epochAbortSignal = (goalId: string, epoch: number): TxAbortSignal | undefined =>
    leaseEpochAbort.get(renewEpochKey(goalId, epoch))?.signal;
  const ensureEpochAbort = (goalId: string, epoch: number): TxAbortController => {
    const key = renewEpochKey(goalId, epoch);
    let ctl = leaseEpochAbort.get(key);
    if (ctl === undefined) {
      ctl = new TxAbortController();
      leaseEpochAbort.set(key, ctl);
    }
    return ctl;
  };
  const abortEpochWrites = (goalId: string, epoch: number | undefined): void => {
    if (epoch === undefined) return;
    const key = renewEpochKey(goalId, epoch);
    leaseEpochAbort.get(key)?.abort();
    leaseEpochAbort.delete(key);
  };
  const markDeadEpoch = (goalId: string, epoch: number | undefined): void => {
    if (epoch === undefined) return;
    deadEpochs.set(goalId, Math.max(deadEpochs.get(goalId) ?? -1, epoch));
    abortEpochWrites(goalId, epoch);
  };
  const acquiring = new Map<string, Promise<number | undefined>>();
  const takeOverInflight = new Map<string, Promise<{ epoch: number } | undefined>>();
  const clearRenewCutoff = (goalId: string, epoch?: number): void => {
    if (epoch !== undefined) {
      const key = renewEpochKey(goalId, epoch);
      const timer = renewCutoffTimers.get(key);
      if (timer !== undefined) {
        clearTimeout(timer);
        renewCutoffTimers.delete(key);
      }
      return;
    }
    for (const [key, timer] of [...renewCutoffTimers.entries()]) {
      if (!key.startsWith(`${goalId}:`)) continue;
      clearTimeout(timer);
      renewCutoffTimers.delete(key);
    }
  };

  /**
   * R21-02: epochs whose local loss the DB never confirmed (a renewal timed out / StoreUnavailable
   * past the 1 s cutoff). Local advancement stops at once, but the DB's 30 s TTL may still hold the
   * lease, so the pair is retained until a release succeeds, the DB confirms it gone, a newer epoch
   * is granted, or the TTL passes — and shutdown release returns every unexpired pair (C4-SHUT-01).
   */
  const unconfirmedReleaseEpochs = new Map<string, { goalId: string; epoch: number; expiresAtMs: number }>();
  const unconfirmedKey = (goalId: string, epoch: number): string => `${goalId}:${epoch}`;
  const forgetUnconfirmed = (goalId: string, epoch: number): void => {
    unconfirmedReleaseEpochs.delete(unconfirmedKey(goalId, epoch));
  };
  const pruneUnconfirmedBelow = (goalId: string, epoch: number): void => {
    for (const [key, entry] of [...unconfirmedReleaseEpochs.entries()]) {
      if (entry.goalId === goalId && entry.epoch < epoch) unconfirmedReleaseEpochs.delete(key);
    }
  };
  const retainUnconfirmed = (goalId: string, epoch: number): void => {
    unconfirmedReleaseEpochs.set(unconfirmedKey(goalId, epoch), { goalId, epoch, expiresAtMs: clock() + GOAL_LEASE_MS });
  };

  const abortLeaseLost = (goalId: string, targetEpoch?: number, confirmed = false): void => {
    if (targetEpoch !== undefined) {
      markDeadEpoch(goalId, targetEpoch);
      clearRenewCutoff(goalId, targetEpoch);
      renewFailedByEpoch.delete(renewEpochKey(goalId, targetEpoch));
      if (held.get(goalId) === targetEpoch) {
        held.delete(goalId);
        leaseTxAbort.get(goalId)?.abort();
        gate.abortGoal(goalId, "lease_lost");
        if (confirmed) forgetUnconfirmed(goalId, targetEpoch);
        else retainUnconfirmed(goalId, targetEpoch);
      } else if (confirmed) {
        forgetUnconfirmed(goalId, targetEpoch);
      }
      return;
    }
    const epoch = held.get(goalId);
    markDeadEpoch(goalId, epoch);
    held.delete(goalId);
    clearRenewCutoff(goalId);
    if (epoch !== undefined) {
      abortEpochWrites(goalId, epoch);
      renewFailedByEpoch.delete(renewEpochKey(goalId, epoch));
      if (confirmed) forgetUnconfirmed(goalId, epoch);
      else retainUnconfirmed(goalId, epoch);
    }
    leaseTxAbort.get(goalId)?.abort();
    gate.abortGoal(goalId, "lease_lost");
  };

  const isEpochWritable = (goalId: string, epoch: number): boolean => {
    if (advanceClosed) return false;
    if (held.get(goalId) !== epoch) return false;
    if ((deadEpochs.get(goalId) ?? -1) >= epoch) return false;
    const failedAt = renewFailedByEpoch.get(renewEpochKey(goalId, epoch));
    if (failedAt !== undefined && clock() - failedAt > 1_000) {
      abortLeaseLost(goalId, epoch);
      return false;
    }
    return true;
  };

  const armRenewCutoff = (goalId: string, epoch: number | undefined): void => {
    if (epoch === undefined) return;
    const timerKey = renewEpochKey(goalId, epoch);
    if (renewCutoffTimers.has(timerKey)) return;
    const failedAt = renewFailedByEpoch.get(timerKey);
    if (failedAt === undefined) return;
    const elapsed = clock() - failedAt;
    const delay = Math.max(1, 1_001 - elapsed);
    const timer = globalThis.setTimeout(() => {
      renewCutoffTimers.delete(timerKey);
      ensureEpochAbort(goalId, epoch).abort();
      markDeadEpoch(goalId, epoch);
      abortLeaseLost(goalId, epoch);
    }, delay) as ReturnType<typeof setTimeout>;
    (timer as { unref?: () => void }).unref?.();
    renewCutoffTimers.set(timerKey, timer);
  };

  const ensureLeaseHealthySync = (gId: string, expectedEpoch: number): boolean => isEpochWritable(gId, expectedEpoch);

  /**
   * R19-02: every lease operation this host started whose receipt has not been applied yet. An
   * entry settles only once its answer was applied to the epoch it names: a grant is recorded in
   * `held` or returned. The drain awaits these; when the drain runs out of time the release stage
   * still does, because a committed takeover whose receipt is in flight has already given this host
   * an epoch nobody has recorded yet.
   */
  const leaseOps = new Set<Promise<unknown>>();
  const trackLeaseOp = <T>(op: Promise<T>): Promise<T> => {
    leaseOps.add(op);
    void op.then(
      () => leaseOps.delete(op),
      () => leaseOps.delete(op),
    );
    return op;
  };

  /**
   * R19-02: the epoch this host holds for a Goal only ever rises; a receipt about an older epoch
   * never lowers it. An epoch this host already lost is no lease of this host and is never
   * recorded again — a caller that read it before the loss (the kill slot always awaits between
   * reading the held epoch and naming it) must not bring it back.
   */
  const raiseHeld = (goalId: string, epoch: number): number => {
    const current = held.get(goalId);
    if ((deadEpochs.get(goalId) ?? -1) >= epoch) return current ?? epoch;
    if (current === undefined || current < epoch) held.set(goalId, epoch);
    pruneUnconfirmedBelow(goalId, epoch);
    return held.get(goalId) ?? epoch;
  };

  const acquireOrRenew = async (goalId: string): Promise<number | undefined> => {
    const current = held.get(goalId);
    if (current !== undefined && typeof store.renewLease === "function") {
      const renew = store.renewLease as (id: string, who: string, epoch: number, ttl?: number) => unknown;
      /**
       * R19-02: the receipt answers for (goalId, current) and for nothing else. A takeover may have
       * moved this host to a newer epoch while the renewal was in flight; an answer about the old
       * epoch then leaves `held` alone and this host goes on with the epoch it holds now.
       */
      const superseded = (): boolean => held.get(goalId) !== current;
      let renewed: unknown;
      try {
        renewed = await Promise.resolve(renew.call(store, goalId, holder, current, GOAL_LEASE_MS));
      } catch (error) {
        if (superseded()) return held.get(goalId);
        const code = typeof error === "object" && error !== null && "code" in error ? String(error.code) : "";
        if (code === "LeaseLost" || code === "lease_lost") {
          abortLeaseLost(goalId, current, true);
          return undefined;
        }
        if (code === "StoreUnavailable") {
          const key = renewEpochKey(goalId, current);
          if (!renewFailedByEpoch.has(key)) {
            renewFailedByEpoch.set(key, clock());
            armRenewCutoff(goalId, current);
          }
          if (!isEpochWritable(goalId, current)) {
            gate.abortGoal(goalId, "lease_lost");
            return undefined;
          }
          note(error);
          return current;
        }
        note(error);
        throw error;
      }
      if (superseded()) return held.get(goalId);
      if (renewed === true) {
        const epochKey = renewEpochKey(goalId, current);
        const failedAt = renewFailedByEpoch.get(epochKey);
        if (failedAt !== undefined && clock() - failedAt > 1_000) {
          abortLeaseLost(goalId, current);
          gate.abortGoal(goalId, "lease_lost");
          return undefined;
        }
        renewFailedByEpoch.delete(epochKey);
        clearRenewCutoff(goalId, current);
        return current;
      }
      // The DB confirmed this host no longer holds the epoch: nothing left to return at shutdown.
      abortLeaseLost(goalId, current, true);
    }
    // R20-03: SIGTERM may have closed the gate while the renewal was in flight (it answered false).
    // Re-check before any acquireLease: a closed gate aborts without starting a new acquisition.
    if (advanceClosed) return undefined;
    if (typeof store.acquireLease !== "function") return undefined;
    const releaseDeadEpoch = async (epoch: number): Promise<void> => {
      if (typeof store.releaseLease === "function") {
        await Promise.resolve(store.releaseLease(goalId, holder, epoch));
      } else if (typeof store.revokeLease === "function") {
        await Promise.resolve(store.revokeLease(goalId, holder, epoch));
      }
    };
    const deadFloor = deadEpochs.get(goalId) ?? -1;
    for (let attempt = 0; attempt < 4; attempt += 1) {
      // R21-02: SIGTERM may close the gate while a releaseDeadEpoch await is in flight; re-check at
      // the top of EVERY iteration so no acquireLease starts after shutdown (C4-SHUT-01).
      if (advanceClosed) return undefined;
      const lease = await Promise.resolve(store.acquireLease(goalId, holder, GOAL_LEASE_MS));
      if (lease === null || lease === undefined || typeof lease.epoch !== "number") return undefined;
      const heldNow = held.get(goalId);
      // R19-02: a grant older than an epoch this host already holds was answered after a takeover
      // moved the Goal on. It is returned at once and it never lowers `held`.
      if (heldNow !== undefined && heldNow > lease.epoch) {
        await releaseDeadEpoch(lease.epoch).catch(() => undefined);
        return heldNow;
      }
      if (lease.epoch <= deadFloor) {
        await releaseDeadEpoch(lease.epoch);
        continue;
      }
      held.set(goalId, lease.epoch);
      pruneUnconfirmedBelow(goalId, lease.epoch);
      return lease.epoch;
    }
    return undefined;
  };
  /**
   * One acquisition in flight per Goal: a renewal and an advance that start together share it, so
   * every transaction of the Goal is fenced by the one epoch this host holds (C4-SCH-01).
   */
  const dropEpochIfClosed = async (goalId: string, epoch: number | undefined): Promise<number | undefined> => {
    if (epoch === undefined || !advanceClosed) return epoch;
    /**
     * R18-04: the granted epoch is tracked before it is released, so a failed release leaves it in
     * `held` for releaseLeases to retry within the shutdown budget — the return responsibility is
     * never lost.
     * R19-02: the receipt owns exactly (goalId, epoch). It is recorded only when no newer epoch of
     * the same Goal is already held, and it forgets only itself: a late answer about an old epoch
     * never covers — or later deletes — the newer lease this host still has to return.
     */
    const newer = held.get(goalId);
    const superseded = newer !== undefined && newer > epoch;
    if (!superseded) held.set(goalId, epoch);
    if (typeof store.releaseLease === "function") {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        try {
          await Promise.resolve(store.releaseLease(goalId, holder, epoch));
          break;
        } catch (error) {
          const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
          if (code !== "StoreUnavailable" || attempt >= 2) {
            // Unconfirmed: keep it tracked so releaseLeases reports an explicit non-zero failure.
            markDeadEpoch(goalId, epoch);
            return superseded ? newer : epoch;
          }
          await new Promise<void>((resolve) => { globalThis.setTimeout(resolve, 25); });
        }
      }
    }
    markDeadEpoch(goalId, epoch);
    // R19-02: exactly the epoch that was answered is forgotten; a newer held epoch stays.
    if (held.get(goalId) === epoch) held.delete(goalId);
    return held.get(goalId);
  };

  const ensureLease = (goalId: string): Promise<number | undefined> => {
    if (advanceClosed) return Promise.resolve(undefined);
    const pending = acquiring.get(goalId);
    if (pending !== undefined) return pending;
    const tracked: Promise<number | undefined> = trackLeaseOp(
      acquireOrRenew(goalId)
        .then(
          (epoch) => dropEpochIfClosed(goalId, epoch),
          () => undefined,
        )
        .finally(() => {
          // R19-02: an entry of `acquiring` is removed only by the operation that owns it.
          if (acquiring.get(goalId) === tracked) acquiring.delete(goalId);
        }),
    );
    acquiring.set(goalId, tracked);
    return tracked;
  };

  /** C3 `Deps = { hash(utf8) → 64hex }` (state-machine.md:20): one object for every C3 call this host makes. */
  const c3Deps = machineDeps();

  /** C3 `projection(state)`; a host wired without it cannot commit a batch (C4-SCH-04). */
  const projectionOf = (state: unknown): unknown => {
    if (typeof deps.machine.projection !== "function") {
      throw Object.assign(new Error("projection required"), { code: "ProjectionRequired" });
    }
    return deps.machine.projection(state);
  };

  /** `step(state, event, deps)`: the fold and every caller of C4 that steps an event share one deps object. */
  const stepOf = (state: unknown, event: StoredEvent): import("./scheduler.js").StepResult => {
    return deps.machine.step(state, event, c3Deps) as import("./scheduler.js").StepResult;
  };

  /** C3 `store_unavailable` back-off for one advance (C4-SCH-01). */
  const retryOptions: RetryOptions = {
    random: jitterRandom,
    async sleep(ms) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, ms);
      });
    },
    log: (line) => deps.onExecutorError?.(line),
  };

  /**
   * What this host last folded for a Goal: the input of C3 `detectRunaway(state, limits, now_ts)`,
   * and — while `cursor` is the persisted consumer cursor — the fold a turn transaction starts from.
   */
  interface GoalFold {
    state: unknown;
    /** The consumer cursor the state is the fold at. */
    cursor: number;
    limits: Record<string, unknown>;
    /** Database clock read under the lease (C3 V-14), as an ISO-8601 UTC string. */
    now: string;
    /** Highest runaway level the Goal's events have recorded; -1 for none. */
    recorded: number;
  }

  const folds = new Map<string, GoalFold>();
  /** R35-05: the runaway check queued at a batch commit, awaited after that batch leaves the chain. */
  const committedGuard = new Map<string, Promise<void>>();
  /**
   * R36-02/03: the per-batch guard is bound after `commitGuardLevels` exists. Until then it is a no-op.
   * It evaluates only the Goal that just committed.
   */
  const goalGuards: { evaluate: (goalId: string, committedSeq?: number) => Promise<boolean> } = {
    evaluate: () => Promise.resolve(false),
  };
  /** Goals at `abort` or above on the ladder: no new turn is started for them (C4-GRD-03). */
  const blockedTurns = new Set<string>();
  const pendingEmergencyBreaches = new Map<string, {
    detector: string;
    observed: number;
    threshold: number;
    consecutiveFailures: number;
  }>();
  const emergencyFlushInflight = new Map<string, Promise<void>>();
  /** R32-03: recovery claims and emergency flushes the shutdown drain must see settle. */
  const shutdownDrainLeft = (): Promise<unknown>[] => [
    ...ordinaryClaimInflight,
    ...recoveryClaimInflight,
    ...emergencyFlushInflight.values(),
  ];
  const leaseTxAbort = new Map<string, TxAbortController>();
  const schedulerConcurrency = deps.schedulerConcurrency ?? 4;
  let normalAdvanceSlots = 0;
  /**
   * R23-01: the idempotent normal-slot releaser of each in-flight normal advance, by Goal. When a
   * kill quarantines a hung normal batch it releases that batch's slot AT ONCE (turning + the
   * concurrency count), so another Goal is not starved behind a read that never settles. The
   * hung invocation's own `finally` calls the same releaser later — a no-op, never a double free.
   */
  const normalSlotReleasers = new Map<string, () => void>();

  /** Every promise that writes for a Goal under its lease; shutdown and `waitAdvances` drain them. */
  const trackAdvance = <T>(pending: Promise<T>): Promise<T> => {
    const tracked: Promise<void> = pending.then(
      () => undefined,
      () => undefined,
    );
    advancing.add(tracked);
    void tracked.finally(() => {
      advancing.delete(tracked);
    });
    return pending;
  };

  /**
   * Read the Goal under this host's lease: the consumer cursor, the Goal row (kill flag, terminal
   * state), the database time and the last event seq. `epoch` is the lease `ensureLease`
   * returned, never a placeholder.
   */
  const headForGoal = async (
    goalId: string,
    epoch: number,
    events: readonly StoredEvent[],
    lockSignal?: LockSignal,
  ): Promise<{ head: GoalHead; row: Record<string, unknown>; now: string }> => {
    ensureEpochAbort(goalId, epoch);
    const composite = combineAbortSignals(lockSignal, epochAbortSignal(goalId, epoch));
    try {
    const frozen = store as FrozenWireStore;
    let cursor = 0;
    let row: Record<string, unknown> = {};
    let now = "";
    if (typeof frozen.withGoalTx === "function") {
      const read = await trackC2Tx(Promise.resolve(frozen.withGoalTx(goalId, { holder, epoch }, async (tx) => {
        lockSignal?._clearLockTimer?.();
        return {
          cursor: typeof tx.getCursor === "function" ? await Promise.resolve(tx.getCursor("scheduler")) : undefined,
          row: typeof tx.readGoal === "function" ? await Promise.resolve(tx.readGoal()) : undefined,
          now: typeof tx.now === "function" ? await Promise.resolve(tx.now()) : undefined,
        };
      }, composite.signal)));
      const readRecord = typeof read === "object" && read !== null ? (read as { cursor?: unknown; row?: unknown; now?: unknown }) : {};
      if (typeof readRecord.cursor === "number") cursor = readRecord.cursor;
      if (typeof readRecord.row === "object" && readRecord.row !== null) row = readRecord.row as Record<string, unknown>;
      if (typeof readRecord.now === "string") now = readRecord.now;
    }
    const last = events.reduce((max, event) => Math.max(max, event.goal_seq), cursor);
    const limits = guardLimitsOf(events);
    return {
      head: {
        goal_id: goalId,
        cursor,
        last_seq: last,
        kill_requested: row["kill_requested"] === true,
        ...(Object.keys(limits).length > 0 ? { limits } : {}),
      },
      row,
      now,
    };
    } finally {
      composite.dispose();
    }
  };

  /** Frozen C3 signatures: `Goal.rehydrate(events, deps)`, `step(state, event, deps)`, `projection(state)`. */
  const advanceMachine: AdvanceMachine = {
    rehydrate(batch) {
      return deps.machine.rehydrate(batch, c3Deps);
    },
    step(state, event) {
      return stepOf(state, event);
    },
    ...(deps.machine.emergencyStop !== undefined
      ? {
          emergencyStop(facts, reason, summary, causationId) {
            const produced = deps.machine.emergencyStop?.(facts, reason, summary, causationId);
            if (Array.isArray(produced)) return { events: produced as Array<{ type: string }> };
            return { events: [] };
          },
        }
      : {}),
    project: projectionOf,
  };

  /** Advance one Goal and return the view of the state AFTER the batch (C4-SCH-04: projection = fold at the cursor). */
  const advanceBatchUnlocked = async (
    goalId: string,
    epoch: number,
    options?: { forKill?: boolean; killReadBudgetMs?: number },
  ): Promise<AdvanceView> => {
    ensureEpochAbort(goalId, epoch);
    const killWaitMs = scaleDuration(KILL_LOCK_WAIT_MS, deps.timeScale);
    const fenceOnTimeout = (): void => markDeadEpoch(goalId, epoch);
    /** R22-01: the kill track's own stream read is bounded by the remaining enqueue-time budget. */
    const readKillEventsBounded = (budgetMs: number): Promise<StoredEvent[]> =>
      new Promise<StoredEvent[]>((resolve, reject) => {
        // R23-01 / R40-03: one page that misses the budget aborts its own signal and fences the
        // epoch, so a late page wake throws Aborted instead of feeding a fold on a dead epoch. The
        // budget is per page: each answered page re-arms it, so healthy pagination is not a lock
        // timeout no matter how long the whole batch takes.
        const controller = new TxAbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const arm = (): void => {
          if (timer !== undefined) globalThis.clearTimeout(timer);
          timer = globalThis.setTimeout(() => {
            controller.abort();
            markDeadEpoch(goalId, epoch);
            reject(Object.assign(new Error("kill read timed out"), { code: "LockTimeout" }));
          }, budgetMs) as ReturnType<typeof setTimeout>;
          (timer as { unref?: () => void }).unref?.();
        };
        arm();
        const read = readEventsPaged(
          store as FrozenWireStore,
          goalId,
          1,
          500,
          Number.MAX_SAFE_INTEGER,
          controller.signal,
          () => arm(),
        );
        void read.catch(() => {});
        read.then(
          (rows) => { if (timer !== undefined) globalThis.clearTimeout(timer); resolve(rows); },
          (error: unknown) => { if (timer !== undefined) globalThis.clearTimeout(timer); reject(error); },
        );
      });
    const leaseWritable = (): boolean => isEpochWritable(goalId, epoch);
    const leaseAbort = (): TxAbortSignal | undefined => epochAbortSignal(goalId, epoch);
    const advanceStore = trackAdvanceStoreTx(createFrozenAdvanceStore(
      store,
      { holder, epoch },
      deps.faults,
      deps.knownSecrets,
      leaseWritable,
      leaseAbort,
    ));
    const retryBase = {
      ...retryOptions,
      nowMs: clock,
      renewFailedAtMs: () => renewFailedByEpoch.get(renewEpochKey(goalId, epoch)),
      leaseWritable,
    };
    /** One attempt: the stream, the cursor read under the lock, and the batch prepared from that cursor. */
    const attempt = async (): Promise<{
      events: StoredEvent[];
      head: GoalHead;
      row: Record<string, unknown>;
      now: string;
      outcome: AdvanceOutcome;
    }> => {
      const events = options?.forKill === true && options.killReadBudgetMs !== undefined
        ? await readKillEventsBounded(options.killReadBudgetMs)
        : await readEventsPaged(store as FrozenWireStore, goalId);
      if (recordedGuardLevelOf(events) >= guardLevelIndex("abort")) blockedTurns.add(goalId);
      const headBundle = options?.forKill === true
        ? await withKillLockDeadline(killWaitMs, (readSignal) => headForGoal(goalId, epoch, events, readSignal), fenceOnTimeout)
        : await headForGoal(goalId, epoch, events);
      // R35-05: the guard sees this batch's post-fold state. The chain join is deferred until
      // advanceLive awaits `committedGuard`, so it does not deadlock on this batch's own chain.
      advanceStore.onCommitted = (committedGoalId, _stepped, committed) => {
        if (committed === undefined) return;
        const prior = folds.get(committedGoalId);
        folds.set(committedGoalId, {
          state: committed.state,
          cursor: committed.cursor,
          limits: prior?.limits ?? limitsSnapshotOf(events),
          now: headBundle.now,
          recorded: Math.max(prior?.recorded ?? -1, recordedGuardLevelOf(events)),
        });
        // R36-03: every committed batch, including the one that reaches the stream tail, evaluates
        // THIS Goal's guard before advanceLive can start a turn. The job is not returned: awaiting
        // it here would deadlock on the batch chain. advanceLive awaits it after the batch returns.
        const job = goalGuards.evaluate(committedGoalId, committed.cursor).then(() => undefined, (error: unknown) => {
          note(error);
        });
        committedGuard.set(committedGoalId, job);
      };
      // R40-03: the row-lock wait is bounded per lock acquisition inside `inGoalTx`. The batch's
      // pagination, `noteDelivery` calls and commit receipt are deliberately outside that budget;
      // each read page gets its own wait and the whole batch carries the epoch abort signal.
      const batchAbort = leaseAbort();
      const outcome = options?.forKill === true
        ? await advanceWithRetry(headBundle.head, advanceStore, advanceMachine, {
            ...retryBase,
            lockWaitMs: killWaitMs,
            onLockTimeout: fenceOnTimeout,
            readWaitMs: killWaitMs,
            ...(batchAbort !== undefined ? { lockSignal: batchAbort } : {}),
          })
        : await advanceWithRetry(headBundle.head, advanceStore, advanceMachine, retryBase);
      return { events, ...headBundle, outcome };
    };
    let { events, head, row, now, outcome } = await attempt();
    // R19-03: the normal slot and the kill slot of this host share an epoch and may both prepare a
    // batch from the same cursor. The scheduler abandons the batch that lost the race — nothing of
    // it was stepped or written — and the cursor is read under the lock again for a fresh batch, a
    // bounded number of times, instead of re-stepping the range another advance already committed.
    for (let restart = 1; outcome.stale === true && restart < STALE_BATCH_RESTARTS; restart += 1) {
      ({ events, head, row, now, outcome } = await attempt());
    }
    // The fold this host will hand to C3 `detectRunaway` until the next advance.
    if (outcome.state !== undefined) {
      const priorFold = folds.get(goalId);
      folds.set(goalId, {
        state: outcome.state,
        cursor: outcome.cursor,
        limits: limitsSnapshotOf(events),
        now,
        // A guard that already recorded a level on the pre-replacement fold must not be wiped.
        recorded: Math.max(priorFold?.recorded ?? -1, recordedGuardLevelOf(events)),
      });
    } else {
      folds.delete(goalId);
    }
    // A stop (poison, emergency) leaves no batch state; the Goal row read after it is the authority.
    // R24-02: on the kill track this read is bounded too — a hung post-batch head must fence the epoch
    // and recover via takeover, never pin killAdvancing forever (C4-SCH-05, C4-KILL-03).
    const after = outcome.state === undefined
      ? (options?.forKill === true
          ? (await withKillLockDeadline(killWaitMs, (readSignal) => headForGoal(goalId, epoch, events, readSignal), fenceOnTimeout)).row
          : (await headForGoal(goalId, epoch, events)).row)
      : row;
    return advanceView({
      goalId,
      projection: outcome.state === undefined ? undefined : projectionOf(outcome.state),
      events,
      killRequested: head.kill_requested,
      cursor: outcome.cursor,
      lastSeq: head.last_seq,
      row: after,
    });
  };

  /**
   * R22-01: a kill batch starts its wait budget at ENQUEUE time. It waits for the Goal's prior
   * batch only up to that budget; a prior batch that never settles (a hung ordinary read or row
   * lock) is quarantined — its epoch is fenced dead and the chain detaches from it — and the
   * caller takes over on a newer epoch. A prior batch that settles within the budget still runs
   * the kill serialized behind it (R21-01: no concurrent same-epoch delivery accounting).
   */
  const advanceBatchForKill = async (goalId: string, epoch: number): Promise<AdvanceView> => {
    const deadlineAt = clock() + scaleDuration(KILL_LOCK_WAIT_MS, deps.timeScale);
    killPending.add(goalId);
    for (;;) {
      const prior = goalBatchChains.get(goalId);
      if (prior === undefined) break;
      const remaining = deadlineAt - clock();
      const settled = remaining > 0
        ? await withinDeadline(remaining, prior.then(() => true, () => true))
        : TIMED_OUT;
      if (settled !== TIMED_OUT) continue;
      // The prior batch missed the kill wait budget: fence its epoch so a late wake can never
      // noteDelivery or commit, detach the chain, and let advanceLive take over a newer epoch.
      markDeadEpoch(goalId, epoch);
      if (goalBatchChains.get(goalId) === prior) goalBatchChains.delete(goalId);
      // R23-05: bump the chain generation so any callback queued on the detached chain is stale.
      chainGenByGoal.set(goalId, (chainGenByGoal.get(goalId) ?? 0) + 1);
      // R23-01: the quarantined normal batch's slot is freed now, not when its hung read settles.
      normalSlotReleasers.get(goalId)?.();
      throw Object.assign(new Error("kill wait budget exhausted"), { code: "LockTimeout" });
    }
    // R40-03: once the prior batch settled inside the enqueue wait, each read page and each lock
    // acquisition gets its own budget. The batch's total duration is not the lock budget.
    const readBudgetMs = Math.max(1, scaleDuration(KILL_READ_PAGE_TIMEOUT_MS, deps.timeScale));
    return runGoalBatchExclusive(goalId, () => advanceBatchUnlocked(goalId, epoch, { forKill: true, killReadBudgetMs: readBudgetMs }));
  };

  /** R21-01: every batch of a Goal — normal or kill track — runs alone on that Goal's chain. */
  const advanceBatch = (goalId: string, epoch: number, options?: { forKill?: boolean }): Promise<AdvanceView> => {
    if (options?.forKill === true) return advanceBatchForKill(goalId, epoch);
    // R23-05: a normal batch queued on a chain the kill later detached is stale: it must not read
    // or commit on the successor epoch.
    const enqueuedGen = chainGenByGoal.get(goalId) ?? 0;
    return runGoalBatchExclusive(goalId, () => {
      if ((chainGenByGoal.get(goalId) ?? 0) !== enqueuedGen || !isEpochWritable(goalId, epoch)) {
        throw Object.assign(new Error("stale batch chain"), { code: "LeaseLost" });
      }
      return advanceBatchUnlocked(goalId, epoch, options);
    });
  };

  /**
   * R40-05: revoke the named epoch and re-acquire. Success is only proof when a STRICTLY HIGHER lease
   * is held: a lost `commit_unknown` receipt can leave the revoke already applied, so a same-epoch
   * renewal is not completion. The pending entry is cleared only on that proof.
   */
  const revokePendingLease = async (goalId: string, revokeEpoch: number): Promise<number | undefined> => {
    if (typeof store.revokeLease === "function") {
      try {
        await Promise.resolve(store.revokeLease(goalId, holder, revokeEpoch));
        markDeadEpoch(goalId, revokeEpoch);
        forgetUnconfirmed(goalId, revokeEpoch);
        if (held.get(goalId) === revokeEpoch) held.delete(goalId);
      } catch {
        // The revoke may have landed even though its receipt was lost. Do not clear the pending
        // entry here; a strictly higher lease below is the proof that it did.
      }
    }
    const newEpoch = await ensureLease(goalId);
    if (newEpoch !== undefined && newEpoch > revokeEpoch && pendingSelfRevoke.get(goalId) === revokeEpoch) {
      pendingSelfRevoke.delete(goalId);
    }
    return newEpoch;
  };

  /**
   * Record the runaway ladder from the level after the highest recorded one up to the level C3
   * returned, one `guard.escalated` per level, each in an advance transaction together with its
   * state-machine effects (C4-GRD-03). The backlog is folded first, so a record never lands
   * beyond an event the cursor has not reached. `revoke_lease` then self-revokes and re-acquires.
   */
  /**
   * R22-02: guard catch-up consumes the same backlog an ordinary or kill batch would, so it runs
   * on the Goal's batch chain too — never concurrently noteDelivery'ing the same unconsumed seq
   * at the same epoch (C4-SCH-03, C4-GRD-02). Kill preemption still applies via the chain.
   */
  const commitGuardLevels = (
    goalId: string,
    fold: GoalFold,
    target: number,
    hit: Record<string, unknown>,
    enqueuedGuardGen: number = guardGenByGoal.get(goalId) ?? 0,
  ): Promise<boolean> => {
    // R23-05: capture the chain generation + epoch at enqueue time; a wake-up on a detached
    // chain (kill quarantine) or a fenced epoch writes nothing.
    const enqueuedGen = chainGenByGoal.get(goalId) ?? 0;
    const expectedEpoch = held.get(goalId);
    return runGoalBatchExclusive(goalId, () => {
      if ((chainGenByGoal.get(goalId) ?? 0) !== enqueuedGen
        || (guardGenByGoal.get(goalId) ?? 0) !== enqueuedGuardGen
        || expectedEpoch === undefined
        || held.get(goalId) !== expectedEpoch
        || !isEpochWritable(goalId, expectedEpoch)) {
        return Promise.resolve(false);
      }
      return commitGuardLevelsUnlocked(goalId, fold, target, hit, enqueuedGen, expectedEpoch, enqueuedGuardGen);
    });
  };

  /**
   * R38-04: a timed-out Guard read is CANCELLED through C2 and its slot stays held until the
   * underlying request really settles. A later tick of the SAME Goal therefore never stacks a
   * second read behind a hung page; another Goal's read has its own slot.
   */
  const guardReadByGoal = new Map<string, Promise<StoredEvent[] | undefined>>();
  /** R39-04: every guard page read this host issued, cancelled when the drain deadline arrives. */
  const guardReadCtrls = new Set<TxAbortController>();
  /** R38-04: one clock read per Goal, held until its underlying transaction settles. */
  const guardClockReads = new Map<string, Promise<void>>();
  const readGuardEventsBounded = async (goalId: string): Promise<StoredEvent[] | undefined> => {
    if (guardReadByGoal.has(goalId)) return undefined;
    const ctrl = new TxAbortController();
    guardReadCtrls.add(ctrl);
    const budget = Math.max(15, scaleDuration(GUARD_READ_BUDGET_MS, deps.timeScale));
    const timer = globalThis.setTimeout(() => ctrl.abort(), budget) as ReturnType<typeof setTimeout>;
    (timer as { unref?: () => void }).unref?.();
    const read = readEventsPaged(store as FrozenWireStore, goalId, 1, 500, Number.MAX_SAFE_INTEGER, ctrl.signal);
    const tracked: Promise<StoredEvent[] | undefined> = Promise.resolve(read).then(
      (rows) => rows,
      () => undefined,
    ).finally(() => {
      globalThis.clearTimeout(timer);
      guardReadCtrls.delete(ctrl);
      if (guardReadByGoal.get(goalId) === tracked) guardReadByGoal.delete(goalId);
    });
    guardReadByGoal.set(goalId, tracked);
    const rows = await withinDeadline(budget, tracked);
    // The local wait ended: the signal is already aborted, and the slot above still belongs to
    // THIS request until it settles.
    return rows === TIMED_OUT ? undefined : rows;
  };

  /** R40-05: read the stream for reconciliation, joining an already in-flight page read of this Goal. */
  const readGuardEventsSettled = async (goalId: string): Promise<StoredEvent[] | undefined> => {
    const inflight = guardReadByGoal.get(goalId);
    if (inflight !== undefined) return inflight;
    return readGuardEventsBounded(goalId);
  };

  /**
   * R40-05: reconcile the level recorded on the stream with the self-revocation this host started
   * but never confirmed. Runs before the `target <= recorded` early return AND before appending a
   * duplicate `revoke_lease`: the persisted event proves the level, the old epoch still names what
   * must be revoked, and only a strictly higher lease completes it.
   */
  const drainPendingSelfRevoke = async (goalId: string, fold: GoalFold): Promise<boolean> => {
    const pending = pendingSelfRevoke.get(goalId);
    if (pending === undefined) return true;
    const events = await readGuardEventsSettled(goalId);
    if (events === undefined) return false;
    const persisted = recordedGuardLevelOf(events);
    if (persisted > fold.recorded) fold.recorded = persisted;
    if (persisted < guardLevelIndex("revoke_lease")) {
      // The append never landed; the ladder may record it normally on a later pass.
      pendingSelfRevoke.delete(goalId);
      return true;
    }
    const current = held.get(goalId);
    if (current !== undefined && current > pending) {
      pendingSelfRevoke.delete(goalId);
      return true;
    }
    const next = await revokePendingLease(goalId, pending);
    return next !== undefined && next > pending;
  };

  const commitGuardLevelsUnlocked = async (
    goalId: string,
    fold: GoalFold,
    target: number,
    hit: Record<string, unknown>,
    enqueuedGen: number,
    expectedEpoch: number,
    enqueuedGuardGen: number = guardGenByGoal.get(goalId) ?? 0,
  ): Promise<boolean> => {
    // R24-03: the chain generation must still match AND no kill may be pending after EVERY await.
    // The epoch is PINNED to the one captured at enqueue; it is never re-read from `held` to adopt a
    // newer kill epoch after detachment. It advances only across a deliberate self-revoke/re-acquire
    // while the generation is still the enqueued one (C4-SCH-01/05, C4-GRD-03, C2-LEASE-02/03).
    // R37-01: a kill that started after this evaluation did invalidates it through `guardGen`.
    const chainFresh = (): boolean => (chainGenByGoal.get(goalId) ?? 0) === enqueuedGen
      && (guardGenByGoal.get(goalId) ?? 0) === enqueuedGuardGen
      && !killPending.has(goalId);
    let activeEpoch = expectedEpoch;
    // R40-05: reconcile a previously recorded `revoke_lease` with the self-revoke this host has not
    // completed BEFORE the ladder appends anything on top of it.
    if (!(await drainPendingSelfRevoke(goalId, fold))) return false;
    const drainedEpoch = held.get(goalId);
    if (drainedEpoch !== undefined && drainedEpoch > activeEpoch) activeEpoch = drainedEpoch;
    /**
     * R39-03: perform (or re-issue) the self-revoke of `revokeEpoch`. Success is only complete once
     * a strictly higher lease is held; a lost receipt is recovered the same way. The pending entry
     * stays in place on failure, so no later tick can jump to `stop` on the old epoch.
     */
    const performSelfRevoke = async (revokeEpoch: number): Promise<number | undefined> => {
      const newEpoch = await revokePendingLease(goalId, revokeEpoch);
      if (!chainFresh()) return undefined;
      if (newEpoch === undefined || newEpoch <= revokeEpoch) return undefined;
      return newEpoch;
    };
    try {
      for (let level = fold.recorded + 1; level <= target; level += 1) {
        if (!chainFresh() || held.get(goalId) !== activeEpoch || !isEpochWritable(goalId, activeEpoch)) return false;
        let events = await readGuardEventsBounded(goalId);
        if (events === undefined) return false;
        if (!chainFresh()) return false;
        const name = GUARD_LEVELS[level];
        if (name === undefined) return false;
        if (name === "terminate" && openTurnOf(events) !== null) break;
        if (name === "revoke_lease") {
          if (openTurnOf(events) !== null) break;
          if (taskIdsMissingExit(events).size > 0) break;
          const facts = await readEmergencyFactsOf(store as FrozenWireStore, goalId);
          if (!chainFresh()) return false;
          if (facts.open_worker_tasks.length > 0) break;
        }
        if (name === "stop") {
          // R38-05: a `revoke_lease` already persisted by an earlier host is COMPLETE. This host
          // recovered the level from the stream and holds a fresh epoch acquired after restart; it
          // must never revoke its own new lease before committing `goal.stopped`.
          // R39-03: the exception is a self-revoke THIS host persisted and has not confirmed. Until
          // a strictly higher lease is held, the stop stays off the un-revoked epoch.
          const pending = pendingSelfRevoke.get(goalId);
          if (pending !== undefined) {
            if (activeEpoch <= pending) {
              const next = await performSelfRevoke(pending);
              if (next === undefined) return false;
              activeEpoch = next;
            } else {
              pendingSelfRevoke.delete(goalId);
            }
          }
          await ensureLease(goalId);
          if (!chainFresh()) return false;
          // R24-03: never adopt a newer kill epoch from `held`; the pinned epoch must still be held.
          if (held.get(goalId) !== activeEpoch || !isEpochWritable(goalId, activeEpoch)) return false;
        }
        const leaseWritable = (): boolean => isEpochWritable(goalId, activeEpoch);
        ensureEpochAbort(goalId, activeEpoch);
        const advanceStore = trackAdvanceStoreTx(createFrozenAdvanceStore(
          store,
          { holder, epoch: activeEpoch },
          deps.faults,
          deps.knownSecrets,
          leaseWritable,
          activeEpoch !== undefined ? () => epochAbortSignal(goalId, activeEpoch) : undefined,
        ));
        const before = await headForGoal(goalId, activeEpoch, events);
        if (!chainFresh()) return false;
        await advanceWithRetry(before.head, advanceStore, advanceMachine, {
          ...retryOptions,
          nowMs: clock,
          renewFailedAtMs: () => renewFailedByEpoch.get(renewEpochKey(goalId, activeEpoch)),
          leaseWritable,
        });
        if (!chainFresh()) return false;
        const fresh = await readGuardEventsBounded(goalId);
        if (fresh === undefined) return false;
        if (!chainFresh()) return false;
        const { head } = await headForGoal(goalId, activeEpoch, fresh);
        if (!chainFresh()) return false;
        const state = deps.machine.rehydrate(fresh.filter((event) => event.goal_seq <= head.cursor), c3Deps);
        const rawDetector = typeof hit["detector"] === "string" ? hit["detector"] : "silent";
        const allowedDetectors = new Set([
          "repeat_tool_signature", "phase_reentry", "no_progress", "silent", "causation_depth", "event_rate",
          "delivery_count", "resource_cpu", "resource_memory", "resource_pids", "resource_disk", "resource_output",
        ]);
        const detector = allowedDetectors.has(rawDetector)
          ? rawDetector
          : rawDetector === "hung_turn" || rawDetector === "silent_worker" ? "silent" : "silent";
        const observed = typeof hit["observed"] === "number" ? hit["observed"] : 0;
        const threshold = typeof hit["threshold"] === "number" ? hit["threshold"] : 1;
        const payload = {
          level: name,
          detector,
          task_id: typeof hit["task_id"] === "string" ? hit["task_id"] : null,
          turn_id: typeof hit["turn_id"] === "string" ? hit["turn_id"] : null,
          observed,
          threshold,
          detail: `${detector} ${observed}/${threshold}`,
        };
        const sealed = sealEvent({ type: "guard.escalated", goalId, goalSeq: head.cursor + 1, payload });
        if (!sealed.ok) throw Object.assign(new Error(sealed.detail), { code: "EventSchema" });
        const trigger = fresh.filter((row) => row.goal_seq <= head.cursor).at(-1);
        const guardDraft = {
          ...sealed.envelope,
          ...payload,
          goal_seq: 0,
          type: "guard.escalated",
          payload,
          causation_id: typeof trigger?.id === "string" ? trigger.id : null,
          task_id: payload.task_id,
        } as StoredEvent;
        const folded: { state: unknown; cursor: number } = { state, cursor: head.cursor };
        const causationById = seedCausationMap(fresh);
        const maxDepth = head.limits?.guard_causation_depth_max ?? GUARD_CAUSATION_DEPTH_MAX;
        try {
          await advanceStore.withGoalTx(goalId, async (tx) => {
            const killed = (await Promise.resolve(tx.killRequested?.())) ?? head.kill_requested;
            // R24-03: re-verify under the Goal row lock before any append — a kill that landed during
            // the read fences this write (the pinned epoch is dead and the generation moved on).
            if (!chainFresh() || !isEpochWritable(goalId, activeEpoch)) {
              throw Object.assign(new Error("stale guard chain"), { code: "LeaseLost" });
            }
            const result = await appendCascaded(
              tx,
              advanceMachine,
              state,
              head.cursor,
              [guardDraft],
              killed,
              advanceStore,
              0,
              causationById,
              maxDepth,
              head.cursor + 1,
            );
            folded.state = result.state;
            folded.cursor = result.cursor;
            await Promise.resolve(tx.writeProjection?.(projectionOf(result.state), "normal"));
            await Promise.resolve(tx.writeCursor?.(result.cursor));
            deps.faults.hit("sched.before_tx_commit");
          });
        } catch (error) {
          const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
          if (code === "SystemLoop" || code === "system loop") void noteSystemLoop(goalId, error);
          // R40-05: `StoreUnavailable{commit_unknown}` means the revoke_lease append MAY have
          // committed. Read the stream before deciding: a recorded level starts the self-revoke
          // (never a second append); an unrecorded one lets a later pass retry normally.
          const commitUnknown = typeof error === "object" && error !== null
            && (error as { commit_unknown?: unknown }).commit_unknown === true;
          if (name === "revoke_lease" && commitUnknown) {
            pendingSelfRevoke.set(goalId, activeEpoch);
            const persisted = await readGuardEventsSettled(goalId);
            // An unreadable stream cannot decide whether the append landed. Keep the pending entry
            // so a later pass reconciles instead of risking a duplicate append on a stale guess.
            if (persisted === undefined) return false;
            if (recordedGuardLevelOf(persisted) >= level) {
              fold.recorded = Math.max(fold.recorded, level);
              const next = await performSelfRevoke(activeEpoch);
              if (next === undefined) return false;
              activeEpoch = next;
              continue;
            }
            pendingSelfRevoke.delete(goalId);
          }
          return false;
        }
        if (!chainFresh()) return false;
        deps.faults.hit("sched.after_tx_commit");
        fold.state = folded.state;
        fold.cursor = folded.cursor;
        // R40-05: the append is durable now. Record the level BEFORE the self-revoke so a failed
        // revoke cannot make the next pass append the same `revoke_lease` a second time.
        fold.recorded = level;
        if (name === "abort") {
          blockedTurns.add(goalId);
          gate.abortGoal(goalId, "runaway");
        }
        if (name === "revoke_lease" && typeof store.revokeLease === "function") {
          const pending = pendingSelfRevoke.get(goalId);
          if (pending !== undefined && activeEpoch <= pending) {
            // R39-03: the level already exists on the stream under this epoch. Re-issue the revoke;
            // appending a second `revoke_lease` would only disguise the unfinished self-revoke.
            const next = await performSelfRevoke(pending);
            if (next === undefined) return false;
            activeEpoch = next;
            continue;
          }
          // R24-03: revoke the PINNED epoch, not whatever `held` shows after an interleaved takeover.
          const revokeEpoch = activeEpoch;
          pendingSelfRevoke.set(goalId, revokeEpoch);
          const next = await performSelfRevoke(revokeEpoch);
          if (next === undefined) return false;
          activeEpoch = next;
        }
        fold.recorded = level;
        const liveFold = folds.get(goalId);
        if (liveFold !== undefined && liveFold !== fold) {
          liveFold.recorded = Math.max(liveFold.recorded, level);
          liveFold.state = fold.state;
          liveFold.cursor = fold.cursor;
        }
      }
      return true;
    } catch (error) {
      note(error);
      return false;
    }
  };

  /**
   * R37-04: evaluate guards PER GOAL. A tool callback names its Goal, so it waits only that Goal's
   * single-flight evaluation. The 1 s periodic scan starts every Goal's evaluation concurrently:
   * one Goal whose read hangs can no longer sit ahead of the others in a serial loop.
   */
  const detectRunaway = async (
    _trigger: "commit" | "tool" | "second" = "commit",
    onlyGoal?: string,
    committedSeq?: number,
  ): Promise<{ abortReason: "runaway"; blockNewTurns: true } | undefined> => {
    if (typeof deps.machine.detectRunaway !== "function") return undefined;
    for (const pending of [...pendingEmergencyBreaches.keys()]) scheduleEmergencyFlush(pending);
    const targets = onlyGoal !== undefined
      ? (folds.has(onlyGoal) && held.has(onlyGoal) ? [onlyGoal] : [])
      : [...folds.keys()].filter((goalId) => held.has(goalId));
    let stop: { abortReason: "runaway"; blockNewTurns: true } | undefined;
    await Promise.all(targets.map(async (goalId) => {
      try {
        const committed = await goalGuards.evaluate(goalId, onlyGoal !== undefined ? committedSeq : undefined);
        const fold = folds.get(goalId);
        if (committed && fold !== undefined && fold.recorded >= guardLevelIndex("abort")) {
          stop = { abortReason: "runaway", blockNewTurns: true };
        }
      } catch (error) {
        // R40-04: a TOOL callback is the runtime's synchronous path and must see the failure. The
        // periodic/commit scans report it and keep the host running.
        if (_trigger === "tool") throw error;
        note(error);
      }
    }));
    return stop;
  };

  const guardInFlight = new Map<string, Promise<boolean>>();
  /**
   * R39-02: the highest committed seq a COMPLETED guard evaluation has actually observed and
   * evaluated. A tool callback naming a higher seq is never satisfied by an earlier evaluation.
   */
  const guardCoveredSeq = new Map<string, number>();
  /** R39-02/R40-04: callbacks waiting for an evaluation covering their committed seq. A failed
   * required escalation rejects them instead of resolving them as a clean pass. */
  const guardWaiters = new Map<string, Array<{
    seq: number;
    resolve: (value: boolean) => void;
    reject: (error: unknown) => void;
  }>>();
  /** R39-02: the highest seq any current drain must cover. */
  const guardRequestSeq = new Map<string, number>();
  /**
   * R37-01: bumped when a kill starts. A Guard evaluation captures it at start; a late read that
   * resolves after the kill cannot append, even if `killPending` has already been cleared.
   */
  const guardGenByGoal = new Map<string, number>();
  const claimReady = new Map<string, Promise<void>>();

  const taskIdsMissingExit = (events: readonly StoredEvent[]): Set<string> => {
    const started = new Set<string>();
    const exited = new Set<string>();
    for (const event of events) {
      const payload = recordOf(event.payload);
      const taskId = typeof payload?.["task_id"] === "string" ? (payload["task_id"] as string) : undefined;
      if (taskId === undefined) continue;
      if (event.type === "worker.started") started.add(taskId);
      if (event.type === "worker.exited") exited.add(taskId);
    }
    const open = new Set<string>();
    for (const id of started) {
      if (!exited.has(id)) open.add(id);
    }
    return open;
  };

  const highestEventSeq = (events: readonly StoredEvent[]): number =>
    events.reduce((max, event) => Math.max(max, event.goal_seq), -1);

  /**
   * R39-02: read THIS Goal's stream until it includes `targetSeq`. A read already in flight keeps
   * its slot (R38-04); wait for it to settle and, if it did not observe the committed seq, read
   * fresh instead of stacking a second request behind a hung page.
   */
  const readGuardEventsThrough = async (goalId: string, targetSeq: number): Promise<StoredEvent[] | undefined> => {
    for (let attempt = 0; attempt < 4; attempt += 1) {
      const existing = guardReadByGoal.get(goalId);
      if (existing !== undefined) {
        const rows = await existing;
        if (rows !== undefined && highestEventSeq(rows) >= targetSeq) return rows;
        continue;
      }
      const rows = await readGuardEventsBounded(goalId);
      if (rows === undefined) continue;
      if (highestEventSeq(rows) >= targetSeq) return rows;
      // A fresh read below the target cannot be extended; report it rather than spinning.
      return rows;
    }
    return undefined;
  };

  /**
   * R36-02/03 / R39-02: one evaluation pass for one Goal. When the committed seq is beyond this
   * host's folded cursor, the pass rehydrates from the persisted stream first, so a tool event that
   * has not gone through `advanceGoal` is still what `detectRunaway` judges.
   */
  const evaluateGuardPass = async (
    goalId: string,
    enqueuedGuardGen: number,
    committedSeq: number,
  ): Promise<{ result: boolean; covered: boolean }> => {
    if (typeof deps.machine.detectRunaway !== "function") return { result: false, covered: true };
    if (killPending.has(goalId) || killAdvancing.has(goalId)) return { result: false, covered: true };
    const fold = folds.get(goalId);
    if (fold === undefined || !held.has(goalId)) return { result: false, covered: true };
    const live = folds.get(goalId) ?? fold;
    // R40-05: drain the recorded-but-unconfirmed self-revoke BEFORE the `target <= recorded` early
    // return and before any new `revoke_lease` append.
    if (!(await drainPendingSelfRevoke(goalId, live))) {
      throw Object.assign(new Error("pending self-revoke unconfirmed"), { code: "GuardUnconfirmed" });
    }
    let state = fold.state;
    let covered = committedSeq <= fold.cursor;
    if (committedSeq > fold.cursor) {
      const rows = await readGuardEventsThrough(goalId, committedSeq);
      if (rows === undefined) return { result: false, covered: false };
      const through = rows.filter((row) => row.goal_seq <= committedSeq);
      try {
        state = deps.machine.rehydrate(through, c3Deps);
      } catch (error) {
        note(error);
        return { result: false, covered: false };
      }
      covered = highestEventSeq(rows) >= committedSeq;
    }
    let hit: unknown;
    try {
      hit = await Promise.resolve(deps.machine.detectRunaway?.(state, fold.limits, fold.now));
    } catch (error) {
      note(error);
      // R40-04: a detector that threw decided nothing. The pass did NOT cover this seq, and the
      // caller must see the failure instead of a clean `onEvent` resolution.
      throw error;
    }
    if (typeof hit !== "object" || hit === null) return { result: false, covered };
    const target = guardLevelIndex((hit as { level?: unknown }).level);
    if (target <= live.recorded) return { result: false, covered };
    let effectiveTarget = target;
    if (effectiveTarget > guardLevelIndex("terminate")) {
      const events = await readGuardEventsThrough(goalId, Math.max(committedSeq, live.cursor));
      if (events === undefined) return { result: false, covered: false };
      if (taskIdsMissingExit(events).size > 0) effectiveTarget = guardLevelIndex("terminate");
      covered = covered && highestEventSeq(events) >= committedSeq;
    }
    // R37-01: a kill that arrived while this Guard was reading fences the write here and below.
    if ((guardGenByGoal.get(goalId) ?? 0) !== enqueuedGuardGen || killPending.has(goalId) || killAdvancing.has(goalId)) {
      return { result: false, covered };
    }
    const result = await commitGuardLevels(goalId, live, effectiveTarget, hit as Record<string, unknown>, enqueuedGuardGen);
    // R40-04: the required escalation was not durably committed (append rollback, lost chain/epoch
    // or an unconfirmed self-revoke). Do NOT cover the seq; make the caller fail closed.
    if (!result) {
      throw Object.assign(new Error("guard escalation unconfirmed"), { code: "GuardUnconfirmed" });
    }
    return { result, covered };
  };

  const startGuardDrain = (goalId: string, enqueuedGuardGen: number): void => {
    if (guardInFlight.has(goalId)) return;
    const pending = (async (): Promise<boolean> => {
      let last = false;
      try {
        for (let pass = 0; pass < 8; pass += 1) {
          const target = guardRequestSeq.get(goalId) ?? 0;
          const outcome = await evaluateGuardPass(goalId, enqueuedGuardGen, target);
          last = outcome.result;
          if (outcome.covered) {
            guardCoveredSeq.set(goalId, Math.max(guardCoveredSeq.get(goalId) ?? -1, target));
          }
          const covered = guardCoveredSeq.get(goalId) ?? -1;
          const waiters = guardWaiters.get(goalId) ?? [];
          const remaining: Array<{ seq: number; resolve: (value: boolean) => void; reject: (error: unknown) => void }> = [];
          for (const waiter of waiters) {
            if (waiter.seq <= covered) waiter.resolve(last);
            else remaining.push(waiter);
          }
          guardWaiters.set(goalId, remaining);
          if (remaining.length === 0) break;
          if (killPending.has(goalId) || killAdvancing.has(goalId)) {
            for (const waiter of remaining) waiter.resolve(false);
            guardWaiters.set(goalId, []);
            break;
          }
          const liveFold = folds.get(goalId);
          if (liveFold === undefined || !held.has(goalId)) {
            for (const waiter of remaining) waiter.resolve(false);
            guardWaiters.set(goalId, []);
            break;
          }
          // A newer committed seq arrived while this pass was running: loop and cover it.
        }
      } catch (error) {
        // R40-04: a failed pass rejects every waiter and leaves `guardCoveredSeq` untouched.
        for (const waiter of guardWaiters.get(goalId) ?? []) waiter.reject(error);
        guardWaiters.set(goalId, []);
        throw error;
      } finally {
        // R39-02: one drain per Goal; no newer drain can replace this entry while it runs.
        guardInFlight.delete(goalId);
      }
      return last;
    })();
    guardInFlight.set(goalId, pending);
    void trackAdvance(pending);
  };

  /**
   * R36-02/03: evaluate one Goal. A null detector returns before any stream read, so another Goal's
   * hung `readEventsPaged` cannot stall this Goal's commit or kill. Levels at or below `terminate`
   * do not need the stream; only a higher target reads THIS Goal.
   */
  goalGuards.evaluate = (goalId: string, committedSeq?: number): Promise<boolean> => {
    if (typeof deps.machine.detectRunaway !== "function") return Promise.resolve(false);
    // R39-04: after the shutdown gate closes, no new advance/guard transaction may be started.
    if (shutdownClosed) return Promise.resolve(false);
    // R37-01: once a kill is pending/advancing for this Goal, its old guard job is isolated. A new
    // evaluation must not join the hung `guardInFlight`, and the kill commit must not await it.
    if (killPending.has(goalId) || killAdvancing.has(goalId)) return Promise.resolve(false);
    const fold = folds.get(goalId);
    if (fold === undefined || !held.has(goalId)) return Promise.resolve(false);
    const target = typeof committedSeq === "number" && Number.isFinite(committedSeq) ? committedSeq : 0;
    // A completed pass already covered this seq: no trigger can make it stale.
    if (!guardInFlight.has(goalId) && (guardCoveredSeq.get(goalId) ?? -1) >= target && target > 0
      && !pendingSelfRevoke.has(goalId)) {
      return Promise.resolve(false);
    }
    const waiter = new Promise<boolean>((resolve, reject) => {
      const list = guardWaiters.get(goalId) ?? [];
      list.push({ seq: target, resolve, reject });
      guardWaiters.set(goalId, list);
    });
    guardRequestSeq.set(goalId, Math.max(guardRequestSeq.get(goalId) ?? -1, target));
    startGuardDrain(goalId, guardGenByGoal.get(goalId) ?? 0);
    return waiter;
  };

  /** The kill id C2 registered for a Goal, as this host learned it from the kill slot. */
  const killIds = new Map<string, string>();
  /** Turns whose tool sink failed for a reason other than a refusal: no further tool event of theirs is written (C4-TURN-02). */
  const abandonedTurns = new Set<string>();

  /**
   * R19-01: the latest `listIncompleteKills()` answer, as the rows C2 returned and as Goal → kill
   * id. A registered kill whose member event is not written yet names its Goals here and nowhere
   * on the stream. One listing is in flight at a time and every caller shares its answer.
   */
  const incompleteList: StoredKill[] = [];
  const incompleteKillIds = new Map<string, string>();
  let incompleteListing: Promise<void> | undefined;
  /**
   * R21-03: monotonic listing sequence. A timed-out listing may resolve AFTER a newer one; its rows
   * are applied only when no newer answer has already been applied, so a stale late answer never
   * overwrites the newer cache (C4-KILL-04).
   */
  let incompleteSeq = 0;
  let latestAppliedIncompleteSeq = 0;
  const refreshIncompleteKills = (external?: TxAbortSignal): Promise<void> => {
    const pending = incompleteListing;
    if (pending !== undefined) return pending;
    // R32-02: this listing shares the unsettled ceiling with resume recovery. A timed-out wait
    // drops only the local join; the underlying call stays counted until it settles.
    // R33-04: the underlying read gets an abort signal bounded by C2's list budget. Repeated
    // refusals at the shared ceiling are counted inside reserveUnsettledKillList.
    const reserved = reserveUnsettledKillList(store);
    if (reserved === "capped") return Promise.resolve();
    const seq = ++incompleteSeq;
    const budgetMs = incompleteKillListBudgetMs(deps.timeScale);
    const listCtrl = new TxAbortController();
    const timer = globalThis.setTimeout(() => {
      listCtrl.abort();
    }, budgetMs) as ReturnType<typeof setTimeout>;
    (timer as { unref?: () => void }).unref?.();
    const combined = combineAbortSignals(shutdownAbort.signal, listCtrl.signal, external);
    const signal = combined.signal;
    const finishList = (): void => {
      globalThis.clearTimeout(timer);
      combined.dispose();
    };
    let call: Promise<unknown>;
    try {
      // R34-02: keep the store as the receiver. A detached method reads `this` as undefined
      // and the registered kill never reaches resumeKill.
      const invoked = typeof store.listIncompleteKills !== "function"
        ? []
        : signal === undefined
          ? store.listIncompleteKills()
          : store.listIncompleteKills({ signal });
      call = Promise.resolve(invoked);
    } catch (error) {
      reserved.cancel();
      finishList();
      note(error);
      return Promise.resolve();
    }
    void call.then(finishList, finishList);
    reserved.track(call, Date.now() + budgetMs);
    const listing = (async () => {
      try {
        const rows = incompleteRows(await call);
        if (seq < latestAppliedIncompleteSeq) return;
        latestAppliedIncompleteSeq = seq;
        incompleteList.length = 0;
        incompleteList.push(...rows);
        incompleteKillIds.clear();
        for (const kill of rows) {
          if (typeof kill.kill_id !== "string" || kill.kill_id === "" || !Array.isArray(kill.pending_goal_ids)) continue;
          for (const goalId of kill.pending_goal_ids) {
            if (typeof goalId === "string" && goalId.length > 0) incompleteKillIds.set(goalId, kill.kill_id);
          }
        }
      } catch (error) {
        note(error);
      }
    })().finally(() => {
      // R20-01: only the listing that still owns the slot clears it. A wait that timed out may
      // already have dropped this promise and started a fresh one; this late answer must not
      // discard the newer listing's slot.
      if (incompleteListing === listing) incompleteListing = undefined;
    });
    incompleteListing = listing;
    return listing;
  };

  /**
   * R27-03: a resume that genuinely failed is reported once the write settled — with its kill_id and
   * the reason (C2-PORT-02 safe fields only), so an unfinished kill can be traced in the log instead
   * of vanishing into a local cooldown (A2 #5, C4-KILL-04).
   */
  const reportResumeKillFailure = (killId: string, failed: ResumeKillFailure): void => {
    const code = failed.code !== undefined ? `, code: ${failed.code}` : "";
    const line = `kill.resume_failed{kill_id: ${killId}, reason: ${failed.reason}${code}}`;
    deps.onExecutorError?.(scrubPublicFailure(line, deps.knownSecrets ?? []));
  };

  /**
   * R19-02 / R27-03: THE one `resumeKill` write of this host — `boundedResumeKill`, shared by the
   * periodic sweep and by late-decision arbitration, so both see the same per-kill_id dedup, cap and
   * cooldown. The shutdown gate is checked when the write starts: a listing issued before SIGTERM may
   * answer after the gate closed, and nothing it asks for may be written then (C4-SHUT-01 — the first
   * signal stops every write of this host).
   */
  const resumeKillWrite = (
    killId: string,
    opts?: { signal?: { readonly aborted?: boolean } },
  ): Promise<ResumeKillOutcome> => {
    if (shutdownClosed) return Promise.resolve({ kind: "skipped", reason: "shutdown" });
    const resumeStore = store as IncompleteKillStore & {
      resumeKill?(id: string, o?: { signal?: TxAbortSignal }): unknown;
      timeScale?: number;
      nowMs?: () => number;
    };
    if (deps.timeScale !== undefined) resumeStore.timeScale = deps.timeScale;
    const external = combineAbortSignals(shutdownAbort.signal, opts?.signal as TxAbortSignal | undefined);
    const pending = boundedResumeKill(
      resumeStore,
      killId,
      dbNowMs(),
      external.signal,
      (failed) => reportResumeKillFailure(killId, failed),
    ).finally(() => {
      external.dispose();
    });
    watch(pending);
    return pending;
  };

  /** The kills C2 lists as pending. Nothing is read per Goal here (R19-01). */
  const pendingKills = async (): Promise<KillPendingGoal[]> => {
    if (advanceClosed) return [];
    let listed: unknown;
    try {
      listed = await Promise.resolve(store.listKillPending?.() ?? []);
    } catch (error) {
      note(error);
      return [];
    }
    if (advanceClosed || !Array.isArray(listed)) return [];
    const rows: KillPendingGoal[] = [];
    for (const item of listed) {
      const row = killRowOf(item, (goalId) => killIds.get(goalId) ?? incompleteKillIds.get(goalId));
      if (row !== undefined) rows.push(row);
    }
    return rows;
  };

  const killResolveMs = scaleDuration(KILL_RESOLVE_MS, deps.timeScale);
  /**
   * R20-01: wait for the registration listing within its own budget. A listing that misses the
   * deadline is dropped from the shared slot, so the next scan asks the store again instead of
   * re-joining a promise that already hung. A cold-start listing that never answers therefore
   * blocks neither this wait nor any later scan (A1 #5 / A2 C-01).
   */
  const awaitIncompleteKills = async (external?: TxAbortSignal): Promise<void> => {
    const listing = refreshIncompleteKills(external);
    if ((await withinDeadline(killResolveMs, listing)) === TIMED_OUT) {
      if (incompleteListing === listing) incompleteListing = undefined;
    }
  };
  /** One row read per Goal at a time; a read that missed its deadline is not waited for twice. */
  const killResolveInflight = new Map<string, Promise<KillPendingGoal>>();
  /**
   * R40-02: the optional Goal-row read of the kill row. It is tracked per Goal, capped, cancellable
   * and NEVER awaited by `readKillRow`: a hung `getGoal` must not hide an `operator.kill` the stream
   * already answered. The entry leaves `killLeaseReads` only when the underlying call settles, so a
   * timed-out or hung read never spawns an overlapping query on the next tick.
   */
  const MAX_KILL_LEASE_READS = 8;
  const killLeaseReads = new Map<string, Promise<void>>();
  const killLeaseHolders = new Map<string, string | null>();
  const killLeaseCtrls = new Set<TxAbortController>();
  const startKillLeaseRead = (goalId: string): void => {
    if (killLeaseReads.has(goalId) || killLeaseReads.size >= MAX_KILL_LEASE_READS) return;
    if (typeof store.getGoal !== "function") return;
    const ctrl = new TxAbortController();
    killLeaseCtrls.add(ctrl);
    const getGoal = store.getGoal as (id: string, opts?: { signal?: TxAbortSignal }) => unknown;
    const read: Promise<void> = Promise.resolve()
      .then(() => getGoal.call(store, goalId, { signal: ctrl.signal }))
      .then(
        (goal) => {
          const holder = recordOf(goal)["lease_holder"];
          if (typeof holder === "string" || holder === null) killLeaseHolders.set(goalId, holder);
        },
        (error: unknown) => {
          note(error);
        },
      )
      .finally(() => {
        killLeaseCtrls.delete(ctrl);
        if (killLeaseReads.get(goalId) === read) killLeaseReads.delete(goalId);
      });
    killLeaseReads.set(goalId, read);
  };
  /**
   * One Goal's kill row, read on the Goal's own track: the kill id from its `operator.kill` event
   * or from the registered kill that lists it, and the lease holder from its Goal row.
   */
  const readKillRow = async (goalId: string, leaseHolder: string | null | undefined): Promise<KillPendingGoal> => {
    const eventKillId = await killIdOfGoal(store as FrozenWireStore, goalId).catch((error: unknown) => {
      note(error);
      return undefined;
    });
    // R20-01: the Goal's own operator.kill event is authoritative and was read independently of the
    // registration listing. When the stream already supplies a valid kill id, proceed at once and
    // never await listIncompleteKills(), which may hang on cold start (A1 #5 / A2 C-01).
    let killId = eventKillId ?? killIds.get(goalId) ?? incompleteKillIds.get(goalId) ?? "";
    if (killId === "") {
      // Only a Goal whose stream lacks operator.kill needs the registered kill's id. That listing
      // gets its own bounded wait and a fresh retry on the next scan, never an unbounded join.
      await awaitIncompleteKills();
      killId = incompleteKillIds.get(goalId) ?? "";
    }
    if (killId !== "") killIds.set(goalId, killId);
    const row: KillPendingGoal = { goal_id: goalId, kill_id: killId };
    const holder = leaseHolder ?? killLeaseHolders.get(goalId);
    if (typeof holder === "string" || holder === null) row.lease_holder = holder;
    // R40-02: a kill id the stream already answered is enough to drive takeover. Any lease-holder
    // read runs in the background (deduped and bounded); the kill never waits on it.
    if (leaseHolder === undefined && holder === undefined) startKillLeaseRead(goalId);
    return row;
  };
  /**
   * R19-01: resolve one listed Goal's kill row, bounded. The answer is `undefined` when the Goal's
   * reads did not finish within the budget: the kill slot then leaves the Goal for its next scan,
   * and nothing of another Goal was held up meanwhile.
   */
  const resolveKillRow = async (listed: KillPendingGoal): Promise<KillPendingGoal | undefined> => {
    const goalId = listed.goal_id;
    let read = killResolveInflight.get(goalId);
    if (read === undefined) {
      read = readKillRow(goalId, listed.lease_holder).finally(() => {
        if (killResolveInflight.get(goalId) === read) killResolveInflight.delete(goalId);
      });
      killResolveInflight.set(goalId, read);
    }
    const shared = read;
    const row = await withinDeadline(killResolveMs, shared);
    if (row === TIMED_OUT) {
      // The read missed its deadline: a later scan starts a fresh one instead of queueing behind it.
      if (killResolveInflight.get(goalId) === shared) killResolveInflight.delete(goalId);
      return undefined;
    }
    return listed.kill_id !== "" ? { ...row, kill_id: listed.kill_id } : row;
  };

  const scheduleEmergencyFlush = (goalId: string): void => {
    if (emergencyFlushInflight.has(goalId)) return;
    const inflight = flushPendingEmergency(goalId).finally(() => {
      emergencyFlushInflight.delete(goalId);
    });
    emergencyFlushInflight.set(goalId, inflight);
    void inflight.catch((error: unknown) => note(error));
  };

  const flushPendingEmergency = async (goalId: string): Promise<void> => {
    const entry = pendingEmergencyBreaches.get(goalId);
    if (entry === undefined) return;
    try {
      let activeEpoch = await ensureLease(goalId);
      if (activeEpoch === undefined) {
        entry.consecutiveFailures += 1;
        return;
      }
      const frozen = store as FrozenWireStore;
      const events = await readEventsPaged(frozen, goalId);
      const lease = { holder, epoch: activeEpoch };
      const { head } = await headForGoal(goalId, activeEpoch, events);
      ensureEpochAbort(goalId, activeEpoch);
      const advanceStore = createFrozenAdvanceStore(
        store,
        lease,
        deps.faults,
        deps.knownSecrets,
        () => isEpochWritable(goalId, activeEpoch ?? -1),
        () => epochAbortSignal(goalId, activeEpoch),
      );
      const poisonSeq = head.cursor < head.last_seq ? head.cursor + 1 : Math.max(1, head.last_seq);
      await runGoalBatchExclusive(goalId, () => emergencyStopForBreach(head, advanceStore, advanceMachine, {
        detector: entry.detector,
        observed: entry.observed,
        threshold: entry.threshold,
        seq: poisonSeq,
      }));
      pendingEmergencyBreaches.delete(goalId);
    } catch (error) {
      entry.consecutiveFailures += 1;
      note(error);
    }
  };

  const noteSystemLoop = async (goalId: string, error: unknown): Promise<void> => {
    const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
    if (code !== "SystemLoop" && code !== "system loop") return;
    const breach = error as { detector?: unknown; observed?: unknown; threshold?: unknown };
    pendingEmergencyBreaches.set(goalId, {
      detector: typeof breach.detector === "string" ? breach.detector : "causation_depth",
      observed: typeof breach.observed === "number" ? breach.observed : 0,
      threshold: typeof breach.threshold === "number" ? breach.threshold : 1,
      consecutiveFailures: pendingEmergencyBreaches.get(goalId)?.consecutiveFailures ?? 0,
    });
    gate.abortGoal(goalId, "runaway");
    blockedTurns.add(goalId);
    scheduleEmergencyFlush(goalId);
  };

  const handleTurnSystemLoop = async (goalId: string, _epoch: number, _view: AdvanceView, error: unknown): Promise<void> => {
    await noteSystemLoop(goalId, error);
  };

  /**
   * One turn of a Goal (C4-TURN-01…04). Every transaction of the turn opens under this host's
   * lease and arbitrates on what the Goal row lock shows: the stream is read once before the
   * first transaction and only what is newer than that read is fetched under each lock, because
   * C2 allocates every `goal_seq` under the same lock. The turn's own events are appended only
   * after everything before them is stepped, and the projection and the cursor follow the fold.
   */
  const runTurnForGoal = async (goalId: string, epoch: number, view: AdvanceView): Promise<void> => {
    if (turnClosed || advanceClosed) return;
    const turnId = generateTurnId();
    // R23-05: the chain generation this turn started on; a kill quarantine mid-turn makes its
    // delivery accounting stale.
    const turnChainGen = chainGenByGoal.get(goalId) ?? 0;
    const frozen = store as FrozenWireStore;
    const lease = { holder, epoch };
    /** This turn's view of the stream as of the transaction that read it last; the first read is a whole page walk. */
    let stream: StoredEvent[] | undefined;
    /** Per open transaction: the stream as it was before the lock was taken. */
    const snapshots = new WeakMap<object, StoredEvent[]>();
    const turnTx = async (run: (tx: TurnTx) => unknown, signal?: TxAbortSignal): Promise<void> => {
      if (turnClosed || advanceClosed) return;
      if (!ensureLeaseHealthySync(goalId, epoch)) {
        throw Object.assign(new Error("lease lost"), { code: "LeaseLost" });
      }
      if (stream === undefined) {
        stream = await readEventsPaged(frozen, goalId);
      }
      const history = stream;
      ensureEpochAbort(goalId, epoch);
      const txAbort = new TxAbortController();
      if (signal?.aborted === true) txAbort.abort();
      const onSinkAbort = (): void => {
        txAbort.abort();
      };
      signal?.addEventListener?.("abort", onSinkAbort);
      const priorLeaseAbort = leaseTxAbort.get(goalId);
      leaseTxAbort.set(goalId, txAbort);
      const composite = combineAbortSignals(signal, epochAbortSignal(goalId, epoch), txAbort.signal);
      try {
        await frozen.withGoalTx(goalId, lease, async (tx) => {
          if (!ensureLeaseHealthySync(goalId, epoch)) {
            throw Object.assign(new Error("lease lost"), { code: "LeaseLost" });
          }
          const bridged = frozenTurnTx(tx);
          snapshots.set(bridged, history);
          await Promise.resolve(run(bridged));
          if (!ensureLeaseHealthySync(goalId, epoch)) {
            throw Object.assign(new Error("lease lost"), { code: "LeaseLost" });
          }
        }, composite.signal);
      } catch (error) {
        const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
        if (code === "Aborted") {
          if (!ensureLeaseHealthySync(goalId, epoch)) {
            throw Object.assign(new Error("lease lost"), { code: "LeaseLost" });
          }
          if (signal?.aborted === true) {
            throw Object.assign(new Error("tool write rejected"), { code: "ToolWriteRejected" });
          }
        }
        throw error;
      } finally {
        composite.dispose();
        signal?.removeEventListener?.("abort", onSinkAbort);
        if (leaseTxAbort.get(goalId) === txAbort) leaseTxAbort.delete(goalId);
        else if (priorLeaseAbort !== undefined) leaseTxAbort.set(goalId, priorLeaseAbort);
      }
    };
    const persisted: PersistedTurnDeps = {
      async read(tx) {
        const cursorRaw = await Promise.resolve(tx.getCursor?.());
        const row = recordOf(await Promise.resolve(tx.readGoal?.()));
        const history = snapshots.get(tx) ?? await readEventsPaged(frozen, goalId);
        // Under the lock: only what another writer persisted after this turn last looked can be new.
        const fresh = await readEventsPaged(frozen, goalId, lastSeqOf(history) + 1);
        const events = [...history, ...fresh].sort(bySeq);
        stream = events;
        const cursor = typeof cursorRaw === "number" && Number.isFinite(cursorRaw) && cursorRaw > 0 ? Math.floor(cursorRaw) : 0;
        // The fold at this cursor was computed by the transaction that left it: no need to fold it again.
        const known = folds.get(goalId);
        return {
          cursor,
          ...(known !== undefined && known.cursor === cursor ? { state: known.state } : {}),
          row,
          events,
          open_turn_id: openTurnOf(events),
        };
      },
      async noteDeliveries(tx, events) {
        const first = events[0];
        const last = events[events.length - 1];
        if (first === undefined || last === undefined) return;
        // R23-05: a turn whose chain a kill detached/fenced defers instead of scanning a dead epoch.
        if ((chainGenByGoal.get(goalId) ?? 0) !== turnChainGen || !isEpochWritable(goalId, epoch)) {
          throw Object.assign(new Error("turn deferred: stale chain"), { code: "TurnDeferred" });
        }
        // R23-05: a seq an interleaved batch already committed under the Goal row lock is consumed;
        // noting it again would double-count toward a false delivery_count breach. No-op.
        const persistedCursor = await Promise.resolve((tx as TurnReadTx).getCursor?.());
        if (typeof persistedCursor === "number" && Number.isFinite(persistedCursor) && persistedCursor >= first.goal_seq) {
          return;
        }
        // R30: the delivery of each event is noted before it is stepped; a poisoned one is left to
        // the advance, which dead-letters it through the emergency transaction.
        ensureEpochAbort(goalId, epoch);
        const advanceStore = createFrozenAdvanceStore(
          store,
          lease,
          deps.faults,
          deps.knownSecrets,
          () => isEpochWritable(goalId, epoch),
          () => epochAbortSignal(goalId, epoch),
        );
        // R19-05: the limits_snapshot sits under `head.limits`, where the scanner reads it (the
        // GoalHead contract shape, as headForGoal builds it) — spread over the head's top level it
        // was ignored and the guard defaults widened the Goal's own thresholds.
        const limits = guardLimitsOf(stream ?? []);
        const head: GoalHead = {
          goal_id: goalId,
          cursor: first.goal_seq - 1,
          last_seq: last.goal_seq,
          kill_requested: false,
          ...(Object.keys(limits).length > 0 ? { limits } : {}),
        };
        const scan = await scanDeliveries(head, advanceStore, events);
        if (scan.status !== "ok") {
          throw Object.assign(new Error(`turn deferred: ${scan.status}`), { code: "TurnDeferred" });
        }
      },
      rehydrate(events) {
        return advanceMachine.rehydrate([...events]);
      },
      step(state, event) {
        return stepOf(state, event);
      },
      projection: projectionOf,
      view: ({ projection, events, row, cursor }) => advanceView({
        goalId,
        projection,
        events: [...events],
        killRequested: row["kill_requested"] === true,
        cursor,
        lastSeq: Math.max(lastSeqOf(events), cursor),
        row,
      }),
      async advance() {
        await advanceBatch(goalId, epoch);
      },
      folded(state, cursor) {
        // The runaway guard reads the fold of the last advance; a turn transaction moved it.
        const current = folds.get(goalId);
        if (current !== undefined) {
          current.state = state;
          current.cursor = cursor;
        }
      },
    };
    const turnStore = {
      withGoalTx(_id: string, run: (tx: TurnTx) => unknown, signal?: TxAbortSignal): Promise<void> {
        return turnTx(run, signal);
      },
      ...(deps.onExecutorError !== undefined ? { log: deps.onExecutorError } : {}),
      async resumeKill(killId?: string): Promise<void> {
        // R19-01: one Goal's kill id, read on its own track and bounded — never a sequential walk of
        // the kill list. A registration that names this Goal only on the kill-pending row is the
        // last resort: one bounded list call, answered without any per-Goal read.
        const resolved = await resolveKillRow({ goal_id: goalId, kill_id: "" });
        const listed = resolved?.kill_id ? resolved.kill_id : (await pendingKills()).find((row) => row.goal_id === goalId)?.kill_id;
        const id = killId ?? killIds.get(goalId) ?? listed;
        if (id !== undefined && id !== "") await resumeKillWrite(id);
      },
    };
    let turnTimer: (() => void) | undefined;
    if (turnClosed || advanceClosed) return;
    // R22-04: the Goal's tenant from goal.received flows to the context builder (fallback default).
    let goalTenant = "default";
    try {
      const receivedRow = recordOf((await readEventsPaged(frozen, goalId, 1, 1, 1))[0]);
      const payload = recordOf(receivedRow?.["payload"]);
      const tenantValue = payload?.["tenant_id"] ?? receivedRow?.["tenant_id"];
      goalTenant = typeof tenantValue === "string" && tenantValue.length > 0 ? tenantValue : "default";
    } catch {
      goalTenant = "default";
    }
    try {
    const prepared = await prepareTurn({
      view: { ...view, tenant_id: goalTenant },
      newTurnId: turnId,
      gate,
      store: turnStore,
      builder: deps.contextBuilder,
      ...(typeof deps.allowedTools === "function"
        ? {
            allowedTools(state: unknown) {
              const listed = deps.allowedTools?.(state);
              if (!Array.isArray(listed)) return [];
              return listed.filter((tool): tool is string => typeof tool === "string");
            },
          }
        : {}),
      runtime: deps.runtime,
      step: (state, event) => stepOf(state, event as StoredEvent),
      policy: deps.policy,
      faults: deps.faults,
      ...(deps.knownSecrets !== undefined ? { knownSecrets: deps.knownSecrets } : {}),
      persisted,
      ...(folds.get(goalId)?.state !== undefined ? { foldedState: folds.get(goalId)?.state } : {}),
      onEvent(event, sinkSignal) {
        const run = (): void | Promise<void> => recordToolEvent({
          view: { goal_id: goalId, open_turn_id: turnId },
          event: {
            kind: event.kind === "tool_called" ? "called" : "returned",
            name: event.tool,
            turn_id: turnId,
            step: event.step,
            preview: event.preview,
            ...(event.ok !== undefined ? { ok: event.ok } : {}),
          },
          sink: sinkSignal ?? { aborted: false, addEventListener() {} },
          leaseValid: () => ensureLeaseHealthySync(goalId, epoch),
          abandoned: abandonedTurns,
          faults: deps.faults,
          ...(deps.knownSecrets !== undefined ? { knownSecrets: deps.knownSecrets } : {}),
          persisted,
          store: turnStore,
          onEvent: async (_event, _sinkSignal, committedSeq) => {
            // R37-04: the committed Goal travels with the callback so only its Guard is awaited.
            // R39-02: so does the event's committed seq, so the callback resolves only after an
            // evaluation covering THAT seq has run.
            await Promise.resolve(deps.afterToolCommitted?.(goalId, committedSeq));
          },
        });
        const outcome = run();
        if (isThenable(outcome)) {
          return Promise.resolve(outcome).catch(async (error: unknown) => {
            await handleTurnSystemLoop(goalId, epoch, view, error);
            throw error;
          });
        }
        return outcome;
      },
    });
    if (prepared.started && prepared.abort !== undefined && deps.scheduleTimer !== undefined) {
      // C4-TURN-04: the in-process timer of `turn_timeout_ms` aborts the very signal the runtime holds.
      // C4's test-only factor lets the persisted timer arbitrate a deliberately late fake result;
      // it does not change the deadline sent to the runtime or the database timer.
      const factor = deps.testInprocessTurnTimeoutFactor;
      const localTimeoutMs = Number.isSafeInteger(factor) && (factor as number) >= 1 && (factor as number) <= 1000
        ? view.turn_timeout_ms * (factor as number)
        : view.turn_timeout_ms;
      turnTimer = deps.scheduleTimer(localTimeoutMs, () => prepared.abort?.("turn_timeout"));
    }
  let cancelKillPoll: (() => void) | undefined;
  if (prepared.started && prepared.done !== undefined && deps.scheduleTimer !== undefined) {
      const pollMs = Math.max(10, Math.min(50, Math.floor((view.turn_timeout_ms ?? 1000) / 4)));
      const killSignal: { aborted: boolean; reason?: string } = { aborted: false };
      let pollBusy = false;
      let pollStopped = false;
      const pollKillInTurn = async (): Promise<void> => {
        if (pollStopped || pollBusy || turnClosed || advanceClosed) return;
        pollBusy = true;
        try {
          const goalRow = recordOf(await Promise.resolve(store.getGoal?.(goalId)));
          if (pollStopped) return;
          await observeTurnKill(
            { kill_requested: goalRow?.["kill_requested"] === true },
            killSignal,
            deps.faults,
          );
          if (!pollStopped && killSignal.aborted) {
            prepared.abort?.("kill");
            gate.abortGoal(goalId, "kill");
            pollStopped = true;
          }
        } catch (error) {
          note(error);
        } finally {
          pollBusy = false;
        }
      };
      const armKillPoll = (): void => {
        if (pollStopped || turnClosed || advanceClosed || killSignal.aborted) return;
        cancelKillPoll = deps.scheduleTimer!(pollMs, () => {
          void pollKillInTurn().then(() => {
            cancelKillPoll = undefined;
            if (!pollStopped && !turnClosed && !advanceClosed && !killSignal.aborted) armKillPoll();
          });
        });
      };
      void pollKillInTurn();
      armKillPoll();
      const done = prepared.done.finally(() => {
        pollStopped = true;
        cancelKillPoll?.();
        cancelKillPoll = undefined;
        turnTimer?.();
      });
      const tracked = Promise.resolve(done).then(
        () => undefined,
        async (error: unknown) => {
          await handleTurnSystemLoop(goalId, epoch, view, error);
          return undefined;
        },
      );
      settleWrites.add(tracked);
      void tracked.finally(() => {
        settleWrites.delete(tracked);
      });
    }
    } catch (error) {
      await handleTurnSystemLoop(goalId, epoch, view, error);
      const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
      if (code === "SystemLoop" || code === "system loop") return;
      throw error;
    }
  };

  /**
   * R17-01: the ONE shutdown-gated takeover path. Every `takeOverForKill` (the kill slot's port and
   * `advanceLive`) goes through here: it refuses once the write gate is closed, dedupes an in-flight
   * takeover per Goal, tracks it for `waitTransactions`, and returns a late receipt via
   * `dropEpochIfClosed` so a SIGTERM racing the takeover leaves no new epoch in the store.
   */
  const takeOverForKillGated = (goalId: string, killId: string, taker: string): Promise<{ epoch: number } | undefined> => {
    if (advanceClosed || killId === "") return Promise.resolve(undefined);
    const existing = takeOverInflight.get(goalId);
    if (existing !== undefined) return existing;
    gate.abortGoal(goalId, "kill");
    // R24-02: the takeover wait is bounded and abortable. A receipt that never arrives must not pin
    // takeOverInflight (and thus killAdvancing) forever: at the timeout the signal aborts and this
    // attempt's slots are dropped so a later scan retries lease ownership (C4-SCH-05, C2-LEASE-03).
    const controller = new TxAbortController();
    let timedOut = false;
    const call = Promise.resolve(store.takeOverForKill?.(goalId, killId, taker, { signal: controller.signal }) ?? deps.takeOverForKill?.(goalId, killId, taker));
    void call.catch(() => {});
    const epochOf = (taken: unknown): number | undefined =>
      typeof taken === "object" && taken !== null && typeof (taken as { epoch?: unknown }).epoch === "number"
        ? (taken as { epoch: number }).epoch
        : undefined;
    // R19-02 / R24-02: the lease operation tracks the RECEIPT, not the bounded kill-track wait. It
    // settles only when the epoch the store may have granted is applied (or returned once the gate
    // closed), so shutdown still waits for and returns a late takeover epoch even after the kill
    // track timed out and moved on (C4-SHUT-01). A late receipt applies only its own epoch safely.
    const applied = trackLeaseOp(call.then(async (taken) => {
      const epoch = epochOf(taken);
      if (timedOut) {
        if (epoch === undefined) return undefined;
        if (advanceClosed) {
          const kept = await dropEpochIfClosed(goalId, epoch);
          return kept !== undefined ? { epoch: kept } : undefined;
        }
        // raiseHeld only raises: a late older receipt never lowers or fences the newer held epoch.
        raiseHeld(goalId, epoch);
        if (killId !== "") killIds.set(goalId, killId);
        return { epoch };
      }
      const prior = held.get(goalId);
      const kept = await dropEpochIfClosed(goalId, epoch);
      if (prior !== undefined && prior !== kept) {
        markDeadEpoch(goalId, prior);
        clearRenewCutoff(goalId, prior);
      }
      // R19-02: the granted epoch only raises the one this host holds; it never replaces a newer one.
      if (kept !== undefined) raiseHeld(goalId, kept);
      if (killId !== "") killIds.set(goalId, killId);
      // R18-04: return only an epoch this host actually retained; a released late epoch is undefined
      // so pollKillSlot/advance never re-write a released epoch back into held after shutdown.
      return kept !== undefined ? { epoch: kept } : undefined;
    }, () => undefined));
    // R24-02: the kill-track wait is bounded and abortable. A receipt that never arrives must not pin
    // takeOverInflight (and thus killAdvancing) forever: at the timeout the signal aborts and this
    // attempt's dedup slots are dropped so a later scan retries lease ownership (C4-SCH-05).
    const inflight = (async () => {
      if (advanceClosed) return undefined;
      const result = await withinDeadline(scaleDuration(TAKEOVER_CALL_TIMEOUT_MS, deps.timeScale), applied);
      if (result === TIMED_OUT) {
        timedOut = true;
        controller.abort();
        // The .finally below drops this attempt's takeOverInflight/acquiring entries (ownership-checked)
        // once the inflight settles, so a later kill scan retries lease ownership.
        return undefined;
      }
      return result;
    })().finally(() => {
      // R19-02: an acquire of the same Goal may have been in flight first; each entry is removed
      // only by the takeover that owns it, so the drain still awaits that acquire.
      if (takeOverInflight.get(goalId) === inflight) takeOverInflight.delete(goalId);
      if (acquiring.get(goalId) === epochTracked) acquiring.delete(goalId);
    });
    const epochTracked = inflight.then(
      (row) => row?.epoch,
      () => undefined,
    );
    acquiring.set(goalId, epochTracked);
    takeOverInflight.set(goalId, inflight);
    return inflight;
  };

  const advanceLive = async (goalId: string, forKill = false): Promise<void> => {
    if (advanceClosed) return;
    if (!forKill && turning.has(goalId)) return;
    if (!forKill && normalAdvanceSlots >= schedulerConcurrency) return;
    let releaseNormalSlotOnce: (() => void) | undefined;
    if (forKill) {
      if (killAdvancing.has(goalId)) return;
      killAdvancing.add(goalId);
      killPending.add(goalId);
      // R37-01: isolate any Guard job already reading for this Goal. Its late result is fenced by
      // the bumped generation; the kill commit must not join it. Detaching the single-flight slot
      // lets the next post-kill evaluation start fresh instead of reusing a permanently hung read.
      guardGenByGoal.set(goalId, (guardGenByGoal.get(goalId) ?? 0) + 1);
      guardInFlight.delete(goalId);
    } else {
      turning.add(goalId);
      normalAdvanceSlots += 1;
      let released = false;
      releaseNormalSlotOnce = () => {
        if (released) return;
        released = true;
        turning.delete(goalId);
        normalAdvanceSlots = Math.max(0, normalAdvanceSlots - 1);
        if (normalSlotReleasers.get(goalId) === releaseNormalSlotOnce) normalSlotReleasers.delete(goalId);
      };
      normalSlotReleasers.set(goalId, releaseNormalSlotOnce);
    }
    try {
      // R17-01: a kill with no locally writable epoch takes over through the gated helper FIRST; it
      // must not block on `ensureLease`/`acquireLease` behind the old holder's stalled transaction.
      let epoch: number | undefined;
      const local = held.get(goalId);
      const localWritable = local !== undefined && isEpochWritable(goalId, local);
      if (forKill && localWritable) {
        // R18-03: a kill that already holds a writable local epoch enters bounded fencing directly.
        epoch = local;
      } else if (forKill && !localWritable && !advanceClosed) {
        let resolvedKill = killIds.get(goalId);
        if (resolvedKill === undefined) {
          // R19-01: bounded, on this Goal's own track.
          resolvedKill = (await resolveKillRow({ goal_id: goalId, kill_id: "" }))?.kill_id;
        }
        if (typeof resolvedKill === "string" && resolvedKill !== "" && typeof store.takeOverForKill === "function") {
          const taken = await takeOverForKillGated(goalId, resolvedKill, holder);
          epoch = taken?.epoch;
          if (epoch === undefined) {
            // R25-02: an unconfirmed takeover ends this kill advance AT ONCE. A concurrent receipt
            // may already have landed a writable epoch; otherwise the next kill scan retries the
            // bounded takeover. Never wait on the unbounded ordinary acquireLease here: a hung
            // receipt would pin killAdvancing even after the takeover recovers (C4-SCH-05,
            // C2-LEASE-03). The background receipt stays tracked by the shutdown lease drain (R19-02).
            const concurrent = held.get(goalId);
            if (concurrent !== undefined && isEpochWritable(goalId, concurrent)) epoch = concurrent;
            else return;
          }
        } else if (!advanceClosed) {
          // R25-02: no takeover port — bound the fallback acquisition by the takeover budget so
          // killAdvancing never hangs, and drop this attempt's acquisition slot on timeout so the
          // next scan starts fresh instead of re-joining the hung receipt.
          const pending = ensureLease(goalId);
          const waited = await withinDeadline(scaleDuration(TAKEOVER_CALL_TIMEOUT_MS, deps.timeScale), pending);
          epoch = waited === TIMED_OUT ? undefined : waited;
          if (epoch === undefined && acquiring.get(goalId) === pending) acquiring.delete(goalId);
        }
      } else {
        epoch = await ensureLease(goalId);
      }
      if (epoch === undefined || advanceClosed) return;
      await deps.faults.pause("sched.advance_post_lease");
      if (!forKill && pendingEmergencyBreaches.has(goalId)) scheduleEmergencyFlush(goalId);
      let view: AdvanceView;
      const finishCommittedGuard = async (): Promise<void> => {
        // R37-01: the kill slot never joins a Guard job. Its old read is isolated by the bumped
        // generation and can never append after the kill; waiting for it is what pinned the kill.
        if (forKill) return;
        const job = committedGuard.get(goalId);
        if (job === undefined) return;
        try {
          await job;
        } catch (error) {
          note(error);
        }
      };
      try {
        view = await advanceBatch(goalId, epoch, { ...(forKill ? { forKill: true } : {}) });
        await finishCommittedGuard();
      } catch (error) {
        const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
        const killId = killIds.get(goalId);
        const lockTimedOut = code === "LockTimeout" || code === "Aborted";
        // R17-01: a LeaseLost/Aborted raised because shutdown closed the write gate exits here; it
        // must not re-enter takeover. Any other lock loss takes over through the same gated helper.
        if (!advanceClosed && forKill && killId !== undefined && killId !== "" && typeof store.takeOverForKill === "function"
          && (code === "LeaseLost" || code === "lease_lost" || code === "LockTimeout" || code === "LockUnavailable" || lockTimedOut)) {
          markDeadEpoch(goalId, epoch);
          const taken = await takeOverForKillGated(goalId, killId, holder);
          const nextEpoch = taken?.epoch;
          if (nextEpoch !== undefined) epoch = nextEpoch;
          if (advanceClosed) return;
          view = await advanceBatch(goalId, epoch, { ...(forKill ? { forKill: true } : {}) });
          await finishCommittedGuard();
        } else {
          throw error;
        }
      }
      // R17-04: catch up consecutive partial batches while the lease is healthy and the gate is open,
      // so a >200-event suffix reaches its true tail (and terminal completion) within this advance.
      // The fold state may already be terminal at a checkpoint; the cursor, not the fold, decides
      // whether events remain. The progress guard stops a batch that cannot advance the cursor.
      while (!advanceClosed && view.cursor < view.last_seq && isEpochWritable(goalId, epoch)
        && (forKill || !killPending.has(goalId))) {
        const next = await advanceBatch(goalId, epoch, { ...(forKill ? { forKill: true } : {}) });
        await finishCommittedGuard();
        if (next.cursor <= view.cursor) break;
        view = next;
      }
      // From `abort` upwards the runaway ladder forbids a new turn (C4-GRD-03); the Goal still folds.
      if (blockedTurns.has(goalId)) return;
      if (!view.needs_turn || view.terminal || view.kill_requested || advanceClosed) return;
      await runTurnForGoal(goalId, epoch, view);
    } catch (error) {
      note(error);
    } finally {
      if (forKill) {
        killAdvancing.delete(goalId);
        killPending.delete(goalId);
      } else {
        releaseNormalSlotOnce?.();
      }
    }
  };

  /**
   * R38-04: refresh ONE Goal's database clock inside its own bounded, cancellable transaction.
   * Goal A's hung `tx.now()` holds only A's slot, so B's `silent` guard still sees fresh time and
   * can escalate. A timed-out read is aborted and its slot stays claimed until it settles.
   */
  const refreshGoalClock = async (goalId: string): Promise<void> => {
    if (advanceClosed || guardClockReads.has(goalId)) return;
    const epoch = held.get(goalId);
    if (epoch === undefined) return;
    const ctrl = new TxAbortController();
    const budget = Math.max(15, scaleDuration(GUARD_CLOCK_READ_MS, deps.timeScale));
    const timer = globalThis.setTimeout(() => ctrl.abort(), budget) as ReturnType<typeof setTimeout>;
    (timer as { unref?: () => void }).unref?.();
    const frozen = store as FrozenWireStore & {
      withGoalTx?: (id: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: TxAbortSignal) => Promise<unknown>;
    };
    if (typeof frozen.withGoalTx !== "function") {
      globalThis.clearTimeout(timer);
      return;
    }
    const read = Promise.resolve(frozen.withGoalTx(
      goalId,
      { holder, epoch },
      async (tx) => (tx as { now?: () => unknown }).now?.(),
      ctrl.signal,
    )).catch((error: unknown) => {
      note(error);
      throw error;
    });
    const tracked: Promise<void> = read.then(
      () => undefined,
      () => undefined,
    ).finally(() => {
      globalThis.clearTimeout(timer);
      if (guardClockReads.get(goalId) === tracked) guardClockReads.delete(goalId);
    });
    guardClockReads.set(goalId, tracked);
    const observed = await withinDeadline(budget, read);
    if (observed === TIMED_OUT) {
      ctrl.abort();
      return;
    }
    if (typeof observed === "string") {
      const fold = folds.get(goalId);
      if (fold !== undefined) fold.now = observed;
    }
  };

  const api: HostPorts = {
    ...(deps.testRoles !== undefined ? { testRoles: deps.testRoles } : {}),
    // C4-GRD-03: the host's guard schedule calls this after every commit and once per second.
    detectRunaway,
    async reportRunawayBreach(goalId: string, error: unknown) {
      await noteSystemLoop(goalId, error);
    },
    abortInference() {
      for (const goalId of blockedTurns) gate.abortGoal(goalId, "runaway");
    },
    claim(lane) {
      if (claimsClosed) return undefined;
      if (queues[lane].length === 0) refillLane(lane);
      const next = queues[lane].shift();
      if (next === undefined) return undefined;
      const key = claimKeyOf(next);
      // R27-02: one slot lease per admitted (outbox, token) execution. A key that already holds a
      // lease is not counted twice, and each lease is returned by `releaseSlot` at most once.
      if (!laneByClaim.has(key)) {
        inflight[lane] += 1;
        laneByClaim.set(key, lane);
      }
      if (deps.faultsPauseDir !== undefined && deps.faultsPauseDir.length > 0) {
        claimReady.set(
          key,
          (async () => {
            await deps.faults.pause("disp.after_claim");
            deps.faults.hit("disp.after_claim");
          })(),
        );
      } else {
        deps.faults.hit("disp.after_claim");
      }
      return next;
    },
    awaitClaimReady(command) {
      const key = claimKeyOf(command);
      const ready = claimReady.get(key);
      claimReady.delete(key);
      return ready;
    },
    runningCount(lane) {
      return inflight[lane];
    },
    releaseClaim(command) {
      // R19-04: only this host's execution slot of the claim. C2's own slot (held until the Task's
      // worker.exited) and the Goal scope (C4-DSP-08) are not this port's to release.
      if (typeof command.outbox_id === "string" && typeof command.claim_token === "string") {
        releaseSlot(command.outbox_id, command.claim_token);
      }
    },
    renewLease(goalId) {
      if (advanceClosed) return;
      void ensureLease(goalId).catch((error: unknown) => note(error));
    },
    advanceGoal(goalId) {
      const pending = advanceLive(goalId, false).finally(() => {
        advancing.delete(pending);
      });
      advancing.add(pending);
      return pending;
    },
    waitAdvances() {
      return advancing.size === 0 ? Promise.resolve() : Promise.all([...advancing]).then(() => undefined);
    },
    abortTurns(reason = "shutdown") {
      closeAllGates(reason === "kill" ? "kill" : "shutdown");
    },
    pause(point) {
      return Promise.resolve(deps.faults.pause(point));
    },
    stopClaiming() {
      closeAllGates("shutdown");
    },
    async waitTransactions() {
      if (advancing.size > 0) await Promise.all([...advancing]);
      // R17-01: a takeover in flight must settle (and return its late epoch if the gate closed)
      // before releaseLeases reads `held`, so shutdown leaves no new epoch behind in the store.
      // R19-02: every lease operation is awaited here — each tracked by the promise that settles
      // only once its receipt was applied to the epoch it names, never removed by another Goal's
      // or another epoch's operation.
      while (leaseOps.size > 0) await Promise.allSettled([...leaseOps]);
      while (watched.size > 0) await Promise.all([...watched]);
      while (settleWrites.size > 0) await Promise.all([...settleWrites]);
      // R28-03: `watched` tracks the bounded caller, which may already have returned `unsettled`
      // at the 1s local wait while the ACTUAL resumeKill transaction is still committing. Drain the
      // underlying writes themselves so the store is never disposed mid-commit (A1 Imp #1 / A2 #5,
      // C4-SHUT-01/01a). The shutdown gate refuses new resume writes, so this loop terminates.
      let resumeWrites = pendingResumeWrites(store);
      while (resumeWrites.length > 0) {
        await Promise.allSettled(resumeWrites);
        resumeWrites = pendingResumeWrites(store);
      }
      // R32-03: a recovery claimCommands or an emergency flush is a transaction of this host.
      // Wait until each one settles. A promise that never settles makes this drain hang, and
      // beginShutdown ends that hang at its budget instead of disposing underneath it.
      let shutdownLeft = shutdownDrainLeft();
      while (shutdownLeft.length > 0) {
        await Promise.allSettled(shutdownLeft);
        shutdownLeft = shutdownDrainLeft();
      }
      for (const stop of hooks.unsubs) stop();
      hooks.unsubs.length = 0;
      return "done" as const;
    },
    async releaseLeases() {
      closeAllGates("shutdown");
      // R39-04: the 5s drain may have ended while an ordinary advance or guard transaction was
      // still committing. Cancel its reads/epoch signal first, then confirm settlement below.
      for (const ctrl of guardReadCtrls) ctrl.abort();
      // R40-02: no lingering Goal-row read may outlive the store on shutdown.
      for (const ctrl of killLeaseCtrls) ctrl.abort();
      for (const [goalId, epoch] of [...held]) abortEpochWrites(goalId, epoch);
      const failures: unknown[] = [];
      /**
       * R19-02: the drain may have run out of time while a lease operation was still in flight, and
       * the store may already have granted this host the epoch that operation asked for. Every
       * operation settles the epoch of its own receipt — a grant that arrives after the gate closed
       * is returned by `dropEpochIfClosed` — so each one still outstanding is waited for, within
       * the release budget. An operation that never answers leaves a release this host cannot
       * confirm: an explicit failure, never a silent exit 0.
       */
      const settled = leaseOps.size === 0
        || (await withinDeadline(LEASE_SETTLE_MS, Promise.allSettled([...leaseOps]))) !== TIMED_OUT;
      if (!settled) failures.push(Object.assign(new Error("lease release unconfirmed"), { code: "LeaseLost" }));
      // R21-02: release every held epoch AND every unexpired unconfirmed-loss epoch — a renewal the
      // DB never confirmed may still hold the lease, and a recovery before exit must return it.
      const releaseNow = clock();
      for (const [key, entry] of [...unconfirmedReleaseEpochs.entries()]) {
        if (releaseNow >= entry.expiresAtMs) unconfirmedReleaseEpochs.delete(key);
      }
      const targets = new Map<string, { goalId: string; epoch: number; unconfirmed: boolean }>();
      for (const [goalId, epoch] of held) targets.set(unconfirmedKey(goalId, epoch), { goalId, epoch, unconfirmed: false });
      for (const entry of unconfirmedReleaseEpochs.values()) {
        const key = unconfirmedKey(entry.goalId, entry.epoch);
        if (!targets.has(key)) targets.set(key, { goalId: entry.goalId, epoch: entry.epoch, unconfirmed: true });
      }
      const results = await Promise.allSettled([...targets.values()].map(async ({ goalId, epoch, unconfirmed }) => {
        if (typeof store.releaseLease !== "function") return;
        // R18-04: retry a transient StoreUnavailable within the shutdown budget; an unconfirmed
        // release is an explicit failure below, never a silent exit 0.
        let released: unknown;
        for (let attempt = 0; attempt < 3; attempt += 1) {
          try {
            released = await Promise.resolve(store.releaseLease(goalId, holder, epoch));
            break;
          } catch (error) {
            const code = typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : "";
            if (code !== "StoreUnavailable" || attempt >= 2) throw error;
            await new Promise<void>((resolve) => { globalThis.setTimeout(resolve, 25); });
          }
        }
        if (released === false) {
          // R21-02: an unconfirmed epoch the DB no longer holds is confirmed gone — nothing to return.
          if (unconfirmed) {
            forgetUnconfirmed(goalId, epoch);
            return;
          }
          throw Object.assign(new Error("lease release rejected"), { code: "LeaseLost" });
        }
        markDeadEpoch(goalId, epoch);
        // R19-02: exactly the epoch that was returned is forgotten; a newer held epoch stays.
        if (held.get(goalId) === epoch) held.delete(goalId);
        forgetUnconfirmed(goalId, epoch);
      }));
      for (const result of results) {
        if (result.status === "rejected") failures.push(result.reason);
      }
      // R28-03: a resumeKill transaction still in flight is awaited before the store is disposed;
      // one that cannot be confirmed within the release budget is an explicit failure — never a
      // silent dispose mid-commit (C4-SHUT-01/01a). The drain normally settled it already.
      const resumeWrites = pendingResumeWrites(store);
      let resumeUnconfirmed = false;
      if (resumeWrites.length > 0) {
        const settledWrites = await withinDeadline(LEASE_SETTLE_MS, Promise.allSettled(resumeWrites));
        if (settledWrites === TIMED_OUT) {
          resumeUnconfirmed = true;
          failures.push(Object.assign(new Error("resume write unconfirmed"), { code: "LeaseLost" }));
        }
      }
      // R29-04: ordinary command writes (completeCommand/failCommand) are registered write
      // transactions exactly like resumeKill — the drain may have run out of its 5s cap while one was
      // still committing. An unconfirmed command write holds the store the same way: never dispose
      // mid-commit, report an explicit failure instead (A2 #5 / A1 Imp #1, C4-SHUT-01/01a).
      const commandWrites = [...settleWrites];
      let commandWritesUnconfirmed = false;
      if (commandWrites.length > 0) {
        const settledCommands = await withinDeadline(LEASE_SETTLE_MS, Promise.allSettled(commandWrites));
        if (settledCommands === TIMED_OUT) {
          commandWritesUnconfirmed = true;
          failures.push(Object.assign(new Error("command write unconfirmed"), { code: "LeaseLost" }));
        }
      }
      // R32-03 / R33-03: the 5s drain may have ended while an ordinary claim, a recovery claim,
      // or an emergency flush was still in flight. Confirm it inside the lease-settle budget.
      // One that stays unsettled is not a clean drain: do not dispose, and do not exit 0.
      const shutdownLeft = shutdownDrainLeft();
      let shutdownUnconfirmed = false;
      if (shutdownLeft.length > 0) {
        const settledDrain = await withinDeadline(LEASE_SETTLE_MS, Promise.allSettled(shutdownLeft));
        if (settledDrain === TIMED_OUT) {
          shutdownUnconfirmed = true;
          failures.push(Object.assign(new Error("shutdown drain unconfirmed"), { code: "LeaseLost" }));
        }
      }
      // R39-04 / R40-06: an advance, its underlying C2 transaction, or a Guard clock transaction is
      // part of the same settle ledger as lease release. One that is still unconfirmed keeps the
      // store open and makes shutdown non-zero.
      const activeAdvances = [...advancing, ...c2TxInflight, ...guardClockReads.values()];
      let advanceUnconfirmed = false;
      if (activeAdvances.length > 0) {
        const settledAdvances = await withinDeadline(LEASE_SETTLE_MS, Promise.allSettled(activeAdvances));
        if (settledAdvances === TIMED_OUT) {
          advanceUnconfirmed = true;
          failures.push(Object.assign(new Error("advance transaction unconfirmed"), { code: "LeaseLost" }));
        }
      }
      if (!resumeUnconfirmed && !commandWritesUnconfirmed && !shutdownUnconfirmed && !advanceUnconfirmed) {
        try {
          if (typeof store.dispose === "function") await Promise.resolve(store.dispose());
        } catch (error) {
          failures.push(error);
        }
      }
      for (const dispose of hooks.dispose ?? []) {
        try {
          await dispose();
        } catch (error) {
          failures.push(error);
        }
      }
      if (failures.length > 0) {
        const message = failures[0] instanceof Error ? failures[0].message : "lease release failed";
        throw Object.assign(new Error(message), { code: "LeaseLost" });
      }
    },
    execute(command, ctx) {
      const executor = deps.executors.get(command.kind);
      if (!executor) return Promise.reject(new Error(`NotImplemented: ${command.kind}`));
      return executor.execute(command, ctx ?? ({} as never));
    },
    async recover(command, ctx) {
      const executor = deps.executors.get(command.kind);
      if (!executor) throw new Error(`NotImplemented: ${command.kind}`);
      // C4-DSP-05: the claim's own trace, awaited from the persisted stream, before the executor decides anything.
      // R37-03: stop_worker skips this read entirely; start/review reads are bounded by the claim
      // signal and a local deadline so a hung page cannot hold a reclaimed command for 15 s.
      let prior: PriorTrace;
      try {
        prior = await priorTraceOf(store as FrozenWireStore, command, {
          ...(ctx?.signal !== undefined ? { signal: ctx.signal } : {}),
          budgetMs: Math.max(15, scaleDuration(PRIOR_TRACE_READ_MS, deps.timeScale)),
        });
      } catch (error) {
        // The stream could not be read, so nothing was decided and nothing was started: the
        // command goes back with the normal back-off instead of being killed on a guess.
        const code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string"
          ? error.code
          : "StoreUnavailable";
        return { kind: "retry", error: `recover.trace_unavailable{code: ${code}}` };
      }
      return executor.recover(command, prior, ctx ?? ({} as never));
    },
    async getGoalSnapshot(goalId) {
      const row = recordOf(await Promise.resolve(store.getGoal?.(goalId)));
      // `goal.received` is the Goal's first event (C2-FACT-01, R27): one row, not the whole stream.
      const received = (await readEventsPaged(store as FrozenWireStore, goalId, 1, 1, 1))[0];
      return { ...row, ...snapshotOf(received?.type === "goal.received" ? received : undefined) };
    },
    async getTaskContext(taskId, signal) {
      return buildTaskContext(store as FrozenWireStore, taskId, {
        ...(signal !== undefined ? { signal } : {}),
        budgetMs: Math.max(15, scaleDuration(TASK_CONTEXT_READ_MS, deps.timeScale)),
      });
    },
    // The frozen C2 fences (store-port.md:44–51), each called with its own arguments. How the
    // store declared its parameters is not consulted: a method written with defaults is the
    // same port.
    assertLive(command, opts) {
      const outbox = command.outbox_id;
      const token = command.claim_token;
      const fence: WireDeps["store"]["assertCommandLive"] = store.assertCommandLive;
      if (typeof outbox !== "string" || typeof token !== "string" || typeof fence !== "function") {
        return Promise.resolve(DEAD_LIVE);
      }
      return Promise.resolve(fence.call(store, outbox, token, opts));
    },
    beginSpawn(command) {
      const outbox = command.outbox_id;
      const token = command.claim_token;
      const fence: WireDeps["store"]["beginSpawn"] = store.beginSpawn;
      if (typeof outbox !== "string" || typeof token !== "string" || typeof fence !== "function") {
        return { ok: false as const, reason: "not_live" };
      }
      // R30-03 / R31-03: the first signal closes every write gate. A claim that reached a late
      // decision must not register a new spawn intent. The frozen ExecContext reason is `not_live`
      // (C4-DSP, C4-SHUT-01) — the refusal stays deterministic without widening the union.
      if (shutdownClosed) return { ok: false as const, reason: "not_live" };
      return trackWrite(() => fence.call(store, outbox, token)) as Promise<
        { ok: true; already?: boolean } | { ok: false; reason: string }
      >;
    },
    appendProgress(command, drafts) {
      const outbox = command.outbox_id;
      const token = command.claim_token;
      if (typeof outbox !== "string" || typeof token !== "string" || typeof store.appendCommandEvents !== "function") {
        throw Object.assign(new Error("FenceRequired"), { code: "FenceRequired" });
      }
      // R30-03: a progress/command-events transaction is a real C2 write and is drained like every
      // other one; a post-close write is refused before it reaches the store (C4-SHUT-01/01a).
      if (shutdownClosed) throw Object.assign(new Error("shutdown"), { code: "LeaseLost" });
      return trackWrite(() => store.appendCommandEvents!(outbox, token, drafts));
    },
    cleanup(command, ctx) {
      const executor = deps.executors.get(command.kind);
      if (!executor) return { confirmed_gone: false };
      return Promise.resolve(executor.cleanup(command, ctx ?? ({} as never))).then((result) => {
        // Only a confirmation is remembered for the claim: an unconfirmed cleanup is probed again.
        if (result.confirmed_gone === true) gone.set(claimKeyOf(command), true);
        return result;
      });
    },
    confirmGone(command) {
      if (gone.get(claimKeyOf(command)) === true) return true;
      return deps.confirmGone?.(command) === true;
    },
    completeCommand(outboxId, token, drafts) {
      const result = store.completeCommand(outboxId, token, drafts);
      const tracked = Promise.resolve(result);
      const safe = tracked.then(
        () => {
          settleWrites.delete(safe);
          releaseSlot(outboxId, token);
        },
        () => {
          settleWrites.delete(safe);
        },
      );
      settleWrites.add(safe);
      watch(result);
      return result;
    },
    failCommand(outboxId, token, failure) {
      const result = store.failCommand(outboxId, token, failure);
      const tracked = Promise.resolve(result);
      const safe = tracked.then(
        () => {
          settleWrites.delete(safe);
          releaseSlot(outboxId, token);
        },
        () => {
          settleWrites.delete(safe);
        },
      );
      settleWrites.add(safe);
      watch(result);
      return result;
    },
    // The frozen C2 port is asynchronous: each listing is awaited and its answer returned to the
    // scheduler. Nothing is answered from a cache and no answer is a reason to ask again.
    listGoalsToAdvance() {
      const listed = store.listGoalsToAdvance?.(holder, 16);
      return listed === undefined ? [] : (goalRowsIfSettled(listed) ?? Promise.resolve(listed).then(goalRows));
    },
    writeHeartbeat() {
      if (claimsClosed) return;
      watch(store.recordHeartbeat?.(holder));
    },
    listKillPending() {
      return pendingKills();
    },
    resolveKillGoal(listed: KillPendingGoal) {
      return resolveKillRow(listed);
    },
    tryLock(goalId) {
      return store.tryLock?.(goalId) ?? deps.tryLock?.(goalId) ?? true;
    },
    takeOverForKill(goalId, killId, taker) {
      return takeOverForKillGated(goalId, killId, taker);
    },
    advance(goalId, epoch, killId) {
      // R18-04: check shutdown BEFORE mutating held — a released late epoch must never be re-written.
      // R19-02: the epoch only raises the held one, so an older epoch named by a slow caller never lowers it.
      if (epoch !== undefined && !advanceClosed) raiseHeld(goalId, epoch);
      if (killId !== undefined && killId !== "") killIds.set(goalId, killId);
      gate.abortGoal(goalId, "kill");
      const pending = advanceLive(goalId, true).finally(() => {
        advancing.delete(pending);
      });
      advancing.add(pending);
      return pending;
    },
    async listIncompleteKills(input?: { signal?: TxAbortSignal }) {
      // R19-01: one listing serves the resume scan and every kill row that needs a registered kill's id.
      // R20-01: the wait is bounded and a hung listing is retried fresh, never re-joined across scans.
      // R33-04: the caller's abort joins the bounded signal passed to C2.
      await awaitIncompleteKills(input?.signal);
      return incompleteList
        .filter((row): row is StoredKill & { kill_id: string } => typeof row.kill_id === "string")
        .map((row) => ({
          kill_id: row.kill_id,
          ...(typeof row.registered_at === "string" ? { registered_at: row.registered_at } : {}),
          ...(Array.isArray(row.pending_goal_ids) ? { pending_goal_ids: row.pending_goal_ids as string[] } : {}),
        }));
    },
    resumeKill(killId, opts) {
      return resumeKillWrite(killId, opts);
    },
    unresolvedLeaseOperations() {
      return leaseOps.size;
    },
    async readGoalTerminal(goalId: string) {
      const goal = await Promise.resolve(store.getGoal?.(goalId));
      if (typeof goal !== "object" || goal === null) return undefined;
      const state = (goal as { state?: unknown }).state;
      if (state === "finished" || state === "stopped") return state;
      if ((goal as { terminal?: unknown }).terminal === true) return "finished";
      return undefined;
    },
    // R24-04 / R25-04: the persisted command row backing the pre-disposal rearm verification (C2
    // getCommand). A null, non-object or incomplete row (no string state / numeric rearm_count)
    // cannot confirm the command is terminal: it is undefined, and the disposal fails closed
    // (C4-DSP-08/09, C2-CMD-08).
    async readPersistedCommand(outboxId: string) {
      const raw = await Promise.resolve(store.getCommand?.(outboxId));
      if (raw === null || raw === undefined || typeof raw !== "object" || Array.isArray(raw)) return undefined;
      const row = raw as Record<string, unknown>;
      if (typeof row["state"] !== "string" || typeof row["rearm_count"] !== "number") return undefined;
      return { state: row["state"], rearm_count: row["rearm_count"] };
    },
    ...(deps.holder !== undefined ? { holder: deps.holder } : {}),
    ...(deps.maxWorkers !== undefined ? { maxWorkers: deps.maxWorkers } : {}),
    ...(deps.scheduleTimer !== undefined ? { scheduleTimer: deps.scheduleTimer } : {}),
    ...(deps.knownSecrets !== undefined ? { knownSecrets: deps.knownSecrets } : {}),
    ...(deps.onExecutorError !== undefined ? { onExecutorError: deps.onExecutorError } : {}),
    ...(deps.onScopeEvent !== undefined ? { onScopeEvent: deps.onScopeEvent } : {}),
    ...(deps.executorArtifacts !== undefined ? { executorArtifacts: deps.executorArtifacts } : {}),
    bindClaimArtifacts(goalId: string) {
      return artifactsForGoal(store, goalId, deps.executorArtifacts);
    },
    ...(deps.executorLogger !== undefined ? { executorLogger: deps.executorLogger } : {}),
    ...(deps.executorTelemetry !== undefined ? { executorTelemetry: deps.executorTelemetry } : {}),
    ...(deps.faultsPauseDir !== undefined ? { faultsPauseDir: deps.faultsPauseDir } : {}),
    ...(deps.detectRunaway !== undefined ? { detectRunaway: deps.detectRunaway } : {}),
    ...(deps.timeScale !== undefined ? { timeScale: deps.timeScale } : {}),
    executorWake() {
      for (const kind of EXECUTOR_KINDS) {
        const executor = deps.executors.get(kind) as { onWake?: () => void } | undefined;
        if (typeof executor?.onWake !== "function") continue;
        try {
          executor.onWake();
        } catch {
          // One executor self-check must not skip the others.
        }
      }
    },
    storeReady: true,
    schedulerHealthy() {
      for (const entry of pendingEmergencyBreaches.values()) {
        if (entry.consecutiveFailures >= 5) {
          deps.onExecutorError?.("emergency.unhealthy");
          return false;
        }
      }
      return true;
    },
    nowMs: clock,
    heldLeaseEpoch(goalId: string) {
      return held.get(goalId);
    },
    hitFault(point: string) {
      deps.faults.hit(point);
    },
    async refreshGuardClock() {
      if (advanceClosed) return;
      // R38-04: every leased Goal refreshes its OWN clock concurrently. No Goal waits on another
      // Goal's transaction, and each read is bounded/cancellable with a held slot.
      const goals = [...folds.keys()].filter((goalId) => held.has(goalId));
      await Promise.all(goals.map((goalId) => refreshGoalClock(goalId)));
    },
    renewAllHeldLeases() {
      if (advanceClosed) return;
      for (const goalId of [...held.keys()]) void ensureLease(goalId).catch((error: unknown) => note(error));
    },
    attachControlledShutdown(notify: () => void) {
      controlledShutdown = notify;
    },
  };
  releaseLeasesFn = () => Promise.resolve(api.releaseLeases?.());
  watchKillListExhaustion(store, {
    onDegraded() {
      const line = "kill_list.degraded{unsettled: 2, cap: 2}";
      try {
        deps.executorLogger?.warn(line);
      } catch {
        // A logger failure must not skip the later exhaustion stop.
      }
      note(Object.assign(new Error(line), { code: "KillListDegraded" }));
    },
    onExhausted() {
      const line = "kill_list.unrecoverable{unsettled: 2, cap: 2}";
      requestControlledStop(line, "KillListUnrecoverable");
    },
  });
  return api;
}

/** The envelope fields of a C1 event; everything else in a flat row is the `goal.received` snapshot. */
const ENVELOPE_FIELDS: ReadonlySet<string> = new Set([
  "tenant_id",
  "goal_id",
  "goal_seq",
  "id",
  "ts",
  "task_id",
  "causation_id",
  "type",
  "v",
  "actor",
  "payload",
  "payload_sha256",
  "idem_key",
  "prev_hash",
  "hash",
  "duplicate",
]);

/** The `goal.received` snapshot: its payload, or the fields of a flat row that are not envelope fields. */
function snapshotOf(received: StoredEvent | undefined): Record<string, unknown> {
  if (received === undefined) return {};
  const payload = recordOf(received.payload);
  if (Object.keys(payload).length > 0) return payload;
  const snapshot: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(received)) {
    if (!ENVELOPE_FIELDS.has(key)) snapshot[key] = value;
  }
  return snapshot;
}

/** Whether an event names this command: its `outbox_id` or its `task_id`, on the row or in its payload. */
function namesCommand(event: StoredEvent, outboxId: string | undefined, taskId: string | undefined): boolean {
  for (const source of [event as unknown as Record<string, unknown>, recordOf(event.payload)]) {
    if (outboxId !== undefined && source["outbox_id"] === outboxId) return true;
    if (taskId !== undefined && source["task_id"] === taskId) return true;
  }
  return false;
}

/**
 * C4-DSP-05: what the persisted stream holds for a reclaimed command, awaited in pages from the
 * first event and kept to the events that name the command. Discovering live processes is the
 * executor's own step: the host lists nothing it cannot know.
 *
 * R37-03: the start-trace pre-read applies ONLY to `start_worker` and `run_review`. A reclaimed
 * `stop_worker` must reach its stop executor at once — C6 `recover` reads exactly the facts it
 * needs. The start/review read is bounded by the claim signal and a local deadline.
 */
export async function priorTraceOf(
  store: Pick<FrozenWireStore, "readEvents">,
  command: ClaimedCommand,
  opts?: { signal?: { readonly aborted?: boolean }; budgetMs?: number },
): Promise<PriorTrace> {
  const goalId = command.goal_id ?? command.goalId;
  const base: PriorTrace = {
    spawn_intent_at: command.spawn_intent_at ?? null,
    spawn_host: command.spawn_host ?? null,
    events_for_outbox: [],
    discovered: [],
  };
  // C4-DSP-05 start-trace: stop commands own their own recovery read and never block on the stream.
  if (command.kind === "stop_worker") return base;
  if (goalId === undefined) return base;
  // R38-04: the local deadline cancels the actual paged read; the claim's slot stays held until
  // that request settles, so a hung page can never be replaced by a second unbounded read.
  const ctrl = new TxAbortController();
  const combined = combineAbortSignals(opts?.signal, ctrl.signal);
  const timer = opts?.budgetMs !== undefined
    ? globalThis.setTimeout(() => ctrl.abort(), opts.budgetMs) as ReturnType<typeof setTimeout>
    : undefined;
  (timer as { unref?: () => void } | undefined)?.unref?.();
  try {
    const read = readEventsPaged(store, goalId, 0, 500, Number.MAX_SAFE_INTEGER, combined.signal);
    let readError: unknown;
    const observed = read.catch((error: unknown) => {
      readError = error;
      throw error;
    });
    const events = opts?.budgetMs !== undefined
      ? await withinDeadline(opts.budgetMs, observed)
      : await observed;
    if (events === TIMED_OUT) {
      ctrl.abort();
      // Preserve the store's own failure code; only a genuine local deadline is `Deadline`.
      if (readError !== undefined) throw readError;
      throw Object.assign(new Error("recover trace read timed out"), { code: "Deadline" });
    }
    return {
      ...base,
      events_for_outbox: events.filter((event) => namesCommand(event, command.outbox_id, command.task_id)),
    };
  } finally {
    if (timer !== undefined) globalThis.clearTimeout(timer);
    combined.dispose();
  }
}

function taskIdFromEvent(event: StoredEvent): string | undefined {
  const payload = recordOf(event.payload);
  return typeof payload?.["task_id"] === "string" ? (payload["task_id"] as string) : undefined;
}

/**
 * Persisted Goal facts, task row, command row, and lifecycle markers for a task (C6 U-r4-11).
 *
 * R38-05: the read runs under the claim's signal and ONE local deadline inside M5. Every page is
 * cancellable, and a stalled unrelated page never holds `recover` past the budget: the task row
 * and whatever persisted facts were already observed still answer.
 */
export async function buildTaskContext(
  store: FrozenWireStore,
  taskId: string,
  opts?: { signal?: ClaimSignal; budgetMs?: number },
): Promise<Record<string, unknown> | null> {
  const budgetMs = Math.max(15, opts?.budgetMs ?? scaleDuration(TASK_CONTEXT_READ_MS, 1));
  const deadlineAt = Date.now() + budgetMs;
  const ctrl = new TxAbortController();
  const combined = combineAbortSignals(opts?.signal, ctrl.signal);
  const timer = globalThis.setTimeout(() => ctrl.abort(), budgetMs) as ReturnType<typeof setTimeout>;
  (timer as { unref?: () => void }).unref?.();
  const remaining = (): number => Math.max(1, deadlineAt - Date.now());
  // R39-01: whatever this read already observed travels with the failure. The caller must never
  // receive a synthetic `has_* = false` for a page that could not be read.
  let partialRow: Record<string, unknown> | undefined;
  let partialGoalId: string | undefined;
  let partialEvents: readonly StoredEvent[] = [];
  const incompleteRead = (detail: string): Error => Object.assign(
    new Error(`task context read incomplete: ${detail}`),
    {
      code: "StoreUnavailable",
      retryable: true,
      partial: {
        task_id: taskId,
        ...(partialGoalId !== undefined ? { goal_id: partialGoalId } : {}),
        ...(partialRow !== undefined ? { task: partialRow } : {}),
        events: partialEvents,
      },
    },
  );
  /** Bound one read by what is left of the single local budget; a miss is a retryable failure. */
  const wait = async <T>(work: Promise<T>): Promise<T> => {
    const value = await withinDeadline(remaining(), work);
    if (value === TIMED_OUT) {
      // R38-05: cancel the paged read at the local deadline, not only stop waiting for it.
      ctrl.abort();
      throw incompleteRead("deadline");
    }
    return value as T;
  };
  try {
    const task = await wait(Promise.resolve().then(() => store.getTask?.(taskId)));
    if (typeof task !== "object" || task === null) return null;
    const row = task as Record<string, unknown>;
    partialRow = row;
    let goalId = typeof row.goal_id === "string"
      ? row.goal_id
      : typeof (row as { goalId?: unknown }).goalId === "string"
        ? (row as { goalId: string }).goalId
        : undefined;
    if (goalId === undefined) {
      const goals = await wait(Promise.resolve().then(() => store.listGoalsToAdvance?.() ?? []));
      if (Array.isArray(goals)) {
        for (const candidate of goals) {
          if (typeof candidate !== "string") continue;
          const probe = await wait(readEventsPaged(store, candidate, 1, 500, Number.MAX_SAFE_INTEGER, combined.signal));
          if (probe.some((event) => event.type === "task.created" && taskIdFromEvent(event) === taskId)) {
            goalId = candidate;
            break;
          }
        }
      }
      if (goalId === undefined && typeof store.getGoal === "function") {
        const readGoal = store.getGoal as (goalId?: string) => unknown;
        const goal = await wait(Promise.resolve().then(() => readGoal.call(store)));
        if (typeof goal === "object" && goal !== null && typeof (goal as { goal_id?: unknown }).goal_id === "string") {
          goalId = (goal as { goal_id: string }).goal_id;
        }
      }
    }
    if (goalId === undefined) {
      return {
        ...row,
        task_created: null,
        outbox_id: null,
        command_status: null,
        spawn_intent_at: null,
        spawn_host: null,
        worker_started: false,
        worker_exited: false,
        has_worker_started: false,
        has_worker_exited: false,
        has_review_started: false,
        has_review_result: false,
      };
    }
    partialGoalId = goalId;
    // R38-05: only the events that can name this task's start facts are needed. Every page is
    // bounded by the same local deadline; a page failure keeps the pages already observed.
    const events = await wait(readEventsPaged(
      store,
      goalId,
      1,
      500,
      Number.MAX_SAFE_INTEGER,
      combined.signal,
      (rows) => { partialEvents = rows; },
    ));
    let outboxId: string | undefined;
    let commandStatus: string | undefined;
    let errorCode: string | undefined;
    let spawnIntentAt: unknown;
    let spawnHost: unknown;
    let taskCreated: unknown;
    let role: string | undefined;
    let scopeGlobs: unknown;
    for (const event of events) {
      if (event.type === "task.created" && taskIdFromEvent(event) === taskId) {
        taskCreated = event.payload;
        const payload = recordOf(event.payload);
        role = typeof payload?.["role"] === "string" ? (payload["role"] as string) : role;
        if (payload?.["scope_globs"] !== undefined) scopeGlobs = payload["scope_globs"];
      }
      if (event.type === "outbox.enqueued") {
        const payload = recordOf(event.payload);
        const eventTask = typeof payload?.["task_id"] === "string"
          ? (payload["task_id"] as string)
          : typeof event.task_id === "string"
            ? event.task_id
            : undefined;
        const kind = typeof payload?.["kind"] === "string" ? (payload["kind"] as string) : "";
        if (eventTask === taskId && (kind === "start_worker" || kind === "run_review")) {
          outboxId = typeof payload?.["outbox_id"] === "string" ? (payload["outbox_id"] as string) : outboxId;
        }
      }
      if (event.type === "worker.started" && taskIdFromEvent(event) === taskId) {
        const payload = recordOf(event.payload);
        outboxId = typeof payload?.["outbox_id"] === "string" ? (payload["outbox_id"] as string) : outboxId;
      }
      if (event.type === "review.started" && taskIdFromEvent(event) === taskId) {
        const payload = recordOf(event.payload);
        outboxId = typeof payload?.["outbox_id"] === "string" ? (payload["outbox_id"] as string) : outboxId;
      }
    }
    if (outboxId === undefined) {
      const roleKind = role === "reviewer" ? "run_review" : "start_worker";
      const idemKey = `${roleKind}:${taskId}`;
      const finder = store.findCommandByIdemKey;
      if (typeof finder === "function") {
        // R39-01: keep the store as the receiver. A detached method reads `this` as undefined and
        // the verified original command identity never answers.
        const found = recordOf(await wait(Promise.resolve().then(() => finder.call(store, idemKey))));
        outboxId = typeof found?.["outbox_id"] === "string" ? (found["outbox_id"] as string) : outboxId;
      }
    }
    if (outboxId !== undefined && typeof store.getCommand === "function") {
      const commandId = outboxId;
      const cmd = await wait(Promise.resolve().then(() => store.getCommand?.(commandId)));
      if (typeof cmd === "object" && cmd !== null) {
        const command = cmd as Record<string, unknown>;
        const commandTask = typeof command.task_id === "string" ? command.task_id : undefined;
        if (commandTask !== undefined && commandTask !== taskId) {
          outboxId = undefined;
        } else {
          commandStatus = typeof command.state === "string" ? command.state : commandStatus;
          errorCode = typeof command.error_code === "string" ? command.error_code : errorCode;
          spawnIntentAt = command.spawn_intent_at;
          spawnHost = command.spawn_host;
        }
      }
    }
    let workerStarted = false;
    let workerExited = false;
    let reviewStarted = false;
    let reviewResult = false;
    for (const event of events) {
      if (taskIdFromEvent(event) !== taskId) continue;
      if (event.type === "worker.started") workerStarted = true;
      if (event.type === "worker.exited") workerExited = true;
      if (event.type === "review.started") reviewStarted = true;
      if (event.type === "review.passed" || event.type === "review.rejected") reviewResult = true;
    }
    return {
      ...row,
      task_id: taskId,
      role: role ?? row["role"],
      scope_globs: scopeGlobs ?? row["scope_globs"],
      task_created: taskCreated !== undefined ? taskCreated : null,
      outbox_id: outboxId !== undefined ? outboxId : null,
      command_status: commandStatus !== undefined ? commandStatus : null,
      error_code: errorCode ?? null,
      spawn_intent_at: spawnIntentAt !== undefined ? spawnIntentAt : null,
      spawn_host: spawnHost !== undefined ? spawnHost : null,
      worker_started: workerStarted,
      worker_exited: workerExited,
      has_worker_started: workerStarted,
      has_worker_exited: workerExited,
      has_review_started: reviewStarted,
      has_review_result: reviewResult,
      start_command: outboxId !== undefined ? {
        outbox_id: outboxId,
        state: commandStatus ?? null,
        error_code: errorCode ?? null,
        spawn_intent_at: spawnIntentAt ?? null,
        spawn_host: spawnHost ?? null,
      } : null,
      review_context: null,
    };
  } finally {
    globalThis.clearTimeout(timer);
    combined.dispose();
  }
}

/** Alias for R6 live-port discovery tests. */
export const createLiveHostPorts = buildLiveHostPorts;
