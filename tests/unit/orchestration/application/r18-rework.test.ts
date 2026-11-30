// R18: dual-Codex REWORK regressions R18-01..R18-05.
// Frozen C2 shapes only: listKillPending() → goal_id[], enqueueCommand → {outbox_id, duplicate, rearmed}.
import { afterEach, expect, it, vi } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { flushTicks, wireTestRegistry } from "./r6-helpers.js";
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
        contextBuilder: { build() { return { prompt_version: "p18", system: "s", user: "u" }; } },
        holder,
        timeScale: 1,
        ...extra,
      },
      { wake: () => undefined, unsubs: [] },
    ),
  );
}

// R18-01: after EVERY batch commit the persisted projection equals projection(fold(events[1..cursor]))
// field-by-field, the terminal event is paired with the terminal projection (C2-PORT-04), and the
// cursor sits on the stepped prefix. A partial batch that folds operator.kill must not persist a
// non-terminal projection beside a batch-end cursor whose fold is already stopped.
it("R18-01 each batch commit keeps projection = fold(events[1..cursor]) and pairs the terminal event", async () => {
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
  const lease = await store.acquireLease(GOAL, "host-r18");
  const adapter = createFrozenAdvanceStore(store, { holder: "host-r18", epoch: lease.epoch });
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
  const assertConsistent = (label: string): void => {
    const cursor = store.state.cursor;
    const patch = store.state.projections[store.state.projections.length - 1]?.patch ?? {};
    const folded = machine.rehydrate(store.state.events.filter((row) => row.goal_seq <= cursor));
    const expected = machine.project(folded) as Record<string, unknown>;
    for (const field of ["state", "stop_reason", "needs_turn"]) {
      expect(patch[field], `${label}: projection.${field} must equal fold at cursor ${cursor}`).toEqual(expected[field]);
    }
    const terminalEvent = store.state.events.some((row) => row.type === "goal.stopped" || row.type === "goal.finished");
    const terminalProjection = patch["state"] === "stopped" || patch["state"] === "finished";
    expect(terminalEvent, `${label}: terminal event iff terminal projection (C2-PORT-04)`).toBe(terminalProjection);
  };
  const batch1 = await advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 250, kill_requested: true, limits: LOOPY_HEAD_LIMITS },
    adapter,
    machine,
  );
  expect(batch1.cursor).toBe(200);
  assertConsistent("after partial batch");
  expect(store.state.events.filter((row) => row.type === "goal.stopped").length).toBe(1);
  const tailSeq = store.state.events.reduce((max, row) => Math.max(max, row.goal_seq), 0);
  const batch2 = await advanceGoal(
    { goal_id: GOAL, cursor: batch1.cursor, last_seq: tailSeq, kill_requested: true, limits: LOOPY_HEAD_LIMITS },
    adapter,
    machine,
  );
  assertConsistent("after tail batch");
  expect(batch2.cursor).toBe(tailSeq);
  expect(store.state.events.filter((row) => row.type === "goal.stopped").length).toBe(1);
  // The committed prefix is never re-stepped: each original event is folded exactly once.
  const original = stepped.filter((seq) => seq <= 250);
  expect(new Set(original).size).toBe(250);
  expect(original.length).toBe(250);
});

// R18-02: a normal inference dispatch (decision → policy.allowed → start_worker) commits the
// decision, the policy result, outbox.enqueued, the command row and the cursor atomically, with the
// cursor pointing at outbox.enqueued; a write failure rolls the whole transaction back (C4-SCH-03a).
it("R18-02 normal dispatch commits outbox.enqueued with the command and cursor, and rolls back whole", async () => {
  const { settleTurn } = await importAllOrFail("src/orchestration/application/turn.ts", ["settleTurn"]);
  const { frozenTurnTx, readEventsPaged } = await importAllOrFail("src/orchestration/application/frozen-store-bridge.ts", ["frozenTurnTx", "readEventsPaged"]);
  const { advanceView, openTurnOf } = await importAllOrFail("src/orchestration/application/advance-view.ts", ["advanceView", "openTurnOf"]);
  const TURN = "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV";
  const setup = (fail?: { method: string; code: string }) => {
    const base = r7Store({
      events: [
        RECEIVED,
        event(2, "task.created", { task_id: TASK, role: "worker" }),
        event(3, "worker.started", { task_id: TASK, outbox_id: OUTBOX }),
        event(4, "agent.turn.started", { turn_id: TURN, phase: "dispatch", attempt: 1, awaiting_seq: 2, prompt_version: "p18", reserved_tokens: 1_000 }),
      ],
      cursor: 4,
      strictDrafts: true,
      ...(fail !== undefined ? { fail: [fail] } : {}),
    });
    const machine = {
      rehydrate() { return { phase: "dispatch" }; },
      step(state: unknown, seen: R7Event) {
        // Real C3 shape: the allowed policy result produces the start_worker command.
        if (seen.type === "policy.allowed") {
          return { state, effects: [{ effect: "enqueue", kind: "start_worker", task_id: TASK, idem_key: `start_worker:${TASK}`, payload: { task_id: TASK } }] };
        }
        return { state, effects: [] };
      },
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
    return { base, machine, persisted };
  };
  const deps = (base: ReturnType<typeof r7Store>, persisted: unknown, lease: { epoch: number }) => ({
    view: { goal_id: GOAL, kill_requested: false, terminal: false, open_turn_id: TURN, operator_kill_written: false, stop_reason: "", phase: "dispatch", max_tokens: 100_000 },
    turnId: TURN,
    result: { kind: "decision", decision: { tool: "dispatch", args: { objective: "fix the off-by-one", scope_globs: ["src/**"] } } },
    store: {
      withGoalTx(goalId: string, run: (tx: unknown) => unknown) {
        return base.withGoalTx(goalId, lease, (tx: unknown) => run(frozenTurnTx(tx as never)), undefined);
      },
      log() {},
    },
    policy: { check() { return { allow: true }; } },
    persisted,
  });

  // Success: decision, policy.allowed, outbox.enqueued, the command row and the cursor commit together.
  const ok = setup();
  const okLease = await ok.base.acquireLease(GOAL, "host-r18");
  const outcome = await settleTurn(deps(ok.base, ok.persisted, okLease) as never);
  expect(outcome).toBe("settled");
  expect(ok.base.violations.length).toBe(0);
  const types = ok.base.state.events.map((row) => row.type);
  expect(types.slice(4)).toEqual(["agent.decision", "policy.allowed", "outbox.enqueued"]);
  const enq = ok.base.state.events.find((row) => row.type === "outbox.enqueued");
  expect((enq?.payload as { kind?: string }).kind).toBe("start_worker");
  expect((enq?.payload as { task_id?: string }).task_id).toBe(TASK);
  expect(ok.base.state.commands.some((cmd) => (cmd as { kind?: string }).kind === "start_worker")).toBe(true);
  expect(ok.base.state.cursor).toBe(enq?.goal_seq);

  // Rollback: a failing command write leaves no decision, policy, outbox.enqueued, command or cursor.
  const bad = setup({ method: "enqueueCommand", code: "Boom" });
  const badLease = await bad.base.acquireLease(GOAL, "host-r18");
  await expect(settleTurn(deps(bad.base, bad.persisted, badLease) as never)).rejects.toMatchObject({ code: "Boom" });
  expect(bad.base.state.events.map((row) => row.type)).toEqual(["goal.received", "task.created", "worker.started", "agent.turn.started"]);
  expect(bad.base.state.commands.length).toBe(0);
  expect(bad.base.state.cursor).toBe(4);
  expect(bad.base.violations.length).toBe(0);
});

// R18-03a: a kill that already holds a writable local epoch must enter bounded fencing directly,
// not block on ensureLease/renewLease behind a stuck pre-commit shared lock (C4-SCH-05, C2-LEASE-03).
it("R18-03a kill with a local epoch advances despite a blocked renewal", async () => {
  const base = r7Store({
    events: [RECEIVED, event(2, "operator.kill", { scope: "goal", kill_id: KILL })],
    cursor: 0,
    goal: { kill_requested: true },
  });
  let renewCalls = 0;
  const store = {
    ...base,
    // The old holder's stalled transaction never releases the renewal's shared lock.
    renewLease() {
      renewCalls += 1;
      return new Promise<boolean>(() => {});
    },
  };
  const lease = await base.acquireLease(GOAL, "host-r18");
  const ports = await livePorts(store, killDomain(), "host-r18");
  void ports.advance(GOAL, lease.epoch, KILL);
  await flushTicks(30);
  expect(store.state.events.some((row) => row.type === "goal.stopped"), "the kill must complete without waiting on the blocked renewal").toBe(true);
  expect(store.state.cursor).toBeGreaterThanOrEqual(3);
  expect(ports.heldLeaseEpoch(GOAL)).toBe(lease.epoch);
});

// R18-03b: a stalled takeover on Goal A must not delay an unrelated unlocked Goal B's kill. The kill
// slot schedules bounded progress independently per Goal (C4-KILL-03, C2-LEASE-03a unmarked-blocker).
it("R18-03b a stalled takeover on Goal A does not block Goal B's kill", async () => {
  const { pollKillSlot } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["pollKillSlot"]);
  const advanced: string[] = [];
  let aStarted = 0;
  const store = {
    holder: "host-r18",
    listKillPending: () => [{ goal_id: "goalA", kill_id: "kA" }, { goal_id: "goalB", kill_id: "kB" }],
    heldLeaseEpoch: () => undefined,
    takeOverForKill(goalId: string) {
      if (goalId === "goalA") {
        aStarted += 1;
        return new Promise<{ epoch: number }>(() => {});
      }
      return { epoch: 5 };
    },
    advance(goalId: string) {
      advanced.push(goalId);
    },
  };
  // Fire-and-forget as the scheduler loop does; Goal B must be launched even though Goal A stalls.
  void pollKillSlot(store);
  await flushTicks(12);
  expect(aStarted).toBe(1);
  expect(advanced, "Goal B's kill must advance while Goal A's takeover is still stalled").toContain("goalB");
});

// R18-04a: a takeover receipt that arrives after SIGTERM must still be returned even when the first
// release attempt throws StoreUnavailable — the epoch is tracked and retried, never lost (C4-SHUT-01).
it("R18-04a late takeover receipt after SIGTERM with a failing first release still returns the lease", async () => {
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  let releaseCalls = 0;
  const base = r7Store({
    events: [RECEIVED, event(2, "operator.kill", { scope: "goal", kill_id: KILL })],
    cursor: 0,
    goal: { kill_requested: true },
    takeoverEpoch: 11,
  });
  const store = {
    ...base,
    async acquireLease() { return null; },
    async takeOverForKill(goal: string, killId: string, taker: string) {
      await barrier;
      return base.takeOverForKill(goal, killId, taker);
    },
    async releaseLease(goal: string, holder: string, epoch: number) {
      releaseCalls += 1;
      if (releaseCalls === 1) throw Object.assign(new Error("pg down"), { code: "StoreUnavailable" });
      return base.releaseLease(goal, holder, epoch);
    },
  };
  const ports = await livePorts(store, killDomain(), "host-r18");
  const advancing = ports.advance(GOAL, undefined, KILL);
  await flushTicks(8);
  ports.stopClaiming();
  release();
  await flushTicks(12);
  await ports.waitTransactions().catch(() => undefined);
  await ports.releaseLeases().catch(() => undefined);
  await advancing.catch(() => undefined);
  expect(store.leaseOf(GOAL), "the late epoch must be released despite the first release failing").toBeUndefined();
  expect(releaseCalls, "the failed release must be retried within the shutdown budget").toBeGreaterThanOrEqual(2);
  expect(store.state.cursor).toBe(0);
});

// R18-04b: a store that rejects a duplicate release must see the late takeover epoch released exactly
// once. The takeover helper returns only retained epochs and advance checks shutdown before mutating
// held, so releaseLeases never double-releases and shutdown exits clean (C4-SHUT-01, C2-LEASE-04).
it("R18-04b shutdown does not double-release a late takeover epoch a duplicate-rejecting store would refuse", async () => {
  const { pollKillSlot } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["pollKillSlot"]);
  let release!: () => void;
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const releasedEpochs = new Set<number>();
  let releaseCalls = 0;
  const base = r7Store({
    events: [RECEIVED, event(2, "operator.kill", { scope: "goal", kill_id: KILL })],
    cursor: 0,
    goal: { kill_requested: true },
    takeoverEpoch: 11,
    killPending: [{ goal_id: GOAL, kill_id: KILL }],
  });
  const store = {
    ...base,
    async acquireLease() { return null; },
    async takeOverForKill(goal: string, killId: string, taker: string) {
      await barrier;
      return base.takeOverForKill(goal, killId, taker);
    },
    async releaseLease(goal: string, holder: string, epoch: number) {
      releaseCalls += 1;
      if (releasedEpochs.has(epoch)) return false;
      releasedEpochs.add(epoch);
      return base.releaseLease(goal, holder, epoch);
    },
  };
  const ports = await livePorts(store, killDomain(), "host-r18");
  const scanning = pollKillSlot(ports);
  await flushTicks(8);
  ports.stopClaiming();
  release();
  await flushTicks(12);
  await ports.waitTransactions();
  await expect(ports.releaseLeases(), "releaseLeases must not double-release the late epoch").resolves.toBeUndefined();
  await scanning;
  expect(store.leaseOf(GOAL)).toBeUndefined();
  expect(releaseCalls, "the late epoch must be released exactly once").toBe(1);
  expect(store.state.cursor).toBe(0);
});

// R18-05a: a non-transient settlement rejection (EntryNotAllowed/InvalidEvent) must keep the stop
// claim recoverable and flush it with the SAME (outbox_id, claim_token) — not drop it and leak the
// stop slot (C4-DSP-07/09). The retry converges once C2 reaps the claim (stale_claim frees the slot).
it("R18-05a non-transient stop settlement rejection stays recoverable and flushes with the same token", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  const command = { kind: "stop_worker", outbox_id: OUTBOX, claim_token: "ct-r18", attempts: 1, task_id: TASK, goal_id: GOAL, payload: { task_id: TASK } };
  let failCalls = 0;
  let claimed = false;
  const settledTokens: string[] = [];
  const host = createOrchestrationHost({
    holder: "host-r18",
    claim: (lane: string) => {
      if (lane !== "stop" || claimed) return undefined;
      claimed = true;
      return command;
    },
    runningCount: () => 0,
    execute: async () => ({ ok: false, error: "worker_unconfirmed" }),
    confirmGone: () => true,
    failCommand: async (_outboxId: string, token: string) => {
      failCalls += 1;
      if (failCalls <= 2) throw Object.assign(new Error("entry not allowed"), { code: "EntryNotAllowed" });
      settledTokens.push(token);
      return { ok: false, reason: "stale_claim" };
    },
    completeCommand: async () => ({ ok: true }),
    onExecutorError: () => {},
  } as never);
  host.doorbell();
  await flushTicks(40);
  // R20-03 alignment: the first recovery pass may go at once, but later passes respect the claim's
  // own backoff deadline — ticks and doorbells no longer jump ahead of it. Let the backoff elapse
  // (the claim's recovery timer fires within it) so the retry converges via stale_claim.
  host.doorbell();
  host.tick(Date.now());
  await flushTicks(20);
  await new Promise((resolve) => setTimeout(resolve, 450));
  host.doorbell();
  host.tick(Date.now());
  await flushTicks(20);
  expect(failCalls, "a non-transient rejection must stay recoverable, not be dropped after one try").toBeGreaterThanOrEqual(3);
  expect(settledTokens).toContain("ct-r18");
  host.closeClaims();
});

// R18-05b: a hung NORMAL settlement must never block stop_worker recovery — the stop lane flushes
// independently of the normal lane (C4-DSP-01).
it("R18-05b a hung normal settlement does not block stop settlement recovery", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", ["createOrchestrationHost"]);
  const normalCmd = { kind: "start_worker", outbox_id: "ob-normal", claim_token: "ct-n", attempts: 1, task_id: TASK, goal_id: GOAL, payload: { task_id: TASK } };
  const stopCmd = { kind: "stop_worker", outbox_id: OUTBOX, claim_token: "ct-s", attempts: 1, task_id: TASK, goal_id: GOAL, payload: { task_id: TASK } };
  let claimedNormal = false;
  let claimedStop = false;
  let stopEnabled = false;
  let normalCalls = 0;
  let stopCalls = 0;
  const stopSettled: string[] = [];
  const host = createOrchestrationHost({
    holder: "host-r18",
    claim: (lane: string) => {
      if (lane === "stop") {
        if (!stopEnabled || claimedStop) return undefined;
        claimedStop = true;
        return stopCmd;
      }
      if (claimedNormal) return undefined;
      claimedNormal = true;
      return normalCmd;
    },
    runningCount: () => 0,
    execute: async (cmd: { kind?: string }) => (cmd.kind === "stop_worker"
      ? { ok: false, error: "worker_unconfirmed" }
      : { kind: "complete", drafts: [{ type: "worker.exited", payload: { exit_code: 0 } }] }),
    confirmGone: () => true,
    completeCommand: async () => {
      normalCalls += 1;
      if (normalCalls <= 3) throw Object.assign(new Error("pg down"), { code: "StoreUnavailable" });
      return new Promise<unknown>(() => {});
    },
    failCommand: async (_outboxId: string, token: string) => {
      stopCalls += 1;
      if (stopCalls <= 3) throw Object.assign(new Error("pg down"), { code: "StoreUnavailable" });
      stopSettled.push(token);
      return { ok: true, state: "pending" };
    },
    onExecutorError: () => {},
  } as never);
  // Phase 1: the normal settlement exhausts its transient tries and becomes pending FIRST.
  host.doorbell();
  await flushTicks(50);
  // Phase 2: the stop settlement also becomes pending (after the normal one in the queue).
  stopEnabled = true;
  host.doorbell();
  await flushTicks(50);
  // Phase 3: flush retries the normal settlement (which now hangs); the stop lane must still recover.
  host.doorbell();
  host.tick(Date.now());
  await flushTicks(60);
  expect(normalCalls, "the normal settlement must be hung on its flush retry").toBeGreaterThanOrEqual(4);
  expect(stopSettled, "stop must recover even though the normal settlement is hung").toContain("ct-s");
  host.closeClaims();
});
