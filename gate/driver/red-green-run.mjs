// Runs Vitest from the runner-owned config. The parent starts it under Node's permission model.
import "./tuple-guard.mjs";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { usesInheritedFdReport, writeInheritedFdReport } from "./inherited-fd-report.mjs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const workerUrl = pathToFileURL(realpathSync(new URL("./red-green-worker.mjs", import.meta.url))).href;
registerHooks({
  resolve(specifier, context, next) {
    const parent = context.parentURL ?? "";
    if ((specifier === "node:worker_threads" || specifier === "worker_threads")
      && parent.includes("/vitest/dist/chunks/init-threads")) {
      return { url: workerUrl, shortCircuit: true };
    }
    return next(specifier, context);
  },
});

function flag(name) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

const root = flag("--root");
const report = flag("--report");
const modules = flag("--modules");
const testNamePattern = flag("--testNamePattern");
const excludeTuples = flag("--exclude-tuples") ?? process.env.GATE_EXCLUDE_TUPLES;
if (excludeTuples) process.env.GATE_EXCLUDE_TUPLES = excludeTuples;
const files = [];
for (let index = 2; index < process.argv.length; index += 1) {
  const token = process.argv[index] ?? "";
  if (token.startsWith("--")) {
    index += 1;
    continue;
  }
  files.push(token);
}

if (!root || !report || !modules) {
  process.stderr.write("red-green runner requires --root, --report and --modules\n");
  process.exit(1);
}

// No positional file means the driver enumerated an empty acceptance set.
// Starting Vitest with an empty list would discover unit and contract tests.
if (files.length === 0) {
  const empty = {
    numTotalTests: 0,
    numPassedTests: 0,
    numFailedTests: 0,
    numPendingTests: 0,
    numTodoTests: 0,
    success: true,
    testResults: [],
  };
  if (usesInheritedFdReport(report)) {
    writeInheritedFdReport(3, empty);
  } else {
    const { mkdirSync, writeFileSync } = await import("node:fs");
    const { dirname } = await import("node:path");
    mkdirSync(dirname(report), { recursive: true });
    writeFileSync(report, `${JSON.stringify(empty)}\n`);
  }
  process.exit(0);
}

const loaded = await import(pathToFileURL(join(modules, "vitest/dist/node.js")).href);

const reporterPath = fileURLToPath(new URL("./inherited-fd-reporter.mjs", import.meta.url));
const configPath = fileURLToPath(new URL("./vitest.gate.config.mjs", import.meta.url));
const inherited = usesInheritedFdReport(report);
if (inherited) process.env.GATE_REPORT_FD = "3";
const vitest = await loaded.startVitest("test", files, {
  root,
  config: configPath,
  watch: false,
  fileParallelism: false,
  maxWorkers: 1,
  reporters: inherited ? [reporterPath] : ["json"],
  outputFile: inherited ? undefined : report,
  coverage: { enabled: false },
  cache: false,
  ...(testNamePattern ? { testNamePattern } : {}),
});
// Vitest 5.1.2 records the result on process.exitCode. A returned exitCode is
// only a fallback for a fake that never set the process value. Both unset is a pass.
if (typeof process.exitCode !== "number") {
  process.exitCode = typeof vitest?.exitCode === "number" ? vitest.exitCode : 0;
}
process.exit(process.exitCode);
