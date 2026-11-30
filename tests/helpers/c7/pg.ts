// Postgres for the C7 acceptance tests.
//
// The database comes from `GATE_DATABASE_URL`, the per-run Postgres the gate passes to candidate
// containers (C1-GATE-07; the C4 test assembly uses the same convention). A case that needs
// Postgres fails with `postgres environment missing` when it is absent; it never skips.
//
// Provisioning (assumptions are listed in the tester report): one migrated template database per
// test process is cloned per case; `npm run migrate` (C2-MIG-01) applies the schema with
// `MIGRATION_DATABASE_URL`; the application role is `cimedic_app` (R38a). Table and column names
// used in the SQL below are the ones the C7 and C2 specs name; they are kept in one place so a
// difference in C2's schema is a one-line fix here, not a rewrite of the cases.
import { createHash, createHmac, pbkdf2Sync, randomBytes, timingSafeEqual } from "node:crypto";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../proc.js";
import { REPO_ROOT, requireFile } from "../repo.js";
import { npmScript } from "./entries.js";

export const APP_ROLE = "cimedic_app";
export const GATE_DATABASE_URL = "GATE_DATABASE_URL";

export class PgError extends Error {
  code: string | undefined;
  constructor(message: string, code?: string) {
    super(message);
    this.name = "PgError";
    this.code = code;
  }
}

export type PgRow = Record<string, string | null>;

export interface PgClient {
  query(sql: string): Promise<PgRow[]>;
  close(): Promise<void>;
}

interface PgMsg {
  type: string;
  body: Buffer;
}

interface Conn {
  sock: net.Socket;
  next(): Promise<PgMsg>;
  send(type: string | null, body: Buffer): void;
}

const cstr = (s: string): Buffer => Buffer.from(`${s}\0`, "utf8");
const hmac = (k: Buffer, s: string): Buffer => createHmac("sha256", k).update(s).digest();

function connect(url: URL): Promise<Conn> {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ host: url.hostname, port: Number(url.port || 5432) });
    let buf = Buffer.alloc(0);
    let failure: Error | null = null;
    const waiters: Array<(m: PgMsg) => void> = [];
    const failWaiters = (err: Error): void => {
      failure = err;
      for (const w of waiters.splice(0)) w({ type: "!", body: Buffer.from(err.message, "utf8") });
    };
    const pump = (): void => {
      while (waiters.length && buf.length >= 5) {
        const len = buf.readInt32BE(1);
        if (buf.length < len + 1) return;
        const msg: PgMsg = { type: String.fromCharCode(buf[0]), body: buf.subarray(5, len + 1) };
        buf = buf.subarray(len + 1);
        (waiters.shift() as (m: PgMsg) => void)(msg);
      }
    };
    sock.on("data", (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      pump();
    });
    sock.on("error", failWaiters);
    sock.on("close", () => failWaiters(new PgError("connection closed")));
    sock.once("connect", () =>
      resolve({
        sock,
        next: () =>
          new Promise<PgMsg>((res, rej) => {
            if (failure) {
              rej(failure);
              return;
            }
            waiters.push((m) => (m.type === "!" ? rej(new PgError(m.body.toString("utf8"))) : res(m)));
            pump();
          }),
        send: (type, body) => {
          const head = Buffer.alloc(type ? 5 : 4);
          if (type) {
            head.write(type, 0);
            head.writeInt32BE(body.length + 4, 1);
          } else head.writeInt32BE(body.length + 4, 0);
          sock.write(Buffer.concat([head, body]));
        },
      }),
    );
    sock.once("error", reject);
  });
}

const pgError = (m: PgMsg): PgError => new PgError(`pg error: ${m.body.toString("utf8").replace(/\0/g, " ")}`);

function parseRowDescription(body: Buffer): string[] {
  const n = body.readInt16BE(0);
  let off = 2;
  const names: string[] = [];
  for (let i = 0; i < n; i++) {
    const end = body.indexOf(0, off);
    names.push(body.toString("utf8", off, end));
    off = end + 1 + 18;
  }
  return names;
}

function parseDataRow(columns: string[], body: Buffer): PgRow {
  const n = body.readInt16BE(0);
  let off = 2;
  const row: PgRow = {};
  for (let i = 0; i < n; i++) {
    const len = body.readInt32BE(off);
    off += 4;
    row[columns[i] as string] = len < 0 ? null : body.toString("utf8", off, off + len);
    off += Math.max(len, 0);
  }
  return row;
}

/** Opens a session with cleartext, md5 or SCRAM-SHA-256 authentication (simple query protocol). */
export async function pgConnect(urlText: string): Promise<PgClient> {
  const url = new URL(urlText);
  const user = decodeURIComponent(url.username);
  const password = decodeURIComponent(url.password);
  const db = url.pathname.replace(/^\//, "") || user;
  const c = await connect(url);
  let clientFirstBare = "";
  let nonce = "";
  let expectedServerSignature: Buffer | undefined;
  let scramStarted = false;
  let scramServerVerified = false;
  try {
    c.send("", Buffer.concat([Buffer.from([0, 3, 0, 0]), cstr("user"), cstr(user), cstr("database"), cstr(db), Buffer.from([0])]));
    for (;;) {
      const m = await c.next();
      if (m.type === "E") throw pgError(m);
      if (m.type === "Z") {
        if (scramStarted && !scramServerVerified) {
          throw new PgError("SCRAM server signature missing", "SCRAM_SIGNATURE_MISSING");
        }
        break;
      }
      if (m.type !== "R") continue;
      const code = m.body.readInt32BE(0);
      if (code === 0 && scramStarted && !scramServerVerified) {
        throw new PgError("SCRAM server signature missing", "SCRAM_SIGNATURE_MISSING");
      }
      if (code === 3) c.send("p", cstr(password));
      else if (code === 5) {
        const inner = createHash("md5").update(password + user).digest("hex");
        c.send("p", cstr(`md5${createHash("md5").update(Buffer.concat([Buffer.from(inner), m.body.subarray(4, 8)])).digest("hex")}`));
      } else if (code === 10) {
        scramStarted = true;
        nonce = randomBytes(18).toString("base64");
        clientFirstBare = `n=,r=${nonce}`;
        const first = Buffer.from(`n,,${clientFirstBare}`);
        const len = Buffer.alloc(4);
        len.writeInt32BE(first.length);
        c.send("p", Buffer.concat([cstr("SCRAM-SHA-256"), len, first]));
      } else if (code === 11) {
        const serverFirst = m.body.subarray(4).toString("utf8");
        const attrs = Object.fromEntries(serverFirst.split(",").map((kv) => [kv[0], kv.slice(2)])) as Record<string, string>;
        const salted = pbkdf2(password, Buffer.from(attrs.s as string, "base64"), Number(attrs.i));
        const clientKey = hmac(salted, "Client Key");
        const storedKey = createHash("sha256").update(clientKey).digest();
        const finalNoProof = `c=biws,r=${attrs.r}`;
        const authMessage = `${clientFirstBare},${serverFirst},${finalNoProof}`;
        const sig = hmac(storedKey, authMessage);
        const proof = Buffer.from(clientKey.map((b, i) => b ^ (sig[i] as number)));
        expectedServerSignature = hmac(hmac(salted, "Server Key"), authMessage);
        c.send("p", Buffer.from(`${finalNoProof},p=${proof.toString("base64")}`));
      } else if (code === 12) {
        const serverFinal = m.body.subarray(4).toString("utf8").replace(/\0$/, "");
        const attrs = Object.fromEntries(serverFinal.split(",").map((kv) => [kv[0], kv.slice(2)])) as Record<string, string>;
        if (attrs.e !== undefined) throw new PgError("SCRAM server rejected authentication", "SCRAM_AUTH_REJECTED");
        const actual = attrs.v === undefined ? Buffer.alloc(0) : Buffer.from(attrs.v, "base64");
        if (expectedServerSignature === undefined || actual.length !== expectedServerSignature.length || !timingSafeEqual(actual, expectedServerSignature)) {
          throw new PgError("SCRAM server signature mismatch", "SCRAM_SIGNATURE_MISMATCH");
        }
        scramServerVerified = true;
      } else if (code !== 0) {
        throw new PgError(`unsupported pg auth code ${code}`);
      }
    }
  } catch (error) {
    c.sock.destroy();
    throw error;
  }
  return {
    async query(sql: string): Promise<PgRow[]> {
      c.send("Q", cstr(sql));
      const rows: PgRow[] = [];
      let columns: string[] = [];
      let error: PgError | null = null;
      for (;;) {
        const m = await c.next();
        if (m.type === "T") columns = parseRowDescription(m.body);
        else if (m.type === "D") rows.push(parseDataRow(columns, m.body));
        else if (m.type === "E") error = pgError(m);
        else if (m.type === "Z") break;
      }
      if (error) throw error;
      return rows;
    },
    async close(): Promise<void> {
      c.send("X", Buffer.alloc(0));
      c.sock.end();
    },
  };
}

function pbkdf2(password: string, salt: Buffer, iterations: number): Buffer {
  return pbkdf2Sync(password, salt, iterations, 32, "sha256");
}

// ---------- provisioning ----------

export interface TestDatabase {
  name: string;
  /** Superuser URL of the per-run Postgres on the test database: owner-level access for tampering. */
  adminUrl: string;
  /** Application-role URL: the host's `DATABASE_URL`. */
  appUrl: string;
  admin(): Promise<PgClient>;
  drop(): Promise<void>;
}

/** `GATE_DATABASE_URL`, or a failure naming the missing environment. */
export function gateDatabaseUrl(): URL {
  const raw = process.env[GATE_DATABASE_URL] ?? "";
  if (!/^postgres(ql)?:\/\/\S+$/.test(raw)) {
    throw new Error(`postgres environment missing: ${GATE_DATABASE_URL} (per-run Postgres, C1-GATE-07 / C4 test assembly convention)`);
  }
  return new URL(raw);
}

const state: { template: string | null; password: string | null; seq: number } = { template: null, password: null, seq: 0 };

const ident = (name: string): string => `"${name.replace(/"/g, '""')}"`;
const withDatabase = (base: URL, name: string): string => {
  const u = new URL(base.toString());
  u.pathname = `/${name}`;
  return u.toString();
};

/** SQL string literal (the only inputs are ids, hashes and JSON text built by the tests). */
export const lit = (value: string): string => `'${value.replace(/'/g, "''")}'`;

const redact = (text: string, url: string): string => {
  let out = text;
  for (const secret of [url, new URL(url).password, state.password ?? "\0none"]) {
    if (secret && secret.length >= 6) out = out.split(secret).join("<redacted>");
  }
  return out;
};

async function ensureAppRole(admin: PgClient): Promise<void> {
  const rows = await admin.query(`SELECT rolname FROM pg_roles WHERE rolname = ${lit(APP_ROLE)}`);
  if (rows.length > 0) {
    const given = process.env.PG_APP_PASSWORD ?? "";
    if (!given) {
      throw new Error(`postgres role ${APP_ROLE} exists and PG_APP_PASSWORD is unset; the tests never change an existing role's password`);
    }
    state.password = given;
    return;
  }
  state.password = randomBytes(16).toString("hex");
  await admin.query(`CREATE ROLE ${ident(APP_ROLE)} LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE PASSWORD ${lit(state.password)}`);
}

function runMigrate(url: string, label: string): void {
  requireFile("migrations");
  npmScript("migrate");
  const home = mkdtempSync(join(tmpdir(), `c7-${label}-home-`));
  try {
    const r = run("npm", ["--silent", "run", "migrate"], {
      cwd: REPO_ROOT,
      env: {
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        HOME: home,
        MIGRATION_DATABASE_URL: url,
        PG_APP_PASSWORD: state.password ?? "",
        PG_OWNER_PASSWORD: randomBytes(16).toString("hex"),
        npm_config_update_notifier: "false",
      },
      timeoutMs: 180_000,
    });
    if (r.code !== 0) {
      throw new Error(`npm run migrate exited ${r.code}: ${redact(`${r.stderr}${r.stdout}`, url).slice(0, 600)}`);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

async function ensureTemplate(base: URL, label: string): Promise<string> {
  if (state.template) return state.template;
  const name = `c7_tpl_${process.pid}`;
  const admin = await pgConnect(base.toString());
  try {
    await admin.query(`DROP DATABASE IF EXISTS ${ident(name)} WITH (FORCE)`);
    await admin.query(`CREATE DATABASE ${ident(name)}`);
    await ensureAppRole(admin);
  } finally {
    await admin.close();
  }
  runMigrate(withDatabase(base, name), label);
  state.template = name;
  return name;
}

/** A fresh, migrated, isolated database for one case (cloned from the per-process template). */
export async function createTestDatabase(label: string): Promise<TestDatabase> {
  const base = gateDatabaseUrl();
  const template = await ensureTemplate(base, label);
  const safe = label.replace(/[^a-z0-9]/gi, "").slice(0, 24) || "case";
  // Unique per process: concurrent acceptance runs on one host must never collide on a
  // database name (the gate runs several lanes in parallel).
  const name = `c7_${process.pid}_${safe}_${(++state.seq).toString(36)}`;
  const admin = await pgConnect(base.toString());
  try {
    await admin.query(`CREATE DATABASE ${ident(name)} TEMPLATE ${ident(template)}`);
  } finally {
    await admin.close();
  }
  const app = new URL(base.toString());
  app.username = APP_ROLE;
  app.password = state.password ?? "";
  const db: TestDatabase = {
    name,
    adminUrl: withDatabase(base, name),
    appUrl: withDatabase(app, name),
    admin: () => pgConnect(db.adminUrl),
    drop: async () => {
      const c = await pgConnect(base.toString());
      try {
        await c.query(`DROP DATABASE IF EXISTS ${ident(name)} WITH (FORCE)`);
      } catch {
        await c.query(`DROP DATABASE IF EXISTS ${ident(name)}`);
      } finally {
        await c.close();
      }
    },
  };
  return db;
}

// ---------- assertions over the database (table and column names as the specs name them) ----------

export const goalCount = (c: PgClient): Promise<number> =>
  c.query("SELECT count(*)::int AS n FROM goals").then((rows) => Number(rows[0]?.n ?? 0));

export const artifactCount = (c: PgClient, goalId?: string): Promise<number> =>
  c
    .query(`SELECT count(*)::int AS n FROM artifacts${goalId ? ` WHERE goal_id = ${lit(goalId)}` : ""}`)
    .then((rows) => Number(rows[0]?.n ?? 0));

export interface AuditRow {
  role: string;
  action: string;
  target: string | null;
  request_id: string | null;
  ts: string;
}

export const auditRows = async (c: PgClient): Promise<AuditRow[]> =>
  (await c.query("SELECT role, action, target, request_id, ts::text AS ts FROM operator_audit ORDER BY ts, ctid")) as AuditRow[];

export interface GoalRow {
  state: string;
  outcome: string | null;
  stop_reason: string | null;
  kill_requested: boolean | null;
  last_seq: string | null;
  last_hash: string | null;
}

export const goalRow = async (c: PgClient, goalId: string): Promise<GoalRow | null> => {
  const row = (await c.query(
    `SELECT state, outcome, stop_reason, kill_requested, last_seq::text AS last_seq, last_hash FROM goals WHERE id = ${lit(goalId)}`,
  ))[0];
  if (row === undefined) return null;
  let killRequested: boolean | null;
  if (row.kill_requested === "t") killRequested = true;
  else if (row.kill_requested === "f") killRequested = false;
  else if (row.kill_requested === null) killRequested = null;
  else throw new Error("unexpected PostgreSQL boolean encoding for goals.kill_requested");
  return { ...row, kill_requested: killRequested } as GoalRow;
};

export const referencedBlobShas = async (c: PgClient): Promise<Set<string>> =>
  new Set((await c.query("SELECT DISTINCT sha256 FROM artifacts")).map((r) => String(r.sha256)));

/** Every `sha256` stored for one Goal's `goal.received` evidence (artifact rows of that Goal). */
export const goalArtifactShas = async (c: PgClient, goalId: string): Promise<string[]> =>
  (await c.query(`SELECT sha256 FROM artifacts WHERE goal_id = ${lit(goalId)} ORDER BY sha256`)).map((r) => String(r.sha256));

// ---------- tampering with the owner role (C7-TRC-03a) ----------

export const deleteEvents = (c: PgClient, goalId: string, from: number, to: number): Promise<PgRow[]> =>
  c.query(`DELETE FROM events WHERE goal_id = ${lit(goalId)} AND goal_seq BETWEEN ${from} AND ${to}`);

export const setDbHead = (c: PgClient, goalId: string, seq: number, hash: string): Promise<PgRow[]> =>
  c.query(`UPDATE goals SET last_seq = ${seq}, last_hash = ${lit(hash)} WHERE id = ${lit(goalId)}`);

/** Changes one character of a string value inside an event's payload (hash fields are left alone). */
export async function mutatePayload(c: PgClient, goalId: string, seq: number): Promise<void> {
  const rows = await c.query(`SELECT payload::text AS payload FROM events WHERE goal_id = ${lit(goalId)} AND goal_seq = ${seq}`);
  const raw = rows[0]?.payload;
  if (typeof raw !== "string") throw new Error(`event ${seq} of ${goalId} not found`);
  const payload = JSON.parse(raw) as Record<string, unknown>;
  const key = Object.keys(payload).find((k) => typeof payload[k] === "string" && (payload[k] as string).length > 0);
  if (!key) throw new Error(`event ${seq} has no string field to mutate`);
  const value = payload[key] as string;
  payload[key] = `${value.slice(0, -1)}${value.endsWith("x") ? "y" : "x"}`;
  await c.query(
    `UPDATE events SET payload = ${lit(JSON.stringify(payload))}::jsonb WHERE goal_id = ${lit(goalId)} AND goal_seq = ${seq}`,
  );
}

/** One raw event row as stored (all columns, text format). */
export async function readEventRow(c: PgClient, goalId: string, seq: number): Promise<PgRow | null> {
  return (await c.query(`SELECT * FROM events WHERE goal_id = ${lit(goalId)} AND goal_seq = ${seq}`))[0] ?? null;
}

/** Forgets the latest applied migration row: the database now reports `current < latest`. */
export const forgetLatestMigration = (c: PgClient): Promise<PgRow[]> =>
  c.query("DELETE FROM schema_migrations WHERE version = (SELECT max(version) FROM schema_migrations)");

// ---------- blobs on disk ----------
const BLOB_NAME = /^[0-9a-f]{64}(\.(blob|bin))?$/;

/**
 * Bytes of blobs under `dataDir` that no artifact row references. Blobs are content-addressed
 * files named by their sha256 (assumption: see the tester report); symlinked directories are not
 * followed.
 */
export function unreferencedBlobBytes(dataDir: string, referenced: ReadonlySet<string>): { total: number; files: number; shas: string[] } {
  let total = 0;
  let files = 0;
  const shas: string[] = [];
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = join(dir, entry);
      const st = statSync(abs, { throwIfNoEntry: false });
      if (!st) continue;
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(abs);
        continue;
      }
      const sha = entry.replace(/(\.blob|\.bin)$/, "");
      if (BLOB_NAME.test(entry) && !referenced.has(sha)) {
        total += st.size;
        files += 1;
        shas.push(sha);
      }
    }
  };
  mkdirSync(dataDir, { recursive: true });
  walk(dataDir);
  return { total, files, shas };
}

/** Text of a file under `dataDir` named by `sha` (any extension), or null. */
export function readBlob(dataDir: string, sha: string): string | null {
  let found: string | null = null;
  const walk = (dir: string): void => {
    if (found) return;
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const abs = join(dir, entry);
      const st = statSync(abs, { throwIfNoEntry: false });
      if (!st || st.isSymbolicLink()) continue;
      if (st.isDirectory()) walk(abs);
      else if (entry.replace(/(\.blob|\.bin)$/, "") === sha) found = readFileSync(abs, "utf8");
    }
  };
  walk(dataDir);
  return found;
}
