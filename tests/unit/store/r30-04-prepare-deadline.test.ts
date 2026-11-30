// R30-04: prepare/sweep I/O shares the artifact deadline and the caller signal,
// so a hung directory scan cannot leave the serialized queue blocked for
// schedulerAlive or the next caller. A confirmed COMMIT is not reported as
// commit_unknown just because a later non-DB cleanup timed out.
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";
const BODY = new TextEncoder().encode("r30-04-body");

const control = vi.hoisted(() => ({
  hangPrepare: false,
  pending: [] as Array<() => void>,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const realReaddir = actual.readdir;
  return {
    ...actual,
    readdir: ((path: string, callback: (error: Error | null, names: string[]) => void) => {
      if (control.hangPrepare && String(path).endsWith("/blobs")) {
        control.pending.push(() => realReaddir(path, callback));
        return;
      }
      realReaddir(path, callback);
    }) as typeof realReaddir,
  };
});

type Rows = Record<string, unknown>[];

interface RefStore {
  getArtifact(goalId: string, sha: string, opts?: { signal?: AbortSignal }): Promise<Uint8Array | null>;
  schedulerAlive(windowS: number): Promise<boolean>;
}

interface BlobStore {
  putBlob(bytes: Uint8Array, opts?: { signal?: AbortSignal }): Promise<{ sha256: string; bytes: number }>;
}

function dataDir(label: string): string {
  const dir = tmp(label);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

async function openDisk(dir: string): Promise<{ stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>; publishAsync(sha: string): Promise<void> }> {
  const DiskArtifacts = await importOrFail<new (dir: string, hostId?: string) => { stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>; publishAsync(sha: string): Promise<void> }>(
    "src/infra/store/postgres/disk.ts",
    "DiskArtifacts",
  );
  return new DiskArtifacts(dir, "host-a");
}

function compressArtifactTimers(compressed = 250): { restore(): void } {
  const realSetTimeout = globalThis.setTimeout;
  const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
    const delay = typeof ms === "number" && ms >= 9_000 ? compressed : ms;
    return realSetTimeout(fn, delay, ...args);
  }) as typeof setTimeout);
  return { restore: () => spy.mockRestore() };
}

class RefDb {
  on(): void { return undefined; }
  end(): Promise<void> { return Promise.resolve(); }
  async query(sql: string): Promise<{ rows: Rows }> {
    if (sql.includes("FROM artifact_refs")) return { rows: [{ ok: 1 }] };
    if (sql.includes("FROM host_heartbeats")) return { rows: [{ alive: 1 }] };
    return { rows: [] };
  }
}

async function bindRefStore(root: string): Promise<RefStore> {
  const bindPostgres = await importOrFail<
    (store: RefStore, client: RefDb, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as RefStore;
  bindPostgres(store, new RefDb(), { tenant_id: "default", data_dir: root, host_id: "host-a" });
  return store;
}

function releasePending(): void {
  for (const run of control.pending.splice(0)) run();
}

function settleWithin<T>(pending: Promise<T>, ms: number, label: string): Promise<T> {
  return Promise.race([
    pending,
    new Promise<never>((_resolve, reject) => { setTimeout(() => reject(new Error(label)), ms); }),
  ]);
}

it("R30-04 a hung prepare rejects at the deadline and the same instance serves liveness and the next read", async () => {
  const root = dataDir("r30-04-prepare");
  const disk = await openDisk(root);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  const store = await bindRefStore(root);
  const clock = compressArtifactTimers();
  control.hangPrepare = true;
  try {
    const started = Date.now();
    let thrown: unknown;
    await store.getArtifact(GOAL, staged.sha256).catch((error: unknown) => { thrown = error; });
    expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
    expect(Date.now() - started, "the hung prepare outlived the artifact deadline").toBeLessThan(1_500);
    control.hangPrepare = false;
    // The abandoned prepare stays parked. Only the bounded job has to return.
    const alive = await settleWithin(store.schedulerAlive(10), 1_500, "schedulerAlive queued behind the hung prepare");
    expect(alive).toBe(true);
    const follow = await settleWithin(store.getArtifact(GOAL, staged.sha256), 1_500, "the next read queued behind the hung prepare");
    expect(follow).toEqual(BODY);
  } finally {
    control.hangPrepare = false;
    releasePending();
    clock.restore();
  }
}, 30_000);

class ReclaimDb {
  readonly sql: string[] = [];
  constructor(readonly staleSha: string) {}
  on(): void { return undefined; }
  end(): Promise<void> { return Promise.resolve(); }
  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    this.sql.push(sql);
    const sha = String(params[0] ?? "");
    if (sql.includes("SELECT sha256, byte_size FROM blob_leases")) {
      return { rows: [{ sha256: this.staleSha, byte_size: BODY.byteLength }] };
    }
    if (sql.includes("SET reclaimed = true") && sql.includes("blob_leases")) {
      return { rows: [{ sha256: this.staleSha }] };
    }
    if (sql.includes("SELECT reclaimed FROM blob_leases")) return { rows: [{ reclaimed: true }] };
    if (sql.includes("SELECT byte_size FROM blob_leases")) return { rows: [] };
    if (sql.includes("SELECT sha256 FROM blob_leases")) return { rows: [{ sha256: "live" }] };
    if (sql.includes("COALESCE(SUM(byte_size)")) return { rows: [{ n: 0 }] };
    if (sql.includes("SELECT 1 FROM blob_tenant_uploads u") || sql.includes("FROM artifact_refs")) return { rows: [{ ok: 1 }] };
    if (sha === this.staleSha) return { rows: [] };
    return { rows: [] };
  }
}

async function bindBlobStore(root: string, db: ReclaimDb): Promise<BlobStore> {
  const bindPostgres = await importOrFail<
    (store: BlobStore, client: ReclaimDb, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as BlobStore;
  bindPostgres(store, db, { tenant_id: "default", data_dir: root, host_id: "host-a" });
  return store;
}

it("R30-04 a confirmed reclaim COMMIT followed by a hung cleanup is not commit_unknown", async () => {
  const root = dataDir("r30-04-commit-cleanup");
  const staleSha = "ab".repeat(32);
  mkdirSync(join(root, "blobs", staleSha.slice(0, 2)), { recursive: true, mode: 0o700 });
  chmodSync(join(root, "blobs"), 0o700);
  chmodSync(join(root, "blobs", staleSha.slice(0, 2)), 0o700);
  const { writeFileSync } = await import("node:fs");
  writeFileSync(join(root, "blobs", staleSha.slice(0, 2), staleSha), new TextEncoder().encode("stale"));
  const db = new ReclaimDb(staleSha);
  const store = await bindBlobStore(root, db);
  process.env["C2_OFFLOOP_UNLINK_STALL_MS"] = "10000";
  const clock = compressArtifactTimers(800);
  let thrown: unknown;
  try {
    await store.putBlob(BODY).catch((error: unknown) => { thrown = error; });
  } finally {
    delete process.env["C2_OFFLOOP_UNLINK_STALL_MS"];
    clock.restore();
  }
  expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
  expect(db.sql.some((sql) => sql.trim().toUpperCase() === "COMMIT"), "the reclaim transaction never committed").toBe(true);
  expect((thrown as { commit_unknown?: boolean } | undefined)?.commit_unknown, "a confirmed COMMIT was reported as unknown after a cleanup timeout").not.toBe(true);
}, 30_000);

class PreCommitDb extends RefDb {
  readonly sql: string[] = [];
  hang = false;
  override async query(sql: string): Promise<{ rows: Rows }> {
    this.sql.push(sql);
    if (this.hang && sql.includes("INSERT INTO blob_leases")) return new Promise<{ rows: Rows }>(() => undefined);
    return super.query(sql);
  }
}

it("R30-04 a pre-COMMIT timeout remains a plain StoreUnavailable", async () => {
  const root = dataDir("r30-04-precommit");
  const db = new PreCommitDb();
  const bindPostgres = await importOrFail<
    (store: BlobStore, client: PreCommitDb, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as BlobStore;
  bindPostgres(store, db, { tenant_id: "default", data_dir: root, host_id: "host-a" });
  const clock = compressArtifactTimers(200);
  db.hang = true;
  let thrown: unknown;
  try {
    await store.putBlob(BODY).catch((error: unknown) => { thrown = error; });
  } finally {
    db.hang = false;
    clock.restore();
  }
  expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
  expect((thrown as { commit_unknown?: boolean } | undefined)?.commit_unknown, "a statement before COMMIT was reported as an unknown commit").not.toBe(true);
}, 30_000);
