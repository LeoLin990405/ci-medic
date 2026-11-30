// R11-07: the seven review checks are a set. Order does not matter. Duplicates do.
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

const CHECK_IDS = [
  "fresh_clone_tests",
  "scope",
  "tests_untouched",
  "no_new_deps",
  "no_ci_or_lockfile_change",
  "no_skip_only_or_deleted",
  "no_secrets_in_diff",
] as const;

type Batch = (
  claim: { kind?: string; outbox_id?: string; task_id?: string },
  target: Record<string, unknown>,
  events: Array<Record<string, unknown>>,
) => { ok: true } | { code: string };

const target = {
  kind: "run_review",
  outbox_id: "V",
  task_id: "T",
  state: "dead",
  error_code: "claims_exhausted",
  has_result: false,
  spawn_intent_at: "2026-01-01T00:00:00Z",
};
const claim = { kind: "stop_worker", outbox_id: "X", task_id: "T" };

function rows(ids: readonly string[], freshDetail = "interrupted; not rerun") {
  return ids.map((id) => ({
    id,
    ok: false,
    detail: id === "fresh_clone_tests" ? freshDetail : "not run (checks_failed)",
  }));
}

function review(checks: ReturnType<typeof rows>): Record<string, unknown> {
  return {
    type: "review.rejected",
    outcome: "checks_failed",
    outbox_id: "V",
    task_id: "T",
    checks,
  };
}

it("accepts the seven review ids in reverse order", async () => {
  const checkResultBatch = await importOrFail<Batch>("src/shared-kernel/index.ts", "checkResultBatch");
  const reversed = [...CHECK_IDS].reverse();
  expect(checkResultBatch(claim, target, [review(rows(reversed))])).toEqual({ ok: true });
});

it("rejects a review that is missing one id", async () => {
  const checkResultBatch = await importOrFail<Batch>("src/shared-kernel/index.ts", "checkResultBatch");
  expect(checkResultBatch(claim, target, [review(rows(CHECK_IDS.slice(0, 6)))])).toEqual({
    code: "correlation_must_be_target",
  });
});

it("rejects a review that repeats an id and drops another", async () => {
  const checkResultBatch = await importOrFail<Batch>("src/shared-kernel/index.ts", "checkResultBatch");
  const duplicated = [...CHECK_IDS.slice(0, 6), CHECK_IDS[0]];
  expect(checkResultBatch(claim, target, [review(rows(duplicated))])).toEqual({
    code: "correlation_must_be_target",
  });
});

it("rejects a reversed review whose fresh_clone_tests detail is wrong", async () => {
  const checkResultBatch = await importOrFail<Batch>("src/shared-kernel/index.ts", "checkResultBatch");
  const reversed = [...CHECK_IDS].reverse();
  expect(checkResultBatch(claim, target, [review(rows(reversed, "not run (checks_failed)"))])).toEqual({
    code: "correlation_must_be_target",
  });
});
