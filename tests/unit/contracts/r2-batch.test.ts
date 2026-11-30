// R2: R22 stop_worker rewrite, R39a dead state, and exact batches.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

const KERNEL = "src/shared-kernel/index.ts";

type Batch = (
  claim: { kind?: string; outbox_id?: string; task_id?: string } | null,
  target: Record<string, unknown>,
  events: Array<Record<string, unknown>>,
) => { ok: true } | { code: string };

const exited = (outbox: string) => ({ type: "worker.exited", reason: "crashed", outbox_id: outbox });

it("R22 lets stop_worker write worker.exited on the dead start_worker", async () => {
  const checkResultBatch = await importOrFail<Batch>(KERNEL, "checkResultBatch");
  const claim = { kind: "stop_worker", outbox_id: "X", task_id: "T" };
  const target = {
    kind: "start_worker", outbox_id: "S", task_id: "T", state: "dead",
    error_code: "claims_exhausted", spawn_intent_at: "2026-01-01T00:00:00Z",
    worker_started: false, has_result: false,
  };
  expect(checkResultBatch(claim, target, [exited("S")])).toEqual({ ok: true });
  const started = { ...target, spawn_intent_at: null, worker_started: true };
  expect(checkResultBatch(claim, started, [exited("S")])).toEqual({ ok: true });
  expect(checkResultBatch(claim, target, [exited("X")])).toEqual({ code: "correlation_must_be_target" });
  expect(checkResultBatch(claim, target, [exited("S"), { type: "worker.output", outbox_id: "S" }])).toEqual({
    code: "correlation_must_be_target",
  });
  expect(checkResultBatch(claim, { ...target, state: "running" }, [exited("S")])).toEqual({
    code: "correlation_must_be_target",
  });
  expect(checkResultBatch(claim, { ...target, has_result: true }, [exited("S")])).toEqual({
    code: "correlation_must_be_target",
  });
  expect(checkResultBatch(claim, { ...target, error_code: "sandbox_unavailable" }, [exited("S")])).toEqual({
    code: "correlation_must_be_target",
  });
  expect(checkResultBatch(claim, { ...target, spawn_intent_at: null, worker_started: false }, [exited("S")])).toEqual({
    code: "correlation_must_be_target",
  });
});

it("R39a requires the store target to be dead and rejects an extra event", async () => {
  const checkResultBatch = await importOrFail<Batch>(KERNEL, "checkResultBatch");
  const events = [
    { type: "outbox.dead", error_code: "claims_exhausted", outbox_id: "S" },
    { type: "worker.exited", reason: "crashed", exit_code: null, outbox_id: "S" },
  ];
  const dead = {
    kind: "start_worker", outbox_id: "S", state: "dead", error_code: "claims_exhausted",
    spawn_intent_at: null, worker_started: false,
  };
  expect(checkResultBatch(null, dead, events)).toEqual({ ok: true });
  expect(checkResultBatch(null, { ...dead, state: "running" }, events)).toEqual({
    code: "second_exception_requires_no_trace",
  });
  expect(checkResultBatch(null, dead, [...events, { type: "worker.output", outbox_id: "S" }])).toEqual({
    code: "second_exception_requires_no_trace",
  });
});

it("rejects an unmatched event left in an ordinary batch", async () => {
  const checkResultBatch = await importOrFail<Batch>(KERNEL, "checkResultBatch");
  const claim = { kind: "start_worker", outbox_id: "S", task_id: "T" };
  const target = { kind: "start_worker", outbox_id: "S", task_id: "T" };
  expect(checkResultBatch(claim, target, [
    { type: "worker.exited", reason: "exited", outbox_id: "S", exit_code: 0, task_id: "T" },
    { type: "task.evidence", outbox_id: "S", task_id: "T" },
  ])).toEqual({ ok: true });
  expect(checkResultBatch(
    { kind: "run_review", outbox_id: "V" },
    { kind: "run_review", outbox_id: "V" },
    [{ type: "review.passed", outbox_id: "V" }, { type: "review.started", outbox_id: "V" }],
  )).toEqual({ code: "correlation_must_be_target" });
});
