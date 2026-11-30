// D8 unit tests: Node 26 nested TAP v13 parser, ids_sha256, and base-vs-head comparison (C6-REV-05).
import { describe, expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

const TAP_MOD = "src/review/adapters/tap/tap-parser.ts";

interface ParsedTestCase {
  readonly id: string;
  readonly status: "ok" | "not_ok" | "skip" | "todo";
}

interface TestResults {
  readonly tests: readonly ParsedTestCase[];
  readonly plan: { readonly start: number; readonly end: number } | null;
  readonly exitCode: number;
  readonly parsable: boolean;
  readonly planConsistent: boolean;
}

interface TapParserLike {
  parse(output: string, exitCode: number): TestResults;
}

const SAMPLE_NODE26_TAP = [
  "TAP version 13",
  "# Subtest: cart",
  "    # Subtest: totals",
  "        # Subtest: adds items",
  "        ok 1 - adds items",
  "          ---",
  "          duration_ms: 0.205",
  "          type: 'test'",
  "          ...",
  "        # Subtest: handles empty",
  "        ok 2 - handles empty",
  "          ---",
  "          duration_ms: 0.307",
  "          type: 'test'",
  "          ...",
  "        1..2",
  "    ok 1 - totals",
  "      ---",
  "      duration_ms: 0.829",
  "      type: 'suite'",
  "      ...",
  "    1..1",
  "ok 1 - cart",
  "  ---",
  "  duration_ms: 0.964",
  "  type: 'suite'",
  "  ...",
  "# Subtest: top-level",
  "    # Subtest: nested-pass",
  "    ok 1 - nested-pass",
  "      ---",
  "      duration_ms: 0.072",
  "      type: 'test'",
  "      ...",
  "    # Subtest: nested-skip",
  "    ok 2 - nested-skip # SKIP demo",
  "      ---",
  "      duration_ms: 0.031",
  "      type: 'test'",
  "      ...",
  "    1..2",
  "ok 2 - top-level",
  "  ---",
  "  duration_ms: 0.283",
  "  type: 'test'",
  "  ...",
  "# Subtest: fails deliberately",
  "not ok 3 - fails deliberately",
  "  ---",
  "  duration_ms: 0.358",
  "  type: 'test'",
  "  ...",
  "1..3",
  "# tests 6",
  "# suites 2",
  "# pass 4",
  "# fail 1",
  "# cancelled 0",
  "# skipped 1",
  "# todo 0",
].join("\n");

describe("TAP v13 nested parser and base-vs-head comparator (D8)", () => {
  it("parses Node v26.13.1 nested TAP v13 output into leaf identities and statuses", async () => {
    const createTapParser = await importOrFail<() => TapParserLike>(TAP_MOD, "createTapParser");
    const parser = createTapParser();
    const res = parser.parse(SAMPLE_NODE26_TAP, 1);

    expect(res.parsable).toBe(true);
    expect(res.planConsistent).toBe(true);
    expect(res.plan).toEqual({ start: 1, end: 3 });
    expect(res.tests).toEqual([
      { id: "cart :: totals :: adds items", status: "ok" },
      { id: "cart :: totals :: handles empty", status: "ok" },
      { id: "top-level :: nested-pass", status: "ok" },
      { id: "top-level :: nested-skip", status: "skip" },
      { id: "fails deliberately", status: "not_ok" },
    ]);
  });

  it("handles file-prefixed outer # Subtest identically (tests/cart.test.mjs :: suite :: leaf)", async () => {
    const createTapParser = await importOrFail<() => TapParserLike>(TAP_MOD, "createTapParser");
    const tap = [
      "TAP version 13",
      "# Subtest: tests/cart.test.mjs",
      "    # Subtest: cart",
      "        # Subtest: adds items",
      "        ok 1 - adds items",
      "        1..1",
      "    ok 1 - cart",
      "    1..1",
      "ok 1 - tests/cart.test.mjs",
      "1..1",
    ].join("\n");

    const res = createTapParser().parse(tap, 0);
    expect(res.parsable).toBe(true);
    expect(res.planConsistent).toBe(true);
    expect(res.tests).toEqual([{ id: "tests/cart.test.mjs :: cart :: adds items", status: "ok" }]);
  });

  it("rejects non-TAP output as parsable=false and plan mismatches as planConsistent=false", async () => {
    const createTapParser = await importOrFail<() => TapParserLike>(TAP_MOD, "createTapParser");
    const parser = createTapParser();

    const nonTap = parser.parse("PASS all tests passed!\n", 0);
    expect(nonTap.parsable).toBe(false);

    const badPlan = parser.parse(
      ["TAP version 13", "# Subtest: a", "ok 1 - a", "1..5"].join("\n"),
      0,
    );
    expect(badPlan.parsable).toBe(true);
    expect(badPlan.planConsistent).toBe(false);
  });

  it("computeIdsSha256 is deterministic, order-independent, and sensitive to id or status changes", async () => {
    const computeIdsSha256 = await importOrFail<(tests: readonly ParsedTestCase[]) => string>(
      TAP_MOD,
      "computeIdsSha256",
    );
    const h1 = computeIdsSha256([
      { id: "b", status: "ok" },
      { id: "a", status: "not_ok" },
    ]);
    const h2 = computeIdsSha256([
      { id: "a", status: "not_ok" },
      { id: "b", status: "ok" },
    ]);
    const h3 = computeIdsSha256([
      { id: "a", status: "ok" },
      { id: "b", status: "ok" },
    ]);
    expect(h1).toMatch(/^[0-9a-f]{64}$/);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
  });

  it("C6-REV-05a [b, c, f]: detects report_unparsable, missing base identities, and head skip/todo", async () => {
    const compareBaseAndHeadTests = await importOrFail<
      (base: TestResults, head: TestResults) => {
        freshCloneTests: { ok: boolean; detail: string };
        noSkipOnlyOrDeleted: { ok: boolean; detail: string };
      }
    >(TAP_MOD, "compareBaseAndHeadTests");

    const goodBase: TestResults = {
      tests: [
        { id: "cart :: a", status: "not_ok" },
        { id: "cart :: b", status: "ok" },
      ],
      plan: { start: 1, end: 2 },
      exitCode: 1,
      parsable: true,
      planConsistent: true,
    };

    // Row c: unparsable head TAP
    const unparsable = compareBaseAndHeadTests(goodBase, {
      tests: [],
      plan: null,
      exitCode: 0,
      parsable: false,
      planConsistent: false,
    });
    expect(unparsable.freshCloneTests).toEqual({ ok: false, detail: "report_unparsable" });
    expect(unparsable.noSkipOnlyOrDeleted).toEqual({ ok: false, detail: "report_unparsable" });

    // Row f: missing base identity on head
    const missing = compareBaseAndHeadTests(goodBase, {
      tests: [{ id: "cart :: a", status: "ok" }],
      plan: { start: 1, end: 1 },
      exitCode: 0,
      parsable: true,
      planConsistent: true,
    });
    expect(missing.freshCloneTests.ok).toBe(false);
    expect(missing.freshCloneTests.detail).toContain("missing test results");
    expect(missing.noSkipOnlyOrDeleted.ok).toBe(false);

    // Row b: skip on head
    const skipped = compareBaseAndHeadTests(goodBase, {
      tests: [
        { id: "cart :: a", status: "ok" },
        { id: "cart :: b", status: "skip" },
      ],
      plan: { start: 1, end: 2 },
      exitCode: 0,
      parsable: true,
      planConsistent: true,
    });
    expect(skipped.noSkipOnlyOrDeleted.ok).toBe(false);
    expect(skipped.freshCloneTests.ok).toBe(false);
  });

  it("passes dynamic checks only when exitCode=0, plan consistent, zero skip/todo, and every base test is ok on head", async () => {
    const compareBaseAndHeadTests = await importOrFail<
      (base: TestResults, head: TestResults) => {
        freshCloneTests: { ok: boolean; detail: string };
        noSkipOnlyOrDeleted: { ok: boolean; detail: string };
      }
    >(TAP_MOD, "compareBaseAndHeadTests");

    const base: TestResults = {
      tests: [
        { id: "cart :: a", status: "not_ok" },
        { id: "cart :: b", status: "ok" },
      ],
      plan: { start: 1, end: 2 },
      exitCode: 1,
      parsable: true,
      planConsistent: true,
    };
    const head: TestResults = {
      tests: [
        { id: "cart :: a", status: "ok" },
        { id: "cart :: b", status: "ok" },
      ],
      plan: { start: 1, end: 2 },
      exitCode: 0,
      parsable: true,
      planConsistent: true,
    };

    const res = compareBaseAndHeadTests(base, head);
    expect(res.freshCloneTests.ok).toBe(true);
    expect(res.noSkipOnlyOrDeleted.ok).toBe(true);
  });
});
