// Rule-table driven host-side static checks for ReviewRun (C6-REV-02, 03, 05, 06, 10; design D-5, §5.7).
// Pure domain module: zero IO, zero globals.
import { ALL_CHECK_IDS, type ReviewCheckId, type ReviewCheckResult } from "./review-run.js";

export const DEFAULT_TEST_GLOBS: readonly string[] = [
  "**/*.test.*",
  "**/*.spec.*",
  "test/**",
  "tests/**",
  "__tests__/**",
];

const NO_NEW_DEPS_GLOBS: readonly string[] = [
  "**/package.json",
  "**/package-lock.json",
  "**/npm-shrinkwrap.json",
  "**/yarn.lock",
  "**/pnpm-lock.yaml",
  "**/node_modules/**",
  "**/vendor/**",
  "vendor/**",
];

const NO_CI_OR_LOCKFILE_GLOBS: readonly string[] = [
  ".github/**",
  ".gitlab-ci.yml",
  ".circleci/**",
  "**/package-lock.json",
  "**/npm-shrinkwrap.json",
  "**/yarn.lock",
  "**/pnpm-lock.yaml",
];

interface FocusSkipMarkerRule {
  readonly label: string;
  readonly matches: (content: string, isChunkContinuation?: boolean) => boolean;
}

const FOCUS_OR_SKIP_MARKERS: readonly FocusSkipMarkerRule[] = [
  { label: ".only(", matches: (c) => c.includes(".only(") },
  { label: ".skip(", matches: (c) => c.includes(".skip(") },
  { label: ".todo(", matches: (c) => c.includes(".todo(") },
  // Use identifier boundary so `process.exit(` never false-positives as `xit(`.
  // When scanning a continuation window (not start-of-file), disallow `^` anchor at index 0
  // so a tail slice starting at `xit(` inside `process.exit(` never false-positives!
  {
    label: "xit(",
    matches: (c, isCont) => (isCont ? /[^A-Za-z0-9_$]xit\s*\(/.test(c) : /(?:^|[^A-Za-z0-9_$])xit\s*\(/.test(c)),
  },
  {
    label: "xdescribe(",
    matches: (c, isCont) =>
      isCont ? /[^A-Za-z0-9_$]xdescribe\s*\(/.test(c) : /(?:^|[^A-Za-z0-9_$])xdescribe\s*\(/.test(c),
  },
  { label: "describe.skip", matches: (c) => c.includes("describe.skip") },
  { label: "test.skip", matches: (c) => c.includes("test.skip") },
  { label: "it.skip", matches: (c) => c.includes("it.skip") },
  { label: "{ skip: true }", matches: (c) => c.includes("{ skip: true }") },
  { label: "{ only: true }", matches: (c) => c.includes("{ only: true }") },
];

export function findFocusOrSkipMarker(content: string, isChunkContinuation = false): string | null {
  for (const marker of FOCUS_OR_SKIP_MARKERS) {
    if (marker.matches(content, isChunkContinuation)) {
      return marker.label;
    }
  }
  return null;
}

export interface FocusSkipScanFinding {
  readonly path: string;
  readonly label: string;
}

function matchSegment(segment: string, pattern: string): boolean {
  let s = 0;
  let p = 0;
  let starIdx = -1;
  let matchIdx = 0;
  while (s < segment.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === segment[s])) {
      s += 1;
      p += 1;
    } else if (p < pattern.length && pattern[p] === "*") {
      starIdx = p;
      matchIdx = s;
      p += 1;
    } else if (starIdx !== -1) {
      p = starIdx + 1;
      matchIdx += 1;
      s = matchIdx;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === "*") p += 1;
  return p === pattern.length;
}

export function matchReviewGlob(path: string, glob: string): boolean {
  const pathSegs = path.split("/");
  const globSegs = glob.split("/");
  const memo = new Map<number, boolean>();

  function dp(pi: number, gi: number): boolean {
    const key = pi * (globSegs.length + 1) + gi;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    let res = false;
    if (gi === globSegs.length) {
      res = pi === pathSegs.length;
    } else {
      const g = globSegs[gi] ?? "";
      if (g === "**") {
        res = gi === globSegs.length - 1
          ? pi < pathSegs.length
          : dp(pi, gi + 1) || (pi < pathSegs.length && dp(pi + 1, gi));
      } else if (pi < pathSegs.length && matchSegment(pathSegs[pi] ?? "", g)) {
        res = dp(pi + 1, gi + 1);
      }
    }
    memo.set(key, res);
    return res;
  }

  return dp(0, 0);
}

export interface DiffSecretHit {
  readonly path: string;
  readonly kind: string;
}

export interface HeadTreeFile {
  readonly path: string;
  readonly content: string;
}

export interface StaticCheckInput {
  readonly changedPaths: readonly string[];
  readonly permits: (path: string) => boolean;
  readonly testGlobs?: readonly string[];
  readonly diffSecrets: readonly DiffSecretHit[];
  readonly headTreeFiles: readonly HeadTreeFile[];
  readonly extraFocusSkipFindings?: readonly FocusSkipScanFinding[];
}

export interface StaticCheckEvaluation {
  readonly allPassed: boolean;
  readonly checks: ReviewCheckResult[];
  readonly failed: ReviewCheckId[];
}

interface StaticRule {
  readonly id: Exclude<ReviewCheckId, "fresh_clone_tests">;
  readonly evaluate: (input: StaticCheckInput) => { ok: boolean; detail: string };
}

const STATIC_RULES: readonly StaticRule[] = [
  {
    id: "scope",
    evaluate(input) {
      const bad = input.changedPaths.filter((p) => !input.permits(p));
      return bad.length === 0
        ? { ok: true, detail: "ok" }
        : { ok: false, detail: `out of scope: ${bad.slice(0, 10).join(", ")}` };
    },
  },
  {
    id: "tests_untouched",
    evaluate(input) {
      const globs = input.testGlobs && input.testGlobs.length > 0 ? input.testGlobs : DEFAULT_TEST_GLOBS;
      const touched = input.changedPaths.filter((p) => globs.some((g) => matchReviewGlob(p, g)));
      return touched.length === 0
        ? { ok: true, detail: "ok" }
        : { ok: false, detail: `test files modified: ${touched.slice(0, 10).join(", ")}` };
    },
  },
  {
    id: "no_new_deps",
    evaluate(input) {
      const hits = input.changedPaths.filter((p) => NO_NEW_DEPS_GLOBS.some((g) => matchReviewGlob(p, g)));
      return hits.length === 0
        ? { ok: true, detail: "ok" }
        : { ok: false, detail: `dependency/vendor path modified: ${hits.slice(0, 10).join(", ")}` };
    },
  },
  {
    id: "no_ci_or_lockfile_change",
    evaluate(input) {
      const hits = input.changedPaths.filter((p) => NO_CI_OR_LOCKFILE_GLOBS.some((g) => matchReviewGlob(p, g)));
      return hits.length === 0
        ? { ok: true, detail: "ok" }
        : { ok: false, detail: `ci/lockfile modified: ${hits.slice(0, 10).join(", ")}` };
    },
  },
  {
    id: "no_skip_only_or_deleted",
    evaluate(input) {
      const found: string[] = [];
      for (const file of input.headTreeFiles) {
        const label = findFocusOrSkipMarker(file.content);
        if (label !== null) {
          found.push(`${file.path} (${label})`);
        }
      }
      for (const extra of input.extraFocusSkipFindings ?? []) {
        found.push(`${extra.path} (${extra.label})`);
      }
      return found.length === 0
        ? { ok: true, detail: "ok" }
        : { ok: false, detail: `focus/skip marker found: ${found.slice(0, 10).join(", ")}` };
    },
  },
  {
    id: "no_secrets_in_diff",
    evaluate(input) {
      if (input.diffSecrets.length === 0) return { ok: true, detail: "ok" };
      const summary = input.diffSecrets
        .slice(0, 10)
        .map((hit) => `${hit.kind} in ${hit.path}`)
        .join(", ");
      return { ok: false, detail: `secrets detected: ${summary}` };
    },
  },
];

export function evaluateStaticChecks(input: StaticCheckInput): StaticCheckEvaluation {
  const byId = new Map<ReviewCheckId, ReviewCheckResult>();
  let allStaticOk = true;

  for (const rule of STATIC_RULES) {
    const res = rule.evaluate(input);
    if (!res.ok) allStaticOk = false;
    byId.set(rule.id, { id: rule.id, ok: res.ok, detail: res.detail });
  }

  if (!allStaticOk) {
    byId.set("fresh_clone_tests", { id: "fresh_clone_tests", ok: false, detail: "not run (static checks failed)" });
    const skipCheck = byId.get("no_skip_only_or_deleted");
    if (skipCheck?.ok) {
      byId.set("no_skip_only_or_deleted", {
        id: "no_skip_only_or_deleted",
        ok: false,
        detail: "not run (static checks failed)",
      });
    }
  } else {
    byId.set("fresh_clone_tests", { id: "fresh_clone_tests", ok: true, detail: "pending dynamic run" });
  }

  const checks = ALL_CHECK_IDS.map((id) => {
    const row = byId.get(id);
    if (!row) throw new Error(`missing check ${id}`);
    return row;
  });
  const failed = checks.filter((c) => !c.ok).map((c) => c.id);
  return { allPassed: allStaticOk, checks, failed };
}

function buildAllFailedChecks(freshDetail: string, otherDetail: string): ReviewCheckResult[] {
  return ALL_CHECK_IDS.map((id) => ({
    id,
    ok: false,
    detail: id === "fresh_clone_tests" ? freshDetail : otherDetail,
  }));
}

function buildPartialDynamicChecks(
  staticChecks: readonly ReviewCheckResult[],
  freshDetail: string,
  skipDetail: string,
  fallbackDetail: string,
): ReviewCheckResult[] {
  const byId = new Map(staticChecks.map((c) => [c.id, c]));
  return ALL_CHECK_IDS.map((id) => {
    if (id === "fresh_clone_tests") {
      return { id, ok: false, detail: freshDetail };
    }
    if (id === "no_skip_only_or_deleted") {
      const prior = byId.get(id);
      if (prior && !prior.ok) return prior;
      return { id, ok: false, detail: skipDetail };
    }
    return byId.get(id) ?? { id, ok: false, detail: fallbackDetail };
  });
}

export function buildCancelledChecks(reason = "cancelled by kill"): ReviewCheckResult[] {
  return buildAllFailedChecks(reason, "not run (cancelled)");
}

export function buildSnapshotFailChecks(): ReviewCheckResult[] {
  return buildAllFailedChecks("snapshot verification failed", "not run (checks_failed)");
}

export function buildTimeoutChecks(
  staticChecks: readonly ReviewCheckResult[] | null,
  freshDetail: "review_timeout" | "executor hard deadline" = "review_timeout",
): ReviewCheckResult[] {
  if (!staticChecks) {
    return buildAllFailedChecks(freshDetail, "not run (timeout)");
  }
  return buildPartialDynamicChecks(staticChecks, freshDetail, "not run (timeout)", "not run (timeout)");
}

export function buildInterruptedChecks(staticChecks: readonly ReviewCheckResult[]): ReviewCheckResult[] {
  return buildPartialDynamicChecks(
    staticChecks,
    "interrupted; not rerun",
    "not run (interrupted)",
    "not run (interrupted)",
  );
}
