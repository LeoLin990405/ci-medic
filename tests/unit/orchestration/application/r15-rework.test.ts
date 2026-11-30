// R15: partial-batch cursor/enqueue ordering, composite abort signals, and wireLiveHost in-flight cutoff.
import { afterEach, expect, it, vi } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { emitTaskCreatedDraft, flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { GOAL, KILL, TASK } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event } from "./r7-store.js";
import { TxAbortController } from "../../../../src/orchestration/application/tx-abort.js";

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

const RECEIVED = event(1, "goal.received", {
  objective: "fix the off-by-one",
  budget: { max_tokens: 100_000, max_agent_turns: 4, max_worker_runs: 2, max_wall_clock_s: 600 },
  limits_snapshot: { turn_timeout_ms: 5_000, turn_token_reserve: 60_000 },
});

function advanceDomain(store: ReturnType<typeof r7Store>) {
  return {
    EventStoreFactory: { create: () => store },
    Goal: { rehydrate(seen: R7Event[]) { return { phase: "working", seen: seen.length }; } },
    step(state: unknown, seen: R7Event) {
      if (seen.type === "task.evidence" && (seen.payload as { scope_ok?: boolean }).scope_ok === true) {
        return {
          state,
          effects: [
            { effect: "emit", type: "task.created", draft: emitTaskCreatedDraft(TASK, "worker") },
            { effect: "enqueue", kind: "run_review", task_id: TASK, idem_key: "run_review:1" },
          ],
        };
      }
      if (seen.type === "operator.kill") {
        return { state: { phase: "stopped", terminal: true, stop_reason: "kill_switch" }, effects: [] };
      }
      return { state, effects: [] };
    },
    projection(state: unknown) {
      return typeof state === "object" && state !== null ? state : { state: "working" };
    },
    emergencyStop() { return []; },
    Policy: { check() { return { allow: true }; } },
    AgentRuntime: { async runTurn() { return {}; } },
    ContextBuilder: { build() { return { prompt_version: "p7", system: "s", user: "u" }; } },
  };
}

// R15-01: C4-SCH-03b row 2 — partial batch defers enqueue behind emit and keeps cursor at batch end.
it("R15-01 partial batch emits task.created before outbox.enqueued and cursor stays at c+200", async () => {
  const { advanceGoal } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["advanceGoal"]);
  const { createFrozenAdvanceStore } = await importAllOrFail(
    "src/orchestration/application/frozen-store-bridge.ts",
    ["createFrozenAdvanceStore"],
  );
  const events = [
    RECEIVED,
    event(2, "task.evidence", { scope_ok: true, task_id: TASK }),
    ...Array.from({ length: 299 }, (_, index) => event(index + 3, "worker.output", { task_id: TASK })),
  ];
  const steppedByTx: number[][] = [];
  let stepped: number[] = [];
  const store = r7Store({ events, cursor: 0, strictDrafts: true });
  const lease = await store.acquireLease(GOAL, "host-r15");
  const adapter = createFrozenAdvanceStore(store, { holder: "host-r15", epoch: lease.epoch });
  const domain = advanceDomain(store);
  const machine = {
    rehydrate: domain.Goal.rehydrate,
    project: domain.projection,
    step(s: unknown, e: R7Event) {
      stepped.push(e.goal_seq);
      return domain.step(s, e);
    },
  };

  const loopyLimits = {
    guard_causation_depth_max: 10_000,
    guard_events_per_minute_max: 10_000,
    guard_delivery_max: 10_000,
  };
  const head1 = { goal_id: GOAL, cursor: 0, last_seq: 301, kill_requested: false, limits: loopyLimits };
  stepped = [];
  const batch1 = await advanceGoal(head1, adapter, machine);
  steppedByTx.push([...stepped]);
  expect(batch1.cursor).toBe(200);
  const row302 = store.state.events.find((row) => row.goal_seq === 302);
  const row303 = store.state.events.find((row) => row.goal_seq === 303);
  expect(row302?.type).toBe("task.created");
  expect(row303?.type).toBe("outbox.enqueued");
  expect(steppedByTx[0]).toEqual(Array.from({ length: 200 }, (_, index) => index + 1));
  expect(stepped).not.toContain(302);
  expect(stepped).not.toContain(303);

  stepped = [];
  const batch2 = await advanceGoal(
    { goal_id: GOAL, cursor: batch1.cursor, last_seq: 303, kill_requested: false, limits: loopyLimits },
    adapter,
    machine,
  );
  steppedByTx.push([...stepped]);
  const steppedAll = [...steppedByTx[0], ...steppedByTx[1]];
  expect(steppedAll).toEqual(Array.from({ length: 303 }, (_, index) => index + 1));
  expect(new Set(steppedAll).size).toBe(303);
  expect(batch2.cursor).toBe(303);
});

// R15-02: composite abort — lease epoch cutoff must abort in-flight noteDelivery (frozen bridge / live host).
it("R15-02a renew cutoff aborts in-flight noteDelivery with zero commits", async () => {
  const { createFrozenAdvanceStore } = await importAllOrFail(
    "src/orchestration/application/frozen-store-bridge.ts",
    ["createFrozenAdvanceStore"],
  );
  let release!: () => void;
  const inflight = new Promise<void>((resolve) => { release = resolve; });
  const leaseCtl = new TxAbortController();
  const store = r7Store({
    events: [RECEIVED],
    cursor: 0,
    onNoteDelivery: () => inflight,
  });
  const lease = await store.acquireLease(GOAL, "host-r15");
  const adapter = createFrozenAdvanceStore(
    store,
    { holder: "host-r15", epoch: lease.epoch },
    undefined,
    undefined,
    () => true,
    () => leaseCtl.signal,
  );
  const note = adapter.noteDelivery(GOAL, 1);
  await flushTicks(2);
  leaseCtl.abort();
  release();
  await expect(note).rejects.toMatchObject({ code: "Aborted" });
  expect(store.calls.noteDelivery.length).toBe(0);
  expect(store.state.cursor).toBe(0);
});

// R15-02: lockSignal must not shadow lease abort during in-flight withGoalTx.
it("R15-02b composite signal aborts withGoalTx in flight when lease epoch ends", async () => {
  const { createFrozenAdvanceStore } = await importAllOrFail(
    "src/orchestration/application/frozen-store-bridge.ts",
    ["createFrozenAdvanceStore"],
  );
  let release!: () => void;
  const inflight = new Promise<void>((resolve) => { release = resolve; });
  const leaseCtl = new TxAbortController();
  const lockCtl = new TxAbortController();
  const store = r7Store({
    events: [RECEIVED],
    cursor: 0,
    beforeCommit: () => inflight,
  });
  const lease = await store.acquireLease(GOAL, "host-r15");
  const adapter = createFrozenAdvanceStore(
    store,
    { holder: "host-r15", epoch: lease.epoch },
    undefined,
    undefined,
    () => true,
    () => leaseCtl.signal,
  );
  const work = adapter.withGoalTx(GOAL, async (tx) => {
    await tx.append?.({
      goal_seq: 0,
      type: "goal.stopped",
      v: 1,
      actor: "host",
      idem_key: "goal.stopped:test",
      payload: { reason: "test" },
    });
  }, lockCtl.signal);
  await flushTicks(2);
  leaseCtl.abort();
  release();
  await expect(work).rejects.toMatchObject({ code: "Aborted" });
  expect(store.state.events.some((row) => row.type === "goal.stopped")).toBe(false);
  expect(store.state.cursor).toBe(0);
});

// R15-02: in-flight withEmergencyTx must observe lease epoch cutoff.
it("R15-02c renew cutoff aborts in-flight withEmergencyTx with zero commits", async () => {
  const { createFrozenAdvanceStore } = await importAllOrFail(
    "src/orchestration/application/frozen-store-bridge.ts",
    ["createFrozenAdvanceStore"],
  );
  let release!: () => void;
  const inflight = new Promise<void>((resolve) => { release = resolve; });
  const leaseCtl = new TxAbortController();
  const store = r7Store({
    events: [RECEIVED],
    cursor: 0,
    beforeCommit: () => inflight,
  });
  const lease = await store.acquireLease(GOAL, "host-r15");
  const adapter = createFrozenAdvanceStore(
    store,
    { holder: "host-r15", epoch: lease.epoch },
    undefined,
    undefined,
    () => true,
    () => leaseCtl.signal,
  );
  const emergency = adapter.withEmergencyTx(GOAL, async (tx) => {
    await tx.append?.({
      goal_seq: 0,
      type: "guard.escalated",
      v: 1,
      actor: "host",
      idem_key: "guard.escalated:test",
      payload: { level: "abort", detector: "causation_depth" },
    });
  });
  await flushTicks(2);
  leaseCtl.abort();
  release();
  await expect(emergency).rejects.toMatchObject({ code: "Aborted" });
  expect(store.state.deadLetters.length).toBe(0);
  expect(store.state.cursor).toBe(0);
});

function r15contLivePorts(
  store: ReturnType<typeof r7Store> & { renewLease?: typeof ReturnType<typeof r7Store>["renewLease"] },
  nowMs: () => number,
) {
  const domain = advanceDomain(store);
  return importAllOrFail("src/orchestration/application/live-host-ports.ts", ["buildLiveHostPorts"]).then(({ buildLiveHostPorts }) =>
    buildLiveHostPorts(
      {
        store,
        executors: wireTestRegistry(),
        faults: { hit() {}, async pause() {} },
        machine: {
          rehydrate: domain.Goal.rehydrate,
          step: domain.step,
          projection: domain.projection,
          emergencyStop: domain.emergencyStop,
        },
        policy: domain.Policy,
        runtime: domain.AgentRuntime,
        contextBuilder: domain.ContextBuilder,
        holder: "host-r15cont",
        nowMs,
        timeScale: 1,
      },
      { wake: () => undefined, unsubs: [] },
    ),
  );
}

/** Renew failure arms cutoff; advancing fake clock + timer past 1s fires epoch abort. */
async function armRenewCutoffOnPorts(ports: { renewLease(goalId: string): void }, nowMs: { now: number }, goalId = GOAL) {
  ports.renewLease(goalId);
  await flushTicks(4);
  nowMs.now += 1_050;
  await vi.advanceTimersByTimeAsync(1_050);
}

// R15cont-02a: buildLiveHostPorts renewLease failure + cutoff timer aborts in-flight noteDelivery.
it("R15cont-02a buildLiveHostPorts renew cutoff aborts in-flight noteDelivery with zero commits", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const nowMs = { now: 1_000_000 };
  let release!: () => void;
  const inflight = new Promise<void>((resolve) => {
    release = resolve;
  });
  let renewCalls = 0;
  let noteSignal: { readonly aborted?: boolean; addEventListener?(t: "abort", l: () => void): void } | undefined;
  let sawAbortEvent = false;
  const base = r7Store({
    events: [RECEIVED, event(2, "task.evidence", { scope_ok: true, task_id: TASK })],
    cursor: 0,
    strictDrafts: true,
    onNoteDelivery: () => inflight,
  });
  const store = {
    ...base,
    async renewLease(goal: string, holder: string, epoch: number) {
      renewCalls += 1;
      if (renewCalls >= 1) throw Object.assign(new Error("pg down"), { code: "StoreUnavailable" });
      return base.renewLease(goal, holder, epoch);
    },
    async noteDelivery(
      goal?: string,
      lease?: unknown,
      consumer?: string,
      seq?: number,
      signal?: { readonly aborted?: boolean; addEventListener?(t: "abort", l: () => void): void },
    ) {
      noteSignal = signal;
      signal?.addEventListener?.("abort", () => {
        sawAbortEvent = true;
      });
      return base.noteDelivery(goal, lease, consumer, seq, signal as AbortSignal);
    },
  };
  const ports = await r15contLivePorts(store, () => nowMs.now);
  const advancePromise = ports.advanceGoal(GOAL);
  await flushTicks(6);
  await armRenewCutoffOnPorts(ports, nowMs);
  expect(sawAbortEvent || noteSignal?.aborted === true, "noteDelivery signal aborted while inflight").toBe(true);
  release();
  await flushTicks(8);
  await ports.waitTransactions?.();
  expect(base.calls.noteDelivery.length).toBe(0);
  expect(base.state.cursor).toBe(0);
  expect(base.state.events.some((row) => row.type === "task.created")).toBe(false);
  await advancePromise;
});

// R15cont-02b: headForGoal withGoalTx must observe epoch cutoff (not only lockSignal).
it("R15cont-02b buildLiveHostPorts renew cutoff aborts in-flight headForGoal withGoalTx", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const nowMs = { now: 2_000_000 };
  let release!: () => void;
  const inflight = new Promise<void>((resolve) => {
    release = resolve;
  });
  let renewCalls = 0;
  let headSignal: { readonly aborted?: boolean; addEventListener?(t: "abort", l: () => void): void } | undefined;
  let sawAbortEvent = false;
  const base = r7Store({
    events: [RECEIVED, event(2, "task.evidence", { scope_ok: true, task_id: TASK })],
    cursor: 0,
    beforeCommit: () => inflight,
    onNoteDelivery: () => inflight,
    strictDrafts: true,
  });
  const store = {
    ...base,
    async renewLease(goal: string, holder: string, epoch: number) {
      renewCalls += 1;
      throw Object.assign(new Error("pg down"), { code: "StoreUnavailable" });
    },
    withGoalTx(
      goal: string,
      lease: { holder: string; epoch: number },
      run: (tx: unknown) => unknown,
      signal?: { readonly aborted?: boolean; addEventListener?(t: "abort", l: () => void): void },
    ) {
      if (base.calls.withGoalTx.length === 0) {
        headSignal = signal;
        signal?.addEventListener?.("abort", () => {
          sawAbortEvent = true;
        });
      }
      return base.withGoalTx(goal, lease, run, signal as AbortSignal);
    },
  };
  const ports = await r15contLivePorts(store, () => nowMs.now);
  const advancePromise = ports.advanceGoal(GOAL);
  await flushTicks(6);
  expect(
    headSignal,
    `headForGoal withGoalTx signal captured (withGoalTx calls=${base.calls.withGoalTx.length})`,
  ).toBeDefined();
  await armRenewCutoffOnPorts(ports, nowMs);
  expect(sawAbortEvent || headSignal?.aborted === true, "head withGoalTx signal aborted while inflight").toBe(true);
  release();
  await flushTicks(8);
  await ports.waitTransactions?.();
  expect(base.state.cursor).toBe(0);
  expect(base.violations.length).toBe(0);
  await advancePromise;
});

// R15cont-02c: forKill advance with active lockSignal and in-flight append withGoalTx.
it("R15cont-02c buildLiveHostPorts forKill renew cutoff aborts in-flight withGoalTx under lock", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const nowMs = { now: 3_000_000 };
  let release!: () => void;
  const inflight = new Promise<void>((resolve) => {
    release = resolve;
  });
  let writeSignal: { readonly aborted?: boolean; addEventListener?(t: "abort", l: () => void): void } | undefined;
  let sawAbortEvent = false;
  const base = r7Store({
    events: [RECEIVED, event(2, "operator.kill", { scope: "goal", kill_id: KILL })],
    cursor: 0,
    goal: { kill_requested: true },
    killPending: [{ goal_id: GOAL, kill_id: KILL }],
    beforeCommit: () => inflight,
    onNoteDelivery: () => inflight,
  });
  const store = {
    ...base,
    async renewLease() {
      throw Object.assign(new Error("pg down"), { code: "StoreUnavailable" });
    },
    withGoalTx(
      goal: string,
      lease: { holder: string; epoch: number },
      run: (tx: unknown) => unknown,
      signal?: { readonly aborted?: boolean; addEventListener?(t: "abort", l: () => void): void },
    ) {
      if (writeSignal === undefined) {
        writeSignal = signal;
        signal?.addEventListener?.("abort", () => {
          sawAbortEvent = true;
        });
      }
      return base.withGoalTx(goal, lease, run, signal as AbortSignal);
    },
  };
  const ports = await r15contLivePorts(store, () => nowMs.now);
  const killAdvance = ports.advance(GOAL, undefined, KILL);
  await flushTicks(16);
  expect(
    writeSignal,
    `kill write withGoalTx in flight (withGoalTx calls=${base.calls.withGoalTx.length})`,
  ).toBeDefined();
  await armRenewCutoffOnPorts(ports, nowMs);
  expect(sawAbortEvent || writeSignal?.aborted === true, "forKill withGoalTx signal aborted while inflight").toBe(true);
  release();
  await flushTicks(8);
  await ports.waitTransactions?.();
  expect(base.state.events.some((row) => row.type === "goal.stopped")).toBe(false);
  await killAdvance;
});

// R16-06: turnTx in-flight renew cutoff aborts before tool events commit.
it("R16-06 turnTx renew cutoff aborts in-flight recordToolEvent with zero tool commits", async () => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  const nowMs = { now: 6_000_000 };
  let release!: () => void;
  const inflight = new Promise<void>((resolve) => {
    release = resolve;
  });
  const base = r7Store({
    events: [
      RECEIVED,
      event(2, "task.evidence", { scope_ok: true, task_id: TASK }),
      event(3, "task.created", { task_id: TASK, role: "worker" }),
      event(4, "agent.turn.started", { turn_id: "turn-r16", model: "m" }),
    ],
    cursor: 0,
    goal: { needs_turn: true, state: "working" },
    beforeCommit: () => inflight,
    strictDrafts: true,
  });
  const store = {
    ...base,
    async renewLease() {
      throw Object.assign(new Error("pg down"), { code: "StoreUnavailable" });
    },
  };
  const domain = advanceDomain(store);
  domain.AgentRuntime = {
    async runTurn(_ctx: unknown, sink: { onToolCall(call: unknown): void }) {
      sink.onToolCall({ name: "read", args: {} });
      await inflight;
      return { usage: { input_tokens: 1, output_tokens: 1 } };
    },
  };
  const ports = await importAllOrFail("src/orchestration/application/live-host-ports.ts", ["buildLiveHostPorts"]).then(({ buildLiveHostPorts }) =>
    buildLiveHostPorts(
      {
        store,
        executors: wireTestRegistry(),
        faults: { hit() {}, async pause() {} },
        machine: {
          rehydrate: domain.Goal.rehydrate,
          step: domain.step,
          projection: domain.projection,
          emergencyStop: domain.emergencyStop,
        },
        policy: domain.Policy,
        runtime: domain.AgentRuntime,
        contextBuilder: domain.ContextBuilder,
        holder: "host-r16-turn",
        nowMs: () => nowMs.now,
        timeScale: 1,
      },
      { wake: () => undefined, unsubs: [] },
    ),
  );
  const advancePromise = ports.advanceGoal(GOAL);
  await flushTicks(10);
  await armRenewCutoffOnPorts(ports, nowMs);
  release();
  await flushTicks(12);
  await ports.waitTransactions?.();
  await advancePromise;
  expect(base.state.events.some((row) => row.type === "tool.called")).toBe(false);
  expect(base.state.events.some((row) => row.type === "agent.turn.completed")).toBe(false);
});