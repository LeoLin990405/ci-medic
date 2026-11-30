// Disposable databases for the C2 acceptance tests (tasks.md T1 "测试辅助"): on the Postgres
// behind GATE_DATABASE_URL, create `cimedic_t_<random>` owned by `cimedic_owner`, migrate it
// with `npm run migrate` as the owner, and connect as `cimedic_app`. Without GATE_DATABASE_URL
// the case fails (C1 convention: no skip). Every database is dropped by `cleanup()`.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { REPO_ROOT, repoPath } from "../repo.js";
import { run, type RunResult } from "../proc.js";
import { synth } from "../synth.js";
import { ident, lit, pgConnect, type PgSession } from "./pg.js";

export const OWNER_ROLE = "cimedic_owner";
export const APP_ROLE = "cimedic_app";

/** Test-only role password, assembled at run time (never a committed literal). */
const rolePassword = () => synth.filler("c2-test-role-password", 24, "abcdefghijklmnopqrstuvwxyz0123456789");

export function gateDatabaseUrl(): string {
  const url = process.env.GATE_DATABASE_URL;
  if (!url || !/^postgres(ql)?:\/\//.test(url)) throw new Error("GATE_DATABASE_URL required (C2 cases need a disposable Postgres)");
  return url;
}

export function urlFor(base: string, user: string, password: string, database: string): string {
  const u = new URL(base);
  u.username = encodeURIComponent(user);
  u.password = encodeURIComponent(password);
  u.pathname = `/${database}`;
  return u.toString();
}

export interface TestDb {
  name: string;
  adminUrl: string;
  ownerUrl: string;
  appUrl: string;
  /** Session as the owner role on this database (tampering, inspection). */
  owner: PgSession;
  /** A new session as the app role on this database. */
  app(applicationName?: string): Promise<PgSession>;
  /** A new session as the owner role on this database. */
  ownerSession(applicationName?: string): Promise<PgSession>;
  count(sql: string): Promise<number>;
}

const live: Array<{ db: TestDb; sessions: PgSession[] }> = [];

async function ensureRoles(admin: PgSession): Promise<void> {
  const pw = rolePassword();
  for (const role of [OWNER_ROLE, APP_ROLE]) {
    await admin.query(
      `DO $$ BEGIN CREATE ROLE ${ident(role)} LOGIN PASSWORD ${lit(pw)}; EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$`,
    );
    await admin.query(`ALTER ROLE ${ident(role)} LOGIN PASSWORD ${lit(pw)}`);
  }
}

/** Creates an empty database `cimedic_t_<random>` owned by the owner role (not migrated). */
export async function createTestDb(): Promise<TestDb> {
  const base = gateDatabaseUrl();
  const admin = await pgConnect(base);
  const name = `cimedic_t_${randomBytes(6).toString("hex")}`;
  try {
    await ensureRoles(admin);
    await admin.query(`CREATE DATABASE ${ident(name)} OWNER ${ident(OWNER_ROLE)}`);
    await admin.query(`REVOKE ALL ON DATABASE ${ident(name)} FROM PUBLIC`);
    await admin.query(`GRANT CONNECT, TEMPORARY ON DATABASE ${ident(name)} TO ${ident(APP_ROLE)}`);
  } finally {
    admin.close();
  }
  const pw = rolePassword();
  const ownerUrl = urlFor(base, OWNER_ROLE, pw, name);
  const appUrl = urlFor(base, APP_ROLE, pw, name);
  const sessions: PgSession[] = [];
  const owner = await pgConnect(ownerUrl, { applicationName: "c2-test-owner" });
  sessions.push(owner);
  const db: TestDb = {
    name,
    adminUrl: base,
    ownerUrl,
    appUrl,
    owner,
    async app(applicationName = "c2-test-app") {
      const s = await pgConnect(appUrl, { applicationName });
      sessions.push(s);
      return s;
    },
    async ownerSession(applicationName = "c2-test-owner") {
      const s = await pgConnect(ownerUrl, { applicationName });
      sessions.push(s);
      return s;
    },
    async count(sql: string) {
      return Number((await owner.scalar(sql)) ?? 0);
    },
  };
  live.push({ db, sessions });
  return db;
}

export function requireMigrateScript(): void {
  const pkg = JSON.parse(readFileSync(repoPath("package.json"), "utf8")) as { scripts?: Record<string, string> };
  if (!pkg.scripts?.migrate) throw new Error("missing module package.json scripts.migrate");
}

/**
 * `npm run migrate [-- <migrationsDir>]` with only MIGRATION_DATABASE_URL (C2-MIG-01).
 */
export function migrate(db: Pick<TestDb, "ownerUrl">, opts: { migrationsDir?: string; env?: Record<string, string>; timeoutMs?: number; home?: string } = {}): RunResult {
  requireMigrateScript();
  const args = ["--silent", "run", "migrate", ...(opts.migrationsDir ? ["--", opts.migrationsDir] : [])];
  return run("npm", args, {
    cwd: REPO_ROOT,
    timeoutMs: opts.timeoutMs ?? 120_000,
    env: {
      PATH: process.env.PATH ?? "/usr/bin:/bin",
      HOME: opts.home ?? process.env.TMPDIR ?? "/tmp",
      npm_config_update_notifier: "false",
      MIGRATION_DATABASE_URL: db.ownerUrl,
      ...(opts.env ?? {}),
    },
  });
}

/** Creates a database and migrates it; fails the case if the migration does not exit 0. */
export async function migratedDb(): Promise<TestDb> {
  requireMigrateScript();
  const db = await createTestDb();
  const r = migrate(db);
  if (r.code !== 0) throw new Error(`npm run migrate exited ${r.code}: ${r.stderr.slice(0, 500)}`);
  return db;
}

/** Closes every session and drops every database created since the last call. */
export async function dropTestDbs(): Promise<void> {
  const items = live.splice(0);
  if (items.length === 0) return;
  for (const { sessions } of items) for (const s of sessions) s.close();
  const admin = await pgConnect(gateDatabaseUrl());
  try {
    for (const { db } of items) await admin.query(`DROP DATABASE IF EXISTS ${ident(db.name)} WITH (FORCE)`);
  } finally {
    admin.close();
  }
}
