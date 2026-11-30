// C8-FIX-13: scenario:coverage checker and evidence writer.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { writeFileAtomicConfined } from "./safe-path.js";
import type { DirIdentity } from "./safe-path.js";

export interface DeclaredScenario {
  name: string;
  mode: string;
  rows: string[];
  file: string;
}

export interface CoverageOptions {
  specsDir: string;
  reportPath: string;
  writeEvidence?: boolean;
  sha?: string;
  evidenceDir?: string;
}

export interface CoverageResult {
  ok: boolean;
  detTotal: number;
  message: string;
  errors: string[];
  evidencePath?: string;
}

interface RawAssertion {
  title?: unknown;
  fullName?: unknown;
  status?: unknown;
}

interface RawTestFile {
  name?: unknown;
  assertionResults?: unknown;
}

interface RawReport {
  numTotalTests?: unknown;
  numPassedTests?: unknown;
  numFailedTests?: unknown;
  numPendingTests?: unknown;
  numTodoTests?: unknown;
  testResults?: unknown;
}

interface ParsedAssertion {
  file: string;
  title: string;
  fullName: string;
  status: string;
}

function walkMarkdown(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir).sort()) {
    const abs = join(dir, name);
    if (statSync(abs).isDirectory()) walkMarkdown(abs, out);
    else if (name.endsWith(".md")) out.push(abs);
  }
}

function extractExampleRows(bodyLines: readonly string[]): string[] {
  const at = bodyLines.findIndex((line) => line.trim() === "Examples:");
  if (at < 0) return [];
  const rows: string[] = [];
  let seenSeparator = false;
  for (const line of bodyLines.slice(at + 1)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("|")) {
      if (seenSeparator) break;
      continue;
    }
    if (/^\|\s*-+/.test(trimmed)) {
      seenSeparator = true;
      continue;
    }
    if (!seenSeparator) continue;
    const cell = trimmed.split("|")[1] ?? "";
    const id = cell.trim().replace(/^`|`$/g, "");
    if (id.length > 0) rows.push(id);
  }
  return rows;
}

/** Collect every declared `#### Scenario:` block under `specsDir` along with its `MODE:` and `Examples:` rows. */
export function collectC8Scenarios(specsDir: string): DeclaredScenario[] {
  const files: string[] = [];
  walkMarkdown(specsDir, files);
  const scenarios: DeclaredScenario[] = [];
  for (const file of files) {
    const lines = readFileSync(file, "utf8").split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const heading = /^#### Scenario: (.+?)\s*$/.exec(lines[i] ?? "");
      if (!heading) continue;
      const body: string[] = [];
      for (let j = i + 1; j < lines.length; j += 1) {
        const next = lines[j] ?? "";
        if (/^#{1,4} /.test(next) && !next.startsWith("#####")) break;
        body.push(next);
      }
      const modeLine = body.find((line) => /^\s*-\s*MODE:\s*\S+/.test(line));
      const modeMatch = modeLine ? /^\s*-\s*MODE:\s*(\S+)/.exec(modeLine) : null;
      scenarios.push({
        name: heading[1] ?? "",
        mode: modeMatch?.[1] ?? "",
        rows: extractExampleRows(body),
        file,
      });
    }
  }
  return scenarios;
}

/** Expand every `MODE: det` scenario into its expected Vitest test title(s). */
export function expectedDetTitles(scenarios: readonly DeclaredScenario[]): string[] {
  const titles: string[] = [];
  for (const scenario of scenarios) {
    if (scenario.mode !== "det") continue;
    if (scenario.rows.length === 0) {
      titles.push(`Scenario: ${scenario.name}`);
    } else {
      for (const row of scenario.rows) {
        titles.push(`Scenario: ${scenario.name} [${row}]`);
      }
    }
  }
  return titles;
}

function parseReport(rawText: string): { report: RawReport; assertions: ParsedAssertion[] } {
  const report = JSON.parse(rawText) as RawReport;
  const assertions: ParsedAssertion[] = [];
  const files = Array.isArray(report.testResults) ? (report.testResults as RawTestFile[]) : [];
  for (const fileEntry of files) {
    const fileName = typeof fileEntry.name === "string" ? fileEntry.name : "";
    const results = Array.isArray(fileEntry.assertionResults)
      ? (fileEntry.assertionResults as RawAssertion[])
      : [];
    for (const item of results) {
      const title = typeof item.title === "string" ? item.title : "";
      const fullName = typeof item.fullName === "string" ? item.fullName : title;
      const status = typeof item.status === "string" ? item.status : "";
      assertions.push({ file: fileName, title, fullName, status });
    }
  }
  return { report, assertions };
}

function asNonNegInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function isC8ScenarioFile(filePath: string): boolean {
  const normalized = filePath.replaceAll("\\", "/");
  return (
    normalized.includes("/tests/scenario/c8/") ||
    normalized.startsWith("tests/scenario/c8/") ||
    normalized === "c8-scenarios.test.ts"
  );
}


function validateReportCounts(report: RawReport, assertions: readonly ParsedAssertion[]): string | null {
  const numTotal = asNonNegInt(report.numTotalTests);
  const numPassed = asNonNegInt(report.numPassedTests);
  const numFailed = asNonNegInt(report.numFailedTests);
  const numPending = asNonNegInt(report.numPendingTests);
  const numTodo = asNonNegInt(report.numTodoTests);
  if (numTotal === null || numPassed === null || numFailed === null || numPending === null || numTodo === null) {
    return "count mismatch: missing vitest summary counters";
  }
  const sum = numPassed + numFailed + numPending + numTodo;
  if (sum !== numTotal || numTotal !== assertions.length) {
    return `count mismatch: passed+failed+skipped+todo=${sum}, numTotalTests=${numTotal}, collected=${assertions.length}`;
  }
  let actualPassed = 0;
  let actualFailed = 0;
  let actualPending = 0;
  let actualTodo = 0;
  for (const item of assertions) {
    if (item.status === "passed") actualPassed += 1;
    else if (item.status === "failed") actualFailed += 1;
    else if (item.status === "pending" || item.status === "skipped" || item.status === "disabled") actualPending += 1;
    else if (item.status === "todo") actualTodo += 1;
    else return `count mismatch: unrecognized assertion status ${item.status}`;
  }
  if (
    actualPassed !== numPassed ||
    actualFailed !== numFailed ||
    actualPending !== numPending ||
    actualTodo !== numTodo
  ) {
    return (
      `count mismatch: summary=(${numPassed}/${numFailed}/${numPending}/${numTodo}) ` +
      `!= actual=(${actualPassed}/${actualFailed}/${actualPending}/${actualTodo})`
    );
  }
  return null;
}

function indexAssertionsByTitle(
  assertions: readonly ParsedAssertion[],
  detSet: ReadonlySet<string>,
): Map<string, ParsedAssertion[]> {
  const byTitle = new Map<string, ParsedAssertion[]>();
  for (const item of assertions) {
    if (!isC8ScenarioFile(item.file)) continue;
    const keys = item.fullName !== item.title && detSet.has(item.fullName)
      ? [item.title, item.fullName]
      : [item.title];
    for (const key of keys) {
      const list = byTitle.get(key) ?? [];
      list.push(item);
      byTitle.set(key, list);
    }
  }
  return byTitle;
}

/**
 * R44-01 (A1 #1 + A2 #1): Walk EVERY path segment from the filesystem root `"/"` DOWN to `absDir` with
 * `lstatSync(prefix, { bigint: true })` (never following symlinks), rejecting immediately with
 * `/symlink not allowed on evidence output path/i` if ANY segment `isSymbolicLink()`, and rejecting if any
 * already-existing prefix is NOT a directory.
 *
 * Why top-down instead of bottom-up: the previous bottom-up walk stopped at the nearest *existing* ancestor
 * and trusted it as the anchor, never inspecting that ancestor's own parents above it. Because `lstat` only
 * refuses the FINAL segment, when `<repo>/reports/link` was itself an external symlink AND the external
 * target already contained the next segment (e.g. `preexisting/`), `lstat("<repo>/reports/link/preexisting")`
 * resolved through the intermediate symlink in the kernel and returned `{ isSymbolicLink:false,
 * isDirectory:true }` — so the walk returned `{ ok:true }` and the evidence JSON landed outside the working
 * copy. Descending from `/` guarantees the segment under test is ALWAYS the `lstat` final segment.
 *
 * macOS compatibility: on Darwin the system root symlinks `/var`->`/private/var`, `/tmp`->`/private/tmp`,
 * `/etc`->`/private/etc` exist on every host (e.g. `os.tmpdir()` is `/var/folders/...`). We normalize ONLY
 * these exact leading system prefixes to `/private/...` BEFORE splitting segments, then lstat every
 * remaining segment strictly — never silently skipping a user/workspace/fixture symlink.
 *
 * During the walk we record the DEEPEST already-existing, verified real directory `anchorDir` and its
 * `{ dev, ino }` (`anchorIdent`). If no ancestor below `"/"` exists we error cleanly; if `absDir` itself
 * exists as a non-directory we reject cleanly. Every missing segment below `anchorDir` is then created
 * atomically by `writeFileAtomicConfined` via `withAnchoredDirHandle(..., { expectedRootDir: anchorIdent,
 * createMissing:true })` using `O_NOFOLLOW | O_DIRECTORY` dirfd-anchored creation — zero TOCTOU.
 */
function topDownAnchoredWalk(
  absDir: string,
):
  | { ok: true; anchorDir: string; anchorIdent: DirIdentity; walkRoot: string }
  | { ok: false; error: string } {
  const normalized = resolve(absDir);
  // Normalize exact Darwin system root symlinks BEFORE splitting segments.
  // `/var` -> `/private/var`, `/tmp` -> `/private/tmp`, `/etc` -> `/private/etc`.
  const platform = (process as unknown as { platform?: string }).platform ?? "";
  let walkRoot = normalized;
  if (platform === "darwin") {
    if (walkRoot === "/var" || walkRoot.startsWith("/var/")) {
      walkRoot = `/private/var${walkRoot.slice("/var".length)}`;
    } else if (walkRoot === "/tmp" || walkRoot.startsWith("/tmp/")) {
      walkRoot = `/private/tmp${walkRoot.slice("/tmp".length)}`;
    } else if (walkRoot === "/etc" || walkRoot.startsWith("/etc/")) {
      walkRoot = `/private/etc${walkRoot.slice("/etc".length)}`;
    }
  }

  const segments = walkRoot.split("/").filter((seg) => seg.length > 0);
  // `"/"` itself is the trusted real root on every POSIX host.
  type BigDirStat = { isDirectory(): boolean; isSymbolicLink(): boolean; dev: bigint; ino: bigint };
  let prefix = "/";
  let anchorDir = "/";
  let anchorIdent: DirIdentity | null = null;
  let rootSt: BigDirStat | null = null;
  try {
    rootSt = lstatSync("/", { bigint: true }) as unknown as BigDirStat;
  } catch {
    rootSt = null;
  }
  if (rootSt !== null && !rootSt.isSymbolicLink() && rootSt.isDirectory()) {
    anchorIdent = { dev: rootSt.dev, ino: rootSt.ino };
  }

  for (const seg of segments) {
    prefix = prefix === "/" ? `/${seg}` : `${prefix}/${seg}`;
    let st: BigDirStat | null = null;
    try {
      st = lstatSync(prefix, { bigint: true }) as unknown as BigDirStat;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "ENOENT") {
        // Missing segment: every existing prefix above it was already verified non-symlink. The anchor
        // remains the deepest existing verified directory; this segment (and any trailing missing ones)
        // will be created atomically by `writeFileAtomicConfined` below the anchor dirfd.
        continue;
      }
      return { ok: false, error: `evidence output path stat failed: ${prefix}` };
    }
    if (st.isSymbolicLink()) {
      return { ok: false, error: `symlink not allowed on evidence output path: ${prefix}` };
    }
    if (!st.isDirectory()) {
      return { ok: false, error: `not a directory on evidence output path: ${prefix}` };
    }
    // This prefix exists and is a verified real directory: it becomes the new anchor.
    anchorDir = prefix;
    anchorIdent = { dev: st.dev, ino: st.ino };
  }

  if (anchorIdent === null) {
    return { ok: false, error: `evidence output path has no trusted existing anchor: ${normalized}` };
  }
  return { ok: true, anchorDir, anchorIdent, walkRoot };
}

function writeCoverageEvidence(
  sha: string,
  evidenceDir: string,
  detTotal: number,
  rawReportText: string,
): { ok: true; path: string } | { ok: false; error: string } {
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    return { ok: false, error: "invalid sha for --write-evidence" };
  }
  // R42-05 (A1 #5): confine the evidence output root AND the target parent directory with the C8
  // dirfd/symlink-refusal writer (`O_NOFOLLOW` traversal, `(dev, ino)` verification before any temp
  // creation or write/rename). A symlinked `reports` root or `scenario-coverage` parent fails closed
  // BEFORE any temp file or external target write (C8-FIX-13).
  const absDir = resolve(evidenceDir);
  const rootDir = dirname(absDir);
  const leaf = basename(absDir);
  if (leaf.length === 0 || leaf === "." || leaf === "..") {
    return { ok: false, error: `invalid evidence dir for --write-evidence: ${evidenceDir}` };
  }

  // R44-01 (A1 #1 + A2 #1): replace the bottom-up "nearest existing ancestor" walk (which trusted an
  // anchor without inspecting its own parents above it, and which `lstat`-resolved through intermediate
  // symlinks into pre-populated external targets) with a TOP-DOWN per-segment walk from `/`. Every segment
  // down to `absDir` is `lstat`ed as the final path component; any symlink or non-directory prefix is
  // refused BEFORE any directory is created or any evidence file is written. The deepest already-existing,
  // verified real directory becomes the anchor; all missing segments below it are then created atomically
  // by `writeFileAtomicConfined` via `withAnchoredDirHandle(..., { expectedRootDir: anchorIdent,
  // createMissing:true })` — which opens each created/opened segment with `O_NOFOLLOW | O_DIRECTORY` on a
  // pinned dirfd, eliminating the old check-then-`mkdirSync` TOCTOU window.
  //
  // Note on `lstat` vs `O_NOFOLLOW`: `lstatSync(prefix)` is a userspace call that only refuses the FINAL
  // path component as a symlink — the kernel resolves every intermediate segment along `prefix`. That is
  // exactly why we descend from `/` one segment at a time: each tested prefix's FINAL component is the
  // segment we care about. `withAnchoredDirHandle` then re-opens each created/opened segment by name with
  // `O_NOFOLLOW | O_DIRECTORY` on a pinned dirfd, so even a post-walk swap of an existing prefix is caught
  // by the `(dev, ino)` anchor re-verification before the temp file is created.
  const walk = topDownAnchoredWalk(absDir);
  if (!walk.ok) {
    return { ok: false, error: walk.error };
  }

  // Compute the file path relative to the verified anchor. Reject any empty/absolute/escaped result.
  // `walk.walkRoot` is the Darwin-normalized target directory; joining `<sha>.json` to it keeps the
  // anchor-relative path consistent (otherwise `/var/folders/...` would not match the `/private/var/...`
  // anchor that `lstatSync` actually resolved).
  const targetAbs = join(walk.walkRoot, `${sha}.json`);
  const relFilePath = relative(walk.anchorDir, targetAbs);
  if (
    relFilePath.length === 0 ||
    relFilePath.startsWith("/") ||
    relFilePath.split("/").some((seg) => seg === "..")
  ) {
    return { ok: false, error: `evidence output path escapes anchor: ${evidenceDir}` };
  }

  const reportSha256 = createHash("sha256").update(rawReportText).digest("hex");
  const content = `${JSON.stringify(
    {
      sha,
      det_total: detTotal,
      passed_exactly_once: true,
      report_sha256: reportSha256,
    },
    null,
    2,
  )}\n`;
  const written = writeFileAtomicConfined(walk.anchorDir, relFilePath, content, {
    mode: 0o644,
    fsync: true,
    tempPrefix: ".tmp-cov-",
    expectedRootDir: walk.anchorIdent,
  });
  if (!written.ok) {
    return { ok: false, error: written.error };
  }
  return { ok: true, path: written.absPath };
}

/** Verify C8 deterministic scenario coverage against a Vitest JSON report. */
export function checkScenarioCoverage(opts: CoverageOptions): CoverageResult {
  const declared = collectC8Scenarios(opts.specsDir);
  const detTitles = expectedDetTitles(declared);
  const detSet = new Set(detTitles);
  const errors: string[] = [];

  if (detTitles.length === 0) {
    return {
      ok: false,
      detTotal: 0,
      message: `no declared det scenarios found in specsDir: ${opts.specsDir}`,
      errors: [`no declared det scenarios found in specsDir: ${opts.specsDir}`],
    };
  }

  if (!existsSync(opts.reportPath)) {
    return {
      ok: false,
      detTotal: detTitles.length,
      message: `report not found: ${opts.reportPath}`,
      errors: [`report not found: ${opts.reportPath}`],
    };
  }

  const rawText = readFileSync(opts.reportPath, "utf8");
  let parsed: { report: RawReport; assertions: ParsedAssertion[] };
  try {
    parsed = parseReport(rawText);
  } catch {
    return {
      ok: false,
      detTotal: detTitles.length,
      message: "invalid vitest json report",
      errors: ["invalid vitest json report"],
    };
  }

  const countErr = validateReportCounts(parsed.report, parsed.assertions);
  if (countErr !== null) errors.push(countErr);

  const byTitle = indexAssertionsByTitle(parsed.assertions, detSet);
  for (const expectedTitle of detTitles) {
    const bare = expectedTitle.startsWith("Scenario: ") ? expectedTitle.slice("Scenario: ".length) : expectedTitle;
    const matches = byTitle.get(expectedTitle) ?? [];
    if (matches.length === 0) {
      errors.push(`missing: ${bare}`);
    } else if (matches.length > 1) {
      errors.push(`duplicate: ${bare}`);
    } else if (matches[0]?.status !== "passed") {
      errors.push(`not passed: ${bare} (${matches[0]?.status ?? "unknown"})`);
    }
  }

  for (const item of parsed.assertions) {
    if (!isC8ScenarioFile(item.file)) continue;
    if (!detSet.has(item.title) && !detSet.has(item.fullName)) {
      errors.push(`undeclared test: ${item.title}`);
    }
  }

  if (errors.length > 0) {
    return {
      ok: false,
      detTotal: detTitles.length,
      message: errors[0] ?? "scenario coverage failed",
      errors,
    };
  }

  const message = `det scenarios: ${detTitles.length} passed, exactly once`;
  const result: CoverageResult = {
    ok: true,
    detTotal: detTitles.length,
    message,
    errors: [],
  };

  if (opts.writeEvidence) {
    const written = writeCoverageEvidence(
      opts.sha ?? "",
      opts.evidenceDir ?? "reports/scenario-coverage",
      detTitles.length,
      rawText,
    );
    if (!written.ok) {
      return { ok: false, detTotal: detTitles.length, message: written.error, errors: [written.error] };
    }
    result.evidencePath = written.path;
  }

  return result;
}
