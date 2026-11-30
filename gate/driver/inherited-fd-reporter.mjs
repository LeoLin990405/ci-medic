// Vitest reporter that writes JSON to an inherited descriptor, never by path.
import { writeSync } from "node:fs";

const MAX_BYTES = 32 * 1024 * 1024;
const StatusMap = {
  fail: "failed",
  pass: "passed",
  run: "pending",
  skip: "skipped",
  todo: "todo",
  queued: "pending",
};

function reportFd() {
  const raw = process.env.GATE_REPORT_FD ?? "3";
  const fd = Number(raw);
  return Number.isInteger(fd) && fd >= 0 ? fd : 3;
}

function collectTests(task, out = []) {
  if (task?.type === "test") out.push(task);
  for (const child of task?.tasks ?? []) collectTests(child, out);
  return out;
}

function collectSuites(task, out = []) {
  if (task?.type === "suite") {
    out.push(task);
    for (const child of task.tasks ?? []) collectSuites(child, out);
  } else {
    for (const child of task?.tasks ?? []) collectSuites(child, out);
  }
  return out;
}

function isUnfinished(file) {
  const state = file.result?.state;
  return file.mode !== "skip" && file.mode !== "todo" && (state == null || state === "run" || state === "only" || state === "queued");
}

export default class InheritedFdReporter {
  start = 0;
  ctx;

  onInit(ctx) {
    this.ctx = ctx;
    this.start = Date.now();
  }

  async onTestRunEnd(testModules) {
    const files = testModules.map((testModule) => testModule.task);
    const suites = files.flatMap((file) => collectSuites(file));
    const numTotalTestSuites = suites.length;
    const tests = files.flatMap((file) => collectTests(file));
    const numTotalTests = tests.length;
    const unfinishedFiles = new Set(files.filter(isUnfinished));
    const numFailedTestSuites = suites.filter((s) => s.result?.state === "fail" || unfinishedFiles.has(s)).length;
    const numPendingTestSuites = suites.filter((s) => !unfinishedFiles.has(s) && (s.result?.state === "run" || s.result?.state === "queued" || s.mode === "todo")).length;
    const numPassedTestSuites = numTotalTestSuites - numFailedTestSuites - numPendingTestSuites;
    const numFailedTests = tests.filter((t) => t.result?.state === "fail").length;
    const numPassedTests = tests.filter((t) => t.result?.state === "pass").length;
    const numPendingTests = tests.filter((t) => t.result?.state === "run" || t.result?.state === "queued" || t.mode === "skip" || t.result?.state === "skip").length;
    const numTodoTests = tests.filter((t) => t.mode === "todo").length;
    const testResults = [];
    const success = !!(files.length > 0 || this.ctx.config.passWithNoTests) && numFailedTestSuites === 0 && numFailedTests === 0;
    for (const file of files) {
      const fileTests = collectTests(file);
      let startTime = fileTests.reduce((prev, next) => Math.min(prev, next.result?.startTime ?? Number.POSITIVE_INFINITY), Number.POSITIVE_INFINITY);
      if (startTime === Number.POSITIVE_INFINITY) startTime = this.start;
      const endTime = fileTests.reduce((prev, next) => Math.max(prev, (next.result?.startTime ?? 0) + (next.result?.duration ?? 0)), startTime);
      const assertionResults = fileTests.map((t) => {
        const ancestorTitles = [];
        let iter = t.suite;
        while (iter) {
          ancestorTitles.push(iter.name);
          iter = iter.suite;
        }
        ancestorTitles.reverse();
        return {
          ancestorTitles,
          fullName: t.name ? [...ancestorTitles, t.name].join(" > ") : ancestorTitles.join(" > "),
          status: StatusMap[t.result?.state || t.mode] || "skipped",
          title: t.name,
          duration: t.result?.duration,
          failureMessages: t.result?.errors?.map((e) => e.stack || e.message) || [],
        };
      });
      const hasFailedTests = fileTests.some((t) => t.result?.state === "fail");
      testResults.push({
        assertionResults,
        startTime,
        endTime,
        status: unfinishedFiles.has(file) || file.result?.state === "fail" || hasFailedTests ? "failed" : "passed",
        message: file.result?.errors?.[0]?.message ?? "",
        name: file.filepath,
      });
    }
    const result = {
      numTotalTestSuites,
      numPassedTestSuites,
      numFailedTestSuites,
      numPendingTestSuites,
      numTotalTests,
      numPassedTests,
      numFailedTests,
      numPendingTests,
      numTodoTests,
      startTime: this.start,
      success,
      testResults,
    };
    if (process.env.GATE_REPORT_NONCE) result.gateNonce = process.env.GATE_REPORT_NONCE;
    const text = `${JSON.stringify(result)}\n`;
    if (Buffer.byteLength(text, "utf8") > MAX_BYTES) {
      process.exitCode = 1;
      return;
    }
    try {
      writeSync(reportFd(), text);
    } catch {
      process.exitCode = 1;
    }
  }
}