// CLI wrapper for `npm run setup`.
import { register } from "node:module";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

await register("../src/register-ts.mjs", pathToFileURL(resolve("src/cli-main.ts")).href);

const { runSetup } = await import("../src/control/adapters/cli/setup.ts");

const result = runSetup({ repoDir: resolve(".") });
if (!result.ok) {
  process.stderr.write(`${result.message}\n`);
  process.exit(1);
}
process.stdout.write(`${result.message}\n`);
process.exit(0);
