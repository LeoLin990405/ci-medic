// R4-04: scheduler due timers come from the in-transaction C2 port.
import { expect, it } from "vitest";
import { importOrFail } from "../../../helpers/importOrFail.js";

const GOAL = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";

it("marks an in-transaction due timer with its generation and refuses to skip the port", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const marks: Array<{ key: string; generation: number | undefined }> = [];
  const idem: string[] = [];
  let storeReads = 0;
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
        storeReads += 1;
        return [{ key: "store:only", purpose: "wallclock", ref: GOAL, generation: 1 }];
      },
      withGoalTx(_goalId: string, run: (tx: {
        dueTimers(): Array<{ key: string; purpose: string; ref: string; generation: number }>;
        append(event: { type: string; idem_key?: string; timer_key?: string }): { goal_seq: number; type: string };
        writeProjection(): void;
        writeCursor(): void;
        markTimerFired(key: string, generation?: number): void;
        cancelTimer(key: string): void;
      }) => void) {
        let nextSeq = 1;
        run({
          dueTimers() {
            return [{ key: "goal:wallclock", purpose: "wallclock", ref: GOAL, generation: 4 }];
          },
          append(event) {
            nextSeq += 1;
            if (event.type === "timer.fired" && event.idem_key !== undefined) idem.push(event.idem_key);
            return { goal_seq: nextSeq, type: event.type };
          },
          writeProjection() {},
          writeCursor() {},
          markTimerFired(key, generation) {
            marks.push({ key, generation });
          },
          cancelTimer() {},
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
      step(state: unknown) {
        return { state, effects: [] };
      },
    },
  );
  expect(storeReads).toBe(0);
  expect(marks).toEqual([{ key: "goal:wallclock", generation: 4 }]);
  expect(idem).toEqual(["timer:goal:wallclock:4:timer.fired"]);

  await expect(advanceGoal(
    { goal_id: GOAL, cursor: 0, last_seq: 1, kill_requested: false },
    {
      readEvents() {
        return [{ goal_seq: 1, type: "goal.received" }];
      },
      noteDelivery() {
        return { count: 1 };
      },
      dueTimers() {
        return [{ key: "goal:wallclock", purpose: "wallclock", ref: GOAL, generation: 1 }];
      },
      withGoalTx(_goalId: string, run: (tx: {
        append(event: { type: string }): { goal_seq: number; type: string };
        writeProjection(): void;
        writeCursor(): void;
        cancelTimer(key: string): void;
      }) => void) {
        let nextSeq = 1;
        run({
          append(event) {
            nextSeq += 1;
            return { goal_seq: nextSeq, type: event.type };
          },
          writeProjection() {},
          writeCursor() {},
          cancelTimer() {},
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
      step(state: unknown) {
        return { state, effects: [] };
      },
    },
  )).rejects.toMatchObject({ code: "TxPortRequired" });
});
