// R5-06: emergency transactions accept only the frozen stop whitelist.
import { expect, it } from "vitest";
import { importOrFail } from "../../../helpers/importOrFail.js";

const GOAL = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TASK = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const POISON_SEQ = 1;

interface Staged {
  appended: string[];
  commands: string[];
  cursors: number[];
  projections: string[];
}

function emptyStage(): Staged {
  return { appended: [], commands: [], cursors: [], projections: [] };
}

function whitelistTx(staged: Staged, unauthorized: string[], publish: () => void) {
  return {
    deadLetter() {},
    append(event: { type?: string }) {
      const type = typeof event.type === "string" ? event.type : "";
      if (type !== "goal.stopped" && type !== "guard.escalated") {
        unauthorized.push(`append:${type}`);
        throw new Error(`whitelist append ${type}`);
      }
      staged.appended.push(type);
      return { goal_seq: staged.appended.length, type };
    },
    enqueue(command: { kind?: string }) {
      if (command.kind !== "stop_worker") {
        unauthorized.push(`enqueue:${String(command.kind)}`);
        throw new Error(`whitelist enqueue ${String(command.kind)}`);
      }
      staged.commands.push(command.kind);
    },
    writeProjection(_projection: unknown, source: string) {
      if (!staged.appended.includes("goal.stopped")) {
        unauthorized.push("projection");
        throw new Error("whitelist projection");
      }
      staged.projections.push(source);
    },
    writeCursor(cursor: number) {
      staged.cursors.push(cursor);
    },
  };
}

it("commits only goal.stopped, stop_worker, and the poison cursor", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const staged = emptyStage();
  const published = emptyStage();
  const unauthorized: string[] = [];
  const result = await advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false },
    {
      readEvents() {
        return [{ goal_seq: POISON_SEQ, type: "goal.received" }];
      },
      noteDelivery() {
        return { count: 6 };
      },
      readEmergencyFacts() {
        return {
          open_worker_tasks: [{ task_id: TASK, has_spawn_intent: false }],
          active_timer_keys: ["goal:wallclock"],
        };
      },
      withGoalTx(_goalId: string, run: (tx: { getCursor: () => number }) => void) {
        run({ getCursor: () => 0 });
      },
      withEmergencyTx(_goalId: string, run: (tx: object) => void | Promise<void>) {
        const local = emptyStage();
        // The body awaits every write; the staged rows are published once it has settled.
        const outcome = run(whitelistTx(local, unauthorized, () => undefined));
        return Promise.resolve(outcome).then(
          () => {
            published.appended.push(...local.appended);
            published.commands.push(...local.commands);
            published.cursors.push(...local.cursors);
            published.projections.push(...local.projections);
            staged.appended.push(...local.appended);
          },
          (error: unknown) => {
            throw error;
          },
        );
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
        throw new Error("poison event must not be stepped");
      },
      emergencyStop() {
        return [
          {
            kind: "emit",
            draft: { type: "goal.stopped", reason: "internal_error", summary: "delivery_count 6", side_effects: [] },
          },
          { kind: "enqueue", task_id: TASK, idem_key: `stop_worker:${TASK}` },
          { kind: "emit", type: "worker.output" },
          { kind: "cancel_timer", key: "goal:wallclock" },
        ];
      },
    },
  );
  expect(unauthorized).toEqual([]);
  expect(result.cursor).toBe(POISON_SEQ);
  expect(published.appended.filter((type) => type === "goal.stopped")).toEqual(["goal.stopped"]);
  expect(published.appended.every((type) => type === "goal.stopped" || type === "guard.escalated")).toBe(true);
  expect(published.commands).toEqual(["stop_worker"]);
  expect(published.cursors).toEqual([POISON_SEQ]);
  expect(published.projections).toEqual(["emergency"]);
});

it("rolls back an emergency batch that never appends goal.stopped", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const published = emptyStage();
  const unauthorized: string[] = [];
  let seq = 1;
  const facts = {
    open_worker_tasks: [{ task_id: TASK, has_spawn_intent: false }],
    active_timer_keys: ["goal:wallclock"],
  };
  let code = "";
  try {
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
        withGoalTx(_goalId: string, run: (tx: { append: (event: { type: string }) => { goal_seq: number; type: string }; enqueue: () => void; writeProjection: () => void; writeCursor: () => void }) => void) {
          run({
            append(event) {
              seq += 1;
              return { goal_seq: seq, type: event.type };
            },
            enqueue() {},
            writeProjection() {},
            writeCursor() {},
          });
        },
        withEmergencyTx(_goalId: string, run: (tx: object) => void) {
          const local = emptyStage();
          try {
            run(whitelistTx(local, unauthorized, () => undefined));
            published.appended.push(...local.appended);
            published.commands.push(...local.commands);
            published.cursors.push(...local.cursors);
            published.projections.push(...local.projections);
          } catch (error) {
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
        emergencyStop() {
          return [];
        },
      },
    );
  } catch (error) {
    code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : "throw";
  }
  expect(code).toBe("EmergencyStoppedRequired");
  expect(unauthorized).toEqual([]);
  expect(published).toEqual(emptyStage());
});

it("discards a partial emergency batch when the cursor write fails", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const published = emptyStage();
  let code = "";
  try {
    await advanceGoal(
      { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false },
      {
        readEvents() {
          return [{ goal_seq: POISON_SEQ, type: "goal.received" }];
        },
        noteDelivery() {
          return { count: 6 };
        },
        readEmergencyFacts() {
          return { open_worker_tasks: [{ task_id: TASK, has_spawn_intent: false }], active_timer_keys: [] };
        },
        withGoalTx(_goalId: string, run: (tx: { getCursor: () => number }) => void) {
          run({ getCursor: () => 0 });
        },
        withEmergencyTx(_goalId: string, run: (tx: object) => void) {
          try {
            run({
              deadLetter() {},
              append(event: { type?: string }) {
                return { goal_seq: 99, type: event.type };
              },
              enqueue() {},
              writeProjection() {},
              writeCursor() {
                throw Object.assign(new Error("cursor failed"), { code: "CursorFailed" });
              },
            });
          } catch (error) {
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
        step() {
          throw new Error("poison event must not be stepped");
        },
        emergencyStop() {
          return [{ kind: "emit", draft: { type: "goal.stopped", reason: "internal_error", summary: "delivery_count 6", side_effects: [] } }];
        },
      },
    );
  } catch (error) {
    code = typeof error === "object" && error !== null && "code" in error && typeof error.code === "string" ? error.code : "throw";
  }
  expect(code).toBe("CursorFailed");
  expect(published).toEqual(emptyStage());
});
