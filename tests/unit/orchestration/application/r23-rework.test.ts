// R23 rework: signal-abortable paged reads, bounded kill/normal quarantine, resume recovery,
// generation-aware outbox rearm, late liveness slot reclamation, chain-generation fencing and
// fail-closed L3 cursor verification (A1 #1-#6, A2 C-01..C-07 at 9428060).
import { formalAllowedTools, formalDetectRunaway, fakeExecutorFactoryEntries, flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { afterEach, expect, it, vi } from "vitest";
import { buildLiveHostPorts } from "../../../../src/orchestration/application/live-host-ports.js";
import { advanceGoal, emergencyStopForBreach, pollKillSlot, resumeIncomplete } from "../../../../src/orchestration/application/scheduler.js";
import { createFrozenAdvanceStore } from "../../../../src/orchestration/application/frozen-store-bridge.js";
import { resolveUpstreamPorts } from "../../../../src/orchestration/application/upstream.js";
import { wireLiveHost } from "../../../../src/orchestration/application/host.js";
import { GOAL, GOAL_B, KILL, OUTBOX, TASK } from "./r7-ids.js";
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

const sleep = (ms: number): Promise<void> => new Promise((resolve) => { globalThis.setTimeout(resolve, ms); });

const event = (goalSeq: number, type: string, payload: Record<string, unknown> = {}): R7Event => ({
  goal_seq: goalSeq,
  type,
  id: r7EventId(goalSeq),
  causation_id: goalSeq === 1 ? null : r7EventId(goalSeq - 1),
  payload,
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

function livePorts(store: unknown, holder = "host-r23", extra: Record<string, unknown> = {}) {
  return buildLiveHostPorts(
    {
      store,
      executors: wireTestRegistry(),
      faults: { hit() {}, async pause() {} },
      machine: killDomain(),
      policy: { check() { return { allow: true }; } },
      runtime: { async runTurn() { return {}; } },
      contextBuilder: { build() { return { prompt_version: "p23", system: "s", user: "u" }; } },
      holder,
      timeScale: 1,
      ...extra,
    } as never,
    { wake: () => undefined, unsubs: [] },
  );
}

const stoppedRows = (base: { state: { events: R7Event[] } }): R7Event[] =>
  base.state.events.filter((row) => row.type === "goal.stopped");

// R23-01: the kill batch's readThrough inside advanceGoal hangs past the kill lock budget. The
// deadline must abort + fence the epoch and race-reject at once (never await the hung read), the
// quarantined normal batch's slot must be released so another Goal advances, killAdvancing must
// clear, and the next public listKillPending() poll commits goal.stopped on a newer epoch. A late
// wake of the fenced read writes nothing (A1 #1 / A2 C-01 / A2 Imp #1).
it("R23-01 a hung kill readThrough times out, frees the normal slot and the next poll commits the kill stop", async () => {
  const storeA = r7Store({
    events: [event(1, "goal.received", { objective: "g", tenant_id: "default" }), event(2, "operator.kill", { kill_id: KILL })],
    cursor: 1,
    goal: { kill_requested: true },
    killPending: [{ goal_id: GOAL, kill_id: KILL, lease_holder: "host-r23" }],
  });
  const storeB = r7Store({ events: [event(1, "goal.received", { objective: "b", tenant_id: "default" })], cursor: 0 });
  // Goal A read #1 (the normal track's whole-stream read) never settles; read #3 (the kill batch's
  // readThrough history page) hangs until the test releases it; every other read answers.
  let aReads = 0;
  const neverSettles = new Promise<R7Event[]>(() => {});
  let releaseThirdRead!: (rows: R7Event[]) => void;
  const thirdRead = new Promise<R7Event[]>((resolve) => { releaseThirdRead = resolve; });
  const store = {
    ...storeA,
    readEvents(goal: string, afterSeq = 0, limit = 500) {
      if (goal === GOAL_B) return storeB.readEvents(goal, afterSeq, limit);
      aReads += 1;
      if (aReads === 1) return neverSettles;
      if (aReads === 3) return thirdRead;
      return storeA.readEvents(goal, afterSeq, limit);
    },
    withGoalTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: AbortSignal) {
      return goal === GOAL_B ? storeB.withGoalTx(goal, lease, run, signal) : storeA.withGoalTx(goal, lease, run, signal);
    },
    withEmergencyTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: AbortSignal) {
      return goal === GOAL_B ? storeB.withEmergencyTx(goal, lease, run, signal) : storeA.withEmergencyTx(goal, lease, run, signal);
    },
    noteDelivery(goal: string, lease: unknown, consumer: string, seq: number, signal?: AbortSignal) {
      return goal === GOAL_B ? storeB.noteDelivery(goal, lease, consumer, seq, signal) : storeA.noteDelivery(goal, lease, consumer, seq, signal);
    },
    getGoal: (goal: string) => (goal === GOAL_B ? storeB.getGoal(goal) : storeA.getGoal(goal)),
    acquireLease: (goal: string, who: string, ttl?: number) => (goal === GOAL_B ? storeB.acquireLease(goal, who, ttl) : storeA.acquireLease(goal, who, ttl)),
    renewLease: (goal: string, who: string, epoch: number) => (goal === GOAL_B ? storeB.renewLease(goal, who, epoch) : storeA.renewLease(goal, who, epoch)),
    releaseLease: (goal: string, who: string, epoch: number) => (goal === GOAL_B ? storeB.releaseLease(goal, who, epoch) : storeA.releaseLease(goal, who, epoch)),
    revokeLease: (goal: string, who: string, epoch: number) => (goal === GOAL_B ? storeB.revokeLease(goal, who, epoch) : storeA.revokeLease(goal, who, epoch)),
    takeOverForKill: (goal: string, killId: string, taker: string) => (goal === GOAL_B ? storeB.takeOverForKill(goal, killId, taker) : storeA.takeOverForKill(goal, killId, taker)),
    countRecentEvents: () => storeA.countRecentEvents(),
    readSnapshot: (goal: string) => (goal === GOAL_B ? storeB.readSnapshot(goal) : storeA.readSnapshot(goal)),
    listGoalsToAdvance: () => [] as string[],
  } as unknown as R7Store;
  const ports = livePorts(store, "host-r23", { timeScale: 0.05, schedulerConcurrency: 1 });
  ports.renewLease(GOAL);
  await flushTicks(8);
  // The normal track of Goal A hangs on its first whole-stream read, holding the only normal slot.
  const normalA = ports.advanceGoal(GOAL);
  void normalA.catch(() => {});
  await flushTicks(12);
  expect(aReads).toBe(1);
  // The public kill path: listKillPending -> the kill batch. Its own stream read succeeds (#2),
  // then the readThrough history page inside advanceGoal hangs (#3) past the kill lock budget.
  await pollKillSlot(ports as never);
  await flushTicks(30);
  await sleep(80);
  // The hung normal batch was quarantined: its slot is free, so Goal B advances while Goal A's
  // normal read (#1) never settles.
  const normalB = ports.advanceGoal(GOAL_B);
  await Promise.race([normalB, sleep(500)]);
  expect(storeB.state.cursor).toBe(1);
  // The next kill poll takes over on a newer epoch and commits the kill stop.
  await pollKillSlot(ports as never);
  await flushTicks(40);
  await sleep(80);
  const stopped = stoppedRows(storeA);
  expect(stopped).toHaveLength(1);
  expect((stopped[0]?.payload as { reason?: string }).reason).toBe("kill_switch");
  // The kill batch steps operator.kill and cascades goal.stopped + the kill stop command.
  expect(storeA.state.cursor).toBe(4);
  expect(storeA.leaseOf(GOAL)).toBe(3);
  // A late wake of the fenced kill read writes nothing.
  releaseThirdRead([...storeA.state.events]);
  await flushTicks(20);
  expect(stoppedRows(storeA)).toHaveLength(1);
  expect(storeA.violations).toEqual([]);
});

// R23-02: three consecutive resumeKill(kill_id) calls hang; the timed-out calls are aborted and,
// under real C2 semantics, an aborted call SETTLES (rejects Aborted), freeing its pending-cap slot so
// a recovered store is probed again after cooldown — the kill_id is never permanently blacklisted
// (A1 #2 / A2 C-04, C4-KILL-04). A connection that ignores abort stays capped (R24-05a).
it("R23-02 a recovered store completes the kill on the 4th scan after 3 hung resumeKill calls", async () => {
  let now = Date.parse("2026-01-01T00:00:10.000Z");
  let call = 0;
  let completed = 0;
  let settledAborted = 0;
  const signals: Array<{ aborted: boolean }> = [];
  const store = {
    listIncompleteKills: () => [{ kill_id: KILL, registered_at: "2026-01-01T00:00:00.000Z" }],
    resumeKill(killId: string, opts?: { signal?: { aborted: boolean; addEventListener?: (type: string, listener: () => void) => void } }) {
      expect(killId).toBe(KILL);
      call += 1;
      const signal = opts?.signal ?? { aborted: false };
      signals.push(signal);
      // R28-03: real C2 enforces its OWN 5s per-Goal budget (250ms at timeScale 0.05) and settles
      // (Aborted) when it expires — the host no longer cancels the write at that budget.
      if (call <= 3) {
        const budget = AbortSignal.timeout(250);
        return new Promise<void>((_, reject) => {
          let settled = false;
          const settle = (): void => {
            if (settled) return;
            settled = true;
            settledAborted += 1;
            reject(Object.assign(new Error("aborted"), { code: "Aborted" }));
          };
          budget.addEventListener("abort", settle);
          opts?.signal?.addEventListener?.("abort", settle);
        });
      }
      completed += 1;
      return Promise.resolve();
    },
    timeScale: 0.05,
    nowMs: () => now,
  };
  // Each hung call settles (Aborted) at C2's own per-Goal budget before the clock moves on, freeing
  // its pending-cap slot; the host's local wait only paces the caller.
  for (let scan = 0; scan < 3; scan += 1) {
    await resumeIncomplete(store, now);
    await sleep(300);
    now += 70;
  }
  await resumeIncomplete(store, now);
  expect(call).toBe(4);
  expect(completed).toBe(1);
  expect(signals).toHaveLength(4);
  expect(settledAborted, "each hung call settled at C2's own per-Goal budget").toBe(3);
  expect(signals.every((signal) => signal.aborted === false), "the host never cancels a write inside C2's budget").toBe(true);
});

const LIVE_FACTS = { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };

function hostBase(overrides: Record<string, unknown>) {
  return {
    holder: "host-r23",
    runningCount: () => 0,
    recover: () => Promise.resolve({ kind: "complete", drafts: [] }),
    assertLive: () => LIVE_FACTS,
    releaseClaim: () => {},
    listGoalsToAdvance: () => [],
    writeHeartbeat() {},
    listKillPending: () => [],
    takeOverForKill() {},
    advance() {},
    listIncompleteKills() { return []; },
    resumeKill() {},
    onExecutorError: () => {},
    scheduleTimer: () => () => {},
    ...overrides,
  };
}

// R23-03a: a rearmed outbox (new claim generation / rearm_count) must overwrite the sticky `done`
// record with its newer running/pending status, so a terminal Goal's scope is NOT disposed while
// the rearmed command is still pending (A1 #3 / A2 C-05, C4-DSP-09).
it("R23-03a done -> rearmed -> pending holds the terminal scope until the rearm completes", async () => {
  const { createOrchestrationHost } = await import("../../../../src/orchestration/application/host.js");
  const timeline: string[] = [];
  const completed: string[] = [];
  let terminal = false;
  const tok1 = { goal_id: GOAL, goalId: GOAL, kind: "start_worker", attempts: 1, outbox_id: OUTBOX, claim_token: "tok1", task_id: TASK };
  const tok2 = { ...tok1, claim_token: "tok2", attempts: 2, rearm_count: 1 };
  const tok3 = { ...tok1, claim_token: "tok3", attempts: 3, rearm_count: 2 };
  const queue = [tok1, tok2, tok3];
  let claimIndex = 0;
  const outcomeFor = (cmd: { claim_token: string }) =>
    (cmd.claim_token === "tok2" ? { kind: "retry", error: "transient" } : { kind: "complete", drafts: [] });
  let registered = false;
  const registerOnce = (ctx: { scope: { register: (r: unknown) => void } }) => {
    if (registered) return;
    registered = true;
    ctx.scope.register({ type: "process", id: "p1", end: () => timeline.push("end:p1") });
  };
  const host = createOrchestrationHost(hostBase({
    claim: (lane: string) => (lane === "normal" && claimIndex < queue.length ? queue[claimIndex++] : undefined),
    execute: (cmd: { claim_token: string }, ctx: { scope: { register: (r: unknown) => void } }) => {
      registerOnce(ctx);
      return Promise.resolve(outcomeFor(cmd));
    },
    recover: (cmd: { claim_token: string }, ctx: { scope: { register: (r: unknown) => void } }) => {
      registerOnce(ctx);
      return Promise.resolve(outcomeFor(cmd));
    },
    cleanup: () => ({ confirmed_gone: true }),
    confirmGone: () => true,
    failCommand: async () => ({ ok: true, state: "pending" }),
    completeCommand: (_o: string, token: string) => {
      completed.push(token);
      return Promise.resolve({ ok: true });
    },
    readGoalTerminal: () => (terminal ? "stopped" : undefined),
  }) as never);
  // tok1 completes done while the Goal is not terminal yet: nothing disposes.
  host.doorbell();
  await flushTicks(20);
  expect(completed).toEqual(["tok1"]);
  expect(timeline).toEqual([]);
  terminal = true;
  // C2 rearms the outbox: tok2 (rearm_count 1) claims and retries pending. The newer status must
  // overwrite done, so the terminal scope stays held.
  host.doorbell();
  await flushTicks(30);
  expect(timeline, "the rearmed pending command holds the terminal scope").toEqual([]);
  // tok3 (rearm_count 2) completes the outbox: the scope disposes exactly once.
  host.doorbell();
  await flushTicks(30);
  expect(completed).toEqual(["tok1", "tok3"]);
  expect(timeline).toEqual(["end:p1"]);
  host.closeClaims();
}, 6_000);

// R23-03b: done -> rearmed -> dead(worker_unconfirmed, confirmed_gone:false) must hold the terminal
// Goal scope and review copy until the process is confirmed gone (A1 #3 / A2 C-05, C4-DSP-08/09).
it("R23-03b done -> rearmed -> dead(worker_unconfirmed) holds the scope until confirmation", async () => {
  const { createOrchestrationHost } = await import("../../../../src/orchestration/application/host.js");
  const timeline: string[] = [];
  const completed: string[] = [];
  let terminal = false;
  const tok1 = { goal_id: GOAL, goalId: GOAL, kind: "start_worker", attempts: 1, outbox_id: OUTBOX, claim_token: "tok1", task_id: TASK };
  const tok2 = { ...tok1, claim_token: "tok2", attempts: 2, rearm_count: 1 };
  const tok3 = { goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1, outbox_id: OUTBOX, claim_token: "tok3", task_id: TASK, rearm_count: 2 };
  const normalQueue = [tok1, tok2];
  let normalIndex = 0;
  let stopClaimed = false;
  let allowStop = false;
  const outcomeFor = (cmd: { claim_token: string }) =>
    (cmd.claim_token === "tok2"
      ? { kind: "dead", error_code: "worker_unconfirmed", error: "worker unconfirmed" }
      : { kind: "complete", drafts: [] });
  let registered = false;
  const registerOnce = (ctx: { scope: { register: (r: unknown) => void } }) => {
    if (registered) return;
    registered = true;
    ctx.scope.register({ type: "process", id: "p1", end: () => timeline.push("end:p1") });
  };
  const host = createOrchestrationHost(hostBase({
    claim: (lane: string) => {
      if (lane === "normal" && normalIndex < normalQueue.length) return normalQueue[normalIndex++];
      if (lane === "stop" && allowStop && !stopClaimed) { stopClaimed = true; return tok3; }
      return undefined;
    },
    execute: (cmd: { claim_token: string }, ctx: { scope: { register: (r: unknown) => void } }) => {
      registerOnce(ctx);
      return Promise.resolve(outcomeFor(cmd));
    },
    recover: (cmd: { claim_token: string }, ctx: { scope: { register: (r: unknown) => void } }) => {
      registerOnce(ctx);
      return Promise.resolve(outcomeFor(cmd));
    },
    cleanup: (cmd: { claim_token: string }) => ({ confirmed_gone: cmd.claim_token !== "tok2" }),
    confirmGone: (cmd: { claim_token: string }) => cmd.claim_token !== "tok2",
    failCommand: async () => ({ ok: true, state: "dead" }),
    completeCommand: (_o: string, token: string) => {
      completed.push(token);
      return Promise.resolve({ ok: true });
    },
    readGoalTerminal: () => (terminal ? "stopped" : undefined),
  }) as never);
  // tok1 completes done while the Goal is not terminal yet: nothing disposes.
  host.doorbell();
  await flushTicks(20);
  expect(completed).toEqual(["tok1"]);
  expect(timeline).toEqual([]);
  terminal = true;
  // tok2 rearms and dies worker_unconfirmed (cleanup unconfirmed): the newer dead record must
  // overwrite done and hold the scope.
  host.doorbell();
  await flushTicks(30);
  expect(timeline, "the unconfirmed rearmed dead command holds the terminal scope").toEqual([]);
  // tok3 (stop_worker for the same task) completes and confirms the process gone: dispose once.
  allowStop = true;
  host.doorbell();
  await flushTicks(30);
  expect(completed).toEqual(["tok1", "tok3"]);
  expect(timeline).toEqual(["end:p1"]);
  host.closeClaims();
}, 6_000);

// R23-04: a late assertLive live:false answer (after the bounded LIVENESS wait, before the query
// timeout) must reclaim the local execution slot idempotently across 4 DISTINCT outbox stop
// commands, while the unconfirmed Goal scope stays held; a permanently hung query is aborted at
// the bounded query timeout and a later tick probes fresh (A1 #4 / A2 C-03, C4-DSP-01/08).
it("R23-04 late live:false reclaims 4 distinct stop slots and a hung probe recovers on a later tick", async () => {
  const { createOrchestrationHost } = await import("../../../../src/orchestration/application/host.js");
  const heldSlots = new Set<string>();
  const released: string[] = [];
  const completed: string[] = [];
  const timeline: string[] = [];
  const probeCalls = new Map<string, number>();
  const probeSignals = new Map<string, Array<{ aborted: boolean }>>();
  const stopCmd = (n: number) => ({
    goal_id: GOAL, goalId: GOAL, kind: "stop_worker", attempts: 1,
    outbox_id: `outbox-${n}`, claim_token: `tok${n}`, task_id: TASK,
  });
  const queue = [stopCmd(1), stopCmd(2), stopCmd(3), stopCmd(4), stopCmd(5), stopCmd(6)];
  let claimIndex = 0;
  const host = createOrchestrationHost(hostBase({
    maxWorkers: 2,
    claim: (lane: string) => {
      if (lane !== "stop" || claimIndex >= queue.length) return undefined;
      const next = queue[claimIndex++];
      heldSlots.add(next.claim_token);
      return next;
    },
    runningCount: (lane: string) => (lane === "stop" ? heldSlots.size : 0),
    execute: (_cmd: unknown, ctx: { scope: { register: (r: unknown) => void } }) => {
      ctx.scope.register({ type: "process", id: "p1", end: () => timeline.push("end:p1") });
      return Promise.resolve({ kind: "complete", drafts: [] });
    },
    cleanup: () => ({ confirmed_gone: true }),
    confirmGone: () => true,
    assertLive: (cmd: { claim_token: string }, opts?: { signal?: { aborted: boolean } }) => {
      const token = cmd.claim_token;
      if (token === "tok5") return Promise.resolve(LIVE_FACTS);
      const n = (probeCalls.get(token) ?? 0) + 1;
      probeCalls.set(token, n);
      const signals = probeSignals.get(token) ?? [];
      if (opts?.signal) signals.push(opts.signal);
      probeSignals.set(token, signals);
      if (token === "tok6" && n === 1) return new Promise<never>(() => {});
      const delay = token === "tok6" ? 10 : 80;
      return new Promise((resolve) => { globalThis.setTimeout(() => resolve({ ...LIVE_FACTS, live: false }), delay); });
    },
    completeCommand: (_o: string, token: string) => {
      if (token === "tok5") {
        completed.push(token);
        heldSlots.delete(token);
        return Promise.resolve({ ok: true });
      }
      return new Promise<never>(() => {});
    },
    failCommand: async () => ({ ok: true }),
    releaseClaim: (cmd: { claim_token: string }) => {
      released.push(cmd.claim_token);
      heldSlots.delete(cmd.claim_token);
    },
    readGoalTerminal: () => "stopped",
    timeScale: 0.05,
  }) as never);
  // Fill all four stop slots with DISTINCT outbox commands; each settlement receipt hangs.
  for (let i = 0; i < 4; i += 1) {
    host.doorbell();
    await flushTicks(10);
  }
  expect(heldSlots.size).toBe(4);
  // The probe's bounded wait (50 ms) expires before assertLive answers (80 ms); the late
  // live:false answer must still reclaim every local slot.
  host.tick(Date.now());
  await sleep(150);
  expect(released.sort(), "all 4 distinct stop slots reclaimed by the late answer").toEqual(["tok1", "tok2", "tok3", "tok4"]);
  expect(heldSlots.size).toBe(0);
  expect(timeline, "the unconfirmed Goal scope stays held").toEqual([]);
  // A subsequent kill stop command is claimed and completed.
  host.doorbell();
  await flushTicks(20);
  expect(completed).toEqual(["tok5"]);
  // A permanently hung query (tok6) is aborted at the bounded query timeout (250 ms); a later
  // tick issues a fresh probe that recovers the slot.
  host.doorbell();
  await flushTicks(10);
  expect(heldSlots.has("tok6")).toBe(true);
  host.tick(Date.now());
  await sleep(320);
  expect(probeSignals.get("tok6")?.[0]?.aborted, "the hung query is aborted at the query timeout").toBe(true);
  host.tick(Date.now());
  await sleep(60);
  expect(released, "the recovered probe reclaims the hung slot").toContain("tok6");
  expect(probeCalls.get("tok6")).toBe(2);
  host.closeClaims();
}, 8_000);

// R23-05a: a kill that quarantines a hung batch chain fences the epoch AND bumps the chain
// generation. A guard catch-up queued on the old chain must write 0 events when it wakes on the
// new epoch (A1 #5 / A2 C-02, C4-GRD-02).
it("R23-05a a detached old-chain guard wake-up writes 0 events on the new epoch", async () => {
  const base = r7Store({
    events: [event(1, "goal.received", { objective: "g", limits_snapshot: { guard_delivery_max: 1 } }), event(2, "worker.output", { task_id: TASK })],
    cursor: 0,
    deliveryCounts: [1, 1, 1, 1, 1, 1, 1, 1],
  });
  let holdCommit = false;
  let releaseGate: () => void = () => {};
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  let notifyInCommit: () => void = () => {};
  const inCommit = new Promise<void>((resolve) => { notifyInCommit = resolve; });
  const store = {
    ...base,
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
        if (holdCommit && wrote) { holdCommit = false; notifyInCommit(); await gate; }
        return result;
      }, signal);
    },
  } as unknown as R7Store;
  let guardArmed = false;
  let hitOnce = true;
  const machine = {
    ...killDomain(),
    detectRunaway() {
      // R36-03 evaluates this during the establishing advance. Stay quiet until the hung commit below.
      if (!guardArmed || !hitOnce) return null;
      hitOnce = false;
      return { detector: "repeat_tool_signature", level: "warn", observed: 1, threshold: 1, task_id: null, turn_id: null };
    },
  };
  const ports = livePorts(store, "host-r23", { timeScale: 0.05, machine });
  ports.renewLease(GOAL);
  await flushTicks(6);
  await ports.advanceGoal(GOAL);
  await flushTicks(20);
  expect(base.state.cursor).toBe(2);
  guardArmed = true;
  base.commitEvents([event(3, "worker.output", { task_id: TASK })]);
  holdCommit = true;
  const normal = ports.advanceGoal(GOAL);
  void normal.catch(() => {});
  await inCommit;
  // The kill event arrives after the normal batch is held mid-commit (its backlog is only seq 3).
  base.commitEvents([event(4, "operator.kill", { kill_id: KILL })]);
  const guard = ports.detectRunaway();
  void guard.catch(() => {});
  await flushTicks(10);
  // The kill quarantines the hung chain (normal + queued guard), fences epoch 1, bumps chainGen.
  const kill = ports.advance(GOAL, undefined, KILL);
  void kill.catch(() => {});
  await flushTicks(30);
  await sleep(60);
  // The first attempt spent its budget on the chain wait; the next poll takes over and commits.
  const kill2 = ports.advance(GOAL, undefined, KILL);
  void kill2.catch(() => {});
  await flushTicks(40);
  await sleep(60);
  expect(stoppedRows(base), "the kill stop commits on the newer epoch").toHaveLength(1);
  // Release the held normal commit: the old epoch is fenced (0 writes) and the old guard's chain
  // generation is stale (0 writes).
  releaseGate();
  await flushTicks(60);
  await sleep(40);
  expect(base.state.events.filter((row) => row.type === "guard.escalated"), "the detached guard writes nothing").toHaveLength(0);
  expect(base.state.deadLetters).toEqual([]);
  expect(stoppedRows(base)).toHaveLength(1);
  expect(base.violations).toEqual([]);
}, 8_000);

// R23-05b: a turn's noteDeliveries must not double-count a seq an interleaved batch already
// committed under the Goal row lock (A1 #5 / A2 C-02, C4-TURN-03).
it("R23-05b turn noteDeliveries does not double-count a seq an interleaved batch committed", async () => {
  const base = r7Store({
    events: [event(1, "goal.received", { objective: "g", limits_snapshot: { guard_delivery_max: 1 } })],
    cursor: 0,
  });
  const deliveries = new Map<number, number>();
  let holdCommit = false;
  let releaseGate: () => void = () => {};
  const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
  let notifyInCommit: () => void = () => {};
  const inCommit = new Promise<void>((resolve) => { notifyInCommit = resolve; });
  let turnArmed = false;
  let releaseReadGate: () => void = () => {};
  const readGate = new Promise<void>((resolve) => { releaseReadGate = resolve; });
  let notifyTurnRead: () => void = () => {};
  const turnRead = new Promise<void>((resolve) => { notifyTurnRead = resolve; });
  const store = {
    ...base,
    readEvents(goal: string, afterSeq = 0, limit = 500) {
      if (turnArmed && afterSeq === 1 && limit === 500) {
        notifyTurnRead();
        return readGate.then(() => base.readEvents(goal, afterSeq, limit));
      }
      return base.readEvents(goal, afterSeq, limit);
    },
    noteDelivery(goal: string, lease: unknown, consumer: string, seq: number, signal?: AbortSignal) {
      const count = (deliveries.get(seq) ?? 0) + 1;
      deliveries.set(seq, count);
      return base.noteDelivery(goal, lease, consumer, seq, signal).then(() => ({ count, consumed: base.state.cursor >= seq }));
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
        if (holdCommit && wrote) { holdCommit = false; notifyInCommit(); await gate; }
        return result;
      }, signal);
    },
  } as unknown as R7Store;
  const turnMachine = {
    rehydrate() { return { phase: "working" }; },
    step(state: unknown) { return { state, effects: [] }; },
    projection() { return { state: "working", needs_turn: true }; },
    detectRunaway: formalDetectRunaway,
    allowedTools: formalAllowedTools,
    emergencyStop() { return []; },
  };
  const ports = livePorts(store, "host-r23", { timeScale: 1, machine: turnMachine });
  ports.renewLease(GOAL);
  await flushTicks(6);
  holdCommit = true;
  const normal = ports.advanceGoal(GOAL);
  void normal.catch(() => {});
  await inCommit;
  turnArmed = true;
  releaseGate();
  // The batch commits cursor 1 (last_seq 1, so no catch-up loop); the turn starts and its fresh
  // stream read is held. While it is held, seq 2 arrives AND an interleaved batch notes seq 2 and
  // commits cursor 2 under the Goal row lock.
  await turnRead;
  base.commitEvents([event(2, "worker.output", { task_id: TASK })]);
  await store.noteDelivery(GOAL, { holder: "host-r23", epoch: 1 }, "scheduler", 2);
  await base.withGoalTx(GOAL, { holder: "host-r23", epoch: 1 }, (tx) => (tx as { advanceCursor: (c: string, s: number) => unknown }).advanceCursor("scheduler", 2));
  releaseReadGate();
  await flushTicks(60);
  await sleep(40);
  expect(deliveries.get(2), "the turn does not note seq 2 a second time").toBe(1);
  expect(base.state.deadLetters, "no false delivery_count dead-letter").toEqual([]);
  expect(base.violations).toEqual([]);
}, 8_000);

const breachMachine = () => ({
  rehydrate() { return {}; },
  step(state: unknown) { return { state, effects: [] }; },
  detectRunaway: formalDetectRunaway,
  allowedTools: formalAllowedTools,
  emergencyStop() {
    return { events: [{ type: "goal.stopped", reason: "internal_error", summary: "delivery_count 2", side_effects: [] }] };
  },
});

// R23-05c: fail-closed L3 cursor verification before EmergencyTx (A1 #5 / A2 C-02, C4-SCH-03c).
it("R23-05c an equal-cursor interleaved commit makes the delivery breach stale (0 EmergencyTx writes)", async () => {
  const base = r7Store({
    events: [event(1, "goal.received", { objective: "g", limits_snapshot: { guard_delivery_max: 1 } }), event(2, "worker.output", { task_id: TASK })],
    cursor: 0,
  });
  let emergencyOpened = 0;
  let fired = false;
  let adapter2: ReturnType<typeof createFrozenAdvanceStore>;
  const stepMachine = { rehydrate() { return {}; }, step(state: unknown) { return { state, effects: [] }; }, project() { return {}; } };
  const store = {
    ...base,
    readEvents(goal: string, afterSeq = 0, limit = 500) {
      if (!fired && limit === 5) {
        fired = true;
        // An interleaved batch commits cursor 2 through a SECOND adapter of the SAME store.
        return Promise.resolve(advanceGoal(
          { goal_id: GOAL, cursor: 0, last_seq: 2, kill_requested: false } as never,
          adapter2 as never,
          stepMachine as never,
        )).then(() => base.readEvents(goal, afterSeq, limit));
      }
      return base.readEvents(goal, afterSeq, limit);
    },
    withEmergencyTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: AbortSignal) {
      emergencyOpened += 1;
      return base.withEmergencyTx(goal, lease, run, signal);
    },
  } as unknown as R7Store;
  const lease = await base.acquireLease(GOAL, "host-r23");
  adapter2 = createFrozenAdvanceStore(store, { holder: "host-r23", epoch: lease!.epoch });
  const adapter1 = createFrozenAdvanceStore(store, { holder: "host-r23", epoch: lease!.epoch });
  const head = { goal_id: GOAL, cursor: 0, last_seq: 2, kill_requested: false, limits: { guard_delivery_max: 1 } };
  const breach = { detector: "delivery_count", observed: 2, threshold: 1, seq: 2 };
  const outcome = await emergencyStopForBreach(head as never, adapter1 as never, breachMachine() as never, breach);
  expect(emergencyOpened, "the equal-cursor re-check never opens the EmergencyTx").toBe(0);
  expect(outcome.stale).toBe(true);
  expect(base.state.deadLetters).toEqual([]);
  expect(base.violations).toEqual([]);
}, 6_000);

it("R23-05c missing getCursor / missing withGoalTx / uncoded withGoalTx throw all fail closed (0 EmergencyTx writes)", async () => {
  const rows = [event(1, "goal.received", { objective: "g" }), event(2, "worker.output", { task_id: TASK })];
  const head = { goal_id: GOAL, cursor: 0, last_seq: 2, kill_requested: false, limits: { guard_delivery_max: 1 } };
  const breach = { detector: "delivery_count", observed: 2, threshold: 1, seq: 2 };
  const facts = { open_worker_tasks: [], active_timer_keys: [] };
  // missing tx.getCursor
  let openedA = 0;
  const noCursor = {
    readEvents: () => rows,
    noteDelivery: () => ({ count: 2 }),
    readEmergencyFacts: () => facts,
    withGoalTx: (_g: string, run: (tx: Record<string, unknown>) => unknown) => run({}),
    withEmergencyTx: () => { openedA += 1; },
  };
  await expect(emergencyStopForBreach(head as never, noCursor as never, breachMachine() as never, breach))
    .rejects.toMatchObject({ code: "StoreUnavailable" });
  expect(openedA).toBe(0);
  // missing withGoalTx
  let openedB = 0;
  const noTx = {
    readEvents: () => rows,
    noteDelivery: () => ({ count: 2 }),
    readEmergencyFacts: () => facts,
    withEmergencyTx: () => { openedB += 1; },
  };
  await expect(emergencyStopForBreach(head as never, noTx as never, breachMachine() as never, breach))
    .rejects.toMatchObject({ code: "StoreUnavailable" });
  expect(openedB).toBe(0);
  // uncoded withGoalTx throw
  let openedC = 0;
  const uncoded = {
    readEvents: () => rows,
    noteDelivery: () => ({ count: 2 }),
    readEmergencyFacts: () => facts,
    withGoalTx: () => { throw new Error("boom"); },
    withEmergencyTx: () => { openedC += 1; },
  };
  await expect(emergencyStopForBreach(head as never, uncoded as never, breachMachine() as never, breach))
    .rejects.toThrow("boom");
  expect(openedC).toBe(0);
}, 6_000);

// R23-06: wire the frozen C5 signatures (C5-GV-01, C5-FAC-01, C5-CTX-01/02/03) through
// resolveUpstreamPorts + wireLiveHost (A1 #6 / A2 C-06).
function c5Domain() {
  return {
    Goal: { rehydrate: () => ({}) },
    step: () => ({ state: {}, effects: [] }),
    projection: () => ({ state: "working", needs_turn: false }),
    detectRunaway: formalDetectRunaway,
    allowedTools: formalAllowedTools,
    emergencyStop: () => [],
    check: () => ({ allow: true, flags: [] }),
  };
}
function c5Reasoning(log: string[], capture: Record<string, unknown[]>, omit: string[] = []) {
  const reasoning: Record<string, unknown> = {
    ContextBuilder: class {
      constructor(deps: Record<string, unknown>) {
        (capture["constructDeps"] ??= []).push(deps);
        log.push("builder.construct");
      }
      async build() { return { prompt_version: "p", system: "s", user: "u" }; }
    },
    AgentRuntimeFactory: {
      create: (kind: string, config: unknown) => {
        (capture["runtimeConfigs"] ??= []).push({ kind, config });
        log.push(`runtime.create:${kind}`);
        return {
          runtime: { async runTurn() { return {}; } },
          start: () => { log.push("runtime.start"); },
          dispose: () => { log.push("runtime.dispose"); },
        };
      },
    },
    LLMProviderFactory: {
      create: (kind: string, config: unknown) => {
        (capture["providerConfigs"] ??= []).push({ kind, config });
        log.push(`provider.create:${kind}`);
        return {
          provider: { async countInputTokens() { return 0; }, async stream() {} },
          start: () => { log.push("provider.start"); },
          dispose: () => { log.push("provider.dispose"); },
        };
      },
    },
    createStoreGoalView: (args: unknown) => {
      (capture["goalViewArgs"] ??= []).push(args);
      log.push("goalView.create");
      return { getGoal: async () => null, readEvents: async () => [] };
    },
    createStoreTurnIndex: (args: unknown) => {
      (capture["turnIndexArgs"] ??= []).push(args);
      log.push("turnIndex.create");
      return {};
    },
    createPromptStore: () => {
      log.push("promptStore.create");
      return { load: async () => { log.push("prompt.load"); return { prompt_version: "p", system_template: "s", tool_descriptions: {} }; } };
    },
    createFileTrustedLockReader: () => {
      log.push("trustedLock.create");
      return { read: async () => null };
    },
    // R24-06: the shared breaker registry the frozen C5 config requires (C5-LLM-02d).
    createBreakerRegistry: () => {
      log.push("breakers.create");
      return { forProvider: () => ({ allow: () => true, record: () => {} }) };
    },
  };
  for (const key of omit) delete reasoning[key];
  return reasoning;
}
function wireC5(reasoning: unknown, runtime: { kind: string; config?: unknown }, extra: Record<string, unknown> = {}) {
  const base = r7Store({ events: [event(1, "goal.received", { objective: "g", tenant_id: "tenant-9" })], cursor: 0 });
  const ports = resolveUpstreamPorts({
    store: { EventStoreFactory: { create: () => base } },
    domain: c5Domain(),
    reasoning,
    execution: {},
    review: {},
  });
  const wired = wireLiveHost({
    domain: ports.domain,
    executorFactories: fakeExecutorFactoryEntries(),
    executor: { implementation: "fake", config: {} },
    runtime,
    faults: { hit() {}, async pause() {} },
    holder: "host-r23",
    storeKind: "fake",
    storeConfig: { tenant_id: "tenant-9" },
    knownSecrets: [],
    timeScale: 1,
    ...extra,
  } as never);
  return { wired, base };
}

it("R23-06a pi runtime gets the single-object GoalView, a created provider, secrets, logger and promptStore", async () => {
  const log: string[] = [];
  const capture: Record<string, unknown[]> = {};
  const secretProvider = { get: (name: string) => (name === "ANTHROPIC_API_KEY" ? "sk-test" : undefined), allValues: () => ["sk-test"] };
  const { wired, base } = wireC5(c5Reasoning(log, capture), { kind: "pi", config: { llm_provider: "anthropic", llm_model: "claude-x" } }, { secretProvider });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  const gv = (capture["goalViewArgs"]?.[0] ?? {}) as Record<string, unknown>;
  expect(gv["events"], "C5-GV-01 single-object events").toBe(base);
  expect(gv["artifacts"], "C5-GV-01 single-object artifacts").toBe(base);
  expect(gv["tenant_id"]).toBe("tenant-9");
  expect(gv["secrets"], "the real secret provider flows to the GoalView").toBe(secretProvider);
  expect(log).toContain("provider.create:anthropic");
  expect((capture["providerConfigs"]?.[0] as { kind: string }).kind).toBe("anthropic");
  const rc = (capture["runtimeConfigs"]?.[0] ?? {}) as { kind: string; config: Record<string, unknown> };
  expect(rc.kind).toBe("pi");
  expect(rc.config["provider"], "the created provider is passed").toBeDefined();
  expect(rc.config["goalView"]).toBeDefined();
  expect(rc.config["secrets"]).toBe(secretProvider);
  expect(rc.config["logger"], "a C5 logger is passed").toBeDefined();
  expect(rc.config["promptStore"], "the prompt store is passed").toBeDefined();
  expect(log).toContain("prompt.load");
  expect(log).toContain("provider.start");
  await wired.host.shutdown();
  await flushTicks(20);
  expect(log).toContain("provider.dispose");
}, 8_000);

it("R23-06b scripted runtime gets a store TurnIndex, GoalView, promptStore and scripted provider", async () => {
  const log: string[] = [];
  const capture: Record<string, unknown[]> = {};
  const { wired, base } = wireC5(c5Reasoning(log, capture), { kind: "scripted", config: { script_path: "script.json" } });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  expect(log).toContain("turnIndex.create");
  const ti = (capture["turnIndexArgs"]?.[0] ?? {}) as Record<string, unknown>;
  expect(ti["events"]).toBe(base);
  expect(ti["tenant_id"]).toBe("tenant-9");
  expect(log).toContain("provider.create:scripted");
  const rc = (capture["runtimeConfigs"]?.[0] ?? {}) as { kind: string; config: Record<string, unknown> };
  expect(rc.kind).toBe("scripted");
  expect(rc.config["turnIndex"]).toBeDefined();
  expect(rc.config["goalView"]).toBeDefined();
  expect(rc.config["promptStore"]).toBeDefined();
  expect(rc.config["script_path"]).toBe("script.json");
  await wired.host.shutdown();
}, 8_000);

it("R23-06c startup refuses cleanly when a required C5 factory/helper is missing", async () => {
  const noGoalView = wireC5(c5Reasoning([], {}, ["createStoreGoalView"]), { kind: "pi", config: {} });
  expect(noGoalView.wired.ok).toBe(false);
  if (!noGoalView.wired.ok) expect(noGoalView.wired.detail).toContain("NotImplemented");
  const noPrompt = wireC5(c5Reasoning([], {}, ["createPromptStore"]), { kind: "scripted", config: {} });
  expect(noPrompt.wired.ok).toBe(false);
  if (!noPrompt.wired.ok) expect(noPrompt.wired.detail).toContain("NotImplemented");
  const noProvider = wireC5(c5Reasoning([], {}, ["LLMProviderFactory"]), { kind: "pi", config: {} });
  expect(noProvider.wired.ok).toBe(false);
  if (!noProvider.wired.ok) expect(noProvider.wired.detail).toContain("NotImplemented");
  const noTurnIndex = wireC5(c5Reasoning([], {}, ["createStoreTurnIndex"]), { kind: "scripted", config: {} });
  expect(noTurnIndex.wired.ok).toBe(false);
  if (!noTurnIndex.wired.ok) expect(noTurnIndex.wired.detail).toContain("NotImplemented");
}, 8_000);

it("R23-06d an invalid prompt resource fails startup with exit 78", async () => {
  const log: string[] = [];
  const capture: Record<string, unknown[]> = {};
  const reasoning = c5Reasoning(log, capture) as Record<string, unknown>;
  reasoning["createPromptStore"] = () => ({
    load: () => Promise.reject(Object.assign(new Error("PromptStartupError: prompts_dir missing"), { exitCode: 78 })),
  });
  const { wired } = wireC5(reasoning, { kind: "scripted", config: {} });
  expect(wired.ok).toBe(true);
  if (!wired.ok) return;
  let code: number | undefined;
  try {
    await wired.started;
  } catch (error) {
    code = (error as { exitCode?: number }).exitCode;
  }
  expect(code, "PromptStartupError propagates exit 78").toBe(78);
}, 8_000);
