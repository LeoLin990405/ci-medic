// R42-05 (A1 #5): `scenario:coverage --write-evidence` must confine its output root and target parent
// directory with the C8 dirfd/symlink-refusal confinement. When `reports` or `reports/scenario-coverage`
// is a symlink pointing outside the repository working copy, the writer must refuse BEFORE creating any
// temp file or writing/replacing any external target file (C8-FIX-13 evidence path).
import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  checkScenarioCoverage,
  collectC8Scenarios,
  expectedDetTitles,
} from "../../../src/control/adapters/cli/scenario-coverage.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const SPECS_DIR = join(REPO_ROOT, "docs/changes/c8-ship/specs");

function makeReport(assertions: Array<{ title: string; status: string }>): Record<string, unknown> {
  const assertionResults = assertions.map((item) => ({
    title: item.title,
    fullName: item.title,
    status: item.status,
    ancestorTitles: [],
  }));
  const passed = assertions.filter((a) => a.status === "passed").length;
  return {
    numTotalTests: assertions.length,
    numPassedTests: passed,
    numFailedTests: assertions.length - passed,
    numPendingTests: 0,
    numTodoTests: 0,
    testResults: [{ name: "/repo/tests/scenario/c8/scenarios.test.ts", assertionResults }],
  };
}

function passingReportPath(name: string): string {
  const titles = expectedDetTitles(collectC8Scenarios(SPECS_DIR));
  const dir = tmp(name);
  const reportPath = join(dir, "report.json");
  writeFileSync(reportPath, JSON.stringify(makeReport(titles.map((title) => ({ title, status: "passed" })))));
  return reportPath;
}

describe("R42-05: --write-evidence refuses symlinked output roots/parents before any external write", () => {
  it("refuses when `reports` is a symlink pointing outside the working copy", () => {
    const repo = tmp("r42-cov-repo-sym");
    const outside = tmp("r42-cov-outside-sym");
    const externalTarget = join(outside, "reports-target");
    mkdirSync(externalTarget, { recursive: true });
    symlinkSync(externalTarget, join(repo, "reports"), "dir");
    const reportPath = passingReportPath("r42-cov-report-sym");
    const sha = "c".repeat(40);
    const res = checkScenarioCoverage({
      specsDir: SPECS_DIR,
      reportPath,
      writeEvidence: true,
      sha,
      evidenceDir: join(repo, "reports", "scenario-coverage"),
    });
    expect(res.ok, "a symlinked `reports` root must be refused").toBe(false);
    expect(res.errors.join("\n")).toMatch(/symlink/i);
    expect(
      existsSync(join(externalTarget, "scenario-coverage", `${sha}.json`)),
      "no evidence file may land outside the working copy",
    ).toBe(false);
    expect(readdirSync(externalTarget), "no temp or directory may be created at the external target").toEqual([]);
  }, 30_000);

  it("refuses when `reports/scenario-coverage` is a symlink pointing outside the working copy", () => {
    const repo = tmp("r42-cov-leaf-sym");
    const outside = tmp("r42-cov-outside-leaf");
    const externalTarget = join(outside, "coverage-target");
    mkdirSync(externalTarget, { recursive: true });
    mkdirSync(join(repo, "reports"), { recursive: true });
    symlinkSync(externalTarget, join(repo, "reports", "scenario-coverage"), "dir");
    const reportPath = passingReportPath("r42-cov-report-leaf");
    const sha = "d".repeat(40);
    const res = checkScenarioCoverage({
      specsDir: SPECS_DIR,
      reportPath,
      writeEvidence: true,
      sha,
      evidenceDir: join(repo, "reports", "scenario-coverage"),
    });
    expect(res.ok, "a symlinked `scenario-coverage` parent must be refused").toBe(false);
    expect(res.errors.join("\n")).toMatch(/symlink/i);
    expect(existsSync(join(externalTarget, `${sha}.json`)), "no evidence file may land outside the working copy").toBe(false);
    expect(readdirSync(externalTarget), "no temp file may be created at the external target").toEqual([]);
    expect(
      readdirSync(join(repo, "reports")),
      "refusal must happen before creating any temp entry",
    ).toEqual(["scenario-coverage"]);
  }, 30_000);

  // R43-01 (A1 #2): an intermediate (>= 3 segment) `--evidence-dir` whose ancestor is a symlink to an
  // external target MUST be rejected BEFORE `mkdirSync` follows that symlink and creates any directory or
  // evidence file outside the working copy. `isSymlinkPath` only lstats the final segment, so without an
  // explicit ancestor walk `reports/link/deep/cov` (where `reports/link` is an external symlink) would be
  // followed: `mkdirSync(rootDir)` creates `deep/` + `cov/` inside the symlink target, then the evidence
  // JSON lands there too.
  it("refuses an intermediate symlink ancestor (3+ segments) with ZERO external directories or files", () => {
    const repo = tmp("r43-cov-intermediate-sym");
    const outside = tmp("r43-cov-outside-intermediate");
    const externalTarget = join(outside, "link-target");
    mkdirSync(externalTarget, { recursive: true });
    mkdirSync(join(repo, "reports"), { recursive: true });
    // Intermediate ancestor `reports/link` -> external temp dir.
    symlinkSync(externalTarget, join(repo, "reports", "link"), "dir");
    const reportPath = passingReportPath("r43-cov-report-intermediate");
    const sha = "f".repeat(40);
    const res = checkScenarioCoverage({
      specsDir: SPECS_DIR,
      reportPath,
      writeEvidence: true,
      sha,
      evidenceDir: join(repo, "reports", "link", "deep", "cov"),
    });
    expect(res.ok, "an intermediate symlink ancestor must be refused before any mkdir follows it").toBe(false);
    expect(res.errors.join("\n")).toMatch(/symlink/i);
    // ZERO directories created in the external target (no `deep/`, no `cov/`).
    expect(
      readdirSync(externalTarget),
      "no directory may be created through the intermediate symlink ancestor",
    ).toEqual([]);
    // ZERO evidence file created in the external target.
    expect(
      existsSync(join(externalTarget, "deep", "cov", `${sha}.json`)),
      "no evidence file may land outside the working copy through an intermediate symlink",
    ).toBe(false);
  }, 30_000);

  // R44-01 (A1 #1 + A2 #1): the residual escape that survives a top-down walk must also be refused.
  // When the intermediate symlink ancestor's EXTERNAL target ALREADY contains the next segment(s), the old
  // bottom-up walk returned `ok` because `lstat("<repo>/reports/link/preexisting")` resolves through the
  // intermediate symlink in the kernel and returns `{ isSymbolicLink:false, isDirectory:true }` on the
  // external directory — so `<sha>.json` was written OUTSIDE the working copy. Case A pins the 4-segment
  // `--evidence-dir` whose external target is pre-populated with `preexisting/`.
  it("refuses an intermediate symlink ancestor whose external target ALREADY contains the next segment", () => {
    const repo = tmp("r44-cov-preexisting-sym");
    const outside = tmp("r44-cov-outside-preexisting");
    const externalTarget = join(outside, "link-target");
    mkdirSync(externalTarget, { recursive: true });
    // External target ALREADY contains `preexisting/` — the very next segment of --evidence-dir.
    mkdirSync(join(externalTarget, "preexisting"), { recursive: true });
    mkdirSync(join(repo, "reports"), { recursive: true });
    symlinkSync(externalTarget, join(repo, "reports", "link"), "dir");
    const reportPath = passingReportPath("r44-cov-report-preexisting");
    const sha = "7".repeat(40);
    const res = checkScenarioCoverage({
      specsDir: SPECS_DIR,
      reportPath,
      writeEvidence: true,
      sha,
      evidenceDir: join(repo, "reports", "link", "preexisting", "cov"),
    });
    expect(
      res.ok,
      "an intermediate symlink ancestor with a pre-populated external next segment must be refused",
    ).toBe(false);
    expect(res.errors.join("\n")).toMatch(/symlink/i);
    // ZERO new directory (no `cov/`) created inside the external target.
    expect(
      readdirSync(join(externalTarget, "preexisting")),
      "no `cov/` directory may be created through the intermediate symlink ancestor",
    ).toEqual([]);
    // ZERO evidence file written inside the external target.
    expect(
      existsSync(join(externalTarget, "preexisting", "cov", `${sha}.json`)),
      "no evidence file may land outside the working copy through a pre-populated intermediate symlink",
    ).toBe(false);
    // The external target's pre-existing contents must remain untouched.
    expect(readdirSync(externalTarget), "external target top-level must remain untouched").toEqual(["preexisting"]);
  }, 30_000);

  // R44-01 Case B: `--evidence-dir` is <repo>/reports/link/nested/deep/cov where the external symlink
  // target already contains `preexisting/` AND `nested/deep/` — every segment after the symlink exists
  // externally. The walk must still stop at `reports/link` (the symlink itself) and refuse.
  it("refuses an intermediate symlink ancestor with a pre-built multi-level external subtree", () => {
    const repo = tmp("r44-cov-multilevel-sym");
    const outside = tmp("r44-cov-outside-multilevel");
    const externalTarget = join(outside, "link-target");
    mkdirSync(join(externalTarget, "nested", "deep"), { recursive: true });
    mkdirSync(join(externalTarget, "preexisting"), { recursive: true });
    mkdirSync(join(repo, "reports"), { recursive: true });
    symlinkSync(externalTarget, join(repo, "reports", "link"), "dir");
    const reportPath = passingReportPath("r44-cov-report-multilevel");
    const sha = "8".repeat(40);
    const res = checkScenarioCoverage({
      specsDir: SPECS_DIR,
      reportPath,
      writeEvidence: true,
      sha,
      evidenceDir: join(repo, "reports", "link", "nested", "deep", "cov"),
    });
    expect(
      res.ok,
      "an intermediate symlink ancestor with a pre-built external subtree must be refused",
    ).toBe(false);
    expect(res.errors.join("\n")).toMatch(/symlink/i);
    // No new `cov/` under external `nested/deep/`.
    expect(
      readdirSync(join(externalTarget, "nested", "deep")),
      "no `cov/` directory may be created through the intermediate symlink ancestor",
    ).toEqual([]);
    // No evidence file.
    expect(
      existsSync(join(externalTarget, "nested", "deep", "cov", `${sha}.json`)),
      "no evidence file may land outside the working copy through a pre-built external subtree",
    ).toBe(false);
    // External pre-existing contents untouched.
    expect(readdirSync(externalTarget).sort()).toEqual(["nested", "preexisting"]);
  }, 30_000);

  it("still writes confined evidence through real directories", () => {
    const repo = tmp("r42-cov-real");
    const reportPath = passingReportPath("r42-cov-report-real");
    const sha = "e".repeat(40);
    const evidenceDir = join(repo, "reports", "scenario-coverage");
    const res = checkScenarioCoverage({
      specsDir: SPECS_DIR,
      reportPath,
      writeEvidence: true,
      sha,
      evidenceDir,
    });
    expect(res.ok, res.errors.join("\n")).toBe(true);
    const outPath = join(evidenceDir, `${sha}.json`);
    expect(existsSync(outPath)).toBe(true);
    const parsed = JSON.parse(readFileSync(outPath, "utf8")) as Record<string, unknown>;
    expect(parsed["sha"]).toBe(sha);
    expect(parsed["passed_exactly_once"]).toBe(true);
    expect(parsed["report_sha256"]).toMatch(/^[0-9a-f]{64}$/);
    expect(readdirSync(evidenceDir).filter((name) => name.includes(".tmp"))).toEqual([]);
  }, 30_000);
});
