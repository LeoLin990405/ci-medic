// R22: dual-Codex REWORK regressions R22-01..R22-05.
// Frozen C2 shapes only (docs/changes/c2-event-store/specs/store-port.md): EmergencyTx exposes
// deadLetter / appendEvents / enqueueCommand / updateGoalProjection / advanceCursor and NOTHING
// else — no getCursor. GoalTx keeps getCursor. noteDelivery → {count, consumed}.
import { formalAllowedTools, formalDetectRunaway, fakeExecutorFactoryEntries, flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { afterEach, expect, it, vi } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { GOAL, KILL, OUTBOX, TASK } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event } from "./r7-store.js";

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
        contextBuilder: { build() { return { prompt_version: "p22", system: "s", user: "u" }; } },
        holder,
        timeScale: 1,
        ...extra,
      },
      { wake: () => undefined, unsubs: [] },
    ),
  );
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { globalThis.setTimeout(resolve, ms); });
const stoppedRows = (base: { state: { events: R7Event[] } }): R7Event[] =>
  base.state.events.filter((row) => row.type === "goal.stopped");

// R22-01a: an ordinary advanceGoal whose readEvents hangs PERMANENTLY must not block the kill
// track. Kill's wait budget starts at enqueue time; when the prior batch misses it, the hung
// epoch is quarantined (fenced), the chain detaches, and the gated takeover runs kill on a newer
// epoch that commits goal.stopped(kill_switch). A late wake of the quarantined ordinary batch is
// rejected by the epoch fence (A1 #1 / A2 C-01, C4-SCH-05, C4-KILL-03, C2-LEASE-03).
it("R22-01a a permanently hung ordinary readEvents never blocks kill takeover and stop", async () => {
  const base = r7Store({
    events: [receivedWith({}), event(2, "operator.kill", { kill_id: KILL })],
    cursor: 0,
  });
  let readCalls = 0;
  let releaseHungRead: (rows: R7Event[]) => void = () => {};
  const hungRead = new Promise<R7Event[]>((resolve) => { releaseHungRead = resolve; });
  let notifyReadStarted: () => void = () => {};
  const readStarted = new Promise<void>((resolve) => { notifyReadStarted = resolve; });
  const store = {
    ...base,
    readEvents(goal: string, afterSeq = 0, limit = 500) {
      readCalls += 1;
      if (readCalls === 1) {
        notifyReadStarted();
        return hungRead;
      }
      return base.readEvents(goal, afterSeq, limit);
    },
  };
  const ports = await livePorts(store, killDomain(), "host-r22", { timeScale: 0.05 });
  ports.renewLease(GOAL);
  await flushTicks(6);
  expect(ports.heldLeaseEpoch(GOAL)).toBe(1);
  const normal = ports.advanceGoal(GOAL);
  await readStarted;
  const kill = ports.advance(GOAL, 1, KILL);
  await Promise.race([kill, sleep(400)]);
  await flushTicks(20);
  const stopped = stoppedRows(base);
  expect(stopped, "kill commits goal.stopped despite the permanently hung ordinary batch").toHaveLength(1);
  expect((stopped[0]?.payload as { reason?: string })?.reason).toBe("kill_switch");
  expect(base.leaseOf(GOAL), "kill took over a fenced newer epoch").toBe(2);
  expect(base.state.cursor, "the kill batch consumed the stream").toBeGreaterThanOrEqual(2);
  // Late wake of the quarantined ordinary batch: the epoch fence rejects its writes.
  releaseHungRead([...base.state.events]);
  await Promise.race([normal, sleep(150)]);
  await flushTicks(20);
  expect(stoppedRows(base), "the quarantined batch adds no second stop").toHaveLength(1);
  expect(base.state.cursor, "no cursor regression from the late wake").toBeGreaterThanOrEqual(2);
  expect(base.violations).toEqual([]);
}, 6_000);

// R22-01b: the same guarantee when the ordinary batch hangs inside withGoalTx (the row lock /
// commit receipt) instead of the stream read.
it("R22-01b a permanently hung ordinary withGoalTx never blocks kill takeover and stop", async () => {
  const base = r7Store({
    events: [receivedWith({}), event(2, "operator.kill", { kill_id: KILL })],
    cursor: 0,
  });
  let txCalls = 0;
  let releaseHungTx: () => void = () => {};
  const hungTx = new Promise<void>((resolve) => { releaseHungTx = resolve; });
  let notifyTxStarted: () => void = () => {};
  const txStarted = new Promise<void>((resolve) => { notifyTxStarted = resolve; });
  const store = {
    ...base,
    withGoalTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: AbortSignal) {
      txCalls += 1;
      if (txCalls === 1) {
        notifyTxStarted();
        // The ordinary head read hangs; a late wake is answered with the epoch fence's rejection.
        return hungTx.then(() => Promise.reject(Object.assign(new Error("LeaseLost"), { code: "LeaseLost" })));
      }
      return base.withGoalTx(goal, lease, run, signal);
    },
  };
  const ports = await livePorts(store, killDomain(), "host-r22", { timeScale: 0.05 });
  ports.renewLease(GOAL);
  await flushTicks(6);
  expect(ports.heldLeaseEpoch(GOAL)).toBe(1);
  const normal = ports.advanceGoal(GOAL);
  await txStarted;
  const kill = ports.advance(GOAL, 1, KILL);
  await Promise.race([kill, sleep(400)]);
  await flushTicks(20);
  const stopped = stoppedRows(base);
  expect(stopped, "kill commits goal.stopped despite the hung ordinary transaction").toHaveLength(1);
  expect((stopped[0]?.payload as { reason?: string })?.reason).toBe("kill_switch");
  expect(base.leaseOf(GOAL), "kill took over a fenced newer epoch").toBe(2);
  releaseHungTx();
  await Promise.race([normal, sleep(150)]);
  await flushTicks(20);
  expect(stoppedRows(base), "the quarantined batch adds no second stop").toHaveLength(1);
  expect(base.violations).toEqual([]);
}, 6_000);

// R22-01 keeps the R21-01 serialization guarantee: a kill that arrives while a HEALTHY ordinary
// batch is mid-commit still waits for it on the chain (no quarantine, no false delivery_count).
it("R22-01c a kill behind a healthy in-flight ordinary batch still serializes without a false stop", async () => {
  const base = r7Store({
    events: [receivedWith({ guard_delivery_max: 1 }), event(2, "worker.output", { task_id: TASK })],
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
  const ports = await livePorts(store, killDomain(), "host-r22", { timeScale: 1 });
  ports.renewLease(GOAL);
  await flushTicks(6);
  const epoch = ports.heldLeaseEpoch(GOAL);
  expect(epoch).toBe(1);
  const normal = ports.advanceGoal(GOAL);
  await inCommit;
  const kill = ports.advance(GOAL, epoch, KILL);
  await flushTicks(30);
  releaseGate();
  await Promise.all([normal, kill]);
  await flushTicks(40);
  expect(base.state.deadLetters, "no false dead-letter").toEqual([]);
  expect(stoppedRows(base).filter((row) => (row.payload as { reason?: string })?.reason === "internal_error"), "no false emergency stop").toEqual([]);
  expect(base.state.cursor).toBe(2);
  expect(base.leaseOf(GOAL), "no takeover was needed for a healthy prior batch").toBe(1);
  expect(base.violations).toEqual([]);
}, 8_000);

/**
 * A strictly frozen EmergencyTx: `getCursor` is absent and any attempt to read it throws. Every
 * other frozen method forwards to the underlying double.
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

const internalErrorStops = (base: { state: { events: R7Event[] } }): R7Event[] =>
  base.state.events.filter((row) => row.type === "goal.stopped" && (row.payload as { reason?: string })?.reason === "internal_error");

const breachMachine = () => ({
  rehydrate: () => ({}),
  step: (state: unknown) => ({ state, effects: [] }),
  project: () => ({ state: "working", needs_turn: false }),
  detectRunaway: formalDetectRunaway,
  allowedTools: formalAllowedTools,
  emergencyStop: () => [],
});

// R22-02a: a delivery_count breach whose frozen GoalTx cursor pre-read throws StoreUnavailable
// must FAIL CLOSED — never open the EmergencyTx on an unconfirmed cursor — and retry cleanly once
// the store recovers and the unconsumed cursor is observed (A1 #2 / A2 C-02, C2-GUARD-01, C2-TX-02).
it("R22-02a a failed delivery_count cursor pre-read fails closed and retries after recovery", async () => {
  const { emergencyStopForBreach } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["emergencyStopForBreach"]);
  const { createFrozenAdvanceStore } = await importAllOrFail("src/orchestration/application/frozen-store-bridge.ts", ["createFrozenAdvanceStore"]);
  const base = r7Store({
    events: [receivedWith({ guard_delivery_max: 1 }), event(2, "worker.output", { task_id: TASK })],
    cursor: 0,
  });
  let emergencyOpened = 0;
  let preReadFails = true;
  const store = {
    ...base,
    withGoalTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: AbortSignal) {
      if (preReadFails) return Promise.reject(Object.assign(new Error("StoreUnavailable"), { code: "StoreUnavailable" }));
      return base.withGoalTx(goal, lease, run, signal);
    },
    withEmergencyTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: AbortSignal) {
      emergencyOpened += 1;
      return base.withEmergencyTx(goal, lease, (tx) => run(strictFrozenEmergencyTx(tx as Record<string, unknown>)), signal);
    },
  };
  const lease = await base.acquireLease(GOAL, "host-r22");
  const adapter = createFrozenAdvanceStore(store, { holder: "host-r22", epoch: lease!.epoch });
  const head = { goal_id: GOAL, cursor: 0, last_seq: 2, kill_requested: false, limits: { guard_delivery_max: 1 } };
  const breach = { detector: "delivery_count", observed: 2, threshold: 1, seq: 2 };
  await expect(emergencyStopForBreach(head as never, adapter as never, breachMachine() as never, breach))
    .rejects.toMatchObject({ code: "StoreUnavailable" });
  expect(emergencyOpened, "a failed pre-read never opens the emergency transaction").toBe(0);
  expect(base.state.deadLetters).toEqual([]);
  expect(internalErrorStops(base)).toEqual([]);
  // Recovery: the pre-read observes the unconsumed cursor (0 < 2) → the genuine breach stops cleanly.
  preReadFails = false;
  const outcome = await emergencyStopForBreach(head as never, adapter as never, breachMachine() as never, breach);
  expect(emergencyOpened).toBe(1);
  expect(base.state.deadLetters).toHaveLength(1);
  expect(internalErrorStops(base)).toHaveLength(1);
  expect(outcome).toMatchObject({ cursor: 2 });
  expect(base.violations).toEqual([]);
}, 6_000);

// R22-02c: a pre-read that cannot observe a finite numeric persisted cursor also fails closed —
// the EmergencyTx is never opened on an unconfirmed cursor (A2 C-02).
it("R22-02c a delivery_count pre-read with no finite cursor fails closed", async () => {
  const { emergencyStopForBreach } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["emergencyStopForBreach"]);
  const { createFrozenAdvanceStore } = await importAllOrFail("src/orchestration/application/frozen-store-bridge.ts", ["createFrozenAdvanceStore"]);
  const base = r7Store({
    events: [receivedWith({ guard_delivery_max: 1 }), event(2, "worker.output", { task_id: TASK })],
    cursor: 0,
  });
  let emergencyOpened = 0;
  const store = {
    ...base,
    withGoalTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: AbortSignal) {
      return base.withGoalTx(goal, lease, (tx) => run({ ...(tx as Record<string, unknown>), getCursor: async () => undefined }), signal);
    },
    withEmergencyTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: AbortSignal) {
      emergencyOpened += 1;
      return base.withEmergencyTx(goal, lease, (tx) => run(strictFrozenEmergencyTx(tx as Record<string, unknown>)), signal);
    },
  };
  const lease = await base.acquireLease(GOAL, "host-r22");
  const adapter = createFrozenAdvanceStore(store, { holder: "host-r22", epoch: lease!.epoch });
  const head = { goal_id: GOAL, cursor: 0, last_seq: 2, kill_requested: false, limits: { guard_delivery_max: 1 } };
  const breach = { detector: "delivery_count", observed: 2, threshold: 1, seq: 2 };
  await expect(emergencyStopForBreach(head as never, adapter as never, breachMachine() as never, breach))
    .rejects.toMatchObject({ code: "StoreUnavailable" });
  expect(emergencyOpened, "an unconfirmed cursor never opens the emergency transaction").toBe(0);
  expect(base.state.deadLetters).toEqual([]);
  expect(internalErrorStops(base)).toEqual([]);
}, 6_000);

// R22-02b: guard catch-up (commitGuardLevels) and an ordinary advanceGoal at the same epoch must
// serialize on the Goal batch chain. With guard_delivery_max 1 and the ordinary commit held, the
// guard track must NOT concurrently noteDelivery the same unconsumed seq and manufacture a false
// delivery_count emergency stop (A1 #2 / A2 C-02, C4-SCH-03, C4-GRD-02).
it("R22-02b guard catch-up overlapping an ordinary advance serializes with no false stop", async () => {
  const base = r7Store({
    events: [
      receivedWith({ guard_delivery_max: 1 }),
      event(2, "worker.output", { task_id: TASK }),
    ],
    cursor: 0,
  });
  const deliveries = new Map<number, number>();
  let holdCommit = false;
  let releaseGate: () => void = () => {};
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  let notifyInCommit: () => void = () => {};
  const inCommit = new Promise<void>((resolve) => { notifyInCommit = resolve; });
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
      return base.withGoalTx(goal, lease, async (tx) => {
        let wrote = false;
        const proxied = new Proxy(tx as Record<string, unknown>, {
          get(target, prop) {
            if (prop === "advanceCursor" || prop === "appendEvents") wrote = true;
            return target[prop as string];
          },
        });
        const result = await run(proxied);
        if (holdCommit && wrote) {
          holdCommit = false;
          notifyInCommit();
          await gate;
        }
        return result;
      }, signal);
    },
  };
  let hitOnce = true;
  let guardArmed = false;
  const machine = {
    ...killDomain(),
    detectRunaway() {
      if (!guardArmed || !hitOnce) return null;
      hitOnce = false;
      return { detector: "repeat_tool_signature", level: "warn", observed: 1, threshold: 1, task_id: null, turn_id: null };
    },
  };
  const ports = await livePorts(store, machine, "host-r22", { timeScale: 1 });
  ports.renewLease(GOAL);
  await flushTicks(6);
  // Establish the fold at cursor 2 (no guard recorded yet). The per-batch guard runs during this
  // advance; it stays quiet until the overlap below arms it.
  await ports.advanceGoal(GOAL);
  await flushTicks(20);
  expect(base.state.cursor).toBe(2);
  guardArmed = true;
  // A new unconsumed event arrives; both the ordinary advance and the guard catch-up target it.
  base.commitEvents([event(3, "worker.output", { task_id: TASK })]);
  // Arm the hold on the next batch commit; the ordinary advance of seq 3 is held mid-commit.
  holdCommit = true;
  const normal = ports.advanceGoal(GOAL);
  await inCommit;
  // Guard catch-up overlaps the held ordinary commit; it must queue behind it on the chain.
  const guard = ports.detectRunaway();
  await flushTicks(20);
  releaseGate();
  await Promise.all([normal, guard]);
  await flushTicks(40);
  expect(base.state.deadLetters, "no false dead-letter from the overlapping guard track").toEqual([]);
  expect(internalErrorStops(base), "no false delivery_count emergency stop").toEqual([]);
  expect(base.state.cursor, "the cursor advances past the guarded event").toBeGreaterThanOrEqual(3);
  expect(base.violations).toEqual([]);
}, 8_000);

const LIVE_FACTS = { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };

// R22-03a: every stop slot hangs in cleanup() (confirmedGone never resolves). Once C2 expires the
// claims (assertLive live:false), the liveness probe reclaims ONLY the local execution slots so a
// subsequent kill stop_worker command can still be claimed and completed. The unconfirmed process
// tracking and Goal scope stay held (C4-DSP-01/03/08, C4-KILL-01, A2 C-03).
it("R22-03a hung cleanup on every stop slot still lets a later kill stop command through", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  const heldSlots = new Set<string>();
  const completed: string[] = [];
  const released: string[] = [];
  let expired = false;
  const stopCmd = (token: string) => ({ goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: OUTBOX, claim_token: token, task_id: TASK });
  const queue = [stopCmd("s1"), stopCmd("s2"), stopCmd("s3"), stopCmd("s4"), stopCmd("k1")];
  let claimIndex = 0;
  const host = createOrchestrationHost({
    holder: "host-r22",
    maxWorkers: 2,
    claim: (lane: string) => {
      if (lane !== "stop" || claimIndex >= queue.length) return undefined;
      const next = queue[claimIndex++];
      heldSlots.add(next.claim_token);
      return next;
    },
    runningCount: (lane: string) => (lane === "stop" ? heldSlots.size : 0),
    execute: () => Promise.resolve({ kind: "complete", drafts: [] }),
    recover: () => Promise.resolve({ kind: "complete", drafts: [] }),
    cleanup: (cmd: { claim_token: string }) => (cmd.claim_token === "k1"
      ? { confirmed_gone: true }
      : new Promise<{ confirmed_gone: boolean }>(() => undefined)),
    confirmGone: (cmd: { claim_token: string }) => cmd.claim_token === "k1",
    assertLive: (cmd: { claim_token: string }) => (cmd.claim_token === "k1"
      ? LIVE_FACTS
      : { ...LIVE_FACTS, live: !expired }),
    completeCommand: (_o: string, token: string) => {
      completed.push(token);
      heldSlots.delete(token);
      return Promise.resolve({ ok: true });
    },
    failCommand: async () => ({ ok: true }),
    releaseClaim: (cmd: { claim_token: string }) => {
      released.push(cmd.claim_token);
      heldSlots.delete(cmd.claim_token);
    },
    readGoalTerminal: () => undefined,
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
  // Fill all four stop slots; each completes but its cleanup hangs, so the slot stays held.
  for (let i = 0; i < 4; i += 1) {
    host.doorbell();
    await flushTicks(10);
  }
  expect(heldSlots.size, "all four stop slots are held by hung cleanups").toBe(4);
  expect(completed).toEqual([]);
  // C2 expires the four claims; the probe reclaims their local slots.
  expired = true;
  host.tick(Date.now());
  await flushTicks(20);
  expect(heldSlots.size, "the hung-cleanup slots are reclaimed after the lease expiry").toBe(0);
  expect(released.sort()).toEqual(["s1", "s2", "s3", "s4"]);
  // A fresh kill stop command can now be claimed and completed.
  host.doorbell();
  await flushTicks(20);
  expect(completed, "the later kill stop command is claimed and completed").toEqual(["k1"]);
  host.closeClaims();
}, 6_000);

// R22-03b: a lost failCommand(retry) receipt on token1 must not block scope disposal once a newer
// claim token2 completes the same outbox and the Goal is terminal. The scope disposes exactly once
// BEFORE token1's receipt arrives, and a late token1 pending receipt neither overwrites done nor
// double-disposes (C4-DSP-09/09a, C2-CMD-07, A1 #3 / A2 Imp #1).
it("R22-03b a superseded lost-receipt token is evicted so the terminal scope disposes once", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  const timeline: string[] = [];
  let resolveLostReceipt: (value: unknown) => void = () => {};
  const lostReceipt = new Promise<unknown>((resolve) => { resolveLostReceipt = resolve; });
  const token1 = { goal_id: GOAL, goalId: GOAL, kind: "start_worker", attempts: 1, outbox_id: OUTBOX, claim_token: "tok1", task_id: TASK };
  const token2 = { goal_id: GOAL, goalId: GOAL, kind: "start_worker", attempts: 2, outbox_id: OUTBOX, claim_token: "tok2", task_id: TASK };
  let claimIndex = 0;
  const completed: string[] = [];
  const host = createOrchestrationHost({
    holder: "host-r22",
    claim: (lane: string) => {
      if (lane !== "normal") return undefined;
      if (claimIndex === 0) { claimIndex = 1; return token1; }
      if (claimIndex === 1) { claimIndex = 2; return token2; }
      return undefined;
    },
    runningCount: () => 0,
    execute: (_cmd: unknown, ctx: { scope: { register: (r: unknown) => void } }) => {
      ctx.scope.register({ type: "process", id: "p1", end: () => timeline.push("end:p1") });
      return Promise.resolve({ kind: "retry", error: "transient" });
    },
    recover: () => Promise.resolve({ kind: "complete", drafts: [] }),
    cleanup: () => ({ confirmed_gone: true }),
    confirmGone: () => true,
    assertLive: () => LIVE_FACTS,
    failCommand: (_o: string, token: string) => (token === "tok1" ? lostReceipt : Promise.resolve({ ok: true, state: "pending" })),
    completeCommand: (_o: string, token: string) => {
      completed.push(token);
      return Promise.resolve({ ok: true });
    },
    releaseClaim: () => {},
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
  // token1 claims and retries; its failCommand receipt is lost (hangs).
  host.doorbell();
  await flushTicks(20);
  // token2 re-claims the same outbox and completes done; the Goal is terminal.
  host.doorbell();
  await flushTicks(30);
  expect(completed).toEqual(["tok2"]);
  expect(timeline, "the terminal scope disposes once even before token1's receipt arrives").toEqual(["end:p1"]);
  // The late token1 retry receipt (pending) arrives: it must not overwrite done or double-dispose.
  resolveLostReceipt({ ok: true, state: "pending" });
  await flushTicks(30);
  host.tick(Date.now());
  await flushTicks(20);
  expect(timeline, "no second disposal from the late superseded receipt").toEqual(["end:p1"]);
  host.closeClaims();
}, 6_000);

// R22-03c: the resume retry cooldown is measured from the failure/timeout COMPLETION time, not the
// scan start. Consecutive scans inside the post-timeout cooldown issue 0 extra resumeKill calls;
// a scan after the cooldown retries cleanly (A1 Imp #1 / A2 Imp #2, C4-KILL-01/04).
it("R22-03c resume cooldown runs from the timeout completion, not the scan start", async () => {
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
  await sleep(80); // the 50 ms local wait ends; the hung write may still commit inside C2's budget
  expect(resumed, "the hung kill is issued once during the stall").toHaveLength(1);
  void resumeIncomplete(store, now + 55);
  void resumeIncomplete(store, now + 58);
  await flushTicks(12);
  expect(resumed, "0 extra resumeKill calls inside the post-failure cooldown").toHaveLength(1);
  recovered = true;
  await sleep(300); // the hung write settles at C2's budget, freeing the slot for a retry
  // R27-03: a write that outlived the local wait is neither cancelled nor duplicated before C2's 5 s
  // per-Goal budget (250 ms here) has passed; the cooldown runs from the completion of that budget.
  void resumeIncomplete(store, now + 270);
  await flushTicks(12);
  expect(resumed, "the kill is retried after the cooldown elapses").toHaveLength(2);
}, 6_000);

// R22-03d: a hung assertLive keeps ONE in-flight probe per claim across ticks even after the
// bounded wait deadline passes — the dedup marker is released only when the underlying query
// settles, not when the wait times out (A1 Imp #1, C4-DSP-01).
it("R22-03d a hung liveness query is deduplicated across ticks past the wait deadline", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  let liveCalls = 0;
  let claimed = false;
  const command = { goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: OUTBOX, claim_token: "tok-probe", task_id: TASK };
  const host = createOrchestrationHost({
    holder: "host-r22",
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
    timeScale: 0.05,
  } as never);
  host.doorbell();
  await flushTicks(20);
  const now = Date.now();
  host.tick(now);
  await sleep(80); // past the 50 ms scaled wait deadline; the underlying query is still pending
  host.tick(now + 100);
  host.tick(now + 200);
  await flushTicks(10);
  expect(liveCalls, "one in-flight query per claim even across ticks past the deadline").toBe(1);
  host.closeClaims();
  await sleep(320);
}, 6_000);

// R22-04: the composition root accepts the live C5 shape — AgentRuntimeFactory.create() returning
// { runtime, start, dispose } (no .port) and ContextBuilder exported ONLY as a constructible class
// taking { goalView, secrets, prompts, logger }. It starts the runtime, constructs the builder bound
// to the configured tenant, passes the Goal's tenant_id + signal to build(), runs runTurn(), and
// disposes the runtime on shutdown (C1-ARCH-02, C5-FAC-01, A1 #4).
it("R22-04 wires a strict C5 {runtime,start,dispose} runtime and a constructible ContextBuilder", async () => {
  const { resolveUpstreamPorts } = await importAllOrFail("src/orchestration/application/upstream.ts", ["resolveUpstreamPorts"]);
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const calls: string[] = [];
  const buildArgs: Array<{ tenant_id?: string; hadSignal: boolean }> = [];
  const constructDeps: Array<Record<string, unknown>> = [];
  const base = r7Store({
    events: [event(1, "goal.received", {
      objective: "fix the off-by-one",
      tenant_id: "tenant-42",
      budget: { max_tokens: 100_000, max_agent_turns: 4, max_worker_runs: 2, max_wall_clock_s: 600 },
      limits_snapshot: { turn_timeout_ms: 5_000, turn_token_reserve: 60_000 },
    })],
    cursor: 0,
    goal: { tenant_id: "tenant-42" },
    goalsToAdvance: [GOAL],
  });
  class ContextBuilder {
    constructor(deps: Record<string, unknown>) {
      constructDeps.push(deps);
      calls.push("builder.construct");
    }
    async build(args: { tenant_id?: string }, signal?: unknown) {
      buildArgs.push({ tenant_id: args.tenant_id, hadSignal: signal !== undefined });
      calls.push("builder.build");
      return { prompt_version: "p5", system: "s", user: "u" };
    }
  }
  const reasoning = {
    ContextBuilder,
    AgentRuntimeFactory: {
      create: () => ({
        runtime: {
          async runTurn() {
            calls.push("runtime.runTurn");
            return {};
          },
        },
        start: () => { calls.push("runtime.start"); },
        dispose: () => { calls.push("runtime.dispose"); },
      }),
    },
    // R23-06: the frozen C5 GoalView factory takes a SINGLE object {events, artifacts, tenant_id}
    // (C5-GV-01); a 2-arg call is a port violation.
    createStoreGoalView: (args: Record<string, unknown>) => {
      if (args === null || typeof args !== "object" || args["events"] === undefined || args["artifacts"] === undefined || args["tenant_id"] === undefined) {
        throw new Error("NotImplemented: createStoreGoalView single-object shape (C5-GV-01)");
      }
      return { getGoal: async () => null, readEvents: async () => [] };
    },
    createPromptStore: () => ({ load: async () => ({ prompt_version: "p5", system_template: "s", tool_descriptions: {} }) }),
  };
  const domain = {
    Goal: { rehydrate: () => ({}) },
    step: () => ({ state: {}, effects: [] }),
    projection: () => ({
      state: "working", needs_turn: true, phase: "classify", attempt: 1, awaiting_seq: 1,
      max_tokens: 100_000, spent_tokens: 0, max_agent_turns: 4, spent_agent_turns: 0,
      turn_token_reserve: 60_000, turn_timeout_ms: 5_000,
    }),
    detectRunaway: formalDetectRunaway,
    allowedTools: formalAllowedTools,
    emergencyStop: () => [],
    check: () => ({ allow: true, flags: [] }),
  };
  const ports = resolveUpstreamPorts({ store: { EventStoreFactory: { create: () => base } }, domain, reasoning, execution: {}, review: {} });
  expect(typeof ports.domain.ContextBuilder, "the constructible ContextBuilder is preserved").toBe("function");
  const wired = wireLiveHost({
    domain: ports.domain,
    executorFactories: fakeExecutorFactoryEntries(),
    executor: { implementation: "fake", config: {} },
    runtime: { kind: "fake", config: {} },
    faults: { hit() {}, async pause() {} },
    holder: "host-r22",
    storeKind: "fake",
    storeConfig: { tenant_id: "tenant-42" },
    knownSecrets: [],
    timeScale: 1,
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  expect(calls, "the C5 runtime start() is invoked").toContain("runtime.start");
  expect(constructDeps.length, "the ContextBuilder class is constructed").toBeGreaterThanOrEqual(1);
  const deps = constructDeps[0] ?? {};
  expect(deps["goalView"], "a store-backed goalView is provided").toBeDefined();
  expect(deps["secrets"], "a secret provider is provided").toBeDefined();
  expect(deps["prompts"], "a prompt store is provided").toBeDefined();
  expect(deps["logger"], "a logger is provided").toBeDefined();
  // Drive the scheduler so the Goal advances and a turn runs through the constructed builder.
  for (let i = 0; i < 6; i += 1) {
    wired.host.tick(Date.now());
    await flushTicks(30);
  }
  expect(calls, "the constructed builder.build() is used").toContain("builder.build");
  expect(calls, "the unwrapped C5 runtime.runTurn() is used").toContain("runtime.runTurn");
  expect(buildArgs[0]?.tenant_id, "build() receives the Goal's tenant_id").toBe("tenant-42");
  expect(buildArgs[0]?.hadSignal, "build() receives the abort signal").toBe(true);
  await wired.host.shutdown();
  await flushTicks(20);
  expect(calls, "the C5 runtime dispose() is invoked on shutdown").toContain("runtime.dispose");
}, 12_000);
