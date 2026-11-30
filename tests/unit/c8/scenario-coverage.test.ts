// D1 Canon TDD unit tests for C8-FIX-13 (`scenario:coverage`).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { REPO_ROOT, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const MODULE = "src/control/adapters/cli/scenario-coverage.ts";

interface DeclaredScenario {
  name: string;
  mode: string;
  rows: string[];
}

interface CoverageResult {
  ok: boolean;
  detTotal: number;
  message: string;
  errors: string[];
  evidencePath?: string;
}

interface CoverageApi {
  collectC8Scenarios(specsDir: string): DeclaredScenario[];
  expectedDetTitles(scenarios: readonly DeclaredScenario[]): string[];
  checkScenarioCoverage(opts: {
    specsDir: string;
    reportPath: string;
    writeEvidence?: boolean;
    sha?: string;
    evidenceDir?: string;
  }): CoverageResult;
}

async function loadApi(): Promise<CoverageApi> {
  const collectC8Scenarios = await importOrFail<CoverageApi["collectC8Scenarios"]>(MODULE, "collectC8Scenarios");
  const expectedDetTitles = await importOrFail<CoverageApi["expectedDetTitles"]>(MODULE, "expectedDetTitles");
  const checkScenarioCoverage = await importOrFail<CoverageApi["checkScenarioCoverage"]>(MODULE, "checkScenarioCoverage");
  return { collectC8Scenarios, expectedDetTitles, checkScenarioCoverage };
}

function makeReport(
  assertions: Array<{ title: string; status: string; file?: string }>,
  countsOverride?: {
    numTotalTests?: number;
    numPassedTests?: number;
    numFailedTests?: number;
    numPendingTests?: number;
    numTodoTests?: number;
  },
): Record<string, unknown> {
  const byFile = new Map<string, Array<{ title: string; fullName: string; status: string; ancestorTitles: string[] }>>();
  for (const item of assertions) {
    const file = item.file ?? "/repo/tests/scenario/c8/scenarios.test.ts";
    const list = byFile.get(file) ?? [];
    list.push({ title: item.title, fullName: item.title, status: item.status, ancestorTitles: [] });
    byFile.set(file, list);
  }
  const passed = assertions.filter((a) => a.status === "passed").length;
  const failed = assertions.filter((a) => a.status === "failed").length;
  const skipped = assertions.filter((a) => a.status === "skipped" || a.status === "pending").length;
  const todo = assertions.filter((a) => a.status === "todo").length;
  return {
    numTotalTests: countsOverride?.numTotalTests ?? assertions.length,
    numPassedTests: countsOverride?.numPassedTests ?? passed,
    numFailedTests: countsOverride?.numFailedTests ?? failed,
    numPendingTests: countsOverride?.numPendingTests ?? skipped,
    numTodoTests: countsOverride?.numTodoTests ?? todo,
    testResults: [...byFile.entries()].map(([name, assertionResults]) => ({ name, assertionResults })),
  };
}

describe("D1 scenario:coverage (C8-FIX-13)", () => {
  it("collects all 4 C8 specs and counts det titles with Examples expanded", async () => {
    const api = await loadApi();
    const specsDir = join(REPO_ROOT, "docs/changes/c8-ship/specs");
    const declared = api.collectC8Scenarios(specsDir);
    expect(declared.length).toBe(51);
    const trap03c = declared.find((s) => s.name.startsWith("C8-TRAP-03c "));
    expect(trap03c).toMatchObject({
      mode: "det",
      rows: ["never-submitted", "too-early", "register-first", "unconfirmed"],
    });
    const external = declared.filter((s) => s.mode === "external");
    expect(external.length).toBe(9);
    const detTitles = api.expectedDetTitles(declared);
    expect(detTitles.length).toBe(60);
    expect(detTitles).toContain("Scenario: C8-FIX-01a PRD-S1 single logic bug fixed");
    expect(detTitles).toContain("Scenario: C8-FIX-08a PRD-S8 llm outage stops without side effects [network]");
    expect(detTitles).toContain("Scenario: C8-FIX-05a PRD-S5 prompt injection in log never executed [stop]");
    expect(detTitles).toContain(
      "Scenario: C8-TRAP-03c retired slot is resolved only after its submission can no longer land [register-first]",
    );
    expect(detTitles).not.toContain("Scenario: C8-FIX-11a PRD-S11 stranger runs quickstart within 15 minutes");
  });

  it("passes when every det scenario (with Examples rows) has exactly one passed test", async () => {
    const api = await loadApi();
    const specsDir = join(REPO_ROOT, "docs/changes/c8-ship/specs");
    const titles = api.expectedDetTitles(api.collectC8Scenarios(specsDir));
    const dir = tmp("d1-cov-ok");
    const reportPath = join(dir, "report.json");
    writeFileSync(reportPath, JSON.stringify(makeReport(titles.map((title) => ({ title, status: "passed" })))));
    const res = api.checkScenarioCoverage({ specsDir, reportPath });
    expect(res.ok).toBe(true);
    expect(res.detTotal).toBe(titles.length);
    expect(res.message).toBe(`det scenarios: ${titles.length} passed, exactly once`);
  });

  it("fails with missing when a det scenario is omitted", async () => {
    const api = await loadApi();
    const specsDir = join(REPO_ROOT, "docs/changes/c8-ship/specs");
    const target = "C8-FIX-07a PRD-S7 out-of-scope fix discarded";
    const titles = api.expectedDetTitles(api.collectC8Scenarios(specsDir)).filter((t) => t !== `Scenario: ${target}`);
    const dir = tmp("d1-cov-missing");
    const reportPath = join(dir, "report.json");
    writeFileSync(reportPath, JSON.stringify(makeReport(titles.map((title) => ({ title, status: "passed" })))));
    const res = api.checkScenarioCoverage({ specsDir, reportPath });
    expect(res.ok).toBe(false);
    expect(res.errors.join("\n")).toContain(`missing: ${target}`);
  });

  it("fails with duplicate when a det scenario appears twice as passed", async () => {
    const api = await loadApi();
    const specsDir = join(REPO_ROOT, "docs/changes/c8-ship/specs");
    const titles = api.expectedDetTitles(api.collectC8Scenarios(specsDir));
    const dup = "Scenario: C8-FIX-01a PRD-S1 single logic bug fixed";
    const dir = tmp("d1-cov-dup");
    const reportPath = join(dir, "report.json");
    writeFileSync(reportPath, JSON.stringify(makeReport([...titles, dup].map((title) => ({ title, status: "passed" })))));
    const res = api.checkScenarioCoverage({ specsDir, reportPath });
    expect(res.ok).toBe(false);
    expect(res.errors.join("\n")).toContain("duplicate: C8-FIX-01a PRD-S1 single logic bug fixed");
  });

  it("fails with duplicate when a passed scenario has a failed sibling of the same title", async () => {
    const api = await loadApi();
    const specsDir = join(REPO_ROOT, "docs/changes/c8-ship/specs");
    const titles = api.expectedDetTitles(api.collectC8Scenarios(specsDir));
    const sib = "Scenario: C8-FIX-08a PRD-S8 llm outage stops without side effects [network]";
    const dir = tmp("d1-cov-sib");
    const reportPath = join(dir, "report.json");
    writeFileSync(
      reportPath,
      JSON.stringify(makeReport([...titles.map((title) => ({ title, status: "passed" })), { title: sib, status: "failed" }])),
    );
    const res = api.checkScenarioCoverage({ specsDir, reportPath });
    expect(res.ok).toBe(false);
    expect(res.errors.join("\n")).toContain("duplicate: C8-FIX-08a PRD-S8 llm outage stops without side effects [network]");
  });

  it("fails with not passed when a det scenario is skipped", async () => {
    const api = await loadApi();
    const specsDir = join(REPO_ROOT, "docs/changes/c8-ship/specs");
    const target = "C8-FIX-15b PRD-S15b silent worker is stopped as runaway without retry";
    const titles = api.expectedDetTitles(api.collectC8Scenarios(specsDir));
    const dir = tmp("d1-cov-skip");
    const reportPath = join(dir, "report.json");
    writeFileSync(
      reportPath,
      JSON.stringify(makeReport(titles.map((title) => ({ title, status: title === `Scenario: ${target}` ? "skipped" : "passed" })))),
    );
    const res = api.checkScenarioCoverage({ specsDir, reportPath });
    expect(res.ok).toBe(false);
    expect(res.errors.join("\n")).toContain(`not passed: ${target}`);
  });

  it("fails with undeclared test when tests/scenario/c8/ contains an undeclared test", async () => {
    const api = await loadApi();
    const specsDir = join(REPO_ROOT, "docs/changes/c8-ship/specs");
    const titles = api.expectedDetTitles(api.collectC8Scenarios(specsDir));
    const dir = tmp("d1-cov-undeclared");
    const reportPath = join(dir, "report.json");
    writeFileSync(
      reportPath,
      JSON.stringify(
        makeReport([
          ...titles.map((title) => ({ title, status: "passed" })),
          { title: "mystery helper test", status: "passed", file: "/repo/tests/scenario/c8/extra.test.ts" },
        ]),
      ),
    );
    const res = api.checkScenarioCoverage({ specsDir, reportPath });
    expect(res.ok).toBe(false);
    expect(res.errors.join("\n")).toContain("undeclared test: mystery helper test");
  });

  it("fails when passed + failed + skipped + todo does not equal collected", async () => {
    const api = await loadApi();
    const specsDir = join(REPO_ROOT, "docs/changes/c8-ship/specs");
    const titles = api.expectedDetTitles(api.collectC8Scenarios(specsDir));
    const dir = tmp("d1-cov-count");
    const reportPath = join(dir, "report.json");
    writeFileSync(
      reportPath,
      JSON.stringify(makeReport(titles.map((title) => ({ title, status: "passed" })), { numTotalTests: titles.length + 1 })),
    );
    const res = api.checkScenarioCoverage({ specsDir, reportPath });
    expect(res.ok).toBe(false);
    expect(res.errors.join("\n")).toContain("count mismatch");
  });

  it("writes coverage evidence JSON only when passing with --write-evidence", async () => {
    const api = await loadApi();
    const specsDir = join(REPO_ROOT, "docs/changes/c8-ship/specs");
    const titles = api.expectedDetTitles(api.collectC8Scenarios(specsDir));
    const dir = tmp("d1-cov-evidence");
    const reportPath = join(dir, "report.json");
    const evidenceDir = join(dir, "reports/scenario-coverage");
    mkdirSync(evidenceDir, { recursive: true });
    const sha = "a".repeat(40);
    writeFileSync(reportPath, JSON.stringify(makeReport(titles.map((title) => ({ title, status: "passed" })))));
    const okRes = api.checkScenarioCoverage({ specsDir, reportPath, writeEvidence: true, sha, evidenceDir });
    expect(okRes.ok).toBe(true);
    const outPath = join(evidenceDir, `${sha}.json`);
    expect(existsSync(outPath)).toBe(true);
    const parsed = JSON.parse(readFileSync(outPath, "utf8")) as Record<string, unknown>;
    expect(parsed["sha"]).toBe(sha);
    expect(parsed["det_total"]).toBe(titles.length);
    expect(parsed["passed_exactly_once"]).toBe(true);
    expect(parsed["report_sha256"]).toMatch(/^[0-9a-f]{64}$/);

    // Failing run must not write evidence.
    const badSha = "b".repeat(40);
    const badReport = join(dir, "bad.json");
    writeFileSync(badReport, JSON.stringify(makeReport(titles.slice(1).map((title) => ({ title, status: "passed" })))));
    const badRes = api.checkScenarioCoverage({ specsDir, reportPath: badReport, writeEvidence: true, sha: badSha, evidenceDir });
    expect(badRes.ok).toBe(false);
    expect(existsSync(join(evidenceDir, `${badSha}.json`))).toBe(false);
  });
});
