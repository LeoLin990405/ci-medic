// R1: an ordinary worker completion and a legal resource_* detector are not L0 failures.
import { expect, it } from "vitest";
import { EVENT_PAYLOAD } from "../../helpers/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";

const KERNEL = "src/shared-kernel/index.ts";

type Batch = (
  claim: { kind: string; outbox_id: string } | null,
  target: Record<string, unknown>,
  events: Array<Record<string, unknown>>,
) => { ok: true } | { code: string };

it("R1 accepts an ordinary worker exit and a resource_* terminate", async () => {
  const checkResultBatch = await importOrFail<Batch>(KERNEL, "checkResultBatch");
  const claim = { kind: "start_worker", outbox_id: "S" };
  const target = { kind: "start_worker", outbox_id: "S", task_id: "T" };
  expect(checkResultBatch(claim, target, [
    { type: "worker.exited", reason: "exited", outbox_id: "S", exit_code: 0 },
  ])).toEqual({ ok: true });
  expect(checkResultBatch(claim, target, [
    { type: "worker.exited", reason: "exited", outbox_id: "other", exit_code: 0 },
  ])).toEqual({ code: "correlation_must_be_target" });
  const crashed = { type: "worker.exited", reason: "crashed", outbox_id: "S" };
  expect(checkResultBatch(claim, target, [
    { type: "guard.escalated", level: "terminate", detector: "resource_memory", task_id: "T" },
    crashed,
  ])).toEqual({ ok: true });
  expect(checkResultBatch(claim, target, [
    { type: "guard.escalated", level: "terminate", detector: "silent", task_id: "T" },
    crashed,
  ])).toEqual({ code: "l0_level" });
});

it("R1 accepts an ordinary review completion correlated to the review command", async () => {
  const checkResultBatch = await importOrFail<Batch>(KERNEL, "checkResultBatch");
  const claim = { kind: "run_review", outbox_id: "V" };
  const target = { kind: "run_review", outbox_id: "V" };
  expect(checkResultBatch(claim, target, [
    { type: "review.passed", outbox_id: "V" },
  ])).toEqual({ ok: true });
  expect(checkResultBatch(claim, target, [
    { type: "review.rejected", outbox_id: "X" },
  ])).toEqual({ code: "correlation_must_be_target" });
});

it("R1 rejects a goal.received that drops the output cap or mock_output", async () => {
  const validator = await importOrFail<
    (name: string) => (value: unknown) => { ok: boolean; errors?: Array<{ path: string }> }
  >(KERNEL, "validator");
  const check = validator("events/goal.received.v1.schema.json");
  const droppedCap = EVENT_PAYLOAD["goal.received"]() as { limits_snapshot: Record<string, number> };
  delete droppedCap.limits_snapshot.guard_output_bytes_max;
  expect(check(droppedCap).ok, JSON.stringify(check(droppedCap).errors)).toBe(false);
  const droppedMock = EVENT_PAYLOAD["goal.received"]() as { mock_output?: unknown };
  delete droppedMock.mock_output;
  expect(check(droppedMock).ok, JSON.stringify(check(droppedMock).errors)).toBe(false);
  expect(check(EVENT_PAYLOAD["goal.received"]()).ok).toBe(true);
});
