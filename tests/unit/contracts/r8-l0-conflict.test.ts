// R8-02: an L0 batch whose envelope and payload disagree on task_id is l0_task.
// The same disagreement on every other branch stays correlation_must_be_target.
// An L0 outbox_id disagreement stays correlation_must_be_target.
import { expect, it } from "vitest";
import { anEvent, checks, ID } from "../../helpers/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";

const KERNEL = "src/shared-kernel/index.ts";

type Batch = (
  claim: { kind?: string; outbox_id?: string; task_id?: string } | null,
  target: Record<string, unknown>,
  events: Array<Record<string, unknown>>,
) => { ok?: boolean; code?: string };

const l0Target = {
  kind: "start_worker",
  outbox_id: ID.outbox,
  task_id: ID.task,
  state: "running",
  worker_started: true,
};

function l0Claim() {
  return { kind: "start_worker" as const, outbox_id: ID.outbox, task_id: ID.task };
}

function escalated(taskId: string): Record<string, unknown> {
  const event = anEvent("guard.escalated") as Record<string, unknown>;
  const body = event["payload"] as Record<string, unknown>;
  body["level"] = "terminate";
  body["detector"] = "resource_output";
  body["task_id"] = taskId;
  return event;
}

function crashed(): Record<string, unknown> {
  const event = anEvent("worker.exited") as Record<string, unknown>;
  const body = event["payload"] as Record<string, unknown>;
  body["reason"] = "crashed";
  body["exit_code"] = null;
  body["outbox_id"] = ID.outbox;
  return event;
}

it("returns l0_task when the escalated envelope task id is not the payload task id", async () => {
  const checkResultBatch = await importOrFail<Batch>(KERNEL, "checkResultBatch");
  const event = escalated(ID.retryTask);
  expect(event["task_id"]).toBe(ID.task);
  expect((event["payload"] as Record<string, unknown>)["task_id"]).toBe(ID.retryTask);
  expect(checkResultBatch(l0Claim(), l0Target, [event, crashed()]).code).toBe("l0_task");
});

it("returns l0_task when the exit envelope task id conflicts and flattens to a non-string", async () => {
  const checkResultBatch = await importOrFail<Batch>(KERNEL, "checkResultBatch");
  const event = escalated(ID.task);
  const exit = crashed();
  exit["task_id"] = "OTHER";
  expect(checkResultBatch(l0Claim(), l0Target, [event, exit]).code).toBe("l0_task");
});

it("returns correlation_must_be_target when an L0 event conflicts on outbox_id", async () => {
  const checkResultBatch = await importOrFail<Batch>(KERNEL, "checkResultBatch");
  const event = escalated(ID.task);
  const body = event["payload"] as Record<string, unknown>;
  body["outbox_id"] = "other-outbox";
  event["outbox_id"] = ID.outbox;
  expect(checkResultBatch(l0Claim(), l0Target, [event, crashed()]).code).toBe("correlation_must_be_target");
});

it("keeps task id conflicts on the non-L0 branches", async () => {
  const checkResultBatch = await importOrFail<Batch>(KERNEL, "checkResultBatch");
  const stopClaim = { kind: "stop_worker" as const, outbox_id: "X", task_id: ID.task };
  const stopTarget = {
    kind: "start_worker",
    outbox_id: ID.outbox,
    task_id: ID.task,
    state: "dead",
    error_code: "claims_exhausted",
    spawn_intent_at: "2026-01-01T00:00:00Z",
    worker_started: true,
    has_result: false,
  };
  const stopEvent = {
    type: "worker.exited",
    task_id: "OTHER",
    outbox_id: ID.outbox,
    payload: { reason: "crashed", outbox_id: ID.outbox, task_id: ID.task },
  };
  expect(checkResultBatch(stopClaim, stopTarget, [stopEvent]).code).toBe("correlation_must_be_target");

  const reviewTarget = {
    kind: "run_review",
    outbox_id: ID.reviewOutbox,
    task_id: ID.task,
    state: "dead",
    error_code: "claims_exhausted",
    has_result: false,
    spawn_intent_at: "2026-01-01T00:00:00Z",
  };
  const reviewEvent = {
    type: "review.rejected",
    task_id: "OTHER",
    payload: {
      outcome: "checks_failed",
      outbox_id: ID.reviewOutbox,
      task_id: ID.task,
      checks: checks().map((row) => ({ id: row.id, ok: false, detail: "not run" })),
    },
  };
  expect(checkResultBatch(stopClaim, reviewTarget, [reviewEvent]).code).toBe("correlation_must_be_target");

  const workerEvent = {
    type: "worker.exited",
    task_id: "OTHER",
    outbox_id: ID.outbox,
    payload: { reason: "exited", outbox_id: ID.outbox, task_id: ID.task, exit_code: 0 },
  };
  expect(checkResultBatch(l0Claim(), l0Target, [workerEvent]).code).toBe("correlation_must_be_target");

  const reviewClaim = { kind: "run_review" as const, outbox_id: ID.reviewOutbox, task_id: ID.task };
  expect(checkResultBatch(reviewClaim, reviewTarget, [reviewEvent]).code).toBe("correlation_must_be_target");
});
