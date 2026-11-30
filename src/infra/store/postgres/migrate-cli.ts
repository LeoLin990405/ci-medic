// `npm run migrate` command line: the Compose `migrate` service (C8-CMP-01) calling the C2 runner.
// Standalone under plain node:
//   node --experimental-strip-types src/infra/store/postgres/migrate-cli.ts [--dir <dir>] [dir]
// The URL rule is C2-MIG-01 and is not relaxed here: only MIGRATION_DATABASE_URL is read, and only
// C2's runMigrate decides what to do with it. The app role's DATABASE_URL is never consulted, so a
// schema change can only run as the migration (owner) role. No credential is embedded.
//
// Importing this module runs nothing: the entry point below fires only when this file is the
// process entry, so the store barrel can re-export these helpers (C2-FACT-01).

import { register } from "node:module";
import { pathToFileURL } from "node:url";
// Type only. Plain `node` cannot resolve a `.js`-suffixed TypeScript sibling before the loader
// hook below is registered, and a type import is erased before anything is resolved.
import type { Queryable, runMigrate } from "../migrate.js";

/** The loader hook that lets plain `node` resolve `.js`-suffixed TypeScript imports. */
const TS_LOADER = "../../../register-ts.mjs";

/** D0 ruling Q-C2-D-08: `migrations/` relative to the working directory, as src/migrate-main.ts used. */
export const MIGRATE_DEFAULT_DIR = "migrations";

/** A command line this CLI refuses to interpret (BSD `sysexits.h` EX_USAGE). Nothing was connected. */
export const MIGRATE_USAGE_EXIT = 64;

/** Refused by the runner: no URL, unreachable server, lock timeout, checksum or SQL failure. Same value as MigrationRefused.exitCode. */
export const MIGRATE_REFUSED_EXIT = 78;

export const MIGRATE_USAGE = [
  "usage: npm run migrate -- [--dir <migrations-dir>] [migrations-dir]",
  "Applies every pending migration in version order. Exits 0 when the schema is already current.",
  "--dir <dir> and --dir=<dir> name the directory; one bare <dir> does the same.",
  `Default directory: ${MIGRATE_DEFAULT_DIR}/`,
  "Reads only MIGRATION_DATABASE_URL (the migration role). DATABASE_URL is never read.",
].join("\n") + "\n";

export type MigrateRunner = typeof runMigrate;

export type MigratePreparation =
  | { readonly kind: "run"; readonly dir: string }
  | { readonly kind: "help" }
  | { readonly kind: "usage-error"; readonly exitCode: number; readonly message: string };

export interface MigrateCliDeps {
  /** C2's runner. The CLI adds no migration logic of its own. */
  readonly run: MigrateRunner;
  /** Opens the migration connection. Called at most once, only after a URL and a directory are known. */
  readonly connect: (url: string) => Promise<Queryable>;
}

export interface MigrateCliResult {
  readonly exitCode: number;
  /** Empty on success. Never carries the URL, a password, or driver error text. */
  readonly message: string;
}

function usageError(message: string): MigratePreparation {
  return { kind: "usage-error", exitCode: MIGRATE_USAGE_EXIT, message };
}

/**
 * Parses the command line. `--dir <dir>`, `--dir=<dir>` (the tester assumption in
 * tests/helpers/c2/db.ts) and one bare `<dir>` (what src/migrate-main.ts read) all name the
 * directory. Naming it twice with two different values is refused rather than guessed, and an
 * offending token is never echoed back: an argument can carry anything.
 */
export function prepareMigrateArgs(argv: readonly string[]): MigratePreparation {
  let named: string | undefined;
  let bare: string | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? "";
    if (arg === "--") {
      const rest = argv.slice(index + 1).filter((item) => item !== "");
      if (rest.length > 1) return usageError("expected at most one migrations directory");
      bare = rest[0];
      break;
    }
    if (arg === "--help" || arg === "-h") return { kind: "help" };
    if (arg === "--dir" || arg.startsWith("--dir=")) {
      const value = arg === "--dir" ? argv[index + 1] : arg.slice("--dir=".length);
      if (value === undefined || value === "" || value.startsWith("-")) return usageError("--dir requires a directory path");
      if (named !== undefined) return usageError("--dir may be given once");
      named = value;
      if (arg === "--dir") index += 1;
      continue;
    }
    if (arg.startsWith("-")) return usageError("unknown option (run with --help)");
    if (arg === "") continue;
    if (bare !== undefined) return usageError("expected at most one migrations directory");
    bare = arg;
  }
  if (named !== undefined && bare !== undefined && named !== bare) return usageError("--dir and the bare directory disagree");
  return { kind: "run", dir: named ?? bare ?? MIGRATE_DEFAULT_DIR };
}

/**
 * One `npm run migrate` run, with every effect injected: `run` is C2's runMigrate and `connect`
 * opens the client. Only MIGRATION_DATABASE_URL is forwarded, so the runner cannot see any other
 * variable the process holds (C2-MIG-01). A rejection that is not a runner result still exits
 * non-zero, without echoing the error.
 */
export async function migrateCli(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  deps: MigrateCliDeps,
): Promise<MigrateCliResult> {
  const prepared = prepareMigrateArgs(argv);
  if (prepared.kind === "help") return { exitCode: 0, message: "" };
  if (prepared.kind === "usage-error") return { exitCode: prepared.exitCode, message: prepared.message };
  try {
    return await deps.run({
      env: { MIGRATION_DATABASE_URL: env["MIGRATION_DATABASE_URL"] },
      dir: prepared.dir,
      connect: deps.connect,
    });
  } catch {
    return { exitCode: MIGRATE_REFUSED_EXIT, message: "migration failed" };
  }
}

async function pgMigrationConnect(url: string): Promise<Queryable> {
  // Loaded on first use: a refused run (no URL, bad arguments) never loads the driver.
  const { default: pg } = await import("pg");
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000 });
  await client.connect();
  return client;
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const prepared = prepareMigrateArgs(argv);
  if (prepared.kind === "help") {
    process.stdout.write(MIGRATE_USAGE);
    return 0;
  }
  if (prepared.kind === "usage-error") {
    process.stderr.write(`${prepared.message}\n${MIGRATE_USAGE}`);
    return prepared.exitCode;
  }
  // C2-MIG-01: only the migration URL is read. The app role's DATABASE_URL is never consulted.
  // eslint-disable-next-line no-restricted-properties
  const env = { MIGRATION_DATABASE_URL: process.env["MIGRATION_DATABASE_URL"] };
  await register(TS_LOADER, import.meta.url);
  const { runMigrate: run } = await import("../migrate.js");
  const result = await migrateCli(argv, env, { run, connect: pgMigrationConnect });
  if (result.message !== "") process.stderr.write(`${result.message}\n`);
  return result.exitCode;
}

/** True only when this file is the process entry. */
function invokedDirectly(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return import.meta.url === pathToFileURL(entry).href;
  } catch {
    return false;
  }
}

if (invokedDirectly()) {
  main().then(
    (code) => process.exit(code),
    () => {
      // A failure outside the runner's result shape. Its text can name the server; keep it back.
      process.stderr.write("migration failed\n");
      process.exit(MIGRATE_REFUSED_EXIT);
    },
  );
}
