// R7-03: a transaction callback hands the store its body's promise and every write inside the body
// is awaited, so a failure at any write point rolls the whole transaction back — no partial event,
// command, timer, projection or cursor commit, no write after commit, no unhandled rejection.
import { formalAllowedTools, formalDetectRunaway, emitTaskCreatedDraft, flushTicks, wireTestRegistry } from "./r6-helpers.js";
import { afterEach, beforeEach, expect, it } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { GOAL, REVIEW_TASK, TASK, TURN } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event, type R7Failure, type R7Store } from "./r7-store.js";

const unhandled: unknown[] = [];
process.on("unhandledRejection", (reason) => {
  unhandled.push(reason);
});

beforeEach(() => {
  unhandled.length = 0;
});

afterEach(async () => {
  await flushTicks(6);
  expect(unhandled, "no unhandled promise rejection").toEqual([]);
});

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
  limits_snapshot: { turn_timeout_ms: 5_000, turn_token_reserve: 60_000 },
});
const EVIDENCE = event(2, "task.evidence", { scope_ok: true });

const WORKER = { task_id: TASK, role: "worker", state: "succeeded" };
const REVIEW = { task_id: REVIEW_TASK, role: "reviewer", state: "pending" };
const PROJECTION = {
  state: "reviewing",
  size: "small",
  outcome: null,
  stop_reason: null,
  spent: { tokens: 1, agent_turns: 1, worker_runs: 1, wall_clock_s: 1 },
  awaiting: null,
  needs_turn: false,
  guard_narrowed: false,
  tasks: [WORKER, REVIEW],
};

const codeOf = (error: unknown): string =>
  typeof error === "object" && error !== null && "code" in error ? String((error as { code: unknown }).code) : String(error);

/** Everything the Goal committed, as one comparable snapshot; empty right after a rollback. */
function committedSince(store: R7Store, events: number, cursor: number): string {
  return JSON.stringify({
    events: store.state.events.slice(events).map((row) => row.type),
    cursor: store.state.cursor - cursor,
    projections: store.state.projections.length,
    taskProjections: store.state.taskProjections.length,
    commands: store.state.commands.length,
    scheduled: store.state.scheduled.length,
    cancelled: store.state.cancelled.length,
    fired: store.state.fired.length,
    deadLetters: store.state.deadLetters.length,
    afterCommit: store.violations,
  });
}

const ROLLED_BACK = JSON.stringify({ events: [], cursor: 0, projections: 0, taskProjections: 0, commands: 0, scheduled: 0, cancelled: 0, fired: 0, deadLetters: 0, afterCommit: [] });

/** One run of the operation with the write `point` failing; the store is returned even when it rejected. */
interface Run {
  store: R7Store;
  events: number;
  cursor: number;
  rejected: string;
}

/**
 * Run the operation once per failing write point and report, in one assertion, every write point
 * whose failure did not reject with the injected code and roll the transaction back whole.
 */
async function expectAtomic(points: readonly string[], write: (point: string) => Promise<Run>, code = "Boom"): Promise<void> {
  const problems: string[] = [];
  for (const point of points) {
    const run = await write(point);
    await flushTicks(6);
    if (run.rejected !== code) {
      problems.push(`${point}: ${run.rejected.length > 0 ? `rejected with ${run.rejected}` : "resolved"} instead of ${code}`);
    }
    const left = committedSince(run.store, run.events, run.cursor);
    if (left !== ROLLED_BACK) problems.push(`${point}: committed ${left}`);
    if (unhandled.length > 0) {
      problems.push(`${point}: unhandled rejections ${unhandled.map(codeOf).join(",")}`);
      unhandled.length = 0;
    }
  }
  expect(problems).toEqual([]);
}

// One batch that touches every write: a cascade (emit + enqueue + schedule_timer), a due timer
// (markTimerFired, timer.fired) whose step ends the Goal, so the second due timer is cancelled,
// then the projection (Goal fields + one row per Task) and the cursor.
it("a normal batch rolls back whole when any of its writes fails", async () => {
  const { createFrozenAdvanceStore } = await importAllOrFail("src/orchestration/application/frozen-store-bridge.ts", [
    "createFrozenAdvanceStore",
  ]);
  const { advanceGoal } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["advanceGoal"]);
  const touched = new Set<string>();
  await expectAtomic(
    ["appendEvents", "enqueueCommand", "scheduleTimer", "markTimerFired", "cancelTimer", "updateGoalProjection", "upsertTaskProjection", "advanceCursor"],
    async (point) => {
      const store = r7Store({
        events: [RECEIVED, EVIDENCE],
        cursor: 0,
        fail: [{ method: point, code: "Boom" } satisfies R7Failure],
        dueTimers: [
          { key: "turn:old", purpose: "turn_timeout", ref: TURN, generation: 1 },
          { key: "goal:wallclock", purpose: "goal_wallclock", ref: GOAL, generation: 1 },
        ],
      });
      const lease = await store.acquireLease(GOAL, "host-1");
      let rejected = "";
      try {
        await advanceGoal(
          { goal_id: GOAL, cursor: 0, last_seq: 2, kill_requested: false },
          createFrozenAdvanceStore(store, { holder: "host-1", epoch: lease.epoch }),
          {
            rehydrate() {
              return {};
            },
            project() {
              touched.add("project");
              return PROJECTION;
            },
            step(state: unknown, seen: R7Event) {
              touched.add(seen.type);
              if (seen.type === "task.evidence") {
                return {
                  state,
                  effects: [
                    { kind: "emit", type: "task.created", draft: emitTaskCreatedDraft(REVIEW_TASK, "reviewer") },
                    { effect: "enqueue", kind: "run_review", task_id: REVIEW_TASK, idem_key: `run_review:${REVIEW_TASK}` },
                    { effect: "schedule_timer", key: "goal:wallclock", due_in_ms: 5_000, purpose: "goal_wallclock", ref: GOAL },
                  ],
                };
              }
              if (seen.type === "timer.fired") return { state: { terminal: true }, effects: [] };
              return { state, effects: [] };
            },
          },
        );
      } catch (error) {
        rejected = codeOf(error);
      }
      return { store, events: 2, cursor: 0, rejected };
    },
  );
  // Every write point really was exercised by the batch.
  expect([...touched]).toEqual(expect.arrayContaining(["task.evidence", "task.created", "timer.fired", "project"]));
});

// The emergency transaction (C2 withEmergencyTx) touches: deadLetter, appendEvents
// (guard.escalated, goal.stopped), enqueueCommand (stop_worker), updateGoalProjection, advanceCursor.
it("an emergency stop rolls back whole when any of its writes fails", async () => {
  const { createFrozenAdvanceStore } = await importAllOrFail("src/orchestration/application/frozen-store-bridge.ts", [
    "createFrozenAdvanceStore",
  ]);
  const { advanceGoal } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["advanceGoal"]);
  const facts = { open_worker_tasks: [{ task_id: TASK, has_spawn_intent: true }], active_timer_keys: ["goal:wallclock"] };
  await expectAtomic(["deadLetter", "appendEvents", "enqueueCommand", "updateGoalProjection", "advanceCursor"], async (point) => {
    const store = r7Store({ events: [RECEIVED], cursor: 0, deliveryCounts: [6], fail: [{ method: point, code: "Boom" } satisfies R7Failure] });
    const lease = await store.acquireLease(GOAL, "host-1");
    const adapter = createFrozenAdvanceStore(store, { holder: "host-1", epoch: lease.epoch }) as ReturnType<
      typeof createFrozenAdvanceStore
    > & { readEmergencyFacts(): typeof facts };
    adapter.readEmergencyFacts = () => facts;
    let rejected = "";
    try {
      await advanceGoal({ goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false }, adapter, {
        rehydrate() {
          return {};
        },
        project() {
          return PROJECTION;
        },
        step() {
          throw new Error("the poison event must not be stepped");
        },
        detectRunaway: formalDetectRunaway,
        allowedTools: formalAllowedTools,
        emergencyStop() {
          return [{ kind: "emit", draft: { type: "goal.stopped", reason: "internal_error", summary: "delivery_count 6", side_effects: [] } }];
        },
      });
    } catch (error) {
      rejected = codeOf(error);
    }
    return { store, events: 1, cursor: 0, rejected };
  });
});

/** A turn-level store on the strict double: the frozen tx is bridged exactly as the live host bridges it. */
async function turnStore(options: Parameters<typeof r7Store>[0] = {}) {
  const { frozenTurnTx } = await importAllOrFail("src/orchestration/application/frozen-store-bridge.ts", ["frozenTurnTx"]);
  const strict = r7Store(options);
  const lease = await strict.acquireLease(GOAL, "host-1");
  const state = { open_turn_id: TURN, kill_requested: false, terminal: false };
  const store = {
    withGoalTx(goalId: string, run: (tx: unknown) => unknown) {
      return strict.withGoalTx(goalId, { holder: "host-1", epoch: lease.epoch }, (tx) => run(frozenTurnTx(tx as never, state)));
    },
  };
  return { strict, store };
}

const OPEN_VIEW = {
  goal_id: GOAL,
  kill_requested: false,
  terminal: false,
  needs_turn: false,
  narrow_tools: false,
  open_turn_id: TURN,
  operator_kill_written: false,
  stop_reason: "",
  phase: "dispatch",
};

const DECISION = { kind: "decision", name: "dispatch", decision: { tool: "dispatch", args: { objective: "fix the off-by-one", scope_globs: ["src/**"] } }, usage: { input_tokens: 3, output_tokens: 1 } };

const SETTLE_STEP = (_state: unknown, seen: { type?: string }) => {
  if (seen.type === "agent.decision") return { state: {}, effects: [{ kind: "enqueue", command: { kind: "start_worker", task_id: TASK, idem_key: `start_worker:${TASK}` } }] };
  if (seen.type === "policy.allowed") {
    return {
      state: {},
      effects: [
        { kind: "schedule_timer", key: "goal:wallclock", due_in_ms: 5_000, purpose: "goal_wallclock", ref: GOAL },
        { kind: "cancel_timer", key: "turn:old" },
      ],
    };
  }
  return { state: {}, effects: [] };
};

it("the strict store double rejects incomplete C1 drafts and key-only schedule_timer calls", async () => {
  const store = r7Store({ events: [RECEIVED], strictDrafts: true });
  const lease = await store.acquireLease(GOAL, "host-1");
  await expect(
    store.withGoalTx(GOAL, { holder: "host-1", epoch: lease.epoch }, async (tx) => {
      await (tx as { appendEvents(drafts: unknown[]): Promise<unknown> }).appendEvents([{ type: "agent.decision" }]);
    }),
  ).rejects.toMatchObject({ code: "InvalidDraft" });
  await expect(
    store.withGoalTx(GOAL, { holder: "host-1", epoch: lease.epoch }, async (tx) => {
      await (tx as { scheduleTimer(timer: unknown): Promise<unknown> }).scheduleTimer({ key: "goal:wallclock" });
    }),
  ).rejects.toMatchObject({ code: "InvalidTimer" });
  expect(store.violations).toEqual([]);
});

it("the settle transaction hands the store its body and awaits every effect write", async () => {
  const { settleTurn } = await importAllOrFail("src/orchestration/application/turn.ts", ["settleTurn"]);
  const { strict, store } = await turnStore({ events: [RECEIVED] });
  await settleTurn({
    view: { ...OPEN_VIEW, max_tokens: 100_000 },
    turnId: TURN,
    result: DECISION,
    store,
    step: SETTLE_STEP,
    policy: { check() { return "allowed"; } },
  });
  await flushTicks(6);
  expect(strict.violations).toEqual([]);
  expect(strict.state.events.map((row) => `${row.goal_seq}:${row.type}`)).toEqual(["1:goal.received", "2:agent.decision", "3:policy.allowed"]);
  expect(strict.state.commands).toEqual([{ kind: "start_worker", task_id: TASK, idem_key: `start_worker:${TASK}` }]);
  expect(strict.state.scheduled).toEqual([
    { key: "goal:wallclock", due_in_ms: 5_000, purpose: "goal_wallclock", ref: GOAL },
  ]);
  expect(strict.state.cancelled).toEqual(["turn:old"]);
  // The cursor only reaches the last event that was appended and stepped.
  expect(strict.state.cursor).toBe(3);
});

it("the settle transaction rolls back whole when any of its writes fails", async () => {
  const { settleTurn } = await importAllOrFail("src/orchestration/application/turn.ts", ["settleTurn"]);
  const settled = new Set<string>();
  await expectAtomic(["appendEvents", "enqueueCommand", "scheduleTimer", "cancelTimer", "updateGoalProjection", "advanceCursor"], async (point) => {
    const { strict, store } = await turnStore({ events: [RECEIVED], fail: [{ method: point, code: "Boom" } satisfies R7Failure] });
    let rejected = "";
    try {
      await settleTurn({
        view: { ...OPEN_VIEW, max_tokens: 100_000 },
        turnId: TURN,
        result: DECISION,
        store,
        step: (state: unknown, seen: { type?: string }) => {
          settled.add(String(seen.type));
          return SETTLE_STEP(state, seen);
        },
        policy: { check() { return "allowed"; } },
      });
    } catch (error) {
      rejected = codeOf(error);
    }
    return { store: strict, events: 1, cursor: 0, rejected };
  });
  expect([...settled]).toEqual(expect.arrayContaining(["agent.decision", "policy.allowed"]));
});

it("a tool event is appended inside its own transaction and reported only after it commits", async () => {
  const { recordToolEvent } = await importAllOrFail("src/orchestration/application/turn.ts", ["recordToolEvent"]);
  const { strict, store } = await turnStore({ events: [RECEIVED] });
  const committedAt = strict.state.events.length;
  let reported = false;
  const write = recordToolEvent({
    view: { goal_id: GOAL, open_turn_id: TURN },
    event: { kind: "called", name: "get_goal", turn_id: TURN, step: 1, preview: "{}" },
    sink: { aborted: false },
    leaseValid: true,
    store,
    onEvent() {
      reported = true;
      // The caller's hook runs after the commit, never before.
      expect(strict.state.events).toHaveLength(committedAt + 1);
    },
  });
  await write;
  expect(reported).toBe(true);
  expect(strict.violations).toEqual([]);
  expect(strict.state.events.at(-1)).toMatchObject({
    type: "agent.tool.called",
    actor: "super-agent",
    idem_key: `tool:${TURN}:1:called`,
    payload: { turn_id: TURN, step: 1, tool: "get_goal" },
  });
});

it("a rejected tool write rejects the onEvent call and appends nothing", async () => {
  const { recordToolEvent } = await importAllOrFail("src/orchestration/application/turn.ts", ["recordToolEvent"]);
  const { strict, store } = await turnStore({ events: [RECEIVED], fail: [{ method: "appendEvents", code: "StoreUnavailable" }] });
  let reported = false;
  const write = recordToolEvent({
    view: { goal_id: GOAL, open_turn_id: TURN },
    event: { kind: "called", name: "read_evidence", turn_id: TURN, step: 2, preview: "{}" },
    sink: { aborted: false },
    leaseValid: true,
    store,
    onEvent() {
      reported = true;
    },
  });
  await expect(write).rejects.toMatchObject({ code: "StoreUnavailable" });
  expect(reported).toBe(false);
  expect(strict.state.events).toHaveLength(1);
  expect(strict.violations).toEqual([]);
});

it("through the live host, tool events and the decision each commit inside their transaction", async () => {
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const store = r7Store({ events: [RECEIVED, EVIDENCE], cursor: 0, goalsToAdvance: [GOAL] });
  const domain = {
    EventStoreFactory: { create: () => store },
    Goal: { rehydrate() { return {}; } },
    step(_state: unknown, seen: R7Event) {
      if (seen.type === "task.evidence") {
        return { state: {}, effects: [{ kind: "emit", type: "task.created", draft: emitTaskCreatedDraft(REVIEW_TASK, "reviewer") }] };
      }
      return SETTLE_STEP(_state, seen);
    },
    projection() {
      return { ...PROJECTION, state: "dispatch", awaiting: { phase: "dispatch", attempt: 1, awaiting_seq: 1 }, needs_turn: true };
    },
    detectRunaway: formalDetectRunaway,
    allowedTools: formalAllowedTools,
    emergencyStop() { return []; },
    Policy: { check() { return { allow: true, flags: [] }; } },
    AgentRuntime: {
      async runTurn(request: { onEvent?: (event: unknown, sink?: unknown) => Promise<void> }) {
        await request.onEvent?.({ kind: "tool_called", step: 1, tool: "get_goal", preview: "p1" });
        await request.onEvent?.({ kind: "tool_returned", step: 1, tool: "get_goal", preview: "r1", ok: true });
        return DECISION;
      },
    },
    ContextBuilder: { build() { return { prompt_version: "p7", system: "s", user: "u" }; } },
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
  await flushTicks(60);
  expect(store.violations).toEqual([]);
  const types = store.state.events.map((row) => row.type);
  // The batch, then the turn-open, then one event per tool call, then the decision, its policy
  // result and the start_worker outbox.enqueued (R18-02: the command row and its causation event
  // commit together). (Turning the runtime's tool report into a C1 draft is R7-06's subject.)
  expect(types).toHaveLength(9);
  expect(types.slice(0, 4)).toEqual(["goal.received", "task.evidence", "task.created", "agent.turn.started"]);
  expect(types.slice(6)).toEqual(["agent.decision", "outbox.enqueued", "policy.allowed"]);
  // Every event was folded before the cursor moved past it; the cursor covers outbox.enqueued.
  expect(store.state.cursor).toBe(9);
  expect(store.state.commands).toEqual([{ kind: "start_worker", task_id: TASK, idem_key: `start_worker:${TASK}` }]);
  // R18-02: outbox.enqueued correlates the command row so C3 can classify the worker result (C3-COR-01).
  const enqueuedRow = store.state.events.find((row) => row.type === "outbox.enqueued");
  expect((enqueuedRow?.payload as { kind?: string }).kind).toBe("start_worker");
  expect((enqueuedRow?.payload as { task_id?: string }).task_id).toBe(TASK);
  expect(typeof (enqueuedRow?.payload as { outbox_id?: string }).outbox_id).toBe("string");
  expect(store.state.scheduled).toEqual([
    { key: "goal:wallclock", due_in_ms: 5_000, purpose: "goal_wallclock", ref: GOAL },
  ]);
  expect(store.state.cancelled).toEqual(["turn:old"]);
  expect(await wired.host.shutdown()).toMatchObject({ exitCode: 0 });
});
