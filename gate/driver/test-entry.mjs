#!/usr/bin/env node
// Test-only gate entry. Production `index.mjs` and `run.mjs` refuse these flags.
import { executeGate } from "./execute.mjs";

if (process.env.GATE_INTERNAL_TEST_MODE === "1") {
  process.stderr.write("test-mode refused\n");
  process.exit(1);
}

const args = process.argv.slice(2);
const repo = args[0] === "--repo" ? args[1] : args[0];
const shaFlag = args.indexOf("--sha");
const sha = shaFlag >= 0 ? args[shaFlag + 1] : args[2];
const rest = [];
let testFault = "";
for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--repo" || args[i] === "--sha") {
    i += 1;
    continue;
  }
  if (args[i] === "--test-mode") continue;
  if (args[i] === "--test-fault") {
    testFault = args[i + 1] ?? "";
    i += 1;
    continue;
  }
  rest.push(args[i]);
}

let result;
try {
  result = executeGate(repo ?? "", sha ?? "", rest, { testMode: true, testFault });
} catch (error) {
  const message = error instanceof Error ? error.message : String(error);
  process.stderr.write(`${message}\n`);
  process.exit(1);
}
process.exit(result.code);
