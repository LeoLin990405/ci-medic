// R8c-04: settlement rejections, LifetimeScope backfill, live AbortSignal, and C2 row shapes.
import { afterEach, beforeEach, expect, it } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { flushTicks, minimalUpstreamDomain, wireTestRegistry } from "./r6-helpers.js";
import { GOAL, OUTBOX, TASK, TURN } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event } from "./r7-store.js";

const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => {
  unhandled.push(reason);
});

beforeEach(() => {
  unhandled.length = 0;
});

afterEach(async () => {
  await flushTicks(8);
  expect(unhandled, "no unhandled promise rejection").toEqual([]);
});

const RECEIVED: R7Event = {
  goal_seq: 1,
  type: "goal.received",
  id: r7EventId(1),
  causation_id: null,
  payload: {
    objective: "fix",
    limits_snapshot: { turn_timeout_ms: 5_000, turn_token_reserve: 60_000 },
  },
};

const claim = () => ({
  goal_id: GOAL,
  goalId: GOAL,
  kind: "start_worker" as const,
  outbox_id: OUTBOX,
  claim_token: "tok-1",
  attempts: 1,
  task_id: TASK,
});

it("completeCommand and failCommand rejections produce zero unhandledRejection events", async () => {
  const store = r7Store({
    events: [RECEIVED],
    claims: [[claim()]],
    fail: [{ method: "completeCommand", code: "StoreUnavailable" }],
  });
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const wired = wireLiveHost({
    domain: minimalUpstreamDomain({ create: () => store }),
    registry: wireTestRegistry({
      execute: () => ({ kind: "complete", drafts: [{ type: "worker.exited", reason: "done" }] }),
    }),
    faults: { hit() {}, async pause() {} },
    holder: "host-r8-03",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.doorbell();
  await flushTicks(80);
  expect(store.calls.complete.length).toBeGreaterThanOrEqual(1);
  expect(store.calls.complete.length).toBeLessThanOrEqual(3);
  expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
});

it("TransientExecutorError maps to retry and sandbox_unavailable stays on dead", async () => {
  const { createOrchestrationHost } = await importAllOrFail("src/orchestration/application/host.ts", [
    "createOrchestrationHost",
  ]);
  const failed: unknown[] = [];
  const host = createOrchestrationHost({
    claim(lane: string) {
      if (lane !== "normal") return undefined;
      return { goalId: GOAL, goal_id: GOAL, kind: "start_worker", attempts: 1, outbox_id: OUTBOX, claim_token: "tok-a" };
    },
    runningCount() { return 0; },
    execute() {
      const error = Object.assign(new Error("transient"), { name: "TransientExecutorError" });
      return Promise.reject(error);
    },
    recover: () => Promise.resolve({ kind: "complete", drafts: [] }),
    confirmGone: () => true,
    failCommand(_o, _t, failure: unknown) {
      failed.push(failure);
    },
    completeCommand() {},
    listGoalsToAdvance() { return []; },
    writeHeartbeat() {},
    listKillPending() { return []; },
    takeOverForKill() {},
    advance() {},
    listIncompleteKills() { return []; },
    resumeKill() {},
    renewLease() {},
    advanceGoal() {},
  });
  host.doorbell();
  await flushTicks(8);
  expect((failed[0] as { retry_in_ms?: number })?.retry_in_ms).toBeGreaterThan(0);
  failed.length = 0;
  const host2 = createOrchestrationHost({
    claim(lane: string) {
      if (lane !== "normal") return undefined;
      return { goalId: GOAL, goal_id: GOAL, kind: "start_worker", attempts: 1, outbox_id: OUTBOX, claim_token: "tok-b" };
    },
    runningCount() { return 0; },
    execute() {
      return Promise.resolve({ kind: "dead", error: "box missing", error_code: "sandbox_unavailable" });
    },
    recover: () => Promise.resolve({ kind: "complete", drafts: [] }),
    confirmGone: () => true,
    failCommand(_o, _t, failure: unknown) {
      failed.push(failure);
    },
    completeCommand() {},
    listGoalsToAdvance() { return []; },
    writeHeartbeat() {},
    listKillPending() { return []; },
    takeOverForKill() {},
    advance() {},
    listIncompleteKills() { return []; },
    resumeKill() {},
    renewLease() {},
    advanceGoal() {},
  });
  host2.doorbell();
  await flushTicks(8);
  expect((failed[0] as { dead?: { error_code?: string } })?.dead?.error_code).toBe("sandbox_unavailable");
});

it("aborting sinkSignal after append returns and before commit rejects ToolWriteRejected with zero agent.tool.called", async () => {
  const { recordToolEvent } = await importAllOrFail("src/orchestration/application/turn.ts", ["recordToolEvent"]);
  const { frozenTurnTx } = await importAllOrFail("src/orchestration/application/frozen-store-bridge.ts", ["frozenTurnTx"]);
  const strict = r7Store({ events: [RECEIVED] });
  const lease = await strict.acquireLease(GOAL, "host-1");
  const state = { open_turn_id: TURN, kill_requested: false, terminal: false };
  const store = {
    withGoalTx(goalId: string, run: (tx: unknown) => unknown) {
      return strict.withGoalTx(goalId, { holder: "host-1", epoch: lease.epoch }, (tx) => run(frozenTurnTx(tx as never, state)));
    },
  };
  const controller = new AbortController();
  const sink = controller.signal;
  const staged = strict.state.events.length;
  const write = recordToolEvent({
    view: { goal_id: GOAL, open_turn_id: TURN, kill_requested: false, terminal: false, needs_turn: true },
    event: { kind: "called", name: "get_goal", turn_id: TURN, step: 1, preview: "{}" },
    sink,
    leaseValid: true,
    store,
    persisted: {
      async read() {
        return { cursor: 1, row: {}, events: strict.state.events, open_turn_id: TURN };
      },
      async noteDeliveries() {},
      rehydrate: () => ({}),
      step: () => ({ state: {}, effects: [] }),
      projection: () => ({}),
      view: ({ projection, row, cursor, events }) => ({
        goal_id: GOAL,
        open_turn_id: TURN,
        kill_requested: false,
        terminal: false,
        needs_turn: true,
        phase: "dispatch",
        attempt: 1,
        awaiting_seq: 1,
        row,
        cursor,
        events,
        ...projection,
      }),
    },
    onEvent() {},
  });
  await Promise.resolve();
  controller.abort();
  await expect(write).rejects.toMatchObject({ code: "ToolWriteRejected" });
  expect(strict.state.events).toHaveLength(staged);
});

it("frozenAppend forwards persisted id, ts, and canonical payload to the turn step", async () => {
  const { createFrozenAdvanceStore } = await importAllOrFail("src/orchestration/application/frozen-store-bridge.ts", [
    "createFrozenAdvanceStore",
  ]);
  const strict = r7Store({ events: [RECEIVED] });
  const lease = await strict.acquireLease(GOAL, "host-1");
  const adapter = createFrozenAdvanceStore(strict, { holder: "host-1", epoch: lease.epoch });
  const row = await strict.withGoalTx(GOAL, { holder: "host-1", epoch: lease.epoch }, async (tx) => {
    const bridged = (adapter as { withGoalTx?: unknown }).withGoalTx
      ? await adapter.withGoalTx(GOAL, async (goalTx: { append: (event: Record<string, unknown>) => Promise<unknown> }) => {
          return goalTx.append({
            type: "agent.decision",
            goal_seq: 2,
            payload: {
              turn_id: TURN,
              decision: { tool: "classify", args: { size: "small", reason: "unit test" } },
              usage: { input_tokens: 0, output_tokens: 0 },
            },
          });
        })
      : undefined;
    return bridged ?? tx;
  });
  expect(row).toMatchObject({
    type: "agent.decision",
    id: expect.any(String),
    ts: expect.any(String),
    payload: expect.objectContaining({ turn_id: TURN }),
  });
});