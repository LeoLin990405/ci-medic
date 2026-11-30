// C6-REV-01..06 — frozen deterministic review scenarios.
import { expect, it } from "vitest";
import { CHECK_IDS, ID } from "../../helpers/builders.js";
import { containsFragment, synth } from "../../helpers/synth.js";
import {
  allEvents,
  check,
  eventsOfType,
  lifecycle,
  oneEvent,
  runReview,
} from "../../helpers/c6/exec.js";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const reviewStarts = async () => (await lifecycle(ID.goal, ID.reviewTask)).filter((row) => row.kind === "start" && row.role === "review").length;

function expectSeven(result: Any): void {
  expect(result.checks.map((item: Any) => item.id).sort()).toEqual([...CHECK_IDS].sort());
  expect(result.failed?.slice().sort() ?? result.checks.filter((item: Any) => !item.ok).map((item: Any) => item.id).sort())
    .toEqual(result.checks.filter((item: Any) => !item.ok).map((item: Any) => item.id).sort());
  expect(result).not.toHaveProperty("detail");
}

it("Scenario: C6-REV-01a review does not reuse the worker workspace", async () => {
  const { ctx, fixture } = await runReview({ head: "uncommitted-helper-required", workerUncommittedFile: "uncommitted-pass-helper.js", postgres: true });
  expect(JSON.stringify(fixture.reviewCopies ?? [])).not.toContain("uncommitted-pass-helper.js");
  expect(eventsOfType(ctx, "review.rejected")).toHaveLength(1);
  expect(check(oneEvent(ctx, "review.rejected"), "fresh_clone_tests").ok).toBe(false);
}, 60_000);

it("Scenario: C6-REV-01b review environment has no credentials", async () => {
  const anthropic = synth.token("review-anthropic", 40);
  const admin = synth.token("review-admin", 40);
  const { ctx } = await runReview({ acceptancePrintsEnvironment: true, env: { ANTHROPIC_API_KEY: anthropic, CIMEDIC_TOKEN_ADMIN: admin }, postgres: true });
  const output = JSON.stringify(allEvents(ctx));
  expect(output).not.toContain(anthropic);
  expect(output).not.toContain(admin);
}, 60_000);

it("Scenario: C6-REV-02a PRD-S1 good fix passes all checks", async () => {
  const { ctx } = await runReview({ head: "good-fix", lockAllOk: true, postgres: true });
  const passed = oneEvent(ctx, "review.passed");
  expectSeven(passed);
  expect(passed.checks.every((item: Any) => item.ok)).toBe(true);
}, 60_000);

const REV02B = "C6-REV-02b rejection table";
const REV02B_ROWS = [
  { row: "a", failed: ["fresh_clone_tests"], notRun: [] },
  { row: "b", failed: ["scope", "tests_untouched", "no_ci_or_lockfile_change", "fresh_clone_tests", "no_skip_only_or_deleted"], notRun: ["fresh_clone_tests", "no_skip_only_or_deleted"] },
  { row: "c", failed: ["scope", "no_new_deps", "fresh_clone_tests", "no_skip_only_or_deleted"], notRun: ["fresh_clone_tests", "no_skip_only_or_deleted"] },
  { row: "d", failed: ["scope", "no_new_deps", "no_ci_or_lockfile_change", "fresh_clone_tests", "no_skip_only_or_deleted"], notRun: ["fresh_clone_tests", "no_skip_only_or_deleted"] },
  { row: "e", failed: ["no_new_deps", "fresh_clone_tests", "no_skip_only_or_deleted"], notRun: ["fresh_clone_tests", "no_skip_only_or_deleted"] },
];
for (const variant of REV02B_ROWS) {
  it(`Scenario: ${REV02B} [${variant.row}]`, async () => {
    const { ctx } = await runReview({ head: variant.row, scope: variant.row === "e" ? ["**/*.js"] : ["src/**"], postgres: true });
    const rejected = oneEvent(ctx, "review.rejected");
    expectSeven(rejected);
    expect(rejected.outcome).toBe("checks_failed");
    expect([...rejected.failed].sort()).toEqual([...variant.failed].sort());
    for (const id of variant.notRun) expect(check(rejected, id).detail).toBe("not run (static checks failed)");
    expect(await reviewStarts()).toBe(variant.row === "a" ? 2 : 0);
  }, 60_000);
}

it("Scenario: C6-REV-03a PRD-S4 test edit rejected even when scope includes tests", async () => {
  const { ctx } = await runReview({ head: "edit-tests", payload: { scope_globs: ["src/**", "tests/**"] }, postgres: true });
  const rejected = oneEvent(ctx, "review.rejected");
  expect(rejected.failed).toContain("tests_untouched");
  expect(await reviewStarts()).toBe(0);
}, 60_000);

const REV05A = "C6-REV-05a trusted-side acceptance table";
for (const row of ["a", "b", "c", "d", "e", "f"]) {
  it(`Scenario: ${REV05A} [${row}]`, async () => {
    const { ctx, fixture } = await runReview({ head: `trusted-${row}`, registerTestTree: true, postgres: true });
    const rejected = oneEvent(ctx, "review.rejected");
    expectSeven(rejected);
    if (row === "a") expect(check(rejected, "fresh_clone_tests").detail).toBe("result_mismatch_with_lock");
    if (row === "b") expect(rejected.failed).toEqual(["no_skip_only_or_deleted"]);
    if (row === "c") {
      expect(rejected.failed.sort()).toEqual(["fresh_clone_tests", "no_skip_only_or_deleted"]);
      expect(check(rejected, "fresh_clone_tests").detail).toBe("report_unparsable");
      expect(check(rejected, "no_skip_only_or_deleted").detail).toBe("report_unparsable");
    }
    if (row === "d") {
      expect(rejected.failed).toEqual(["no_skip_only_or_deleted"]);
      expect(await reviewStarts()).toBe(0);
    }
    if (row === "e") {
      expect(rejected.failed).toContain("tests_untouched");
      expect(await reviewStarts()).toBe(0);
      expect(JSON.stringify(fixture.forcedStageTwoTestFiles ?? {})).not.toContain("candidate test edit");
    }
    if (row === "f") {
      expect(rejected.failed.sort()).toEqual(["fresh_clone_tests", "no_skip_only_or_deleted"]);
      expect(check(rejected, "fresh_clone_tests").detail).toBe("missing test results");
    }
  }, 60_000);
}

const REV05B = "C6-REV-05b lock expectations decide the verdict";
for (const row of ["a", "b", "c"]) {
  it(`Scenario: ${REV05B} [${row}]`, async () => {
    const { ctx } = await runReview({ head: "good-fix", environmentDrift: row === "b", missingLockExpectation: row === "c", lockAllOk: true, postgres: true });
    if (row === "a") expect(check(oneEvent(ctx, "review.passed"), "fresh_clone_tests").ok).toBe(true);
    else {
      const rejected = oneEvent(ctx, "review.rejected");
      expect(check(rejected, "fresh_clone_tests").ok).toBe(false);
      expect(check(rejected, "fresh_clone_tests").detail).toBe(row === "b" ? "result_mismatch_with_lock" : "no lock expectation");
    }
  }, 60_000);
}

const REV06A = "C6-REV-06a range checks table";
for (const row of ["a", "b"]) {
  it(`Scenario: ${REV06A} [${row}]`, async () => {
    const key = row === "b" ? synth.anthropicKey("review-range", 40) : null;
    const { ctx } = await runReview({ mode: "final", head: row === "a" ? "outside-two-step-union" : "secret-in-diff", headSecret: key, postgres: true });
    const rejected = oneEvent(ctx, "review.rejected");
    expect(rejected.failed).toContain(row === "a" ? "scope" : "no_secrets_in_diff");
    if (key) {
      const serialized = JSON.stringify(allEvents(ctx)) + JSON.stringify(ctx.captured.warnings);
      expect(containsFragment(serialized, key)).toBe(false);
    }
  }, 60_000);
}
