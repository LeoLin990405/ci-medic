// D2 unit tests for the scheduler advance loop. C2 and C3 are injected fakes.
import { expect, it } from "vitest";
import { importAllOrFail, importOrFail } from "../../../helpers/importOrFail.js";
import { aGoalCmd } from "../../../helpers/c3/defaults.js";
import { DEPS } from "../../../helpers/c3/sut.js";

it("advance rehydrates through the cursor and steps the backlog once in order", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const events = [
    { goal_seq: 1, type: "goal.received" },
    { goal_seq: 2, type: "worker.exited" },
    { goal_seq: 3, type: "task.evidence" },
  ];
  const reads: Array<{ fromSeq: number; limit: number }> = [];
  const rehydrated: number[][] = [];
  const stepped: number[] = [];
  const result = await advanceGoal(
    {
      goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      cursor: 2,
      last_seq: 3,
      kill_requested: false,
    },
    {
      readEvents(_goalId: string, fromSeq: number, limit: number) {
        reads.push({ fromSeq, limit });
        return events.filter((event) => event.goal_seq >= fromSeq).slice(0, limit);
      },
      noteDelivery() {
        return { count: 1 };
      },
      withGoalTx(_goalId: string, run: (tx: { append: (event: unknown) => void }) => void) {
        run({writeCursor() {}, writeProjection() {},  append() {} });
        return "ok";
      },
    },
    {
      rehydrate(seen: Array<{ goal_seq: number }>) {
        rehydrated.push(seen.map((event) => event.goal_seq));
        return { cursor: 2 };
      },
      project() {
        return {};
      },
      step(state: { cursor: number }, event: { goal_seq: number }) {
        stepped.push(event.goal_seq);
        return { state, effects: [] };
      },
    },
  );
  expect(reads.every((read) => read.limit <= 500)).toBe(true);
  expect(rehydrated).toEqual([[1, 2]]);
  expect(stepped).toEqual([3]);
  expect(result.cursor).toBe(3);
});

const GOAL = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

async function realC3Machine(): Promise<{ event: Any; machine: Any }> {
  const c3 = await importAllOrFail<Any>("src/orchestration/index.ts", ["Goal", "step", "projection", "emergencyStop"]);
  const created = c3.Goal.create(aGoalCmd(), DEPS);
  if (!created.ok) throw new Error(`invalid C3 goal fixture: ${JSON.stringify(created.errors)}`);
  const event = {
    ...created.draft,
    id: "e_01JD0000000000000000000001",
    goal_id: GOAL,
    goal_seq: 1,
    ts: "2026-11-30T00:00:00.000Z",
  };
  return {
    event,
    machine: {
      rehydrate: (events: Any[]) => c3.Goal.rehydrate(events, DEPS),
      step: (state: Any, row: Any) => c3.step(state, row, DEPS),
      project: c3.projection,
      emergencyStop: (facts: Any, reason: string, summary: string, cause?: string) => ({
        events: c3.emergencyStop(facts, reason, summary, cause),
      }),
    },
  };
}

it("scheduler folds real C3 goal.received effects and commits the wallclock timer and cursor", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const { event, machine } = await realC3Machine();
  const timers: Any[] = [];
  let cursor = 0;
  await advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false },
    {
      readEvents(_goalId: string, fromSeq: number, limit: number) {
        return event.goal_seq >= fromSeq ? [event].slice(0, limit) : [];
      },
      noteDelivery() { return { count: 1 }; },
      withGoalTx(_goalId: string, run: (tx: Any) => Any) {
        return run({
          append() { throw new Error("C3 goal.received has no emitted event"); },
          startTimer(timer: Any) { timers.push(timer); },
          writeProjection() {},
          writeCursor(value: number) { cursor = value; },
        });
      },
    },
    machine,
  );
  expect(timers).toHaveLength(1);
  expect(timers[0]).toMatchObject({ key: "goal:wallclock", purpose: "goal_wallclock", ref: GOAL });
  expect(timers[0].due_in_ms).toBeGreaterThan(0);
  expect(cursor).toBe(1);
});

it("scheduler persists a real C3 emergency goal.stopped emit in the emergency transaction", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const { event, machine } = await realC3Machine();
  const appended: string[] = [];
  let cursor = 0;
  await advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false, limits: { guard_delivery_max: 1 } },
    {
      readEvents(_goalId: string, fromSeq: number, limit: number) {
        return event.goal_seq >= fromSeq ? [event].slice(0, limit) : [];
      },
      noteDelivery() { return { count: 2 }; },
      withGoalTx(_goalId: string, run: (tx: Any) => Any) {
        return run({ getCursor: () => 0 });
      },
      readEmergencyFacts() { return { open_worker_tasks: [], active_timer_keys: ["goal:wallclock"] }; },
      withEmergencyTx(_goalId: string, run: (tx: Any) => Any) {
        return run({
          append(draft: Any) {
            const type = String(draft.type);
            appended.push(type);
            return { ...draft, id: `e_${appended.length}`, goal_seq: appended.length, type };
          },
          deadLetter() {},
          enqueue() {},
          writeProjection() {},
          writeCursor(value: number) { cursor = value; },
        });
      },
    },
    machine,
  );
  expect(appended).toEqual(["guard.escalated", "goal.stopped"]);
  expect(cursor).toBe(1);
});

it("pages history at 500 and reassembles every event through the cursor", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const total = 1203;
  const cursor = 1200;
  const events = Array.from({ length: total }, (_, index) => ({ goal_seq: index + 1, type: "worker.output" }));
  const reads: Array<{ fromSeq: number; limit: number }> = [];
  const rehydrated: number[][] = [];
  const stepped: number[] = [];
  await advanceGoal(
    { goal_id: GOAL, cursor, last_seq: total, kill_requested: false },
    {
      readEvents(_goalId: string, fromSeq: number, limit: number) {
        reads.push({ fromSeq, limit });
        return events.filter((event) => event.goal_seq >= fromSeq).slice(0, limit);
      },
      noteDelivery() {
        return { count: 1 };
      },
      withGoalTx(_goalId: string, run: (tx: { append: (event: unknown) => void }) => void) {
        run({writeCursor() {}, writeProjection() {},  append() {} });
        return "ok";
      },
    },
    {
      rehydrate(seen: Array<{ goal_seq: number }>) {
        rehydrated.push(seen.map((event) => event.goal_seq));
        return {};
      },
      project() {
        return {};
      },
      step(state: unknown, event: { goal_seq: number }) {
        stepped.push(event.goal_seq);
        return { state, effects: [] };
      },
    },
  );
  const historyReads = reads.filter((read) => read.fromSeq <= cursor);
  expect(reads.every((read) => read.limit <= 500)).toBe(true);
  expect(historyReads.map((read) => read.fromSeq)).toEqual([1, 501, 1001]);
  expect(rehydrated).toEqual([Array.from({ length: cursor }, (_, index) => index + 1)]);
  expect(stepped).toEqual([1201, 1202, 1203]);
});

it("does not consume the batch when noteDelivery fails", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const events = [
    { goal_seq: 1, type: "goal.received" },
    { goal_seq: 2, type: "worker.exited" },
    { goal_seq: 3, type: "task.evidence" },
  ];
  const run = (noteDelivery: () => { count: number } | undefined) => {
    const stepped: number[] = [];
    let transactions = 0;
    const pending = advanceGoal(
      { goal_id: GOAL, cursor: 2, last_seq: 3, kill_requested: false },
      {
        readEvents(_goalId: string, fromSeq: number, limit: number) {
          return events.filter((event) => event.goal_seq >= fromSeq).slice(0, limit);
        },
        noteDelivery,
        withGoalTx(_goalId: string, runTx: (tx: { append: (event: unknown) => void }) => void) {
          transactions += 1;
          runTx({writeCursor() {}, writeProjection() {},  append() {} });
          return "ok";
        },
      },
      {
        rehydrate() {
          return {};
        },
        project() {
          return {};
        },
        step(state: unknown, event: { goal_seq: number }) {
          stepped.push(event.goal_seq);
          return { state, effects: [] };
        },
      },
    );
    return { pending, stepped, transactions: () => transactions };
  };

  const missing = run(() => undefined);
  const missed = await missing.pending;
  expect(missing.stepped).toEqual([]);
  expect(missing.transactions()).toBe(0);
  expect(missed.cursor).toBe(2);

  const thrown = run(() => {
    throw Object.assign(new Error("StoreUnavailable"), { code: "StoreUnavailable" });
  });
  await expect(thrown.pending).rejects.toMatchObject({ code: "StoreUnavailable" });
  expect(thrown.stepped).toEqual([]);
  expect(thrown.transactions()).toBe(0);
});

it("caps a batch at 200 and does not step cascade events while backlog remains", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const cursor = 10;
  const last = cursor + 300;
  const events = Array.from({ length: last }, (_, index) => ({
    goal_seq: index + 1,
    type: index + 1 === cursor + 1 ? "task.evidence" : "worker.output",
  }));
  const stepped: number[] = [];
  const appended: Array<{ goal_seq: number; type: string }> = [];
  let noted = 0;
  let nextSeq = last;
  const result = await advanceGoal(
    { goal_id: GOAL, cursor, last_seq: last, kill_requested: false },
    {
      readEvents(_goalId: string, fromSeq: number, limit: number) {
        return events.filter((event) => event.goal_seq >= fromSeq).slice(0, limit);
      },
      noteDelivery() {
        noted += 1;
        return { count: 1 };
      },
      withGoalTx(_goalId: string, run: (tx: { append: (event: { type: string }) => { goal_seq: number; type: string } }) => void) {
        run({writeCursor() {}, writeProjection() {}, 
          append(event) {
            nextSeq += 1;
            const stored = { goal_seq: nextSeq, type: event.type };
            appended.push(stored);
            return stored;
          },
        });
        return "ok";
      },
    },
    {
      rehydrate() {
        return {};
      },
      project() {
        return {};
      },
      step(state: unknown, event: { goal_seq: number; type: string }) {
        stepped.push(event.goal_seq);
        if (event.type === "task.evidence") return { state, effects: [{ kind: "emit", type: "task.created" }] };
        return { state, effects: [] };
      },
    },
  );
  expect(noted).toBe(200);
  expect(result.cursor).toBe(cursor + 200);
  expect(stepped).toEqual(Array.from({ length: 200 }, (_, index) => cursor + 1 + index));
  expect(appended.map((event) => event.type)).toEqual(["task.created"]);
  expect(appended.every((event) => event.goal_seq > last)).toBe(true);
});

it("steps cascade events in the same transaction when the batch reaches the end", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const events = [
    { goal_seq: 1, type: "goal.received" },
    { goal_seq: 2, type: "worker.exited" },
    { goal_seq: 3, type: "task.evidence" },
  ];
  const stepped: number[] = [];
  const appended: Array<{ goal_seq: number; type: string }> = [];
  let nextSeq = 3;
  const result = await advanceGoal(
    { goal_id: GOAL, cursor: 2, last_seq: 3, kill_requested: false },
    {
      readEvents(_goalId: string, fromSeq: number, limit: number) {
        return events.filter((event) => event.goal_seq >= fromSeq).slice(0, limit);
      },
      noteDelivery() {
        return { count: 1 };
      },
      withGoalTx(_goalId: string, run: (tx: { append: (event: { type: string }) => { goal_seq: number; type: string } }) => void) {
        run({writeCursor() {}, writeProjection() {}, 
          append(event) {
            nextSeq += 1;
            const stored = { goal_seq: nextSeq, type: event.type };
            appended.push(stored);
            return stored;
          },
        });
        return "ok";
      },
    },
    {
      rehydrate() {
        return {};
      },
      project() {
        return {};
      },
      step(state: unknown, event: { goal_seq: number; type: string }) {
        stepped.push(event.goal_seq);
        if (event.type === "task.evidence") return { state, effects: [{ kind: "emit", type: "task.created" }] };
        if (event.type === "task.created") return { state, effects: [{ kind: "emit", type: "run_review" }] };
        return { state, effects: [] };
      },
    },
  );
  expect(stepped).toEqual([3, 4, 5]);
  expect(appended.map((event) => event.type)).toEqual(["task.created", "run_review"]);
  expect(result.cursor).toBe(5);
});

it("advances the cursor only through a contiguous prefix", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const events = [
    { goal_seq: 1, type: "goal.received" },
    { goal_seq: 3, type: "task.evidence" },
    { goal_seq: 5, type: "operator.kill" },
  ];
  const stepped: number[] = [];
  const noted: number[] = [];
  const result = await advanceGoal(
    { goal_id: GOAL, cursor: 2, last_seq: 5, kill_requested: false },
    {
      readEvents(_goalId: string, fromSeq: number, limit: number) {
        return events.filter((event) => event.goal_seq >= fromSeq).slice(0, limit);
      },
      noteDelivery(_goalId: string, seq: number) {
        noted.push(seq);
        return { count: 1 };
      },
      withGoalTx(_goalId: string, run: (tx: { append: (event: unknown) => void }) => void) {
        run({writeCursor() {}, writeProjection() {},  append() {} });
        return "ok";
      },
    },
    {
      rehydrate(seen: Array<{ goal_seq: number }>) {
        return { seen: seen.map((event) => event.goal_seq) };
      },
      project() {
        return {};
      },
      step(state: unknown, event: { goal_seq: number }) {
        stepped.push(event.goal_seq);
        return { state, effects: [] };
      },
    },
  );
  expect(stepped).toEqual([3]);
  expect(noted).toEqual([3]);
  expect(result.cursor).toBe(3);

  const skipped: number[] = [];
  const leading = await advanceGoal(
    { goal_id: GOAL, cursor: 2, last_seq: 4, kill_requested: false },
    {
      readEvents(_goalId: string, fromSeq: number, limit: number) {
        return [{ goal_seq: 4, type: "operator.kill" }].filter((event) => event.goal_seq >= fromSeq).slice(0, limit);
      },
      noteDelivery() {
        return { count: 1 };
      },
      withGoalTx(_goalId: string, run: (tx: { append: (event: unknown) => void }) => void) {
        run({writeCursor() {}, writeProjection() {},  append() {} });
        return "ok";
      },
    },
    {
      rehydrate() {
        return {};
      },
      project() {
        return {};
      },
      step(state: unknown, event: { goal_seq: number }) {
        skipped.push(event.goal_seq);
        return { state, effects: [] };
      },
    },
  );
  expect(skipped).toEqual([]);
  expect(leading.cursor).toBe(2);
});

it("drops enqueue effects other than stop_worker while kill_requested", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const effects = [
    { kind: "enqueue", command: "start_worker:t1" },
    { kind: "enqueue", command: "stop_worker:t1" },
    { kind: "enqueue", command: "run_review:t1" },
  ];
  const run = async (killRequested: boolean) => {
    const logs: string[] = [];
    const enqueued: string[] = [];
    await advanceGoal(
      { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: killRequested },
      {
        readEvents(_goalId: string, fromSeq: number, limit: number) {
          return [{ goal_seq: 1, type: "operator.kill" }].filter((event) => event.goal_seq >= fromSeq).slice(0, limit);
        },
        noteDelivery() {
          return { count: 1 };
        },
        log(line: string) {
          logs.push(line);
        },
        withGoalTx(_goalId: string, runTx: (tx: { append: (event: unknown) => void; enqueue: (command: string) => void }) => void) {
          runTx({writeCursor() {}, writeProjection() {}, 
            append() {},
            enqueue(command) {
              enqueued.push(command);
            },
          });
          return "ok";
        },
      },
      {
        rehydrate() {
          return {};
        },
        project() {
          return {};
        },
        step(state: unknown) {
          return { state, effects };
        },
      },
    );
    return { logs, enqueued };
  };

  const killed = await run(true);
  expect(killed.enqueued).toEqual(["stop_worker:t1"]);
  expect(killed.logs).toEqual(["effect.dropped_after_kill", "effect.dropped_after_kill"]);

  const live = await run(false);
  expect(live.enqueued).toEqual(["stop_worker:t1"]);
  expect(live.logs).toEqual(["effect.dropped_after_kill", "effect.dropped_after_kill"]);
});

it("retries under the lock when the store raises KillRequested", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  let attempts = 0;
  const enqueued: string[] = [];
  const logs: string[] = [];
  const result = await advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false },
    {
      readEvents(_goalId: string, fromSeq: number, limit: number) {
        return [{ goal_seq: 1, type: "task.evidence" }].filter((event) => event.goal_seq >= fromSeq).slice(0, limit);
      },
      noteDelivery() {
        return { count: 1 };
      },
      log(line: string) {
        logs.push(line);
      },
      withGoalTx(_goalId: string, run: (tx: {
        append: (event: unknown) => void;
        enqueue: (command: string) => void;
        killRequested: () => boolean;
      }) => void) {
        attempts += 1;
        if (attempts === 1) {
          run({writeCursor() {}, writeProjection() {}, 
            append() {},
            killRequested: () => false,
            enqueue() {
              throw Object.assign(new Error("KillRequested"), { code: "KillRequested" });
            },
          });
          return "ok";
        }
        run({writeCursor() {}, writeProjection() {}, 
          append() {},
          killRequested: () => true,
          enqueue(command) {
            enqueued.push(command);
          },
        });
        return "ok";
      },
    },
    {
      rehydrate() {
        return {};
      },
      project() {
        return {};
      },
      step(state: unknown) {
        return { state, effects: [{ kind: "enqueue", command: "start_worker:t1" }] };
      },
    },
  );
  expect(attempts).toBe(2);
  expect(enqueued).toEqual([]);
  expect(logs).toEqual(["effect.dropped_after_kill"]);
  expect(result.cursor).toBe(1);
});

it("emergency-stops from durable facts when a cascade does not converge", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const facts = {
    open_worker_tasks: [{ task_id: "t1", has_spawn_intent: true }],
    active_timer_keys: ["goal:wallclock", "worker:t1"],
  };
  let committed = false;
  const emergencyCalls: Array<{ reason: string; summary: string; facts: typeof facts }> = [];
  const emergencyAppends: string[] = [];
  const emergencyEnqueues: string[] = [];
  const projections: string[] = [];
  const cancelled: string[] = [];
  let nextSeq = 1;
  await advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false },
    {
      readEvents(_goalId: string, fromSeq: number, limit: number) {
        return [{ goal_seq: 1, type: "task.evidence" }].filter((event) => event.goal_seq >= fromSeq).slice(0, limit);
      },
      noteDelivery() {
        return { count: 1 };
      },
      readEmergencyFacts() {
        return facts;
      },
      cancelTimer(key: string) {
        cancelled.push(key);
      },
      withGoalTx(_goalId: string, run: (tx: { append: (event: { type: string }) => { goal_seq: number; type: string }; enqueue: (command: string) => void }) => void) {
        const staged: string[] = [];
        run({writeCursor() {}, writeProjection() {}, 
          append(event) {
            nextSeq += 1;
            staged.push(event.type);
            return { goal_seq: nextSeq, type: event.type };
          },
          enqueue() {},
        });
        return staged.join(",");
      },
      withEmergencyTx(_goalId: string, run: (tx: {
        append: (event: { type: string }) => void;
        enqueue: (command: string) => void;
        writeProjection: (projection: unknown, source: string) => void;
        cancelTimer: (key: string) => void;
      }) => void) {
        run({writeCursor() {}, 
          deadLetter() {},
          append(event) {
            emergencyAppends.push(event.type);
          },
          enqueue(command) {
            emergencyEnqueues.push(command);
          },
          writeProjection(_projection, source) {
            projections.push(source);
          },
          cancelTimer(key) {
            cancelled.push(key);
          },
        });
      },
    },
    {
      rehydrate() {
        return {};
      },
      project() {
        return {};
      },
      step(state: unknown) {
        return { state, effects: [{ kind: "emit", type: "task.created" }] };
      },
      emergencyStop(seen: typeof facts, reason: string, summary: string) {
        emergencyCalls.push({ reason, summary, facts: seen });
        return { events: [{ type: "goal.stopped" }] };
      },
    },
  );
  expect(committed).toBe(false);
  expect(emergencyCalls).toEqual([{ reason: "internal_error", summary: "cascade limit", facts }]);
  expect(emergencyAppends).toEqual(["goal.stopped"]);
  expect(emergencyEnqueues).toEqual([
    expect.objectContaining({
      kind: "stop_worker",
      task_id: "t1",
      idem_key: "stop_worker:t1",
      payload: { task_id: "t1", reason: "stop", grace_ms: 5000 },
    }),
  ]);
  expect(projections).toEqual(["emergency"]);
  expect(cancelled).toEqual([]);
});

it("emergency-stops when an effect hits an idempotency conflict", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const facts = { open_worker_tasks: [{ task_id: "t9", has_spawn_intent: false }], active_timer_keys: ["goal:wallclock"] };
  const calls: string[] = [];
  const cancelled: string[] = [];
  await advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false },
    {
      readEvents(_goalId: string, fromSeq: number, limit: number) {
        return [{ goal_seq: 1, type: "task.evidence" }].filter((event) => event.goal_seq >= fromSeq).slice(0, limit);
      },
      noteDelivery() {
        return { count: 1 };
      },
      readEmergencyFacts() {
        return facts;
      },
      cancelTimer(key: string) {
        cancelled.push(key);
      },
      withGoalTx(_goalId: string, run: (tx: { append: (event: { type: string }) => never }) => void) {
        run({writeCursor() {}, writeProjection() {}, 
          append() {
            throw Object.assign(new Error("IdempotencyConflict"), { code: "IdempotencyConflict", idem_key: "k" });
          },
        });
        return "ok";
      },
      withEmergencyTx(_goalId: string, run: (tx: { append: (event: { type: string }) => void; enqueue: (command: string) => void; writeProjection: (projection: unknown, source: string) => void }) => void) {
        run({writeCursor() {}, 
          deadLetter() {},
          append() {},
          enqueue(command) {
            calls.push(command);
          },
          writeProjection(_projection, source) {
            calls.push(source);
          },
        });
      },
    },
    {
      rehydrate() {
        return {};
      },
      project() {
        return {};
      },
      step(state: unknown) {
        return { state, effects: [{ kind: "emit", type: "task.created" }] };
      },
      emergencyStop(_facts: typeof facts, _reason: string, summary: string) {
        calls.push(summary);
        return { events: [{ type: "goal.stopped" }] };
      },
    },
  );
  expect(calls[0]).toMatch(/^idempotency conflict/);
  expect(calls[0]).toContain("k");
  expect(JSON.stringify(calls)).toContain("stop_worker:t9");
  expect(calls).toContain("emergency");
  expect(cancelled).toEqual([]);
});

it("writes projection_source normal after a successful batch", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const writes: Array<{ projection: unknown; source: string }> = [];
  await advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false },
    {
      readEvents(_goalId: string, fromSeq: number, limit: number) {
        return [{ goal_seq: 1, type: "goal.received" }].filter((event) => event.goal_seq >= fromSeq).slice(0, limit);
      },
      noteDelivery() {
        return { count: 1 };
      },
      withGoalTx(_goalId: string, run: (tx: { append: (event: unknown) => void; writeProjection: (projection: unknown, source: string) => void }) => void) {
        run({writeCursor() {}, 
          append() {},
          writeProjection(projection, source) {
            writes.push({ projection, source });
          },
        });
        return "ok";
      },
    },
    {
      rehydrate() {
        return { phase: "new" };
      },
      project() {
        return {};
      },
      step(state: unknown) {
        return { state: { ...(state as object), phase: "caught_up" }, effects: [] };
      },
      project(state: unknown) {
        return { state: "working", folded: state };
      },
    },
  );
  expect(writes).toEqual([{ projection: { state: "working", folded: { phase: "caught_up" } }, source: "normal" }]);
});

it("fires due timers in key order only when the batch reaches the end and cancels the rest at terminal", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const due = [
    { key: "turn:T", purpose: "turn_timeout", ref: "T", generation: 1 },
    { key: "goal:wallclock", purpose: "wallclock", ref: GOAL, generation: 1 },
  ];
  const order: string[] = [];
  let nextSeq = 1;
  await advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false },
    {
      readEvents(_goalId: string, fromSeq: number, limit: number) {
        return [{ goal_seq: 1, type: "goal.received" }].filter((event) => event.goal_seq >= fromSeq).slice(0, limit);
      },
      noteDelivery() {
        return { count: 1 };
      },
      dueTimers() {
        order.push("due");
        return due;
      },
      withGoalTx(_goalId: string, run: (tx: {
        append: (event: { type: string; idem_key?: string; timer_key?: string }) => { goal_seq: number; type: string; timer_key?: string };
        writeProjection: (projection: unknown, source: string) => void;
        markTimerFired: (key: string) => void;
        cancelTimer: (key: string) => void;
      }) => void) {
        run({writeCursor() {}, 
          append(event) {
            nextSeq += 1;
            order.push(`append:${event.idem_key ?? event.type}`);
            return { goal_seq: nextSeq, type: event.type, ...(event.timer_key ? { timer_key: event.timer_key } : {}) };
          },
          writeProjection() {},
          markTimerFired(key) {
            order.push(`mark:${key}`);
          },
          cancelTimer(key) {
            order.push(`cancel:${key}`);
          },
        });
        return "ok";
      },
    },
    {
      rehydrate() {
        return {};
      },
      project() {
        return {};
      },
      step(state: unknown, event: { type: string; timer_key?: string }) {
        if (event.type === "timer.fired" && event.timer_key === "goal:wallclock") return { state: { terminal: true }, effects: [] };
        return { state, effects: [] };
      },
    },
  );
  expect(order).toEqual([
    "due",
    "mark:goal:wallclock",
    "append:timer:goal:wallclock:1:timer.fired",
    "cancel:turn:T",
  ]);

  let dueCalls = 0;
  const many = Array.from({ length: 300 }, (_, index) => ({ goal_seq: index + 1, type: "worker.output" }));
  await advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 300, kill_requested: false },
    {
      readEvents(_goalId: string, fromSeq: number, limit: number) {
        return many.filter((event) => event.goal_seq >= fromSeq).slice(0, limit);
      },
      noteDelivery() {
        return { count: 1 };
      },
      dueTimers() {
        dueCalls += 1;
        return due;
      },
      withGoalTx(_goalId: string, run: (tx: { append: (event: unknown) => void }) => void) {
        run({writeCursor() {}, writeProjection() {},  append() {} });
        return "ok";
      },
    },
    {
      rehydrate() {
        return {};
      },
      project() {
        return {};
      },
      step(state: unknown) {
        return { state, effects: [] };
      },
    },
  );
  expect(dueCalls).toBe(0);
});

it("calls onCommitted after a successful commit and logs when the hook throws", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const seen: number[][] = [];
  const logs: string[] = [];
  const store = {
    readEvents(_goalId: string, fromSeq: number, limit: number) {
      return [{ goal_seq: 1, type: "goal.received" }].filter((event) => event.goal_seq >= fromSeq).slice(0, limit);
    },
    noteDelivery() {
      return { count: 1 };
    },
    log(line: string) {
      logs.push(line);
    },
    withGoalTx(_goalId: string, run: (tx: { append: (event: unknown) => void }) => void) {
      run({writeCursor() {}, writeProjection() {},  append() {} });
      return "ok";
    },
    onCommitted(_goalId: string, events: Array<{ goal_seq: number }>) {
      seen.push(events.map((event) => event.goal_seq));
    },
  };
  const machine = {
    rehydrate() {
      return {};
    },
    project() {
      return {};
    },
    step(state: unknown, event: { goal_seq: number }) {
      return { state, effects: [], event };
    },
  };
  const ok = await advanceGoal({ goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false }, store, machine);
  expect(ok.cursor).toBe(1);
  expect(seen).toEqual([[1]]);

  store.onCommitted = () => {
    throw new Error("hook failed");
  };
  const again = await advanceGoal({ goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false }, store, machine);
  expect(again.cursor).toBe(1);
  expect(logs).toEqual(["onCommitted.failed"]);
});

it("hits the scheduler commit fault points around a successful transaction", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const hits: string[] = [];
  await advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false },
    {
      readEvents(_goalId: string, fromSeq: number, limit: number) {
        return [{ goal_seq: 1, type: "goal.received" }].filter((event) => event.goal_seq >= fromSeq).slice(0, limit);
      },
      noteDelivery() {
        return { count: 1 };
      },
      faults: { hit(point: string) { hits.push(point); } },
      withGoalTx(_goalId: string, run: (tx: { append: (event: unknown) => void; writeCursor: () => void; writeProjection: () => void }) => void) {
        run({
          append() {},
          writeProjection() {},
          writeCursor() {
            hits.push("commit");
          },
        });
        return "ok";
      },
    },
    {
      rehydrate() {
        return {};
      },
      project() {
        return {};
      },
      step(state: unknown) {
        return { state, effects: [] };
      },
    },
  );
  expect(hits).toEqual(["commit", "sched.before_tx_commit", "sched.after_tx_commit"]);
});

it("backs off store failures with the fenced jitter formula", async () => {
  const backoffDelayMs = await importOrFail("src/orchestration/application/scheduler.ts", "backoffDelayMs");
  expect(backoffDelayMs(1, 0)).toBe(500);
  expect(backoffDelayMs(1, 1)).toBe(1500);
  expect(backoffDelayMs(2, 0)).toBe(1000);
  expect(backoffDelayMs(3, 0.5)).toBe(4000);
  expect(backoffDelayMs(6, 0)).toBe(15000);
  expect(backoffDelayMs(10, 1)).toBe(45000);
});

it("makes no write more than one second after a renewal failure", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  let transactions = 0;
  const store = {
    readEvents(_goalId: string, fromSeq: number, limit: number) {
      return [{ goal_seq: 1, type: "goal.received" }].filter((event) => event.goal_seq >= fromSeq).slice(0, limit);
    },
    noteDelivery() {
      return { count: 1 };
    },
    withGoalTx(_goalId: string, run: (tx: { append: (event: unknown) => void }) => void) {
      transactions += 1;
      run({writeCursor() {}, writeProjection() {},  append() {} });
      return "ok";
    },
  };
  const machine = {
    rehydrate() {
      return {};
    },
    project() {
      return {};
    },
    step(state: unknown) {
      return { state, effects: [] };
    },
  };
  const head = { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false };
  await expect(
    advanceGoal(head, store, machine, { nowMs: 1_001, renewFailedAtMs: 0 }),
  ).rejects.toMatchObject({ code: "LeaseLost" });
  expect(transactions).toBe(0);
  const allowed = await advanceGoal(head, store, machine, { nowMs: 1_000, renewFailedAtMs: 0 });
  expect(transactions).toBe(1);
  expect(allowed.cursor).toBe(1);
});

it("retries StoreUnavailable with backoff and abandons LeaseLost", async () => {
  const advanceWithRetry = await importOrFail("src/orchestration/application/scheduler.ts", "advanceWithRetry");
  let failures = 0;
  const sleeps: number[] = [];
  const logs: string[] = [];
  const store = {
    readEvents(_goalId: string, fromSeq: number, limit: number) {
      return [{ goal_seq: 1, type: "goal.received" }].filter((event) => event.goal_seq >= fromSeq).slice(0, limit);
    },
    noteDelivery() {
      return { count: 1 };
    },
    withGoalTx(_goalId: string, run: (tx: { append: (event: unknown) => void }) => void) {
      failures += 1;
      if (failures < 4) throw Object.assign(new Error("StoreUnavailable"), { code: "StoreUnavailable" });
      run({writeCursor() {}, writeProjection() {},  append() {} });
      return "ok";
    },
  };
  const machine = {
    rehydrate() {
      return {};
    },
    project() {
      return {};
    },
    step(state: unknown) {
      return { state, effects: [] };
    },
  };
  const head = { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false };
  const result = await advanceWithRetry(head, store, machine, {
    random: () => 0,
    sleep: async (ms: number) => {
      sleeps.push(ms);
    },
    log: (line: string) => {
      logs.push(line);
    },
  });
  expect(result.cursor).toBe(1);
  expect(sleeps).toEqual([500, 1000, 2000]);
  expect(logs).toEqual(["advance.store_unavailable", "advance.store_unavailable", "advance.store_unavailable"]);

  const lost = {
    ...store,
    withGoalTx() {
      throw Object.assign(new Error("LeaseLost"), { code: "LeaseLost" });
    },
  };
  const lostSleeps: number[] = [];
  await expect(advanceWithRetry(head, lost, machine, {
    random: () => 0,
    sleep: async (ms: number) => {
      lostSleeps.push(ms);
    },
  })).rejects.toMatchObject({ code: "LeaseLost" });
  expect(lostSleeps).toEqual([]);
});

it("takes over a kill when the row lock or the lease is held by someone else", async () => {
  const pollKillSlot = await importOrFail("src/orchestration/application/scheduler.ts", "pollKillSlot");
  const taken: string[] = [];
  const advanced: string[] = [];
  await pollKillSlot({
    holder: "h1",
    listKillPending: () => [
      { goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV", kill_id: "k-lock", lease_holder: "h1" },
      { goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FBV", kill_id: "k-other", lease_holder: "h2" },
      { goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FCV", kill_id: "k-free", lease_holder: null },
    ],
    tryLock: (goalId: string) => goalId !== "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    takeOverForKill: (goalId: string, killId: string, taker: string) => {
      taken.push(`${taker}:${killId}:${goalId}`);
      return { epoch: 7 };
    },
    advance: (goalId: string, epoch?: number) => {
      advanced.push(epoch === undefined ? goalId : `${goalId}#${epoch}`);
    },
  });
  // R18-03: the kill slot schedules Goals concurrently, so completion order is not fixed; every
  // blocked/other-held Goal is taken over and every Goal advances exactly once.
  expect([...taken].sort()).toEqual([
    "h1:k-lock:g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    "h1:k-other:g_01ARZ3NDEKTSV4RRFFQ69G5FBV",
  ].sort());
  expect([...advanced].sort()).toEqual([
    "g_01ARZ3NDEKTSV4RRFFQ69G5FAV#7",
    "g_01ARZ3NDEKTSV4RRFFQ69G5FBV#7",
    "g_01ARZ3NDEKTSV4RRFFQ69G5FCV",
  ].sort());
});

it("resumes incomplete kills registered more than one second ago", async () => {
  const resumeIncomplete = await importOrFail("src/orchestration/application/scheduler.ts", "resumeIncomplete");
  const resumed: string[] = [];
  await resumeIncomplete({
    listIncompleteKills: () => [
      { kill_id: "k-old", registered_at: "1970-01-01T00:00:00.000Z" },
      { kill_id: "k-new", registered_at: "1970-01-01T00:00:00.600Z" },
    ],
    resumeKill: (killId: string) => {
      resumed.push(killId);
    },
  }, 1_600);
  expect(resumed).toEqual(["k-old"]);
});

it("polls, heartbeats, and checks kills on their intervals", async () => {
  const createSchedulerLoops = await importOrFail("src/orchestration/application/scheduler.ts", "createSchedulerLoops");
  const calls: string[] = [];
  const loops = createSchedulerLoops({
    holder: "h1",
    listGoalsToAdvance() {
      calls.push("poll");
      return [];
    },
    writeHeartbeat() {
      calls.push("heartbeat");
    },
    listKillPending() {
      calls.push("kill");
      return [];
    },
    tryLock() {
      return true;
    },
    takeOverForKill() {
      calls.push("takeover");
    },
    listIncompleteKills() {
      calls.push("incomplete");
      return [];
    },
    resumeKill() {},
  });
  loops.tick(0);
  for (let index = 0; index < 4; index += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  expect(calls).toEqual(["poll", "heartbeat", "kill", "incomplete"]);
  calls.length = 0;
  loops.tick(199);
  expect(calls).toEqual([]);
  loops.tick(200);
  expect(calls).toEqual(["kill"]);
  calls.length = 0;
  loops.tick(1_000);
  for (let index = 0; index < 4; index += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  expect(calls).toEqual(["poll", "kill", "incomplete"]);
  calls.length = 0;
  loops.tick(10_000);
  for (let index = 0; index < 4; index += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  expect(calls).toEqual(["poll", "heartbeat", "kill", "incomplete"]);
});

it("writes the cursor inside the transaction and keeps a full effect draft", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const appended: Array<Record<string, unknown>> = [];
  const started: string[] = [];
  let committedCursor: number | null = null;
  const ok = await advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false },
    {
      readEvents(_goalId: string, fromSeq: number, limit: number) {
        return [{ goal_seq: 1, type: "goal.received" }].filter((event) => event.goal_seq >= fromSeq).slice(0, limit);
      },
      noteDelivery() {
        return { count: 1 };
      },
      withGoalTx(_goalId: string, run: (tx: {
        append: (event: Record<string, unknown>) => { goal_seq: number; type: string };
        writeCursor: (cursor: number) => void;
        startTimer: (timer: { key: string }) => void;
        enqueue: (command: unknown) => void;
      }) => void) {
        let staged = -1;
        let next = 1;
        const enqueued: unknown[] = [];
        run({writeProjection() {}, 
          append(event) {
            next += 1;
            const stored = { ...event, goal_seq: next, type: String(event.type) };
            appended.push(stored);
            return stored;
          },
          writeCursor(cursor) {
            staged = cursor;
            committedCursor = cursor;
          },
          startTimer(timer) {
            started.push(timer.key);
          },
          enqueue(command) {
            enqueued.push(command);
          },
        });
        appended.push({ enqueued });
        return "ok";
      },
    },
    {
      rehydrate() {
        return {};
      },
      project() {
        return {};
      },
      step(state: unknown, event: { type: string }) {
        if (event.type !== "goal.received") return { state, effects: [] };
        return {
          state,
          effects: [
            { kind: "emit", type: "task.created", draft: { type: "task.created", task_id: "t1", summary: "keep" } },
            { kind: "start_timer", key: "turn:T", purpose: "turn_timeout", ref: "T", generation: 1 },
            { kind: "enqueue", command: { kind: "start_worker", command_id: "cmd-1", outbox_id: "ob-1" } },
          ],
        };
      },
    },
  );
  expect(ok.cursor).toBeGreaterThan(1);
  expect(committedCursor).toBe(ok.cursor);
  expect(appended.some((event) => event.task_id === "t1" && event.summary === "keep")).toBe(true);
  expect(started).toEqual(["turn:T"]);
  expect(appended.some((event) => Array.isArray(event.enqueued) && JSON.stringify(event.enqueued).includes("cmd-1"))).toBe(true);

  let rolled: number | null = null;
  await expect(advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false },
    {
      readEvents(_goalId: string, fromSeq: number, limit: number) {
        return [{ goal_seq: 1, type: "goal.received" }].filter((event) => event.goal_seq >= fromSeq).slice(0, limit);
      },
      noteDelivery() {
        return { count: 1 };
      },
      withGoalTx(_goalId: string, run: (tx: { append: () => never; writeCursor: (cursor: number) => void }) => void) {
        let staged: number | null = null;
        try {
          run({writeProjection() {}, 
            append() {
              throw Object.assign(new Error("down"), { code: "StoreUnavailable" });
            },
            writeCursor(cursor) {
              staged = cursor;
            },
          });
          rolled = staged;
        } catch (error) {
          rolled = null;
          throw error;
        }
      },
    },
    {
      rehydrate() {
        return {};
      },
      project() {
        return {};
      },
      step(state: unknown) {
        return { state, effects: [{ kind: "emit", type: "task.created" }] };
      },
    },
  )).rejects.toMatchObject({ code: "StoreUnavailable" });
  expect(rolled).toBeNull();
});

it("dead-letters the delivery after the max and still steps the max itself", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const run = async (count: number) => {
    const stepped: number[] = [];
    const letters: Array<Record<string, unknown>> = [];
    const appended: Array<Record<string, unknown>> = [];
    let cursorWritten = -1;
    const result = await advanceGoal(
      { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false },
      {
        readEvents(_goalId: string, fromSeq: number, limit: number) {
          return [{ goal_seq: 1, type: "goal.received" }].filter((event) => event.goal_seq >= fromSeq).slice(0, limit);
        },
        noteDelivery() {
          return { count };
        },
        readEmergencyFacts() {
          return { open_worker_tasks: [{ task_id: "t1", has_spawn_intent: true, command_id: "cmd-9" }], active_timer_keys: ["goal:wallclock"] };
        },
        withGoalTx(_goalId: string, task: (tx: { append: () => void; getCursor: () => number }) => void) {
          task({writeCursor() {}, writeProjection() {},  append() {}, getCursor: () => 0 });
          return "ok";
        },
        withEmergencyTx(_goalId: string, task: (tx: {
          deadLetter: (row: Record<string, unknown>) => void;
          append: (event: Record<string, unknown>) => { goal_seq: number; type: string };
          enqueue: (command: unknown) => void;
          writeProjection: (projection: unknown, source: string) => void;
          writeCursor: (cursor: number) => void;
        }) => void) {
          let next = 1;
          task({
            deadLetter(row) {
              letters.push(row);
            },
            append(event) {
              next += 1;
              const stored = { ...event, goal_seq: next };
              appended.push(stored);
              return { goal_seq: next, type: String(event.type) };
            },
            enqueue(command) {
              appended.push({ command });
            },
            writeProjection(projection, source) {
              appended.push({ projection, source });
            },
            writeCursor(cursor) {
              cursorWritten = cursor;
            },
          });
        },
      },
      {
        rehydrate() {
          return {};
        },
        project() {
          return {};
        },
        step(state: unknown, event: { goal_seq: number }) {
          stepped.push(event.goal_seq);
          return { state, effects: [] };
        },
      },
    );
    return { stepped, letters, appended, cursorWritten, cursor: result.cursor };
  };
  const allowed = await run(5);
  expect(allowed.stepped).toEqual([1]);
  expect(allowed.letters).toEqual([]);
  const poisoned = await run(6);
  expect(poisoned.stepped).toEqual([]);
  expect(poisoned.letters).toEqual([{ goal_id: GOAL, seq: 1, detector: "delivery_count" }]);
  expect(poisoned.appended.some((event) => event.type === "guard.escalated" && event.level === "stop")).toBe(true);
  const stopped = poisoned.appended.find((event) => event.type === "goal.stopped");
  expect(stopped).toMatchObject({ reason: "internal_error", summary: "delivery_count 6" });
  expect(Array.isArray(stopped?.payload?.side_effects ?? stopped?.side_effects)).toBe(true);
  const effects = (stopped?.payload?.side_effects ?? stopped?.side_effects) as Array<{ ref?: string }>;
  expect(effects.some((row) => row.kind === "workspace" && row.ref === "ws/t1")).toBe(true);
  expect(effects.some((row) => row.kind === "process_group" && row.ref === "pending:t1")).toBe(true);
  expect(JSON.stringify(poisoned.appended)).toContain("cmd-9");
  expect(poisoned.appended.some((event) => event.source === "emergency")).toBe(true);
  expect(poisoned.cursorWritten).toBe(poisoned.cursor);
});

it("advances a normal goal on the same tick as a kill takeover", async () => {
  const createSchedulerLoops = await importOrFail("src/orchestration/application/scheduler.ts", "createSchedulerLoops");
  const advanced: string[] = [];
  const claimed: string[] = [];
  const loops = createSchedulerLoops({
    holder: "h1",
    listGoalsToAdvance() {
      return [{ goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV" }];
    },
    writeHeartbeat() {},
    listKillPending() {
      return [{ goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FBV", kill_id: "k1", lease_holder: "h2" }];
    },
    tryLock() {
      return false;
    },
    takeOverForKill() {
      return { epoch: 4 };
    },
    advance(goalId: string, epoch?: number) {
      advanced.push(epoch === undefined ? goalId : `${goalId}#${epoch}`);
    },
    listIncompleteKills() {
      return [];
    },
    resumeKill() {},
    claim(goalId: string) {
      claimed.push(goalId);
    },
    renewLease(goalId: string) {
      claimed.push(`renew:${goalId}`);
    },
    advanceGoal(goalId: string) {
      advanced.push(`poll:${goalId}`);
    },
  });
  loops.tick(0);
  await Promise.resolve();
  await Promise.resolve();
  expect(claimed).toEqual(["renew:g_01ARZ3NDEKTSV4RRFFQ69G5FAV"]);
  expect(advanced).toEqual(["poll:g_01ARZ3NDEKTSV4RRFFQ69G5FAV", "g_01ARZ3NDEKTSV4RRFFQ69G5FBV#4"]);
});

it("still takes over a kill when the normal goal advance throws", async () => {
  const createSchedulerLoops = await importOrFail("src/orchestration/application/scheduler.ts", "createSchedulerLoops");
  const advanced: string[] = [];
  const loops = createSchedulerLoops({
    holder: "h1",
    listGoalsToAdvance() {
      return [{ goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV" }];
    },
    writeHeartbeat() {},
    listKillPending() {
      return [{ goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FBV", kill_id: "k1", lease_holder: "h2" }];
    },
    tryLock() {
      return false;
    },
    takeOverForKill() {
      return { epoch: 4 };
    },
    advance(goalId: string, epoch?: number) {
      advanced.push(`${goalId}#${epoch ?? ""}`);
    },
    listIncompleteKills() {
      return [];
    },
    resumeKill() {},
    advanceGoal() {
      throw new Error("normal advance failed");
    },
  });
  loops.tick(0);
  await Promise.resolve();
  await Promise.resolve();
  expect(advanced).toEqual(["g_01ARZ3NDEKTSV4RRFFQ69G5FBV#4"]);
});

it("keeps kill takeover and the next resume when list, heartbeat, or one goal throws", async () => {
  const createSchedulerLoops = await importOrFail("src/orchestration/application/scheduler.ts", "createSchedulerLoops");
  const seen: string[] = [];
  const loops = createSchedulerLoops({
    holder: "h1",
    listGoalsToAdvance() {
      throw new Error("list failed");
    },
    writeHeartbeat() {
      throw new Error("heartbeat failed");
    },
    listKillPending() {
      return [
        { goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV", kill_id: "k1", lease_holder: "other" },
        { goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FBV", kill_id: "k2", lease_holder: "other" },
      ];
    },
    tryLock() {
      return false;
    },
    takeOverForKill(goalId: string) {
      if (goalId.endsWith("FAV")) throw new Error("takeover failed");
      seen.push(`take:${goalId}`);
    },
    advance(goalId: string) {
      seen.push(`adv:${goalId}`);
    },
    listIncompleteKills() {
      return [
        { kill_id: "k-a", registered_at: "1970-01-01T00:00:00.000Z" },
        { kill_id: "k-b", registered_at: "1970-01-01T00:00:00.000Z" },
      ];
    },
    resumeKill(killId: string) {
      if (killId === "k-a") throw new Error("resume failed");
      seen.push(`resume:${killId}`);
    },
  });
  expect(() => loops.tick(1_001)).not.toThrow();
  for (let index = 0; index < 8; index += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  // The resume of registered kills is independent of the takeover scan (R7-05): it runs while
  // the scan is still awaiting its takeover. Every step still happened despite the three throws.
  expect(seen).toEqual([
    "take:g_01ARZ3NDEKTSV4RRFFQ69G5FBV",
    "resume:k-b",
    "adv:g_01ARZ3NDEKTSV4RRFFQ69G5FBV",
  ]);
  seen.length = 0;
  expect(() => loops.tick(10_000)).not.toThrow();
  for (let index = 0; index < 8; index += 1) await new Promise<void>((resolve) => setImmediate(resolve));
  expect(seen).toContain("resume:k-b");
});

it("keeps later effects when an earlier append is an idempotent duplicate", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const appended: string[] = [];
  const enqueued: string[] = [];
  const timers: string[] = [];
  const logs: string[] = [];
  let cursorWritten = 0;
  const first = await advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false },
    {
      readEvents(_goalId: string, fromSeq: number, limit: number) {
        return [{ goal_seq: 1, type: "goal.received" }].filter((event) => event.goal_seq >= fromSeq).slice(0, limit);
      },
      noteDelivery() {
        return { count: 1 };
      },
      log(line: string) {
        logs.push(line);
      },
      withGoalTx(_goalId: string, run: (tx: {
        append: (event: { type: string }) => { duplicate?: boolean; goal_seq: number; type: string };
        enqueue: (command: { kind: string; idem_key?: string }) => void;
        startTimer: (timer: { key: string }) => void;
        writeProjection: () => void;
        writeCursor: (cursor: number) => void;
      }) => void) {
        let n = 0;
        run({
          append(event) {
            n += 1;
            appended.push(event.type);
            if (n === 1) return { duplicate: true, goal_seq: 1, type: event.type };
            return { goal_seq: 2, type: event.type };
          },
          enqueue(command) {
            enqueued.push(`${command.kind}:${command.idem_key ?? ""}`);
          },
          startTimer(timer) {
            timers.push(timer.key);
          },
          writeProjection() {},
          writeCursor(cursor) {
            cursorWritten = cursor;
          },
        });
      },
    },
    {
      rehydrate() {
        return {};
      },
      project() {
        return {};
      },
      step(state: unknown, event: { type: string }) {
        if (event.type !== "goal.received") return { state, effects: [] };
        return {
          state,
          effects: [
            { kind: "emit", type: "task.created" },
            { kind: "emit", draft: { type: "task.evidence" } },
            { effect: "enqueue", kind: "start_worker", task_id: "t1", payload: { n: 1 }, idem_key: "cmd-1" },
            { effect: "schedule_timer", key: "goal:wallclock", due_in_ms: 5_000, purpose: "goal_wallclock", ref: "g" },
            { effect: "need_decision", phase: "classify", allowed_tools: ["finish"], attempt: 1, awaiting_seq: 1 },
          ],
        };
      },
    },
  );
  expect(appended).toEqual(["task.created", "task.evidence"]);
  expect(enqueued).toEqual(["start_worker:cmd-1"]);
  expect(timers).toEqual(["goal:wallclock"]);
  expect(logs).toEqual(["effect.need_decision classify"]);
  expect(first.cursor).toBe(2);
  expect(cursorWritten).toBe(2);

  const restarted: string[] = [];
  await advanceGoal(
    { goal_id: GOAL, cursor: 1, last_seq: 2, kill_requested: false },
    {
      readEvents(_goalId: string, fromSeq: number, limit: number) {
        return [
          { goal_seq: 1, type: "goal.received" },
          { goal_seq: 2, type: "task.evidence" },
        ].filter((event) => event.goal_seq >= fromSeq).slice(0, limit);
      },
      noteDelivery() {
        return { count: 1 };
      },
      withGoalTx(_goalId: string, run: (tx: { append: () => void; writeProjection: () => void; writeCursor: () => void }) => void) {
        run({
          append() {},
          writeProjection() {},
          writeCursor() {},
        });
      },
    },
    {
      rehydrate() {
        return {};
      },
      project() {
        return {};
      },
      step(state: unknown, event: { type: string }) {
        restarted.push(event.type);
        return { state, effects: [] };
      },
    },
  );
  expect(restarted).toEqual(["task.evidence"]);
});

it("does not advance past poison when the emergency transaction is missing", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  await expect(advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false },
    {
      readEvents() {
        return [{ goal_seq: 1, type: "goal.received" }];
      },
      noteDelivery() {
        return { count: 6 };
      },
      withGoalTx(_goalId: string, run: (tx: { getCursor: () => number }) => void) {
        run({ getCursor: () => 0 });
      },
    },
    {
      rehydrate() {
        return {};
      },
      project() {
        return {};
      },
      step(state: unknown) {
        return { state, effects: [] };
      },
    },
  )).rejects.toMatchObject({ code: "EmergencyTxRequired" });
});

it("dead-letters a delivery above a snapshot max that is below the default", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const stepped: number[] = [];
  const letters: string[] = [];
  await advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false, limits: { guard_delivery_max: 1 } },
    {
      readEvents() {
        return [{ goal_seq: 1, type: "goal.received" }];
      },
      noteDelivery() {
        return { count: 2 };
      },
      readEmergencyFacts() {
        return { open_worker_tasks: [], active_timer_keys: [] };
      },
      withGoalTx(_goalId: string, run: (tx: { getCursor: () => number }) => void) {
        run({ getCursor: () => 0 });
      },
      withEmergencyTx(_goalId: string, run: (tx: {
        deadLetter: (row: { detector: string }) => void;
        append: (event: { type: string }) => { goal_seq: number; type: string };
        writeProjection: () => void;
        writeCursor: () => void;
      }) => void) {
        let next = 1;
        run({
          deadLetter(row) {
            letters.push(row.detector);
          },
          enqueue() {},
          append(event) {
            next += 1;
            return { goal_seq: next, type: event.type };
          },
          writeProjection() {},
          writeCursor() {},
        });
      },
    },
    {
      rehydrate() {
        return {};
      },
      project() {
        return {};
      },
      step(state: unknown, event: { goal_seq: number }) {
        stepped.push(event.goal_seq);
        return { state, effects: [] };
      },
    },
  );
  expect(stepped).toEqual([]);
  expect(letters).toEqual(["delivery_count"]);
});

it("stops an empty backlog when the snapshot causation depth is already too deep", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const appended: string[] = [];
  await advanceGoal(
    {
      goal_id: GOAL,
      cursor: 1,
      last_seq: 1,
      kill_requested: false,
      limits: { guard_causation_depth_max: 2 },
    },
    {
      readEvents() {
        return [{ goal_seq: 1, type: "goal.received" }];
      },
      noteDelivery() {
        return { count: 1 };
      },
      observeLoop() {
        return { causationDepth: 4, recentEventCount: 0, deliveryCount: 0 };
      },
      readEmergencyFacts() {
        return { open_worker_tasks: [], active_timer_keys: [] };
      },
      withEmergencyTx(_goalId: string, run: (tx: {
        append: (event: { type: string }) => { goal_seq: number; type: string };
        writeProjection: () => void;
        writeCursor: () => void;
      }) => void) {
        let next = 1;
        run({
          deadLetter() {},
          enqueue() {},
          append(event) {
            next += 1;
            appended.push(event.type);
            return { goal_seq: next, type: event.type };
          },
          writeProjection() {},
          writeCursor() {},
        });
      },
    },
    {
      rehydrate() {
        return {};
      },
      project() {
        return {};
      },
      step() {
        throw new Error("empty backlog must not step");
      },
    },
  );
  expect(appended).toContain("guard.escalated");
  expect(appended).toContain("goal.stopped");
});

it("rejects an effect outside the C3 union", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  await expect(advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false },
    {
      readEvents() {
        return [{ goal_seq: 1, type: "goal.received" }];
      },
      noteDelivery() {
        return { count: 1 };
      },
      withGoalTx(_goalId: string, run: (tx: { append: () => void }) => void) {
        run({ append() {} });
      },
    },
    {
      rehydrate() {
        return {};
      },
      project() {
        return {};
      },
      step(state: unknown) {
        return { state, effects: [{ kind: "shrug" }] };
      },
    },
  )).rejects.toMatchObject({ code: "UnrecognizedEffect" });
});

const TASK = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";

it("rejects a missing effect port and refuses an empty projection", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const validator = await importOrFail("src/shared-kernel/index.ts", "validator");
  const baseStore = {
    readEvents() {
      return [{ goal_seq: 1, type: "goal.received" }];
    },
    noteDelivery() {
      return { count: 1 };
    },
  };
  const cursors: number[] = [];
  await expect(advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false },
    {
      ...baseStore,
      withGoalTx(_goalId: string, run: (tx: { append: () => { goal_seq: number; type: string }; writeCursor: (cursor: number) => void; writeProjection: () => void }) => void) {
        run({
          append() {
            return { goal_seq: 2, type: "task.created" };
          },
          writeCursor(cursor) {
            cursors.push(cursor);
          },
          writeProjection() {},
        });
        return "ok";
      },
    },
    {
      rehydrate() {
        return {};
      },
      project() {
        return {};
      },
      step(state: unknown) {
        return { state, effects: [{ kind: "enqueue", task_id: TASK, idem_key: `start_worker:${TASK}`, payload: { task_id: TASK } }] };
      },
    },
  )).rejects.toMatchObject({ code: "TxPortRequired" });
  expect(cursors).toEqual([]);

  await expect(advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false },
    {
      ...baseStore,
      withGoalTx(_goalId: string, run: (tx: { append: () => { goal_seq: number; type: string }; writeCursor: () => void; writeProjection: () => void; enqueue: () => void }) => void) {
        run({
          append() {
            return { goal_seq: 2, type: "timer" };
          },
          writeCursor() {},
          writeProjection() {},
          enqueue() {},
        });
        return "ok";
      },
    },
    {
      rehydrate() {
        return {};
      },
      project() {
        return {};
      },
      step(state: unknown) {
        return { state, effects: [{ kind: "schedule_timer", key: "turn:a", purpose: "turn_timeout", ref: "a", generation: 1, due_in_ms: 10 }] };
      },
    },
  )).rejects.toMatchObject({ code: "TxPortRequired" });

  await expect(advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false },
    {
      ...baseStore,
      withGoalTx(_goalId: string, run: (tx: { append: () => void; writeCursor: () => void; writeProjection: () => void; enqueue: () => void; startTimer: () => void }) => void) {
        run({
          append() {},
          writeCursor() {},
          writeProjection() {},
          enqueue() {},
          startTimer() {},
        });
        return "ok";
      },
    },
    {
      rehydrate() {
        return {};
      },
      project() {
        return {};
      },
      step(state: unknown) {
        return { state, effects: [{ kind: "cancel_timer", key: "turn:a" }] };
      },
    },
  )).rejects.toMatchObject({ code: "TxPortRequired" });

  const projected: unknown[] = [];
  await expect(advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false },
    {
      ...baseStore,
      withGoalTx(_goalId: string, run: (tx: { append: () => void; writeCursor: () => void; writeProjection: (projection: unknown) => void }) => void) {
        run({
          append() {},
          writeCursor() {},
          writeProjection(projection) {
            projected.push(projection);
          },
        });
        return "ok";
      },
    },
    {
      rehydrate() {
        return { phase: "classify" };
      },
      step(state: unknown) {
        return { state, effects: [] };
      },
    },
  )).rejects.toMatchObject({ code: "ProjectionRequired" });
  expect(projected).toEqual([]);
  expect(validator).toBeTypeOf("function");
});

it("cascades one due timer before the next timer can fire", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const order: string[] = [];
  let nextSeq = 1;
  await advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false },
    {
      readEvents() {
        return [{ goal_seq: 1, type: "goal.received" }];
      },
      noteDelivery() {
        return { count: 1 };
      },
      dueTimers() {
        return [
          { key: "a:one", purpose: "turn_timeout", ref: "a", generation: 1 },
          { key: "b:two", purpose: "turn_timeout", ref: "b", generation: 1 },
        ];
      },
      withGoalTx(_goalId: string, run: (tx: {
        append: (event: { type: string; timer_key?: string }) => { goal_seq: number; type: string; timer_key?: string };
        writeCursor: () => void;
        writeProjection: () => void;
        markTimerFired: (key: string) => void;
        cancelTimer: (key: string) => void;
        enqueue: () => void;
        startTimer: () => void;
      }) => void) {
        run({
          append(event) {
            nextSeq += 1;
            order.push(`append:${event.timer_key ?? event.type}`);
            return { goal_seq: nextSeq, type: event.type, ...(event.timer_key ? { timer_key: event.timer_key } : {}) };
          },
          writeCursor() {},
          writeProjection() {},
          markTimerFired(key) {
            order.push(`mark:${key}`);
          },
          cancelTimer(key) {
            order.push(`cancel:${key}`);
          },
          enqueue() {},
          startTimer() {},
        });
        return "ok";
      },
    },
    {
      rehydrate() {
        return {};
      },
      project() {
        return { state: "working" };
      },
      step(state: unknown, event: { type: string; timer_key?: string }) {
        if (event.type === "timer.fired" && event.timer_key === "a:one") {
          return { state, effects: [{ kind: "emit", type: "task.created", draft: { type: "task.created" } }] };
        }
        if (event.type === "task.created") return { state: { terminal: true }, effects: [] };
        return { state, effects: [] };
      },
    },
  );
  expect(order).toContain("append:task.created");
  expect(order).toContain("cancel:b:two");
  expect(order).not.toContain("mark:b:two");
  expect(order.indexOf("append:task.created")).toBeLessThan(order.indexOf("cancel:b:two"));
});

it("reads emergency facts inside the fence and applies Effect arrays", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const validator = await importOrFail("src/shared-kernel/index.ts", "validator");
  const facts = {
    open_worker_tasks: [{ task_id: TASK, has_spawn_intent: true }],
    active_timer_keys: ["goal:wallclock"],
  };
  const appended: Array<Record<string, unknown>> = [];
  const commands: Array<Record<string, unknown>> = [];
  let fenced = false;
  let factReads = 0;
  await advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false },
    {
      readEvents() {
        return [{ goal_seq: 1, type: "goal.received" }];
      },
      noteDelivery() {
        return { count: 1 };
      },
      readEmergencyFacts() {
        factReads += 1;
        if (!fenced) throw Object.assign(new Error("facts read outside the emergency transaction"), { code: "FactsOutsideTx" });
        return facts;
      },
      withGoalTx(_goalId: string, run: (tx: { append: () => never; writeCursor: () => void; writeProjection: () => void }) => void) {
        run({
          append() {
            throw Object.assign(new Error("conflict"), { code: "IdempotencyConflict", idem_key: "k" });
          },
          writeCursor() {},
          writeProjection() {},
        });
        return "ok";
      },
      withEmergencyTx(_goalId: string, run: (tx: {
        append: (event: Record<string, unknown>) => { goal_seq: number; type: string };
        enqueue: (command: Record<string, unknown>) => void;
        deadLetter: () => void;
        writeProjection: () => void;
        writeCursor: () => void;
        startTimer: () => void;
        cancelTimer: () => void;
      }) => void) {
        fenced = true;
        try {
          let next = 1;
          run({
            append(event) {
              next += 1;
              appended.push({ ...event, goal_seq: next });
              return { goal_seq: next, type: String(event.type) };
            },
            enqueue(command) {
              commands.push(command);
            },
            deadLetter() {},
            writeProjection() {},
            writeCursor() {},
            startTimer() {},
            cancelTimer() {},
          });
        } finally {
          fenced = false;
        }
      },
    },
    {
      rehydrate() {
        return {};
      },
      project() {
        return {};
      },
      step(state: unknown) {
        return { state, effects: [{ kind: "emit", type: "task.created", draft: { type: "task.created" } }] };
      },
      emergencyStop() {
        return [
          {
            kind: "emit",
            draft: {
              type: "goal.stopped",
              reason: "internal_error",
              summary: "idempotency conflict k",
              side_effects: [{ kind: "process_group", ref: "goal:wallclock", final_state: "unknown" }],
            },
          },
        ];
      },
    },
  );
  expect(factReads).toBe(1);
  const stopped = appended.find((event) => event.type === "goal.stopped");
  const sideEffects = (stopped?.side_effects ?? (stopped?.payload as { side_effects?: unknown } | undefined)?.side_effects);
  expect(validator("events/goal.stopped.v1.schema.json")({
    reason: "internal_error",
    summary: stopped?.summary,
    side_effects: sideEffects,
  }).ok).toBe(true);
  expect(commands[0]).toMatchObject({
    kind: "stop_worker",
    task_id: TASK,
    idem_key: `stop_worker:${TASK}`,
    payload: { task_id: TASK, reason: "stop", grace_ms: 5000 },
  });
  expect(validator("commands/stop_worker.v1.schema.json")({ task_id: TASK, reason: "stop", grace_ms: 5000 }).ok).toBe(true);

  await expect(advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false, limits: { guard_delivery_max: 1 } },
    {
      readEvents() {
        return [{ goal_seq: 1, type: "goal.received" }];
      },
      noteDelivery() {
        return { count: 2 };
      },
      withGoalTx(_goalId: string, run: (tx: { getCursor: () => number }) => void) {
        run({ getCursor: () => 0 });
      },
      withEmergencyTx(_goalId: string, run: (tx: { append: () => void; writeProjection: () => void; writeCursor: () => void }) => void) {
        run({ append() {}, writeProjection() {}, writeCursor() {} });
      },
    },
    {
      rehydrate() {
        return {};
      },
      project() {
        return {};
      },
      step(state: unknown) {
        return { state, effects: [] };
      },
    },
  )).rejects.toMatchObject({ code: "EmergencyFactsRequired" });
});
