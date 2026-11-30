// Blob GC, quota, and temp files must stay inside this host's blobs root.
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";
import { readFileSync } from "node:fs";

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

async function open(db: MockDb, config: Record<string, unknown>): Promise<Store> {
  const bindPostgres = await importOrFail<
    (store: Store, client: MockDb, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as Store;
  bindPostgres(store, db, { tenant_id: "default", host_id: "host-a", ...config });
  return store;
}

it("R3-04 reclaim unlinks after the revocation commits, including a zero-size leftover", async () => {
  const root = tmp("reclaim");
  const live = "cd".repeat(32);
  const leftover = "ef".repeat(32);
  const livePath = join(root, "blobs", live.slice(0, 2), live);
  const leftoverPath = join(root, "blobs", leftover.slice(0, 2), leftover);
  mkdirSync(join(root, "blobs", live.slice(0, 2)), { recursive: true });
  mkdirSync(join(root, "blobs", leftover.slice(0, 2)), { recursive: true });
  chmodSync(join(root, "blobs"), 0o700);
  writeFileSync(livePath, "old");
  writeFileSync(leftoverPath, "stuck");
  const db = new MockDb();
  // R11-04: the revocation commits while the bytes still exist; the unlink
  // follows, so a rollback can never restore eligibility over gone bytes.
  let firstCommitSawFile: boolean | undefined;
  let sawAtCommit = true;
  db.handler = (sql, params) => {
    if (sql.includes("SELECT sha256, byte_size FROM blob_leases") && sql.includes("reclaimed = false")) {
      return [{ sha256: live, byte_size: 12 }, { sha256: leftover, byte_size: 0 }];
    }
    if (sql.includes("SET reclaimed = true")) return [{ sha256: params[0] }];
    if (sql === "COMMIT") {
      const saw = existsSync(livePath) || existsSync(leftoverPath);
      if (firstCommitSawFile === undefined) firstCommitSawFile = saw;
      sawAtCommit = saw;
    }
    return undefined;
  };
  const store = await open(db, { data_dir: root });
  await store.reclaimBlobs();
  expect(firstCommitSawFile).toBe(true);
  expect(sawAtCommit).toBe(false);
  expect(existsSync(livePath)).toBe(false);
  expect(existsSync(leftoverPath)).toBe(false);
  const locks = db.calls.filter((call) => call.sql.includes("pg_advisory_xact_lock")).map((call) => call.params[0]);
  expect(locks[0]).toBe("blobs:quota");
});

it("R3-04 distinct blobs share one quota lock before their sha locks", async () => {
  const root = tmp("quota");
  mkdirSync(join(root, "blobs"), { recursive: true });
  chmodSync(join(root, "blobs"), 0o700);
  const db = new MockDb();
  db.handler = (sql) => {
    if (sql.includes("COALESCE(SUM")) return [{ n: 0 }];
    return undefined;
  };
  const store = await open(db, { data_dir: root, unreferenced_limit_bytes: 100 });
  await store.putBlob(new TextEncoder().encode("quota-a"));
  const locks = db.calls.filter((call) => call.sql.includes("pg_advisory_xact_lock")).map((call) => String(call.params[0]));
  expect(locks[0]).toBe("blobs:quota");
  expect(locks.some((key) => key.startsWith("blob:"))).toBe(true);
  expect(locks.indexOf("blobs:quota")).toBeLessThan(locks.findIndex((key) => key.startsWith("blob:")));
});

it("R3-04 remove refuses a symlinked prefix and leaves the outside file", async () => {
  const DiskArtifacts = await importOrFail<new (root: string, hostId?: string) => { remove(sha: string): void; read(sha: string): Uint8Array | null }>(
    "src/infra/store/postgres/disk.ts",
    "DiskArtifacts",
  );
  const root = tmp("link-root");
  const outside = tmp("link-out");
  const sha = "ab".repeat(32);
  mkdirSync(outside, { recursive: true });
  const external = join(outside, sha);
  writeFileSync(external, "secret");
  mkdirSync(join(root, "blobs"), { recursive: true });
  chmodSync(join(root, "blobs"), 0o700);
  symlinkSync(outside, join(root, "blobs", sha.slice(0, 2)));
  const disk = new DiskArtifacts(root, "host-a");
  expect(() => disk.remove(sha)).toThrow(expect.objectContaining({ name: "ArtifactCorrupt" }));
  expect(existsSync(external)).toBe(true);
  expect(() => disk.read(sha)).toThrow(expect.objectContaining({ name: "ArtifactCorrupt" }));
  expect(existsSync(external)).toBe(true);
});

it("R3-04 sweep deletes only this host's dead temps", async () => {
  const DiskArtifacts = await importOrFail<new (root: string, hostId?: string) => { put(bytes: Uint8Array): Promise<unknown> }>(
    "src/infra/store/postgres/disk.ts",
    "DiskArtifacts",
  );
  const root = tmp("temps");
  const blobs = join(root, "blobs");
  mkdirSync(blobs, { recursive: true });
  chmodSync(blobs, 0o700);
  const other = join(blobs, ".tmp-otherhost-999999-abcd");
  const reused = join(blobs, `.tmp-host-a-${process.pid}-oldboot-zzzz`);
  writeFileSync(other, "keep");
  writeFileSync(reused, "stale-boot");
  const disk = new DiskArtifacts(root, "host-a");
  await disk.put(new TextEncoder().encode("temp-sweep"));
  expect(existsSync(other)).toBe(true);
  expect(existsSync(reused)).toBe(false);
  const source = readFileSync(repoPath("src/infra/store/postgres.ts"), "utf8");
  expect(source).toContain("sweepBlobTemps");
});
