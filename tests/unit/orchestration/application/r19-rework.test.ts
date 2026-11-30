// R19: dual-Codex REWORK regressions R19-01..R19-05.
// Frozen C2 shapes only: listKillPending() → goal_id[], listIncompleteKills() →
// [{kill_id, registered_at, pending_goal_ids}], noteDelivery → {count, consumed},
// completeCommand / failCommand → {ok, …} | {ok: false, reason: "stale_claim"}.
import { formalAllowedTools, formalDetectRunaway, flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { afterEach, expect, it, vi } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { GOAL, KILL, OUTBOX, OUTBOX_B, OUTBOX_C, TASK } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event, type R7Store } from "./r7-store.js";

/** Two further command ids, contract-shaped like those of r7-ids (which stops at OUTBOX_C). */
const OUTBOX_D = "o_01ARZ3NDEKTSV4RRFFQ69G5FDV";
const OUTBOX_E = "o_01ARZ3NDEKTSV4RRFFQ69G5FEV";

const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => {
  unhandled.push(reason);
});

afterEach(async () => {
  vi.useRealTimers();
  await flushTicks(8);
  expect(unhandled, "no unhandled promise rejection").toEqual([]);
});

const event = (goalSeq: number, type: string, payload: Record<string, unknown> = {}): R7Event => ({
  goal_seq: goalSeq,
  type,
  id: r7EventId(goalSeq),
  causation_id: goalSeq === 1 ? null : r7EventId(goalSeq - 1),
  payload,
});

const LOOPY_LIMITS = {
  turn_timeout_ms: 5_000,
  turn_token_reserve: 60_000,
  guard_delivery_max: 10_000,
  guard_causation_depth_max: 10_000,
  guard_events_per_minute_max: 10_000,
};

const RECEIVED = event(1, "goal.received", {
  objective: "fix the off-by-one",
  budget: { max_tokens: 100_000, max_agent_turns: 4, max_worker_runs: 2, max_wall_clock_s: 600 },
  limits_snapshot: LOOPY_LIMITS,
});

/** A kill of `killId` at `goalSeq`, caused by the event before it. */
const operatorKill = (goalSeq: number, killId: string): R7Event => event(goalSeq, "operator.kill", { scope: "goal", kill_id: killId });

/** C3 double whose kill exit emits a C1-valid goal.stopped and the kill-keyed stop command. */
function killDomain() {
  return {
    rehydrate(seen: R7Event[]) {
      const killed = seen.some((row) => row.type === "operator.kill" || row.type === "goal.stopped");
      return killed ? { phase: "stopped", terminal: true, stop_reason: "kill_switch" } : { phase: "working" };
    },
    step(state: unknown, seen: R7Event) {
      if (seen.type === "operator.kill") {
        return {
          state: { phase: "stopped", terminal: true, stop_reason: "kill_switch" },
          effects: [
            {
              effect: "emit",
              type: "goal.stopped",
              draft: { reason: "kill_switch", summary: "kill_switch: operator kill", side_effects: [] },
            },
            {
              effect: "enqueue",
              kind: "stop_worker",
              task_id: TASK,
              idem_key: `stop_worker:${TASK}:kill`,
              payload: { task_id: TASK, reason: "kill", grace_ms: 2000 },
            },
          ],
        };
      }
      return { state, effects: [] };
    },
    projection(state: unknown) {
      const row = typeof state === "object" && state !== null ? (state as { phase?: string; stop_reason?: string }) : {};
      if (row.phase === "stopped") return { state: "stopped", stop_reason: row.stop_reason ?? "kill_switch", needs_turn: false };
      return { state: "working", needs_turn: false };
    },
    detectRunaway: formalDetectRunaway,
    allowedTools: formalAllowedTools,
    emergencyStop() {
      return [];
    },
  };
}

function livePorts(
  store: unknown,
  machine: { rehydrate: unknown; step: unknown; projection: unknown; emergencyStop: unknown },
  holder: string,
  extra: Record<string, unknown> = {},
) {
  return importAllOrFail("src/orchestration/application/live-host-ports.ts", ["buildLiveHostPorts"]).then(({ buildLiveHostPorts }) =>
    buildLiveHostPorts(
      {
        store,
        executors: wireTestRegistry(),
        faults: { hit() {}, async pause() {} },
        machine,
        policy: { check() { return { allow: true }; } },
        runtime: { async runTurn() { return {}; } },
        contextBuilder: { build() { return { prompt_version: "p19", system: "s", user: "u" }; } },
        holder,
        timeScale: 1,
        ...extra,
      },
      { wake: () => undefined, unsubs: [] },
    ),
  );
}

/** Poll until `predicate` holds or `ms` elapsed; the answer says which. */
async function until(predicate: () => boolean, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (predicate()) return true;
    if (Date.now() >= deadline) return false;
    await flushTicks(1);
  }
}

/**
 * One r7Store per Goal behind the frozen port, routed by `goal_id`: each double answers for its own
 * Goal only. `stalled` names the Goals whose stream and row reads never answer.
 */
function goalStores(goals: Record<string, R7Store>, stalled: readonly string[] = []) {
  const of = (goalId: string): R7Store => goals[goalId] ?? goals[GOAL]!;
  const never = <T>(): Promise<T> => new Promise<T>(() => undefined);
  const isStalled = (goalId: string): boolean => stalled.includes(goalId);
  return {
    goals,
    readEvents(goalId: string, afterSeq: number, limit: number): Promise<R7Event[]> {
      if (isStalled(goalId)) return never<R7Event[]>();
      return of(goalId).readEvents(GOAL, afterSeq, limit);
    },
    getGoal(goalId?: string): Promise<Record<string, unknown>> {
      const id = typeof goalId === "string" && goalId.length > 0 ? goalId : GOAL;
      if (isStalled(id)) return never<Record<string, unknown>>();
      return of(id).getGoal(GOAL);
    },
    acquireLease(goalId: string, holder: string, ttlMs?: number) {
      return of(goalId).acquireLease(GOAL, holder, ttlMs);
    },
    renewLease(goalId: string, holder: string, epoch: number) {
      return of(goalId).renewLease(GOAL, holder, epoch);
    },
    releaseLease(goalId: string, holder: string, epoch: number) {
      return of(goalId).releaseLease(GOAL, holder, epoch);
    },
    takeOverForKill(goalId: string, killId: string, taker: string) {
      return of(goalId).takeOverForKill(GOAL, killId, taker);
    },
    withGoalTx(goalId: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: AbortSignal) {
      return of(goalId).withGoalTx(GOAL, lease, run, signal);
    },
    withEmergencyTx(goalId: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: AbortSignal) {
      return of(goalId).withEmergencyTx(GOAL, lease, run, signal);
    },
    noteDelivery(goalId: string, lease: unknown, consumer: string, seq: number, signal?: AbortSignal) {
      return of(goalId).noteDelivery(GOAL, lease, consumer, seq, signal);
    },
    countRecentEvents(goalId: string, _windowS: number, _filter: { exclude_types: string[] }) {
      // The double counts its own Goal's events and takes no arguments.
      return of(goalId).countRecentEvents();
    },
  };
}

const GOAL_B = "g_01ARZ3NDEKTSV4RRFFQ69G5FBV";
const KILL_B = "kill-bbbbbbbbbbbbbbbbbbbbbbbbbbbb";

/** Two killed Goals behind the frozen `goal_id[]` list; Goal A (listed first) never answers a read. */
function stalledAndReady() {
  const storeA = r7Store({
    events: [RECEIVED, operatorKill(2, KILL)],
    cursor: 0,
    goal: { kill_requested: true },
  });
  const storeB = r7Store({
    events: [RECEIVED, operatorKill(2, KILL_B)],
    cursor: 0,
    goal: { kill_requested: true },
    takeoverEpoch: 2,
  });
  const routed = goalStores({ [GOAL]: storeA, [GOAL_B]: storeB }, [GOAL]);
  let readsOfA = 0;
  return {
    storeA,
    storeB,
    readsOfA: (): number => readsOfA,
    store: {
      ...routed,
      readEvents(goalId: string, afterSeq: number, limit: number) {
        if (goalId === GOAL) readsOfA += 1;
        return routed.readEvents(goalId, afterSeq, limit);
      },
      // Frozen C2 shape: goal_id[], the stalled Goal listed first.
      listKillPending: () => [GOAL, GOAL_B],
      listIncompleteKills: () => [],
    },
  };
}

const bStopped = (storeB: R7Store): boolean => storeB.state.events.some((row) => row.type === "goal.stopped");

// R19-01: the frozen listKillPending() answers goal_id[] — no kill id, no lease holder. Each Goal's
// kill id and lease holder are read on that Goal's own track, bounded, inside the per-Goal kill
// scheduling: a Goal whose reads never answer cannot keep an unrelated Goal's kill from being taken
// over and advanced (C4-SCH-05, C4-KILL-03).
it("R19-01 a stalled read on Goal A never delays Goal B's kill", async () => {
  const { pollKillSlot } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["pollKillSlot"]);
  const { store, storeB } = stalledAndReady();
  const ports = await livePorts(store, killDomain(), "host-r19");
  void pollKillSlot(ports);
  const stopped = await until(() => bStopped(storeB), 1_500);
  expect(stopped, "Goal B's kill must complete while Goal A's read is still stalled").toBe(true);
  expect(storeB.calls.takeOvers).toEqual([{ goalId: GOAL, killId: KILL_B, taker: "host-r19" }]);
  expect(storeB.state.cursor).toBeGreaterThanOrEqual(2);
}, 4_000);

// R19-01b: the per-Goal read is bounded. A scan settles although one Goal never answers, and a later
// scan asks that Goal again instead of every scan piling up behind its first read.
it("R19-01b a scan stays bounded and a later scan retries the stalled Goal", async () => {
  const { pollKillSlot } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["pollKillSlot"]);
  const world = stalledAndReady();
  const ports = await livePorts(world.store, killDomain(), "host-r19");
  let settled = false;
  void pollKillSlot(ports).then(() => {
    settled = true;
  });
  const firstSettled = await until(() => settled, 1_500);
  expect(firstSettled, "the scan must settle although Goal A never answers").toBe(true);
  expect(bStopped(world.storeB)).toBe(true);
  expect(world.readsOfA(), "one read of Goal A per scan, not one behind the other").toBe(1);
  void pollKillSlot(ports);
  const retried = await until(() => world.readsOfA() >= 2, 1_500);
  expect(retried, "a later scan must ask Goal A again").toBe(true);
  expect(world.readsOfA()).toBe(2);
}, 5_000);

// R19-02a: an old renewal receipt of epoch 1 arrives after a kill takeover moved the Goal to epoch 2
// and SIGTERM closed the write gate. The receipt answers for (Goal, epoch 1) and nothing else: it
// must neither cover the held epoch with the old one nor delete the newer one, and epoch 2 — the
// lease this host still holds in the store — is what gets returned (C4-SHUT-01, C2-LEASE-04).
it("R19-02a a late renewal receipt of a superseded epoch never orphans the newer epoch at shutdown", async () => {
  const base = r7Store({
    events: [RECEIVED, operatorKill(2, KILL)],
    cursor: 0,
    goal: { kill_requested: true },
  });
  const released: number[] = [];
  let answer: (renewed: boolean) => void = () => undefined;
  const store = {
    ...base,
    renewLease() {
      // The receipt of the epoch this host holds is still on the wire.
      return new Promise<boolean>((resolve) => {
        answer = resolve;
      });
    },
    async releaseLease(goal: string, holder: string, epoch: number) {
      released.push(epoch);
      return base.releaseLease(goal, holder, epoch);
    },
  };
  const ports = await livePorts(store, killDomain(), "host-r19");
  ports.renewLease(GOAL);
  await flushTicks(6);
  expect(ports.heldLeaseEpoch(GOAL)).toBe(1);
  ports.renewLease(GOAL);
  await flushTicks(6);
  // The kill takes the Goal over while that renewal is unanswered: epoch 2 is what this host holds.
  await ports.takeOverForKill(GOAL, KILL, "host-r19");
  expect(ports.heldLeaseEpoch(GOAL)).toBe(2);
  expect(base.leaseOf(GOAL)).toBe(2);
  // SIGTERM closes the write gate; only then does the old, successful renewal receipt arrive.
  ports.stopClaiming();
  answer(true);
  await flushTicks(12);
  await ports.waitTransactions();
  await ports.releaseLeases();
  expect(ports.heldLeaseEpoch(GOAL)).toBeUndefined();
  expect(base.leaseOf(GOAL), "the newer epoch must be returned: the stale receipt may not orphan it").toBeUndefined();
  expect(released, "exactly the epoch this host still held is returned, once").toEqual([2]);
});

/** The kill slot with a takeover whose receipt the store has not sent yet, and its live host. */
async function takeoverInFlight(
  takeOver: (base: R7Store, goal: string, killId: string, taker: string) => Promise<{ epoch: number }>,
) {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  const base = r7Store({
    events: [RECEIVED, operatorKill(2, KILL)],
    cursor: 0,
    goal: { kill_requested: true },
    takeoverEpoch: 11,
  });
  const store = {
    ...base,
    acquireLease: async () => null,
    takeOverForKill: (goal: string, killId: string, taker: string) => takeOver(base, goal, killId, taker),
  };
  const ports = await livePorts(store, killDomain(), "host-r19");
  const host = createOrchestrationHost(ports);
  void ports.advance(GOAL, undefined, KILL);
  await flushTicks(8);
  return { base, host };
}

// R19-02b: the takeover commits, but its receipt reaches this host after the 5 s drain cap. The
// store has already given this host an epoch nobody has recorded yet: shutdown must not answer while
// that receipt is outstanding, and it is clean only once the late epoch is confirmed returned.
it("R19-02b a takeover receipt crossing the 5 s drain cap is still waited for and returned before a clean exit", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  let commit: () => void = () => undefined;
  const committed = new Promise<void>((resolve) => {
    commit = resolve;
  });
  const { base, host } = await takeoverInFlight(async (store, goal, killId, taker) => {
    await committed;
    return store.takeOverForKill(goal, killId, taker);
  });
  let exitCode: number | undefined;
  const shutdown = host.shutdown().then((result: { exitCode: number }) => {
    exitCode = result.exitCode;
    return result;
  });
  await vi.advanceTimersByTimeAsync(5_000);
  await flushTicks(6);
  expect(exitCode, "shutdown must not answer while the store may already hold an epoch for this host").toBeUndefined();
  // The receipt of the committed takeover arrives after the cap.
  commit();
  await vi.advanceTimersByTimeAsync(100);
  await flushTicks(12);
  await expect(shutdown).resolves.toMatchObject({ exitCode: 0 });
  expect(base.leaseOf(GOAL), "the late epoch is returned before the process may exit 0").toBeUndefined();
}, 10_000);

// R19-02c: the receipt never arrives. Whether the store granted the epoch is unknown, so its release
// cannot be confirmed and the exit is not 0 (C4-SHUT-01).
it("R19-02c a takeover receipt that never arrives is an unconfirmed lease release, not a clean exit", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const { host } = await takeoverInFlight(() => new Promise<{ epoch: number }>(() => undefined));
  const shutdown = host.shutdown();
  await vi.advanceTimersByTimeAsync(7_000);
  await flushTicks(12);
  await expect(shutdown, "an epoch the store may have granted is unconfirmed until its receipt is settled").resolves.toMatchObject({ exitCode: 1 });
}, 10_000);

// R19-02d: the resume scan listed the incomplete kills before SIGTERM; the listing answers after the
// shutdown gate closed. No resumeKill write may start from it.
it("R19-02d a kill listing that answers after the shutdown gate closed writes no resume", async () => {
  const { resumeIncomplete } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["resumeIncomplete"]);
  const base = r7Store({ events: [RECEIVED], cursor: 0 });
  let answer: (rows: unknown[]) => void = () => undefined;
  const store = {
    ...base,
    listIncompleteKills: () =>
      new Promise<unknown[]>((resolve) => {
        answer = resolve;
      }),
  };
  const ports = await livePorts(store, killDomain(), "host-r19");
  const scanning = resumeIncomplete(ports, Date.parse("2026-11-28T12:00:05.000Z"));
  ports.stopClaiming();
  answer([{ kill_id: KILL, registered_at: "2026-11-28T12:00:00.000Z" }]);
  await scanning;
  expect(base.calls.resumed, "no resumeKill write may start after the shutdown gate closed").toEqual([]);
});

// R19-02e: the shutdown decision reads the drain outcome. A drain that ran out of time is a clean
// exit only when no lease operation of this host is still outstanding.
it("R19-02e a timed-out drain is a clean exit only when no lease operation is left outstanding", async () => {
  vi.useFakeTimers();
  const { beginShutdown } = await importAllOrFail("src/orchestration/application/shutdown.ts", ["beginShutdown"]);
  const shutdownWith = (unresolvedLeaseOperations: () => number): Promise<number> =>
    beginShutdown({
      runningCommands: [],
      stopClaiming() {},
      abortTurns() {},
      async pause() {},
      // The drain never answers: its cap, not the port, ends it.
      waitTransactions: () => new Promise<"done">(() => undefined),
      releaseLeases() {},
      unresolvedLeaseOperations,
    }).then((result: { exitCode: number }) => result.exitCode);
  const orphaned = shutdownWith(() => 1);
  const clean = shutdownWith(() => 0);
  await vi.advanceTimersByTimeAsync(5_100);
  await expect(clean, "a drain that ran out of time with nothing outstanding is still a clean exit").resolves.toBe(0);
  await expect(orphaned, "an outstanding lease operation is not a clean exit").resolves.toBe(1);
});

// R19-02f: the kill slot reads the held epoch, awaits (with the frozen list shape it always does,
// to resolve the Goal's row), and then names that epoch to `advance`. When the lease is lost in
// that window the epoch is dead: it is no lease of this host and must not re-enter `held`, where
// it would be renewed and later "returned" as if this host still held it.
it("R19-02f an epoch this host already lost is never recorded again by a slow kill-slot caller", async () => {
  const base = r7Store({
    events: [RECEIVED, operatorKill(2, KILL)],
    cursor: 0,
    goal: { kill_requested: true },
  });
  let leaseAvailable = true;
  const store = {
    ...base,
    // Once another host took the lease, neither renewing nor acquiring gets it back, and the kill
    // gives no right to take it over.
    acquireLease: (goal: string, holder: string, ttl?: number) =>
      (leaseAvailable ? base.acquireLease(goal, holder, ttl) : Promise.resolve(null)),
    renewLease: async () => false,
    takeOverForKill: async () => {
      throw coded("LeaseLost");
    },
  };
  const ports = await livePorts(store, killDomain(), "host-r19");
  ports.renewLease(GOAL);
  await flushTicks(6);
  expect(ports.heldLeaseEpoch(GOAL)).toBe(1);
  leaseAvailable = false;
  ports.renewLease(GOAL);
  await flushTicks(6);
  expect(ports.heldLeaseEpoch(GOAL)).toBeUndefined();
  // The caller that read epoch 1 before the loss names it after.
  await ports.advance(GOAL, 1, KILL);
  await flushTicks(12);
  expect(ports.heldLeaseEpoch(GOAL), "a lost epoch is no lease of this host and must not re-enter held").toBeUndefined();
  await expect(ports.releaseLeases(), "nothing of a lost epoch is left to return").resolves.toBeUndefined();
});

// R19-03a: the frozen noteDelivery receipt carries `consumed` (C2-GUARD-01): once the consumer's
// cursor passed the goal_seq the delivery is not a new one. The advance adapter must hand it on.
it("R19-03a the advance adapter preserves the frozen noteDelivery receipt, including consumed", async () => {
  const { createFrozenAdvanceStore } = await importAllOrFail("src/orchestration/application/frozen-store-bridge.ts", ["createFrozenAdvanceStore"]);
  const base = r7Store({ events: [RECEIVED], cursor: 17 });
  const lease = await base.acquireLease(GOAL, "host-r19");
  if (lease === null) throw new Error("the double granted no lease");
  const store = {
    ...base,
    async noteDelivery(goal: string, held: unknown, consumer: string, seq: number, signal?: AbortSignal) {
      // C2-GUARD-01: no longer incremented once the consumer's cursor has passed the goal_seq.
      return { ...(await base.noteDelivery(goal, held, consumer, seq, signal)), consumed: base.state.cursor >= seq };
    },
  };
  const adapter = createFrozenAdvanceStore(store, { holder: "host-r19", epoch: lease.epoch });
  await expect(adapter.noteDelivery(GOAL, 17), "a delivery the cursor already passed is reported as consumed").resolves.toEqual({ count: 1, consumed: true });
  await expect(adapter.noteDelivery(GOAL, 18), "a delivery beyond the cursor is a new one").resolves.toEqual({ count: 1 });
});

/** An advance store double without `consumed` and without a locked cursor read: only the test moves the cursor. */
function staleBatchStore(noteDelivery: (seq: number) => { count: number; consumed?: boolean }, lockedCursor: number | undefined) {
  const events = [RECEIVED, event(2, "worker.output", { task_id: TASK })];
  const stepped: number[] = [];
  const writes: string[] = [];
  return {
    stepped,
    writes,
    readEvents(_goalId: string, fromSeq: number) {
      return events.filter((row) => row.goal_seq >= fromSeq);
    },
    noteDelivery(_goalId: string, seq: number) {
      return noteDelivery(seq);
    },
    withGoalTx(_goalId: string, run: (tx: Record<string, unknown>) => unknown) {
      return run({
        append: (draft: R7Event) => ({ ...draft, goal_seq: 3 }),
        ...(lockedCursor === undefined ? {} : { getCursor: () => lockedCursor }),
        writeProjection: () => {
          writes.push("projection");
        },
        writeCursor: (cursor: number) => {
          writes.push(`cursor:${String(cursor)}`);
        },
      });
    },
  };
}

const countingMachine = (stepped: number[]) => ({
  rehydrate: () => ({}),
  step(state: unknown, seen: R7Event) {
    stepped.push(seen.goal_seq);
    return { state, effects: [] };
  },
  project: () => ({}),
});

const STALE_HEAD = { goal_id: GOAL, cursor: 0, last_seq: 2, kill_requested: false };

// R19-03b: the normal slot and the kill slot of one host share an epoch and may both prepare a batch
// from the same pre-lock cursor. Under the Goal row lock the persisted cursor is read again: one that
// another advance already moved means the batch is stale, and it is re-read instead of re-stepping
// and re-committing its side effects (C2-TX-02 lets an equal cursor write through, so nothing else
// would stop it).
it("R19-03b a batch prepared from a cursor another advance already moved is re-read, never re-stepped", async () => {
  const { advanceGoal } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["advanceGoal"]);
  // No `consumed` on the receipt here: only the cursor read under the lock can tell.
  const store = staleBatchStore(() => ({ count: 1 }), 2);
  const outcome = await advanceGoal(STALE_HEAD, store as never, countingMachine(store.stepped));
  expect(store.stepped, "nothing of the stale batch may be stepped a second time").toEqual([]);
  expect(store.writes, "nothing of the stale batch may be committed").toEqual([]);
  expect(outcome).toMatchObject({ cursor: 0, stale: true });
});

// R19-03c: the store says the cursor already passed an event of the batch (`consumed: true`). That is
// the same stale batch, seen before the lock, and it is not stepped either.
it("R19-03c a delivery the store reports as consumed marks the batch stale: nothing is stepped", async () => {
  const { advanceGoal } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["advanceGoal"]);
  // No cursor read on this transaction: only the receipt can tell.
  const store = staleBatchStore((seq) => ({ count: 1, consumed: seq <= 2 }), undefined);
  const outcome = await advanceGoal(STALE_HEAD, store as never, countingMachine(store.stepped));
  expect(store.stepped, "a consumed delivery is not a delivery of a live batch").toEqual([]);
  expect(store.writes).toEqual([]);
  expect(outcome).toMatchObject({ cursor: 0, stale: true });
});

/** r7Store behind C2's Goal row lock: one transaction at a time per Goal, and C2-GUARD-01 receipts. */
function withGoalRowLock(base: R7Store) {
  let tail: Promise<void> = Promise.resolve();
  return {
    ...base,
    withGoalTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: AbortSignal) {
      const turn = tail.then(() => base.withGoalTx(goal, lease, run, signal));
      tail = turn.then(
        () => undefined,
        () => undefined,
      );
      return turn;
    },
    async noteDelivery(goal: string, held: unknown, consumer: string, seq: number, signal?: AbortSignal) {
      const noted = await base.noteDelivery(goal, held, consumer, seq, signal);
      return { ...noted, consumed: base.state.cursor >= seq };
    },
  };
}

// R19-03d: the normal slot (advanceGoal) and the kill slot (advance) of one host take the same epoch
// and prepare their first batch from the same cursor over the same 250 events. Whichever commits
// first moves the cursor; the other must re-read from there. Every original event is stepped exactly
// once and the kill's terminal event and command are written once (C4-SCH-02, C4-CHAOS-03).
it("R19-03d the normal slot and the kill slot sharing an epoch never step a committed range twice", async () => {
  const base = r7Store({
    events: [
      RECEIVED,
      event(2, "task.created", { task_id: TASK, role: "worker" }),
      event(3, "worker.started", { task_id: TASK, outbox_id: OUTBOX }),
      operatorKill(4, KILL),
      ...Array.from({ length: 246 }, (_, index) => event(index + 5, "worker.output", { task_id: TASK })),
    ],
    cursor: 0,
    strictDrafts: true,
    goal: { kill_requested: true },
  });
  const store = withGoalRowLock(base);
  const domain = killDomain();
  const stepped: number[] = [];
  const ports = await livePorts(store, {
    rehydrate: domain.rehydrate,
    projection: domain.projection,
    emergencyStop: domain.emergencyStop,
    step(state: unknown, seen: R7Event) {
      stepped.push(seen.goal_seq);
      return domain.step(state, seen);
    },
  }, "host-r19");
  // One epoch, held through the host, for both slots.
  ports.renewLease(GOAL);
  await flushTicks(6);
  const epoch = ports.heldLeaseEpoch(GOAL);
  expect(epoch).toBe(1);
  await Promise.all([ports.advanceGoal(GOAL), ports.advance(GOAL, epoch, KILL)]);
  await flushTicks(20);
  const originals = stepped.filter((seq) => seq <= 250);
  expect(originals.length, "each event of the overlapping range is stepped exactly once").toBe(250);
  expect(new Set(originals).size).toBe(250);
  expect(base.state.events.filter((row) => row.type === "goal.stopped")).toHaveLength(1);
  expect(base.state.events.filter((row) => row.type === "outbox.enqueued")).toHaveLength(1);
  const lastSeq = base.state.events.reduce((max, row) => Math.max(max, row.goal_seq), 0);
  expect(base.state.cursor).toBe(lastSeq);
  expect(base.violations).toEqual([]);
});

const coded = (code: string): Error => Object.assign(new Error(code), { code });

/** A `stop_worker` claim as C2 hands it out. */
const stopCommand = (outboxId: string, token: string) => ({
  goal_id: GOAL,
  goalId: GOAL,
  kind: "stop_worker",
  attempts: 1,
  outbox_id: outboxId,
  claim_token: token,
  task_id: TASK,
});

/**
 * A live host over the stop lane, with the real slot accounting of the live ports (R17-02a's
 * wiring): `maxWorkers: 2` reserves four stop slots, and a freed slot wakes the host.
 */
/** What the stop-lane cases drive on the host. */
interface StopLaneHost {
  doorbell(): void;
  tick(nowMs: number): unknown;
  closeClaims(): void;
}

/** What they read off the live ports: the real slot accounting. */
interface StopLanePorts {
  runningCount(lane: "normal" | "stop"): number;
}

async function stopLaneHost(store: unknown): Promise<{
  host: StopLaneHost;
  ports: StopLanePorts;
  executeCalls(): number;
  /** The stop slots held each time a stop command started: the lane as the claims really found it. */
  slotsAtExecute: number[];
}> {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  const { buildLiveHostPorts } = await importAllOrFail("src/orchestration/application/live-host-ports.ts", ["buildLiveHostPorts"]);
  let host: StopLaneHost | undefined;
  let executeCalls = 0;
  const slotsAtExecute: number[] = [];
  const ports = buildLiveHostPorts(
    {
      store,
      executors: {
        get(kind: string) {
          return {
            kind,
            hard_deadline_ms: 60_000,
            async execute() {
              executeCalls += 1;
              slotsAtExecute.push(ports.runningCount("stop"));
              return { kind: "dead", error: "stop failed", error_code: "executor_failed" };
            },
            async recover() {
              return { kind: "dead", error: "stop failed" };
            },
            async cleanup() {
              return { confirmed_gone: true };
            },
          };
        },
      },
      faults: { hit() {}, async pause() {} },
      machine: killDomain(),
      policy: { check() { return { allow: true }; } },
      runtime: { async runTurn() { return {}; } },
      contextBuilder: { build() { return { prompt_version: "p19", system: "s", user: "u" }; } },
      holder: "host-r19",
      maxWorkers: 2,
      timeScale: 1,
    },
    {
      wake: () => {
        host?.doorbell();
      },
      unsubs: [],
    },
  );
  host = createOrchestrationHost(ports) as StopLaneHost;
  return { host, ports: ports as unknown as StopLanePorts, executeCalls: () => executeCalls, slotsAtExecute };
}

/** r7Store claiming by kind, each `claimCommands` call shifting the next batch of stop commands. */
function stopBatches(base: R7Store, batches: ReturnType<typeof stopCommand>[][]) {
  return {
    claimCommands(input: { kinds: readonly string[]; limit: number }) {
      base.calls.claimCommands.push({ kinds: input.kinds, limit: input.limit });
      if (input.kinds.includes("stop_worker")) return Promise.resolve(batches.shift() ?? []);
      return Promise.resolve([]);
    },
  };
}

const flush = async (host: { doorbell(): void; tick(nowMs: number): unknown }): Promise<void> => {
  host.doorbell();
  host.tick(Date.now());
  await flushTicks(80);
};

// R19-04a: two stop settlements are deferred through a store outage. When the store answers again
// the first claim's write hangs: the second claim's write must still go through. Each claim recovers
// on its own; nothing of one claim waits in a queue behind another's write (C4-DSP-01/03).
it("R19-04a a hung stop settlement never blocks another stop settlement", async () => {
  const base = r7Store({ events: [RECEIVED], cursor: 0 });
  const calls = { slow: 0, quick: 0 };
  const settled: string[] = [];
  const store = {
    ...base,
    ...stopBatches(base, [[stopCommand(OUTBOX, "tok-slow"), stopCommand(OUTBOX_B, "tok-quick")]]),
    async failCommand(outboxId: string, token: string, failure: unknown) {
      if (token === "tok-slow") {
        calls.slow += 1;
        if (calls.slow <= 3) throw coded("StoreUnavailable");
        // The store answers the first claim's retry by never answering.
        return new Promise<never>(() => undefined);
      }
      calls.quick += 1;
      if (calls.quick <= 3) throw coded("StoreUnavailable");
      settled.push(token);
      return base.failCommand(outboxId, token, failure);
    },
  };
  const { host, ports } = await stopLaneHost(store);
  host.doorbell();
  await flushTicks(80);
  // Both settlements exhausted their immediate tries against the outage; both slots are still held.
  expect(calls).toEqual({ slow: 3, quick: 3 });
  expect(ports.runningCount("stop")).toBe(2);
  await flush(host);
  expect(calls.slow, "the hung write was attempted, not skipped").toBe(4);
  expect(settled, "the second stop settlement must not wait behind the first one's hung write").toContain("tok-quick");
  expect(ports.runningCount("stop"), "only the hung claim still holds its slot").toBe(1);
  host.closeClaims();
});

// R19-04b: every reserved stop slot is held by a claim whose settlement the store rejects with a
// frozen error, and the database has already reclaimed those claims. The re-check after the
// rejection converges on that state: the four execution slots recover at once, so the next kill's
// stop_worker is claimed (C4-KILL-01, C4-DSP-03).
it("R19-04b saturated stop slots rejected with frozen errors and reclaimed by the database recover for the next kill", async () => {
  const base = r7Store({ events: [RECEIVED], cursor: 0 });
  const reclaimed = new Set(["tok-1", "tok-2", "tok-3", "tok-4"]);
  const rejected: string[] = [];
  const store = {
    ...base,
    ...stopBatches(base, [
      [stopCommand(OUTBOX, "tok-1"), stopCommand(OUTBOX_B, "tok-2"), stopCommand(OUTBOX_C, "tok-3"), stopCommand(OUTBOX_D, "tok-4")],
      [stopCommand(OUTBOX_E, "tok-5")],
    ]),
    async failCommand(outboxId: string, token: string, failure: unknown) {
      if (reclaimed.has(token)) {
        rejected.push(token);
        // Frozen C2 rejections: two the recovery set of R18 did not cover, two it kept without converging.
        throw coded(token <= "tok-2" ? "IdempotencyConflict" : "InvalidEvent");
      }
      return base.failCommand(outboxId, token, failure);
    },
    async assertCommandLive(outboxId = "", token = "") {
      // The database no longer honours the four claims: they expired and were reclaimed elsewhere.
      if (reclaimed.has(token)) return { live: false, kill_requested: false, goal_terminal: false, stop_requested: false };
      return base.assertCommandLive(outboxId, token);
    },
  };
  const { host, ports, executeCalls, slotsAtExecute } = await stopLaneHost(store);
  host.doorbell();
  await flushTicks(80);
  expect(slotsAtExecute.slice(0, 4), "the four claims really saturate the reserved stop lane").toEqual([1, 2, 3, 4]);
  await flush(host);
  expect(slotsAtExecute, "the next kill's stop_worker starts only once a slot of the saturated lane recovered").toEqual([1, 2, 3, 4, 1]);
  expect(executeCalls()).toBe(5);
  expect(ports.runningCount("stop"), "the execution slot of a claim the database no longer honours recovers at once").toBe(0);
  expect([...rejected].sort(), "each refused settlement was written once: no futile re-submission").toEqual(["tok-1", "tok-2", "tok-3", "tok-4"]);
  expect(base.calls.fail.map((row) => row.token)).toEqual(["tok-5"]);
  host.closeClaims();
});

// R19-04c: what recovers is the execution slot only. The Goal scope is still held while the process
// is not confirmed gone, exactly as for a stale receipt (C4-DSP-08, C4-DSP-09).
it("R19-04c an expired claim frees only the execution slot; the Goal scope stays held until the process is confirmed gone", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  const command = { ...stopCommand(OUTBOX, "tok-expired"), payload: { task_id: TASK } };
  let claimed = false;
  const released: string[] = [];
  const disposed: unknown[] = [];
  const notes: string[] = [];
  const host = createOrchestrationHost({
    holder: "host-r19",
    claim: (lane: string) => {
      if (lane !== "stop" || claimed) return undefined;
      claimed = true;
      return command;
    },
    runningCount: () => 0,
    async execute(_command: unknown, ctx: { scope: { dispose(facts: unknown): unknown } }) {
      const scope = ctx.scope;
      const dispose = scope.dispose.bind(scope);
      scope.dispose = (facts: unknown) => {
        disposed.push(facts);
        return dispose(facts);
      };
      return { kind: "dead", error: "stop failed", error_code: "executor_failed" };
    },
    recover: () => Promise.resolve({ kind: "complete", drafts: [] }),
    // The process is not confirmed gone.
    cleanup: () => ({ confirmed_gone: false }),
    confirmGone: () => false,
    // The database no longer honours the claim.
    assertLive: async () => ({ live: false, kill_requested: false, goal_terminal: false, stop_requested: false }),
    failCommand: async () => {
      throw coded("IdempotencyConflict");
    },
    completeCommand: async () => ({ ok: true }),
    readGoalTerminal: () => "stopped",
    releaseClaim: (cmd: { claim_token?: string }) => {
      released.push(cmd.claim_token ?? "");
    },
    listGoalsToAdvance: () => [],
    writeHeartbeat() {},
    listKillPending: () => [],
    takeOverForKill() {},
    advance() {},
    listIncompleteKills() { return []; },
    resumeKill() {},
    onExecutorError: (line: string) => notes.push(line),
    scheduleTimer: () => () => {},
  } as never);
  host.doorbell();
  await flushTicks(40);
  expect(released, "the execution slot of the expired claim recovers at once").toEqual(["tok-expired"]);
  expect(disposed, "the Goal scope is held: its process is not confirmed gone (C4-DSP-08)").toEqual([]);
  expect(notes).toContain("command.stale_completion");
  host.closeClaims();
});

/** The host's timers, for the test to fire and to find still armed. */
function hostTimers() {
  const timers: Array<{ delay: number; fire: () => void; cancelled: boolean }> = [];
  return {
    timers,
    armed: (): number[] => timers.filter((timer) => !timer.cancelled).map((timer) => timer.delay),
    scheduleTimer(delayMs: number, fire: () => void) {
      const timer = { delay: delayMs, fire, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
  };
}

/** One `stop_worker` claim whose settlement the store refuses, on a host that gets no further doorbell or tick. */
async function refusedStopHost(refuse: () => Promise<unknown>) {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  const clocks = hostTimers();
  let claimed = false;
  let now = 1_000_000;
  const host = createOrchestrationHost({
    holder: "host-r19",
    claim: (lane: string) => {
      if (lane !== "stop" || claimed) return undefined;
      claimed = true;
      return { ...stopCommand(OUTBOX, "tok-own"), payload: { task_id: TASK } };
    },
    runningCount: () => 0,
    execute: async () => ({ kind: "dead", error: "stop failed", error_code: "executor_failed" }),
    recover: () => Promise.resolve({ kind: "complete", drafts: [] }),
    failCommand: () => refuse(),
    completeCommand: async () => ({ ok: true }),
    listGoalsToAdvance: () => [],
    writeHeartbeat() {},
    listKillPending: () => [],
    takeOverForKill() {},
    advance() {},
    listIncompleteKills() { return []; },
    resumeKill() {},
    onExecutorError: () => {},
    scheduleTimer: clocks.scheduleTimer,
    nowMs: () => now,
  } as never);
  return { host: host as StopLaneHost, clocks, setNow: (value: number) => { now = value; } };
}

// R19-04d: the recovery of a refused settlement is the claim's own timer. With no doorbell and no
// tick at all, the claim is retried by its timer, the timer backs off while the store keeps
// refusing, and nothing is left armed once a receipt ends the claim.
it("R19-04d a refused settlement retries on its own timer, backing off, with no doorbell or tick", async () => {
  let written = 0;
  const { host, clocks } = await refusedStopHost(async () => {
    written += 1;
    if (written <= 2) throw coded("InvalidEvent");
    return { ok: true, state: "dead" };
  });
  host.doorbell();
  await flushTicks(40);
  expect(written).toBe(1);
  expect(clocks.armed(), "one recovery timer, this claim's own").toEqual([200]);
  clocks.timers[0]?.fire();
  await flushTicks(40);
  expect(written).toBe(2);
  expect(clocks.armed(), "refused again: the claim's timer backs off").toEqual([400]);
  clocks.timers[1]?.fire();
  await flushTicks(40);
  expect(written).toBe(3);
  expect(clocks.armed(), "a receipt ended the claim: no timer is left").toEqual([]);
  host.closeClaims();
});

// R19-04e: the timer is bounded by the claim's own lease. A `stop_worker` claim lives its hard
// deadline (15 s) plus 30 s; past that the store no longer honours the claim, so the next write is
// answered `stale_claim` and no recovery timer outlives it.
it("R19-04e the recovery timer is bounded by the claim's own lease", async () => {
  let written = 0;
  const { host, clocks, setNow } = await refusedStopHost(async () => {
    written += 1;
    throw coded("InvalidEvent");
  });
  host.doorbell();
  await flushTicks(40);
  expect(clocks.armed()).toEqual([200]);
  setNow(1_000_000 + 15_000 + 30_000 + 1_000);
  clocks.timers[0]?.fire();
  await flushTicks(40);
  expect(written).toBe(2);
  expect(clocks.armed(), "no recovery timer outlives the lease of its claim").toEqual([]);
  host.closeClaims();
});

const DECISION = {
  kind: "decision",
  name: "dispatch",
  decision: { tool: "dispatch", args: { objective: "fix the off-by-one", scope_globs: ["src/**"] } },
  usage: { input_tokens: 3, output_tokens: 1 },
};

/** `goal.received` whose limits_snapshot fixes the given guard thresholds (C3-SM-05). */
const receivedWith = (limits: Record<string, unknown>): R7Event =>
  event(1, "goal.received", {
    objective: "fix the off-by-one",
    budget: { max_tokens: 100_000, max_agent_turns: 4, max_worker_runs: 2, max_wall_clock_s: 600 },
    limits_snapshot: { turn_timeout_ms: 5_000, turn_token_reserve: 60_000, ...limits },
  });

const T1 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const T2 = "turn_01ARZ3NDEKTSV4RRFFQ69G5FBV";

const turnStarted = (goalSeq: number, turnId: string, attempt: number, awaitingSeq: number): R7Event =>
  event(goalSeq, "agent.turn.started", {
    turn_id: turnId,
    phase: "dispatch",
    attempt,
    awaiting_seq: awaitingSeq,
    prompt_version: "p19",
    reserved_tokens: 1_000,
  });

/**
 * A C3 double for the live cases: the Goal always needs a dispatch turn, a step changes nothing,
 * and the machine itself produces no emergency events (the scheduler writes them).
 */
function dispatchDomain(runTurn: () => Promise<unknown>, awaitingSeq: number) {
  return {
    Goal: { rehydrate() { return { phase: "dispatch" }; } },
    step(state: unknown) { return { state, effects: [] }; },
    detectRunaway: formalDetectRunaway,
    allowedTools: formalAllowedTools,
    emergencyStop() { return []; },
    projection() {
      return { state: "dispatch", needs_turn: true, awaiting: { phase: "dispatch", attempt: 2, awaiting_seq: awaitingSeq } };
    },
    Policy: { check() { return { allow: true }; } },
    AgentRuntime: { runTurn },
    ContextBuilder: { build() { return { prompt_version: "p19", system: "s", user: "u" }; } },
  };
}

// R19-05a: the Goal projection row carries no limits at all. The one source of the causation-depth
// threshold is goal.received.payload.limits_snapshot (C3-SM-05). With a limit of 3, a decision whose
// cause chain is 4 deep is a system loop: it does not commit and the breach is raised (C4-GRD-02,
// C4-SCH-03c) — never widened to the default 32 because the row happens to omit the field.
it("R19-05a the causation-depth limit comes from goal.received, never from a default read off the Goal row", async () => {
  const { settleTurn } = await importAllOrFail("src/orchestration/application/turn.ts", ["settleTurn"]);
  const { frozenTurnTx, readEventsPaged } = await importAllOrFail("src/orchestration/application/frozen-store-bridge.ts", ["frozenTurnTx", "readEventsPaged"]);
  const { advanceView, openTurnOf } = await importAllOrFail("src/orchestration/application/advance-view.ts", ["advanceView", "openTurnOf"]);
  // goal.received ← turn.started ← decision ← the open turn: a decision caused by the open turn is 4 deep.
  const base = r7Store({
    events: [
      receivedWith({ guard_causation_depth_max: 3 }),
      turnStarted(2, T1, 1, 1),
      event(3, "agent.decision", { turn_id: T1, decision: DECISION.decision, usage: DECISION.usage }),
      turnStarted(4, T2, 2, 3),
    ],
    cursor: 4,
  });
  const lease = await base.acquireLease(GOAL, "host-r19");
  if (lease === null) throw new Error("the double granted no lease");
  const machine = {
    rehydrate(_seen: R7Event[]) { return { phase: "dispatch" }; },
    step(state: unknown, _seen: R7Event) { return { state, effects: [] }; },
    projection() { return { state: "dispatch", needs_turn: false }; },
  };
  const persisted = {
    async read(tx: { getCursor?: () => unknown; readGoal?: () => unknown }) {
      const cursorRaw = await Promise.resolve(tx.getCursor?.());
      const row = (await Promise.resolve(tx.readGoal?.())) ?? {};
      const events = await readEventsPaged(base, GOAL);
      const cursor = typeof cursorRaw === "number" ? cursorRaw : 0;
      return { cursor, row, events, open_turn_id: openTurnOf(events) };
    },
    async noteDeliveries() {},
    rehydrate: (events: R7Event[]) => machine.rehydrate(events),
    step: (state: unknown, seen: R7Event) => machine.step(state, seen),
    projection: machine.projection,
    view: (input: { projection: unknown; events: R7Event[]; row: Record<string, unknown>; cursor: number }) =>
      advanceView({
        goalId: GOAL,
        projection: input.projection,
        events: input.events,
        killRequested: input.row["kill_requested"] === true,
        cursor: input.cursor,
        lastSeq: input.events.reduce((max, row) => Math.max(max, row.goal_seq), 0),
        row: input.row,
      }),
  };
  const outcome = settleTurn({
    view: {
      goal_id: GOAL,
      kill_requested: false,
      terminal: false,
      open_turn_id: T2,
      operator_kill_written: false,
      stop_reason: "",
      phase: "dispatch",
      max_tokens: 100_000,
    },
    turnId: T2,
    result: DECISION,
    store: {
      withGoalTx(goalId: string, run: (tx: unknown) => unknown) {
        return base.withGoalTx(goalId, { holder: "host-r19", epoch: lease.epoch }, (tx: unknown) => run(frozenTurnTx(tx as never)), undefined);
      },
      log() {},
    },
    policy: { check() { return { allow: true }; } },
    persisted,
  });
  await expect(outcome, "a depth-4 decision under a snapshot limit of 3 is a system loop, not a commit").rejects.toMatchObject({
    code: "SystemLoop",
    detector: "causation_depth",
    observed: 4,
    threshold: 3,
  });
  expect(base.state.events.map((row) => row.type)).toEqual(["goal.received", "agent.turn.started", "agent.decision", "agent.turn.started"]);
  expect(base.state.cursor).toBe(4);
  expect(base.violations).toEqual([]);
});

// R19-05b: the same on the live host. The decision is not committed; the breach reaches the
// emergency stop, which dead-letters the poison event, records guard.escalated{stop} and stops the
// Goal with internal_error (C4-SCH-03c).
it("R19-05b a depth-4 effect under a snapshot limit of 3 does not commit and triggers the emergency stop", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const base = r7Store({
    events: [
      receivedWith({ guard_causation_depth_max: 3 }),
      turnStarted(2, T1, 1, 1),
      event(3, "agent.decision", { turn_id: T1, decision: DECISION.decision, usage: DECISION.usage }),
    ],
    cursor: 3,
    goalsToAdvance: [GOAL],
  });
  const wired = wireLiveHost({
    domain: {
      ...dispatchDomain(async () => DECISION, 3),
      EventStoreFactory: { create: () => base },
    },
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-r19",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.doorbell();
  await flushTicks(100);
  // Only the decision that was already in the stream: the turn's own depth-4 decision did not commit.
  expect(base.state.events.filter((row) => row.type === "agent.decision")).toHaveLength(1);
  expect(base.state.events.find((row) => row.type === "guard.escalated")?.payload).toMatchObject({
    level: "stop",
    detector: "causation_depth",
    observed: 4,
    threshold: 3,
  });
  expect(base.state.events.find((row) => row.type === "goal.stopped")?.payload).toMatchObject({ reason: "internal_error" });
  expect(base.state.deadLetters[0]).toMatchObject({ goal_id: GOAL, detector: "causation_depth" });
  expect(base.violations).toEqual([]);
  expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
});

// R19-05c: the turn's own backlog path hands its delivery scan a GoalHead. The limits_snapshot
// belongs under `head.limits`, where the scanner reads them (the contract shape); spread over the
// head's top level they are ignored and the guard defaults widen the Goal's own thresholds. With
// `guard_delivery_max: 1`, an event delivered twice is a breach on that path too.
it("R19-05c the turn's backlog scan reads the snapshot's guard_delivery_max through head.limits", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const base = r7Store({
    events: [
      receivedWith({ guard_delivery_max: 1 }),
      event(2, "task.created", { task_id: TASK, role: "worker" }),
      event(3, "worker.started", { task_id: TASK, outbox_id: OUTBOX }),
    ],
    cursor: 3,
    goalsToAdvance: [GOAL],
    // Every delivery is the second one: over the Goal's limit of 1, under the default of 5.
    deliveryCounts: [2],
  });
  const wired = wireLiveHost({
    domain: {
      ...dispatchDomain(async () => {
        // A worker output lands while the turn runs: it is the turn's backlog when the decision settles.
        base.commitEvents([{ ...event(5, "worker.output", { task_id: TASK }), causation_id: null }]);
        return DECISION;
      }, 3),
      EventStoreFactory: { create: () => base },
    },
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-r19",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.doorbell();
  await flushTicks(120);
  expect(
    base.state.events.filter((row) => row.type === "agent.decision"),
    "the decision must not commit over an over-delivery the Goal's own limit forbids",
  ).toHaveLength(0);
  expect(base.state.events.find((row) => row.type === "guard.escalated")?.payload).toMatchObject({
    level: "stop",
    detector: "delivery_count",
    observed: 2,
    threshold: 1,
  });
  expect(base.state.deadLetters[0]).toMatchObject({ goal_id: GOAL, seq: 5, detector: "delivery_count" });
  expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
});

// R19-H1 (A2, Important — a follow-up to R18-05's own start-up validation): the resume scan lists
// incomplete kills through `listIncompleteKills()`; the validation required `resumeKill` but not
// the port that feeds it, so a host could start with a resume path that is silently dead
// (C4-KILL-04). A store without it is refused like a store without the other kill ports.
it("R19-H1 a store without listIncompleteKills is refused at start-up, like the other kill ports", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const full = r7Store({ events: [RECEIVED], cursor: 0 });
  const { listIncompleteKills: _omitted, ...store } = full;
  const wired = wireLiveHost({
    domain: {
      ...dispatchDomain(async () => ({}), 3),
      EventStoreFactory: { create: () => store },
    },
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-r19",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, "a host whose resume path cannot list the incomplete kills must not start").toBe(false);
  if (wired.ok) return;
  expect(wired.detail).toBe("NotImplemented: EventStoreFactory");
});
