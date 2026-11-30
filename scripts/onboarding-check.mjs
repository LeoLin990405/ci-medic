// CLI wrapper for `npm run onboarding:check [-- --offline | --key-env ANTHROPIC_API_KEY]`.
import { register } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

await register("../src/register-ts.mjs", pathToFileURL(resolve("src/cli-main.ts")).href);

const { ALLOWED_KEY_ENV_NAMES, runOnboardingCheck } = await import("../src/control/adapters/cli/onboarding-check.ts");

const argv = process.argv.slice(2);
let offline = false;
let keyEnvName;
let npmCacheDir;

for (let i = 0; i < argv.length; i += 1) {
  const arg = argv[i];
  if (arg === "--offline") offline = true;
  else if (arg === "--key-env" && argv[i + 1]) {
    keyEnvName = argv[i + 1];
    i += 1;
  } else if (arg === "--npm-cache" && argv[i + 1]) {
    npmCacheDir = resolve(argv[i + 1]);
    i += 1;
  }
}

if (!offline && keyEnvName && !ALLOWED_KEY_ENV_NAMES.has(keyEnvName)) {
  process.stderr.write(`invalid --key-env ${keyEnvName}: only ${[...ALLOWED_KEY_ENV_NAMES].join(", ")} are allowed\n`);
  process.exit(2);
}

const limitS =
  process.env["NODE_ENV"] === "test" && process.env["CIMEDIC_TEST_ONBOARDING_LIMIT_S"]
    ? Number(process.env["CIMEDIC_TEST_ONBOARDING_LIMIT_S"])
    : 900;

const result = await runOnboardingCheck({
  repoDir: resolve("."),
  offline,
  ...(keyEnvName ? { keyEnvName, keyEnvValue: process.env[keyEnvName] } : {}),
  ...(npmCacheDir ? { npmCacheDir } : {}),
  limitS,
  pathEnv: process.env["PATH"],
  langEnv: process.env["LANG"],
});

if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
process.exit(result.exitCode);
