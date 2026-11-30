// R6-03: async kill listing, pending_goal_ids correlation, independent kill slot.
import { expect, it } from "vitest";
import { importOrFail } from "../../../helpers/importOrFail.js";
import { delayed } from "./r6-helpers.js";

const GOAL = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const KILL = "k_01ARZ3NDEKTSV4RRFFQ69G5FAV";

it("pollKillSlot awaits async listKillPending results", async () => {
  const pollKillSlot = await importOrFail("src/orchestration/application/scheduler.ts", "pollKillSlot");
  let advanced: string | undefined;
  await Promise.resolve(
    pollKillSlot({
      holder: "host-a",
      listKillPending() {
        return delayed([{ goal_id: GOAL, kill_id: KILL }]);
      },
      tryLock() {
        return true;
      },
      takeOverForKill() {
        return delayed({ epoch: 4 });
      },
      advance(goalId: string) {
        advanced = goalId;
      },
    }),
  );
  expect(advanced).toBe(GOAL);
});

it("resumeIncomplete awaits async listIncompleteKills", async () => {
  const resumeIncomplete = await importOrFail("src/orchestration/application/scheduler.ts", "resumeIncomplete");
  const resumed: string[] = [];
  await resumeIncomplete(
    {
      listIncompleteKills() {
        return delayed([{ kill_id: KILL, registered_at: new Date(0).toISOString() }]);
      },
      resumeKill(killId: string) {
        resumed.push(killId);
      },
    },
    Date.now(),
  );
  expect(resumed).toEqual([KILL]);
});