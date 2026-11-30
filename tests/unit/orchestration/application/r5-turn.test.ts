// R5-05: kill before catch-up, timer cascade, storage cursor, real budget limit.
import { expect, it } from "vitest";
import { importOrFail } from "../../../helpers/importOrFail.js";

const GOAL = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TURN = "turn_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const DECISION = "e_01ARZ3NDEKTSV4RRFFQ69G5FBV";
const TASK = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";

function view(extra: Record<string, unknown> = {}) {
  return {
    goal_id: GOAL,
    kill_requested: false,
    terminal: false,
    open_turn_id: TURN,
    operator_kill_written: true,
    stop_reason: "",
    phase: "dispatch",
    max_tokens: 100_000,
    ...extra,
  };
}

const dispatch = {
  tool: "dispatch",
  args: { objective: "fix the off-by-one", scope_globs: ["src/**"] },
};

it("arbitrates an already-killed goal before catchUp and writes no decision", async () => {
  const settleTurn = await importOrFail("src/orchestration/application/turn.ts", "settleTurn");
  const calls: string[] = [];
  await settleTurn({
    view: view({ kill_requested: true }),
    turnId: TURN,
    result: { kind: "decision", name: "dispatch", decision: dispatch, usage: { input_tokens: 1, output_tokens: 1 } },
    catchUp() {
      calls.push("catchUp");
    },
    policy: {
      check() {
        calls.push("policy");
        return { allow: true, flags: [] };
      },
    },
    store: {
      withGoalTx(_goalId: string, run: (tx: { append(event: { type: string }): { id: string; goal_seq: number } }) => void) {
        calls.push("tx");
        run({
          append(event) {
            calls.push(`append:${event.type}`);
            return { id: DECISION, goal_seq: 4 };
          },
        });
      },
    },
  });
  expect(calls).toContain("tx");
  expect(calls).not.toContain("catchUp");
  expect(calls.filter((call) => call.startsWith("append:"))).toEqual([]);
  expect(calls).not.toContain("policy");
});

it("persists the event sequence returned by storage instead of cursor 0", async () => {
  const settleTurn = await importOrFail("src/orchestration/application/turn.ts", "settleTurn");
  const cursors: number[] = [];
  const projections: string[] = [];
  await settleTurn({
    view: view(),
    turnId: TURN,
    result: { kind: "decision", name: "dispatch", decision: dispatch, usage: { input_tokens: 3, output_tokens: 1 } },
    step(state: unknown) {
      return { state, effects: [] };
    },
    policy: {
      check() {
        return { allow: false, rule: "schema", detail: "rejected", overreach: false, count: 1 };
      },
    },
    store: {
      withGoalTx(_goalId: string, run: (tx: {
        append(event: { type: string }): { id: string; goal_seq: number };
        enqueue(command: { kind: string }): void;
        writeProjection(_projection: unknown, source: string): void;
        writeCursor(cursor: number): void;
      }) => void) {
        let seq = 6;
        run({
          append(event) {
            seq += 1;
            if (event.type === "policy.rejected") {
              return { id: DECISION, goal_seq: seq };
            }
            return { id: DECISION, goal_seq: seq };
          },
          enqueue() {},
          writeProjection(_projection, source) {
            projections.push(source);
          },
          writeCursor(cursor) {
            cursors.push(cursor);
          },
        });
      },
    },
  });
  expect(projections).toEqual(["normal"]);
  expect(cursors).toEqual([8]);
});

it("applies a due-timer cascade and commits no decision, policy effect, or new command", async () => {
  const settleTurn = await importOrFail("src/orchestration/application/turn.ts", "settleTurn");
  const order: string[] = [];
  await settleTurn({
    view: view(),
    turnId: TURN,
    result: { kind: "decision", name: "dispatch", decision: dispatch, usage: { input_tokens: 2, output_tokens: 1 } },
    step(state: unknown, event: { type?: string }) {
      order.push(`step:${event.type ?? ""}`);
      if (event.type === "timer.fired") {
        return {
          terminal: true,
          state,
          effects: [{
            kind: "emit",
            type: "agent.turn.failed",
            draft: {
              turn_id: TURN,
              phase: "dispatch",
              kind: "turn_timeout",
              detail: "turn_timeout",
              invalid_args_preview: null,
              usage: { input_tokens: 0, output_tokens: 0 },
            },
          }],
        };
      }
      if (event.type === "agent.decision") {
        return { state, effects: [{ kind: "enqueue", command: { kind: "start_worker", task_id: TASK, idem_key: "start:late" } }] };
      }
      return { state, effects: [] };
    },
    policy: {
      check() {
        order.push("policy");
        return { allow: true, flags: [] };
      },
    },
    store: {
      withGoalTx(_goalId: string, run: (tx: {
        dueTimers(): Array<{ key: string; purpose: string; ref: string; generation: number }>;
        markTimerFired(key: string, generation?: number): void;
        append(event: { type: string }): { id: string; goal_seq: number };
        enqueue(command: { kind: string }): void;
        writeCursor(cursor: number): void;
        writeProjection(): void;
        cancelTimer(key: string): void;
      }) => void) {
        let seq = 3;
        run({
          dueTimers() {
            return [{ key: "turn:T", purpose: "turn_timeout", ref: TURN, generation: 4 }];
          },
          markTimerFired() {
            order.push("mark");
          },
          append(event) {
            seq += 1;
            order.push(`append:${event.type}`);
            return { id: DECISION, goal_seq: seq };
          },
          enqueue(command) {
            order.push(`enqueue:${command.kind}`);
          },
          writeCursor(cursor) {
            order.push(`cursor:${cursor}`);
          },
          writeProjection() {
            order.push("projection");
          },
          cancelTimer() {},
        });
      },
    },
  });
  expect(order).toContain("append:timer.fired");
  expect(order).toContain("append:agent.turn.failed");
  expect(order).not.toContain("append:agent.decision");
  expect(order).not.toContain("policy");
  expect(order.filter((item) => item.startsWith("enqueue:"))).toEqual([]);
  expect(order).toContain("cursor:5");
});

it("emits budget.exhausted with the goal budget limit", async () => {
  const settleTurn = await importOrFail("src/orchestration/application/turn.ts", "settleTurn");
  const appended: Array<Record<string, unknown>> = [];
  await settleTurn({
    view: view({ max_tokens: 80_000 }),
    turnId: TURN,
    result: { kind: "failed", detail: "budget_insufficient", usage: { input_tokens: 40, output_tokens: 2 } },
    store: {
      withGoalTx(_goalId: string, run: (tx: { append(event: Record<string, unknown>): void }) => void) {
        run({
          append(event) {
            appended.push(event);
          },
        });
      },
    },
  });
  expect(appended).toEqual([{
    type: "budget.exhausted",
    dimension: "tokens",
    limit: 80_000,
    spent: 40,
  }]);
});
