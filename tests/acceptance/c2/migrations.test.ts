import { cpSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { requireFile, REPO_ROOT } from "../../helpers/repo.js";
import { run, runAsync } from "../../helpers/proc.js";
import { createTestDb, migrate, migratedDb, requireMigrateScript, type TestDb } from "../../helpers/c2/db.js";
import { DB_CASE_MS, loadFactory, storeConfig, useC2 } from "../../helpers/c2/store.js";
import { draft, newTask } from "../../helpers/c2/builders.js";
import { append, expectFailure, makeGoal, makeStop, claim, tableCount } from "../../helpers/c2/workflow.js";

const c2 = useC2();
const rows = (names: string[]) => names.map((row) => ({ row }));
const envFor = (db: TestDb) => ({ PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.TMPDIR ?? "/tmp", npm_config_update_notifier: "false", MIGRATION_DATABASE_URL: db.ownerUrl });

const MIG1 = "C2-MIG-01a migration runs";
it.each(rows(["concurrent", "failed", "no-url", "lock-timeout", "additive"]))(`Scenario: ${MIG1} [$row]`, async ({ row }) => {
  await loadFactory();
  requireMigrateScript();
  if (row === "no-url") {
    const r = run("npm", ["--silent", "run", "migrate"], { cwd: REPO_ROOT, timeoutMs: 10000, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: process.env.TMPDIR ?? "/tmp", DATABASE_URL: "postgres://app:x@127.0.0.1:1/never" } });
    expect(r.code).toBe(78);
    expect(r.stderr).toContain("MIGRATION_DATABASE_URL required");
    return;
  }
  const db = await createTestDb();
  if (row === "concurrent") {
    const args = ["--silent", "run", "migrate"];
    const [a, b] = await Promise.all([runAsync("npm", args, { cwd: REPO_ROOT, env: envFor(db), timeoutMs: 120000 }), runAsync("npm", args, { cwd: REPO_ROOT, env: envFor(db), timeoutMs: 120000 })]);
    expect([a.code, b.code], a.stderr + b.stderr).toEqual([0, 0]);
    const versions = await db.owner.query("SELECT version, count(*) FROM schema_migrations GROUP BY version");
    expect(versions.rows.every((r) => r.count === "1")).toBe(true);
  } else if (row === "lock-timeout") {
    const held = await db.ownerSession("c2-migration-lock");
    await held.query("SELECT pg_advisory_lock(hashtext('cimedic:migrate'))");
    const started = Date.now();
    const r = migrate(db, { timeoutMs: 45000 });
    expect(r.code).toBe(78);
    expect(Date.now() - started).toBeGreaterThanOrEqual(25000);
    expect(Date.now() - started).toBeLessThan(40000);
    expect(r.stderr).toContain("migration lock timeout");
    expect(await db.owner.scalar("SELECT to_regclass('public.schema_migrations') IS NULL")).toBe("t");
    held.close();
  } else {
    const source = requireFile("migrations");
    const dir = c2.tmp(`mig01-${row}`);
    const migrations = join(dir, "migrations");
    cpSync(source, migrations, { recursive: true });
    if (row === "failed") {
      const latest = Math.max(...readdirSync(migrations).map((file) => Number(/^([0-9]{4})_/.exec(file)?.[1] ?? 0)));
      const failedVersion = latest + 1;
      const failedFile = join(migrations, `${String(failedVersion).padStart(4, "0")}_bad.sql`);
      writeFileSync(failedFile, "INSERT INTO table_that_does_not_exist VALUES (1);\n");
      const first = migrate(db, { migrationsDir: migrations });
      expect(first.code).toBe(78);
      expect(first.stderr).toContain(`migration ${String(failedVersion).padStart(4, "0")} failed`);
      expect(await db.count("SELECT count(*) FROM schema_migrations")).toBe(latest);
      expect(await db.owner.scalar("SELECT max(version) FROM schema_migrations")).toBe(String(latest));
      writeFileSync(failedFile, "SELECT 1;\n");
      expect(migrate(db, { migrationsDir: migrations }).code).toBe(0);
      expect(await db.owner.scalar("SELECT max(version) FROM schema_migrations")).toBe(String(failedVersion));
    } else {
      for (const file of readdirSync(migrations) as string[]) if (!file.startsWith("0001_")) rmSync(join(migrations, file));
      expect(migrate(db, { migrationsDir: migrations }).code).toBe(0);
      const file = join(migrations, readdirSync(migrations).find((f: string) => f.startsWith("0001_")));
      const beforeFile = readFileSync(file);
      const beforeRow = await db.owner.scalar("SELECT sha256 FROM schema_migrations ORDER BY version LIMIT 1");
      writeFileSync(join(migrations, "0002_add_col.sql"), "ALTER TABLE goals ADD COLUMN acceptance_probe text;\n");
      expect(migrate(db, { migrationsDir: migrations }).code).toBe(0);
      expect(readFileSync(file)).toEqual(beforeFile);
      expect(await db.owner.scalar("SELECT sha256 FROM schema_migrations ORDER BY version LIMIT 1")).toBe(beforeRow);
    }
  }
}, 120000);

const MIG2 = "C2-MIG-02a start-up check outcomes";
it.each(rows(["behind", "checksum", "owner", "ok"]))(`Scenario: ${MIG2} [$row]`, async ({ row }) => {
  const F = await loadFactory();
  if (row === "ok") {
    const ctx = await c2.setup({ noStart: true });
    await ctx.store.start();
    expect(await ctx.store.migrationStatus()).toMatchObject({ checksums_ok: true });
    const status = await ctx.store.migrationStatus();
    expect(status.current).toBe(status.latest);
    return;
  }
  if (row === "owner") {
    const ctx = await c2.setup({ noStart: true, databaseUrl: undefined });
    const store = F.create("postgres", storeConfig({ appUrl: ctx.db.ownerUrl }, { dataDir: ctx.dataDir }));
    const e = await expectFailure("events table is writable by app role", () => store.start());
    expect(e.error.exitCode ?? e.error.exit_code).toBe(78);
    expect(await tableCount(ctx, "goal_leases")).toBe(0);
    expect(await tableCount(ctx, "outbox")).toBe(0);
    return;
  }
  const db = await createTestDb();
  const dir = c2.tmp(`mig02-${row}`);
  const migrations = join(dir, "migrations");
  cpSync(requireFile("migrations"), migrations, { recursive: true });
  const files = readdirSync(migrations) as string[];
  const first = files.find((f) => f.startsWith("0001_"));
  for (const file of files) if (file !== first) rmSync(join(migrations, file));
  expect(migrate(db, { migrationsDir: migrations }).code).toBe(0);
  if (row === "behind") writeFileSync(join(migrations, "0002_next.sql"), "SELECT 1;\n");
  else {
    const path = join(migrations, first);
    writeFileSync(path, readFileSync(path).toString("utf8") + "\n-- one byte changed\n");
  }
  const dataDir = c2.tmp("mig02-data");
  const store = F.create("postgres", storeConfig(db, { dataDir }), { migrationsDir: migrations, hooks: {} });
  const e = await expectFailure(row === "behind" ? "schema behind: 1 < 2" : "migration 0001 checksum mismatch", () => store.start());
  expect(e.error.exitCode ?? e.error.exit_code).toBe(78);
  expect(await db.count("SELECT count(*) FROM goal_leases")).toBe(0);
  expect(await db.count("SELECT count(*) FROM outbox")).toBe(0);
}, DB_CASE_MS);

const PRIV = "C2-PRIV-01a privilege checks";
it.each(rows(["events", "migrations", "other", "owner", "app"]))(`Scenario: ${PRIV} [$row]`, async ({ row }) => {
  const F = await loadFactory();
  const ctx = await c2.setup();
  if (row === "owner") {
    const store = c2.track(F.create("postgres", storeConfig({ appUrl: ctx.db.ownerUrl }, { dataDir: ctx.dataDir })));
    expect(await ctx.db.owner.scalar("SELECT has_table_privilege('events', 'UPDATE, DELETE, TRUNCATE')")).toBe("t");
    await expectFailure("events table is writable by app role", () => store.start());
    return;
  }
  if (row === "app") {
    expect(await ctx.store.appRoleCanMutateEvents()).toBe(false);
    return;
  }
  const app = await ctx.db.app();
  const statements = row === "events" ? ["UPDATE events SET actor = actor", "DELETE FROM events", "TRUNCATE events"] : row === "migrations" ? ["UPDATE schema_migrations SET sha256 = '0'", "INSERT INTO schema_migrations VALUES (9999, 'acceptance_probe', repeat('a', 64), clock_timestamp())"] : ["DROP TABLE events", "DELETE FROM outbox", "DELETE FROM timers"];
  for (const sql of statements) {
    const e = await expectFailure(row === "other" && sql.startsWith("DROP") ? /./ : "42501", () => app.query(sql));
    if (row !== "other" || !sql.startsWith("DROP")) expect(e.error.code).toBe("42501");
  }
  app.close();
}, DB_CASE_MS);

const NOTIFY = "C2-NOTIFY-01a doorbell timing";
it.each(rows(["goal", "commands", "rearm", "reconnect"]))(`Scenario: ${NOTIFY} [$row]`, async ({ row }) => {
  const ctx = await c2.setup({ appName: "c2-notify" });
  const g = await makeGoal(ctx);
  if (row === "reconnect") {
    let notify!: () => void;
    const signal = new Promise<void>((resolve) => { notify = resolve; });
    const unsubscribe = await ctx.store.subscribe("goal_events", notify);
    c2.onCleanup(unsubscribe);
    const observer = await ctx.db.app("c2-listener-observer");
    const listenerFilter = "FROM pg_stat_activity WHERE datname = current_database() AND query = 'LISTEN commands_ready'";
    const pid = Number(await observer.scalar(`SELECT pid ${listenerFilter}`));
    expect(pid).toBeGreaterThan(0);
    expect(await observer.scalar(`SELECT pg_terminate_backend(pid) ${listenerFilter} AND pid = ${pid}`)).toBe("t");
    await expect.poll(() => observer.scalar(`SELECT count(*) ${listenerFilter} AND pid <> ${pid}`), {
      timeout: 3000,
    }).toBe("1");
    const started = Date.now();
    await append(g, [draft("agent.turn.started", { cause: g.cause })]);
    await signal;
    expect(Date.now() - started).toBeLessThan(3000);
    return;
  }
  if (row === "goal") {
    const signal = new Promise<string>((resolve) => { void ctx.store.subscribe("goal_events", (id: string) => resolve(id)); });
    const started = Date.now();
    await append(g, [draft("agent.turn.started", { cause: g.cause })]);
    expect(await signal).toBe(g.id);
    expect(Date.now() - started).toBeLessThan(500);
    return;
  }
  const signal = new Promise<void>((resolve) => { void ctx.store.subscribe("commands_ready", () => resolve()); });
  const stop = await makeStop(g, newTask());
  if (row === "commands") {
    const started = Date.now();
    await signal;
    expect(Date.now() - started).toBeLessThan(100);
  } else {
    await signal;
    const claimed = await claim(stop);
    await ctx.store.completeCommand(stop.outbox, claimed.claim_token, []);
    const rearmSignal = new Promise<void>((resolve) => { void ctx.store.subscribe("commands_ready", () => resolve()); });
    const started = Date.now();
    await makeStop(g, stop.task);
    await rearmSignal;
    expect(Date.now() - started).toBeLessThan(100);
  }
}, DB_CASE_MS);
