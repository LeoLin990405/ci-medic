// R7-06: envelope identity conflicts are rejected before any result-batch branch.
import { expect, it } from "vitest";
import { anEvent, checks, ID } from "../../helpers/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";

const KERNEL = "src/shared-kernel/index.ts";

type Batch = (
  claim: { kind?: string; outbox_id?: string; task_id?: string } | null,
  target: Record<string, unknown>,
  events: Array<Record<string, unknown>>,
) => { ok?: boolean; code?: string };

const stopTarget = {
  kind: "start_worker",
  outbox_id: "S",
  task_id: "T",
  state: "dead",
  error_code: "claims_exhausted",
  spawn_intent_at: "2026-01-01T00:00:00Z",
  worker_started: false,
  has_result: false,
};

function reviewBody(taskId: unknown): Record<string, unknown> {
  return {
    outcome: "checks_failed",
    outbox_id: "V",
    task_id: taskId,
    checks: checks().map((row) => ({
      id: row.id,
      ok: false,
      detail: row.id === "fresh_clone_tests" ? "interrupted; not rerun" : "not run (checks_failed)",
    })),
  };
}

it("rejects a stop rewrite whose envelope task_id conflicts with its payload", async () => {
  const checkResultBatch = await importOrFail<Batch>(KERNEL, "checkResultBatch");
  const claim = { kind: "stop_worker", outbox_id: "X", task_id: "T" };
  const conflicting = {
    type: "worker.exited",
    task_id: "OTHER",
    outbox_id: "S",
    payload: { reason: "crashed", outbox_id: "S", task_id: "T" },
  };
  const invalid = {
    type: "worker.exited",
    task_id: 1,
    outbox_id: "S",
    payload: { reason: "crashed", outbox_id: "S", task_id: 1 },
  };
  const sentinel = { type: "worker.exited", reason: "crashed", outbox_id: "S", task_id: false };
  expect(checkResultBatch(claim, stopTarget, [conflicting]).code).toBe("correlation_must_be_target");
  expect(checkResultBatch(claim, stopTarget, [invalid]).code).toBe("correlation_must_be_target");
  expect(checkResultBatch(claim, stopTarget, [sentinel]).code).toBe("correlation_must_be_target");
});

it("rejects a review rewrite whose envelope task_id is not the target string", async () => {
  const checkResultBatch = await importOrFail<Batch>(KERNEL, "checkResultBatch");
  const claim = { kind: "stop_worker", outbox_id: "X", task_id: "T" };
  const target = {
    kind: "run_review",
    outbox_id: "V",
    task_id: "T",
    state: "dead",
    error_code: "claims_exhausted",
    has_result: false,
    spawn_intent_at: "2026-01-01T00:00:00Z",
  };
  const conflicting = {
    type: "review.rejected",
    task_id: "OTHER",
    payload: reviewBody("T"),
  };
  expect(checkResultBatch(claim, target, [conflicting]).code).toBe("correlation_must_be_target");
  expect(checkResultBatch(claim, target, [{ ...reviewBody("T"), type: "review.rejected", task_id: false }]).code).toBe(
    "correlation_must_be_target",
  );
});

it("rejects a store reclaim with a missing target outbox or a conflicting identity", async () => {
  const checkResultBatch = await importOrFail<Batch>(KERNEL, "checkResultBatch");
  const target = {
    kind: "start_worker",
    outbox_id: ID.outbox,
    task_id: ID.task,
    state: "dead",
    error_code: "sandbox_unavailable",
    spawn_intent_at: null,
    worker_started: false,
  };
  const flatExit = {
    type: "worker.exited",
    reason: "crashed",
    exit_code: null,
    outbox_id: ID.outbox,
    task_id: ID.task,
  };
  const bare = { ...target };
  delete bare["outbox_id"];
  const missingOutbox = checkResultBatch(null, bare, [
    { type: "outbox.dead", error_code: "sandbox_unavailable", kind: "start_worker" },
    { type: "worker.exited", reason: "crashed", exit_code: null },
  ]);
  expect(missingOutbox.code).toBe("second_exception_requires_no_trace");
  const numericOutbox = checkResultBatch(null, target, [
    { type: "outbox.dead", error_code: "sandbox_unavailable", kind: "start_worker", outbox_id: 1 },
    flatExit,
  ]);
  expect(numericOutbox.code).toBe("second_exception_requires_no_trace");
  const wrongTask = checkResultBatch(null, target, [
    {
      type: "outbox.dead",
      error_code: "sandbox_unavailable",
      kind: "start_worker",
      outbox_id: ID.outbox,
      task_id: ID.retryTask,
    },
    flatExit,
  ]);
  expect(wrongTask.code).toBe("l0_task");
  const dead = anEvent("outbox.dead") as Record<string, unknown>;
  dead["kind"] = "stop_worker";
  Object.assign(dead["payload"] as Record<string, unknown>, { error_code: "sandbox_unavailable" });
  expect(checkResultBatch(null, target, [dead, flatExit]).code).toBe("second_exception_requires_no_trace");
  const crossed = anEvent("worker.exited") as Record<string, unknown>;
  const crossedPayload = crossed["payload"] as Record<string, unknown>;
  crossedPayload["reason"] = "crashed";
  crossedPayload["exit_code"] = null;
  crossed["outbox_id"] = "other-outbox";
  expect(checkResultBatch(null, target, [
    { type: "outbox.dead", error_code: "sandbox_unavailable", kind: "start_worker", outbox_id: ID.outbox },
    crossed,
  ]).code).toBe("correlation_must_be_target");
});

it("binds a mixed flat and envelope store pair one event at a time", async () => {
  const checkResultBatch = await importOrFail<Batch>(KERNEL, "checkResultBatch");
  const target = {
    kind: "start_worker",
    outbox_id: ID.outbox,
    task_id: ID.task,
    state: "dead",
    error_code: "sandbox_unavailable",
    spawn_intent_at: null,
    worker_started: false,
  };
  const dead = anEvent("outbox.dead") as Record<string, unknown>;
  Object.assign(dead["payload"] as Record<string, unknown>, { error_code: "sandbox_unavailable" });
  const flatExit = {
    type: "worker.exited",
    reason: "crashed",
    exit_code: null,
    outbox_id: ID.outbox,
    task_id: ID.task,
  };
  expect(checkResultBatch(null, target, [dead, flatExit])).toEqual({ ok: true });
  const flatDead = {
    type: "outbox.dead",
    error_code: "sandbox_unavailable",
    kind: "start_worker",
    outbox_id: ID.outbox,
  };
  const exited = anEvent("worker.exited") as Record<string, unknown>;
  const payload = exited["payload"] as Record<string, unknown>;
  payload["reason"] = "crashed";
  payload["exit_code"] = null;
  payload["task_id"] = ID.task;
  exited["task_id"] = ID.task;
  expect(checkResultBatch(null, target, [flatDead, exited])).toEqual({ ok: true });
});
