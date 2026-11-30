// R3-SK-03: ordinary batches, R22, and R40 share outbox and task identity.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath } from "../../helpers/repo.js";
import { checks } from "../../helpers/builders.js";

const KERNEL = "src/shared-kernel/index.ts";

type Batch = (
  claim: { kind?: string; outbox_id?: string; task_id?: string } | null,
  target: Record<string, unknown>,
  events: Array<Record<string, unknown>>,
) => { ok: true } | { code: string };

function reviewEvent(outbox: string, taskId?: string): Record<string, unknown> {
  return {
    type: "review.rejected",
    outcome: "checks_failed",
    outbox_id: outbox,
    task_id: taskId,
    checks: checks().map((row) => ({
      id: row.id,
      ok: false,
      detail: row.id === "fresh_clone_tests" ? "interrupted; not rerun" : "not run (checks_failed)",
    })),
  };
}

it("requires a non-empty claim outbox and agrees task ids on an ordinary worker", async () => {
  const checkResultBatch = await importOrFail<Batch>(KERNEL, "checkResultBatch");
  const target = { kind: "start_worker", outbox_id: "S", task_id: "T" };
  const exited = { type: "worker.exited", reason: "exited", outbox_id: "S", task_id: "T", exit_code: 0 };
  const evidence = { type: "task.evidence", outbox_id: "S", task_id: "T" };
  expect(checkResultBatch({ kind: "start_worker", outbox_id: "S", task_id: "T" }, target, [exited, evidence])).toEqual({ ok: true });
  expect(checkResultBatch({ kind: "start_worker", outbox_id: "" }, target, [exited])).toEqual({ code: "correlation_must_be_target" });
  expect(checkResultBatch({ kind: "start_worker", outbox_id: "OTHER", task_id: "T" }, target, [exited])).toEqual({
    code: "correlation_must_be_target",
  });
  expect(checkResultBatch({ kind: "start_worker", outbox_id: "S", task_id: "NO" }, target, [exited])).toEqual({
    code: "correlation_must_be_target",
  });
  expect(checkResultBatch(
    { kind: "start_worker", outbox_id: "S", task_id: "T" },
    target,
    [{ ...exited, reason: "crashed" }, evidence],
  )).toEqual({ code: "correlation_must_be_target" });
});

it("requires the review claim to share the target outbox and task", async () => {
  const checkResultBatch = await importOrFail<Batch>(KERNEL, "checkResultBatch");
  const target = { kind: "run_review", outbox_id: "V", task_id: "T" };
  expect(checkResultBatch(
    { kind: "run_review", outbox_id: "V", task_id: "T" },
    target,
    [reviewEvent("V", "T")],
  )).toEqual({ ok: true });
  expect(checkResultBatch(
    { kind: "run_review", outbox_id: "OTHER", task_id: "T" },
    target,
    [reviewEvent("V", "T")],
  )).toEqual({ code: "correlation_must_be_target" });
  expect(checkResultBatch(
    { kind: "run_review", outbox_id: "V", task_id: "NO" },
    target,
    [reviewEvent("V", "T")],
  )).toEqual({ code: "correlation_must_be_target" });
});

it("requires R22 task ids and R40 correlation fields", async () => {
  const checkResultBatch = await importOrFail<Batch>(KERNEL, "checkResultBatch");
  const target = {
    kind: "start_worker", outbox_id: "S", task_id: "T", state: "dead",
    error_code: "claims_exhausted", spawn_intent_at: "2026-01-01T00:00:00Z", has_result: false,
  };
  const crashed = { type: "worker.exited", reason: "crashed", outbox_id: "S" };
  expect(checkResultBatch({ kind: "stop_worker", outbox_id: "X" }, target, [crashed])).toEqual({
    code: "correlation_must_be_target",
  });
  expect(checkResultBatch(
    { kind: "stop_worker", outbox_id: "X", task_id: "T" },
    target,
    [{ ...crashed, task_id: "NO" }],
  )).toEqual({ code: "correlation_must_be_target" });

  const reviewTarget = {
    kind: "run_review", outbox_id: "V", task_id: "T", state: "dead",
    error_code: "claims_exhausted", has_result: false, spawn_intent_at: "2026-01-01T00:00:00Z",
  };
  const claim = { kind: "stop_worker", outbox_id: "X", task_id: "T" };
  expect(checkResultBatch(claim, reviewTarget, [reviewEvent("V", "T")])).toEqual({ ok: true });
  expect(checkResultBatch(claim, { ...reviewTarget, spawn_intent_at: null, review_started: false }, [reviewEvent("V")])).toEqual({
    code: "correlation_must_be_target",
  });
  expect(checkResultBatch(
    { ...claim, outbox_id: "V" },
    reviewTarget,
    [reviewEvent("V", "T")],
  )).toEqual({ code: "correlation_must_be_target" });
  expect(checkResultBatch(claim, { ...reviewTarget, spawn_intent_at: null, review_started: true }, [reviewEvent("V", "T")])).toEqual({
    ok: true,
  });
});

it("re-exports Outcome and StopReason as types only", () => {
  const text = readFileSync(repoPath("src/shared-kernel/index.ts"), "utf8");
  expect(text).toContain('export type { Outcome, StopReason } from "./contracts/generated/enums.js";');
  expect(text).not.toMatch(/export\s+\{[^}]*\bOutcome\b/);
  expect(text).not.toMatch(/export\s+\{[^}]*\bStopReason\b/);
});
