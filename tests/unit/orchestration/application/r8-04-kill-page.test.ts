// R8-04: operator.kill beyond the first 500 events still yields a kill_id for takeover.
import { expect, it } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { GOAL, KILL } from "./r7-ids.js";
import { r7EventId, r7Store } from "./r7-store.js";

it("resolves kill_id from operator.kill at goal_seq 501", async () => {
  const { killIdOfGoal } = await importAllOrFail("src/orchestration/application/live-host-ports.ts", ["killIdOfGoal"]);
  const events = [
    { goal_seq: 1, type: "goal.received", payload: {} },
    { goal_seq: 501, type: "operator.kill", idem_key: `kill:${KILL}`, payload: { kill_id: KILL, scope: "goal" } },
  ];
  const store = r7Store({ events: events.map((row) => ({ ...row, id: r7EventId(row.goal_seq) })) });
  await expect(killIdOfGoal(store, GOAL)).resolves.toBe(KILL);
});