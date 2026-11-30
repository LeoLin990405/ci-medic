// Developer tests for C2-MIG-01, C2-MIG-02, and C2-PRIV-01.
// Postgres execution is left for the PM. These cases use the SQL text and a fake client.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importAllOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const SECRET = "synthetic-db-secret";
const ABC_SHA256 = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";
const EMPTY_SHA256 = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";

const OTHER_TABLES = [
  "goals",
  "tasks",
  "goal_leases",
  "timers",
  "outbox",
  "cursors",
  "artifacts",
  "artifact_refs",
  "kill_requests",
  "kill_request_goals",
  "event_deliveries",
  "blob_leases",
  "host_heartbeats",
] as const;

interface Queryable {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: readonly Record<string, unknown>[] }>;
}

interface MigrationApi {
  listMigrationFiles(dir: string): {
    version: number;
    name: string;
    filename: string;
    sha256: string;
    text: string;
  }[];
  sha256Bytes(bytes: Uint8Array): string;
  applyMigrations(client: Queryable, files: readonly {
    version: number;
    name: string;
    filename: string;
    sha256: string;
    text: string;
  }[]): Promise<void>;
  runMigrate(options: {
    env: Readonly<Record<string, string | undefined>>;
    dir: string;
    connect: (url: string) => Promise<Queryable>;
  }): Promise<{ exitCode: number; message: string }>;
  startupDecision(
    files: readonly { version: number; sha256: string }[],
    applied: readonly { version: number; sha256: string }[],
    canMutate: boolean,
  ): { ok: true; current: string; latest: string; checksums_ok: true } | { ok: false; exitCode: 78; message: string };
  checkHostStartup(
    client: Queryable,
    files: readonly { version: number; sha256: string }[],
  ): Promise<{ current: string; latest: string; checksums_ok: boolean }>;
  APP_ROLE_MUTATE_SQL: string;
}

function api(): Promise<MigrationApi> {
  return importAllOrFail<MigrationApi>("src/infra/store/index.ts", [
    "listMigrationFiles",
    "sha256Bytes",
    "applyMigrations",
    "runMigrate",
    "startupDecision",
    "checkHostStartup",
    "APP_ROLE_MUTATE_SQL",
  ]);
}

function tableBody(sql: string, name: string): string {
  const match = new RegExp(`CREATE TABLE ${name} \\(([\\s\\S]*?)\\n\\);`).exec(sql);
  expect(match, `CREATE TABLE ${name}`).not.toBeNull();
  return match?.[1] ?? "";
}

function coded(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

it("C2-MIG-01 0001 contains proposal deltas, kind check, deliveries, and grants", () => {
  const path = repoPath("migrations/0001_init.sql");
  expect(existsSync(path), "migrations/0001_init.sql").toBe(true);
  const sql = readFileSync(path, "utf8");
  expect(sql).not.toMatch(/\bBEGIN\b/);
  expect(sql).not.toMatch(/\bCOMMIT\b/);
  expect(sql).not.toMatch(/CREATE ROLE/i);
  expect(sql).not.toMatch(/CREATE DATABASE/i);
  expect(sql).not.toMatch(/GRANT DELETE/i);
  expect(sql).not.toMatch(/GRANT TRUNCATE/i);
  expect(sql).not.toMatch(/GRANT ALL/i);

  const events = tableBody(sql, "events");
  for (const column of ["tenant_id", "goal_id", "goal_seq", "payload", "payload_sha256", "fingerprint", "idem_key", "prev_hash", "hash"]) {
    expect(events, `events.${column}`).toContain(column);
  }
  expect(events).toContain("UNIQUE (goal_id, idem_key)");

  const goals = tableBody(sql, "goals");
  for (const column of [
    "tenant_id", "request_hash", "target", "acceptance", "limits_snapshot", "flags_snapshot",
    "needs_turn", "projection_source", "last_hash", "last_seq", "kill_requested",
  ]) {
    expect(goals, `goals.${column}`).toContain(column);
  }
  expect(goals).toContain("projection_source text NOT NULL DEFAULT 'normal'");
  expect(goals).toContain("CHECK (projection_source IN ('normal', 'emergency'))");
  expect(goals).not.toMatch(/\bconstraints\b/);

  for (const name of ["goals", "events", "tasks", "goal_leases", "timers", "outbox", "cursors", "artifacts", "artifact_refs", "operator_audit", "kill_requests", "kill_request_goals", "event_deliveries", "dead_letters", "blob_leases", "host_heartbeats", "schema_migrations"]) {
    expect(tableBody(sql, name), `${name}.tenant_id`).toContain("tenant_id");
  }

  const leases = tableBody(sql, "goal_leases");
  expect(leases).toContain("epoch");
  expect(leases).toContain("holder");
  expect(leases).toContain("expires_at");

  const timers = tableBody(sql, "timers");
  expect(timers).toContain("PRIMARY KEY (goal_id, key)");
  expect(timers).toContain("generation");
  expect(timers).toContain("cancelled_at");

  const outbox = tableBody(sql, "outbox");
  for (const column of [
    "kind", "claim_token", "claim_expires_at", "last_claim_token", "last_outcome",
    "last_params_sha256", "fingerprint", "slot_held", "spawn_intent_at", "spawn_host",
    "error_code", "rearm_count",
  ]) {
    expect(outbox, `outbox.${column}`).toContain(column);
  }
  expect(outbox).toContain("CHECK (kind IN ('start_worker', 'stop_worker', 'run_review'))");

  const artifacts = tableBody(sql, "artifacts");
  expect(artifacts).toContain("written_at");
  expect(artifacts).not.toContain("goal_id");
  const refs = tableBody(sql, "artifact_refs");
  for (const column of ["tenant_id", "goal_id", "sha256", "kind"]) expect(refs).toContain(column);

  const kills = tableBody(sql, "kill_requests");
  for (const column of ["kill_id", "scope", "target", "actor", "state", "request_id", "created_at", "completed_at"]) {
    expect(kills, `kill_requests.${column}`).toContain(column);
  }
  expect(kills).not.toContain("members_fixed");
  expect(kills).not.toContain("'effective'");
  expect(kills).toContain("CHECK (scope IN ('goal', 'global'))");
  const members = tableBody(sql, "kill_request_goals");
  for (const column of ["kill_id", "goal_id", "processed_at"]) expect(members).toContain(column);

  const deliveries = tableBody(sql, "event_deliveries");
  for (const column of ["goal_id", "consumer", "goal_seq", "count", "first_at", "last_at"]) {
    expect(deliveries).toContain(column);
  }
  const letters = tableBody(sql, "dead_letters");
  for (const column of ["goal_id", "consumer", "goal_seq", "detector", "created_at"]) {
    expect(letters).toContain(column);
  }
  expect(tableBody(sql, "blob_leases")).toContain("leased_until");
  expect(tableBody(sql, "host_heartbeats")).toContain("beat_at");
  expect(sql).toContain("CREATE INDEX events_goal_ts ON events (goal_id, ts)");

  expect(sql).toContain("GRANT SELECT, INSERT ON TABLE events TO cimedic_app;");
  expect(sql).toContain("GRANT SELECT, INSERT ON TABLE operator_audit TO cimedic_app;");
  expect(sql).toContain("GRANT SELECT ON TABLE schema_migrations TO cimedic_app;");
  for (const name of OTHER_TABLES) {
    expect(sql).toContain(`GRANT SELECT, INSERT, UPDATE ON TABLE ${name} TO cimedic_app;`);
  }
  expect(sql).toContain("GRANT SELECT, INSERT ON TABLE dead_letters TO cimedic_app;");
  expect(sql).not.toContain("GRANT SELECT, INSERT, UPDATE ON TABLE dead_letters TO cimedic_app;");
});

it("C2-MIG-01 operator_audit.action has no SQL check", () => {
  const sql = readFileSync(repoPath("migrations/0001_init.sql"), "utf8");
  const audit = tableBody(sql, "operator_audit");
  for (const column of ["tenant_id", "id", "role", "action", "target", "request_id", "kill_id", "ts"]) {
    expect(audit, `operator_audit.${column}`).toContain(column);
  }
  expect(audit).not.toMatch(/\bCHECK\b/);
});

it("C2-MIG-01 migrate command is pinned to pg 8.23.1 and does not read DATABASE_URL", () => {
  const pkg = JSON.parse(readFileSync(repoPath("package.json"), "utf8")) as { dependencies?: Record<string, string> };
  expect(pkg.dependencies?.["pg"]).toBe("8.23.1");
  const pkgText = readFileSync(repoPath("package.json"), "utf8");
  expect(pkgText).toContain("src/migrate-main.ts");
  const mainPath = repoPath("src/migrate-main.ts");
  expect(existsSync(mainPath), "src/migrate-main.ts").toBe(true);
  const main = readFileSync(mainPath, "utf8");
  expect(main).toContain("MIGRATION_DATABASE_URL");
  expect(main).not.toContain('process.env["DATABASE_URL"]');
  expect(main).not.toContain("process.env.DATABASE_URL");
  expect(main).toContain("migrations");
  const shell = readFileSync(repoPath("src/infra/store/shell.ts"), "utf8");
  const postgres = readFileSync(repoPath("src/infra/store/postgres.ts"), "utf8");
  expect(postgres).toContain("checkHostStartup");
  expect(postgres).not.toContain("applyMigrations");
  expect(shell).not.toContain("applyMigrations");
});

it("C2-MIG-01a the migrate script exits 78 when the migration URL is absent", () => {
  const result = spawnSync("npm", ["--silent", "run", "migrate"], {
    cwd: repoPath("."),
    encoding: "utf8",
    timeout: 20000,
    env: {
      PATH: process.env["PATH"] ?? "/usr/bin:/bin",
      HOME: process.env["TMPDIR"] ?? "/tmp",
      DATABASE_URL: "postgres://app:x@127.0.0.1:1/never",
    },
  });
  expect(result.status).toBe(78);
  expect(result.stderr).toContain("MIGRATION_DATABASE_URL required");
  expect(result.stderr).not.toContain("postgres://app:x@127.0.0.1:1/never");
});

it("C2-MIG-01 listMigrationFiles hashes raw bytes in numeric order", async () => {
  const { listMigrationFiles, sha256Bytes } = await api();
  expect(sha256Bytes(new Uint8Array())).toBe(EMPTY_SHA256);
  expect(sha256Bytes(new TextEncoder().encode("abc"))).toBe(ABC_SHA256);
  const dir = tmp("files");
  writeFileSync(join(dir, "0002_add_col.sql"), "ALTER TABLE goals ADD COLUMN note text;\n");
  writeFileSync(join(dir, "0001_init.sql"), "abc");
  writeFileSync(join(dir, "README.md"), "skip");
  const files = listMigrationFiles(dir);
  expect(files.map((file) => file.version)).toEqual([1, 2]);
  expect(files[0]?.name).toBe("init");
  expect(files[0]?.sha256).toBe(ABC_SHA256);
  expect(files[0]?.text).toBe("abc");
  const raw = readFileSync(join(dir, "0002_add_col.sql"));
  expect(files[1]?.sha256).toBe(createHash("sha256").update(raw).digest("hex"));
  expect(files[1]?.sha256).not.toBe(ABC_SHA256);
});

it("C2-MIG-01a no-url exits 78 and does not connect DATABASE_URL", async () => {
  const { runMigrate } = await api();
  let called = false;
  const missing = await runMigrate({
    env: { DATABASE_URL: `postgres://app:${SECRET}@db/cimedic` },
    dir: "/tmp/not-read",
    connect: async () => {
      called = true;
      throw new Error("connected");
    },
  });
  expect(missing).toEqual({ exitCode: 78, message: "MIGRATION_DATABASE_URL required" });
  expect(called).toBe(false);
  expect(missing.message).not.toContain(SECRET);

  const dir = tmp("empty-migrate");
  const urls: string[] = [];
  const present = await runMigrate({
    env: {
      DATABASE_URL: `postgres://app:${SECRET}@db/cimedic`,
      MIGRATION_DATABASE_URL: "postgres://cimedic_owner@127.0.0.1:9/cimedic",
    },
    dir,
    connect: async (url) => {
      urls.push(url);
      return { async query() { return { rows: [] }; } };
    },
  });
  expect(present.exitCode).toBe(0);
  expect(urls).toEqual(["postgres://cimedic_owner@127.0.0.1:9/cimedic"]);
  expect(JSON.stringify(present)).not.toContain(SECRET);
});

it("C2-MIG-01a lock-timeout exits 78 before any migration statement", async () => {
  const { applyMigrations } = await api();
  const calls: string[] = [];
  const client: Queryable = {
    async query(sql) {
      calls.push(sql);
      if (sql.includes("pg_advisory_lock")) throw coded("55P03", `lock held ${SECRET}`);
      return { rows: [] };
    },
  };
  const refused = await applyMigrations(client, [{
    version: 1,
    name: "init",
    filename: "0001_init.sql",
    sha256: ABC_SHA256,
    text: "CREATE TABLE schema_migrations (version integer);",
  }]).then(() => null, (error: unknown) => error);
  expect(refused).toMatchObject({ exitCode: 78, message: "migration lock timeout" });
  expect(JSON.stringify(refused)).not.toContain(SECRET);
  expect(calls.some((sql) => sql === "BEGIN")).toBe(false);
  expect(calls[0]).toContain("lock_timeout");
  expect(calls[0]).toContain("30");
  expect(calls[1]).toContain("pg_advisory_lock");
  expect(calls[1]).toContain("cimedic:migrate");
});

it("C2-MIG-01a failed statement rolls back that version and keeps the earlier one", async () => {
  const { applyMigrations } = await api();
  const calls: string[] = [];
  const committed: { version: number; sha256: string }[] = [];
  let pending: { version: number; sha256: string } | null = null;
  let table = false;
  const client: Queryable = {
    async query(sql, params) {
      calls.push(sql);
      if (sql.startsWith("SET lock_timeout") || sql.startsWith("SELECT pg_advisory_lock")) return { rows: [] };
      if (sql.startsWith("SELECT version, sha256 FROM schema_migrations")) {
        if (!table) throw coded("42P01", "undefined_table");
        const version = params?.[0];
        const row = committed.find((item) => item.version === version);
        return { rows: row ? [row] : [] };
      }
      if (sql === "BEGIN") return { rows: [] };
      if (sql === "COMMIT") {
        if (pending) committed.push(pending);
        pending = null;
        table = true;
        return { rows: [] };
      }
      if (sql === "ROLLBACK") {
        pending = null;
        return { rows: [] };
      }
      if (sql.startsWith("INSERT INTO schema_migrations")) {
        pending = { version: Number(params?.[0]), sha256: String(params?.[2]) };
        return { rows: [] };
      }
      if (sql.includes("FAIL_SENTINEL")) throw coded("42601", `bad sql ${SECRET}`);
      return { rows: [] };
    },
  };
  const refused = await applyMigrations(client, [
    { version: 1, name: "init", filename: "0001_init.sql", sha256: "11", text: "CREATE TABLE schema_migrations (version integer);" },
    { version: 2, name: "bad", filename: "0002_bad.sql", sha256: "22", text: "FAIL_SENTINEL" },
  ]).then(() => null, (error: unknown) => error);
  expect(refused).toMatchObject({ exitCode: 78, message: "migration 0002 failed" });
  expect(JSON.stringify(refused)).not.toContain(SECRET);
  expect((refused as { cause?: unknown }).cause).toBeUndefined();
  expect(committed).toEqual([{ version: 1, sha256: "11" }]);
  expect(calls.filter((sql) => sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK")).toEqual([
    "BEGIN", "COMMIT", "BEGIN", "ROLLBACK",
  ]);
});

it("C2-MIG-01a checksum mismatch skips the body and a new file stays additive", async () => {
  const { applyMigrations } = await api();
  const calls: string[] = [];
  const committed = [{ version: 1, sha256: "stored-1" }];
  const client: Queryable = {
    async query(sql, params) {
      calls.push(sql);
      if (sql.startsWith("SET lock_timeout") || sql.startsWith("SELECT pg_advisory_lock")) return { rows: [] };
      if (sql.startsWith("SELECT version, sha256 FROM schema_migrations")) {
        if (params?.[0] !== undefined) {
          const row = committed.find((item) => item.version === params[0]);
          return { rows: row ? [row] : [] };
        }
        return { rows: committed };
      }
      if (sql === "BEGIN" || sql === "COMMIT" || sql === "ROLLBACK") return { rows: [] };
      if (sql.startsWith("INSERT INTO schema_migrations")) {
        committed.push({ version: Number(params?.[0]), sha256: String(params?.[2]) });
        return { rows: [] };
      }
      return { rows: [] };
    },
  };
  const mismatch = await applyMigrations(client, [
    { version: 1, name: "init", filename: "0001_init.sql", sha256: "file-1", text: "BODY_ONE" },
  ]).then(() => null, (error: unknown) => error);
  expect(mismatch).toMatchObject({ exitCode: 78, message: "migration 0001 checksum mismatch" });
  expect(calls.some((sql) => sql.includes("BODY_ONE"))).toBe(false);
  expect(committed).toEqual([{ version: 1, sha256: "stored-1" }]);

  calls.length = 0;
  await applyMigrations(client, [
    { version: 1, name: "init", filename: "0001_init.sql", sha256: "stored-1", text: "BODY_ONE" },
    { version: 2, name: "add", filename: "0002_add_col.sql", sha256: "file-2", text: "BODY_TWO" },
  ]);
  expect(calls.some((sql) => sql.includes("BODY_ONE"))).toBe(false);
  expect(calls.some((sql) => sql === "BODY_TWO")).toBe(true);
  expect(committed).toEqual([
    { version: 1, sha256: "stored-1" },
    { version: 2, sha256: "file-2" },
  ]);
});

it("C2-MIG-02a startup decision names behind, checksum, owner, and ok", async () => {
  const { startupDecision } = await api();
  expect(startupDecision(
    [{ version: 1, sha256: "aa" }, { version: 2, sha256: "bb" }],
    [{ version: 1, sha256: "aa" }],
    false,
  )).toEqual({ ok: false, exitCode: 78, message: "schema behind: 1 < 2" });
  expect(startupDecision(
    [{ version: 1, sha256: "aa" }],
    [{ version: 1, sha256: "zz" }],
    false,
  )).toEqual({ ok: false, exitCode: 78, message: "migration 0001 checksum mismatch" });
  expect(startupDecision(
    [{ version: 1, sha256: "aa" }],
    [{ version: 1, sha256: "aa" }],
    true,
  )).toEqual({ ok: false, exitCode: 78, message: "events table is writable by app role" });
  expect(startupDecision(
    [{ version: 1, sha256: "aa" }],
    [{ version: 1, sha256: "aa" }],
    false,
  )).toEqual({ ok: true, current: "1", latest: "1", checksums_ok: true });
});

it("C2-MIG-02 checkHostStartup reads status and never applies SQL", async () => {
  const { checkHostStartup, APP_ROLE_MUTATE_SQL } = await api();
  expect(APP_ROLE_MUTATE_SQL).toContain("has_table_privilege");
  for (const word of ["UPDATE", "DELETE", "TRUNCATE", "events", "operator_audit"]) {
    expect(APP_ROLE_MUTATE_SQL).toContain(word);
  }
  const sqls: string[] = [];
  const status = await checkHostStartup({
    async query(sql) {
      sqls.push(sql);
      if (sql.includes("CREATE") || sql.includes("INSERT") || sql === "BEGIN") throw new Error("host migrated");
      if (sql.startsWith("SELECT version, sha256 FROM schema_migrations")) {
        return { rows: [{ version: 1, sha256: "aa" }] };
      }
      if (sql === APP_ROLE_MUTATE_SQL) return { rows: [{ can_mutate: false }] };
      throw new Error(`unexpected ${sql}`);
    },
  }, [{ version: 1, sha256: "aa" }]);
  expect(status).toEqual({ current: "1", latest: "1", checksums_ok: true });

  await expect(checkHostStartup({
    async query(sql) {
      if (sql.startsWith("SELECT version, sha256 FROM schema_migrations")) throw coded("42P01", "missing");
      throw new Error(sql);
    },
  }, [{ version: 1, sha256: "aa" }])).rejects.toMatchObject({
    exitCode: 78,
    message: "schema missing",
  });

  await expect(checkHostStartup({
    async query(sql) {
      if (sql.startsWith("SELECT version, sha256 FROM schema_migrations")) {
        return { rows: [{ version: 1, sha256: "aa" }] };
      }
      if (sql === APP_ROLE_MUTATE_SQL) return { rows: [{ can_mutate: true }] };
      throw new Error(sql);
    },
  }, [{ version: 1, sha256: "aa" }])).rejects.toMatchObject({
    message: "events table is writable by app role",
  });
});
