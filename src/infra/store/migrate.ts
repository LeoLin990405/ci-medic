// Forward-only migrations. The host never calls applyMigrations. npm run migrate does.
import { createHash } from "node:crypto";
import { closeSync, constants, lstatSync, openSync, readdirSync, readSync } from "node:fs";
import { join } from "node:path";

const FILE_NAME = /^(\d{4})_([A-Za-z0-9_]+)\.sql$/;

export interface Queryable {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: readonly Record<string, unknown>[] }>;
  end?(): Promise<void>;
}

export interface SqlFile {
  readonly version: number;
  readonly name: string;
  readonly filename: string;
  readonly sha256: string;
  readonly text: string;
}

export class MigrationRefused extends Error {
  readonly exitCode = 78;
  constructor(message: string) {
    super(message);
    this.name = "MigrationRefused";
  }
}

export function sha256Bytes(bytes: Uint8Array): string {
  const hash = createHash("sha256");
  // The C1 crypto shim types update(string) only. Node hashes a byte view raw.
  const update = hash.update as unknown as (data: Uint8Array) => { digest(encoding: "hex"): string };
  return update.call(hash, bytes).digest("hex");
}

export function listMigrationFiles(dir: string): SqlFile[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    throw new MigrationRefused("migrations directory missing");
  }
  const files: SqlFile[] = [];
  for (const filename of names) {
    const match = FILE_NAME.exec(filename);
    const versionText = match?.[1];
    const name = match?.[2];
    if (versionText === undefined || name === undefined) continue;
    const full = join(dir, filename);
    const bytes = readMigrationBytes(full);
    files.push({
      version: Number(versionText),
      name,
      filename,
      sha256: sha256Bytes(bytes),
      text: decodeBytes(bytes),
    });
  }
  files.sort((left, right) => left.version - right.version);
  return files;
}

export async function applyMigrations(client: Queryable, files: readonly SqlFile[]): Promise<void> {
  await client.query("SET lock_timeout = '30s'");
  try {
    await client.query("SELECT pg_advisory_lock(hashtext('cimedic:migrate')::bigint)");
  } catch (error) {
    if (sqlCode(error) === "55P03") throw new MigrationRefused("migration lock timeout");
    throw new MigrationRefused("migration failed");
  }
  const ordered = [...files].sort((left, right) => left.version - right.version);
  for (const file of ordered) {
    const sha = await appliedSha(client, file.version);
    if (sha !== undefined) {
      if (sha !== file.sha256) {
        throw new MigrationRefused(`migration ${padVersion(file.version)} checksum mismatch`);
      }
      continue;
    }
    await client.query("BEGIN");
    try {
      await client.query(file.text);
      await client.query(
        "INSERT INTO schema_migrations (version, name, sha256, applied_at) VALUES ($1, $2, $3, clock_timestamp())",
        [file.version, file.name, file.sha256],
      );
      await client.query("COMMIT");
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        // The failed statement already aborted the transaction.
      }
      if (error instanceof MigrationRefused) throw error;
      throw new MigrationRefused(`migration ${padVersion(file.version)} failed`);
    }
  }
}

export async function runMigrate(options: {
  env: Readonly<Record<string, string | undefined>>;
  dir: string;
  connect: (url: string) => Promise<Queryable>;
}): Promise<{ exitCode: number; message: string }> {
  const url = options.env["MIGRATION_DATABASE_URL"];
  if (typeof url !== "string" || url.trim() === "") {
    return { exitCode: 78, message: "MIGRATION_DATABASE_URL required" };
  }
  let files: SqlFile[];
  try {
    files = listMigrationFiles(options.dir);
  } catch (error) {
    if (error instanceof MigrationRefused) return { exitCode: 78, message: error.message };
    return { exitCode: 78, message: "migration failed" };
  }
  let client: Queryable;
  try {
    client = await options.connect(url);
  } catch {
    return { exitCode: 78, message: "migration connection failed" };
  }
  try {
    await applyMigrations(client, files);
    return { exitCode: 0, message: "" };
  } catch (error) {
    if (error instanceof MigrationRefused) return { exitCode: error.exitCode, message: error.message };
    return { exitCode: 78, message: "migration failed" };
  } finally {
    if (typeof client.end === "function") {
      try {
        await client.end();
      } catch {
        // Closing a failed connection is best-effort.
      }
    }
  }
}

function padVersion(version: number): string {
  return String(version).padStart(4, "0");
}

function sqlCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = error.code;
  return typeof code === "string" ? code : undefined;
}

async function appliedSha(client: Queryable, version: number): Promise<string | undefined> {
  try {
    const result = await client.query(
      "SELECT version, sha256 FROM schema_migrations WHERE version = $1",
      [version],
    );
    const row = result.rows[0];
    if (row === undefined) return undefined;
    return String(row["sha256"]);
  } catch (error) {
    if (sqlCode(error) === "42P01") return undefined;
    throw new MigrationRefused("migration failed");
  }
}

function readMigrationBytes(path: string): Uint8Array {
  let info: ReturnType<typeof lstatSync>;
  try {
    info = lstatSync(path);
  } catch {
    throw new MigrationRefused("migration failed");
  }
  if (info.isSymbolicLink() || !info.isFile()) throw new MigrationRefused("migration symlink refused");
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  } catch {
    throw new MigrationRefused("migration symlink refused");
  }
  try {
    const parts: Uint8Array[] = [];
    const chunk = new Uint8Array(65536);
    let count = readSync(fd, chunk, 0, chunk.length, null);
    while (count > 0) {
      parts.push(chunk.slice(0, count));
      count = readSync(fd, chunk, 0, chunk.length, null);
    }
    const total = parts.reduce((sum, part) => sum + part.length, 0);
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const part of parts) {
      bytes.set(part, offset);
      offset += part.length;
    }
    return bytes;
  } finally {
    closeSync(fd);
  }
}

function decodeBytes(bytes: Uint8Array): string {
  const host = globalThis as {
    TextDecoder?: new (label: string, options: { fatal: boolean }) => { decode(input: Uint8Array): string };
  };
  if (host.TextDecoder === undefined) throw new MigrationRefused("migration text is not utf-8");
  try {
    return new host.TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new MigrationRefused("migration text is not utf-8");
  }
}
