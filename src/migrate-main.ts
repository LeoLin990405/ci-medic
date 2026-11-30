// npm run migrate. Uses the migration URL only. The default directory is migrations/.
import { register } from "node:module";
import { pathToFileURL } from "node:url";

await register("./register-ts.mjs", pathToFileURL(process.argv[1] ?? "src/migrate-main.ts").href);

const dir = process.argv[2] !== undefined && process.argv[2] !== "" ? process.argv[2] : "migrations";

const { default: pg } = await import("pg");
const { runMigrate } = await import("./infra/store/migrate.js");

const result = await runMigrate({
  // C2-MIG-01: this process refuses to run unless the migration URL is set.
  // eslint-disable-next-line no-restricted-properties
  env: { MIGRATION_DATABASE_URL: process.env["MIGRATION_DATABASE_URL"] },
  dir,
  connect: async (url) => {
    const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000 });
    await client.connect();
    return client;
  },
});

if (result.message !== "") process.stderr.write(`${result.message}\n`);
process.exit(result.exitCode);
