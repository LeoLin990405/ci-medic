// R3-SK-03 / Q-C6-R2-01: a cancelled or timed-out review may keep finished static checks.
import { expect, it } from "vitest";
import { anEvent, checks } from "../../helpers/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";

const KERNEL = "src/shared-kernel/index.ts";

it("accepts a timeout review with finished static checks and one not-run check", async () => {
  const validateEvent = await importOrFail<(value: unknown) => { ok: boolean; errors?: Array<{ code?: string }> }>(
    KERNEL,
    "validateEvent",
  );
  const event = anEvent("review.rejected");
  const rows = checks().map((row) => ({ ...row }));
  for (const row of rows) {
    if (row.id === "fresh_clone_tests") {
      row.ok = false;
      row.detail = "timed out while running";
    } else if (row.id === "no_secrets_in_diff") {
      row.ok = false;
      row.detail = "not run (timeout)";
    } else {
      row.ok = true;
      row.detail = `check ${row.id} ok`;
    }
  }
  const finished = rows.filter((row) => row.ok === true);
  expect(finished).toHaveLength(5);
  Object.assign(event.payload as object, {
    outcome: "timeout",
    failed: ["fresh_clone_tests", "no_secrets_in_diff"],
    checks: rows,
  });
  const result = validateEvent(event);
  expect(result.ok, JSON.stringify(result.errors)).toBe(true);
});

it("rejects a not-run detail on a check that claims success", async () => {
  const validateEvent = await importOrFail<(value: unknown) => { ok: boolean; errors?: Array<{ code?: string }> }>(
    KERNEL,
    "validateEvent",
  );
  const event = anEvent("review.rejected");
  const rows = checks().map((row) => ({ ...row, ok: false, detail: "not run (timeout)" }));
  const fresh = rows.find((row) => row.id === "fresh_clone_tests");
  if (fresh) fresh.detail = "timed out while running";
  const scope = rows.find((row) => row.id === "scope");
  if (scope) scope.ok = true;
  Object.assign(event.payload as object, {
    outcome: "timeout",
    failed: rows.filter((row) => row.ok === false).map((row) => row.id),
    checks: rows,
  });
  const result = validateEvent(event);
  expect(result.ok).toBe(false);
  expect(JSON.stringify(result.errors)).toContain("not_run_ok");
});
