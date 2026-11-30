// R18-05: a filesystem failure at the disk boundary must reach the caller as a
// sanitized StoreUnavailable, never as a raw OS error whose message names the
// host path. Only a leaf that is genuinely absent stays missing.
import { mkdirSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";
const BYTES = new TextEncoder().encode("r18-05-body");

const fsControl = vi.hoisted(() => {
  const osError = (code: string, syscall: string, path: string): Error => {
    const error = new Error(`${code}: ${syscall} failed, ${syscall} '${path}'`) as Error & {
      code?: string;
      errno?: number;
      syscall?: string;
      path?: string;
    };
    error.code = code;
    error.errno = -5;
    error.syscall = syscall;
    error.path = path;
    return error;
  };
  return {
    osError,
    /** Path substring whose openSync fails. */
    failOpen: "",
    /** Path substring whose lstatSync fails. */
    failLstat: "",
    /** Makes the asynchronous read complete with an error. */
    failRead: false,
    code: "EIO",
    reset(): void {
      delete process.env["C2_OFFLOOP_READ_FAIL_READ"];
      this.failOpen = "";
      this.failLstat = "";
      this.failRead = false;
      this.code = "EIO";
    },
  };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const openSyncImpl = actual["openSync"] as (path: string, flags: number, mode?: number) => number;
  const lstatSyncImpl = actual["lstatSync"] as (path: string) => unknown;
  const readImpl = actual["read"] as (...args: unknown[]) => void;
  return {
    ...actual,
    openSync: (path: string, flags: number, mode?: number) => {
      if (fsControl.failOpen !== "" && String(path).includes(fsControl.failOpen)) {
        throw fsControl.osError(fsControl.code, "open", String(path));
      }
      return openSyncImpl(path, flags, mode);
    },
    lstatSync: (path: string) => {
      if (fsControl.failLstat !== "" && String(path).includes(fsControl.failLstat)) {
        throw fsControl.osError(fsControl.code, "lstat", String(path));
      }
      return lstatSyncImpl(path);
    },
    open: (path: string, flags: number, callback: (error: Error | null, fd: number) => void) => {
      try {
        const fd = (actual["openSync"] as (path: string, flags: number) => number)(path, flags);
        if (fsControl.failOpen !== "" && String(path).includes(fsControl.failOpen)) {
          callback(fsControl.osError(fsControl.code, "open", String(path)), fd);
          return;
        }
        callback(null, fd);
      } catch (error) {
        callback(error as Error, -1);
      }
    },
    lstat: (path: string, callback: (error: Error | null, info?: unknown) => void) => {
      try {
        if (fsControl.failLstat !== "" && String(path).includes(fsControl.failLstat)) {
          callback(fsControl.osError(fsControl.code, "lstat", String(path)));
          return;
        }
        callback(null, lstatSyncImpl(path));
      } catch (error) {
        callback(error as Error);
      }
    },
    read: (...args: unknown[]) => {
      if (fsControl.failRead) {
        const callback = args[args.length - 1] as (error: unknown, bytesRead: number) => void;
        const hostPath = "/host/data/blobs/ab/deadbeef";
        Promise.resolve().then(() => { callback(fsControl.osError(fsControl.code, "read", hostPath), 0); });
        return undefined;
      }
      return readImpl(...args);
    },
  };
});

interface Disk {
  put(bytes: Uint8Array): Promise<{ sha256: string }>;
  read(sha: string): Uint8Array | null;
  readAsync(sha: string): Promise<Uint8Array | null>;
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  publishAsync(sha: string, confirm?: () => Promise<void>, signal?: unknown): Promise<void>;
  rotateGenerationAsync(sha: string, signal?: unknown): Promise<void>;
}

interface ArtifactStore {
  getArtifact(goalId: string, sha: string): Promise<Uint8Array | null>;
}

async function openDisk(dir: string): Promise<Disk> {
  const DiskArtifacts = await importOrFail<new (dir: string, hostId?: string) => Disk>(
    "src/infra/store/postgres/disk.ts",
    "DiskArtifacts",
  );
  return new DiskArtifacts(dir, "host-a");
}

function dataDir(label: string): string {
  const dir = tmp(label);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** The failure is sanitized: no host path, and the cause keeps only the errno (R22-06). */
function expectSanitized(thrown: unknown, dir: string, code = fsControl.code): void {
  const failure = thrown as { name?: string; message?: string; cause?: { code?: string; message?: string } };
  expect(failure.name).toBe("StoreUnavailable");
  expect(failure.message).toBe("StoreUnavailable");
  expect(failure.message).not.toContain(dir);
  expect(failure.message).not.toContain("/host/");
  // Nothing the caller can serialize carries the path. The cause is the errno
  // alone: the syscall text and the host path are not on the chain (R19-03, R22-06).
  expect(JSON.stringify(failure)).not.toContain(dir);
  expect(JSON.stringify(failure)).not.toContain("/host/");
  expect(failure.cause?.code).toBe(code);
  expect(failure.cause?.message).toBe(code);
  expect(failure.cause?.message).not.toContain(dir);
}

it("R18-05 an EIO on the blob read is a sanitized StoreUnavailable carrying the OS error on cause", async () => {
  const dir = dataDir("r18-05-read");
  const disk = await openDisk(dir);
  const written = await disk.put(BYTES);
  const sha = written.sha256;
  fsControl.failRead = true;
  process.env["C2_OFFLOOP_READ_FAIL_READ"] = "EIO";
  fsControl.code = "EIO";
  let thrown: unknown;
  try {
    await disk.readAsync(sha).catch((error: unknown) => { thrown = error; });
  } finally {
    fsControl.reset();
  }
  expectSanitized(thrown, dir);
});

it("R18-05 an ENOENT on the blob leaf is still a missing read, not a store failure", async () => {
  const dir = dataDir("r18-05-missing");
  const disk = await openDisk(dir);
  const written = await disk.put(BYTES);
  const sha = written.sha256;
  fsControl.failLstat = sha;
  fsControl.code = "ENOENT";
  try {
    expect(await disk.readAsync(sha)).toBeNull();
  } finally {
    fsControl.reset();
  }
});

it("R18-05 an EIO on the leaf lstat is a store failure, not a missing blob", async () => {
  const dir = dataDir("r18-05-lstat");
  const disk = await openDisk(dir);
  const written = await disk.put(BYTES);
  const sha = written.sha256;
  fsControl.failLstat = sha;
  fsControl.code = "EIO";
  let thrown: unknown;
  try {
    await disk.readAsync(sha).catch((error: unknown) => { thrown = error; });
  } finally {
    fsControl.reset();
  }
  expectSanitized(thrown, dir);
});

it("R18-05 an EACCES on the publish readback is a sanitized StoreUnavailable", async () => {
  const dir = dataDir("r18-05-publish");
  const disk = await openDisk(dir);
  const staged = await disk.stageAsync(BYTES);
  // Only the publish readback opens the temp leaf again.
  fsControl.failOpen = ".tmp-";
  fsControl.code = "EACCES";
  let thrown: unknown;
  try {
    await disk.publishAsync(staged.sha256).catch((error: unknown) => { thrown = error; });
  } finally {
    fsControl.reset();
  }
  expectSanitized(thrown, dir, "EACCES");
  // The staged temp was cleaned up, so nothing is left for the sweep.
  const { readdirSync } = await import("node:fs");
  const prefix = staged.sha256.slice(0, 2);
  expect(readdirSync(`${dir}/blobs/${prefix}`)).toEqual([]);
});

it("R18-05 an EIO on the rotation readback is a sanitized StoreUnavailable", async () => {
  const dir = dataDir("r18-05-rotate");
  const disk = await openDisk(dir);
  const written = await disk.put(BYTES);
  fsControl.failRead = true;
  process.env["C2_OFFLOOP_READ_FAIL_READ"] = "EIO";
  fsControl.code = "EIO";
  let thrown: unknown;
  try {
    await disk.rotateGenerationAsync(written.sha256).catch((error: unknown) => { thrown = error; });
  } finally {
    fsControl.reset();
  }
  expectSanitized(thrown, dir);
});

it("R18-05 getArtifact hands the caller the sanitized StoreUnavailable, not the OS error", async () => {
  const dir = dataDir("r18-05-get");
  const disk = await openDisk(dir);
  const written = await disk.put(BYTES);
  const sha = written.sha256;
  class RefDb {
    async query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
      if (sql.includes("SELECT 1 FROM artifact_refs")) return { rows: [{ ok: 1 }] };
      return { rows: [] };
    }
  }
  const bindPostgres = await importOrFail<(store: ArtifactStore, client: RefDb, config: unknown) => void>(
    "src/infra/store/postgres/engine.ts",
    "bindPostgres",
  );
  const store = {} as ArtifactStore;
  bindPostgres(store, new RefDb(), { tenant_id: "default", data_dir: dir, host_id: "host-a" });
  fsControl.failRead = true;
  process.env["C2_OFFLOOP_READ_FAIL_READ"] = "EIO";
  fsControl.code = "EIO";
  let thrown: unknown;
  try {
    await store.getArtifact(GOAL, sha).catch((error: unknown) => { thrown = error; });
  } finally {
    fsControl.reset();
  }
  expectSanitized(thrown, dir);
});
