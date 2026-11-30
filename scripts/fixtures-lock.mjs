// CLI entry point for `npm run fixtures:lock [-- --check | --static-only]` (C7-FIX-01).
// Write-mode execution of acceptance commands via fixtures/APPROVED-COMMANDS.json is HELD per Q-C7-D-14;
// --check execution on trusted_trees is HELD per Q-C7-D-15.
import { register } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
await register(
  pathToFileURL(resolve(repoRoot, "src/register-ts.mjs")).href,
  pathToFileURL(resolve(repoRoot, "src/cli-main.ts")).href,
);

const intake = await import(pathToFileURL(resolve(repoRoot, "src/intake/index.ts")).href);
const args = process.argv.slice(2);
const isCheck = args.includes("--check");
const isStaticOnly = args.includes("--static-only");
const syncManifests = args.includes("--sync-manifests");

if (isCheck) {
  const res = intake.checkFixturesLock({
    repoRoot,
  });
  if (!res.ok) {
    for (const err of res.errors) {
      process.stderr.write(`${err}\n`);
    }
    process.exit(1);
  }
  const heldNote = res.heldEmptyExpected
    ? `; R48 held: ${res.heldScenarios.length} scenarios have empty expected`
    : "";
  process.stdout.write(`fixtures:lock static check ok (${res.scenarioCount} scenarios${heldNote})\n`);
  process.exit(0);
}

if (isStaticOnly) {
  const outIdx = args.indexOf("--out");
  const outArg = outIdx !== -1 ? args[outIdx + 1] : undefined;
  const runtimeLock = resolve(repoRoot, "fixtures/TRUSTED.lock");
  const candidateOut = outArg ? resolve(process.cwd(), outArg) : resolve(repoRoot, "fixtures/TRUSTED.lock.candidate");
  if (candidateOut === runtimeLock) {
    process.stderr.write(
      "HOLD (Q-C7-D-14 / A1 #3): --static-only cannot overwrite runtime fixtures/TRUSTED.lock without verified command execution; write to fixtures/TRUSTED.lock.candidate or another --out path.\n",
    );
    process.exit(2);
  }
  const lock = intake.writeStaticFixturesLock({
    repoRoot,
    outPath: candidateOut,
    syncManifestBaseCommits: syncManifests,
  });
  const count = lock.entries.reduce((n, f) => n + f.scenarios.length, 0);
  process.stdout.write(`wrote static candidate lock ${candidateOut} (${count} scenarios)\n`);
  process.exit(0);
}

process.stderr.write(
  "HOLD (Q-C7-D-14): write-mode execution via fixtures/APPROVED-COMMANDS.json is held pending r4b auditor closure. Use --check or --static-only.\n",
);
process.exit(2);
