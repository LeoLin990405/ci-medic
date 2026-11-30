// R30-03: a canonical artifact that is a regular file with corrupt bytes must
// be repaired by re-uploading the same content, under the per-SHA lock, with an
// atomic replacement. A crash-interrupted rotation may not leave a missing
// canonical path behind.
import { chmodSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";
const BODY = new TextEncoder().encode("r30-03-body");

type Rows = Record<string, unknown>[];

interface LeaseRow {
  reclaimed: boolean;
  expired: boolean;
  byte_size: number;
}

class Ledger {
  readonly leases = new Map<string, LeaseRow>();
  readonly uploads = new Set<string>();
  readonly artifacts = new Map<string, number>();
  readonly refs: Array<{ goal: string; sha: string; kind: string; tenant: string }> = [];
  readonly goals = new Set<string>([GOAL]);

  answer(sql: string, p: readonly unknown[]): Rows {
    const sha = String(p[0] ?? "");
    if (sql.includes("INSERT INTO blob_leases")) {
      this.leases.set(String(p[1]), { reclaimed: false, expired: false, byte_size: Number(p[2]) });
      return [];
    }
    if (sql.includes("INSERT INTO blob_tenant_uploads")) {
      this.uploads.add(String(p[1]));
      return [];
    }
    if (sql.includes("SELECT sha256, byte_size FROM blob_leases")) {
      return [...this.leases.entries()]
        .filter(([id, row]) => !row.reclaimed && row.expired && !this.artifacts.has(id))
        .map(([id, row]) => ({ sha256: id, byte_size: row.byte_size }));
    }
    if (sql.includes("SET reclaimed = true") && sql.includes("blob_leases")) {
      const row = this.leases.get(sha);
      if (row === undefined || row.reclaimed || !row.expired || this.artifacts.has(sha)) return [];
      row.reclaimed = true;
      return [{ sha256: sha }];
    }
    if (sql.includes("UPDATE blob_tenant_uploads")) {
      this.uploads.delete(sha);
      return [];
    }
    if (sql.includes("SELECT reclaimed FROM blob_leases")) {
      const row = this.leases.get(sha);
      return row === undefined ? [] : [{ reclaimed: row.reclaimed }];
    }
    if (sql.includes("SELECT byte_size FROM blob_leases")) {
      const row = this.leases.get(sha);
      return row === undefined || row.reclaimed ? [] : [{ byte_size: row.byte_size }];
    }
    if (sql.includes("SELECT sha256 FROM blob_leases")) {
      const row = this.leases.get(sha);
      return row === undefined || row.reclaimed || row.expired ? [] : [{ sha256: sha }];
    }
    if (sql.includes("FROM blob_tenant_uploads WHERE sha256 = $1 AND reclaimed = false")) {
      return this.uploads.has(sha) ? [{ tenant_id: "default" }] : [];
    }
    if (sql.includes("SELECT 1 FROM blob_tenant_uploads u")) {
      const row = this.leases.get(sha);
      const uploaded = this.uploads.has(sha) && row !== undefined && !row.reclaimed;
      const referenced = this.refs.some((ref) => ref.sha === sha && ref.tenant === String(p[1]));
      return uploaded || referenced ? [{ ok: 1 }] : [];
    }
    if (sql.includes("SELECT byte_size FROM artifacts")) {
      const size = this.artifacts.get(sha);
      return size === undefined ? [] : [{ byte_size: size }];
    }
    if (sql.includes("INSERT INTO artifacts")) {
      if (!this.artifacts.has(String(p[1]))) this.artifacts.set(String(p[1]), Number(p[2]));
      return [];
    }
    if (sql.includes("SELECT 1 FROM artifact_refs WHERE goal_id = $1 AND sha256 = $2 AND kind = $3")) {
      const hit = this.refs.some((ref) => ref.goal === String(p[0]) && ref.sha === String(p[1]) && ref.kind === String(p[2]) && ref.tenant === String(p[3]));
      return hit ? [{ ok: 1 }] : [];
    }
    if (sql.includes("SELECT 1 FROM artifact_refs")) {
      const hit = this.refs.some((ref) => ref.goal === String(p[0]) && ref.sha === String(p[1]) && ref.tenant === String(p[2]));
      return hit ? [{ ok: 1 }] : [];
    }
    if (sql.includes("INSERT INTO artifact_refs")) {
      this.refs.push({ goal: String(p[1]), sha: String(p[2]), kind: String(p[3]), tenant: String(p[0]) });
      return [];
    }
    if (sql.includes("SELECT id FROM goals")) {
      return this.goals.has(sha) ? [{ id: sha }] : [];
    }
    if (sql.includes("COALESCE(SUM(byte_size)")) {
      let sum = 0;
      for (const [id, row] of this.leases) {
        if (!row.reclaimed && !this.artifacts.has(id)) sum += row.byte_size;
      }
      return [{ n: sum }];
    }
    return [];
  }
}

class Session {
  constructor(readonly db: Ledger) {}
  on(): void { return undefined; }
  end(): Promise<void> { return Promise.resolve(); }
  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    return { rows: this.db.answer(sql, params) };
  }
}

interface Store {
  putArtifact(goalId: string, kind: string, bytes: Uint8Array): Promise<{ sha256: string; bytes: number; duplicate: boolean }>;
  getArtifact(goalId: string, sha: string): Promise<Uint8Array | null>;
}

interface Disk {
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  publishAsync(sha: string): Promise<void>;
  readAsync(sha: string): Promise<Uint8Array | null>;
}

function dataDir(label: string): string {
  const dir = tmp(label);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

async function openStore(dir: string, hooks?: Record<string, unknown>): Promise<Store> {
  const db = new Ledger();
  const bindPostgres = await importOrFail<
    (store: Store, client: Session, config: unknown, hooks?: Record<string, unknown>) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as Store;
  bindPostgres(store, new Session(db), { tenant_id: "default", data_dir: dir, host_id: "host-a" }, hooks);
  return store;
}

async function openDisk(dir: string, hooks?: { beforePinnedSyscall?: () => void | Promise<void> }): Promise<Disk> {
  const DiskArtifacts = await importOrFail<new (dir: string, hostId?: string, hooks?: unknown) => Disk>(
    "src/infra/store/postgres/disk.ts",
    "DiskArtifacts",
  );
  return new DiskArtifacts(dir, "host-a", hooks);
}

it("R30-03 a corrupt already-referenced canonical file is repaired by putArtifact", async () => {
  const dir = dataDir("r30-03-corrupt");
  const store = await openStore(dir);
  const first = await store.putArtifact(GOAL, "ci_log", BODY);
  expect(await store.getArtifact(GOAL, first.sha256)).toEqual(BODY);
  const leaf = join(dir, "blobs", first.sha256.slice(0, 2), first.sha256);
  // A published leaf is mode 0400. The corruption setup must be allowed to
  // overwrite it, exactly as the R22 corrupt-blob test does.
  chmodSync(leaf, 0o600);
  const corrupt = readFileSync(leaf);
  corrupt[0] = (corrupt[0] ?? 0) ^ 0xff;
  writeFileSync(leaf, corrupt, { mode: 0o600 });
  expect(readFileSync(leaf)).not.toEqual(Buffer.from(BODY));

  // Re-uploading the same content must atomically replace the corrupt regular
  // file. The base path returned StoreUnavailable on every retry.
  const repaired = await store.putArtifact(GOAL, "ci_log", BODY);
  expect(repaired.sha256).toBe(first.sha256);
  expect(await store.getArtifact(GOAL, first.sha256)).toEqual(BODY);
  expect(readFileSync(leaf)).toEqual(Buffer.from(BODY));
}, 30_000);

it("R30-03 an interrupted rotation leaves the prior canonical bytes readable and retries cleanly", async () => {
  const dir = dataDir("r30-03-rotation");
  let arm = false;
  const disk = await openDisk(dir, {
    beforePinnedSyscall() {
      if (arm) throw new Error("simulated crash before the canonical rename");
    },
  });
  const first = await disk.stageAsync(BODY);
  await disk.publishAsync(first.sha256);
  const staged = await disk.stageAsync(BODY);
  arm = true;
  let thrown: unknown;
  try {
    await disk.publishAsync(staged.sha256).catch((error: unknown) => { thrown = error; });
  } finally {
    arm = false;
  }
  expect(thrown).toBeDefined();
  expect(await disk.readAsync(first.sha256), "the prior canonical bytes were lost across the interrupted rotation").toEqual(BODY);
  // No canonical rename ran, so the same staged bytes can be retried.
  await disk.publishAsync(staged.sha256);
  expect(await disk.readAsync(first.sha256)).toEqual(BODY);
  expect(readdirSync(join(dir, "blobs")).filter((name) => name.startsWith(".pub-"))).toEqual([]);
}, 30_000);
