// R29-03: one deadline covers the queue wait, the helper open/read, the
// cleanup, and a COMMIT that has already been sent. A hung open or cleanup
// must not keep the serialized queue, and a COMMIT timeout after dispatch must
// surface commit_unknown instead of a plain StoreUnavailable.
import { chmodSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";
const BODY = new TextEncoder().encode("r29-03-body");
const OTHER = new TextEncoder().encode("r29-03-other");

const control = vi.hoisted(() => ({
  hangOpen: false,
  hangUnlink: false,
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs")>();
  const realOpen = actual.open;
  const realUnlink = actual.unlink;
  return {
    ...actual,
    open: ((path: string, flags: number, callback: (error: Error | null, fd: number) => void) => {
      if (control.hangOpen && String(path).includes(".rd-")) {
        setTimeout(() => realOpen(path, flags, callback), 5_000);
        return;
      }
      realOpen(path, flags, callback);
    }) as typeof realOpen,
    unlink: ((path: string, callback: (error: Error | null) => void) => {
      if (control.hangUnlink && String(path).includes(".rd-")) {
        setTimeout(() => realUnlink(path, callback), 5_000);
        return;
      }
      realUnlink(path, callback);
    }) as typeof realUnlink,
  };
});

type Rows = Record<string, unknown>[];

interface Disk {
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  publishAsync(sha: string): Promise<void>;
}

interface RefStore {
  getArtifact(goalId: string, sha: string, opts?: { signal?: AbortSignal }): Promise<Uint8Array | null>;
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

async function openDisk(dir: string): Promise<Disk> {
  const DiskArtifacts = await importOrFail<new (dir: string, hostId?: string) => Disk>(
    "src/infra/store/postgres/disk.ts",
    "DiskArtifacts",
  );
  return new DiskArtifacts(dir, "host-a");
}

class RefDb {
  on(): void { return undefined; }
  async end(): Promise<void> { return undefined; }
  async query(sql: string): Promise<{ rows: Rows }> {
    if (sql.includes("FROM artifact_refs") || sql.includes("FROM artifacts")) return { rows: [{ ok: 1 }] };
    return { rows: [] };
  }
}

async function bindRefStore(root: string): Promise<RefStore> {
  const db = new RefDb();
  const bindPostgres = await importOrFail<
    (store: RefStore, client: RefDb, config: unknown, hooks?: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as RefStore;
  bindPostgres(store, db, { tenant_id: "default", data_dir: root, host_id: "host-a" });
  return store;
}

function compressArtifactTimers(compressed = 250): { restore(): void } {
  const realSetTimeout = globalThis.setTimeout;
  const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: TimerHandler, ms?: number, ...args: unknown[]) => {
    const delay = typeof ms === "number" && ms >= 9_000 ? compressed : ms;
    return realSetTimeout(fn, delay, ...args);
  }) as typeof setTimeout);
  return { restore: () => spy.mockRestore() };
}

it("R29-03 a hung helper open times out without holding the serialized queue", async () => {
  const root = dataDir("r29-03-open");
  const disk = await openDisk(root);
  const first = await disk.stageAsync(BODY);
  await disk.publishAsync(first.sha256);
  const second = await disk.stageAsync(OTHER);
  await disk.publishAsync(second.sha256);
  const store = await bindRefStore(root);
  process.env["C2_OFFLOOP_STALL_MS"] = "5000";
  control.hangOpen = true;
  const clock = compressArtifactTimers();
  try {
    const started = Date.now();
    let thrown: unknown;
    try {
      await store.getArtifact(GOAL, first.sha256);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
    expect(Date.now() - started, "the hung open outlived the artifact deadline").toBeLessThan(1_500);
    control.hangOpen = false;
    delete process.env["C2_OFFLOOP_STALL_MS"];
    const followStart = Date.now();
    const bytes = await store.getArtifact(GOAL, second.sha256);
    expect(bytes).toEqual(OTHER);
    expect(Date.now() - followStart, "the next request queued behind the timed-out open").toBeLessThan(1_500);
  } finally {
    delete process.env["C2_OFFLOOP_STALL_MS"];
    control.hangOpen = false;
    clock.restore();
  }
}, 30_000);

it("R29-03 a hung helper cleanup times out without holding the serialized queue", async () => {
  const root = dataDir("r29-03-cleanup");
  const disk = await openDisk(root);
  const first = await disk.stageAsync(BODY);
  await disk.publishAsync(first.sha256);
  const second = await disk.stageAsync(OTHER);
  await disk.publishAsync(second.sha256);
  const store = await bindRefStore(root);
  process.env["C2_OFFLOOP_READ_STALL_MS"] = "5000";
  control.hangUnlink = true;
  const clock = compressArtifactTimers();
  try {
    const started = Date.now();
    let thrown: unknown;
    try {
      await store.getArtifact(GOAL, first.sha256);
    } catch (error) {
      thrown = error;
    }
    expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
    expect(Date.now() - started, "the hung cleanup outlived the artifact deadline").toBeLessThan(1_500);
    control.hangUnlink = false;
    delete process.env["C2_OFFLOOP_READ_STALL_MS"];
    const followStart = Date.now();
    const bytes = await store.getArtifact(GOAL, second.sha256);
    expect(bytes).toEqual(OTHER);
    expect(Date.now() - followStart, "the next request queued behind the timed-out cleanup").toBeLessThan(1_500);
  } finally {
    delete process.env["C2_OFFLOOP_READ_STALL_MS"];
    control.hangUnlink = false;
    clock.restore();
  }
}, 30_000);

class CommitDb {
  readonly sql: string[] = [];
  hangCommit = false;
  private readonly hung = new Promise<{ rows: Rows }>(() => undefined);
  on(): void { return undefined; }
  async end(): Promise<void> { return undefined; }
  async query(sql: string): Promise<{ rows: Rows }> {
    this.sql.push(sql);
    if (sql.trim().toUpperCase() === "COMMIT" && this.hangCommit) return this.hung;
    if (sql.includes("leased_until > clock_timestamp()")) return { rows: [{ sha256: "live" }] };
    if (sql.includes("COALESCE(SUM(byte_size)")) return { rows: [{ n: 0 }] };
    if (sql.includes("SELECT 1 FROM blob_tenant_uploads u") || sql.includes("FROM artifact_refs")) return { rows: [{ ok: 1 }] };
    return { rows: [] };
  }
}

async function bindBlobStore(root: string, db: CommitDb, hooks?: Record<string, unknown>): Promise<BlobStore> {
  const bindPostgres = await importOrFail<
    (store: BlobStore, client: CommitDb, config: unknown, hooks?: Record<string, unknown>) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as BlobStore;
  bindPostgres(store, db, { tenant_id: "default", data_dir: root, host_id: "host-a" }, hooks);
  return store;
}

it("R29-03 a COMMIT already sent when the outer deadline fires stays commit_unknown", async () => {
  const root = dataDir("r29-03-commit");
  const db = new CommitDb();
  let stall = false;
  const store = await bindBlobStore(root, db, {
    beforeFinalInstall() {
      if (!stall) return;
      db.hangCommit = true;
    },
  });
  const clock = compressArtifactTimers(1_500);
  let thrown: unknown;
  try {
    stall = true;
    try {
      await store.putBlob(BODY);
    } catch (error) {
      thrown = error;
    }
    expect(db.sql.some((sql) => sql.trim().toUpperCase() === "COMMIT"), "COMMIT was never sent").toBe(true);
    expect(thrown).toMatchObject({ name: "StoreUnavailable", commit_unknown: true });
    const afterCommit = db.sql.slice(db.sql.findIndex((sql) => sql.trim().toUpperCase() === "COMMIT") + 1);
    expect(afterCommit.some((sql) => sql.trim().toUpperCase() === "ROLLBACK"), "ROLLBACK after an uncertain COMMIT").toBe(false);
    // The serialized queue still moves after the unknown commit.
    db.hangCommit = false;
    stall = false;
    const followStart = Date.now();
    const written = await store.putBlob(OTHER);
    expect(written.bytes).toBe(OTHER.byteLength);
    expect(Date.now() - followStart, "the next request queued behind the hung COMMIT").toBeLessThan(2_500);
  } finally {
    clock.restore();
  }
}, 30_000);
