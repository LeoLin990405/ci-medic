// R11-04: putBlob reclaims old blobs before it checks quota and publishes the
// new one. When a later step rolls back, the revocation of the old tenant's
// seal eligibility must survive: the bytes are gone, so the eligibility must
// stay gone. A later upload of the same digest by another tenant must not
// resurrect the first tenant's authorization.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { receivedDraft } from "../../helpers/c2/builders.js";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const LEASE_MS = 10 * 60 * 1000;

type Rows = Record<string, unknown>[];

interface Lease {
  tenant: string;
  bytes: number;
  leasedUntil: number;
  reclaimed: boolean;
}

interface Upload {
  reclaimed: boolean;
}

/**
 * A stateful blob ledger on a controllable clock. ROLLBACK restores every row
 * written since BEGIN, exactly like the database; the disk is real, so a
 * deleted file never comes back with the rows.
 */
class BlobDb {
  readonly leases = new Map<string, Lease>();
  readonly uploads = new Map<string, Upload>();
  readonly artifacts = new Set<string>();
  now = Date.parse("2026-11-28T00:00:00.000Z");
  private snapshot: { leases: Map<string, Lease>; uploads: Map<string, Upload> } | undefined;

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    if (sql === "BEGIN") {
      this.snapshot = {
        leases: new Map([...this.leases].map(([key, value]) => [key, { ...value }])),
        uploads: new Map([...this.uploads].map(([key, value]) => [key, { ...value }])),
      };
      return { rows: [] };
    }
    if (sql === "ROLLBACK") {
      if (this.snapshot !== undefined) {
        this.leases.clear();
        for (const [key, value] of this.snapshot.leases) this.leases.set(key, value);
        this.uploads.clear();
        for (const [key, value] of this.snapshot.uploads) this.uploads.set(key, value);
        this.snapshot = undefined;
      }
      return { rows: [] };
    }
    if (sql === "COMMIT") {
      this.snapshot = undefined;
      return { rows: [] };
    }
    return { rows: this.answer(sql, params) };
  }

  private answer(sql: string, p: readonly unknown[]): Rows {
    const sha = typeof p[0] === "string" ? p[0] : "";
    if (sql.includes("pg_advisory_xact_lock")) return [];
    if (sql.includes("FROM blob_leases") && sql.includes("reclaimed = false") && sql.includes("leased_until <= clock_timestamp()")) {
      return [...this.leases.entries()]
        .filter(([key, lease]) => !lease.reclaimed && lease.leasedUntil <= this.now && !this.artifacts.has(key))
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, lease]) => ({ sha256: key, byte_size: lease.bytes }));
    }
    if (sql.includes("UPDATE blob_leases") && sql.includes("SET reclaimed = true")) {
      const lease = this.leases.get(sha);
      if (lease === undefined || lease.reclaimed || lease.leasedUntil > this.now || this.artifacts.has(sha)) return [];
      lease.reclaimed = true;
      return [{ sha256: sha }];
    }
    if (sql.includes("UPDATE blob_tenant_uploads")) {
      for (const [key, upload] of this.uploads) {
        if (key.endsWith(`\t${sha}`)) upload.reclaimed = true;
      }
      return [];
    }
    if (sql.includes("SELECT reclaimed FROM blob_leases")) {
      const lease = this.leases.get(sha);
      return lease === undefined ? [] : [{ reclaimed: lease.reclaimed }];
    }
    if (sql.includes("SELECT byte_size FROM blob_leases")) {
      const lease = this.leases.get(sha);
      return lease === undefined || lease.reclaimed ? [] : [{ byte_size: lease.bytes }];
    }
    if (sql.includes("SUM(byte_size)")) {
      let n = 0;
      for (const [key, lease] of this.leases) {
        if (!lease.reclaimed && lease.bytes > 0 && !this.artifacts.has(key)) n += lease.bytes;
      }
      return [{ n }];
    }
    if (sql.includes("SELECT byte_size FROM artifacts")) {
      return this.artifacts.has(sha) ? [{ byte_size: 1 }] : [];
    }
    if (sql.includes("INSERT INTO blob_leases")) {
      const tenant = String(p[0]);
      const digest = String(p[1]);
      const bytes = Number(p[2]);
      this.leases.set(digest, { tenant, bytes, leasedUntil: this.now + LEASE_MS, reclaimed: false });
      return [];
    }
    if (sql.includes("INSERT INTO blob_tenant_uploads")) {
      this.uploads.set(`${String(p[0])}\t${String(p[1])}`, { reclaimed: false });
      return [];
    }
    if (sql.includes("FROM blob_leases") && sql.includes("leased_until > clock_timestamp()")) {
      const lease = this.leases.get(sha);
      return lease !== undefined && !lease.reclaimed && lease.leasedUntil > this.now ? [{ sha256: sha }] : [];
    }
    if (sql.includes("FROM blob_tenant_uploads u") && sql.includes("JOIN blob_leases")) {
      const digest = String(p[0]);
      const tenant = String(p[1]);
      const upload = this.uploads.get(`${tenant}\t${digest}`);
      const lease = this.leases.get(digest);
      if (upload !== undefined && !upload.reclaimed && lease !== undefined && !lease.reclaimed) return [{ ok: 1 }];
      return [];
    }
    if (sql.includes("clock_timestamp() AS now")) return [{ now: new Date(this.now).toISOString() }];
    if (sql.includes("count(*)")) return [{ n: 0 }];
    return [];
  }
}

interface Store {
  putBlob(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  createGoal(
    input: { draft: Record<string, unknown>; artifacts?: readonly { kind: "ci_log"; sha256: string }[] },
    limits: { max_active: number },
  ): Promise<{ created: boolean; goal: Record<string, unknown> }>;
}

async function open(db: BlobDb, tenant: string, root: string): Promise<Store> {
  const bindPostgres = await importOrFail<(store: Store, client: BlobDb, config: unknown) => void>(
    "src/infra/store/postgres/engine.ts",
    "bindPostgres",
  );
  const store = {} as Store;
  bindPostgres(store, db, { tenant_id: tenant, data_dir: root, host_id: `host-${tenant}`, unreferenced_limit_bytes: 100 });
  return store;
}

function blobPath(root: string, sha: string): string {
  return join(root, "blobs", sha.slice(0, 2), sha);
}

it("R11-04 a rolled-back putBlob keeps the old tenant's seal eligibility revoked after its bytes were reclaimed", async () => {
  const root = tmp("r11-04");
  const db = new BlobDb();
  const storeA = await open(db, "tenant-a", root);
  const storeB = await open(db, "tenant-b", root);
  const bytesY = new TextEncoder().encode("y".repeat(60));
  const bytesX = new TextEncoder().encode("x".repeat(120));

  const uploaded = await storeA.putBlob(bytesY);
  const shaY = uploaded.sha256;
  expect(existsSync(blobPath(root, shaY))).toBe(true);

  // The lease expires; the next upload reclaims it.
  db.now += LEASE_MS + 1000;
  // tenant-b's upload is over quota, so the publish step rolls back.
  await expect(storeB.putBlob(bytesX)).rejects.toMatchObject({ name: "StoreUnavailable", unreferenced_full: true });

  // The bytes are gone for good; the revocation must be durable, not rolled back.
  expect(existsSync(blobPath(root, shaY))).toBe(false);
  expect(db.leases.get(shaY)?.reclaimed).toBe(true);
  expect(db.uploads.get(`tenant-a\t${shaY}`)?.reclaimed).toBe(true);

  // tenant-b re-uploads the same digest and publishes the bytes again.
  const again = await storeB.putBlob(bytesY);
  expect(again.sha256).toBe(shaY);
  expect(existsSync(blobPath(root, shaY))).toBe(true);

  // tenant-a never re-uploaded: it must not inherit tenant-b's possession.
  await expect(storeA.createGoal({
    draft: receivedDraft({ externalRef: "r11-04-a", evidence: [`artifact:${shaY}`] }),
    artifacts: [{ kind: "ci_log", sha256: shaY }],
  }, { max_active: 4 })).rejects.toMatchObject({ name: "InvalidEvent" });

  // tenant-b, which did upload, seals the same digest.
  const sealed = await storeB.createGoal({
    draft: receivedDraft({ externalRef: "r11-04-b", evidence: [`artifact:${shaY}`] }),
    artifacts: [{ kind: "ci_log", sha256: shaY }],
  }, { max_active: 4 });
  expect(sealed.created).toBe(true);
});
