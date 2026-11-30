// CLI wrapper for `npm run docs:check`.
import { register } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

await register("../src/register-ts.mjs", pathToFileURL(resolve("src/cli-main.ts")).href);

const { runDocsCheck } = await import("../src/control/adapters/cli/docs-check.ts");

// Prefer live exports from C1 (`src/infra/config.ts`) and C5 (`src/reasoning/index.ts`);
// config/test/secret key lists fall back to spec tables until C1 exports them (Q-C8-D1-03/04).
let expectedFlagNames;
let configKeys;
let testKeys;
let secretKeys;
try {
  const cfg = await import("../src/infra/config.ts");
  if (Array.isArray(cfg.FLAG_NAMES)) expectedFlagNames = cfg.FLAG_NAMES;
  if (Array.isArray(cfg.CONFIG_KEYS)) configKeys = cfg.CONFIG_KEYS;
  if (Array.isArray(cfg.TEST_KEYS)) testKeys = cfg.TEST_KEYS;
  if (Array.isArray(cfg.SECRET_KEYS)) secretKeys = cfg.SECRET_KEYS;
} catch {
  // fallback if unavailable
}

let readOnlyTools;
try {
  const reasoning = await import("../src/reasoning/index.ts");
  if (Array.isArray(reasoning.READ_ONLY_TOOL_NAMES)) readOnlyTools = reasoning.READ_ONLY_TOOL_NAMES;
} catch {
  // upstream C5 not yet merged
}

const result = runDocsCheck({
  repoDir: resolve("."),
  ...(expectedFlagNames ? { expectedFlagNames } : {}),
  ...(configKeys ? { configKeys } : {}),
  ...(testKeys ? { testKeys } : {}),
  ...(secretKeys ? { secretKeys } : {}),
  ...(readOnlyTools ? { readOnlyTools } : {}),
});

if (!result.ok) {
  for (const err of result.errors) process.stderr.write(`${err}\n`);
  process.exit(1);
}
const summaryLines = [
  `docs:check ok (${result.checked.join(", ")})`,
  "README.md sections ok: Quickstart, Docker Compose, Required keys and tiers, Feature flags and demo combinations, Demo, Scenarios, Trap Pack results, Architecture, Safety, What is not in this version, License",
  "README.md onboarding ok: npm run setup -> npm run cli -- demo --scenario off-by-one; links ok",
  "README.md flags ok: sandbox.container (requires c6b), worker.real (requires c6b); keys ok: ANTHROPIC_API_KEY, anthropic, token",
  "README.md statements ok: In mock mode the Super-agent still reasons with a real model; worktree sandbox runs only the repository's own trusted fixtures; deferred: c2b, c3b, c6b, c8b, M3",
  ".env.example ok: redact clean; docs/TESTING.md documents CIMEDIC_TEST_* keys",
  "AGENT.md ok: dependencies, runtime tools, CIMEDIC_LLM_PROVIDER, classify",
  "SAFETY.md & THREAT-MODEL.md ok: STRIDE, OWASP, sandbox_unavailable, hash chain, read-only snapshot, preparation container",
  "submission ok: docs/submission/FORM-DRAFT.md matches docs/submission/fields.json; no publish paths found",
];
process.stdout.write(`${summaryLines.join("\n")}\n`);
process.exit(0);
