// R10-08: dispatcher crash points on the live host ExecContext seam.
import { expect, it } from "vitest";
import { importAllOrFail } from "../../../helpers/importOrFail.js";
import { flushTicks, minimalUpstreamDomain, wireTestRegistry } from "./r6-helpers.js";
import { GOAL, OUTBOX, TASK } from "./r7-ids.js";
import { r7EventId, r7Store, type R7Event } from "./r7-store.js";

const RECEIVED: R7Event = {
  goal_seq: 1,
  type: "goal.received",
  id: r7EventId(1),
  causation_id: null,
  payload: { objective: "fix" },
};

it("beginSpawn on the live seam hits disp.after_begin_spawn", async () => {
  const hits: string[] = [];
  const store = r7Store({
    events: [RECEIVED],
    claims: [[{
      goal_id: GOAL,
      goalId: GOAL,
      kind: "start_worker",
      outbox_id: OUTBOX,
      claim_token: "tok",
      attempts: 1,
      task_id: TASK,
    }]],
  });
  const { wireLiveHost } = await importAllOrFail("src/orchestration/application/host.ts", ["wireLiveHost"]);
  const wired = wireLiveHost({
    domain: minimalUpstreamDomain({ create: () => store }),
    registry: wireTestRegistry({
      async execute(_cmd, ctx) {
        const live = ctx as {
          beginSpawn(): Promise<unknown>;
          hit(point: string): void;
          appendProgress(drafts: readonly unknown[]): unknown;
        };
        await live.beginSpawn();
        live.hit("disp.after_os_spawn");
        await live.appendProgress([{ type: "worker.started", task_id: TASK, outbox_id: OUTBOX, handle: "h" }]);
        return { kind: "complete", drafts: [] };
      },
    }),
    faults: {
      hit(point: string) {
        hits.push(point);
      },
      async pause() {},
    },
    holder: "host-r10-08",
    storeKind: "fake",
    storeConfig: {},
  });
  expect(wired.ok).toBe(true);
  if (!wired.ok) return;
  await wired.started;
  wired.host.doorbell();
  await flushTicks(40);
  expect(hits).toContain("disp.after_begin_spawn");
  expect(hits).toContain("disp.after_spawn");
  expect(hits).toContain("disp.after_os_spawn");
  await wired.host.shutdown();
}, 15_000);