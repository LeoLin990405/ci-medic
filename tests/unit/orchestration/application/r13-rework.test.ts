// R13: audit rework regressions — wireLiveHost paths for lease cutoff, kill isolation, lock deadlines,
// outbox.enqueued folding, tool commit fencing, and guard detector fidelity.
import { formalAllowedTools, formalDetectRunaway, emitTaskCreatedDraft, flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { afterEach, expect, it } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { GOAL, KILL, TASK } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event } from "./r7-store.js";

const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => {
  unhandled.push(reason);
});

afterEach(async () => {
  await flushTicks(6);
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

function advanceDomain(store: ReturnType<typeof r7Store>, stepFn?: (state: unknown, seen: R7Event) => { state: unknown; effects: unknown[] }) {
  return {
    EventStoreFactory: { create: () => store },
    Goal: { rehydrate() { return { phase: "working" }; } },
    step(state: unknown, seen: R7Event) {
      return stepFn?.(state, seen) ?? { state, effects: [] };
    },
    projection(state: unknown) {
      return typeof state === "object" && state !== null ? state : { state: "working" };
    },
    detectRunaway: formalDetectRunaway,
    allowedTools: formalAllowedTools,
    emergencyStop() { return []; },
    Policy: { check() { return { allow: true }; } },
    AgentRuntime: { async runTurn() { return {}; } },
    ContextBuilder: { build() { return { prompt_version: "p7", system: "s", user: "u" }; } },
  };
}

it("makes no write more than one second after renewal failure while the database lease still holds", async () => {
  const { advanceGoal } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["advanceGoal"]);
  const { createFrozenAdvanceStore } = await importAllOrFail(
    "src/orchestration/application/frozen-store-bridge.ts",
    ["createFrozenAdvanceStore"],
  );
  let now = 1_000_000;
  let renewCalls = 0;
  const store = r7Store({ events: [RECEIVED], cursor: 0 });
  const lease = await store.acquireLease(GOAL, "host-r13");
  const adapter = createFrozenAdvanceStore(
    {
      ...store,
      async renewLease(goal: string, holder: string, epoch: number) {
        renewCalls += 1;
        if (renewCalls === 1) return store.renewLease(goal, holder, epoch);
        throw Object.assign(new Error("pg down"), { code: "StoreUnavailable" });
      },
    },
    { holder: "host-r13", epoch: lease.epoch },
    undefined,
    undefined,
    () => {
      if (renewCalls < 2) return true;
      return now - 1_000_000 <= 1_000;
    },
  );
  await advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false },
    adapter,
    { rehydrate() { return {}; }, project() { return {}; }, step(s: unknown) { return { state: s, effects: [] }; } },
    { nowMs: () => now, leaseWritable: () => renewCalls < 2 || now - 1_000_000 <= 1_000 },
  );
  expect(store.state.cursor).toBe(1);
  now += 2_001;
  await expect(
    advanceGoal(
      { goal_id: GOAL, cursor: store.state.cursor, last_seq: 1, kill_requested: false },
      adapter,
      { rehydrate() { return {}; }, project() { return {}; }, step(s: unknown) { return { state: s, effects: [] }; } },
      { nowMs: () => now, renewFailedAtMs: 1_000_000, leaseWritable: () => false },
    ),
  ).rejects.toMatchObject({ code: "LeaseLost" });
  expect(store.state.cursor).toBe(1);
});

it("createFrozenAdvanceStore rejects noteDelivery when the lease epoch is dead", async () => {
  const { createFrozenAdvanceStore } = await importAllOrFail(
    "src/orchestration/application/frozen-store-bridge.ts",
    ["createFrozenAdvanceStore"],
  );
  const store = r7Store({ events: [RECEIVED], cursor: 0 });
  const lease = await store.acquireLease(GOAL, "host-r13");
  const adapter = createFrozenAdvanceStore(
    store,
    { holder: "host-r13", epoch: lease.epoch },
    undefined,
    undefined,
    () => false,
  );
  await expect(adapter.noteDelivery(GOAL, 1)).rejects.toMatchObject({ code: "LeaseLost" });
});

it("pollKillSlot through wireLiveHost isolates getGoal failure and still advances the sibling goal", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const getGoalCalls: string[] = [];
  const storeA = r7Store({
    events: [RECEIVED, event(2, "operator.kill", { scope: "goal", kill_id: KILL })],
    cursor: 0,
    goal: { kill_requested: true },
    killPending: [{ goal_id: "g_fail", kill_id: "kill-fail" }, { goal_id: "g_ok", kill_id: "kill-ok" }],
    asyncLists: true,
  });
  const storeB = r7Store({
    events: [RECEIVED, event(2, "operator.kill", { scope: "goal", kill_id: "kill-ok" })],
    cursor: 0,
    goal: { kill_requested: true },
    takeoverEpoch: 3,
    asyncLists: true,
  });
  const factory = {
    create() {
      return {
        ...storeA,
        async getGoal(id?: string) {
          const goal = typeof id === "string" ? id : GOAL;
          getGoalCalls.push(goal);
          if (goal === "g_fail") throw Object.assign(new Error("pg down"), { code: "StoreUnavailable" });
          return storeB.getGoal(goal);
        },
        listKillPending: storeA.listKillPending.bind(storeA),
        takeOverForKill(goal: string, killId: string, taker: string) {
          if (goal === "g_ok") return storeB.takeOverForKill(goal, killId, taker);
          return storeA.takeOverForKill(goal, killId, taker);
        },
        withGoalTx(goal: string, lease: { holder: string; epoch: number }, run: (tx: unknown) => unknown, signal?: { readonly aborted?: boolean }) {
          if (goal === "g_ok") return storeB.withGoalTx(goal, lease, run, signal);
          return storeA.withGoalTx(goal, lease, run, signal);
        },
        readEvents(goal: string, afterSeq: number, limit: number) {
          if (goal === "g_ok") return storeB.readEvents(goal, afterSeq, limit);
          return storeA.readEvents(goal, afterSeq, limit);
        },
        acquireLease(goal: string, holder: string, ttl?: number) {
          if (goal === "g_ok") return storeB.acquireLease(goal, holder, ttl);
          return storeA.acquireLease(goal, holder, ttl);
        },
        renewLease(goal: string, holder: string, epoch: number) {
          if (goal === "g_ok") return storeB.renewLease(goal, holder, epoch);
          return storeA.renewLease(goal, holder, epoch);
        },
      };
    },
  };
  const wired = wireLiveHost({
    domain: {
      ...advanceDomain(storeA),
      EventStoreFactory: factory,
    },
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-r13",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.tick(Date.now());
  await flushTicks(50);
  expect(getGoalCalls.filter((id) => id === "g_fail").length).toBeGreaterThanOrEqual(1);
  expect(storeB.state.cursor).toBeGreaterThanOrEqual(2);
  await wired.host.shutdown();
});