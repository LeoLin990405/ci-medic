// Developer test for the `npm run migrate` command line (src/infra/store/postgres/migrate-cli.ts):
// the Compose `migrate` service -> C2 runner seam. No server is needed. The client is a fake that
// answers the runner's `schema_migrations` statements, and the child processes spawned here are all
// refused before any connection is opened.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importAllOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";
import { synth } from "../../helpers/synth.js";

const tmp = useTmpDirs();
const CLI = "src/infra/store/postgres/migrate-cli.ts";

// Assembled at run time (the H-02 convention): no credential-shaped literal is committed.
const OWNER_PASSWORD = synth.urlPassword("migrate-cli-owner");
const APP_PASSWORD = synth.urlPassword("migrate-cli-app");
const OWNER_URL = ["postgres://cimedic_owner:", OWNER_PASSWORD, "@127.0.0.1:9/cimedic"].join("");
const APP_URL = ["postgres://cimedic_app:", APP_PASSWORD, "@127.0.0.1:1/never"].join("");

interface Queryable {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: readonly Record<string, unknown>[] }>;
  end?(): Promise<void>;
}
interface SqlFile { version: number; name: string; filename: string; sha256: string }
interface Preparation { kind: "run" | "help" | "usage-error"; dir?: string; exitCode?: number; message?: string }
interface Outcome { exitCode: number; message: string }
interface Deps { run: (options: unknown) => Promise<Outcome>; connect: (url: string) => Promise<Queryable> }
interface CliApi {
  prepareMigrateArgs(argv: readonly string[]): Preparation;
  migrateCli(argv: readonly string[], env: Readonly<Record<string, string | undefined>>, deps: Deps): Promise<Outcome>;
  runMigrate(options: unknown): Promise<Outcome>;
  listMigrationFiles(dir: string): SqlFile[];
  MIGRATE_DEFAULT_DIR: string;
  MIGRATE_REFUSED_EXIT: number;
  MIGRATE_USAGE_EXIT: number;
}

/** Answers the runner's statements against an in-memory `schema_migrations`. Bodies succeed unless `failOn` matches. */
function fakeSchema(applied: Map<number, string>, failOn: RegExp | null) {
  const calls: { sql: string; params?: readonly unknown[] }[] = [];
  let ended = 0;
  const client: Queryable = {
    async query(sql, params = []) {
      calls.push({ sql, params });
      if (sql.startsWith("SET lock_timeout") || sql.startsWith("SELECT pg_advisory_lock")) return { rows: [] };
      if (sql.startsWith("SELECT version, sha256 FROM schema_migrations")) {
        const version = Number(params[0]);
        const sha256 = applied.get(version);
        return { rows: sha256 === undefined ? [] : [{ version, sha256 }] };
      }
      if (sql.startsWith("INSERT INTO schema_migrations")) {
        applied.set(Number(params[0]), String(params[2]));
        return { rows: [] };
      }
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
      // Anything else is a migration body. The driver error carries the password on purpose.
      if (failOn !== null && failOn.test(sql)) {
        throw Object.assign(new Error(`syntax error near ${OWNER_PASSWORD}`), { code: "42601" });
      }
      return { rows: [] };
    },
    async end() {
      ended += 1;
    },
  };
  return { client, calls, ended: () => ended };
}

it("migrate-cli: a missing URL fails closed, an up-to-date schema exits 0, a failed migration exits non-zero", async () => {
  // Loaded through the store barrel, so this also pins the clean export.
  const api = await importAllOrFail<CliApi>("src/infra/store/index.ts", [
    "prepareMigrateArgs", "migrateCli", "runMigrate", "listMigrationFiles",
    "MIGRATE_DEFAULT_DIR", "MIGRATE_REFUSED_EXIT", "MIGRATE_USAGE_EXIT",
  ]);
  expect(api.MIGRATE_REFUSED_EXIT, "the refused exit code is the runner's 78").toBe(78);
  expect(api.MIGRATE_USAGE_EXIT, "a usage error has its own exit code").toBe(64);

  const urls: string[] = [];
  let connects = 0;
  const deps = (client: Queryable): Deps => ({
    run: api.runMigrate,
    connect: async (url) => {
      connects += 1;
      urls.push(url);
      return client;
    },
  });
  const idle = fakeSchema(new Map(), null);

  // A. Missing migration URL: refused before any connection, even with an app URL present (C2-MIG-01).
  const missing = await api.migrateCli([], { DATABASE_URL: APP_URL }, deps(idle.client));
  expect(missing, "A no URL exits 78 with the runner's message").toEqual({ exitCode: 78, message: "MIGRATION_DATABASE_URL required" });
  expect(connects, "A nothing is connected without the migration URL").toBe(0);
  expect(JSON.stringify(missing), "A the app URL never reaches the result").not.toContain(APP_PASSWORD);
  const blank = await api.migrateCli([], { MIGRATION_DATABASE_URL: "   ", DATABASE_URL: APP_URL }, deps(idle.client));
  expect(blank, "A a blank migration URL is still refused").toEqual({ exitCode: 78, message: "MIGRATION_DATABASE_URL required" });
  expect(connects, "A still nothing connected").toBe(0);

  // B. Arguments: help, usage errors, and the ways to name the directory.
  const dirs = (argv: readonly string[]): string => {
    const prepared = api.prepareMigrateArgs(argv);
    return prepared.kind === "run" ? prepared.dir : prepared.kind;
  };
  expect(api.prepareMigrateArgs([]), "B default directory").toEqual({ kind: "run", dir: api.MIGRATE_DEFAULT_DIR });
  expect(api.MIGRATE_DEFAULT_DIR, "B the default is migrations/").toBe("migrations");
  expect(dirs(["--"]), "B a lone -- keeps the default").toBe("migrations");
  expect(dirs(["--dir", "x"]), "B --dir <dir> (the tester assumption in tests/helpers/c2/db.ts)").toBe("x");
  expect(dirs(["--dir=x"]), "B --dir=<dir>").toBe("x");
  expect(dirs(["x"]), "B bare <dir> (what src/migrate-main.ts read)").toBe("x");
  expect(dirs(["--dir", "x", "x"]), "B the same directory twice is one directory").toBe("x");
  expect(api.prepareMigrateArgs(["--help"]), "B help").toEqual({ kind: "help" });
  expect(api.prepareMigrateArgs(["--dir", "--help"]), "B --dir does not swallow --help").toEqual({ kind: "usage-error", exitCode: 64, message: "--dir requires a directory path" });
  expect(api.prepareMigrateArgs(["--dir"]), "B --dir without a value").toEqual({ kind: "usage-error", exitCode: 64, message: "--dir requires a directory path" });
  expect(api.prepareMigrateArgs(["--dir", "a", "b"]), "B two different directories").toEqual({ kind: "usage-error", exitCode: 64, message: "--dir and the bare directory disagree" });
  const usage = await api.migrateCli(["--force", "drop-all"], { MIGRATION_DATABASE_URL: OWNER_URL }, deps(idle.client));
  expect(usage, "B an unknown option exits 64").toEqual({ exitCode: 64, message: "unknown option (run with --help)" });
  expect(usage.message, "B the offending token is not echoed").not.toContain("drop-all");
  expect(connects, "B a usage error connects nothing").toBe(0);
  const help = await api.migrateCli(["--help"], {}, deps(idle.client));
  expect(help, "B help exits 0").toEqual({ exitCode: 0, message: "" });
  expect(connects, "B help connects nothing").toBe(0);

  // C. Up to date: every real migration is already recorded with its checksum, so nothing is applied.
  const files = api.listMigrationFiles(repoPath("migrations"));
  expect(files.length, "C the real migrations directory is read").toBeGreaterThan(0);
  const current = fakeSchema(new Map(files.map((file) => [file.version, file.sha256] as const)), null);
  const ok = await api.migrateCli([], { MIGRATION_DATABASE_URL: OWNER_URL, DATABASE_URL: APP_URL }, deps(current.client));
  expect(ok, "C exit 0 with no message").toEqual({ exitCode: 0, message: "" });
  expect(urls, "C exactly the migration URL is connected, once").toEqual([OWNER_URL]);
  expect(current.ended(), "C the client is closed once").toBe(1);
  const stmts = current.calls.map((call) => call.sql);
  expect(stmts[0] ?? "", "C lock timeout first").toContain("lock_timeout");
  expect(stmts[1] ?? "", "C advisory lock second").toContain("cimedic:migrate");
  expect(stmts.slice(2), "C then one status read per migration").toEqual(files.map(() => "SELECT version, sha256 FROM schema_migrations WHERE version = $1"));
  expect(stmts.filter((sql) => sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK"), "C no transaction for a current schema").toEqual([]);

  // D. A failing statement: that version is rolled back, nothing is committed, the exit is non-zero.
  const failing = fakeSchema(new Map(), /CREATE TABLE/);
  const refused = await api.migrateCli([], { MIGRATION_DATABASE_URL: OWNER_URL }, deps(failing.client));
  const first = files[0];
  expect(first, "D the first migration").toBeDefined();
  expect(refused.exitCode, "D non-zero").toBe(78);
  expect(refused.message, "D names the version, not the driver error").toBe(`migration ${String(first?.version ?? 0).padStart(4, "0")} failed`);
  const failingStmts = failing.calls.map((call) => call.sql);
  expect(failingStmts.includes("ROLLBACK"), "D rolled back").toBe(true);
  expect(failingStmts.includes("COMMIT"), "D nothing committed").toBe(false);
  expect(failing.ended(), "D the client is still closed").toBe(1);
  expect(JSON.stringify(refused), "D no password or driver text in the result").not.toContain(OWNER_PASSWORD);

  // E. --dir routes to that directory, and a missing directory is refused before connecting.
  const before = connects;
  const emptyDir = tmp("migrate-cli-empty");
  const empty = fakeSchema(new Map(), null);
  const routed = await api.migrateCli(["--dir", emptyDir], { MIGRATION_DATABASE_URL: OWNER_URL }, deps(empty.client));
  expect(routed, "E an empty directory applies nothing and exits 0").toEqual({ exitCode: 0, message: "" });
  expect(empty.calls.some((call) => call.sql === "BEGIN"), "E no transaction for an empty directory").toBe(false);
  const absent = await api.migrateCli(["--dir", join(emptyDir, "absent")], { MIGRATION_DATABASE_URL: OWNER_URL }, deps(empty.client));
  expect(absent, "E a missing directory is refused").toEqual({ exitCode: 78, message: "migrations directory missing" });
  expect(connects, "E a missing directory is refused before connecting").toBe(before + 1);

  // F. The standalone entry under plain node, and the C2-MIG-01 rule on the source itself.
  const source = readFileSync(repoPath(CLI), "utf8");
  expect(source, "F reads the migration URL").toContain('process.env["MIGRATION_DATABASE_URL"]');
  expect(source, "F never reads the app URL (bracket form)").not.toContain('process.env["DATABASE_URL"]');
  expect(source, "F never reads the app URL (dot form)").not.toContain("process.env.DATABASE_URL");
  // A clean environment: the child cannot find a migration URL anywhere.
  const childEnv = { PATH: process.env["PATH"] ?? "/usr/bin:/bin", HOME: process.env["TMPDIR"] ?? "/tmp", DATABASE_URL: APP_URL };
  const child = (args: readonly string[]) => spawnSync(
    process.execPath,
    ["--experimental-strip-types", repoPath(CLI), ...args],
    { cwd: repoPath("."), encoding: "utf8", timeout: 20000, env: childEnv },
  );
  const noUrl = child([]);
  expect(noUrl.status, `F exit 78 without the migration URL\n${noUrl.stderr}`).toBe(78);
  expect(noUrl.stderr, "F names the missing variable").toContain("MIGRATION_DATABASE_URL required");
  expect(noUrl.stderr, "F never echoes the app URL").not.toContain(APP_PASSWORD);
  expect(noUrl.stdout, "F nothing on stdout for a refusal").toBe("");
  const usageChild = child(["--force"]);
  expect(usageChild.status, `F a usage error exits 64\n${usageChild.stderr}`).toBe(64);
  expect(usageChild.stderr, "F the usage text follows the error").toContain("usage:");
  const helpChild = child(["--help"]);
  expect(helpChild.status, `F help exits 0\n${helpChild.stderr}`).toBe(0);
  expect(helpChild.stdout, "F the usage text names the one variable read").toContain("MIGRATION_DATABASE_URL");
});
