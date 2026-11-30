// R24-04: one artifact deadline covers GC unlink. A same-SHA publisher that
// overlaps a disconnect must keep its bytes, and an unlink that outlives the
// caller deadline must stop the child before the lock is released.
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const GOAL = "g_01JD00000000000000000000C2";
const tmp = useTmpDirs();
const BODY = new TextEncoder().encode("r24-04-same-sha");

type Rows = Record<string, unknown>[];

interface LeaseRow {
  reclaimed: boolean;
  expired: boolean;
  byte_size: number;
}

class SharedLedger {
  readonly leases = new Map<string, LeaseRow>();
  readonly uploads = new Set<string>();
  readonly artifacts = new Map<string, number>();
  readonly refs: Array<{ goal: string; sha: string; kind: string; tenant: string }> = [];
  readonly goals = new Set<string>([GOAL]);

  expire(sha: string): void {
    const row = this.leases.get(sha);
    if (row !== undefined) row.expired = true;
  }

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
  readonly connection = {
    stream: { destroy: (): void => { this.destroyed += 1; } },
    socket: { destroy: (): void => { this.destroyed += 1; } },
  };
  destroyed = 0;
  dead = false;
  constructor(readonly db: SharedLedger) {}
  on(): void { return undefined; }
  end(): Promise<void> { return Promise.resolve(); }
  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    if (this.dead) throw Object.assign(new Error("connection terminated"), { code: "ECONNRESET" });
    return { rows: this.db.answer(sql, params) };
  }
}

interface BlobStore {
  putBlob(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  putArtifact(goalId: string, kind: string, bytes: Uint8Array): Promise<{ sha256: string; bytes: number; duplicate: boolean }>;
  getArtifact(goalId: string, sha: string): Promise<Uint8Array | null>;
  reclaimBlobs(): Promise<void>;
}

interface GenerationHandle {
  dev: number;
  ino: number;
  close(): void;
}

interface Disk {
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  publishAsync(sha: string): Promise<void>;
  readAsync(sha: string): Promise<Uint8Array | null>;
  inspectGenerationAsync(sha: string): Promise<GenerationHandle | null>;
  removeGenerationAsync(sha: string, candidate: GenerationHandle | null): Promise<void>;
}

function dataDir(label: string): string {
  const dir = tmp(label);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

async function bind(session: Session, dir: string, hooks?: { afterGenerationCheck?: () => void }): Promise<BlobStore> {
  const bindPostgres = await importOrFail<
    (store: BlobStore, client: Session, config: unknown, hooks?: { beforeBlobReclaim?: () => void; afterGenerationCheck?: () => void }) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as BlobStore;
  const passed = {
    beforeBlobReclaim() { return undefined; },
    afterGenerationCheck: hooks?.afterGenerationCheck,
  };
  bindPostgres(store, session, { tenant_id: "default", data_dir: dir, host_id: "host-a" }, passed as never);
  return store;
}

async function openDisk(dir: string): Promise<Disk> {
  const DiskArtifacts = await importOrFail<
    new (dir: string, hostId?: string) => Disk
  >("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  return new DiskArtifacts(dir, "host-a");
}

it("R24-04 a same-SHA publish survives GC after the PG session drops", async () => {
  const dir = dataDir("r24-04-overlap");
  const db = new SharedLedger();
  const sessionA = new Session(db);
  const sessionB = new Session(db);
  let sha = "";
  let publish: Promise<unknown> = Promise.resolve();
  const storeA = await bind(sessionA, dir, {
    afterGenerationCheck() {
      sessionA.dead = true;
      publish = storeB.putBlob(BODY).then(() => storeB.putArtifact(GOAL, "ci_log", BODY));
    },
  });
  const storeB = await bind(sessionB, dir);
  const written = await storeA.putBlob(BODY);
  sha = written.sha256;
  db.expire(sha);
  process.env["C2_OFFLOOP_UNLINK_STALL_MS"] = "300";
  try {
    await storeA.reclaimBlobs().catch(() => undefined);
    await publish;
    expect(await storeB.getArtifact(GOAL, sha)).toEqual(BODY);
  } finally {
    delete process.env["C2_OFFLOOP_UNLINK_STALL_MS"];
  }
}, 20_000);

it("R24-04 a GC unlink that crosses the caller deadline stops the child before the lock is released", async () => {
  const dir = dataDir("r24-04-deadline");
  const disk = await openDisk(dir);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  const handle = await disk.inspectGenerationAsync(staged.sha256);
  expect(handle).not.toBeNull();
  const blobs = join(dir, "blobs");
  process.env["C2_OFFLOOP_UNLINK_STALL_MS"] = "10000";
  try {
  const started = Date.now();
  let thrown: unknown;
  let acquireAt = -1;
  const probe = (async () => {
    const acquireBlobLock = await importOrFail<
      (dir: string, dev: number, ino: number, blockMs: number, budgetMs: number) => Promise<{ ok: boolean; busy: boolean }>
    >("src/infra/store/postgres/blob-lock.ts", "acquireBlobLock");
    const releaseBlobLock = await importOrFail<
      (dir: string, commit: boolean, budgetMs: number) => Promise<void>
    >("src/infra/store/postgres/blob-lock.ts", "releaseBlobLock");
    const info = (await import("node:fs")).lstatSync(blobs);
    const began = Date.now();
    let contested = false;
    for (;;) {
      try {
        const taken = await acquireBlobLock(blobs, info.dev, info.ino, 0, 25_000);
        if (taken.ok) {
          await releaseBlobLock(blobs, false, 25_000);
          if (contested) {
            acquireAt = Date.now() - began;
            return;
          }
          continue;
        }
        if (!taken.busy) throw new Error("blob lock failed instead of waiting");
        contested = true;
      } catch (error) {
        if ((error as { name?: string }).name !== "StoreUnavailable") throw error;
        contested = true;
      }
      if (Date.now() - began > 25_000) throw new Error("blob lock wait exceeded 25s");
    }
  })();
  try {
    await disk.removeGenerationAsync(staged.sha256, handle);
  } catch (error) {
    thrown = error;
  }
  const elapsed = Date.now() - started;
  delete process.env["C2_OFFLOOP_UNLINK_STALL_MS"];
  await probe;
  await new Promise((resolve) => setTimeout(resolve, 500));
  const retry = await disk.stageAsync(new TextEncoder().encode("r24-04-after-timeout"));
  await disk.publishAsync(retry.sha256);
  expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
  expect(elapsed).toBeLessThanOrEqual(10_750);
  // R25-04: no 1s early-release grace. The next acquire must not beat the
  // caller return, and must wait for the unlink child to exit.
  // Allow a few ms of timer/scheduling skew; do not allow the old 1s grace.
  expect(acquireAt, "the lock was released before the caller returned").toBeGreaterThanOrEqual(elapsed - 25);
  expect(await disk.readAsync(staged.sha256)).toEqual(BODY);
  expect(await disk.readAsync(retry.sha256)).toEqual(new TextEncoder().encode("r24-04-after-timeout"));
  } finally {
    delete process.env["C2_OFFLOOP_UNLINK_STALL_MS"];
  }
}, 40_000);
