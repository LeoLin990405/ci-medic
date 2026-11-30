// CLI wrapper for `npm run runbook:drill`.
import { existsSync, readFileSync } from "node:fs";
import { register } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

await register("../src/register-ts.mjs", pathToFileURL(resolve("src/cli-main.ts")).href);

const { parseRunbook } = await import("../src/control/adapters/cli/runbook-drill.ts");

const runbookPath = resolve("docs/RUNBOOK.md");
if (!existsSync(runbookPath)) {
  process.stderr.write("docs/RUNBOOK.md not found\n");
  process.exit(1);
}

const parsed = parseRunbook(readFileSync(runbookPath, "utf8"));
if (parsed.errors.length > 0) {
  for (const err of parsed.errors) process.stderr.write(`${err}\n`);
  process.exit(1);
}

if (process.argv.includes("--parse-only")) {
  process.stdout.write(`runbook parsed ok: ${String(parsed.sections.length)} sections, ${String(parsed.blocks.length)} blocks\n`);
  process.exit(0);
}

const { runWiredRunbookDrill } = await import("../src/live-cli-ports.ts");
const drilled = await runWiredRunbookDrill(runbookPath, { pathEnv: process.env.PATH ?? "/usr/bin:/bin" });
if (drilled.stdout) process.stdout.write(drilled.stdout);
if (drilled.stderr) process.stderr.write(drilled.stderr);
process.exit(drilled.exitCode);
