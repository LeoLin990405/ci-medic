// Reclaim state is not byte_size. A renamed blob must count against the quota
// even when the lease insert never commits, and a zero-byte blob is rechecked
// under its sha lock before anyone deletes it.
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();

interface Call {
  sql: string;
  params: readonly unknown[];
}

class MockDb {
  readonly calls: Call[] = [];
  handler: (sql: string, params: readonly unknown[]) => Record<string, unknown>[] | Promise<Record<string, unknown>[] | undefined> | undefined = () => undefined;

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ sql, params });
    const custom = await this.handler(sql, params);
    if (custom !== undefined) return { rows: custom };
    if (sql.includes("reclaimed = false") && sql.includes("leased_until > clock_timestamp()")) return { rows: [{ sha256: "live" }] };
    return { rows: [] };
  }
}

interface Store {
  reclaimBlobs(): Promise<void>;
  putBlob(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
}

async function open(db: MockDb, config: Record<string, unknown>, hooks?: Record<string, unknown>): Promise<Store> {
  const bindPostgres = await importOrFail<
    (store: Store, client: MockDb, config: unknown, hooks?: Record<string, unknown>) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as Store;
  bindPostgres(store, db, { tenant_id: "default", host_id: "host-a", ...config }, hooks);
  return store;
}

function blobs(root: string): void {
  mkdirSync(join(root, "blobs"), { recursive: true });
  chmodSync(join(root, "blobs"), 0o700);
}

function published(root: string): string[] {
  const base = join(root, "blobs");
  const found: string[] = [];
  for (const prefix of readdirSync(base)) {
    const dir = join(base, prefix);
    if (!statSync(dir).isDirectory()) continue;
    for (const name of readdirSync(dir)) {
      if (/^[0-9a-f]{64}$/.test(name)) found.push(join(dir, name));
    }
  }
  return found;
}

function bytesOf(paths: readonly string[]): number {
  return paths.reduce((sum, path) => sum + statSync(path).size, 0);
}

it("R4-01 the lease table records reclaim separately from byte size", () => {
  const migration = readFileSync(repoPath("migrations/0001_init.sql"), "utf8");
  const start = migration.indexOf("CREATE TABLE blob_leases");
  const next = migration.indexOf("CREATE TABLE", start + 12);
  expect(migration.slice(start, next)).toContain("reclaimed boolean NOT NULL DEFAULT false");
  const sql = readFileSync(repoPath("src/infra/store/postgres/sql.ts"), "utf8");
  expect(sql).toContain("reclaimed = false");
  expect(sql).toContain("SET reclaimed = true");
  expect(sql).not.toContain("byte_size = 0 OR");
});

it("R4-01 an empty blob keeps its file when the locked recheck loses", async () => {
  const root = tmp("empty-live");
  blobs(root);
  const sha = "ab".repeat(32);
  const dir = join(root, "blobs", sha.slice(0, 2));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, sha);
  writeFileSync(file, "");
  const db = new MockDb();
  db.handler = (sql) => {
    if (sql.includes("FROM blob_leases") && sql.includes("SELECT sha256")) {
      return [{ sha256: sha, byte_size: 0 }];
    }
    if (sql.includes("SET reclaimed = true")) return [];
    return undefined;
  };
  const store = await open(db, { data_dir: root });
  await store.reclaimBlobs();
  expect(existsSync(file)).toBe(true);
  expect(db.calls.some((call) => call.sql.includes("SET reclaimed = true") && call.params[0] === sha)).toBe(true);
});

it("R4-01 an expired empty blob is removed only after the locked recheck", async () => {
  const root = tmp("empty-gc");
  blobs(root);
  const sha = "cd".repeat(32);
  const dir = join(root, "blobs", sha.slice(0, 2));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, sha);
  writeFileSync(file, "");
  const db = new MockDb();
  db.handler = (sql) => {
    if (sql.includes("FROM blob_leases") && sql.includes("SELECT sha256")) {
      return [{ sha256: sha, byte_size: 0 }];
    }
    if (sql.includes("SET reclaimed = true")) return [{ sha256: sha }];
    return undefined;
  };
  const store = await open(db, { data_dir: root });
  await store.reclaimBlobs();
  expect(existsSync(file)).toBe(false);
  const update = db.calls.find((call) => call.sql.includes("SET reclaimed = true"));
  expect(update?.sql ?? "").toContain("reclaimed = false");
  expect(update?.sql).toContain("NOT EXISTS");
});

it("R4-01 a file renamed before the lease commits cannot sit outside the quota", async () => {
  const root = tmp("orphan");
  blobs(root);
  const db = new MockDb();
  let crash = true;
  db.handler = (sql) => {
    if (sql.includes("COALESCE(SUM")) return [{ n: 0 }];
    return undefined;
  };
  const store = await open(db, { data_dir: root, unreferenced_limit_bytes: 8 }, {
    afterArtifactRename() {
      if (!crash) return;
      crash = false;
      throw new Error("rename-crash");
    },
  });
  await expect(store.putBlob(new TextEncoder().encode("aaaaaaa!"))).rejects.toThrow("rename-crash");
  expect(published(root).length).toBeGreaterThan(0);
  await store.putBlob(new TextEncoder().encode("bbbbbbb!"));
  expect(bytesOf(published(root))).toBeLessThanOrEqual(8);
});

class QuotaDb extends MockDb {
  private tail: Promise<void> = Promise.resolve();
  private releaseHold: (() => void) | null = null;
  private committed = 0;
  private pending = 0;

  override async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ sql, params });
    if (sql.includes("pg_advisory_xact_lock") && params[0] === "blobs:quota") {
      const previous = this.tail;
      let release: () => void = () => {};
      this.tail = new Promise<void>((resolve) => {
        release = resolve;
      });
      await previous;
      this.releaseHold = release;
    }
    if (sql.includes("COALESCE(SUM")) return { rows: [{ n: this.committed }] };
    if (sql.includes("INSERT INTO blob_leases")) this.pending += Number(params[2]);
    if (sql === "COMMIT") {
      this.committed += this.pending;
      this.pending = 0;
      this.releaseHold?.();
      this.releaseHold = null;
    }
    if (sql === "ROLLBACK") {
      this.pending = 0;
      this.releaseHold?.();
      this.releaseHold = null;
    }
    if (sql.includes("reclaimed = false") && sql.includes("leased_until > clock_timestamp()")) {
      return { rows: [{ sha256: params[0] }] };
    }
    return { rows: [] };
  }
}

it("R4-01 two writers cannot both keep the last quota bytes", async () => {
  const root = tmp("race");
  blobs(root);
  const db = new QuotaDb();
  const left = await open(db, { data_dir: root, unreferenced_limit_bytes: 8, host_id: "host-a" });
  const right = await open(db, { data_dir: root, unreferenced_limit_bytes: 8, host_id: "host-b" });
  const results = await Promise.allSettled([
    left.putBlob(new TextEncoder().encode("aaaaaaa!")),
    right.putBlob(new TextEncoder().encode("bbbbbbb!")),
  ]);
  const fulfilled = results.filter((item) => item.status === "fulfilled");
  const rejected = results.find((item) => item.status === "rejected");
  expect(fulfilled).toHaveLength(1);
  expect(rejected?.status).toBe("rejected");
  if (rejected?.status === "rejected") {
    expect(rejected.reason).toMatchObject({ name: "StoreUnavailable", unreferenced_full: true });
  }
  expect(bytesOf(published(root))).toBeLessThanOrEqual(8);
});

