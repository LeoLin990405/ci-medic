// Full gate entry. Candidate code runs only inside containers started by executeGate.
import { executeGate } from "./execute.mjs";

if (String(process.argv[1] ?? "").endsWith("run.mjs")) {
  if (process.argv.includes("--test-mode") || process.argv.includes("--test-fault") || process.env.GATE_INTERNAL_TEST_MODE === "1") {
    process.stderr.write("test-mode refused\n");
    process.exit(1);
  }
}

export function runGate(repo, sha, args) {
  if (args.includes("--test-mode") || args.includes("--test-fault") || process.env.GATE_INTERNAL_TEST_MODE === "1") {
    process.stderr.write("test-mode refused\n");
    process.exit(1);
  }
  let result;
  try {
    result = executeGate(repo, sha, args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exit(1);
  }
  process.exit(result.code);
}
