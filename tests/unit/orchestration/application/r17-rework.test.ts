// R17: dual-Codex REWORK regressions R17-01..R17-06.
// Frozen C2 shapes only: listKillPending() → goal_id[], enqueueCommand → {outbox_id, duplicate, rearmed}.
import { afterEach, expect, it, vi } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { emitTaskCreatedDraft, flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { GOAL, KILL, OUTBOX, OUTBOX_B, OUTBOX_C, TASK } from "./r7-ids.js";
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

const LOOPY_HEAD_LIMITS = {
  guard_delivery_max: 10_000,
  guard_causation_depth_max: 10_000,
  guard_events_per_minute_max: 10_000,
};

const OUTBOX_D = "o_01ARZ3NDEKTSV4RRFFQ69G5FDV";
const OUTBOX_E = "o_01ARZ3NDEKTSV4RRFFQ69G5FEV";

/** C3 double whose kill exit emits a C1-valid goal.stopped and the kill-keyed stop command. */
function killDomain() {
  return {
    rehydrate(seen: R7Event[]) {
      const killed = seen.some((row) => row.type === "operator.kill");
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
        contextBuilder: { build() { return { prompt_version: "p17", system: "s", user: "u" }; } },
        holder,
        timeScale: 1,
        ...extra,
      },
      { wake: () => undefined, unsubs: [] },
    ),
  );
}

// R17-01a: frozen goal_id[] kill list + a blocked acquireLease must not stall the kill slot.
it("R17-01a pollKillSlot takes over directly when acquireLease would block on the old holder", async () => {
  const { pollKillSlot } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["pollKillSlot"]);
  let acquireCalls = 0;
  const base = r7Store({
    events: [RECEIVED, event(2, "operator.kill", { scope: "goal", kill_id: KILL })],
    cursor: 0,
    goal: { kill_requested: true },
    takeoverEpoch: 11,
  });
  const store = {
    ...base,
    // Frozen C2 shape: goal_id[] with no lease_holder.
    listKillPending: () => [GOAL],
    acquireLease() {
      acquireCalls += 1;
      // The old holder's stalled transaction never releases the row lock.
      return new Promise<null>(() => {});
    },
  };
  const domain = killDomain();
  const ports = await livePorts(store, domain, "host-r17");
  await pollKillSlot(ports);
  await flushTicks(30);
  expect(acquireCalls, "acquireLease must not be awaited for a kill without a local epoch").toBe(0);
  expect(store.calls.takeOvers).toEqual([{ goalId: GOAL, killId: KILL, taker: "host-r17" }]);
  const stopped = store.state.events.filter((row) => row.type === "goal.stopped");
  expect(stopped.length).toBe(1);
  expect((stopped[0]?.payload as { reason?: string }).reason).toBe("kill_switch");
  expect(store.state.cursor).toBeGreaterThanOrEqual(3);
  expect(ports.heldLeaseEpoch(GOAL)).toBe(11);
}, 3000);

// R17-01b: advanceLive(forKill) without a local writable epoch goes straight to the gated takeover.
it("R17-01b advanceLive forKill takes over without waiting on ensureLease", async () => {
  let acquireCalls = 0;
  const base = r7Store({
    events: [RECEIVED, event(2, "operator.kill", { scope: "goal", kill_id: KILL })],
    cursor: 0,
    goal: { kill_requested: true },
    takeoverEpoch: 11,
  });
  const store = {
    ...base,
    listKillPending: () => [GOAL],
    acquireLease() {
      acquireCalls += 1;
      return new Promise<null>(() => {});
    },
  };
  const domain = killDomain();
  const ports = await livePorts(store, domain, "host-r17");
  await ports.advance(GOAL, undefined, KILL);
  await flushTicks(30);
  expect(acquireCalls).toBe(0);
  expect(store.calls.takeOvers.length).toBe(1);
  expect(store.state.events.some((row) => row.type === "goal.stopped")).toBe(true);
  expect(ports.heldLeaseEpoch(GOAL)).toBe(11);
}, 3000);

// R17-01c: SIGTERM closes the takeover gate; a late receipt is returned and waitTransactions drains it.
it("R17-01c shutdown gates takeover and waitTransactions drains the late takeover receipt", async () => {
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  let takeoverStarted = 0;
  const base = r7Store({
    events: [RECEIVED, event(2, "operator.kill", { scope: "goal", kill_id: KILL })],
    cursor: 0,
    goal: { kill_requested: true },
    takeoverEpoch: 11,
  });
  const store = {
    ...base,
    async acquireLease() {
      return null;
    },
    async takeOverForKill(goal: string, killId: string, taker: string) {
      takeoverStarted += 1;
      await barrier;
      return base.takeOverForKill(goal, killId, taker);
    },
  };
  const domain = killDomain();
  const ports = await livePorts(store, domain, "host-r17");
  const advancing = ports.advance(GOAL, undefined, KILL);
  await flushTicks(8);
  expect(takeoverStarted).toBe(1);
  // SIGTERM: the write gate closes while the takeover receipt is still in flight.
  ports.stopClaiming();
  release();
  await flushTicks(10);
  await ports.waitTransactions();
  expect(store.calls.takeOvers.length).toBe(1);
  // The late epoch must already be returned before releaseLeases reads `held`: the takeover set
  // lease 11, so an undefined lease here proves the gated helper released it during the drain.
  expect(store.leaseOf(GOAL)).toBeUndefined();
  await ports.releaseLeases();
  await advancing;
  expect(store.state.cursor).toBe(0);
  expect(store.state.events.some((row) => row.type === "goal.stopped")).toBe(false);
});

// R17-01d: a LeaseLost caused by the closed write gate must not re-enter the takeover branch.
it("R17-01d advanceBatch LeaseLost after shutdown does not take over again", async () => {
  let release!: () => void;
  const inflight = new Promise<void>((resolve) => { release = resolve; });
  const base = r7Store({
    events: [RECEIVED, event(2, "operator.kill", { scope: "goal", kill_id: KILL })],
    cursor: 0,
    goal: { kill_requested: true },
    takeoverEpoch: 11,
    beforeCommit: () => inflight,
  });
  const domain = killDomain();
  const ports = await livePorts(base, domain, "host-r17");
  const lease = await base.acquireLease(GOAL, "host-r17");
  const advancing = ports.advance(GOAL, lease.epoch, KILL);
  await flushTicks(8);
  expect(base.calls.withGoalTx.length).toBeGreaterThanOrEqual(1);
  ports.stopClaiming();
  release();
  await flushTicks(12);
  await ports.waitAdvances();
  await advancing;
  expect(base.calls.takeOvers.length, "closed write gate must not trigger a new takeover").toBe(0);
  expect(base.state.cursor).toBe(0);
  expect(base.state.events.some((row) => row.type === "goal.stopped")).toBe(false);
});

// R17-02a: three transient settlement failures keep a recoverable slot; recovery claims the next kill.
it("R17-02a stop slots recover after three StoreUnavailable failures and claim the next kill", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  const stopCommand = (outboxId: string, token: string) => ({
    goal_id: GOAL,
    goalId: GOAL,
    kind: "stop_worker",
    attempts: 1,
    outbox_id: outboxId,
    claim_token: token,
    task_id: TASK,
  });
  const stopBatches = [
    [stopCommand(OUTBOX, "tok-1"), stopCommand(OUTBOX_B, "tok-2"), stopCommand(OUTBOX_C, "tok-3"), stopCommand(OUTBOX_D, "tok-4")],
    [stopCommand(OUTBOX_E, "tok-5")],
  ];
  const base = r7Store({ events: [RECEIVED], cursor: 0 });
  let recovered = false;
  let failAttempts = 0;
  const store = {
    ...base,
    // Frozen C2 claims by kind: the normal lanes must not drain the stop batches.
    claimCommands(input: { kinds: readonly string[]; limit: number }) {
      base.calls.claimCommands.push({ kinds: input.kinds, limit: input.limit });
      if (input.kinds.includes("stop_worker")) return Promise.resolve(stopBatches.shift() ?? []);
      return Promise.resolve([]);
    },
    async failCommand(outboxId: string, token: string, failure: unknown) {
      failAttempts += 1;
      if (!recovered) throw Object.assign(new Error("pg down"), { code: "StoreUnavailable" });
      return base.failCommand(outboxId, token, failure);
    },
  };
  let executeCalls = 0;
  const executors = {
    get(kind: string) {
      return {
        kind,
        hard_deadline_ms: 60_000,
        async execute() {
          executeCalls += 1;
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
  };
  const domain = killDomain();
  let host: { doorbell(): void; tick(nowMs: number): unknown } | undefined;
  const ports = await importAllOrFail("src/orchestration/application/live-host-ports.ts", ["buildLiveHostPorts"]).then(({ buildLiveHostPorts }) =>
    buildLiveHostPorts(
      {
        store,
        executors,
        faults: { hit() {}, async pause() {} },
        machine: domain,
        policy: { check() { return { allow: true }; } },
        runtime: { async runTurn() { return {}; } },
        contextBuilder: { build() { return { prompt_version: "p17", system: "s", user: "u" }; } },
        holder: "host-r17",
        maxWorkers: 2,
        timeScale: 1,
      },
      { wake: () => { host?.doorbell(); }, unsubs: [] },
    ),
  );
  host = createOrchestrationHost(ports);
  host.doorbell();
  await flushTicks(80);
  // All four stop slots are claimed and their settlements exhausted their three immediate tries.
  expect(executeCalls).toBe(4);
  expect(failAttempts).toBe(12);
  expect(ports.runningCount("stop")).toBe(4);
  // The database recovers: the same (outbox_id, claim_token) settlements must resolve and free the slots.
  recovered = true;
  host.doorbell();
  host.tick(Date.now());
  await flushTicks(120);
  expect(ports.runningCount("stop"), "recovered settlements must release the stop slots").toBe(0);
  expect(executeCalls, "the next kill's stop_worker must be claimed after recovery").toBe(5);
  expect(base.calls.fail.length).toBe(5);
  expect(new Set(base.calls.fail.map((row) => row.token))).toEqual(new Set(["tok-1", "tok-2", "tok-3", "tok-4", "tok-5"]));
});

// R17-02b (R18-05): a stale_claim receipt releases the execution slot and attempts goal-scope
// disposal, but the scope is retained unless the Goal is terminal AND every command is confirmed
// gone (C4-DSP-08). The disposal reads the authoritative terminal state before the stale note.
it("R17-02b stale_claim settlement clears activeByGoal and attempts goal-scope disposal", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  const sequence: string[] = [];
  let claimed = 0;
  let goneChecks = 0;
  const host = createOrchestrationHost({
    holder: "host-r17",
    renewLease() {},
    advanceGoal() {},
    listGoalsToAdvance() { return []; },
    writeHeartbeat() {},
    listKillPending() { return []; },
    tryLock() { return true; },
    takeOverForKill() {},
    advance() {},
    listIncompleteKills() { return []; },
    resumeKill() {},
    runningCount: () => 0,
    claim(lane: string) {
      if (lane !== "stop" || claimed > 0) return undefined;
      claimed += 1;
      return { goalId: GOAL, goal_id: GOAL, kind: "stop_worker", attempts: 1, outbox_id: OUTBOX, claim_token: "tok-stale", task_id: TASK };
    },
    execute() {
      return Promise.resolve({ kind: "dead", error: "stop failed", error_code: "executor_failed" });
    },
    recover() {
      return Promise.resolve({ kind: "dead", error: "stop failed" });
    },
    confirmGone() { goneChecks += 1; return true; },
    failCommand() {
      return { ok: false, reason: "stale_claim" };
    },
    completeCommand() {
      throw new Error("unexpected complete");
    },
    readGoalTerminal() {
      sequence.push("terminal");
      return "stopped";
    },
    onExecutorError(line: string) {
      sequence.push(line);
    },
    scheduleTimer: () => () => {},
  });
  host.doorbell();
  await flushTicks(20);
  const terminalAt = sequence.indexOf("terminal");
  const staleAt = sequence.indexOf("command.stale_completion");
  expect(staleAt).toBeGreaterThanOrEqual(0);
  expect(terminalAt, "stale receipt must attempt goal-scope disposal").toBeGreaterThanOrEqual(0);
  expect(terminalAt).toBeLessThan(staleAt);
  expect(goneChecks, "process termination must be checked before the scope is released (C4-DSP-08)").toBeGreaterThanOrEqual(1);
});

// R17-03: epoch 1 cutoff must not poison a healthy epoch 2 renewal.
it("R17-03 epoch 2 renew success after epoch 1 cutoff keeps the lease and commits", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const nowMs = { now: 7_000_000 };
  const base = r7Store({
    events: [RECEIVED, event(2, "task.evidence", { scope_ok: true, task_id: TASK })],
    cursor: 0,
    strictDrafts: true,
  });
  const store = {
    ...base,
    async renewLease(goal: string, holder: string, epoch: number) {
      if (epoch === 1) throw Object.assign(new Error("pg down"), { code: "StoreUnavailable" });
      return base.renewLease(goal, holder, epoch);
    },
  };
  const domain = {
    rehydrate(seen: R7Event[]) { return { seen: seen.length }; },
    step(state: unknown, seen: R7Event) {
      if (seen.type === "task.evidence" && (seen.payload as { scope_ok?: boolean }).scope_ok === true) {
        return {
          state,
          effects: [
            { effect: "emit", type: "task.created", draft: emitTaskCreatedDraft(TASK, "worker") },
            { effect: "enqueue", kind: "start_worker", task_id: TASK, idem_key: "start:1" },
          ],
        };
      }
      return { state, effects: [] };
    },
    projection(state: unknown) { return typeof state === "object" && state !== null ? state : { state: "working" }; },
    emergencyStop() { return []; },
  };
  const ports = await livePorts(store, domain, "host-r17", { nowMs: () => nowMs.now });
  // Acquire epoch 1, then fail its renewal past the 1s cutoff.
  ports.renewLease(GOAL);
  await flushTicks(4);
  expect(ports.heldLeaseEpoch(GOAL)).toBe(1);
  ports.renewLease(GOAL);
  await flushTicks(4);
  nowMs.now += 1_050;
  await vi.advanceTimersByTimeAsync(1_050);
  await flushTicks(4);
  expect(ports.heldLeaseEpoch(GOAL)).toBeUndefined();
  // Re-acquire epoch 2 and renew it successfully: the old epoch's failure time must not revoke it.
  ports.renewLease(GOAL);
  await flushTicks(4);
  expect(ports.heldLeaseEpoch(GOAL)).toBe(2);
  ports.renewLease(GOAL);
  await flushTicks(4);
  expect(ports.heldLeaseEpoch(GOAL), "a successful epoch 2 renewal must keep epoch 2").toBe(2);
  await ports.advanceGoal(GOAL);
  await flushTicks(20);
  expect(store.state.cursor).toBeGreaterThanOrEqual(2);
  expect(store.state.events.some((row) => row.type === "task.created")).toBe(true);
  expect(store.calls.withGoalTx.some((call) => call.lease.epoch === 2)).toBe(true);
  expect(ports.heldLeaseEpoch(GOAL)).toBe(2);
});

// R17-04a (R18-01): a partial batch that folds operator.kill commits the terminal emit AND the true
// terminal projection at the batch-end cursor (C2-PORT-04 pairs them; C4-SCH-04 projection = fold at
// the cursor). The tail steps the already-persisted terminal event exactly once, never re-folding the
// committed prefix.
it("R17-04a partial batch commits goal.stopped with the consistent terminal projection; the tail steps it once", async () => {
  const { advanceGoal } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["advanceGoal"]);
  const { createFrozenAdvanceStore } = await importAllOrFail("src/orchestration/application/frozen-store-bridge.ts", ["createFrozenAdvanceStore"]);
  const events = [
    RECEIVED,
    event(2, "task.created", { task_id: TASK, role: "worker" }),
    event(3, "worker.started", { task_id: TASK, outbox_id: OUTBOX }),
    event(4, "operator.kill", { scope: "goal", kill_id: KILL }),
    ...Array.from({ length: 246 }, (_, index) => event(index + 5, "worker.output", { task_id: TASK })),
  ];
  const store = r7Store({ events, cursor: 0, strictDrafts: true, goal: { kill_requested: true } });
  const lease = await store.acquireLease(GOAL, "host-r17");
  const adapter = createFrozenAdvanceStore(store, { holder: "host-r17", epoch: lease.epoch });
  const domain = killDomain();
  const stepped: number[] = [];
  const machine = {
    rehydrate: domain.rehydrate,
    project: domain.projection,
    step(state: unknown, seen: R7Event) {
      stepped.push(seen.goal_seq);
      return domain.step(state, seen);
    },
  };
  const batch1 = await advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 250, kill_requested: true, limits: LOOPY_HEAD_LIMITS },
    adapter,
    machine,
  );
  expect(batch1.cursor).toBe(200);
  expect(store.state.events.some((row) => row.type === "goal.stopped"), "R18-01: the partial batch must persist the terminal event together with the terminal projection").toBe(true);
  expect(store.state.commands.some((cmd) => (cmd as { idem_key?: string }).idem_key === `stop_worker:${TASK}:kill`)).toBe(true);
  expect(store.state.events.some((row) => row.type === "outbox.enqueued")).toBe(true);
  const checkpointPatch = store.state.projections[store.state.projections.length - 1]?.patch ?? {};
  expect(checkpointPatch["state"], "R18-01: projection must equal fold(events[1..cursor]) = stopped, not a faked working row").toBe("stopped");
  expect(checkpointPatch["stop_reason"]).toBe("kill_switch");
  const tailSeq = store.state.events.reduce((max, row) => Math.max(max, row.goal_seq), 0);
  const batch2 = await advanceGoal(
    { goal_id: GOAL, cursor: batch1.cursor, last_seq: tailSeq, kill_requested: true, limits: LOOPY_HEAD_LIMITS },
    adapter,
    machine,
  );
  const stopped = store.state.events.filter((row) => row.type === "goal.stopped");
  expect(stopped.length).toBe(1);
  expect((stopped[0]?.payload as { reason?: string }).reason).toBe("kill_switch");
  expect(stopped[0]?.causation_id).toBe(r7EventId(4));
  expect(batch2.cursor).toBe(tailSeq);
  const finalPatch = store.state.projections[store.state.projections.length - 1]?.patch ?? {};
  expect(finalPatch["state"]).toBe("stopped");
  // Every original event is folded exactly once; the suffix is consumed exactly once. The terminal
  // event was persisted by the partial batch and is stepped (not re-derived) by the tail — there is
  // no read-only re-fold of the committed prefix (R18-01).
  const originalStepped = stepped.filter((seq) => seq <= 250);
  expect(new Set(originalStepped).size).toBe(250);
  const suffix = stepped.filter((seq) => seq >= 201 && seq <= 250);
  expect(suffix.length).toBe(50);
  expect(new Set(suffix).size).toBe(50);
});

// R17-04b (R18-01): crash after the first checkpoint batch. The batch already committed the terminal
// event and the consistent terminal projection, so the kill is complete and crash-safe: a rebuilt
// host sees a terminal Goal that C2-LEASE-05 never re-lists, and nothing is re-stepped or double-written.
it("R17-04b crash after the first batch leaves a consistent terminal Goal the rebuilt host does not re-advance", async () => {
  const { pollKillSlot } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["pollKillSlot"]);
  const events = [
    RECEIVED,
    event(2, "task.created", { task_id: TASK, role: "worker" }),
    event(3, "worker.started", { task_id: TASK, outbox_id: OUTBOX }),
    event(4, "operator.kill", { scope: "goal", kill_id: KILL }),
    ...Array.from({ length: 446 }, (_, index) => event(index + 5, "worker.output", { task_id: TASK })),
  ];
  const base = r7Store({ events, cursor: 0, strictDrafts: true, goal: { kill_requested: true }, takeoverEpoch: 2 });
  const lastSeq = () => base.state.events.reduce((max, row) => Math.max(max, row.goal_seq), 0);
  const store = {
    ...base,
    // Frozen C2 listing rules: terminal goals leave listGoalsToAdvance; goal.stopped leaves listKillPending.
    listGoalsToAdvance() {
      const patch = base.state.projections[base.state.projections.length - 1]?.patch ?? {};
      const terminal = patch["state"] === "stopped" || patch["state"] === "finished";
      return !terminal && base.state.cursor < lastSeq() ? [GOAL] : [];
    },
    listKillPending() {
      const stopped = base.state.events.some((row) => row.type === "goal.stopped");
      return base.state.goal["kill_requested"] === true && !stopped ? [GOAL] : [];
    },
  };
  const domain = killDomain();
  const stepped: number[] = [];
  const machine = {
    rehydrate: domain.rehydrate,
    step(state: unknown, seen: R7Event) {
      stepped.push(seen.goal_seq);
      return domain.step(state, seen);
    },
    projection: domain.projection,
    emergencyStop: domain.emergencyStop,
  };
  let crashed = false;
  const crashFaults = {
    hit(point: string) {
      if (point === "sched.after_tx_commit" && !crashed) {
        crashed = true;
        throw new Error("simulated crash after checkpoint commit");
      }
    },
    async pause() {},
  };
  const ports1 = await livePorts(store, machine, "host-r17", { faults: crashFaults });
  await ports1.advance(GOAL, undefined, KILL);
  await flushTicks(40);
  expect(crashed).toBe(true);
  // R18-01: the checkpoint batch committed the terminal event AND the consistent terminal projection.
  expect(base.state.cursor).toBe(200);
  const stopped = base.state.events.filter((row) => row.type === "goal.stopped");
  expect(stopped.length, "the kill completes crash-safely in the first batch").toBe(1);
  expect(stopped[0]?.causation_id).toBe(r7EventId(4));
  expect((stopped[0]?.payload as { reason?: string }).reason).toBe("kill_switch");
  const checkpointPatch = base.state.projections[base.state.projections.length - 1]?.patch ?? {};
  expect(checkpointPatch["state"]).toBe("stopped");
  expect(checkpointPatch["stop_reason"]).toBe("kill_switch");
  expect(base.state.commands.some((cmd) => (cmd as { idem_key?: string }).idem_key === `stop_worker:${TASK}:kill`)).toBe(true);
  // Field-by-field consistency: the persisted projection equals the fold of events[1..cursor].
  const folded = machine.rehydrate(base.state.events.filter((row) => row.goal_seq <= base.state.cursor));
  expect(machine.projection(folded)).toMatchObject({ state: checkpointPatch["state"], stop_reason: checkpointPatch["stop_reason"] });
  // C2-LEASE-05: a terminal Goal is never re-listed; the kill is complete, so neither list returns it.
  expect(store.listKillPending(), "a completed kill (goal.stopped persisted) leaves listKillPending").toEqual([]);
  expect(store.listGoalsToAdvance(), "a terminal Goal is never re-listed for advance").toEqual([]);
  // A rebuilt host therefore does not re-advance or double-write the terminal event.
  const ports2 = await livePorts(store, machine, "host-r17-rebuild");
  await pollKillSlot(ports2);
  await flushTicks(60);
  expect(base.state.events.filter((row) => row.type === "goal.stopped").length).toBe(1);
  expect(base.state.cursor).toBe(200);
  // The committed prefix was stepped exactly once; no suffix event was re-stepped after the crash.
  const originalStepped = stepped.filter((seq) => seq <= 200);
  expect(new Set(originalStepped).size).toBe(200);
  expect(stepped.filter((seq) => seq >= 201 && seq <= 450).length).toBe(0);
});

// R17-05: inference settlement fires worker_wallclock and enqueues stop_worker without a CursorGap rollback.
it("R17-05 settleTurn worker_wallclock timer.fired enqueues stop_worker in the same transaction", async () => {
  const { settleTurn } = await importAllOrFail("src/orchestration/application/turn.ts", ["settleTurn"]);
  const { frozenTurnTx, readEventsPaged } = await importAllOrFail("src/orchestration/application/frozen-store-bridge.ts", ["frozenTurnTx", "readEventsPaged"]);
  const { advanceView, openTurnOf } = await importAllOrFail("src/orchestration/application/advance-view.ts", ["advanceView", "openTurnOf"]);
  const TURN = "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const base = r7Store({
    events: [
      RECEIVED,
      event(2, "task.created", { task_id: TASK, role: "worker" }),
      event(3, "worker.started", { task_id: TASK, outbox_id: OUTBOX }),
      event(4, "agent.turn.started", { turn_id: TURN, phase: "dispatch", attempt: 1, awaiting_seq: 2, prompt_version: "p17", reserved_tokens: 1_000 }),
    ],
    cursor: 0,
    strictDrafts: true,
    dueTimers: [{ key: `worker_wallclock:${TASK}`, purpose: "worker_wallclock", ref: TASK, generation: 1 }],
  });
  const lease = await base.acquireLease(GOAL, "host-r17");
  const machine = {
    rehydrate() { return { phase: "working" }; },
    step(state: unknown, seen: R7Event) {
      // The persisted row carries its fields under `payload` (C1 envelope); read it as C3 does.
      const purpose = (seen as { purpose?: string }).purpose ?? (seen.payload as { purpose?: string } | undefined)?.purpose;
      if (seen.type === "timer.fired" && purpose === "worker_wallclock") {
        return {
          state,
          effects: [{ effect: "enqueue", kind: "stop_worker", task_id: TASK, idem_key: `stop_worker:${TASK}`, payload: { task_id: TASK, reason: "stop", grace_ms: 5000 } }],
        };
      }
      return { state, effects: [] };
    },
    projection() { return { state: "working", needs_turn: false }; },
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
  const logs: string[] = [];
  const outcome = await settleTurn({
    view: {
      goal_id: GOAL,
      kill_requested: false,
      terminal: false,
      open_turn_id: TURN,
      operator_kill_written: false,
      stop_reason: "",
      phase: "dispatch",
      max_tokens: 100_000,
    },
    turnId: TURN,
    result: { kind: "decision", decision: { tool: "dispatch", args: { objective: "fix the off-by-one", scope_globs: ["src/**"] } } },
    store: {
      withGoalTx(goalId: string, run: (tx: unknown) => unknown) {
        return base.withGoalTx(goalId, lease, (tx: unknown) => run(frozenTurnTx(tx)), undefined);
      },
      log: (line: string) => logs.push(line),
    },
    policy: { check() { return { allow: true }; } },
    persisted,
  });
  expect(outcome).toBe("settled");
  expect(base.violations.length).toBe(0);
  const types = base.state.events.map((row) => row.type);
  expect(types).toContain("timer.fired");
  expect(types).toContain("outbox.enqueued");
  expect(types).toContain("agent.decision");
  expect(types).toContain("policy.allowed");
  expect(base.state.commands.some((cmd) => (cmd as { kind?: string }).kind === "stop_worker")).toBe(true);
  expect(base.state.fired).toContain(`worker_wallclock:${TASK}`);
  expect(base.state.cursor).toBe(8);
  expect(logs.some((line) => line.includes("CursorGap"))).toBe(false);
});

// R17-06: frozen rearmed receipts (no rearm_count) distinguish legal re-activations by their trigger.
it("R17-06 two rearmed activations of one stop key get distinct idem keys; replay dedupes", async () => {
  const { advanceGoal, foldOutboxEnqueuedEvent } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["advanceGoal", "foldOutboxEnqueuedEvent"]);
  const { createFrozenAdvanceStore } = await importAllOrFail("src/orchestration/application/frozen-store-bridge.ts", ["createFrozenAdvanceStore"]);
  const base = r7Store({
    events: [RECEIVED, event(2, "task.created", { task_id: TASK, role: "worker" }), event(3, "worker.started", { task_id: TASK, outbox_id: OUTBOX })],
    cursor: 0,
    strictDrafts: true,
    dueTimers: [
      { key: `worker_wallclock:${TASK}`, purpose: "worker_wallclock", ref: TASK, generation: 1 },
      { key: `worker_wallclock:${TASK}`, purpose: "worker_wallclock", ref: TASK, generation: 2 },
    ],
  });
  // Frozen C2 idempotency: same key with a different causation is a conflict, not a silent duplicate.
  const keyCause = new Map<string, string | null>();
  for (const row of base.state.events) {
    if (typeof row.idem_key === "string") keyCause.set(row.idem_key, row.causation_id ?? null);
  }
  // C2-CMD-08 command state by idem_key: an active (pending/running) stop command dedups a same-key
  // enqueue; only a done/dead command rearms. The two due timers fire while the first stop is active.
  const stopCmdState = new Map<string, string>();
  const store = {
    ...base,
    withGoalTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: AbortSignal) {
      return base.withGoalTx(goal, lease, (tx: unknown) => {
        const port = tx as {
          appendEvents: (drafts: readonly Record<string, unknown>[]) => Promise<unknown>;
          enqueueCommand: (cmd: unknown) => Promise<unknown>;
        };
        const wrapped = {
          ...(tx as object),
          async appendEvents(drafts: readonly Record<string, unknown>[]) {
            for (const draft of drafts) {
              const key = typeof draft["idem_key"] === "string" ? draft["idem_key"] : undefined;
              const cause = (draft["causation_id"] ?? null) as string | null;
              if (key !== undefined && keyCause.has(key) && keyCause.get(key) !== cause) {
                throw Object.assign(new Error("idempotency conflict"), { code: "IdempotencyConflict", idem_key: key });
              }
            }
            const rows = await port.appendEvents(drafts);
            if (Array.isArray(rows)) {
              for (const row of rows) {
                const record = row as { idem_key?: string; causation_id?: string | null; duplicate?: boolean };
                if (typeof record.idem_key === "string" && record.duplicate !== true) keyCause.set(record.idem_key, record.causation_id ?? null);
              }
            }
            return rows;
          },
          // Record the command as C2 would (C2-CMD-08), then answer with the frozen receipt:
          // outbox_id, duplicate, rearmed — and no rearm_count. An active same-key stop dedups.
          async enqueueCommand(cmd: unknown) {
            const key = typeof (cmd as { idem_key?: unknown }).idem_key === "string" ? (cmd as { idem_key: string }).idem_key : "";
            const prior = stopCmdState.get(key);
            if (prior === "pending" || prior === "running") {
              return { outbox_id: OUTBOX, duplicate: true, rearmed: false };
            }
            await port.enqueueCommand(cmd);
            stopCmdState.set(key, "pending");
            return { outbox_id: OUTBOX, duplicate: false, rearmed: prior === "done" || prior === "dead" };
          },
        };
        return run(wrapped);
      }, signal);
    },
  };
  const lease = await store.acquireLease(GOAL, "host-r17");
  const adapter = createFrozenAdvanceStore(store, { holder: "host-r17", epoch: lease.epoch });
  const machine = {
    rehydrate() { return { phase: "working" }; },
    step(state: unknown, seen: R7Event) {
      if (seen.type === "timer.fired") {
        return { state, effects: [{ effect: "enqueue", kind: "stop_worker", task_id: TASK, idem_key: `stop_worker:${TASK}`, payload: { task_id: TASK, reason: "stop", grace_ms: 5000 } }] };
      }
      return { state, effects: [] };
    },
    project() { return { state: "working", needs_turn: false }; },
  };
  const batch = await advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 3, kill_requested: false, limits: LOOPY_HEAD_LIMITS },
    adapter,
    machine,
  );
  const enqueued = store.state.events.filter((row) => row.type === "outbox.enqueued");
  expect(enqueued.length, "C2-CMD-08: the second active same-key stop dedups, so only one outbox.enqueued persists").toBe(1);
  expect(batch.cursor).toBe(6);
  expect(store.state.deadLetters.length).toBe(0);
  expect(store.state.commands.filter((cmd) => (cmd as { kind?: string }).kind === "stop_worker").length).toBe(1);

  // Replay of the same trigger keeps the same key (idempotent dedupe); a new trigger gets a new key.
  const appended: Array<Record<string, unknown>> = [];
  const txDouble = {
    append(draft: Record<string, unknown>) {
      const prior = appended.find((row) => row["idem_key"] === draft["idem_key"]);
      if (prior !== undefined) return { ...prior, duplicate: true };
      const row = { ...draft, goal_seq: appended.length + 1, id: r7EventId(appended.length + 1) };
      appended.push(row);
      return row;
    },
  };
  const machineDouble = { rehydrate: () => ({}), step: (state: unknown) => ({ state, effects: [] }) };
  const receipt = { outbox_id: OUTBOX, duplicate: false, rearmed: true };
  const command = { kind: "stop_worker", task_id: TASK, idem_key: `stop_worker:${TASK}` };
  const triggerA = r7EventId(101);
  const triggerB = r7EventId(102);
  const first = await foldOutboxEnqueuedEvent(receipt, command, triggerA, txDouble, machineDouble, {}, new Map(), 16, 1, 0);
  const replay = await foldOutboxEnqueuedEvent(receipt, command, triggerA, txDouble, machineDouble, {}, new Map(), 16, 1, 0);
  expect(appended.length).toBe(1);
  expect(replay.cursor).toBe(first.cursor);
  const second = await foldOutboxEnqueuedEvent(receipt, command, triggerB, txDouble, machineDouble, {}, new Map(), 16, 2, 1);
  expect(appended.length, "a different trigger must produce a new rearm idem key").toBe(2);
  expect(appended[0]?.["idem_key"]).not.toBe(appended[1]?.["idem_key"]);
  expect(second.cursor).toBe(2);
});

// R17-06c: the partial-batch enqueue path uses the same trigger-derived rearm keys.
it("R17-06c partial batch rearmed enqueues keep distinct trigger-derived idem keys", async () => {
  const { advanceGoal } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["advanceGoal"]);
  const { createFrozenAdvanceStore } = await importAllOrFail("src/orchestration/application/frozen-store-bridge.ts", ["createFrozenAdvanceStore"]);
  const events = [
    RECEIVED,
    event(2, "task.evidence", { scope_ok: true, task_id: TASK }),
    event(3, "task.evidence", { scope_ok: true, task_id: TASK }),
    ...Array.from({ length: 200 }, (_, index) => event(index + 4, "worker.output", { task_id: TASK })),
  ];
  const base = r7Store({ events, cursor: 0, strictDrafts: true });
  const keyCause = new Map<string, string | null>();
  for (const row of base.state.events) {
    if (typeof row.idem_key === "string") keyCause.set(row.idem_key, row.causation_id ?? null);
  }
  const store = {
    ...base,
    withGoalTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: AbortSignal) {
      return base.withGoalTx(goal, lease, (tx: unknown) => {
        const port = tx as { appendEvents: (drafts: readonly Record<string, unknown>[]) => Promise<unknown> };
        const wrapped = {
          ...(tx as object),
          async appendEvents(drafts: readonly Record<string, unknown>[]) {
            for (const draft of drafts) {
              const key = typeof draft["idem_key"] === "string" ? draft["idem_key"] : undefined;
              const cause = (draft["causation_id"] ?? null) as string | null;
              if (key !== undefined && keyCause.has(key) && keyCause.get(key) !== cause) {
                throw Object.assign(new Error("idempotency conflict"), { code: "IdempotencyConflict", idem_key: key });
              }
            }
            const rows = await port.appendEvents(drafts);
            if (Array.isArray(rows)) {
              for (const row of rows) {
                const record = row as { idem_key?: string; causation_id?: string | null; duplicate?: boolean };
                if (typeof record.idem_key === "string" && record.duplicate !== true) keyCause.set(record.idem_key, record.causation_id ?? null);
              }
            }
            return rows;
          },
          async enqueueCommand() {
            return { outbox_id: OUTBOX, duplicate: false, rearmed: true };
          },
        };
        return run(wrapped);
      }, signal);
    },
  };
  const lease = await store.acquireLease(GOAL, "host-r17");
  const adapter = createFrozenAdvanceStore(store, { holder: "host-r17", epoch: lease.epoch });
  const machine = {
    rehydrate() { return { phase: "working" }; },
    step(state: unknown, seen: R7Event) {
      if (seen.type === "task.evidence" && (seen.payload as { scope_ok?: boolean }).scope_ok === true) {
        return { state, effects: [{ effect: "enqueue", kind: "stop_worker", task_id: TASK, idem_key: `stop_worker:${TASK}`, payload: { task_id: TASK, reason: "stop", grace_ms: 5000 } }] };
      }
      return { state, effects: [] };
    },
    project() { return { state: "working", needs_turn: false }; },
  };
  const batch1 = await advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 203, kill_requested: false, limits: LOOPY_HEAD_LIMITS },
    adapter,
    machine,
  );
  expect(batch1.cursor).toBe(200);
  const enqueued = store.state.events.filter((row) => row.type === "outbox.enqueued");
  expect(enqueued.length).toBe(2);
  expect(enqueued[0]?.idem_key).not.toBe(enqueued[1]?.idem_key);
  expect(String(enqueued[0]?.idem_key)).toContain("rearm:");
  const tailSeq = store.state.events.reduce((max, row) => Math.max(max, row.goal_seq), 0);
  const batch2 = await advanceGoal(
    { goal_id: GOAL, cursor: batch1.cursor, last_seq: tailSeq, kill_requested: false, limits: LOOPY_HEAD_LIMITS },
    adapter,
    machine,
  );
  expect(batch2.cursor).toBe(tailSeq);
  expect(store.state.deadLetters.length).toBe(0);
});
