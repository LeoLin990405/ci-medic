// A strict double of the frozen C2 EventStore port (docs/changes/c2-event-store/specs/store-port.md):
//  - every method is async;
//  - `readEvents(goal_id, after_seq, limit)` is strictly exclusive (`goal_seq > after_seq`), at most 500;
//  - `withGoalTx` / `withEmergencyTx` commit only after the callback's returned promise resolves, and
//    a write that reaches a transaction after it committed is recorded in `violations`;
//  - the Goal row lock is modelled by the lease: a transaction with a stale or unknown epoch rejects `LeaseLost`;
//  - `fail` arms a rejection on the n-th call of a transaction method.
import { GOAL } from "./r7-ids.js";

export interface R7Event {
  goal_seq: number;
  type: string;
  id?: string;
  causation_id?: string | null;
  idem_key?: string;
  task_id?: string;
  turn_id?: string;
  timer_key?: string;
  payload?: unknown;
  [key: string]: unknown;
}

export interface R7Failure {
  method: string;
  nth?: number;
  code?: string;
}

export interface R7Timer {
  key: string;
  purpose: string;
  ref: string;
  generation: number;
}

export interface R7StoreOptions {
  events?: R7Event[];
  cursor?: number;
  /** Goal row fields (state, kill_requested, stop_reason, ...). */
  goal?: Record<string, unknown>;
  tasks?: Record<string, unknown>[];
  dueTimers?: R7Timer[];
  recentEvents?: number;
  /** Delivery count returned by the n-th `noteDelivery` (last repeats). Default 1. */
  deliveryCounts?: number[];
  fail?: R7Failure[];
  /** Each `claimCommands` call shifts the next batch; `[]` afterwards. */
  claims?: unknown[][];
  killPending?: Array<{ goal_id: string; kill_id: string; lease_holder?: string | null }>;
  incompleteKills?: Array<{ kill_id: string; registered_at?: string; pending_goal_ids?: string[] }>;
  goalsToAdvance?: string[];
  /** Listing ports (`listGoalsToAdvance`, `listKillPending`, `listIncompleteKills`, `resumeKill`) return promises. */
  asyncLists?: boolean;
  /** Goals whose lease another holder still holds: `acquireLease` returns null for them. */
  leaseHeldBy?: Record<string, string>;
  /** The epoch `takeOverForKill` hands to the taker (default: one above the current). */
  takeoverEpoch?: number;
  /** What `assertCommandLive` answers (default: live, nothing requested). */
  live?: Record<string, unknown>;
  /** When set, every `readEvents` rejects with a coded error (the stream cannot be read). */
  readEventsError?: { code: string };
  /** When true, `appendEvents` and `scheduleTimer` reject incomplete C1 drafts (R8c-04 strict double). */
  strictDrafts?: boolean;
  /** Optional hook invoked after the transaction callback returns and before commit. */
  beforeCommit?: () => void | Promise<void>;
  /** When present, commit is rejected once this returns false (epoch fencing after renewal failure). */
  leaseWritableAtCommit?: () => boolean;
  /** On the n-th `withGoalTx` call, wait this many ms before running the callback (kill lock probe). */
  goalLockDelay?: { nth: number; holdMs: number };
  /** Async barrier after noteDelivery body starts, before commit accounting (R15 in-flight cutoff). */
  onNoteDelivery?: () => void | Promise<void>;
  /** Async barrier immediately before noteDelivery commits its count (after body, with signal re-check). */
  beforeNoteDeliveryCommit?: () => void | Promise<void>;
  /**
   * R24-05 (A1 Imp #1): model real C2 Goal row-lock semantics. `withGoalTx`/`withEmergencyTx` of one
   * Goal serialize (the second waits for the first to settle), and `noteDelivery` stops incrementing
   * (`consumed: true`) once the consumer cursor has passed the seq (C2-GUARD-01). Off by default so
   * the deliberately-loose interleaving doubles keep their behaviour.
   */
  rowLock?: boolean;
}

const ENC = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A contract-shaped event id `^e_[0-9A-HJKMNP-TV-Z]{26}$`, distinct for the first 32768 rows. */
export const r7EventId = (n: number): string =>
  `e_01ARZ3NDEKTSV4RRFFQ69G5${ENC[n % 32] ?? "0"}${ENC[Math.floor(n / 32) % 32] ?? "0"}${ENC[Math.floor(n / 1024) % 32] ?? "0"}`;

/** A later turn of the event loop, like a store reached over the network. */
const macrotask = async (): Promise<void> => {
  await new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
};

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return typeof value === "object" && value !== null && typeof (value as { then?: unknown }).then === "function";
}

function coded(code: string, message = code): Error {
  return Object.assign(new Error(message), { code });
}

export function r7Store(options: R7StoreOptions = {}) {
  const goalId = GOAL;
  const state = {
    events: [...(options.events ?? [])] as R7Event[],
    cursor: options.cursor ?? 0,
    projections: [] as Array<{ patch: Record<string, unknown> }>,
    taskProjections: [] as unknown[],
    commands: [] as unknown[],
    scheduled: [] as unknown[],
    cancelled: [] as string[],
    fired: [] as string[],
    deadLetters: [] as unknown[],
    goalsToAdvance: [...(options.goalsToAdvance ?? [])] as string[],
    /** The Goal row; a test may change it the way another writer would (for example requestKill). */
    goal: { ...(options.goal ?? {}) } as Record<string, unknown>,
    killPending: [...(options.killPending ?? [])] as NonNullable<R7StoreOptions["killPending"]>,
    incompleteKills: [...(options.incompleteKills ?? [])] as NonNullable<R7StoreOptions["incompleteKills"]>,
  };
  const calls = {
    readEvents: [] as Array<{ goalId: string; afterSeq: number; limit: number }>,
    withGoalTx: [] as Array<{ goalId: string; lease: { holder: string; epoch: number } }>,
    withEmergencyTx: [] as Array<{ goalId: string; lease: { holder: string; epoch: number } }>,
    afterCommit: [] as string[],
    noteDelivery: [] as number[],
    countRecentEvents: [] as number[],
    claimCommands: [] as Array<{ kinds: readonly string[]; limit: number }>,
    resumed: [] as string[],
    takeOvers: [] as Array<{ goalId: string; killId: string; taker: string }>,
    listGoals: [] as number[],
    listKills: [] as number[],
    listIncomplete: [] as number[],
    leases: [] as Array<{ op: "acquire" | "renew" | "release" | "revoke"; goal: string; holder?: string; epoch?: number }>,
    live: [] as Array<{ outboxId: string; token: string; opts: unknown }>,
    spawns: [] as Array<{ outboxId: string; token: string }>,
    appends: [] as Array<{ outboxId: string; token: string; drafts: readonly unknown[] }>,
    complete: [] as Array<{ outboxId: string; token: string; drafts: readonly unknown[] }>,
    fail: [] as Array<{ outboxId: string; token: string; failure: unknown }>,
  };
  const leases = new Map<string, number>();
  const failures = [...(options.fail ?? [])];
  const seen = new Map<string, number>();
  const byKey = new Map<string, R7Event>();
  for (const event of state.events) {
    if (typeof event.idem_key === "string") byKey.set(event.idem_key, event);
  }
  let seq = state.events.reduce((max, event) => Math.max(max, event.goal_seq), 0);
  let serial = 1_000;
  let claims = [...(options.claims ?? [])];
  // R24-05: per-Goal transaction chain (row lock) and per-seq delivery counts, used only in rowLock mode.
  const txChains = new Map<string, Promise<unknown>>();
  const deliveryBySeq = new Map<string, number>();
  const serializeTx = (goal: string, exec: () => unknown): unknown => {
    if (options.rowLock !== true) return exec();
    const prev = txChains.get(goal) ?? Promise.resolve();
    const next = prev.then(exec, exec);
    txChains.set(goal, Promise.resolve(next).then(() => undefined, () => undefined));
    return next;
  };

  const microtask = async (): Promise<void> => {
    await Promise.resolve();
    await Promise.resolve();
  };

  const inject = async (method: string): Promise<void> => {
    await microtask();
    const count = (seen.get(method) ?? 0) + 1;
    seen.set(method, count);
    const index = failures.findIndex((failure) => failure.method === method && (failure.nth === undefined || failure.nth === count));
    const failure = index >= 0 ? failures.splice(index, 1)[0] : undefined;
    if (failure !== undefined) throw coded(failure.code ?? "StoreUnavailable");
  };

  const goalRow = (id: string = goalId): Record<string, unknown> => ({
    goal_id: id,
    state: "working",
    kill_requested: false,
    stop_reason: null,
    needs_turn: false,
    ...(options.leaseHeldBy?.[id] !== undefined ? { lease_holder: options.leaseHeldBy[id] } : {}),
    ...state.goal,
  });

  const makeTx = (label: "goal" | "emergency") => {
    let open = true;
    let stagedSeq = seq;
    const stage = {
      events: [] as R7Event[],
      keys: [] as string[],
      projections: [] as Array<{ patch: Record<string, unknown> }>,
      taskProjections: [] as unknown[],
      cursors: [] as number[],
      commands: [] as unknown[],
      scheduled: [] as unknown[],
      cancelled: [] as string[],
      fired: [] as string[],
      deadLetters: [] as unknown[],
    };
    const guard = (method: string): void => {
      if (open) return;
      calls.afterCommit.push(`${label}:${method}`);
      throw coded("TxClosed", `${label} transaction write after commit: ${method}`);
    };
    const write = async (method: string, apply: () => void): Promise<void> => {
      await inject(method);
      guard(method);
      apply();
    };
    const tx = {
      async readGoal() {
        return goalRow();
      },
      // R21-01: getCursor belongs to the frozen GoalTx only. The frozen EmergencyTx
      // (store-port.md) has no cursor read; offering one here masked a port violation.
      ...(label === "goal" ? {
        async getCursor() {
          return state.cursor;
        },
      } : {}),
      async listTasks() {
        return [...(options.tasks ?? [])];
      },
      async dueTimers() {
        return [...(options.dueTimers ?? [])];
      },
      async now() {
        return "2026-11-28T12:00:00.000Z";
      },
      async appendEvents(drafts: readonly Record<string, unknown>[]) {
        await inject("appendEvents");
        guard("appendEvents");
        if (options.strictDrafts === true) {
          for (const draft of drafts) {
            for (const key of ["type", "v", "actor", "idem_key", "payload"] as const) {
              if (!(key in draft)) throw coded("InvalidDraft", `appendEvents missing ${key}`);
            }
          }
        }
        return drafts.map((draft) => {
          const key = typeof draft["idem_key"] === "string" ? (draft["idem_key"] as string) : undefined;
          const existing = key !== undefined ? byKey.get(key) : undefined;
          if (existing !== undefined) return { ...existing, duplicate: true };
          stagedSeq += 1;
          serial += 1;
          const row: R7Event = { ...draft, goal_id: goalId, id: r7EventId(serial), goal_seq: stagedSeq, duplicate: false };
          stage.events.push(row);
          if (key !== undefined) {
            stage.keys.push(key);
            byKey.set(key, row);
          }
          return row;
        });
      },
      async updateGoalProjection(patch: Record<string, unknown>) {
        await write("updateGoalProjection", () => {
          stage.projections.push({ patch });
        });
      },
      async upsertTaskProjection(task: unknown) {
        await write("upsertTaskProjection", () => {
          stage.taskProjections.push(task);
        });
      },
      async advanceCursor(_consumer: string, cursor: number) {
        await write("advanceCursor", () => {
          stage.cursors.push(cursor);
        });
      },
      async enqueueCommand(command: unknown) {
        await write("enqueueCommand", () => {
          stage.commands.push(command);
        });
        return { outbox_id: "o_01ARZ3NDEKTSV4RRFFQ69G5FAV", duplicate: false, rearmed: false };
      },
      async scheduleTimer(timer: unknown) {
        const row = typeof timer === "object" && timer !== null ? (timer as Record<string, unknown>) : {};
        if (options.strictDrafts === true) {
          for (const key of ["due_in_ms", "purpose", "ref"] as const) {
            if (!(key in row)) throw coded("InvalidTimer", `scheduleTimer missing ${key}`);
          }
        }
        await write("scheduleTimer", () => {
          stage.scheduled.push(timer);
        });
        return { generation: 1 };
      },
      async cancelTimer(key: string) {
        await write("cancelTimer", () => {
          stage.cancelled.push(key);
        });
      },
      async markTimerFired(key: string) {
        await write("markTimerFired", () => {
          stage.fired.push(key);
        });
      },
      async deadLetter(consumer: string, goalSeq: number, detector: string) {
        await write("deadLetter", () => {
          stage.deadLetters.push({ goal_id: goalId, consumer, seq: goalSeq, detector });
        });
      },
    };
    return {
      port: tx,
      stage,
      commit() {
        open = false;
        state.events.push(...stage.events);
        seq = stagedSeq;
        state.projections.push(...stage.projections);
        state.taskProjections.push(...stage.taskProjections);
        state.commands.push(...stage.commands);
        state.scheduled.push(...stage.scheduled);
        state.cancelled.push(...stage.cancelled);
        state.fired.push(...stage.fired);
        state.deadLetters.push(...stage.deadLetters);
        const cursor = stage.cursors[stage.cursors.length - 1];
        if (cursor !== undefined) state.cursor = cursor;
      },
      rollback() {
        open = false;
        for (const key of stage.keys) byKey.delete(key);
      },
    };
  };

  const inTx = (
    label: "goal" | "emergency",
    goal: string,
    lease: { holder: string; epoch: number },
    run: (tx: unknown) => unknown,
    signal?: AbortSignal,
  ): unknown => {
    const held = leases.get(goal);
    if (goal === goalId && held !== undefined && held !== lease.epoch) {
      return Promise.reject(coded("LeaseLost", `LeaseLost epoch ${String(lease.epoch)}`));
    }
    const tx = makeTx(label);
    let outcome: unknown;
    try {
      outcome = run(tx.port);
    } catch (error) {
      tx.rollback();
      return Promise.reject(error);
    }
    const finish = async (value: unknown) => {
      if (signal?.aborted === true) {
        tx.rollback();
        throw coded("Aborted", "Aborted");
      }
      if (options.beforeCommit !== undefined) await Promise.resolve(options.beforeCommit());
      if (options.leaseWritableAtCommit?.() === false) {
        tx.rollback();
        throw coded("LeaseLost", "LeaseLost");
      }
      if (signal?.aborted === true) {
        tx.rollback();
        throw coded("Aborted", "Aborted");
      }
      tx.commit();
      return value;
    };
    if (isThenable(outcome)) {
      return Promise.resolve(outcome).then(
        (value) => finish(value),
        (error: unknown) => {
          tx.rollback();
          throw error;
        },
      );
    }
  return finish(outcome);
  };

  const store = {
    state,
    calls,
    /** Writes that reached a transaction after it had committed. */
    violations: calls.afterCommit,
    async start() {},
    async dispose() {},
    async acquireLease(goal: string, holder: string, _ttlMs?: number) {
      calls.leases.push({ op: "acquire", goal, holder });
      // Held by another host: only takeOverForKill can move it.
      if ((options.leaseHeldBy?.[goal] ?? holder) !== holder) return null;
      const epoch = (leases.get(goal) ?? 0) + 1;
      leases.set(goal, epoch);
      return { epoch };
    },
    async renewLease(goal: string, holder: string, epoch: number) {
      calls.leases.push({ op: "renew", goal, holder, epoch });
      return leases.get(goal) === epoch && (options.leaseHeldBy?.[goal] ?? holder) === holder;
    },
    async releaseLease(goal: string, _holder: string, epoch: number) {
      if (leases.get(goal) !== epoch) return false;
      leases.delete(goal);
      return true;
    },
    async revokeLease(goal: string, _holder: string, epoch: number) {
      if (leases.get(goal) !== epoch) throw coded("LeaseLost");
      leases.set(goal, epoch + 1);
      return { epoch: epoch + 1 };
    },
    /** Strictly exclusive: rows with `goal_seq > afterSeq`, at most `limit` (never more than 500). */
    async readEvents(goal: string, afterSeq = 0, limit = 500) {
      calls.readEvents.push({ goalId: goal, afterSeq, limit });
      if (options.readEventsError !== undefined) {
        await microtask();
        throw coded(options.readEventsError.code);
      }
      return state.events.filter((event) => event.goal_seq > afterSeq).slice(0, Math.min(limit, 500));
    },
    async readSnapshot(goal: string) {
      return { goal_id: goal, events: [], head: { last_seq: seq, last_hash: "a".repeat(64) } };
    },
    async getGoal(id?: string) {
      const resolved = typeof id === "string" && id.length > 0 ? id : goalId;
      return goalRow(resolved);
    },
    async getTask(taskId: string) {
      return (options.tasks ?? []).find((task) => task["task_id"] === taskId) ?? null;
    },
    async getCommand(outboxId: string) {
      return { outbox_id: outboxId, kind: "start_worker", task_id: "t_01ARZ3NDEKTSV4RRFFQ69G5FAV", state: "running", spawn_intent_at: null };
    },
    withGoalTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: AbortSignal) {
      calls.withGoalTx.push({ goalId: goal, lease: { holder: lease.holder, epoch: lease.epoch } });
      if (signal?.aborted === true) return Promise.reject(coded("Aborted", "Aborted"));
      return serializeTx(goal, () => {
        const delay = options.goalLockDelay;
        if (delay !== undefined && calls.withGoalTx.length === delay.nth) {
          return new Promise<unknown>((resolve, reject) => {
            setTimeout(() => {
              void Promise.resolve(inTx("goal", goal, lease, run, signal)).then(resolve, reject);
            }, delay.holdMs);
          });
        }
        return inTx("goal", goal, lease, run, signal);
      });
    },
    withEmergencyTx(
      goal: string,
      lease: { holder: string; epoch: number },
      run: (tx: unknown) => unknown,
      signal?: AbortSignal,
    ) {
      calls.withEmergencyTx.push({ goalId: goal, lease: { holder: lease.holder, epoch: lease.epoch } });
      return serializeTx(goal, () => inTx("emergency", goal, lease, run, signal));
    },
    async noteDelivery(_goal?: string, _lease?: unknown, _consumer?: string, _seq?: number, signal?: AbortSignal) {
      if (signal?.aborted === true) throw coded("Aborted", "Aborted");
      await inject("noteDelivery");
      if (options.onNoteDelivery !== undefined) await Promise.resolve(options.onNoteDelivery());
      if (signal?.aborted === true) throw coded("Aborted", "Aborted");
      if (options.beforeNoteDeliveryCommit !== undefined) await Promise.resolve(options.beforeNoteDeliveryCommit());
      if (options.beforeCommit !== undefined) await Promise.resolve(options.beforeCommit());
      if (options.leaseWritableAtCommit?.() === false) throw coded("LeaseLost", "LeaseLost");
      if (signal?.aborted === true) throw coded("Aborted", "Aborted");
      // R24-05: real C2 noteDelivery — once the cursor passed the seq the count no longer grows
      // (consumed: true); otherwise it increments in its own fenced commit (C2-GUARD-01).
      if (options.rowLock === true) {
        const seqNum = typeof _seq === "number" ? _seq : 0;
        const key = `${String(_goal)}:${String(seqNum)}`;
        const prior = deliveryBySeq.get(key) ?? 0;
        if (state.cursor >= seqNum) {
          calls.noteDelivery.push(prior);
          return { count: prior, consumed: true };
        }
        const count = prior + 1;
        deliveryBySeq.set(key, count);
        calls.noteDelivery.push(count);
        return { count, consumed: false };
      }
      const counts = options.deliveryCounts ?? [1];
      const count = counts[Math.min(calls.noteDelivery.length, counts.length - 1)] ?? 1;
      calls.noteDelivery.push(count);
      return { count, consumed: false };
    },
    async countRecentEvents() {
      const count = options.recentEvents ?? 0;
      calls.countRecentEvents.push(count);
      return { count };
    },
    async claimCommands(input: { kinds: readonly string[]; limit: number }) {
      calls.claimCommands.push({ kinds: input.kinds, limit: input.limit });
      return claims.shift() ?? [];
    },
    async completeCommand(outboxId: string, token: string, drafts: readonly unknown[]) {
      calls.complete.push({ outboxId, token, drafts });
      await inject("completeCommand");
      return { ok: true };
    },
    async failCommand(outboxId: string, token: string, failure: unknown) {
      calls.fail.push({ outboxId, token, failure });
      await inject("failCommand");
      return { ok: true, state: "dead" };
    },
    // Declared with default parameters, as a store written against the frozen port may be: a
    // caller that inspects `fn.length` sees 0 here and must still be routed to this method.
    async assertCommandLive(outboxId = "", token = "", opts?: { lock?: boolean }) {
      calls.live.push({ outboxId, token, opts: opts ?? null });
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false, ...(options.live ?? {}) };
    },
    async beginSpawn(outboxId = "", token = "") {
      calls.spawns.push({ outboxId, token });
      return { ok: true };
    },
    async appendCommandEvents(outboxId = "", token = "", drafts: readonly unknown[] = []) {
      calls.appends.push({ outboxId, token, drafts });
      return drafts;
    },
    subscribe() {
      return () => undefined;
    },
    async recordHeartbeat() {},
    // The listing ports return synchronously unless `asyncLists` is set: then they answer on a
    // later turn of the event loop, like the frozen C2 port.
    listGoalsToAdvance() {
      calls.listGoals.push(1);
      if (options.asyncLists) return macrotask().then(() => [...state.goalsToAdvance]);
      return [...state.goalsToAdvance];
    },
    listKillPending() {
      calls.listKills.push(1);
      if (options.asyncLists) return macrotask().then(() => [...state.killPending]);
      return [...state.killPending];
    },
    listIncompleteKills() {
      calls.listIncomplete.push(1);
      if (options.asyncLists) return macrotask().then(() => [...state.incompleteKills]);
      return [...state.incompleteKills];
    },
    /** C2-LEASE-03: waits for the Goal row lock, raises the epoch and gives the lease to the taker. */
    async takeOverForKill(goal: string, killId: string, taker: string) {
      calls.takeOvers.push({ goalId: goal, killId, taker });
      if (options.asyncLists) await macrotask();
      const epoch = options.takeoverEpoch ?? (leases.get(goal) ?? 0) + 1;
      leases.set(goal, epoch);
      delete options.leaseHeldBy?.[goal];
      return { epoch };
    },
    async resumeKill(killId: string) {
      calls.resumed.push(killId);
      if (options.asyncLists) await macrotask();
    },
    /** Test helper: another writer commits these rows right now (outside any open transaction). */
    commitEvents(rows: R7Event[]) {
      for (const row of rows) {
        state.events.push(row);
        if (typeof row.idem_key === "string") byKey.set(row.idem_key, row);
      }
      seq = state.events.reduce((max, row) => Math.max(max, row.goal_seq), 0);
    },
    /** Test helper: the epoch a holder currently holds for the Goal. */
    leaseOf(goal: string) {
      return leases.get(goal);
    },
  };
  return store;
}

export type R7Store = ReturnType<typeof r7Store>;

/** Advance helper: the store as `wireLiveHost` sees it (an object, not a tuple). */
export const storePort = (store: R7Store): Record<string, unknown> => store;
