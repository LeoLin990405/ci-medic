// CLI wrapper for `npm run quickstart [-- --detach | --stop]`.
import { register } from "node:module";
import { resolve } from "node:path";

await register("../src/register-ts.mjs", new URL("../src/cli-main.ts", import.meta.url).href);

const { createFlags, loadConfig, refuseHost } = await import("../src/infra/index.js");
const { runQuickstart } = await import("../src/control/adapters/cli/quickstart.ts");

const result = await runQuickstart({
  repoDir: resolve("."),
  args: process.argv.slice(2),
  env: process.env,
  validateEnv: async (merged) => {
    const loaded = loadConfig(merged, null);
    if (!loaded.ok) return { ok: false, error: loaded.errors[0] ?? "config invalid" };
    try {
      await createFlags(loaded.config);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : "flag policy error" };
    }
    const refusal = refuseHost(loaded.config, merged);
    if (refusal) return { ok: false, error: refusal };
    return { ok: true, apiUrl: loaded.config.api_url };
  },
});

if (result.stdout) process.stdout.write(result.stdout);
if (result.stderr) process.stderr.write(result.stderr);
process.exit(result.exitCode);
