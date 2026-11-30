// R10-01: the default data_dir is "./data". It is fixed against the launch
// directory once, before any blob code changes the working directory, so a
// blob operation never looks for <launch>/data/data.
import { chmodSync, existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { receivedDraft } from "../../helpers/c2/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = "relative data dir";
const launch = process.cwd();

afterEach(() => {
  process.chdir(launch);
});

interface Call {
  sql: string;
  params: readonly unknown[];
}

type Rows = Record<string, unknown>[];

/** The blob ledger statements putBlob, createGoal and getArtifact issue. */
class Ledger {
  readonly calls: Call[] = [];
  readonly leases = new Map<string, { tenant: string; bytes: number }>();
  readonly uploads = new Set<string>();
  readonly artifacts = new Map<string, { tenant: string; bytes: number }>();
  readonly refs: Array<{ tenant: string; goal: string; sha: string }> = [];

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    return { rows: this.answer(sql, params) };
  }

  private answer(sql: string, p: readonly unknown[]): Rows {
    if (sql.includes("INSERT INTO blob_leases")) {
      this.leases.set(text(p[1]), { tenant: text(p[0]), bytes: Number(p[2]) });
      return [];
    }
    if (sql.includes("INSERT INTO blob_tenant_uploads")) {
      this.uploads.add(`${text(p[0])}\t${text(p[1])}`);
      return [];
    }
    if (sql.includes("UPDATE blob_tenant_uploads")) {
      for (const key of this.uploads) {
        if (key.endsWith(`\t${text(p[0])}`)) this.uploads.delete(key);
      }
      return [];
    }
    if (/SELECT 1 FROM (blob_tenant_uploads u\s+JOIN )?blob_leases/i.test(sql) && sql.includes("FROM artifact_refs")) {
      return this.authorized(text(p[0]), text(p[1])) ? [{ ok: 1 }] : [];
    }
    if (sql.includes(" leased_until > clock_timestamp()")) {
      const lease = this.leases.get(text(p[0]));
      return lease === undefined ? [] : [{ sha256: text(p[0]) }];
    }
    if (sql.includes("INSERT INTO artifacts")) {
      const sha = text(p[1]);
      if (!this.artifacts.has(sha)) this.artifacts.set(sha, { tenant: text(p[0]), bytes: Number(p[2]) });
      return [];
    }
    if (sql.includes("INSERT INTO artifact_refs")) {
      this.refs.push({ tenant: text(p[0]), goal: text(p[1]), sha: text(p[2]) });
      return [];
    }
    if (sql.includes("FROM artifact_refs")) {
      const hit = this.refs.some((row) => row.goal === text(p[0]) && row.sha === text(p[1]) && row.tenant === text(p[2]));
      return hit ? [{ ok: 1 }] : [];
    }
    if (sql.includes("clock_timestamp() AS now")) return [{ now: "2026-11-28T00:00:00.000Z" }];
    if (sql.includes("count(*)") || sql.includes("SUM(byte_size)")) return [{ n: 0 }];
    return [];
  }

  private authorized(sha: string, tenant: string): boolean {
    const lease = this.leases.get(sha);
    if (lease === undefined) return false;
    return lease.tenant === tenant || this.uploads.has(`${tenant}\t${sha}`);
  }
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

interface Store {
  putBlob(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  createGoal(
    input: { draft: Record<string, unknown>; artifacts?: readonly { kind: "ci_log"; sha256: string }[] },
    limits: { max_active: number },
  ): Promise<{ created: boolean; goal: Record<string, unknown> }>;
  getArtifact(goalId: string, sha: string): Promise<Uint8Array | null>;
}

function privateDir(path: string): void {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  chmodSync(path, 0o700);
}

function goal(ref: string, sha: string): Record<string, unknown> {
  return receivedDraft({ externalRef: ref, evidence: [`artifact:${sha}`] }) as Record<string, unknown>;
}

async function openStore(db: Ledger, dataDir: string): Promise<Store> {
  const bindPostgres = await importOrFail<(store: Store, client: Ledger, config: unknown) => void>(
    "src/infra/store/postgres/engine.ts",
    "bindPostgres",
  );
  const store = {} as Store;
  bindPostgres(store, db, { tenant_id: "default", data_dir: dataDir, host_id: "host-a" });
  return store;
}

it("R10-01 the default relative data dir carries putBlob, createGoal and getArtifact", async () => {
  const launchDir = tmp("r10-launch");
  process.chdir(launchDir);
  const store = await openStore(new Ledger(), "./data");
  const bytes = new TextEncoder().encode(BODY);
  const stored = await store.putBlob(bytes);
  const created = await store.createGoal({
    draft: goal("r10-relative", stored.sha256),
    artifacts: [{ kind: "ci_log", sha256: stored.sha256 }],
  }, { max_active: 4 });
  expect(created.created).toBe(true);
  const goalId = String(created.goal["goal_id"]);
  expect(await store.getArtifact(goalId, stored.sha256)).toEqual(bytes);
  expect(existsSync(join(launchDir, "data", "blobs", stored.sha256.slice(0, 2), stored.sha256))).toBe(true);
  // R25-03 writes `.c2-blob-initialized` beside `blobs/` so dual-name loss of
  // the in-volume lock pair cannot recreate a lock on an initialized root.
  expect(readdirSync(join(launchDir, "data")).sort()).toEqual([".c2-blob-initialized", "blobs"]);
  expect(existsSync(join(launchDir, "data", "data"))).toBe(false);
});

it("R10-01 a relative data dir is fixed when DiskArtifacts is built, not when a blob is written", async () => {
  const DiskArtifacts = await importOrFail<
    new (dir: string, hostId?: string) => {
      put(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
      read(sha: string): Uint8Array | null;
      remove(sha: string): void;
    }
  >("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  const first = tmp("r10-built");
  const later = tmp("r10-elsewhere");
  process.chdir(first);
  const disk = new DiskArtifacts("./data", "host-a");
  process.chdir(later);
  const bytes = new TextEncoder().encode(BODY);
  const written = await disk.put(bytes);
  expect(disk.read(written.sha256)).toEqual(bytes);
  disk.remove(written.sha256);
  expect(disk.read(written.sha256)).toBeNull();
  expect(existsSync(join(first, "data", "blobs", written.sha256.slice(0, 2), written.sha256))).toBe(false);
  expect(readdirSync(join(first, "data")).sort()).toEqual([".c2-blob-initialized", "blobs"]);
  expect(existsSync(join(later, "data"))).toBe(false);
});

it("R10-01 sweepBlobTemps cleans a relative data dir without looking for data/data", async () => {
  const sweepBlobTemps = await importOrFail<(dataDir: string, hostId: string) => void>(
    "src/infra/store/postgres/disk.ts",
    "sweepBlobTemps",
  );
  const launchDir = tmp("r10-sweep");
  process.chdir(launchDir);
  privateDir(join(launchDir, "data", "blobs", "ab"));
  writeFileSync(join(launchDir, "data", "blobs", "ab", ".tmp-hb-999999-dead"), "dead");
  writeFileSync(join(launchDir, "data", "blobs", "ab", ".tmp-ha-" + String(process.pid) + "-live"), "live");
  expect(() => sweepBlobTemps("./data", "hb")).not.toThrow();
  expect(readdirSync(join(launchDir, "data", "blobs", "ab")).sort()).toEqual([".tmp-ha-" + String(process.pid) + "-live"]);
  expect(existsSync(join(launchDir, "data", "data"))).toBe(false);
});
