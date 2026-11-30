import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { useTmpDirs } from "../../helpers/repo.js";
import { hostEnv, npmScript, requireCli, requireScript } from "../../helpers/c8/entry.js";
import { aggregateC8SpecHash, C8_FROZEN_HASH } from "../../helpers/c8/freeze.js";
import { aVitestReport, type ReportCase } from "../../helpers/c8/report.js";
import { detTitles } from "../../helpers/c8/scenarios.js";

const tmp = useTmpDirs();
const home = () => join(tmp("home"), "home");
const text = (r: { stdout: string; stderr: string }) => `${r.stdout}\n${r.stderr}`;
it("Scenario: C8-FIX-11a PRD-S11 stranger runs quickstart within 15 minutes", () => {
  const result = npmScript("onboarding:check", ["--key-env", "ANTHROPIC_API_KEY"], hostEnv(tmp("onboarding-env")), home(), 1_200_000);
  expect(result.code, text(result)).toBe(0);
  const match = result.stdout.match(/ONBOARDING PASS (\d+)s/);
  expect(match, text(result)).not.toBeNull();
  expect(Number(match?.[1])).toBeLessThanOrEqual(900);
  expect(result.stdout).toMatch(/finished\(fixed\)|goal\.finished[^\n]*fixed/);
}, 1_230_000);
function coverageCases(row: string): ReportCase[] {
  const cases = detTitles().map((fullName) => ({ fullName, status: "passed" as const }));
  if (row === "missing") return cases.filter((c) => !c.fullName.includes("C8-FIX-07a"));
  if (row === "duplicate") return [...cases, { fullName: "Scenario: C8-FIX-01a PRD-S1 single logic bug fixed", status: "passed" }];
  if (row === "failed-sibling") return [...cases, { fullName: "Scenario: C8-FIX-08a PRD-S8 llm outage stops without side effects [network]", status: "failed" }];
  if (row === "skipped") return cases.map((c) => c.fullName.includes("C8-FIX-15b") ? { ...c, status: "skipped" as const } : c);
  if (row === "undeclared") return [...cases, { fullName: "Scenario: C8-UNDECLARED synthetic", status: "passed" }];
  return cases;
}

const coverageOutcomes: Record<string, { code: number; pattern: RegExp }> = {
  ok: { code: 0, pattern: /det scenarios: \d+ passed, exactly once/ },
  missing: { code: 1, pattern: /missing: C8-FIX-07a PRD-S7 out-of-scope fix discarded/ },
  duplicate: { code: 1, pattern: /duplicate: C8-FIX-01a/ },
  "failed-sibling": { code: 1, pattern: /duplicate:/ },
  skipped: { code: 1, pattern: /not passed: C8-FIX-15b/ },
  undeclared: { code: 1, pattern: /undeclared test:/ },
  "non-det": { code: 0, pattern: /det scenarios: \d+ passed, exactly once/ },
};

describe("C8 scenario coverage", () => {
  for (const [row, expected] of Object.entries(coverageOutcomes)) {
    it(`Scenario: C8-FIX-13a coverage counts every deterministic scenario exactly once [${row}]`, () => {
      const hash = aggregateC8SpecHash();
      console.log(`spec-hash: ${hash}`);
      expect(hash).toBe(C8_FROZEN_HASH);
      const dir = tmp(`coverage-${row}`);
      const report = join(dir, "report.json");
      writeFileSync(report, JSON.stringify(aVitestReport(coverageCases(row))));
      const result = npmScript("scenario:coverage", ["--report", report], hostEnv(tmp("coverage-env")), home(), 30_000);
      expect(result.code, text(result)).toBe(expected.code);
      expect(text(result)).toMatch(expected.pattern);
    }, 45_000);
  }
});
