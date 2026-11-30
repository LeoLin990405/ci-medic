// R10-04: blob_leases is one physical row per sha256. Its tenant_id cannot say
// which tenants uploaded those bytes, so a second tenant's upload used to take
// the first tenant's right to seal away. The right now lives per tenant and
// ends with the physical reclaim. Until reclaim runs, an expired lease still
// seals for its uploader, which is the commit-first branch of [gc-vs-create].
import { chmodSync, mkdirSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { receivedDraft } from "../../helpers/c2/builders.js";
import { importAllOrFail, importOrFail } from "../../helpers/importOrFail.js";
import { repoPath, useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const BODY = "tenant-shared";
const LEASE_MS = 10 * 60 * 1000;
const INIT_SHA256 = "2f5848d8e8c1ba2e4ca86d80b410227011f8a8f688858f2b1f88ffd78f1ac33a";
const MISSING = { name: "InvalidEvent", errors: [{ path: "/artifacts", code: "artifact_missing" }] };

interface Call {
  sql: string;
  params: readonly unknown[];
}

type Rows = Record<string, unknown>[];

interface Lease {
  tenant: string;
  bytes: number;
  reclaimed: boolean;
  /** The owner moved leased_until into the past. Reclaim has not necessarily run. */
  expired: boolean;
}

/**
 * The blob ledger statements the store issues. The seal query is answered by
 * the rule the statement itself states: an engine that asks for a live lease
 * row naming the tenant is refused once that lease expired or another tenant
 * re-uploaded, and an engine that asks for an upload row is not.
 */
class Ledger {
  readonly calls: Call[] = [];
  readonly leases = new Map<string, Lease>();
  /** `${tenant}\t${sha}` to its tombstone. */
  readonly uploads = new Map<string, boolean>();
  readonly artifacts = new Map<string, { tenant: string; bytes: number }>();
  readonly refs: Array<{ tenant: string; goal: string; sha: string }> = [];

  expire(sha: string): void {
    const lease = this.leases.get(sha);
    if (lease !== undefined) lease.expired = true;
  }

  uploadWrites(): unknown[][] {
    return this.calls
      .filter((call) => call.sql.includes("INSERT INTO blob_tenant_uploads"))
      .map((call) => [...call.params]);
  }

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.calls.push({ sql, params });
    return { rows: this.answer(sql, params) };
  }

  private answer(sql: string, p: readonly unknown[]): Rows {
    if (sql.includes("INSERT INTO blob_leases")) {
      this.leases.set(text(p[1]), { tenant: text(p[0]), bytes: Number(p[2]), reclaimed: false, expired: false });
      return [];
    }
    if (sql.includes("INSERT INTO blob_tenant_uploads")) {
      this.uploads.set(`${text(p[0])}\t${text(p[1])}`, false);
      return [];
    }
    if (sql.includes("UPDATE blob_tenant_uploads")) {
      for (const key of this.uploads.keys()) {
        if (key.endsWith(`\t${text(p[0])}`)) this.uploads.set(key, true);
      }
      return [];
    }
    if (sql.startsWith("UPDATE blob_leases\nSET reclaimed = true")) {
      const sha = text(p[0]);
      const lease = this.leases.get(sha);
      if (lease === undefined || !lease.expired || lease.reclaimed || this.artifacts.has(sha)) return [];
      lease.reclaimed = true;
      return [{ sha256: sha }];
    }
    if (sql.startsWith("SELECT sha256, byte_size FROM blob_leases")) {
      return [...this.leases]
        .filter(([sha, lease]) => lease.expired && !lease.reclaimed && !this.artifacts.has(sha))
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([sha, lease]) => ({ sha256: sha, byte_size: lease.bytes }));
    }
    if (sql.startsWith("SELECT 1 FROM blob_tenant_uploads")) {
      return this.seal(text(p[0]), text(p[1]), false) ? [{ ok: 1 }] : [];
    }
    if (sql.startsWith("SELECT 1 FROM blob_leases") && sql.includes("leased_until > clock_timestamp()")) {
      return this.seal(text(p[0]), text(p[1]), true) ? [{ ok: 1 }] : [];
    }
    if (sql.includes(" leased_until > clock_timestamp()")) {
      const lease = this.leases.get(text(p[0]));
      return lease === undefined || lease.reclaimed || lease.expired ? [] : [{ sha256: text(p[0]) }];
    }
    if (sql.includes("SELECT reclaimed FROM blob_leases")) {
      const lease = this.leases.get(text(p[0]));
      return lease === undefined ? [] : [{ reclaimed: lease.reclaimed }];
    }
    if (sql.includes("SELECT byte_size FROM blob_leases WHERE sha256 = $1 AND reclaimed = false")) {
      const lease = this.leases.get(text(p[0]));
      return lease === undefined || lease.reclaimed ? [] : [{ byte_size: lease.bytes }];
    }
    if (sql.includes("SUM(byte_size)")) {
      const n = [...this.leases].reduce((sum, [sha, lease]) => (
        lease.reclaimed || this.artifacts.has(sha) ? sum : sum + lease.bytes
      ), 0);
      return [{ n }];
    }
    if (sql.includes("SELECT byte_size FROM artifacts WHERE sha256")) {
      const row = this.artifacts.get(text(p[0]));
      return row === undefined ? [] : [{ byte_size: row.bytes }];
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
    if (sql.includes("count(*)")) return [{ n: 0 }];
    return [];
  }

  /** `liveLease` is the R9 rule: the lease row itself names the tenant and is still live. */
  private seal(sha: string, tenant: string, liveLease: boolean): boolean {
    const lease = this.leases.get(sha);
    if (liveLease) {
      if (lease !== undefined && lease.tenant === tenant && !lease.reclaimed && !lease.expired) return true;
      if (this.artifacts.get(sha)?.tenant === tenant) return true;
    } else {
      const uploaded = this.uploads.get(`${tenant}\t${sha}`) === false;
      if (uploaded && lease !== undefined && !lease.reclaimed) return true;
    }
    return this.refs.some((row) => row.sha === sha && row.tenant === tenant);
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
  reclaimBlobs(): Promise<void>;
}

function goal(ref: string, sha: string): { draft: Record<string, unknown>; artifacts: readonly { kind: "ci_log"; sha256: string }[] } {
  return {
    draft: receivedDraft({ externalRef: ref, evidence: [`artifact:${sha}`] }) as Record<string, unknown>,
    artifacts: [{ kind: "ci_log", sha256: sha }],
  };
}

function encode(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

function dataRoot(label: string): string {
  const root = tmp(label);
  mkdirSync(root, { recursive: true, mode: 0o700 });
  chmodSync(root, 0o700);
  return root;
}

function finals(root: string, sha: string): string[] {
  return readdirSync(join(root, "blobs", sha.slice(0, 2))).filter((name) => !name.startsWith("."));
}

async function openPg(db: Ledger, root: string, tenant: string): Promise<Store> {
  const bindPostgres = await importOrFail<(store: Store, client: Ledger, config: unknown) => void>(
    "src/infra/store/postgres/engine.ts",
    "bindPostgres",
  );
  const store = {} as Store;
  bindPostgres(store, db, { tenant_id: tenant, data_dir: root, host_id: "host-a" });
  return store;
}

it("R10-04 postgres: two tenants that both uploaded the same bytes each seal it, a third does not", async () => {
  const root = dataRoot("r10-tenants");
  const db = new Ledger();
  const tenantA = await openPg(db, root, "tenant-a");
  const tenantB = await openPg(db, root, "tenant-b");
  const tenantC = await openPg(db, root, "tenant-c");
  const bytes = encode(BODY);
  const first = await tenantA.putBlob(bytes);
  const second = await tenantB.putBlob(bytes);
  expect(second.sha256).toBe(first.sha256);
  expect(finals(root, first.sha256)).toEqual([first.sha256]);
  const sealedA = await tenantA.createGoal(goal("ref-a", first.sha256), { max_active: 4 });
  const sealedB = await tenantB.createGoal(goal("ref-b", first.sha256), { max_active: 4 });
  expect({ a: sealedA.created, b: sealedB.created }).toEqual({ a: true, b: true });
  // One physical row per sha256 cannot carry two tenants, so each upload is its own row.
  expect(db.uploadWrites()).toEqual([["tenant-a", first.sha256], ["tenant-b", first.sha256]]);
  const goalA = String(sealedA.goal["goal_id"]);
  const goalB = String(sealedB.goal["goal_id"]);
  expect(await tenantA.getArtifact(goalA, first.sha256)).toEqual(bytes);
  expect(await tenantB.getArtifact(goalB, first.sha256)).toEqual(bytes);
  const mark = db.calls.length;
  await expect(tenantC.createGoal(goal("ref-c", first.sha256), { max_active: 4 })).rejects.toMatchObject(MISSING);
  expect(db.calls.slice(mark).some((call) => call.sql.includes("INSERT INTO goals"))).toBe(false);
  expect(db.uploadWrites()).toHaveLength(2);
  expect(finals(root, first.sha256)).toEqual([first.sha256]);
});

it("R10-04 postgres: an expired lease seals until reclaim runs, and not after", async () => {
  const root = dataRoot("r10-gc-create");
  const db = new Ledger();
  const store = await openPg(db, root, "default");
  const leasedBytes = encode("leased");
  const leased = await store.putBlob(leasedBytes);
  // The owner backdates the lease. No reclaim has run, so the file is still there.
  db.expire(leased.sha256);
  const committed = await store.createGoal(goal("commit-first", leased.sha256), { max_active: 4 });
  expect(committed.created).toBe(true);
  const goalId = String(committed.goal["goal_id"]);
  expect(await store.getArtifact(goalId, leased.sha256)).toEqual(leasedBytes);

  // Reclaim first: the blob is gone and its upload authorizations end with it.
  const secondBytes = encode("second");
  const second = await store.putBlob(secondBytes);
  db.expire(second.sha256);
  await store.reclaimBlobs();
  expect(finals(root, second.sha256)).toEqual([]);
  expect(finals(root, leased.sha256)).toEqual([leased.sha256]);
  const mark = db.calls.length;
  await expect(store.createGoal(goal("reclaim-first", second.sha256), { max_active: 4 })).rejects.toMatchObject(MISSING);
  expect(db.calls.slice(mark).some((call) => call.sql.includes("INSERT INTO goals"))).toBe(false);
  // A new upload is a new authorization.
  await store.putBlob(secondBytes);
  expect(db.uploadWrites()).toEqual([["default", leased.sha256], ["default", second.sha256], ["default", second.sha256]]);
  const again = await store.createGoal(goal("reclaim-first", second.sha256), { max_active: 4 });
  expect(again.created).toBe(true);
  expect(await store.getArtifact(String(again.goal["goal_id"]), second.sha256)).toEqual(secondBytes);
});

interface SharedBackend {
  blobs: Map<string, { tenant_id: string }>;
  artifacts: { tenant_id: string; sha256: string }[];
}

interface FakeStore extends Store {
  start(): Promise<void>;
  dispose(): Promise<void>;
}

async function openFake(tenant: string, backend: SharedBackend, time: { ms: number }): Promise<FakeStore> {
  const loaded = await importAllOrFail<{
    EventStoreFactory: { create(kind: string, config: unknown): FakeStore };
  }>("src/infra/store/index.ts", ["EventStoreFactory"]);
  const store = loaded.EventStoreFactory.create("fake", {
    tenant_id: tenant,
    clock: { now: () => time.ms },
    blob_backend: backend,
  });
  await store.start();
  return store;
}

it("R10-04 fake: two tenants that both uploaded the same bytes each seal it, a third does not", async () => {
  const time = { ms: Date.parse("2026-11-28T00:00:00.000Z") };
  const backend: SharedBackend = { blobs: new Map(), artifacts: [] };
  const tenantA = await openFake("tenant-a", backend, time);
  const tenantB = await openFake("tenant-b", backend, time);
  const tenantC = await openFake("tenant-c", backend, time);
  try {
    const bytes = encode(BODY);
    const first = await tenantA.putBlob(bytes);
    const second = await tenantB.putBlob(bytes);
    expect(second.sha256).toBe(first.sha256);
    expect(backend.blobs.size).toBe(1);
    const sealedA = await tenantA.createGoal(goal("fake-a", first.sha256), { max_active: 4 });
    const sealedB = await tenantB.createGoal(goal("fake-b", first.sha256), { max_active: 4 });
    expect({ a: sealedA.created, b: sealedB.created }).toEqual({ a: true, b: true });
    const goalA = String(sealedA.goal["goal_id"]);
    const goalB = String(sealedB.goal["goal_id"]);
    expect(await tenantA.getArtifact(goalA, first.sha256)).toEqual(bytes);
    expect(await tenantB.getArtifact(goalB, first.sha256)).toEqual(bytes);
    expect(await tenantB.getArtifact(goalA, first.sha256)).toBeNull();
    await expect(tenantC.createGoal(goal("fake-c", first.sha256), { max_active: 4 })).rejects.toMatchObject(MISSING);
    expect(backend.blobs.size).toBe(1);
  } finally {
    await tenantA.dispose();
    await tenantB.dispose();
    await tenantC.dispose();
  }
});

it("R10-04 fake: an expired lease seals until reclaim runs, and not after", async () => {
  const time = { ms: Date.parse("2026-11-28T00:00:00.000Z") };
  const backend: SharedBackend = { blobs: new Map(), artifacts: [] };
  const store = await openFake("default", backend, time);
  try {
    const leasedBytes = encode("leased");
    const leased = await store.putBlob(leasedBytes);
    time.ms += LEASE_MS + 1;
    const committed = await store.createGoal(goal("fake-commit-first", leased.sha256), { max_active: 4 });
    expect(committed.created).toBe(true);
    const goalId = String(committed.goal["goal_id"]);
    expect(await store.getArtifact(goalId, leased.sha256)).toEqual(leasedBytes);

    const secondBytes = encode("second");
    const second = await store.putBlob(secondBytes);
    time.ms += LEASE_MS + 1;
    await store.reclaimBlobs();
    expect(backend.blobs.has(second.sha256)).toBe(false);
    expect(backend.blobs.has(leased.sha256)).toBe(true);
    await expect(store.createGoal(goal("fake-reclaim-first", second.sha256), { max_active: 4 })).rejects.toMatchObject(MISSING);
    await store.putBlob(secondBytes);
    const again = await store.createGoal(goal("fake-reclaim-first", second.sha256), { max_active: 4 });
    expect(again.created).toBe(true);
    expect(await store.getArtifact(String(again.goal["goal_id"]), second.sha256)).toEqual(secondBytes);
  } finally {
    await store.dispose();
  }
});

function tableBody(sql: string, name: string): string {
  const match = new RegExp(`CREATE TABLE ${name} \\(([\\s\\S]*?)\\n\\);`).exec(sql);
  return match?.[1] ?? "";
}

it("R10-04 0002 adds the per-tenant upload ledger without a DELETE grant and leaves 0001 untouched", async () => {
  const { listMigrationFiles, sha256Bytes } = await importAllOrFail<{
    listMigrationFiles(dir: string): { version: number; name: string }[];
    sha256Bytes(bytes: Uint8Array): string;
  }>("src/infra/store/index.ts", ["listMigrationFiles", "sha256Bytes"]);
  const files = listMigrationFiles(repoPath("migrations"));
  expect(files.map((file) => [file.version, file.name])).toEqual([
    [1, "init"],
    [2, "blob_tenant_uploads"],
    [3, "goal_terminal_state"],
    [4, "kill_request_audit_context"],
  ]);
  expect(sha256Bytes(readFileSync(repoPath("migrations/0001_init.sql")))).toBe(INIT_SHA256);
  const sql = readFileSync(repoPath("migrations/0002_blob_tenant_uploads.sql"), "utf8");
  expect(sql).not.toMatch(/\bBEGIN\b/);
  expect(sql).not.toMatch(/\bCOMMIT\b/);
  expect(sql).not.toMatch(/CREATE ROLE/i);
  expect(sql).not.toMatch(/CREATE DATABASE/i);
  expect(sql).not.toMatch(/GRANT DELETE/i);
  expect(sql).not.toMatch(/GRANT TRUNCATE/i);
  expect(sql).not.toMatch(/GRANT ALL/i);
  // Additive only: no table from an earlier migration is created again or altered.
  expect(sql).not.toMatch(/\bALTER TABLE\b/i);
  expect(sql.match(/CREATE TABLE (\w+)/g)).toEqual(["CREATE TABLE blob_tenant_uploads"]);
  const table = tableBody(sql, "blob_tenant_uploads");
  expect(table).toContain("tenant_id text NOT NULL DEFAULT 'default'");
  expect(table).toContain("sha256 text NOT NULL");
  expect(table).toContain("uploaded_at timestamptz NOT NULL DEFAULT clock_timestamp()");
  // C2-PRIV-01 gives the application role no DELETE anywhere, so reclaim is recorded.
  expect(table).toContain("reclaimed boolean NOT NULL DEFAULT false");
  expect(table).toContain("PRIMARY KEY (tenant_id, sha256)");
  // Existing unreclaimed leases were written by the tenant they name.
  expect(sql).toContain("INSERT INTO blob_tenant_uploads (tenant_id, sha256)");
  expect(sql).toContain("SELECT tenant_id, sha256 FROM blob_leases WHERE reclaimed = false");
  expect(sql).toContain("ON CONFLICT (tenant_id, sha256) DO NOTHING");
  expect(sql).toContain("REVOKE ALL ON TABLE blob_tenant_uploads FROM PUBLIC;");
  expect(sql).toContain("GRANT SELECT, INSERT, UPDATE ON TABLE blob_tenant_uploads TO cimedic_app;");
});
