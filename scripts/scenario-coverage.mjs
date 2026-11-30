// CLI wrapper for `npm run scenario:coverage`.
import { execFileSync } from "node:child_process";
import { register } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

await register("../src/register-ts.mjs", pathToFileURL(resolve("src/cli-main.ts")).href);

const { checkScenarioCoverage } = await import("../src/control/adapters/cli/scenario-coverage.ts");

function parseArgs(argv) {
  let reportPath = "";
  let specsDir = resolve("docs/changes/c8-ship/specs");
  let writeEvidence = false;
  let sha = "";
  let evidenceDir = resolve("reports/scenario-coverage");

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--report" && argv[i + 1]) {
      reportPath = resolve(argv[i + 1]);
      i += 1;
    } else if (arg === "--specs-dir" && argv[i + 1]) {
      specsDir = resolve(argv[i + 1]);
      i += 1;
    } else if (arg === "--write-evidence") {
      writeEvidence = true;
    } else if (arg === "--sha" && argv[i + 1]) {
      sha = argv[i + 1];
      i += 1;
    } else if (arg === "--evidence-dir" && argv[i + 1]) {
      evidenceDir = resolve(argv[i + 1]);
      i += 1;
    }
  }
  return { reportPath, specsDir, writeEvidence, sha, evidenceDir };
}

const opts = parseArgs(process.argv.slice(2));
if (!opts.reportPath) {
  process.stderr.write("usage: scenario:coverage -- --report <vitest-json> [--write-evidence] [--sha <40-hex>]\n");
  process.exit(2);
}

let sha = opts.sha;
if (opts.writeEvidence && !sha) {
  try {
    sha = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  } catch {
    process.stderr.write("unable to determine git HEAD sha for --write-evidence\n");
    process.exit(1);
  }
}

const result = checkScenarioCoverage({
  specsDir: opts.specsDir,
  reportPath: opts.reportPath,
  writeEvidence: opts.writeEvidence,
  ...(sha ? { sha } : {}),
  evidenceDir: opts.evidenceDir,
});

if (!result.ok) {
  for (const err of result.errors) process.stderr.write(`${err}\n`);
  process.exit(1);
}

process.stdout.write(`${result.message}\n`);
process.exit(0);
