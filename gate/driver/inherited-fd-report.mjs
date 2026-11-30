// Shared helpers for writing bounded JSON reports to an inherited descriptor.
import { writeSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";

const MAX_BYTES = 32 * 1024 * 1024;
const REPORTER = join(dirname(fileURLToPath(import.meta.url)), "inherited-fd-reporter.mjs");

export const INHERITED_FD_REPORT = "/dev/fd/3";

export function usesInheritedFdReport(path) {
  return path === INHERITED_FD_REPORT || path === "3";
}

/** Vitest CLI flags for a report on inherited fd 3 (never `--outputFile=/dev/fd/3`). */
export function vitestInheritedFdArgs(workDir) {
  const reporter = join(workDir, "gate", "driver", "inherited-fd-reporter.mjs");
  return ["--reporter", reporter, "--pool", "forks", "--maxWorkers", "1"];
}

/** Container Vitest flags: reporter lives on the mounted driver tree. */
export function vitestContainerInheritedFdArgs() {
  return ["--reporter", "/opt/gate/inherited-fd-reporter.mjs", "--pool", "forks", "--maxWorkers", "1"];
}

export function writeInheritedFdReport(fd, report) {
  const body = { ...report };
  if (process.env.GATE_REPORT_NONCE) body.gateNonce = process.env.GATE_REPORT_NONCE;
  const text = `${JSON.stringify(body)}\n`;
  if (Buffer.byteLength(text, "utf8") > MAX_BYTES) throw new Error("report too large");
  writeSync(fd, text);
}

export { REPORTER };