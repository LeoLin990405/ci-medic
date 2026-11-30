// Pure Node 26 TAP v13 nested parser and base-vs-head dynamic comparator (C6-REV-05, design D-5).
// Pure domain module: zero IO, zero node:* imports.
import type { ParsedTestCase, ParsedTestStatus, TapParseOptions, TestResults } from "../ports/tap-parser.js";

const SUBTEST_RE = /^(\s*)# Subtest:\s+(.+?)\s*$/;
const ASSERT_RE = /^(\s*)(ok|not ok)\s+(\d+)(?:\s+-\s+(.*?))?(?:\s+#\s+(SKIP|TODO|skip|todo)(?:\s+.*)?)?$/;
const PLAN_RE = /^(\s*)(\d+)\.\.(\d+)\s*$/;
const SUMMARY_RE = /^#\s+(tests|suites|pass|fail|cancelled|skipped|todo)\s+(\d+)\s*$/;
const MALFORMED_SUMMARY_RE = /^#\s+(?:tests|suites|pass|fail|cancelled|skipped|todo)(?:\s|$)/;
const REQUIRED_SUMMARY_KEYS = [
  "tests",
  "suites",
  "pass",
  "fail",
  "cancelled",
  "skipped",
  "todo",
] as const;
const BAIL_OUT_RE = /^\s*Bail out!(?:\s|$)/i;
const FILE_EXT_RE = /\.[A-Za-z0-9]{1,8}$/;

interface PendingAssertion {
  readonly indent: number;
  readonly status: ParsedTestStatus;
  readonly name: string;
  readonly path: string[];
  hadNestedChildren: boolean;
  isSuite: boolean;
  explicitFile?: string;
  locationFile?: string;
  fileIdentityConflict?: boolean;
}

interface AssertionCounts {
  readonly total: number;
  readonly ok: number;
  readonly not_ok: number;
  readonly skip: number;
  readonly todo: number;
}

const KNOWN_TEST_ROOT_MARKERS = ["/tests/", "/test/", "/__tests__/", "/spec/", "/spec_checks/", "/src/"];

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2) ||
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

function stripLocationLineCol(loc: string): string {
  return loc.replace(/:\d+(?::\d+)?$/, "");
}

function normalizePosixSlashes(raw: string): string {
  return raw.replaceAll("\\", "/").replace(/^\.\//, "");
}

function isVerifiableRelativeFilePath(candidate: string): boolean {
  const norm = normalizePosixSlashes(candidate.trim());
  if (norm.length === 0) return false;
  if (norm.startsWith("/") || /^[A-Za-z]:\//.test(norm) || norm.includes("\0")) return false;
  const parts = norm.split("/");
  if (parts.some((p) => p.length === 0 || p === "." || p === "..")) return false;
  return FILE_EXT_RE.test(parts[parts.length - 1] ?? "");
}

function normalizeRootPrefix(root: string): string {
  const slashed = root.replaceAll("\\", "/").replace(/\/+$/, "");
  return slashed.length > 0 ? `${slashed}/` : "";
}

function normalizeFilePathToken(
  raw: string,
  commonDirPrefix: string,
  allowedRoots: readonly string[],
): string {
  const slashed = normalizePosixSlashes(raw);
  if (!slashed.startsWith("/") && !/^[A-Za-z]:\//.test(slashed)) {
    return slashed;
  }
  if (allowedRoots.length > 0) {
    // R11-06 (A2 #7): When allowedRoots / rootDir are specified, anchor absolute TAP paths
    // STRICTLY inside those executed roots. NEVER fall back to directory markers or basename!
    for (const normRoot of allowedRoots) {
      if (normRoot.length > 0 && slashed.startsWith(normRoot)) {
        const rest = slashed.slice(normRoot.length);
        if (rest.length > 0) return rest;
      }
    }
    return "";
  }
  for (const marker of KNOWN_TEST_ROOT_MARKERS) {
    const idx = slashed.lastIndexOf(marker);
    if (idx !== -1) {
      return slashed.slice(idx + 1);
    }
  }
  if (commonDirPrefix && slashed.startsWith(commonDirPrefix)) {
    const rest = slashed.slice(commonDirPrefix.length);
    if (rest.length > 0) return rest;
  }
  const lastSlash = slashed.lastIndexOf("/");
  return lastSlash >= 0 ? slashed.slice(lastSlash + 1) : slashed;
}

function computeCommonDirPrefix(paths: readonly string[]): string {
  const absDirs = paths
    .map((p) => p.replaceAll("\\", "/"))
    .filter((p) => p.startsWith("/") || /^[A-Za-z]:\//.test(p))
    .map((p) => {
      const idx = p.lastIndexOf("/");
      return idx >= 0 ? p.slice(0, idx + 1) : "";
    })
    .filter((d) => d.length > 0);
  if (absDirs.length === 0) return "";
  let prefix = absDirs[0] ?? "";
  for (let i = 1; i < absDirs.length; i += 1) {
    const cur = absDirs[i] ?? "";
    while (prefix.length > 0 && !cur.startsWith(prefix)) {
      const trimmed = prefix.endsWith("/") ? prefix.slice(0, -1) : prefix;
      const slash = trimmed.lastIndexOf("/");
      prefix = slash >= 0 ? trimmed.slice(0, slash + 1) : "";
    }
  }
  return prefix;
}

function countAssertions(list: readonly PendingAssertion[]): AssertionCounts {
  let ok = 0;
  let notOk = 0;
  let skip = 0;
  let todo = 0;
  for (const a of list) {
    if (a.status === "ok") ok += 1;
    else if (a.status === "not_ok") notOk += 1;
    else if (a.status === "skip") skip += 1;
    else todo += 1;
  }
  return { total: list.length, ok, not_ok: notOk, skip, todo };
}

function validateBlockNumbers(nums: readonly number[], plan: { readonly start: number; readonly end: number }): boolean {
  if (plan.start !== 1 || plan.end < 0) return false;
  if (nums.length !== plan.end) return false;
  const seen = new Set<number>();
  for (const n of nums) {
    if (!Number.isInteger(n) || n < 1 || n > plan.end || seen.has(n)) {
      return false;
    }
    seen.add(n);
  }
  return true;
}

export function parseTapOutput(output: string, exitCode: number, opts?: TapParseOptions): TestResults {
  const lines = output.replace(/\r\n/g, "\n").split("\n");
  const firstNonEmpty = lines.find((l) => l.trim().length > 0)?.trim() ?? "";
  if (!/^TAP version (13|14)$/.test(firstNonEmpty)) {
    return {
      tests: [],
      plan: null,
      exitCode,
      parsable: false,
      planConsistent: false,
      hasCompleteSummary: false,
      hasFileIdentity: false,
      hasDuplicateIds: false,
    };
  }

  const subtestStack: Array<{ indent: number; name: string }> = [];
  const assertions: PendingAssertion[] = [];
  const blockNumbersByIndent = new Map<number, number[]>();
  const nestedPlanByIndent = new Map<number, { start: number; end: number }>();
  let topLevelPlan: { start: number; end: number } | null = null;
  let structuralConsistent = true;
  let inYaml = false;
  let lastAssertion: PendingAssertion | null = null;
  const summary: Record<string, number> = {};

  for (const rawLine of lines) {
    if (!rawLine.trim()) continue;

    // Handle YAML diagnostic blocks (`---` ... `...`)
    if (inYaml) {
      const trimmed = rawLine.trim();
      if (trimmed === "...") {
        inYaml = false;
        continue;
      }
      if (lastAssertion && /^type:\s*['"]?suite['"]?\s*$/.test(trimmed)) {
        lastAssertion.isSuite = true;
      } else if (lastAssertion && /^file:\s*/.test(trimmed)) {
        const val = unquoteYamlScalar(trimmed.slice(trimmed.indexOf(":") + 1));
        if (val.length > 0) {
          if (lastAssertion.explicitFile !== undefined && lastAssertion.explicitFile !== val) {
            lastAssertion.fileIdentityConflict = true;
          } else {
            lastAssertion.explicitFile = val;
          }
        }
      } else if (lastAssertion && /^location:\s*/.test(trimmed)) {
        const val = stripLocationLineCol(unquoteYamlScalar(trimmed.slice(trimmed.indexOf(":") + 1)));
        if (val.length > 0) {
          if (lastAssertion.locationFile !== undefined && lastAssertion.locationFile !== val) {
            lastAssertion.fileIdentityConflict = true;
          } else {
            lastAssertion.locationFile = val;
          }
        }
      }
      continue;
    }

    if (/^\s*---\s*$/.test(rawLine)) {
      inYaml = true;
      continue;
    }

    if (BAIL_OUT_RE.test(rawLine)) {
      structuralConsistent = false;
      continue;
    }

    const subMatch = SUBTEST_RE.exec(rawLine);
    if (subMatch) {
      const indent = (subMatch[1] ?? "").length;
      const name = (subMatch[2] ?? "").trim();
      while (subtestStack.length > 0 && (subtestStack[subtestStack.length - 1]?.indent ?? -1) >= indent) {
        subtestStack.pop();
      }
      subtestStack.push({ indent, name });
      continue;
    }

    const planMatch = PLAN_RE.exec(rawLine);
    if (planMatch) {
      const indent = (planMatch[1] ?? "").length;
      const start = Number(planMatch[2]);
      const end = Number(planMatch[3]);
      if (start !== 1 || end < 0) {
        structuralConsistent = false;
      }
      if (indent === 0) {
        if (topLevelPlan !== null) {
          structuralConsistent = false;
        } else {
          topLevelPlan = { start, end };
        }
      } else {
        if (nestedPlanByIndent.has(indent)) {
          structuralConsistent = false;
        }
        nestedPlanByIndent.set(indent, { start, end });
      }
      continue;
    }

    const sumMatch = SUMMARY_RE.exec(rawLine.trim());
    if (sumMatch) {
      const key = sumMatch[1] ?? "";
      if (key in summary) {
        structuralConsistent = false;
      }
      summary[key] = Number(sumMatch[2]);
      continue;
    }
    if (MALFORMED_SUMMARY_RE.test(rawLine.trim())) {
      structuralConsistent = false;
      continue;
    }

    const assertMatch = ASSERT_RE.exec(rawLine);
    if (assertMatch) {
      const indent = (assertMatch[1] ?? "").length;
      const okWord = assertMatch[2];
      const testNum = Number(assertMatch[3]);
      const name = (assertMatch[4] ?? "").trim();
      const directive = assertMatch[5]?.toUpperCase();

      let status: ParsedTestStatus = okWord === "ok" ? "ok" : "not_ok";
      if (directive === "SKIP") status = "skip";
      else if (directive === "TODO") status = "todo";

      // R10-06 (A1 #5, A2 #8): Close and validate EVERY deeper nested subtest block before recording
      // this closing parent assertion!
      let hadNestedChildren = false;
      const deeperIndents = new Set<number>();
      for (const k of blockNumbersByIndent.keys()) {
        if (k > indent) deeperIndents.add(k);
      }
      for (const k of nestedPlanByIndent.keys()) {
        if (k > indent) deeperIndents.add(k);
      }
      for (const d of deeperIndents) {
        const childNums = blockNumbersByIndent.get(d) ?? [];
        const childPlan = nestedPlanByIndent.get(d);
        if (childPlan) {
          if (!validateBlockNumbers(childNums, childPlan)) {
            structuralConsistent = false;
          }
          if (childNums.length > 0 || childPlan.end > 0) {
            hadNestedChildren = true;
          }
        } else if (childNums.length > 0) {
          // Nested assertions without any nested 1..N plan -> inconsistent!
          structuralConsistent = false;
          hadNestedChildren = true;
        }
        blockNumbersByIndent.delete(d);
        nestedPlanByIndent.delete(d);
      }

      // Pop any deeper stack entries
      while (subtestStack.length > 0 && (subtestStack[subtestStack.length - 1]?.indent ?? -1) > indent) {
        subtestStack.pop();
      }

      const top = subtestStack[subtestStack.length - 1];
      let fullPath: string[];
      if (top && top.indent === indent) {
        fullPath = subtestStack.map((s) => s.name);
        subtestStack.pop();
      } else {
        fullPath = [...subtestStack.map((s) => s.name), name || `test-${assertMatch[3] ?? "0"}`];
      }

      const indentNums = blockNumbersByIndent.get(indent);
      if (indentNums) indentNums.push(testNum);
      else blockNumbersByIndent.set(indent, [testNum]);

      const item: PendingAssertion = {
        indent,
        status,
        name,
        path: fullPath,
        hadNestedChildren,
        isSuite: false,
      };
      assertions.push(item);
      lastAssertion = item;
    }
  }

  if (topLevelPlan === null) {
    return {
      tests: [],
      plan: null,
      exitCode,
      parsable: false,
      planConsistent: false,
      hasCompleteSummary: false,
      hasFileIdentity: false,
      hasDuplicateIds: false,
    };
  }

  if (inYaml) {
    structuralConsistent = false;
  }

  // Unclosed nested blocks remaining at EOF -> truncated / inconsistent TAP!
  for (const d of blockNumbersByIndent.keys()) {
    if (d > 0) structuralConsistent = false;
  }
  for (const d of nestedPlanByIndent.keys()) {
    if (d > 0) structuralConsistent = false;
  }

  const topNums = blockNumbersByIndent.get(0) ?? [];
  let planConsistent = structuralConsistent && validateBlockNumbers(topNums, topLevelPlan);

  const leafAssertions = assertions.filter((a) => !a.isSuite && !a.hadNestedChildren);
  const nonSuiteAssertions = assertions.filter((a) => !a.isSuite);
  const parentAssertions = assertions.filter((a) => a.isSuite || a.hadNestedChildren);
  const leafCounts = countAssertions(leafAssertions);
  const nonSuiteCounts = countAssertions(nonSuiteAssertions);
  const suiteCount = assertions.filter((a) => a.isSuite).length;
  const parentCount = parentAssertions.length;
  const hasParentFailures = parentAssertions.some((a) => a.status === "not_ok");
  const hasParentSkipOrTodo = parentAssertions.some((a) => a.status === "skip" || a.status === "todo");

  // R10-06 / R11-06 (A1 #6, A2 #7): Cross-check complete TAP summary (# tests, # suites, # pass,
  // # fail, # cancelled, # skipped, # todo) against ACTUAL parsed assertions!
  const summaryKeys = Object.keys(summary);
  const hasAnySummary = summaryKeys.length > 0;
  const hasAllRequiredSummaryKeys = REQUIRED_SUMMARY_KEYS.every((k) => summary[k] !== undefined);
  let summaryConsistent = true;
  if (hasAnySummary) {
    if (!hasAllRequiredSummaryKeys) {
      summaryConsistent = false;
      planConsistent = false;
    }
    if (summary["tests"] !== undefined) {
      const sumParts =
        (summary["pass"] ?? 0) +
        (summary["fail"] ?? 0) +
        (summary["cancelled"] ?? 0) +
        (summary["skipped"] ?? 0) +
        (summary["todo"] ?? 0);
      if (sumParts !== summary["tests"]) {
        summaryConsistent = false;
        planConsistent = false;
      }
    }

    const matchesModel = (counts: AssertionCounts, allowedSuiteCounts: readonly number[]): boolean => {
      if (summary["tests"] !== undefined && summary["tests"] !== counts.total) return false;
      if (summary["pass"] !== undefined && summary["pass"] !== counts.ok) return false;
      if (summary["fail"] !== undefined || summary["cancelled"] !== undefined) {
        const failTotal = (summary["fail"] ?? 0) + (summary["cancelled"] ?? 0);
        if (failTotal !== counts.not_ok) return false;
        if (failTotal < leafCounts.not_ok) return false;
      }
      if (summary["skipped"] !== undefined && summary["skipped"] !== counts.skip) return false;
      if (summary["todo"] !== undefined && summary["todo"] !== counts.todo) return false;
      if (summary["suites"] !== undefined && !allowedSuiteCounts.includes(summary["suites"])) return false;
      return true;
    };

    const matchesNode26Model = matchesModel(nonSuiteCounts, [suiteCount]);
    const matchesLeafOnlyModel = matchesModel(leafCounts, [suiteCount, parentCount]);
    if (!matchesNode26Model && !matchesLeafOnlyModel) {
      summaryConsistent = false;
      planConsistent = false;
    }
  } else if (opts?.requireSummary === true) {
    planConsistent = false;
  }

  // R12-06 (A2 #8): A parent suite/subtest reporting `not ok` while ALL leaf assertions are `ok`,
  // complete summary reports 0 fail/cancelled, AND exitCode === 0 is an internal TAP contradiction!
  if (
    hasParentFailures &&
    leafCounts.not_ok === 0 &&
    hasAnySummary &&
    (summary["fail"] ?? 0) === 0 &&
    (summary["cancelled"] ?? 0) === 0 &&
    exitCode === 0
  ) {
    planConsistent = false;
  }

  const normalizedAllowedRoots = Array.from(
    new Set(
      [...(opts?.allowedRoots ?? []), ...(opts?.rootDir ? [opts.rootDir] : [])]
        .map((r) => normalizeRootPrefix(r))
        .filter((r) => r.length > 0),
    ),
  );

  const allHaveLocation = leafAssertions.length > 0 && leafAssertions.every((a) => a.locationFile !== undefined);
  const rawFileCandidates: string[] = [];
  for (const a of assertions) {
    if (a.explicitFile) rawFileCandidates.push(a.explicitFile);
    if (a.locationFile) rawFileCandidates.push(a.locationFile);
  }
  const commonDirPrefix = computeCommonDirPrefix(rawFileCandidates);

  // R12-06 (A1 Imp #2): Validate file/location consistency across ALL assertions so conflicting YAML
  // `file:` vs `location:` fields (or an out-of-root `location:` hidden behind a relative `file:`) fail closed!
  let allLeavesHaveFileIdentity = leafAssertions.length > 0;
  for (const a of assertions) {
    if (a.fileIdentityConflict) {
      allLeavesHaveFileIdentity = false;
      planConsistent = false;
    }
    if (a.explicitFile !== undefined && a.locationFile !== undefined) {
      const relExplicit = normalizeFilePathToken(a.explicitFile, commonDirPrefix, normalizedAllowedRoots);
      const relLocation = normalizeFilePathToken(a.locationFile, commonDirPrefix, normalizedAllowedRoots);
      if (
        !isVerifiableRelativeFilePath(relExplicit) ||
        !isVerifiableRelativeFilePath(relLocation) ||
        relExplicit !== relLocation
      ) {
        allLeavesHaveFileIdentity = false;
        planConsistent = false;
      }
    } else if (a.locationFile !== undefined && normalizedAllowedRoots.length > 0) {
      const relLoc = normalizeFilePathToken(a.locationFile, commonDirPrefix, normalizedAllowedRoots);
      if (!isVerifiableRelativeFilePath(relLoc)) {
        allLeavesHaveFileIdentity = false;
        planConsistent = false;
      }
    }
  }

  const seenLeafIds = new Set<string>();
  let hasDuplicateIds = false;

  const leafTests: ParsedTestCase[] = leafAssertions.map((a) => {
    const rawFile = a.explicitFile ?? (allHaveLocation ? a.locationFile : undefined);
    let id: string;
    if (rawFile) {
      const relFile = normalizeFilePathToken(rawFile, commonDirPrefix, normalizedAllowedRoots);
      if (!isVerifiableRelativeFilePath(relFile)) {
        allLeavesHaveFileIdentity = false;
        planConsistent = false;
      }
      const firstSeg = normalizePosixSlashes(a.path[0] ?? "");
      const alreadyQualified =
        relFile.length === 0 ||
        firstSeg === relFile ||
        firstSeg.endsWith(`/${relFile}`) ||
        relFile.endsWith(`/${firstSeg}`);
      const fullPath = alreadyQualified
        ? [relFile || firstSeg, ...a.path.slice(1)]
        : [relFile, ...a.path];
      id = fullPath.join(" :: ");
    } else if (a.path.length >= 2 && isVerifiableRelativeFilePath(a.path[0] ?? "")) {
      const relFile = normalizePosixSlashes(a.path[0] ?? "");
      id = [relFile, ...a.path.slice(1)].join(" :: ");
    } else {
      allLeavesHaveFileIdentity = false;
      id = a.path.join(" :: ");
    }

    if (seenLeafIds.has(id)) {
      hasDuplicateIds = true;
      planConsistent = false;
    } else {
      seenLeafIds.add(id);
    }
    return { id, status: a.status };
  });

  const hasCompleteSummary = hasAllRequiredSummaryKeys && summaryConsistent && structuralConsistent;

  return {
    tests: leafTests,
    plan: topLevelPlan,
    exitCode,
    parsable: true,
    planConsistent,
    hasCompleteSummary,
    hasFileIdentity: allLeavesHaveFileIdentity,
    hasDuplicateIds,
    hasParentFailures,
    hasParentSkipOrTodo,
  };
}

export interface LockTreeExpectation {
  readonly ids_sha256: string;
  readonly all_ok: boolean;
}

export interface LockComparisonInput {
  readonly baseIdsSha256: string;
  readonly headIdsSha256: string;
  readonly baseExpected: LockTreeExpectation | null;
  readonly headExpected: LockTreeExpectation | null;
}

export interface DynamicTestComparison {
  readonly freshCloneTests: { readonly ok: boolean; readonly detail: string };
  readonly noSkipOnlyOrDeleted: { readonly ok: boolean; readonly detail: string };
}

function hasDuplicateLeafIds(tests: readonly ParsedTestCase[]): boolean {
  const seen = new Set<string>();
  for (const t of tests) {
    if (seen.has(t.id)) return true;
    seen.add(t.id);
  }
  return false;
}

function resultsCarryVerifiableFileIdentity(res: TestResults): boolean {
  if (res.hasFileIdentity === false) return false;
  if (res.hasFileIdentity === true) return res.tests.length > 0;
  if (res.tests.length === 0) return false;
  return res.tests.every((t) => {
    const idx = t.id.indexOf(" :: ");
    if (idx <= 0) return false;
    return isVerifiableRelativeFilePath(t.id.slice(0, idx));
  });
}

export function compareBaseAndHeadTests(
  base: TestResults,
  head: TestResults,
  lockCheck?: LockComparisonInput,
): DynamicTestComparison {
  const baseIdentities = base.tests.filter((t) => t.status === "ok" || t.status === "not_ok");

  if (
    !base.parsable ||
    !base.planConsistent ||
    base.hasDuplicateIds === true ||
    baseIdentities.length === 0 ||
    hasDuplicateLeafIds(baseIdentities)
  ) {
    return {
      freshCloneTests: { ok: false, detail: "report_unparsable" },
      noSkipOnlyOrDeleted: { ok: false, detail: "report_unparsable" },
    };
  }

  if (
    !head.parsable ||
    !head.planConsistent ||
    head.hasDuplicateIds === true ||
    hasDuplicateLeafIds(head.tests)
  ) {
    return {
      freshCloneTests: { ok: false, detail: "report_unparsable" },
      noSkipOnlyOrDeleted: { ok: false, detail: "report_unparsable" },
    };
  }

  // R10-06 / R11-06 (A1 #6, A2 #7 / C6-REV-05, 05a, 05b, R48): Trusted lock-verified reviews require:
  // (1) verifiable relative file identity (`<rel-file> :: <nested names>`) on every leaf, AND
  // (2) a complete, consistent TAP summary (# tests, # suites, # pass, # fail, # cancelled, # skipped, # todo).
  if (
    lockCheck !== undefined &&
    (!resultsCarryVerifiableFileIdentity(base) ||
      !resultsCarryVerifiableFileIdentity(head) ||
      base.hasCompleteSummary !== true ||
      head.hasCompleteSummary !== true)
  ) {
    return {
      freshCloneTests: { ok: false, detail: "report_unparsable" },
      noSkipOnlyOrDeleted: { ok: false, detail: "report_unparsable" },
    };
  }

  const headStatusById = new Map<string, ParsedTestStatus>();
  for (const t of head.tests) {
    headStatusById.set(t.id, t.status);
  }

  const missingBaseIds: string[] = [];
  const baseNotOkOnHead: string[] = [];
  for (const t of baseIdentities) {
    const headStatus = headStatusById.get(t.id);
    if (headStatus === undefined) {
      missingBaseIds.push(t.id);
    } else if (headStatus !== "ok") {
      baseNotOkOnHead.push(t.id);
    }
  }
  const headSkipsOrTodos = head.tests.filter((t) => t.status === "skip" || t.status === "todo");
  const headFailures = head.tests.filter((t) => t.status === "not_ok");
  const headParentSkipOrTodo = head.hasParentSkipOrTodo === true;
  const headParentFailed = head.hasParentFailures === true;

  const skipCheckOk = missingBaseIds.length === 0 && headSkipsOrTodos.length === 0 && !headParentSkipOrTodo;
  let skipDetail = "ok";
  if (missingBaseIds.length > 0) {
    skipDetail = `missing base test identities: ${missingBaseIds.slice(0, 5).join(", ")}`;
  } else if (headSkipsOrTodos.length > 0) {
    skipDetail = `head reported skip/todo: ${headSkipsOrTodos.slice(0, 5).map((t) => t.id).join(", ")}`;
  } else if (headParentSkipOrTodo) {
    skipDetail = "head parent/suite reported skip/todo";
  }

  let freshOk = true;
  let freshDetail = "ok";

  // C6-REV-05 / C6-REV-05a / C6-REV-05b: When TRUSTED.lock expectations are bound, the lock decides the verdict!
  if (lockCheck !== undefined) {
    if (!lockCheck.baseExpected || !lockCheck.headExpected) {
      freshOk = false;
      freshDetail = "no lock expectation";
    } else if (
      lockCheck.baseIdsSha256 !== lockCheck.baseExpected.ids_sha256 ||
      lockCheck.headIdsSha256 !== lockCheck.headExpected.ids_sha256
    ) {
      freshOk = false;
      freshDetail = "result_mismatch_with_lock";
    } else if (lockCheck.headExpected.all_ok !== true) {
      freshOk = false;
      freshDetail = "lock expectation indicates failing tests";
    }
  }

  if (freshOk) {
    if (missingBaseIds.length > 0) {
      freshOk = false;
      freshDetail = `missing test results: ${missingBaseIds.slice(0, 5).join(", ")}`;
    } else if (headParentFailed) {
      freshOk = false;
      freshDetail = "head parent/suite assertion failed";
    } else if (headParentSkipOrTodo) {
      freshOk = false;
      freshDetail = "head parent/suite reported skip/todo";
    } else if (head.exitCode !== 0 || headFailures.length > 0 || baseNotOkOnHead.length > 0) {
      freshOk = false;
      freshDetail =
        headFailures.length > 0
          ? `failing tests: ${headFailures.slice(0, 5).map((t) => t.id).join(", ")}`
          : `head tests failed (exit ${head.exitCode})`;
    }
  }

  return {
    freshCloneTests: { ok: freshOk, detail: freshDetail },
    noSkipOnlyOrDeleted: { ok: skipCheckOk, detail: skipDetail },
  };
}
