// Blob syscalls must stay inside the checked directory, and quota follows a real unlink.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = "aaaaaaa!";

interface Call {
  sql: string;
  params: readonly unknown[];
}

class MockDb {
  readonly calls: Call[] = [];
  handler: (sql: string, params: readonly unknown[]) => Record<string, unknown>[] | undefined = () => undefined;

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Record<string, unknown>[] }> {
    this.calls.push({ sql, params });
    return { rows: this.handler(sql, params) ?? [] };
  }
}

interface Store {
  reclaimBlobs(): Promise<void>;
  putBlob(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
}

function blobs(root: string): void {
  mkdirSync(join(root, "blobs"), { recursive: true });
  chmodSync(join(root, "blobs"), 0o700);
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function plant(root: string, sha: string, content: string): { prefix: string; saved: string; outside: string; file: string } {
  const prefix = join(root, "blobs", sha.slice(0, 2));
  const saved = join(root, "blobs", `${sha.slice(0, 2)}.held`);
  const outside = tmp(`${sha.slice(0, 6)}-out`);
  mkdirSync(prefix, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const file = join(prefix, sha);
  writeFileSync(file, content);
  return { prefix, saved, outside, file };
}

function swap(prefix: string, saved: string, outside: string): void {
  renameSync(prefix, saved);
  renameSync(outside, prefix);
}

async function diskType(): Promise<new (
  root: string,
  hostId?: string,
  hooks?: { beforeBlobSyscall?: () => void },
) => {
  remove(sha: string): void;
  read(sha: string): Uint8Array | null;
  stage(bytes: Uint8Array): { sha256: string };
  publish(sha: string): Promise<void>;
}> {
  return importOrFail("src/infra/store/postgres/disk.ts", "DiskArtifacts");
}

async function open(db: MockDb, config: Record<string, unknown>, hooks?: Record<string, unknown>): Promise<Store> {
  const bindPostgres = await importOrFail<
    (store: Store, client: MockDb, config: unknown, hooks?: Record<string, unknown>) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as Store;
  bindPostgres(store, db, { tenant_id: "default", host_id: "host-a", ...config }, hooks);
  return store;
}

it("R5-05 a parent swap between the last check and unlink leaves both trees untouched", async () => {
  const DiskArtifacts = await diskType();
  const root = tmp("unlink-swap");
  blobs(root);
  const sha = "ab".repeat(32);
  const planted = plant(root, sha, "real");
  writeFileSync(join(planted.outside, sha), "secret");
  let armed = false;
  const disk = new DiskArtifacts(root, "host-a", {
    beforeBlobSyscall() {
      if (!armed) return;
      armed = false;
      swap(planted.prefix, planted.saved, planted.outside);
    },
  });
  armed = true;
  expect(() => disk.remove(sha)).toThrow(expect.objectContaining({ name: "StoreUnavailable" }));
  expect(readFileSync(join(planted.prefix, sha), "utf8")).toBe("secret");
  expect(readFileSync(join(planted.saved, sha), "utf8")).toBe("real");
});

it("R5-05 a parent swap between the last check and rename does not publish", async () => {
  const DiskArtifacts = await diskType();
  const root = tmp("rename-swap");
  blobs(root);
  const sha = sha256(BODY);
  const prefix = join(root, "blobs", sha.slice(0, 2));
  const saved = join(root, "blobs", `${sha.slice(0, 2)}.held`);
  const outside = tmp("rename-out");
  mkdirSync(prefix, { recursive: true });
  mkdirSync(outside, { recursive: true });
  writeFileSync(join(outside, sha), "secret");
  let armed = false;
  const disk = new DiskArtifacts(root, "host-a", {
    beforeBlobSyscall() {
      if (!armed) return;
      armed = false;
      swap(prefix, saved, outside);
    },
  });
  disk.stage(new TextEncoder().encode(BODY));
  armed = true;
  await expect(disk.publish(sha)).rejects.toMatchObject({ name: "StoreUnavailable" });
  expect(readFileSync(join(prefix, sha), "utf8")).toBe("secret");
});

it("R5-05 a parent swap between the last check and open does not read the planted file", async () => {
  const DiskArtifacts = await diskType();
  const root = tmp("open-swap");
  blobs(root);
  const body = "real-blob";
  const sha = sha256(body);
  const planted = plant(root, sha, body);
  writeFileSync(join(planted.outside, sha), "secret");
  let armed = false;
  const disk = new DiskArtifacts(root, "host-a", {
    beforeBlobSyscall() {
      if (!armed) return;
      armed = false;
      swap(planted.prefix, planted.saved, planted.outside);
    },
  });
  armed = true;
  expect(() => disk.read(sha)).toThrow(expect.objectContaining({ name: "StoreUnavailable" }));
  expect(readFileSync(join(planted.prefix, sha), "utf8")).toBe("secret");
});

it("R5-05 an unlink failure keeps the durable revocation and rolls back only the unlink", async () => {
  const root = tmp("unlink-fail");
  blobs(root);
  const sha = "ef".repeat(32);
  const dir = join(root, "blobs", sha.slice(0, 2));
  mkdirSync(dir, { recursive: true });
  const file = join(dir, sha);
  writeFileSync(file, "kept");
  chmodSync(dir, 0o500);
  const db = new MockDb();
  db.handler = (sql) => {
    if (sql.includes("FROM blob_leases") && sql.includes("SELECT sha256")) return [{ sha256: sha, byte_size: 4 }];
    if (sql.includes("SET reclaimed = true")) return [{ sha256: sha }];
    return undefined;
  };
  const store = await open(db, { data_dir: root });
  try {
    await expect(store.reclaimBlobs()).rejects.toMatchObject({ name: "StoreUnavailable" });
    expect(existsSync(file)).toBe(true);
    // R11-04: the revocation commits before the unlink attempt. A failed
    // unlink rolls back only its own transaction; the committed revoked
    // state is the safe one (eligibility gone, bytes still present).
    expect(db.calls.filter((call) => call.sql === "COMMIT")).toHaveLength(1);
    expect(db.calls.some((call) => call.sql === "ROLLBACK")).toBe(true);
  } finally {
    chmodSync(dir, 0o700);
  }
});

it("R5-05 a publish whose lease is already expired does not create the blob", async () => {
  const root = tmp("late-publish");
  blobs(root);
  const sha = sha256(BODY);
  const db = new MockDb();
  db.handler = (sql) => {
    if (sql.includes("COALESCE(SUM")) return [{ n: 0 }];
    // The publisher holds the quota lock and the per-sha lock. Reclaim cannot
    // flip reclaimed underneath that. An expired lease simply matches no row.
    if (sql.includes("reclaimed = false") && sql.includes("leased_until > clock_timestamp()")) return [];
    return undefined;
  };
  const writer = await open(db, { data_dir: root, unreferenced_limit_bytes: 64 });
  const outcome = await writer.putBlob(new TextEncoder().encode(BODY)).then(
    () => "published",
    (error: unknown) => error,
  );
  const quotaAt = db.calls.findIndex((call) => call.params.includes("blobs:quota"));
  const shaAt = db.calls.findIndex((call) => call.params.includes(`blob:${sha}`));
  const liveAt = db.calls.findIndex((call) => call.sql.includes("reclaimed = false") && call.sql.includes("leased_until > clock_timestamp()"));
  expect(quotaAt).toBeGreaterThanOrEqual(0);
  expect(shaAt).toBeGreaterThan(quotaAt);
  expect(liveAt).toBeGreaterThan(shaAt);
  expect(outcome).toMatchObject({ name: "StoreUnavailable" });
  expect(existsSync(join(root, "blobs", sha.slice(0, 2), sha))).toBe(false);
});

const pgState = vi.hoisted(() => {
  const state: { files: Array<{ version: number; sha256: string }> } = { files: [] };
  class Client {
    on(): void {
      return undefined;
    }

    async connect(): Promise<void> {
      return undefined;
    }

    async query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
      if (sql.includes("schema_migrations")) return { rows: state.files };
      if (sql.includes("can_mutate")) return { rows: [{ can_mutate: false }] };
      if (sql.includes("FROM blob_leases") && sql.includes("SELECT sha256")) return { rows: [] };
      if (sql.includes("SET reclaimed = true")) return { rows: [] };
      return { rows: [] };
    }

    async end(): Promise<void> {
      return undefined;
    }
  }
  return { state, Client };
});

vi.mock("pg", () => ({
  default: { Client: pgState.Client },
}));

it("R5-05 startup reconciles an orphan blob against the artifact ledger", async () => {
  const listMigrationFiles = await importOrFail<
    (dir: string) => Array<{ version: number; sha256: string }>
  >("src/infra/store/migrate.ts", "listMigrationFiles");
  const startPostgres = await importOrFail<
    (store: object, session: { kind: "postgres"; config: unknown; options?: { migrationsDir?: string } }) => Promise<void>
  >("src/infra/store/postgres.ts", "startPostgres");
  const disposePostgres = await importOrFail<(store: object) => Promise<void>>(
    "src/infra/store/postgres.ts",
    "disposePostgres",
  );
  pgState.state.files = listMigrationFiles(repoPath("migrations")).map((file) => ({
    version: file.version,
    sha256: file.sha256,
  }));
  const root = tmp("startup-ledger");
  blobs(root);
  const sha = "12".repeat(32);
  const dir = join(root, "blobs", "12");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, sha);
  writeFileSync(file, "orphan");
  const store = {};
  await startPostgres(store, {
    kind: "postgres",
    config: {
      database_url: "postgres://store@127.0.0.1:1/cimedic",
      tenant_id: "default",
      data_dir: root,
      host_id: "host-a",
      application_name: "r5-ledger",
    },
    options: { migrationsDir: repoPath("migrations") },
  });
  try {
    expect(existsSync(file)).toBe(false);
  } finally {
    await disposePostgres(store);
  }
});
