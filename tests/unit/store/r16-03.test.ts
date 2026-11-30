// R16-03: unlinkReclaimed must close the generation fd on every exit.
// A renewed lease, a live upload, a referenced artifact, and a failed recheck
// all return before removeGenerationAsync. The process fd count has to match
// the baseline after those paths run in a loop.
import { existsSync, mkdirSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const fsControl = vi.hoisted(() => ({
  enabled: false,
  failFstat: false,
  generationFd: -1,
  generationOpened: false,
  failLstatPath: "",
  /** How many injected faults actually fired. */
  faultHit: 0,
  /** Fired from the async write, to land an abort between the write and the rename. */
  abortOnWrite: undefined as undefined | (() => void),
}));

vi.mock("node:fs", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const openSyncImpl = actual["openSync"] as (path: string, flags: number, mode?: number) => number;
  const fstatSyncImpl = actual["fstatSync"] as (fd: number) => unknown;
  const lstatSyncImpl = actual["lstatSync"] as (path: string) => unknown;
  const writeImpl = actual["write"] as (...args: unknown[]) => void;
  const constants = actual["constants"] as { O_DIRECTORY: number; O_WRONLY: number };
  return {
    ...actual,
    openSync: (path: string, flags: number, mode?: number) => {
      const fd = openSyncImpl(path, flags, mode);
      if (fsControl.enabled) {
        const isDir = (flags & constants.O_DIRECTORY) !== 0;
        const isWrite = (flags & constants.O_WRONLY) !== 0;
        if (!isDir && !isWrite) {
          if (fsControl.generationFd === -1) fsControl.generationFd = fd;
          fsControl.generationOpened = true;
        }
      }
      return fd;
    },
    fstatSync: (fd: number) => {
      if (fsControl.enabled && fsControl.failFstat && fd === fsControl.generationFd) {
        fsControl.faultHit += 1;
        throw new Error("injected fstatSync failure");
      }
      return fstatSyncImpl(fd);
    },
    lstatSync: (path: string) => {
      if (fsControl.enabled && fsControl.generationOpened && fsControl.failLstatPath !== "" && path === fsControl.failLstatPath) {
        fsControl.faultHit += 1;
        throw new Error("injected post-handover recheck failure");
      }
      return lstatSyncImpl(path);
    },
    open: (path: string, flags: number, callback: (error: Error | null, fd: number) => void) => {
      try {
        const fd = openSyncImpl(path, flags);
        if (fsControl.enabled) {
          const isDir = (flags & constants.O_DIRECTORY) !== 0;
          const isWrite = (flags & constants.O_WRONLY) !== 0;
          if (!isDir && !isWrite && fsControl.generationFd === -1) fsControl.generationFd = fd;
          if (!isDir && !isWrite) fsControl.generationOpened = true;
        }
        callback(null, fd);
      } catch (error) {
        callback(error as Error, -1);
      }
    },
    fstat: (fd: number, callback: (error: Error | null, info?: unknown) => void) => {
      try {
        if (fsControl.enabled && fsControl.failFstat && fd === fsControl.generationFd) {
          fsControl.faultHit += 1;
          callback(new Error("injected fstatSync failure"));
          return;
        }
        callback(null, fstatSyncImpl(fd));
      } catch (error) {
        callback(error as Error);
      }
    },
    lstat: (path: string, callback: (error: Error | null, info?: unknown) => void) => {
      try {
        if (fsControl.enabled && fsControl.generationOpened && fsControl.failLstatPath !== "" && path === fsControl.failLstatPath) {
          fsControl.faultHit += 1;
          callback(new Error("injected post-handover recheck failure"));
          return;
        }
        callback(null, lstatSyncImpl(path));
      } catch (error) {
        callback(error as Error);
      }
    },
    write: (...args: unknown[]) => {
      const abort = fsControl.abortOnWrite;
      if (abort !== undefined) abort();
      return writeImpl(...args);
    },
  };
});

const tmp = useTmpDirs();
const BYTES = new TextEncoder().encode("r16-03-body");

type Rows = Record<string, unknown>[];
type Mode = "lease" | "upload" | "referenced" | "sql";

interface LeaseRow {
  reclaimed: boolean;
  expired: boolean;
  byte_size: number;
}

class SharedLedger {
  readonly leases = new Map<string, LeaseRow>();
  readonly uploads = new Set<string>();
  readonly artifacts = new Map<string, number>();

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
    stream: { destroy: (): void => undefined },
    socket: { destroy: (): void => undefined },
  };
  mode: Mode | undefined;
  forceSha = "";
  forceSize = 0;
  /** How many transactions are open on this one session. */
  depth = 0;
  /** A BEGIN that arrived while another transaction was still open. */
  overlaps = 0;
  /** Parks the unlink recheck with its transaction open. */
  holdUpload = false;
  uploadHeld = false;
  releaseUpload: () => void = () => undefined;

  constructor(readonly db: SharedLedger) {}

  on(): void { return undefined; }
  end(): Promise<void> { return Promise.resolve(); }

  async query(sql: string, params: readonly unknown[] = []): Promise<{ rows: Rows }> {
    if (sql === "BEGIN") {
      if (this.depth > 0) this.overlaps += 1;
      this.depth += 1;
      return { rows: [] };
    }
    if (sql === "COMMIT" || sql === "ROLLBACK") {
      this.depth = Math.max(0, this.depth - 1);
      return { rows: [] };
    }
    if (this.holdUpload && sql.includes("FROM blob_tenant_uploads WHERE sha256 = $1 AND reclaimed = false")) {
      this.uploadHeld = true;
      await new Promise<void>((resolve) => { this.releaseUpload = resolve; });
      return { rows: [] };
    }
    if (this.mode === "sql" && sql.includes("SELECT reclaimed FROM blob_leases")) {
      throw Object.assign(new Error("lease recheck failed"), { code: "08006" });
    }
    if (this.mode === "lease" && sql.includes("SELECT reclaimed FROM blob_leases")) {
      return { rows: [{ reclaimed: false }] };
    }
    if (this.mode === "upload" && sql.includes("FROM blob_tenant_uploads WHERE sha256 = $1 AND reclaimed = false")) {
      return { rows: [{ tenant_id: "default" }] };
    }
    if (this.mode === "referenced" && sql.includes("SELECT byte_size FROM artifacts")) {
      return { rows: [{ byte_size: this.forceSize }] };
    }
    if (this.forceSha.length > 0 && sql.includes("SELECT sha256, byte_size FROM blob_leases")) {
      return { rows: [{ sha256: this.forceSha, byte_size: this.forceSize }] };
    }
    if (this.forceSha.length > 0 && sql.includes("UPDATE blob_leases") && sql.includes("SET reclaimed = true")) {
      return { rows: [{ sha256: this.forceSha }] };
    }
    return { rows: this.db.answer(sql, params) };
  }
}

interface BlobStore {
  putBlob(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  reclaimBlobs(): Promise<void>;
}

function fdCount(): number {
  return readdirSync("/dev/fd").length;
}

it("R16-03 early unlink rechecks and a failed recheck leave no open generation fd", async () => {
  const dir = tmp("r16-03");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  let opens = 0;
  const db = new SharedLedger();
  const session = new Session(db);
  const bindPostgres = await importOrFail<
    (store: BlobStore, client: Session, config: unknown, hooks?: { beforeBlobOpen?: () => void }) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as BlobStore;
  bindPostgres(store, session, { tenant_id: "default", data_dir: dir, host_id: "host-a" }, {
    beforeBlobOpen() { opens += 1; },
  });
  const written = await store.putBlob(BYTES);
  const sha = written.sha256;
  expect(existsSync(join(dir, "blobs", sha.slice(0, 2), sha))).toBe(true);
  db.expire(sha);
  session.forceSha = sha;
  session.forceSize = written.bytes;
  const opensBefore = opens;
  const baseline = fdCount();
  for (const mode of ["lease", "upload", "referenced", "sql"] as const) {
    for (let i = 0; i < 6; i += 1) {
      session.mode = mode;
      await store.reclaimBlobs().catch((error: unknown) => {
        if (mode !== "sql") throw error;
      });
    }
  }
  session.mode = undefined;
  expect(opens).toBeGreaterThan(opensBefore);
  expect(fdCount()).toBe(baseline);
});

it("R17-05 an fstatSync failure during the generation handover leaves no open fd", async () => {
  const dir = tmp("r17-05-fstat");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new SharedLedger();
  const session = new Session(db);
  const bindPostgres = await importOrFail<
    (store: BlobStore, client: Session, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as BlobStore;
  bindPostgres(store, session, { tenant_id: "default", data_dir: dir, host_id: "host-a" });
  const written = await store.putBlob(BYTES);
  const sha = written.sha256;
  db.expire(sha);
  session.forceSha = sha;
  session.forceSize = written.bytes;
  const baseline = fdCount();
  process.env["C2_OFFLOOP_READ_FSTAT_FAIL"] = "1";
  let thrown: unknown;
  try {
    await store.reclaimBlobs().catch((error: unknown) => { thrown = error; });
  } finally {
    delete process.env["C2_OFFLOOP_READ_FSTAT_FAIL"];
  }
  expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
  expect(fdCount()).toBe(baseline);
});

it("R17-05 a post-handover directory recheck failure closes the generation fd before rethrowing", async () => {
  const dir = tmp("r17-05-handover");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new SharedLedger();
  const session = new Session(db);
  const bindPostgres = await importOrFail<
    (store: BlobStore, client: Session, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as BlobStore;
  bindPostgres(store, session, { tenant_id: "default", data_dir: dir, host_id: "host-a" });
  const written = await store.putBlob(BYTES);
  const sha = written.sha256;
  db.expire(sha);
  session.forceSha = sha;
  session.forceSize = written.bytes;
  const baseline = fdCount();
  process.env["C2_OFFLOOP_READ_LSTAT_FAIL"] = "1";
  let thrown: unknown;
  try {
    await store.reclaimBlobs().catch((error: unknown) => { thrown = error; });
  } finally {
    delete process.env["C2_OFFLOOP_READ_LSTAT_FAIL"];
  }
  expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
  expect(fdCount()).toBe(baseline);
});

it("R18-04 reclaim keeps the mark and the physical unlink on one serialized connection", async () => {
  const dir = tmp("r18-04-serialize");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new SharedLedger();
  const session = new Session(db);
  const bindPostgres = await importOrFail<
    (store: BlobStore, client: Session, config: unknown) => void
  >("src/infra/store/postgres/engine.ts", "bindPostgres");
  const store = {} as BlobStore;
  bindPostgres(store, session, { tenant_id: "default", data_dir: dir, host_id: "host-a" });
  const written = await store.putBlob(BYTES);
  const sha = written.sha256;
  db.expire(sha);
  session.forceSha = sha;
  session.forceSize = written.bytes;
  // The mark phase retired the lease, so the unlink recheck sees a reclaimed
  // row and proceeds to the physical unlink.
  const lease = db.leases.get(sha);
  if (lease !== undefined) lease.reclaimed = true;
  // The unlink recheck parks its transaction open on the shared session.
  session.holdUpload = true;
  const reclaim = store.reclaimBlobs();
  for (let i = 0; i < 200 && !session.uploadHeld; i += 1) {
    await new Promise<void>((resolve) => { setTimeout(resolve, 5); });
  }  expect(session.uploadHeld).toBe(true);
  expect(session.depth).toBe(1);
  // A concurrent upload must queue behind the reclaim, not open a second
  // transaction on the same session.
  const upload = store.putBlob(new TextEncoder().encode("r18-04-concurrent"));
  await new Promise<void>((resolve) => { setTimeout(resolve, 50); });
  expect(session.overlaps).toBe(0);
  session.holdUpload = false;
  session.releaseUpload();
  await reclaim;
  await upload;
  expect(session.overlaps).toBe(0);
  expect(session.depth).toBe(0);
  // The reclaim finished: the blob is gone and its upload rows are revoked.
  expect(existsSync(join(dir, "blobs", sha.slice(0, 2), sha))).toBe(false);
});

it("R18-04 a post-handover recheck failure during the rotation read closes the generation fd and rethrows", async () => {
  const dir = tmp("r18-04-rotation-read");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const DiskArtifacts = await importOrFail<
    new (dir: string, hostId?: string) => {
      put(bytes: Uint8Array): Promise<{ sha256: string }>;
      readAsync(sha: string): Promise<Uint8Array | null>;
    }
  >("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  const disk = new DiskArtifacts(dir, "host-a");
  const written = await disk.put(BYTES);
  const sha = written.sha256;
  const baseline = fdCount();
  process.env["C2_OFFLOOP_READ_LSTAT_FAIL"] = "1";
  let thrown: unknown;
  try {
    await disk.readAsync(sha).catch((error: unknown) => { thrown = error; });
  } finally {
    delete process.env["C2_OFFLOOP_READ_LSTAT_FAIL"];
  }
  // The fault fired, the error reached the caller, and no host fd was left
  // behind. The cause keeps only the generic error label (R19-03, R22-06).
  expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
  const failure = thrown as { name?: string; message?: string; cause?: { message?: string } };
  expect(failure.name).toBe("StoreUnavailable");
  expect(failure.message).toBe("StoreUnavailable");
  expect(failure.message).not.toContain(dir);
  expect(failure.cause?.message).toBe("Error");
  expect(failure.cause?.message).not.toContain("injected");
  expect(failure.cause?.message).not.toContain(dir);
  expect(fdCount()).toBe(baseline);
});

it("R18-04 an abort after the rotation temp write leaves no orphan temp", async () => {
  const dir = tmp("r18-04-orphan-temp");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const DiskArtifacts = await importOrFail<
    new (dir: string, hostId?: string, hooks?: { beforeAnchoredCreate?: () => void }) => {
      put(bytes: Uint8Array): Promise<{ sha256: string }>;
      rotateGenerationAsync(sha: string, signal?: unknown): Promise<void>;
    }
  >("src/infra/store/postgres/disk.ts", "DiskArtifacts");
  const controller = new AbortController();
  const disk = new DiskArtifacts(dir, "host-a", {
    beforeAnchoredCreate() {
      controller.abort();
    },
  });
  const written = await disk.put(BYTES);
  const sha = written.sha256;
  const prefix = join(dir, "blobs", sha.slice(0, 2));
  try {
    await expect(disk.rotateGenerationAsync(sha, controller.signal)).rejects.toMatchObject({ name: "Aborted" });
  } finally {
    fsControl.abortOnWrite = undefined;
  }
  // The published leaf is untouched and the staged temp is gone.
  expect(readdirSync(prefix)).toEqual([sha]);
});
