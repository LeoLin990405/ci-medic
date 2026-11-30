// Builders for synthetic vitest JSON reports (C8-FIX-13a); the shape mirrors the vitest
// `--reporter=json` output that `scenario:coverage -- --report <file>` reads.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

export interface ReportCase {
  fullName: string;
  status: "passed" | "failed" | "skipped" | "todo";
}

export function aVitestReport(cases: ReportCase[]): Any {
  const assertionResults = cases.map((c) => ({
    ancestorTitles: [],
    fullName: c.fullName,
    status: c.status,
    title: c.fullName,
  }));
  const statusCount = (s: ReportCase["status"]) => cases.filter((c) => c.status === s).length;
  return {
    numTotalTestSuites: 1,
    numPassedTestSuites: 0,
    numFailedTestSuites: 1,
    numPendingTestSuites: 0,
    numTotalTests: cases.length,
    numPassedTests: statusCount("passed"),
    numFailedTests: statusCount("failed"),
    numPendingTests: statusCount("skipped"),
    numTodoTests: statusCount("todo"),
    success: false,
    testResults: [{ assertionResults, name: "c8-scenarios.test.ts", startTime: 0, endTime: 1, status: "failed" }],
  };
}