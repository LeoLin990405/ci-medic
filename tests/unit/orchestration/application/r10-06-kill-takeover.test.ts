// R10-06: pollKillSlot calls takeOverForKill when local epoch is cached but tryLock fails.
import { expect, it } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { GOAL } from "./r7-ids.js";

it("pollKillSlot takeOverForKill runs before advance when lock is denied despite heldLeaseEpoch", async () => {
  const { pollKillSlot } = await importAllOrFail("src/orchestration/application/scheduler.ts", ["pollKillSlot"]);
  const calls: string[] = [];
  await pollKillSlot({
    holder: "host-a",
    heldLeaseEpoch(goalId: string) {
      calls.push(`epoch:${goalId}`);
      return 3;
    },
    tryLock() {
      calls.push("tryLock:false");
      return false;
    },
  listKillPending() {
    return [{ goal_id: GOAL, kill_id: "k_01", lease_holder: "host-a", force_takeover: false }];
  },
    async takeOverForKill(goalId, killId, taker) {
      calls.push(`takeOver:${goalId}:${killId}:${taker}`);
      return { epoch: 4 };
    },
    advance(goalId, epoch, killId) {
      calls.push(`advance:${goalId}:${String(epoch)}:${killId}`);
    },
  });
  expect(calls).toContain(`takeOver:${GOAL}:k_01:host-a`);
  expect(calls.some((row) => row.startsWith("advance:"))).toBe(true);
  expect(calls.filter((row) => row.startsWith("advance:")).length).toBe(1);
});