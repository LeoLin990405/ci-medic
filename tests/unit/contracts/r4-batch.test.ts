// R4-08: an L0 start_worker claim does not authorize another task's events.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

const KERNEL = "src/shared-kernel/index.ts";

type Batch = (
  claim: { kind?: string; outbox_id?: string; task_id?: string } | null,
  target: Record<string, unknown>,
  events: Array<Record<string, unknown>>,
) => { ok?: boolean; code?: string };

it("rejects [l0-other-task] when Task A's claim is paired with Task B's L0 events", async () => {
  const checkResultBatch = await importOrFail<Batch>(KERNEL, "checkResultBatch");
  const claim = { kind: "start_worker", outbox_id: "S", task_id: "TASK-A" };
  const target = { kind: "start_worker", outbox_id: "S", task_id: "TASK-B", worker_started: true };
  const escalated = {
    type: "guard.escalated",
    level: "terminate",
    detector: "resource_cpu",
    task_id: "TASK-B",
    outbox_id: "S",
  };
  const exited = { type: "worker.exited", reason: "crashed", outbox_id: "S", task_id: "TASK-B", exit_code: null };
  const other = checkResultBatch(claim, target, [escalated, exited]);
  expect(other.ok).not.toBe(true);
  expect(other.code).toBe("l0_task");

  const same = checkResultBatch(
    { kind: "start_worker", outbox_id: "S", task_id: "TASK-B" },
    target,
    [escalated, { type: "worker.exited", reason: "crashed", outbox_id: "S", exit_code: null }],
  );
  expect(same).toEqual({ ok: true });
});
