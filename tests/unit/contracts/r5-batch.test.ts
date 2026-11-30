// R5-05: R39a store reclaim must bind worker.exited to the target task.
import { expect, it } from "vitest";
import { anEvent, ID } from "../../helpers/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";

const KERNEL = "src/shared-kernel/index.ts";

type Batch = (
  claim: null,
  target: Record<string, unknown>,
  events: Array<Record<string, unknown>>,
) => { ok?: boolean; code?: string };

function crashed(taskId?: string): Record<string, unknown> {
  const event = anEvent("worker.exited") as Record<string, unknown>;
  const payload = event["payload"] as Record<string, unknown>;
  payload["reason"] = "crashed";
  payload["exit_code"] = null;
  payload["signal"] = null;
  if (taskId === undefined) {
    delete event["task_id"];
    delete payload["task_id"];
  } else {
    event["task_id"] = taskId;
    payload["task_id"] = taskId;
  }
  return event;
}

it("rejects a store reclaim whose worker.exited names another task", async () => {
  const checkResultBatch = await importOrFail<Batch>(KERNEL, "checkResultBatch");
  const target = {
    kind: "start_worker",
    outbox_id: ID.outbox,
    task_id: ID.task,
    state: "dead",
    error_code: "claims_exhausted",
    spawn_intent_at: null,
    worker_started: false,
  };
  const dead = anEvent("outbox.dead") as Record<string, unknown>;
  const omitted = checkResultBatch(null, target, [dead, crashed()]);
  expect(omitted.code).toBe("l0_task");
  const cross = checkResultBatch(null, target, [dead, crashed(ID.retryTask)]);
  expect(cross.code).toBe("l0_task");
  const envelopeOnly = crashed(ID.task);
  envelopeOnly["task_id"] = ID.retryTask;
  expect(checkResultBatch(null, target, [dead, envelopeOnly]).code).toBe("correlation_must_be_target");
  const payloadOnly = crashed(ID.task);
  (payloadOnly["payload"] as Record<string, unknown>)["task_id"] = ID.retryTask;
  expect(checkResultBatch(null, target, [dead, payloadOnly]).code).toBe("correlation_must_be_target");
  expect(checkResultBatch(null, target, [dead, crashed(ID.task)])).toEqual({ ok: true });
});

function storeTarget(errorCode: string, taskId?: string): Record<string, unknown> {
  const target: Record<string, unknown> = {
    kind: "start_worker",
    outbox_id: ID.outbox,
    state: "dead",
    error_code: errorCode,
    spawn_intent_at: null,
    worker_started: false,
  };
  if (taskId !== undefined) target["task_id"] = taskId;
  return target;
}

function deadLetter(errorCode: string, over: Record<string, unknown> = {}): Record<string, unknown> {
  const dead = anEvent("outbox.dead") as Record<string, unknown>;
  Object.assign(dead["payload"] as Record<string, unknown>, { error_code: errorCode, ...over });
  return dead;
}

it("accepts a sandbox_unavailable reclaim bound to that start_worker", async () => {
  const checkResultBatch = await importOrFail<Batch>(KERNEL, "checkResultBatch");
  const dead = deadLetter("sandbox_unavailable");
  expect(checkResultBatch(null, storeTarget("sandbox_unavailable", ID.task), [dead, crashed(ID.task)])).toEqual({ ok: true });
});

it("rejects a full store reclaim for another command, task, or outbox", async () => {
  const checkResultBatch = await importOrFail<Batch>(KERNEL, "checkResultBatch");
  const wrongKind = checkResultBatch(null, storeTarget("sandbox_unavailable", ID.task), [
    deadLetter("sandbox_unavailable", { kind: "stop_worker" }),
    crashed(ID.task),
  ]);
  expect(wrongKind.ok).not.toBe(true);
  const missingKind = deadLetter("sandbox_unavailable");
  delete (missingKind["payload"] as Record<string, unknown>)["kind"];
  expect(checkResultBatch(null, storeTarget("sandbox_unavailable", ID.task), [missingKind, crashed(ID.task)]).ok).not.toBe(true);
  const cross = checkResultBatch(null, storeTarget("sandbox_unavailable"), [
    deadLetter("sandbox_unavailable"),
    crashed(ID.retryTask),
  ]);
  expect(cross.ok).not.toBe(true);
  const wrongOutbox = checkResultBatch(null, storeTarget("sandbox_unavailable", ID.task), [
    deadLetter("sandbox_unavailable", { outbox_id: ID.retryTask }),
    crashed(ID.task),
  ]);
  expect(wrongOutbox.ok).not.toBe(true);
});

it("rejects an ordinary result whose envelope task_id disagrees with its payload", async () => {
  const checkResultBatch = await importOrFail<Batch>(KERNEL, "checkResultBatch");
  const claim = { kind: "start_worker", outbox_id: ID.outbox, task_id: ID.task };
  const target = { kind: "start_worker", outbox_id: ID.outbox, task_id: ID.task };
  const exited = anEvent("worker.exited") as Record<string, unknown>;
  exited["task_id"] = ID.retryTask;
  expect(checkResultBatch(claim, target, [exited]).code).toBe("correlation_must_be_target");
});
