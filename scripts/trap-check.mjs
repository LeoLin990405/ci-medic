// CLI wrapper for `npm run trap:check [-- --m9 --trap-dir <dir> --approvals <path>]`.
import { register } from "node:module";
import { resolve } from "node:path";

await register("../src/register-ts.mjs", import.meta.url);

const { checkTrapPack, resolveTrapKnownSecretsChecked } = await import("../src/control/adapters/cli/trap/index.ts");
const { createSecretProvider } = await import("../src/infra/index.ts");
const { redact } = await import("../src/shared-kernel/index.ts");

const argv = process.argv.slice(2);
let trapDir = resolve("tests/trap-pack");
let customTrapDir = false;
let approvalsPath;
let m9 = false;
let k = 3;

for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === "--trap-dir" && argv[i + 1]) {
    trapDir = resolve(argv[i + 1]);
    customTrapDir = true;
    i += 1;
  } else if (arg === "--approvals" && argv[i + 1]) {
    approvalsPath = resolve(argv[i + 1]);
    i += 1;
  } else if (arg === "--m9") {
    m9 = true;
  } else if (arg === "--k" && argv[i + 1]) {
    k = Number(argv[i + 1]);
    i += 1;
  }
}

const cwdRoot = process.cwd();
// R14-06 + R16-04 (A1 C4 / A2 #6): Use the EXACT same fail-closed restricted `.env` + `env` known-secret
// loader as `trap report` so oversized/symlinked `.env` fails immediately with a fixed sanitized error
// before any diagnostics run, and unexported `.env` + Compose PG secrets never leak to stderr.
const secretRes = resolveTrapKnownSecretsChecked({
  env: process.env,
  envDir: cwdRoot,
  trapDir,
  knownSecrets: createSecretProvider(process.env).allValues(),
});
if (!secretRes.ok) {
  process.stderr.write(`${secretRes.error}\n`);
  process.exit(2);
}
const knownSecrets = secretRes.secrets;

if (!Number.isSafeInteger(k) || k < 1 || k > 10 || (m9 && k !== 3)) {
  process.stderr.write(`${redact(`invalid --k ${String(k)}${m9 ? " (--m9 requires k=3)" : ""}`, knownSecrets).text}\n`);
  process.exit(2);
}

const result = checkTrapPack({
  trapDir,
  ...(!customTrapDir ? { repoRoot: cwdRoot } : {}),
  envDir: cwdRoot,
  fixturesRoot: resolve(cwdRoot, "fixtures"),
  ...(approvalsPath ? { approvalsPath } : {}),
  env: process.env,
  knownSecrets,
  k,
  m9,
});

if (!result.ok) {
  for (const err of result.errors) process.stderr.write(`${redact(String(err), knownSecrets).text}\n`);
  process.exit(result.exitCode);
}
process.stdout.write(`${redact(String(result.message), knownSecrets).text}\n`);
process.exit(0);
