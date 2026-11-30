// Reconcile a Vitest JSON summary with the assertion rows it claims to contain.

/** @param {unknown} report */
export function reportCountsMatch(report) {
  if (!report || typeof report !== "object") return false;
  const doc = /** @type {{ numPassedTests?: number, numFailedTests?: number, numPendingTests?: number, numTodoTests?: number, numTotalTests?: number, testResults?: Array<{ assertionResults?: Array<{ status?: string }> }> }} */ (report);
  const tally = { passed: 0, failed: 0, pending: 0, todo: 0 };
  for (const file of doc.testResults ?? []) {
    for (const test of file.assertionResults ?? []) {
      if (test.status === "passed") tally.passed += 1;
      else if (test.status === "failed") tally.failed += 1;
      else if (test.status === "skipped" || test.status === "pending") tally.pending += 1;
      else if (test.status === "todo") tally.todo += 1;
      else return false;
    }
  }
  const passed = doc.numPassedTests ?? 0;
  const failed = doc.numFailedTests ?? 0;
  const pending = doc.numPendingTests ?? 0;
  const todo = doc.numTodoTests ?? 0;
  const total = doc.numTotalTests ?? 0;
  return tally.passed === passed
    && tally.failed === failed
    && tally.pending === pending
    && tally.todo === todo
    && passed + failed + pending + todo === total;
}

/** @param {string} label @param {unknown} report */
export function countLine(label, report) {
  const doc = /** @type {{ numPassedTests?: number, numFailedTests?: number, numPendingTests?: number, numTodoTests?: number }} */ (report ?? {});
  return `${label} passed=${doc.numPassedTests ?? 0} failed=${doc.numFailedTests ?? 0} skipped=${doc.numPendingTests ?? 0} todo=${doc.numTodoTests ?? 0}`;
}
