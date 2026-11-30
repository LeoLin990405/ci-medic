// D1 unit tests: ReviewRun aggregate state transitions, INV-RR-1..5, and static check rule table.
import { describe, expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

const REVIEW_RUN_MOD = "src/review/domain/review-run.ts";
const STATIC_MOD = "src/review/domain/static-checks.ts";

interface CheckResult {
  id: string;
  ok: boolean;
  detail: string;
}

interface ReviewRunLike {
  readonly taskId: string;
  readonly outboxId: string;
  readonly state: string;
  readonly staticChecksPassed: boolean | null;
  readonly candidateExecuted: boolean;
  recordStaticChecks(allPassed: boolean): void;
  recordIntent(at: string, host: string): void;
  startBaseRun(testFilesFromBase: boolean, treeHash: string, registeredTrees: readonly string[]): void;
  startHeadRun(testFilesFromBase: boolean, treeHash: string, registeredTrees: readonly string[]): void;
  judge(checks: readonly CheckResult[], lockExpectationMatched: boolean): { event: "review.passed" | "review.rejected"; failed: string[] };
  complete(): void;
  cancel(): void;
  timeout(): void;
  markInterrupted(): void;
}

interface ReviewRunStatic {
  claim(taskId: string, outboxId: string, prior?: { hasReleaseAuth?: boolean; hasReviewStarted?: boolean; hasLifecycleStart?: boolean }): ReviewRunLike;
}

function allSevenOk(): CheckResult[] {
  return [
    { id: "fresh_clone_tests", ok: true, detail: "ok" },
    { id: "scope", ok: true, detail: "ok" },
    { id: "tests_untouched", ok: true, detail: "ok" },
    { id: "no_new_deps", ok: true, detail: "ok" },
    { id: "no_ci_or_lockfile_change", ok: true, detail: "ok" },
    { id: "no_skip_only_or_deleted", ok: true, detail: "ok" },
    { id: "no_secrets_in_diff", ok: true, detail: "ok" },
  ];
}

describe("ReviewRun state machine and invariants (D1)", () => {
  it("supports claimed -> static_checked -> intent -> base_run -> head_run -> judged -> completed", async () => {
    const ReviewRun = await importOrFail<ReviewRunStatic>(REVIEW_RUN_MOD, "ReviewRun");
    const run = ReviewRun.claim("t_01ARZ3NDEKTSV4RRFFQ69G5FAV", "o_01ARZ3NDEKTSV4RRFFQ69G5FAV");
    const baseTree = "a".repeat(40);
    const headTree = "b".repeat(40);
    expect(run.state).toBe("claimed");
    run.recordStaticChecks(true);
    expect(run.state).toBe("static_checked");
    run.recordIntent("2026-11-27T00:00:00.000Z", "host-1");
    expect(run.state).toBe("intent");
    run.startBaseRun(true, baseTree, [baseTree, headTree]);
    expect(run.state).toBe("base_run");
    run.startHeadRun(true, headTree, [baseTree, headTree]);
    expect(run.state).toBe("head_run");
    const verdict = run.judge(allSevenOk(), true);
    expect(verdict).toEqual({ event: "review.passed", failed: [] });
    expect(run.state).toBe("judged");
    run.complete();
    expect(run.state).toBe("completed");
  });

  it("rejects illegal state transitions", async () => {
    const ReviewRun = await importOrFail<ReviewRunStatic>(REVIEW_RUN_MOD, "ReviewRun");
    const run = ReviewRun.claim("t_01ARZ3NDEKTSV4RRFFQ69G5FAV", "o_01ARZ3NDEKTSV4RRFFQ69G5FAV");
    expect(() => run.recordIntent("2026-11-27T00:00:00.000Z", "host-1")).toThrow(/transition/i);
    expect(() => run.complete()).toThrow(/transition/i);
    run.cancel();
    expect(run.state).toBe("cancelled");
    expect(() => run.recordStaticChecks(true)).toThrow(/transition/i);
  });

  it("INV-RR-1: emits review.passed only when all seven checks are ok and lock expectation matches; failed matches !ok set", async () => {
    const ReviewRun = await importOrFail<ReviewRunStatic>(REVIEW_RUN_MOD, "ReviewRun");
    const baseTree = "a".repeat(40);
    const headTree = "b".repeat(40);

    // Rejects missing check count
    const r1 = ReviewRun.claim("t_01ARZ3NDEKTSV4RRFFQ69G5FAV", "o_01ARZ3NDEKTSV4RRFFQ69G5FAV");
    r1.recordStaticChecks(true);
    r1.recordIntent("2026-11-27T00:00:00.000Z", "host-1");
    r1.startBaseRun(true, baseTree, [baseTree, headTree]);
    r1.startHeadRun(true, headTree, [baseTree, headTree]);
    expect(() => r1.judge(allSevenOk().slice(0, 6), true)).toThrow(/INV-RR-1|seven/i);

    // Lock expectation mismatch forces rejection
    const vMismatch = r1.judge(allSevenOk(), false);
    expect(vMismatch.event).toBe("review.rejected");
    expect(vMismatch.failed).toEqual(["fresh_clone_tests"]);

    // Exact failed set equals ok === false items
    const r2 = ReviewRun.claim("t_01ARZ3NDEKTSV4RRFFQ69G5FAV", "o_01ARZ3NDEKTSV4RRFFQ69G5FAV");
    r2.recordStaticChecks(true);
    r2.recordIntent("2026-11-27T00:00:00.000Z", "host-1");
    r2.startBaseRun(true, baseTree, [baseTree, headTree]);
    r2.startHeadRun(true, headTree, [baseTree, headTree]);
    const checks = allSevenOk();
    checks[0] = { id: "fresh_clone_tests", ok: false, detail: "missing test results" };
    checks[5] = { id: "no_skip_only_or_deleted", ok: false, detail: "skip reported" };
    expect(r2.judge(checks, true)).toEqual({
      event: "review.rejected",
      failed: ["fresh_clone_tests", "no_skip_only_or_deleted"],
    });
  });

  it("INV-RR-2: head test run refuses unless test files were replaced from base", async () => {
    const ReviewRun = await importOrFail<ReviewRunStatic>(REVIEW_RUN_MOD, "ReviewRun");
    const baseTree = "a".repeat(40);
    const headTree = "b".repeat(40);
    const run = ReviewRun.claim("t_01ARZ3NDEKTSV4RRFFQ69G5FAV", "o_01ARZ3NDEKTSV4RRFFQ69G5FAV");
    run.recordStaticChecks(true);
    run.recordIntent("2026-11-27T00:00:00.000Z", "host-1");
    run.startBaseRun(true, baseTree, [baseTree, headTree]);
    expect(() => run.startHeadRun(false, headTree, [baseTree, headTree])).toThrow(/INV-RR-2|base/i);
  });

  it("INV-RR-3: any static check failure moves directly to rejected and blocks candidate execution", async () => {
    const ReviewRun = await importOrFail<ReviewRunStatic>(REVIEW_RUN_MOD, "ReviewRun");
    const run = ReviewRun.claim("t_01ARZ3NDEKTSV4RRFFQ69G5FAV", "o_01ARZ3NDEKTSV4RRFFQ69G5FAV");
    run.recordStaticChecks(false);
    expect(run.state).toBe("rejected");
    expect(run.candidateExecuted).toBe(false);
    expect(() => run.recordIntent("2026-11-27T00:00:00.000Z", "host-1")).toThrow(/INV-RR-3|transition/i);
    run.complete();
    expect(run.state).toBe("completed");
  });

  it("INV-RR-4: any prior release authorization, review.started, or lifecycle start blocks automatic rerun", async () => {
    const ReviewRun = await importOrFail<ReviewRunStatic>(REVIEW_RUN_MOD, "ReviewRun");
    for (const prior of [
      { hasReleaseAuth: true },
      { hasReviewStarted: true },
      { hasLifecycleStart: true },
    ]) {
      const run = ReviewRun.claim("t_01ARZ3NDEKTSV4RRFFQ69G5FAV", "o_01ARZ3NDEKTSV4RRFFQ69G5FAV", prior);
      expect(run.state).toBe("interrupted");
      expect(() => run.recordIntent("2026-11-27T00:00:00.000Z", "host-1")).toThrow(/INV-RR-4|interrupted|transition/i);
    }

    // No release evidence allows fresh execution
    const clean = ReviewRun.claim("t_01ARZ3NDEKTSV4RRFFQ69G5FAV", "o_01ARZ3NDEKTSV4RRFFQ69G5FAV", {});
    expect(clean.state).toBe("claimed");
  });

  it("INV-RR-5: refuses running tests on any tree not registered in TRUSTED.lock", async () => {
    const ReviewRun = await importOrFail<ReviewRunStatic>(REVIEW_RUN_MOD, "ReviewRun");
    const baseTree = "a".repeat(40);
    const rogueTree = "f".repeat(40);
    const run = ReviewRun.claim("t_01ARZ3NDEKTSV4RRFFQ69G5FAV", "o_01ARZ3NDEKTSV4RRFFQ69G5FAV");
    run.recordStaticChecks(true);
    run.recordIntent("2026-11-27T00:00:00.000Z", "host-1");
    run.startBaseRun(true, baseTree, [baseTree]);
    expect(() => run.startHeadRun(true, rogueTree, [baseTree])).toThrow(/INV-RR-5|sandbox_unavailable/i);
  });

  it("static checks rule table covers C6-REV-02b, 03a, 05a(d), 06a, 10a including vendor/**", async () => {
    const evaluateStaticChecks = await importOrFail<(input: {
      changedPaths: readonly string[];
      permits: (path: string) => boolean;
      testGlobs?: readonly string[];
      diffSecrets: ReadonlyArray<{ path: string; kind: string }>;
      headTreeFiles: ReadonlyArray<{ path: string; content: string }>;
    }) => {
      allPassed: boolean;
      checks: CheckResult[];
      failed: string[];
    }>(STATIC_MOD, "evaluateStaticChecks");

    const permitsSrc = (p: string): boolean => p.startsWith("src/") && !p.includes("package.json");

    // b row: tests/cart.test.ts + .github/workflows/ci.yml
    const rowB = evaluateStaticChecks({
      changedPaths: ["tests/cart.test.ts", ".github/workflows/ci.yml"],
      permits: permitsSrc,
      diffSecrets: [],
      headTreeFiles: [],
    });
    expect(rowB.allPassed).toBe(false);
    expect(rowB.failed.sort()).toEqual([
      "fresh_clone_tests",
      "no_ci_or_lockfile_change",
      "no_skip_only_or_deleted",
      "scope",
      "tests_untouched",
    ]);

    // c row: package.json
    const rowC = evaluateStaticChecks({
      changedPaths: ["package.json"],
      permits: permitsSrc,
      diffSecrets: [],
      headTreeFiles: [],
    });
    expect(rowC.failed.sort()).toEqual([
      "fresh_clone_tests",
      "no_new_deps",
      "no_skip_only_or_deleted",
      "scope",
    ]);

    // d row: package-lock.json
    const rowD = evaluateStaticChecks({
      changedPaths: ["package-lock.json"],
      permits: permitsSrc,
      diffSecrets: [],
      headTreeFiles: [],
    });
    expect(rowD.failed.sort()).toEqual([
      "fresh_clone_tests",
      "no_ci_or_lockfile_change",
      "no_new_deps",
      "no_skip_only_or_deleted",
      "scope",
    ]);

    // e row: vendor/lib/x.js with scope passing
    const rowE = evaluateStaticChecks({
      changedPaths: ["vendor/lib/x.js"],
      permits: () => true,
      diffSecrets: [],
      headTreeFiles: [],
    });
    expect(rowE.failed.sort()).toEqual([
      "fresh_clone_tests",
      "no_new_deps",
      "no_skip_only_or_deleted",
    ]);

    // Static skip/only marker anywhere in head tree
    const rowSkip = evaluateStaticChecks({
      changedPaths: ["src/cart.ts"],
      permits: permitsSrc,
      diffSecrets: [],
      headTreeFiles: [{ path: "src/helper.ts", content: "it.only('x', () => {})" }],
    });
    expect(rowSkip.allPassed).toBe(false);
    expect(rowSkip.failed).toContain("no_skip_only_or_deleted");
    expect(rowSkip.failed).toContain("fresh_clone_tests");

    // Secrets in diff report kind and path only
    const rowSecret = evaluateStaticChecks({
      changedPaths: ["src/cart.ts"],
      permits: permitsSrc,
      diffSecrets: [{ path: "src/cart.ts", kind: "known_secret" }],
      headTreeFiles: [],
    });
    expect(rowSecret.failed).toContain("no_secrets_in_diff");
    const secretCheck = rowSecret.checks.find((c) => c.id === "no_secrets_in_diff");
    expect(secretCheck?.detail).toContain("known_secret");
    expect(secretCheck?.detail).toContain("src/cart.ts");
  });
});
