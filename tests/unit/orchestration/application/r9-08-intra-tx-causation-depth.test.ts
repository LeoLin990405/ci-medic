// R9c-03: intra-transaction causation_depth rollback.
import { expect, it } from "vitest";
import { importOrFail } from "../../../helpers/importOrFail.js";
import { GOAL } from "./r7-ids.js";

it("rolls back a batch and emergency-stops when an intra-tx cascade exceeds guard_causation_depth_max", async () => {
  const advanceGoal = await importOrFail("src/orchestration/application/scheduler.ts", "advanceGoal");
  const emergency: string[] = [];
  let normalAppends = 0;
  const ids = [
    "e_a000000000000000000000000001",
    "e_b000000000000000000000000002",
  ];
  await advanceGoal(
    {
      goal_id: GOAL,
      cursor: 1,
      last_seq: 2,
      kill_requested: false,
      limits: { guard_causation_depth_max: 2 },
    },
    {
      readEvents(_goalId: string, from: number) {
        if (from <= 1) {
          return [{ goal_seq: 1, type: "goal.received", id: ids[0], causation_id: null }];
        }
        if (from === 2) {
          return [{ goal_seq: 2, type: "custom.seed", id: ids[1], causation_id: ids[0] }];
        }
        return [];
      },
      noteDelivery() {
        return { count: 1 };
      },
      observeLoop() {
        return { causationDepth: 0, recentEventCount: 0, deliveryCount: 0 };
      },
      readEmergencyFacts() {
        return { open_worker_tasks: [], active_timer_keys: [] };
      },
      withGoalTx(_goalId: string, run: (tx: {
        append: (event: { type: string; causation_id?: string | null }) => { goal_seq: number; type: string; id: string; causation_id?: string | null };
        writeProjection: () => void;
        writeCursor: () => void;
        killRequested: () => boolean;
      }) => void) {
        let seq = 2;
        run({
          killRequested: () => false,
          append(event) {
            normalAppends += 1;
            seq += 1;
            return {
              goal_seq: seq,
              type: event.type,
              id: `e_gen0000000000000000000000${seq}`,
              causation_id: event.causation_id ?? null,
            };
          },
          writeProjection() {},
          writeCursor() {},
        });
      },
      withEmergencyTx(_goalId: string, run: (tx: {
        deadLetter: (row: { detector: string }) => void;
        append: (event: { type: string }) => { goal_seq: number; type: string };
        enqueue: () => void;
        writeProjection: () => void;
        writeCursor: () => void;
      }) => void) {
        let seq = 1;
        run({
          deadLetter(row) {
            emergency.push(`dead:${row.detector}`);
          },
          enqueue() {},
          append(event) {
            seq += 1;
            emergency.push(event.type);
            return { goal_seq: seq, type: event.type };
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
        return { terminal: true };
      },
      step(state: unknown, event: { type: string; id?: string }) {
        if (event.type === "custom.seed") {
          return {
            state,
            effects: [
              {
                kind: "emit",
                type: "custom.hop1",
                draft: { type: "custom.hop1", causation_id: event.id ?? null },
              },
            ],
          };
        }
        if (event.type === "custom.hop1") {
          return {
            state,
            effects: [
              {
                kind: "emit",
                type: "custom.hop2",
                draft: { type: "custom.hop2", causation_id: event.id ?? null },
              },
            ],
          };
        }
        return { state, effects: [] };
      },
    },
  );
  expect(normalAppends).toBeLessThan(2);
  expect(emergency).toContain("dead:causation_depth");
  expect(emergency).toContain("goal.stopped");
});