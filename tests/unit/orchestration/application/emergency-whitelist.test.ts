// R4-05: emergency transactions ignore cancelTimer and keep the poison cursor.
import { expect, it } from "vitest";
import { importOrFail } from "../../../helpers/importOrFail.js";

const GOAL = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TASK = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const POISON_SEQ = 1;
const L3 = [{ kind: "workspace", ref: "l3-persisted", final_state: "terminating" }];

it("commits C3 emergency effects without cancelTimer and parks the cursor on the poison seq", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const touched: string[] = [];
  const appended: Array<Record<string, unknown>> = [];
  const commands: Array<Record<string, unknown>> = [];
  const cursors: number[] = [];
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
      withEmergencyTx(_goalId: string, run: (tx: object) => void) {
        const raw = {
          deadLetter() {},
          append(event: Record<string, unknown>) {
            const type = typeof event.type === "string" ? event.type : "";
            if (type !== "goal.stopped" && type !== "guard.escalated") {
              throw new Error(`whitelist append ${type}`);
            }
            appended.push(event);
            return { goal_seq: 99, type: event.type };
          },
          enqueue(command: Record<string, unknown>) {
            if (command.kind !== "stop_worker") throw new Error(`whitelist enqueue ${String(command.kind)}`);
            commands.push(command);
          },
          writeProjection() {
            if (!appended.some((event) => event.type === "goal.stopped")) throw new Error("whitelist projection");
          },
          writeCursor(cursor: number) {
            cursors.push(cursor);
          },
        };
        const fenced: typeof raw = new Proxy(raw, {
          get(target, prop, receiver) {
            if (prop === "cancelTimer" || prop === "startTimer") {
              touched.push(String(prop));
              throw new Error(`emergency tx touched ${String(prop)}`);
            }
            return Reflect.get(target, prop, receiver);
          },
        });
        run(fenced);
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
            draft: {
              type: "goal.stopped",
              reason: "internal_error",
              summary: "delivery_count 6",
              side_effects: L3,
            },
          },
          {
            kind: "enqueue",
            task_id: TASK,
            idem_key: `stop_worker:${TASK}`,
            payload: { task_id: TASK, reason: "stop", grace_ms: 5000 },
          },
          { kind: "cancel_timer", key: "goal:wallclock" },
        ];
      },
    },
  );
  expect(cursors).toEqual([POISON_SEQ]);
  expect(result.cursor).toBe(POISON_SEQ);
  expect(touched).toEqual([]);
  const stopped = appended.filter((event) => event.type === "goal.stopped");
  expect(stopped).toHaveLength(1);
  expect(stopped[0]?.side_effects ?? (stopped[0]?.payload as { side_effects?: unknown } | undefined)?.side_effects).toEqual(L3);
  expect(commands.some((command) => command.kind === "stop_worker" && command.task_id === TASK)).toBe(true);
});
