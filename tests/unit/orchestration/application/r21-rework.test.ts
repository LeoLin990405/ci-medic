// R21: dual-Codex REWORK regressions R21-01..R21-05.
// Frozen C2 shapes only (docs/changes/c2-event-store/specs/store-port.md): EmergencyTx exposes
// deadLetter / appendEvents / enqueueCommand / updateGoalProjection / advanceCursor and NOTHING
// else — no getCursor. GoalTx keeps getCursor. noteDelivery → {count, consumed}.
import { afterEach, expect, it, vi } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { GOAL, KILL, OUTBOX, TASK } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event, type R7Store } from "./r7-store.js";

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

const receivedWith = (limits: Record<string, unknown>): R7Event =>
  event(1, "goal.received", {
    objective: "fix the off-by-one",
    budget: { max_tokens: 100_000, max_agent_turns: 4, max_worker_runs: 2, max_wall_clock_s: 600 },
    limits_snapshot: { turn_timeout_ms: 5_000, turn_token_reserve: 60_000, ...limits },
  });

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
            { effect: "emit", type: "goal.stopped", draft: { reason: "kill_switch", summary: "kill_switch: operator kill", side_effects: [] } },
            { effect: "enqueue", kind: "stop_worker", task_id: TASK, idem_key: `stop_worker:${TASK}:kill`, payload: { task_id: TASK, reason: "kill", grace_ms: 2000 } },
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
        contextBuilder: { build() { return { prompt_version: "p21", system: "s", user: "u" }; } },
        holder,
        timeScale: 1,
        ...extra,
      },
      { wake: () => undefined, unsubs: [] },
    ),
  );
}

/**
 * A strictly frozen EmergencyTx: `getCursor` is absent (`"getCursor" in etx === false`) and any
 * attempt to read it throws. Every other frozen method forwards to the underlying double.
 */
function strictFrozenEmergencyTx(inner: Record<string, unknown>): Record<string, unknown> {
  expect("getCursor" in inner, "the emergency double must not offer a non-frozen getCursor").toBe(false);
  return new Proxy(inner, {
    get(target, prop) {
      if (prop === "getCursor") throw new Error("non-frozen EmergencyTx.getCursor was read");
      return target[prop as string];
    },
    has(target, prop) {
      if (prop === "getCursor") return false;
      return prop in target;
    },
  });
}

const internalErrorStops = (base: R7Store): R7Event[] =>
  base.state.events.filter((row) => row.type === "goal.stopped" && (row.payload as { reason?: string })?.reason === "internal_error");

/**
 * An r7Store whose noteDelivery counts per seq like the real C2 (C2-GUARD-01) and reports
 * `consumed` once the cursor passed the event. The first track's batch commit is held on a gate so
 * the second track demonstrably overlaps it; the test releases the gate once the second track has
 * run. The emergency tx is the frozen r7 one (no getCursor).
 */
function overlapStore(max: number) {
  const base = r7Store({
    events: [receivedWith({ guard_delivery_max: max }), event(2, "worker.output", { task_id: TASK })],
    cursor: 0,
  });
  const deliveries = new Map<number, number>();
  let releaseGate: () => void = () => {};
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  let notifyInCommit: () => void = () => {};
  const inCommit = new Promise<void>((resolve) => { notifyInCommit = resolve; });
  let goalTxCalls = 0;
  const store = {
    ...base,
    async noteDelivery(goal: string, lease: unknown, consumer: string, seq: number, signal?: AbortSignal) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (signal?.aborted === true) throw Object.assign(new Error("Aborted"), { code: "Aborted" });
      const count = (deliveries.get(seq) ?? 0) + 1;
      deliveries.set(seq, count);
      return { count, consumed: base.state.cursor >= seq };
    },
    withGoalTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: AbortSignal) {
      goalTxCalls += 1;
      // Call 1 is the first track's head read; call 2 is its batch commit — hold that commit.
      if (goalTxCalls === 2) {
        return base.withGoalTx(goal, lease, async (tx) => {
          const result = await run(tx);
          notifyInCommit();
          await gate;
          return result;
        }, signal);
      }
      return base.withGoalTx(goal, lease, run, signal);
    },
  };
  return { base, store, releaseFirstCommit: () => releaseGate(), firstCommitStarted: inCommit };
}

/** Drive one overlapping normal/kill pair in the given start order and return the store. */
async function runOverlap(max: number, killFirst: boolean): Promise<R7Store> {
  const { base, store, releaseFirstCommit, firstCommitStarted } = overlapStore(max);
  const ports = await livePorts(store, killDomain(), "host-r21");
  ports.renewLease(GOAL);
  await flushTicks(6);
  const epoch = ports.heldLeaseEpoch(GOAL);
  expect(epoch).toBe(1);
  const kill = () => ports.advance(GOAL, epoch, KILL);
  const normal = () => ports.advanceGoal(GOAL);
  const first = killFirst ? kill() : normal();
  await firstCommitStarted;
  const second = killFirst ? normal() : kill();
  await flushTicks(30);
  releaseFirstCommit();
  await Promise.all([first, second]);
  await flushTicks(40);
  return base;
}

// R21-01a: the normal slot and the kill slot of one host share an epoch and overlap on the same
// unconsumed events with guard_delivery_max 1. Local per-Goal coordination must serialize their
// delivery accounting so the second track sees the first track's committed cursor (consumed) and
// never writes a false emergency stop or dead-letter, in the normal-first commit order
// (A1 #1 / A2 C-03, C2-PORT-01, C2-GUARD-01, C4-SCH-03).
it("R21-01a overlapping normal+kill advance (max 1, normal first) writes no false stop", async () => {
  const base = await runOverlap(1, false);
  expect(base.state.deadLetters, "no false dead-letter from the overlapping kill track").toEqual([]);
  expect(internalErrorStops(base), "no false internal_error emergency stop").toEqual([]);
  expect(base.state.cursor, "the cursor advances once and never regresses").toBe(2);
  expect(base.violations).toEqual([]);
}, 6_000);

// R21-01b: the same overlap in the kill-first commit order.
it("R21-01b overlapping normal+kill advance (max 1, kill first) writes no false stop", async () => {
  const base = await runOverlap(1, true);
  expect(base.state.deadLetters).toEqual([]);
  expect(internalErrorStops(base)).toEqual([]);
  expect(base.state.cursor).toBe(2);
  expect(base.violations).toEqual([]);
}, 6_000);

// R21-01c: guard_delivery_max 3 — the overlapping tracks stay under the threshold and the later
// batch is abandoned by the under-lock cursor re-check, never re-stepping the committed range.
it("R21-01c overlapping normal+kill advance (max 3) neither stops nor regresses the cursor", async () => {
  for (const killFirst of [false, true]) {
    const base = await runOverlap(3, killFirst);
    expect(base.state.deadLetters).toEqual([]);
    expect(internalErrorStops(base)).toEqual([]);
    expect(base.state.cursor).toBe(2);
    expect(base.violations).toEqual([]);
  }
}, 8_000);

// R21-01d: a genuine exhausted delivery on an UNCONSUMED poison event still dead-letters, escalates
// and emergency-stops cleanly through a strictly frozen EmergencyTx (no getCursor anywhere).
it("R21-01d a genuine poison breach still stops cleanly through a strictly frozen EmergencyTx", async () => {
  const { advanceGoal } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["advanceGoal"]);
  const { createFrozenAdvanceStore } = await importAllOrFail("src/orchestration/application/frozen-store-bridge.ts", ["createFrozenAdvanceStore"]);
  const base = r7Store({
    events: [receivedWith({ guard_delivery_max: 1 }), event(2, "worker.output", { task_id: TASK })],
    cursor: 0,
    deliveryCounts: [1, 2],
  });
  const store = {
    ...base,
    withEmergencyTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: AbortSignal) {
      return base.withEmergencyTx(goal, lease, (tx) => run(strictFrozenEmergencyTx(tx as Record<string, unknown>)), signal);
    },
  };
  const lease = await base.acquireLease(GOAL, "host-r21");
  expect(lease).not.toBeNull();
  const adapter = createFrozenAdvanceStore(store, { holder: "host-r21", epoch: lease!.epoch });
  const head = { goal_id: GOAL, cursor: 0, last_seq: 2, kill_requested: false, limits: { guard_delivery_max: 1 } };
  const machine = {
    rehydrate: () => ({}),
    step: (state: unknown) => ({ state, effects: [] }),
    project: () => ({ state: "working", needs_turn: false }),
    emergencyStop: () => [],
  };
  const outcome = await advanceGoal(head as never, adapter as never, machine as never);
  expect(base.state.deadLetters, "the unconsumed poison event is dead-lettered").toHaveLength(1);
  expect((base.state.deadLetters[0] as { seq: number }).seq).toBe(2);
  expect(internalErrorStops(base), "a genuine breach emergency-stops the Goal").toHaveLength(1);
  expect(base.state.cursor, "the emergency cursor passes the poison event").toBe(2);
  expect(outcome).toMatchObject({ cursor: 2 });
}, 6_000);

const coded = (code: string): Error => Object.assign(new Error(code), { code });

// R21-02a: renewLease fails with StoreUnavailable past the 1 s local cutoff. The DB never confirmed
// the loss (its 30 s TTL may still hold the lease). Local advancement stops at once, but the
// unconfirmed (goalId, epoch) is retained so a DB recovery before SIGTERM lets releaseLeases()
// return it before a clean exit (A1 #2 / A2 C-04, C4-SHUT-01, C2-LEASE-04).
it("R21-02a an unconfirmed renewal loss is still released at shutdown after the DB recovers", async () => {
  const base = r7Store({ events: [receivedWith({})], cursor: 0 });
  let nowVal = 1_000;
  const released: number[] = [];
  const store = {
    ...base,
    async renewLease() {
      throw coded("StoreUnavailable");
    },
    releaseLease(goal: string, holder: string, epoch: number) {
      released.push(epoch);
      return base.releaseLease(goal, holder, epoch);
    },
  };
  const ports = await livePorts(store, killDomain(), "host-r21", { nowMs: () => nowVal });
  // First renewal acquires epoch 1 (nothing held yet).
  ports.renewLease(GOAL);
  await flushTicks(6);
  expect(ports.heldLeaseEpoch(GOAL)).toBe(1);
  // A renewal fails transiently; the failure is recorded at nowVal 1000.
  ports.renewLease(GOAL);
  await flushTicks(6);
  // The clock passes the 1 s cutoff; the next renewal trips the local loss.
  nowVal = 2_600;
  ports.renewLease(GOAL);
  await flushTicks(6);
  expect(ports.heldLeaseEpoch(GOAL), "local advancement stops immediately on the unconfirmed loss").toBeUndefined();
  expect(base.leaseOf(GOAL), "the DB still holds the lease (no confirmation it was lost)").toBe(1);
  // The DB recovers before SIGTERM; shutdown release must return the unconfirmed epoch.
  await ports.releaseLeases();
  expect(released, "shutdown releases the unconfirmed (goalId, epoch)").toContain(1);
  expect(base.leaseOf(GOAL), "the lease is returned before exit").toBeUndefined();
}, 6_000);

// R21-02b: SIGTERM closes advancement while acquireOrRenew awaits releaseDeadEpoch of a dead epoch.
// The retry loop must re-check the shutdown gate at the top of every iteration and start no further
// acquireLease (A1 #2 / A2 C-04, C4-SHUT-01).
it("R21-02b a shutdown during releaseDeadEpoch starts no further acquireLease in the retry loop", async () => {
  const base = r7Store({ events: [receivedWith({})], cursor: 0 });
  let acquireCalls = 0;
  let releaseCalls = 0;
  let releaseResolve: () => void = () => {};
  const releaseGate = new Promise<void>((resolve) => { releaseResolve = resolve; });
  const store = {
    ...base,
    acquireLease() {
      acquireCalls += 1;
      // Always grant the dead epoch 1 so the loop takes the releaseDeadEpoch branch.
      return Promise.resolve({ epoch: 1 });
    },
    async renewLease() {
      return false;
    },
    releaseLease(goal: string, holder: string, epoch: number) {
      releaseCalls += 1;
      if (releaseCalls === 1) return releaseGate.then(() => base.releaseLease(goal, holder, epoch));
      return base.releaseLease(goal, holder, epoch);
    },
  };
  const ports = await livePorts(store, killDomain(), "host-r21");
  ports.renewLease(GOAL);
  await flushTicks(6);
  expect(ports.heldLeaseEpoch(GOAL)).toBe(1);
  expect(acquireCalls).toBe(1);
  // A renewal answers false: epoch 1 becomes a dead floor and is dropped from held.
  ports.renewLease(GOAL);
  await flushTicks(6);
  expect(ports.heldLeaseEpoch(GOAL)).toBeUndefined();
  // The next acquisition grants the dead epoch 1 and awaits its release (hung).
  ports.renewLease(GOAL);
  await flushTicks(6);
  expect(acquireCalls).toBe(2);
  expect(releaseCalls).toBe(1);
  // SIGTERM lands during the releaseDeadEpoch await; only then does the release resolve.
  ports.stopClaiming();
  releaseResolve();
  await flushTicks(20);
  expect(acquireCalls, "no acquireLease may start after the shutdown gate closed mid-loop").toBe(2);
}, 6_000);

// R21-01e: an exceeded receipt whose event the persisted cursor already passed is stale. The
// re-verification reads the cursor through a frozen GoalTx (withGoalTx) BEFORE the emergency tx —
// the strictly frozen EmergencyTx is never even opened (A1 #1 / A2 C-03, C2-TX-02).
it("R21-01e a stale exceeded receipt is a noop verified through a frozen GoalTx read, never opening EmergencyTx", async () => {
  const { advanceGoal } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["advanceGoal"]);
  const { createFrozenAdvanceStore } = await importAllOrFail("src/orchestration/application/frozen-store-bridge.ts", ["createFrozenAdvanceStore"]);
  const base = r7Store({
    events: [receivedWith({ guard_delivery_max: 1 }), event(2, "worker.output", { task_id: TASK })],
    cursor: 2,
    deliveryCounts: [2],
  });
  let emergencyOpened = 0;
  const store = {
    ...base,
    withEmergencyTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: AbortSignal) {
      emergencyOpened += 1;
      return base.withEmergencyTx(goal, lease, (tx) => run(strictFrozenEmergencyTx(tx as Record<string, unknown>)), signal);
    },
  };
  const lease = await base.acquireLease(GOAL, "host-r21");
  const adapter = createFrozenAdvanceStore(store, { holder: "host-r21", epoch: lease!.epoch });
  const head = { goal_id: GOAL, cursor: 0, last_seq: 2, kill_requested: false, limits: { guard_delivery_max: 1 } };
  const machine = {
    rehydrate: () => ({}),
    step: (state: unknown) => ({ state, effects: [] }),
    project: () => ({ state: "working", needs_turn: false }),
    emergencyStop: () => [],
  };
  const outcome = await advanceGoal(head as never, adapter as never, machine as never);
  expect(emergencyOpened, "a stale exceeded receipt never opens the emergency transaction").toBe(0);
  expect(base.state.deadLetters).toEqual([]);
  expect(internalErrorStops(base)).toEqual([]);
  expect(base.state.cursor, "the persisted cursor is not regressed").toBe(2);
  expect(outcome).toMatchObject({ cursor: 0, stale: true });
}, 6_000);

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { globalThis.setTimeout(resolve, ms); });
const LIVE_FACTS = { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };

// R21-03a: completeCommand commits "done" in the store while its receipt is still in flight; a
// liveness probe sees live:false and reclaims ONLY the local execution slot. The delayed "done"
// receipt must still record the terminal command and dispose the Goal's LifetimeScope once
// (A1 #3 / A2 C-02, C4-DSP-09, C2-CMD-07).
it("R21-03a a late committed-done receipt after slot reclamation still records done and disposes the scope once", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  const timeline: string[] = [];
  let releaseClaimCalls = 0;
  let committed = false;
  let claimed = false;
  let resolveReceipt: (value: unknown) => void = () => {};
  const receipt = new Promise<unknown>((resolve) => { resolveReceipt = resolve; });
  const command = { goal_id: GOAL, goalId: GOAL, kind: "start_worker", attempts: 1, outbox_id: OUTBOX, claim_token: "tok-late", task_id: TASK };
  const host = createOrchestrationHost({
    holder: "host-r21",
    claim: (lane: string) => {
      if (lane !== "normal" || claimed) return undefined;
      claimed = true;
      return command;
    },
    runningCount: () => 0,
    execute: (_cmd: unknown, ctx: { scope: { register: (r: unknown) => void } }) => {
      ctx.scope.register({ type: "process", id: "p1", end: () => timeline.push("end:p1") });
      return Promise.resolve({ kind: "complete", drafts: [] });
    },
    recover: () => Promise.resolve({ kind: "complete", drafts: [] }),
    cleanup: () => ({ confirmed_gone: true }),
    confirmGone: () => true,
    assertLive: () => (committed ? { ...LIVE_FACTS, live: false } : LIVE_FACTS),
    completeCommand: () => {
      committed = true;
      return receipt;
    },
    failCommand: async () => ({ ok: true }),
    releaseClaim: () => { releaseClaimCalls += 1; },
    readGoalTerminal: () => "finished",
    listGoalsToAdvance: () => [],
    writeHeartbeat() {},
    listKillPending: () => [],
    takeOverForKill() {},
    advance() {},
    listIncompleteKills() { return []; },
    resumeKill() {},
    onExecutorError: () => {},
    scheduleTimer: () => () => {},
  } as never);
  host.doorbell();
  await flushTicks(20);
  expect(committed, "the store committed done while the receipt hangs").toBe(true);
  // A tick probes the settling claim: C2 says live:false (already done). Only the slot is reclaimed.
  host.tick(Date.now());
  await flushTicks(20);
  expect(releaseClaimCalls, "the local execution slot is released exactly once").toBe(1);
  expect(timeline, "the scope is not disposed while the command history is still running").toEqual([]);
  // The delayed done receipt arrives: it records done and disposes the terminal Goal's scope once.
  resolveReceipt({ ok: true });
  await flushTicks(30);
  expect(timeline, "the terminal Goal's scope is disposed once the done receipt is recorded").toEqual(["end:p1"]);
  host.tick(Date.now());
  await flushTicks(20);
  expect(timeline, "no second disposal").toEqual(["end:p1"]);
  expect(releaseClaimCalls, "no double slot release").toBe(1);
  host.closeClaims();
}, 6_000);

// R21-03b: a slow assertLive (> 100 ms across 3 host ticks) must issue only ONE concurrent probe per
// claim key, not stack a new claimIsOver on every tick (A1 #3 / A2 Imp, C4-DSP-01).
it("R21-03b a slow liveness probe is deduplicated to one in-flight query per claim", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  let liveCalls = 0;
  let claimed = false;
  const command = { goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: OUTBOX, claim_token: "tok-probe", task_id: TASK };
  const host = createOrchestrationHost({
    holder: "host-r21",
    claim: (lane: string) => {
      if (lane !== "stop" || claimed) return undefined;
      claimed = true;
      return command;
    },
    runningCount: () => 0,
    execute: () => Promise.resolve({ kind: "complete", drafts: [] }),
    recover: () => Promise.resolve({ kind: "complete", drafts: [] }),
    cleanup: () => ({ confirmed_gone: true }),
    confirmGone: () => true,
    assertLive: () => {
      liveCalls += 1;
      return new Promise((resolve) => { globalThis.setTimeout(() => resolve(LIVE_FACTS), 300); });
    },
    completeCommand: () => new Promise<never>(() => undefined),
    failCommand: async () => ({ ok: true }),
    listGoalsToAdvance: () => [],
    writeHeartbeat() {},
    listKillPending: () => [],
    takeOverForKill() {},
    advance() {},
    listIncompleteKills() { return []; },
    resumeKill() {},
    onExecutorError: () => {},
    scheduleTimer: () => () => {},
  } as never);
  host.doorbell();
  await flushTicks(20);
  const now = Date.now();
  host.tick(now);
  host.tick(now);
  host.tick(now);
  await flushTicks(10);
  expect(liveCalls, "at most one claimIsOver query in flight per claim key").toBe(1);
  host.closeClaims();
  await sleep(320);
}, 6_000);

// R21-03c: an earlier timed-out listIncompleteKills() resolving AFTER a newer refresh must not
// overwrite the newer cached list (A1 #3 / A2 Imp, C4-KILL-04).
it("R21-03c a stale out-of-order incomplete-kill listing never overwrites the newer cache", async () => {
  const base = r7Store({ events: [receivedWith({})], cursor: 0 });
  let listCalls = 0;
  let resolve1: (rows: unknown[]) => void = () => {};
  let resolve2: (rows: unknown[]) => void = () => {};
  const store = {
    ...base,
    listIncompleteKills() {
      listCalls += 1;
      if (listCalls === 1) return new Promise<unknown[]>((resolve) => { resolve1 = resolve; });
      if (listCalls === 2) return new Promise<unknown[]>((resolve) => { resolve2 = resolve; });
      return new Promise<unknown[]>(() => undefined);
    },
  };
  const ports = await livePorts(store, killDomain(), "host-r21", { timeScale: 0.02 });
  const first = ports.listIncompleteKills();
  await sleep(30);
  await first;
  const second = ports.listIncompleteKills();
  resolve2([{ kill_id: "kill-new", pending_goal_ids: [GOAL] }]);
  expect((await second).map((k) => k.kill_id)).toContain("kill-new");
  // The earlier listing answers late, out of order: it must not clobber the newer cache.
  resolve1([{ kill_id: "kill-old", pending_goal_ids: [GOAL] }]);
  await flushTicks(10);
  const third = ports.listIncompleteKills();
  await sleep(30);
  const answer = (await third).map((k) => k.kill_id);
  expect(answer, "the newer list survives the stale late listing").toContain("kill-new");
  expect(answer).not.toContain("kill-old");
}, 6_000);

// R21-04: a single resumeKill(kill_id) that never settles during a transient DB stall must not keep
// its tracked entry forever. A bounded wait releases it (with a short retry cooldown) so a later
// scan after the store recovers retries the idempotent resumeKill and completes the kill
// (A2 C-01, C4-KILL-01/04).
it("R21-04 a hung resumeKill is retried after a bounded timeout once the store recovers", async () => {
  const { resumeIncomplete } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["resumeIncomplete"]);
  const resumed: string[] = [];
  let recovered = false;
  const store = {
    timeScale: 0.05,
    listIncompleteKills: () => [{ kill_id: "kill-hung", registered_at: "2026-11-28T11:59:00.000Z" }],
    resumeKill: (killId: string) => {
      resumed.push(killId);
      if (!recovered) {
        // R29-04 coalesces per-kill_id: the hung write settles when C2 aborts it at its own 250ms
        // per-Goal budget, freeing the single slot before a retry is issued.
        return new Promise<void>((_, reject) => {
          globalThis.setTimeout(() => reject(Object.assign(new Error("aborted"), { code: "Aborted" })), 250);
        });
      }
      return Promise.resolve();
    },
  };
  const now = Date.parse("2026-11-28T12:00:05.000Z");
  void resumeIncomplete(store, now);
  await sleep(80);
  expect(resumed.filter((id) => id === "kill-hung"), "the hung kill is issued once during the stall").toHaveLength(1);
  recovered = true;
  await sleep(300); // the hung write settles at C2's budget, freeing the slot for a retry
  void resumeIncomplete(store, now + 1_000);
  await flushTicks(12);
  expect(resumed.filter((id) => id === "kill-hung"), "the hung kill is retried after the store recovers").toHaveLength(2);
}, 6_000);

/** A host whose one claim settles as a retry carrying an executor delay_ms; captures failCommand. */
async function retryBackoffHost(
  kind: "start_worker" | "run_review" | "stop_worker",
  attempts: number,
  executorDelay: number | undefined,
  completeInstead = false,
  cleanupGone = true,
) {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  const failures: Array<{ retry_in_ms?: number; error?: string }> = [];
  let claimed = false;
  const command = { goal_id: GOAL, goalId: GOAL, kind, attempts, outbox_id: OUTBOX, claim_token: "tok-backoff", task_id: TASK };
  const result = completeInstead
    ? { kind: "complete", drafts: [] }
    : executorDelay === undefined
      ? { kind: "retry", error: "transient" }
      : { kind: "retry", error: "transient", delay_ms: executorDelay };
  const host = createOrchestrationHost({
    holder: "host-r21",
    claim: (lane: string) => {
      const want = kind === "stop_worker" ? "stop" : "normal";
      if (lane !== want || claimed) return undefined;
      claimed = true;
      return command;
    },
    runningCount: () => 0,
    execute: () => Promise.resolve(result),
    recover: () => Promise.resolve(result),
    cleanup: () => ({ confirmed_gone: cleanupGone }),
    confirmGone: () => cleanupGone,
    failCommand: (_o: string, _t: string, failure: { retry_in_ms?: number; error?: string }) => {
      failures.push(failure);
      return Promise.resolve({ ok: true, state: "pending" });
    },
    completeCommand: async () => ({ ok: true }),
    listGoalsToAdvance: () => [],
    writeHeartbeat() {},
    listKillPending: () => [],
    takeOverForKill() {},
    advance() {},
    listIncompleteKills() { return []; },
    resumeKill() {},
    onExecutorError: () => {},
    scheduleTimer: () => () => {},
  } as never);
  return { host: host as { doorbell(): void; closeClaims(): void }, failures };
}

// R21-05a/b: ordinary retry backoff is host-computed (C4-DSP-03 exponential + jitter), never the
// executor's delay_ms — not 0, not 1, not an arbitrary constant — in both execute and recover paths.
// retryDelayMs uses min(30s, 1s·2^(attempts−1)) × U(0.5,1.5): attempts 1 → [500,1500], 2 → [1000,3000].
it("R21-05a start_worker execute retry ignores executor delay_ms 0 and uses host backoff", async () => {
  const { host, failures } = await retryBackoffHost("start_worker", 1, 0);
  host.doorbell();
  await flushTicks(40);
  expect(failures).toHaveLength(1);
  expect(failures[0]!.retry_in_ms).toBeGreaterThanOrEqual(500);
  expect(failures[0]!.retry_in_ms).toBeLessThanOrEqual(1_500);
  host.closeClaims();
});

it("R21-05b start_worker recover retry ignores executor delay_ms 1 and uses host backoff", async () => {
  const { host, failures } = await retryBackoffHost("start_worker", 2, 1);
  host.doorbell();
  await flushTicks(40);
  expect(failures).toHaveLength(1);
  expect(failures[0]!.retry_in_ms).toBeGreaterThanOrEqual(1_000);
  expect(failures[0]!.retry_in_ms).toBeLessThanOrEqual(3_000);
  host.closeClaims();
});

it("R21-05c run_review retries use host backoff in both execute and recover paths", async () => {
  const exec = await retryBackoffHost("run_review", 1, 0);
  exec.host.doorbell();
  await flushTicks(40);
  expect(exec.failures[0]!.retry_in_ms).toBeGreaterThanOrEqual(500);
  expect(exec.failures[0]!.retry_in_ms).toBeLessThanOrEqual(1_500);
  exec.host.closeClaims();
  const rec = await retryBackoffHost("run_review", 2, 99_999);
  rec.host.doorbell();
  await flushTicks(40);
  expect(rec.failures[0]!.retry_in_ms).toBeGreaterThanOrEqual(1_000);
  expect(rec.failures[0]!.retry_in_ms).toBeLessThanOrEqual(3_000);
  rec.host.closeClaims();
});

// R21-05d: the spec exceptions are preserved — non-terminal stop_worker stays 200 ms (C4-DSP-07).
it("R21-05d stop_worker retry stays 200 ms regardless of executor delay_ms", async () => {
  const { host, failures } = await retryBackoffHost("stop_worker", 1, 7_777);
  host.doorbell();
  await flushTicks(40);
  expect(failures[0]!.retry_in_ms).toBe(200);
  host.closeClaims();
});

// R21-05e: the C4-DSP-08 spawn-anomaly cleanup-unconfirmed retry stays 5000 ms for start_worker.
it("R21-05e a start_worker complete with unconfirmed cleanup retries at 5000 ms", async () => {
  const { host, failures } = await retryBackoffHost("start_worker", 1, undefined, true, false);
  host.doorbell();
  await flushTicks(40);
  expect(failures).toHaveLength(1);
  expect(failures[0]!.error).toBe("command.cleanup_unconfirmed");
  expect(failures[0]!.retry_in_ms).toBe(5_000);
  host.closeClaims();
});
