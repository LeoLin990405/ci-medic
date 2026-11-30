// R7-02: the C4 cursor is inclusive, C2 `after_seq` is exclusive; C3 gets `{ hash }`; projections come
// from C3 `projection(state)`; the turn is arbitrated on the post-batch state.
// Every store here is the strict frozen-port double (r7-store.ts): async, strictly exclusive reads.
import { formalAllowedTools, formalDetectRunaway, emitTaskCreatedDraft, flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { GOAL, REVIEW_TASK, TASK } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event } from "./r7-store.js";

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

const event = (goalSeq: number, type: string, payload: unknown = {}): R7Event => ({
  goal_seq: goalSeq,
  type,
  id: r7EventId(goalSeq),
  causation_id: goalSeq === 1 ? null : r7EventId(goalSeq - 1),
  payload,
});

const RECEIVED = event(1, "goal.received", {
  objective: "fix the off-by-one",
  budget: { max_tokens: 100_000, max_agent_turns: 4, max_worker_runs: 2, max_wall_clock_s: 600 },
  limits_snapshot: { turn_timeout_ms: 12_345, turn_token_reserve: 60_000, worker_timeout_ms: 1000, review_timeout_ms: 1000 },
});

it("translates the inclusive C4 fromSeq into the exclusive C2 after_seq", async () => {
  const { createFrozenAdvanceStore, readEventsPaged } = await importAllOrFail(
    "src/orchestration/application/frozen-store-bridge.ts",
    ["createFrozenAdvanceStore", "readEventsPaged"],
  );
  const store = r7Store({ events: [event(1, "goal.received"), event(2, "worker.started"), event(3, "worker.output"), event(4, "worker.output"), event(5, "worker.output")] });
  const lease = await store.acquireLease(GOAL, "host-1");
  const adapter = createFrozenAdvanceStore(store, { holder: "host-1", epoch: lease.epoch });

  // Cursor 0 means "give me from seq 1": the store is asked for everything after 0.
  expect((await adapter.readEvents(GOAL, 1, 500)).map((row) => row.goal_seq)).toEqual([1, 2, 3, 4, 5]);
  expect(store.calls.readEvents.at(-1)?.afterSeq).toBe(0);
  // Cursor 2 means "give me from seq 3".
  expect((await adapter.readEvents(GOAL, 3, 500)).map((row) => row.goal_seq)).toEqual([3, 4, 5]);
  expect(store.calls.readEvents.at(-1)?.afterSeq).toBe(2);

  // Paging starts at the same inclusive boundary, never asks the same page twice, and stops on
  // the first short page (the last call returns nothing after seq 5).
  const paged = await readEventsPaged(store, GOAL, 2, 2);
  expect(paged.map((row) => row.goal_seq)).toEqual([2, 3, 4, 5]);
  expect(store.calls.readEvents.slice(-3)).toEqual([
    { goalId: GOAL, afterSeq: 1, limit: 2 },
    { goalId: GOAL, afterSeq: 3, limit: 2 },
    { goalId: GOAL, afterSeq: 5, limit: 2 },
  ]);
});

it("advances the first event from cursor 0 and pages a 1203-event history through a strictly exclusive store", async () => {
  const { createFrozenAdvanceStore } = await importAllOrFail("src/orchestration/application/frozen-store-bridge.ts", [
    "createFrozenAdvanceStore",
  ]);
  const { advanceGoal } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["advanceGoal"]);

  // From cursor 0 the very first event must be stepped; the Goal may not stay parked at 0.
  const fresh = r7Store({ events: [RECEIVED, event(2, "task.evidence", { scope_ok: true })], cursor: 0 });
  const freshLease = await fresh.acquireLease(GOAL, "host-1");
  const freshStepped: number[] = [];
  const freshResult = await advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 2, kill_requested: false },
    createFrozenAdvanceStore(fresh, { holder: "host-1", epoch: freshLease.epoch }),
    {
      rehydrate() {
        return {};
      },
      project() {
        return { state: "working" };
      },
      step(state: unknown, seen: R7Event) {
        freshStepped.push(seen.goal_seq);
        return { state, effects: [] };
      },
    },
  );
  expect(freshStepped).toEqual([1, 2]);
  expect(freshResult.cursor).toBe(2);
  expect(fresh.state.cursor).toBe(2);

  // A long history is read in exclusive pages whose ends meet; nothing is skipped or repeated. The
  // rows are `worker.output` records without a cause of their own — not one 1200-link causation
  // chain, which the L3 guard (R7-04) would rightly stop.
  const total = 1203;
  const events = Array.from({ length: total}, (_, index) => ({
    ...event(index + 1, index === 0 ? "goal.received" : "worker.output"),
    causation_id: null,
  }));
  const store = r7Store({ events, cursor: 1200 });
  const lease = await store.acquireLease(GOAL, "host-1");
  const rehydrated: number[][] = [];
  const stepped: number[] = [];
  const result = await advanceGoal(
    { goal_id: GOAL, cursor: 1200, last_seq: total, kill_requested: false },
    createFrozenAdvanceStore(store, { holder: "host-1", epoch: lease.epoch }),
    {
      rehydrate(seen: R7Event[]) {
        rehydrated.push(seen.map((row) => row.goal_seq));
        return {};
      },
      project() {
        return { state: "working" };
      },
      step(state: unknown, seen: R7Event) {
        stepped.push(seen.goal_seq);
        return { state, effects: [] };
      },
    },
  );
  // History is read in exclusive pages whose ends meet and never beyond the cursor; the backlog
  // is one bounded read. Nothing is skipped or repeated.
  expect(store.calls.readEvents.map((call) => [call.afterSeq, call.limit])).toEqual([
    [0, 500],
    [500, 500],
    [1000, 200],
    [1200, 200],
  ]);
  expect(rehydrated).toEqual([Array.from({ length: 1200 }, (_, index) => index + 1)]);
  expect(stepped).toEqual([1201, 1202, 1203]);
  expect(result.cursor).toBe(1203);
});

it("writes C3 projection(state) as the C2 Goal fields plus one row per Task", async () => {
  const { createFrozenAdvanceStore } = await importAllOrFail("src/orchestration/application/frozen-store-bridge.ts", [
    "createFrozenAdvanceStore",
  ]);
  const store = r7Store({ events: [RECEIVED], cursor: 0 });
  const lease = await store.acquireLease(GOAL, "host-1");
  const adapter = createFrozenAdvanceStore(store, { holder: "host-1", epoch: lease.epoch });
  const worker = { task_id: TASK, role: "worker", state: "succeeded" };
  const review = { task_id: REVIEW_TASK, role: "reviewer", state: "pending" };
  await adapter.withGoalTx(GOAL, (tx) =>
    tx.writeProjection?.(
      {
        state: "reviewing",
        size: "small",
        outcome: null,
        stop_reason: null,
        spent: { tokens: 40_000, agent_turns: 1, worker_runs: 1, wall_clock_s: 3 },
        awaiting: { phase: "finalize", attempt: 1, awaiting_seq: 3 },
        needs_turn: true,
        guard_narrowed: true,
        tasks: [worker, review],
      },
      "normal",
    ),
  );
  // The bridge omits C3's null enum fields from the C2 patch. Tasks are rows of their own.
  expect(store.state.projections).toEqual([
    {
      patch: {
        state: "reviewing",
        size: "small",
        spent: { tokens: 40_000, agent_turns: 1, worker_runs: 1, wall_clock_s: 3 },
        needs_turn: true,
        projection_source: "normal",
      },
    },
  ]);
  expect(store.state.taskProjections).toEqual([worker, review]);

  await adapter.withEmergencyTx?.(GOAL, (tx) =>
    tx.writeProjection?.(
      { reason: "internal_error", summary: "cascade limit", open_worker_tasks: [], active_timer_keys: [] },
      "emergency",
    ),
  );
  // The emergency projection is the terminal C2 shape (C2-PORT-04), not C4's facts record.
  expect(store.state.projections.at(-1)?.patch).toEqual({
    state: "stopped",
    stop_reason: "internal_error",
    projection_source: "emergency",
  });
  expect(store.violations).toEqual([]);
});

it("gives C3 `{ hash }`, folds under the lease never probing epoch 0, and runs the turn on the post-batch state", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const store = r7Store({ events: [RECEIVED, event(2, "task.evidence", { scope_ok: true })], cursor: 0, goalsToAdvance: [GOAL] });
  let hashSeen: string | undefined;
  const depsSeen: unknown[] = [];
  const built: unknown[] = [];
  const requests: Array<Record<string, unknown>> = [];
  let resolveTurn: (value: unknown) => void = () => undefined;
  const live = {
    state: "reviewing",
    size: "small",
    outcome: null,
    stop_reason: null,
    spent: { tokens: 40_000, agent_turns: 1, worker_runs: 1, wall_clock_s: 3 },
    awaiting: { phase: "finalize", attempt: 1, awaiting_seq: 3 },
    needs_turn: true,
    guard_narrowed: true,
    tasks: [{ task_id: TASK, role: "worker", state: "succeeded" }, { task_id: REVIEW_TASK, role: "reviewer", state: "pending" }],
  };
  const idle = {
    state: "working",
    size: "small",
    outcome: null,
    stop_reason: null,
    spent: { tokens: 0, agent_turns: 0, worker_runs: 0, wall_clock_s: 0 },
    awaiting: null,
    needs_turn: false,
    guard_narrowed: false,
    tasks: [],
  };
  const domain = {
    EventStoreFactory: { create: () => store },
    Goal: {
      // Frozen C3 signature: `Goal.rehydrate(events, deps)` with `deps = { hash(utf8) → 64hex }`.
      rehydrate(_events: R7Event[], deps: { hash(utf8: string): string }) {
        hashSeen = deps.hash("abc");
        return { reviewRegistered: false };
      },
    },
    step(state: { reviewRegistered: boolean }, seen: R7Event, deps: { hash(utf8: string): string }) {
      depsSeen.push(deps);
      if (seen.type === "task.evidence") {
        return {
          state: { reviewRegistered: true },
          effects: [
            { kind: "emit", type: "task.created", draft: emitTaskCreatedDraft(REVIEW_TASK, "reviewer") },
            { effect: "enqueue", kind: "run_review", task_id: REVIEW_TASK, idem_key: `run_review:${REVIEW_TASK}` },
          ],
        };
      }
      return { state, effects: [] };
    },
    // C3 `projection(state)`: the fold at the cursor, not the state object itself.
    projection(state: { reviewRegistered: boolean }) {
      return state.reviewRegistered ? live : idle;
    },
    detectRunaway: formalDetectRunaway,
    allowedTools: formalAllowedTools,
    emergencyStop() {
      return [];
    },
    Policy: { check() { return { allow: true, flags: [] }; } },
    AgentRuntime: {
      runTurn(request: Record<string, unknown>) {
        requests.push(request);
        return new Promise((resolve) => {
          resolveTurn = resolve;
        });
      },
    },
    ContextBuilder: {
      build(input: unknown) {
        built.push(input);
        return { prompt_version: "p7", system: "s", user: "u" };
      },
    },
  };
  const wired = wireLiveHost({
    domain,
    registry: wireTestRegistry(),
    faults: { hit() {}, async pause() {} },
    holder: "host-1",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok, wired.ok ? "" : wired.detail).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.doorbell();
  await flushTicks(40);

  // No probe transaction: every goal transaction carries the lease this host acquired, never epoch 0.
  const epoch = store.leaseOf(GOAL);
  expect(epoch).toBe(1);
  expect(store.calls.withGoalTx.length).toBeGreaterThan(0);
  expect(store.calls.withGoalTx.filter((call) => call.lease.epoch !== epoch)).toEqual([]);
  expect(store.calls.withGoalTx.some((call) => call.lease.epoch === 0)).toBe(false);

  // C3 `Deps = { hash(utf8) → 64hex }` reaches rehydrate and every step: batch events including
  // `outbox.enqueued` and the turn-open transaction.
  expect(hashSeen).toBe(sha256("abc"));
  expect(depsSeen.length).toBe(5);
  expect(depsSeen.every((deps) => (deps as { hash(utf8: string): string }).hash("abc") === sha256("abc"))).toBe(true);

  // The fold committed as C2 rows: Goal fields, one row per Task, the command, the cursor.
  expect(store.state.projections.at(-1)?.patch).toEqual({
    state: "reviewing",
    size: "small",
    spent: { tokens: 40_000, agent_turns: 1, worker_runs: 1, wall_clock_s: 3 },
    needs_turn: true,
    projection_source: "normal",
  });
  // One row per Task in the latest commit; every normal commit that moves the cursor writes them
  // again (C4-SCH-04), and the turn-open transaction is one.
  expect(store.state.taskProjections.slice(-live.tasks.length)).toEqual(live.tasks);
  // The effect record is normalized to the C2 command shape (kind, task_id, idem_key, payload).
  expect(store.state.commands).toEqual([{ kind: "run_review", task_id: REVIEW_TASK, idem_key: `run_review:${REVIEW_TASK}` }]);
  // The cursor reaches the last stepped event: the batch's three and the agent.turn.started the
  // turn-open transaction appended and stepped (R7-06: never past an unfolded event, never behind one).
  expect(store.state.cursor).toBe(5);
  expect(store.state.events.map((row) => row.type)).toEqual([
    "goal.received", "task.evidence", "task.created", "outbox.enqueued", "agent.turn.started",
  ]);

  // The turn is arbitrated on the state AFTER the batch, with limits read from `goal.received`.
  expect(built).toHaveLength(1);
  expect(built[0]).toMatchObject({ goal_id: GOAL, phase: "finalize", attempt: 1, awaiting_seq: 3 });
  expect(requests).toHaveLength(1);
  expect(requests[0]).toMatchObject({
    goal_id: GOAL,
    phase: "finalize",
    attempt: 1,
    awaiting_seq: 3,
    tool_mode: "narrowed",
    budget_remaining_tokens: 60_000,
    deadline_ms: 12_345,
  });
  const started = store.state.events.find((row) => row.type === "agent.turn.started");
  expect(started).toMatchObject({
    actor: "host",
    idem_key: expect.stringMatching(/^turn:.+:started$/),
    payload: {
      phase: "finalize",
      attempt: 1,
      awaiting_seq: 3,
      prompt_version: "p7",
      reserved_tokens: 60_000,
    },
  });
  expect(store.violations).toEqual([]);

  resolveTurn({
    kind: "failed",
    failure: "llm_unavailable",
    detail: "retries_exhausted",
    invalid_args_preview: null,
    usage: { input_tokens: 0, output_tokens: 0 },
  });
  await flushTicks(40);
  expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
});
