// R7-05: the kill slot works on the frozen (async) C2 port. The host adapter awaits the pending
// list, the incomplete list, the takeover and resumeKill; a single-Goal kill whose registration is
// already complete is found through the Goal's own operator.kill event; the advance is fenced by
// the epoch the takeover returned; resumeIncomplete does not wait for the takeover scan; and an
// async listGoalsToAdvance result does not re-trigger the poll forever.
import { formalAllowedTools, formalDetectRunaway, flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { afterEach, expect, it } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { GOAL, GOAL_B, KILL } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event } from "./r7-store.js";

const DB_NOW = "2026-11-28T12:00:00.000Z";
const DB_NOW_MS = Date.parse(DB_NOW);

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
  causation_id: null,
  payload,
});

const RECEIVED = event(1, "goal.received", {
  objective: "fix the off-by-one",
  budget: { max_tokens: 100_000, max_agent_turns: 4, max_worker_runs: 2, max_wall_clock_s: 600 },
  limits_snapshot: { turn_timeout_ms: 5_000, turn_token_reserve: 60_000 },
});
const OPERATOR_KILL = event(2, "operator.kill", { scope: "goal", request_id: "r_01ARZ3NDEKTSV4RRFFQ69G5FAV", kill_id: KILL });

function killedGoalDomain(store: ReturnType<typeof r7Store>) {
  return {
    EventStoreFactory: { create: () => store },
    Goal: { rehydrate() { return {}; } },
    step(state: unknown) { return { state, effects: [] }; },
    projection() {
      return { state: "stopped", stop_reason: "kill_switch", needs_turn: false, tasks: [] };
    },
    detectRunaway: formalDetectRunaway,
    allowedTools: formalAllowedTools,
    emergencyStop() { return []; },
    Policy: { check() { return { allow: true }; } },
    AgentRuntime: { async runTurn() { return {}; } },
    ContextBuilder: { build() { return { prompt_version: "p7", system: "s", user: "u" }; } },
  };
}

it("the kill slot awaits the pending list and advances with the epoch an async takeover returned", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  // The old host still holds the lease (it is stalled): acquireLease must fail for this host and
  // only takeOverForKill can hand the Goal over, one turn of the event loop later.
  const store = r7Store({
    events: [RECEIVED, OPERATOR_KILL],
    cursor: 0,
    goal: { kill_requested: true },
    killPending: [{ goal_id: GOAL, kill_id: KILL, lease_holder: "stalled-host" }],
    leaseHeldBy: { [GOAL]: "stalled-host" },
    takeoverEpoch: 7,
    asyncLists: true,
  });
  const wired = wireLiveHost({
    domain: killedGoalDomain(store),
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-1",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  // One kill-slot poll is enough: list, takeover, advance.
  wired.host.tick(DB_NOW_MS);
  await flushTicks(40);
  expect(store.calls.listKills).toHaveLength(1);
  expect(store.calls.takeOvers).toEqual([{ goalId: GOAL, killId: KILL, taker: "host-1" }]);
  // The takeover's epoch is the lease every kill transaction is fenced by; nothing was acquired.
  expect(store.leaseOf(GOAL)).toBe(7);
  expect(store.calls.withGoalTx.length).toBeGreaterThan(0);
  expect(store.calls.withGoalTx.every((call) => call.lease.epoch === 7 && call.lease.holder === "host-1")).toBe(true);
  expect(store.calls.leases.filter((call) => call.op === "acquire")).toEqual([]);
  // operator.kill was folded exactly once and the Goal is stopped.
  expect(store.state.events.map((row) => row.type)).toEqual(["goal.received", "operator.kill"]);
  expect(store.state.cursor).toBe(2);
  expect(store.state.projections.at(-1)?.patch).toMatchObject({ state: "stopped", stop_reason: "kill_switch" });
  expect(store.violations).toEqual([]);
  expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
});

it("a single-Goal kill whose registration is complete is found through the Goal's operator.kill event", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  // K2 committed: the request is `completed`, so listIncompleteKills() no longer names the Goal
  // and C2 `listKillPending()` returns Goal ids only.
  const store = r7Store({
    events: [RECEIVED, OPERATOR_KILL],
    cursor: 0,
    goal: { kill_requested: true },
    killPending: [GOAL],
    incompleteKills: [],
    leaseHeldBy: { [GOAL]: "stalled-host" },
    takeoverEpoch: 9,
    asyncLists: true,
  });
  const wired = wireLiveHost({
    domain: killedGoalDomain(store),
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-1",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.tick(DB_NOW_MS);
  await flushTicks(40);
  // The authoritative kill id is the one persisted on the Goal, never an empty string.
  expect(store.calls.takeOvers).toEqual([{ goalId: GOAL, killId: KILL, taker: "host-1" }]);
  expect(store.calls.withGoalTx.every((call) => call.lease.epoch === 9)).toBe(true);
  expect(store.state.cursor).toBe(2);
  expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
});

it("resumeIncomplete does not wait for the kill takeover scan", async () => {
  const { createSchedulerLoops } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["createSchedulerLoops"]);
  let release: () => void = () => undefined;
  const listing = new Promise<void>((resolve) => {
    release = resolve;
  });
  const taken: string[] = [];
  const resumed: string[] = [];
  const loops = createSchedulerLoops({
    holder: "h1",
    listGoalsToAdvance() {
      return [];
    },
    writeHeartbeat() {},
    listKillPending() {
      // The pending list is slow (the store is busy with the stalled holder).
      return listing.then(() => [{ goal_id: GOAL, kill_id: KILL, lease_holder: "h2" }]);
    },
    tryLock() {
      return false;
    },
    takeOverForKill(goalId: string) {
      taken.push(goalId);
      return { epoch: 4 };
    },
    advance() {},
    listIncompleteKills() {
      return [{ kill_id: "kill-old", registered_at: "2026-11-28T11:59:58.000Z" }];
    },
    resumeKill(killId: string) {
      resumed.push(killId);
    },
  });
  loops.tick(DB_NOW_MS);
  await flushTicks(10);
  // The requester of a global kill that died must not wait for someone else's takeover.
  expect(resumed).toEqual(["kill-old"]);
  expect(taken).toEqual([]);
  release();
  await flushTicks(10);
  expect(taken).toEqual([GOAL]);
});

it("resumeIncomplete awaits resumeKill before it returns", async () => {
  const { resumeIncomplete } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["resumeIncomplete"]);
  let release: () => void = () => undefined;
  const storing = new Promise<void>((resolve) => {
    release = resolve;
  });
  let settled = false;
  const done = resumeIncomplete(
    {
      listIncompleteKills() {
        return [{ kill_id: KILL, registered_at: "2026-11-28T11:59:58.000Z" }];
      },
      resumeKill() {
        return storing;
      },
    },
    DB_NOW_MS,
  );
  void done.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await flushTicks(8);
  expect(settled).toBe(false);
  release();
  await done;
  expect(settled).toBe(true);
});

it("a requester that died after registering a global kill is resumed through the live host", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const store = r7Store({
    events: [RECEIVED, event(2, "task.created", { task_id: "t_01ARZ3NDEKTSV4RRFFQ69G5FAV", role: "worker" })],
    cursor: 2,
    killPending: [GOAL_B],
    incompleteKills: [{ kill_id: KILL, registered_at: "2026-11-28T11:59:58.500Z", pending_goal_ids: [GOAL_B] }],
    leaseHeldBy: { [GOAL_B]: "gone-host" },
    takeoverEpoch: 3,
    asyncLists: true,
  });
  const wired = wireLiveHost({
    domain: killedGoalDomain(store),
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-1",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.tick(DB_NOW_MS);
  await flushTicks(40);
  // Registered 1.5 s ago on the database clock and not complete: resume it, and process its member.
  expect(store.calls.resumed).toEqual([KILL]);
  expect(store.calls.takeOvers).toEqual([{ goalId: GOAL_B, killId: KILL, taker: "host-1" }]);
  expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
});

it("an async listGoalsToAdvance result does not re-trigger the poll forever", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const store = r7Store({ events: [RECEIVED], cursor: 0, goalsToAdvance: [GOAL], asyncLists: true });
  const wired = wireLiveHost({
    domain: killedGoalDomain(store),
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-1",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  try {
    wired.host.doorbell();
    await flushTicks(12);
    const lists = store.calls.listGoals.length;
    const transactions = store.calls.withGoalTx.length;
    // A non-empty result is delivered to the scheduler; it is not a reason to list again.
    expect(lists).toBe(1);
    expect(transactions).toBeGreaterThan(0);
    await flushTicks(12);
    expect(store.calls.listGoals.length).toBe(lists);
    expect(store.calls.withGoalTx.length).toBe(transactions);
  } finally {
    // Stop the loops whatever the outcome, so a runaway poll cannot outlive the case.
    wired.host.closeClaims();
  }
  expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
});
