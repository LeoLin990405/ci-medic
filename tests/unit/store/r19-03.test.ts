// R19-03: the disk boundary must not hand a raw OS error to the caller. The
// sanitized StoreUnavailable used to carry the original on a non-enumerable
// `cause`, which `util.inspect` and any recursive serializer still expand, and
// `pinBlobAsync`'s directory fsync rejection slipped past `guard` untouched.
// A publish whose temp readback fails also used to await its cleanup while the
// process was still inside the blob prefix directory.
import { mkdirSync } from "node:fs";
import { inspect } from "node:util";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";
const BYTES = new TextEncoder().encode("r19-03-body");
const HOST_PATH = "/host/data/blobs/ab/deadbeef";

const control = vi.hoisted(() => {
  const box = {
    /** Path substring whose openSync fails. */
    failOpen: "",
    /** Makes the asynchronous read complete with an OS error. */
    failRead: false,
    /** Makes the directory fsync after a rename or unlink fail. */
    faultDirFsync: false,
    /** Set once a directory fsync must reject. */
    failFsync: false,
    /** Parks the next asynchronous fsync until its gate opens. */
    gateFsync: false,
    gateCount: 0,
    waiters: [] as Array<() => void>,
    fsyncGate: Promise.resolve(),
    fsyncRelease: (): void => undefined,
    reset(): void {
      delete process.env["C2_OFFLOOP_READ_FAIL_READ"];
      box.failOpen = "";
      box.failRead = false;
      box.faultDirFsync = false;
      box.failFsync = false;
      box.gateFsync = false;
      box.gateCount = 0;
      box.waiters = [];
      box.fsyncGate = Promise.resolve();
      box.fsyncRelease = () => undefined;
    },
    /** Arms the one-shot park on the next asynchronous fsync. */
    armGate(): void {
      box.gateFsync = true;
      box.gateCount += 1;
      box.fsyncGate = new Promise((resolve) => { box.fsyncRelease = resolve; });
      const pending = box.waiters;
      box.waiters = [];
      for (const wake of pending) wake();
    },
    /** Resolves once armGate() has run. */
    waitGate(): Promise<void> {
      if (box.gateCount > 0) return Promise.resolve();
      return new Promise((resolve) => { box.waiters.push(resolve); });
    },
  };
  box.reset();
  return box;
});

const osError = vi.hoisted(() => {
  return (code: string, syscall: string, path: string): Error => {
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
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const openSyncImpl = actual["openSync"] as (path: string, flags: number, mode?: number) => number;
  const renameSyncImpl = actual["renameSync"] as (from: string, to: string) => void;
  const unlinkSyncImpl = actual["unlinkSync"] as (path: string) => void;
  const readImpl = actual["read"] as (...args: unknown[]) => void;
  const fsyncImpl = actual["fsync"] as (fd: number, cb: (error: unknown) => void) => void;
  return {
    ...actual,
    openSync: (path: string, flags: number, mode?: number) => {
      if (control.failOpen !== "" && String(path).includes(control.failOpen)) {
        // A failed readback enters the async cleanup, so the park is armed here.
        control.armGate();
        throw osError("EACCES", "open", String(path));
      }
      return openSyncImpl(path, flags, mode);
    },
    open: (path: string, flags: number, callback: (error: Error | null, fd: number) => void) => {
      if (control.failOpen !== "" && String(path).includes(control.failOpen)) {
        control.armGate();
        callback(osError("EACCES", "open", String(path)), -1);
        return;
      }
      try {
        callback(null, openSyncImpl(path, flags));
      } catch (error) {
        callback(error as Error, -1);
      }
    },
    renameSync: (from: string, to: string) => {
      renameSyncImpl(from, to);
      // The publish directory fsync follows the rename.
      if (control.faultDirFsync) control.failFsync = true;
    },
    unlinkSync: (path: string) => {
      unlinkSyncImpl(path);
      // The reclaim directory fsync follows the unlink.
      if (control.faultDirFsync) control.failFsync = true;
    },
    read: (...args: unknown[]) => {
      if (control.failRead) {
        const callback = args[args.length - 1] as (error: unknown, bytesRead: number) => void;
        void Promise.resolve().then(() => { callback(osError("EIO", "read", HOST_PATH), 0); });
        return undefined;
      }
      return readImpl(...args);
    },
    fsync: (fd: number, cb: (error: unknown) => void) => {
      if (control.gateFsync) {
        control.gateFsync = false;
        void control.fsyncGate.then(() => {
          if (control.failFsync) {
            control.failFsync = false;
            cb(osError("EIO", "fsync", HOST_PATH));
            return;
          }
          fsyncImpl(fd, cb);
        }, () => undefined);
        return;
      }
      if (control.failFsync) {
        control.failFsync = false;
        void Promise.resolve().then(() => { cb(osError("EIO", "fsync", HOST_PATH)); });
        return;
      }
      fsyncImpl(fd, cb);
    },
  };
});

interface Generation {
  dev: number;
  ino: number;
  fd?: number;
  close(): void;
}

interface Disk {
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  publishAsync(sha: string, confirm?: () => Promise<void>): Promise<void>;
  readAsync(sha: string): Promise<Uint8Array | null>;
  inspectGenerationAsync(sha: string): Promise<Generation | null>;
  removeGenerationAsync(sha: string, candidate: Generation | null): Promise<void>;
}

interface ArtifactStore {
  getArtifact(goalId: string, sha: string): Promise<Uint8Array | null>;
}

async function openDisk(dir: string, hooks?: {
  beforeFinalInstall?: () => void;
  afterGenerationCheck?: () => void;
}): Promise<Disk> {
  const DiskArtifacts = await importOrFail<new (
    dir: string,
    hostId?: string,
    hooks?: { beforeFinalInstall?: () => void; afterGenerationCheck?: () => void },
  ) => Disk>(
    "src/infra/store/postgres/disk.ts",
    "DiskArtifacts",
  );
  return new DiskArtifacts(dir, "host-a", hooks);
}

function dataDir(label: string): string {
  const dir = tmp(label);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

/** Every string reachable from `value`, enumerable or not, `cause` chain included. */
function reachableStrings(value: unknown, depth = 0): string[] {
  if (depth > 6 || value === null || typeof value !== "object") return [];
  const out: string[] = [];
  for (const name of Object.getOwnPropertyNames(value)) {
    let child: unknown;
    try {
      child = (value as Record<string, unknown>)[name];
    } catch {
      continue;
    }
    if (typeof child === "string") out.push(child);
    else out.push(...reachableStrings(child, depth + 1));
  }
  return out;
}

/** No host path, no stack, and no raw OS error anywhere the caller can reach. */
function expectFullySanitized(thrown: unknown, dir: string): void {
  const failure = thrown as { name?: string; message?: string };
  expect(failure?.name).toBe("StoreUnavailable");
  expect(failure?.message).toBe("StoreUnavailable");
  expect(JSON.stringify(failure)).not.toContain(dir);
  expect(inspect(failure)).not.toContain(dir);
  expect(inspect(failure)).not.toContain(HOST_PATH);
  for (const text of reachableStrings(failure)) {
    expect(text).not.toContain(dir);
    expect(text).not.toContain(HOST_PATH);
    expect(text).not.toMatch(/\bat \S+:\d+:\d+/);
  }
}

/** Stages and publishes one blob, leaving the mock clean. */
async function published(disk: Disk): Promise<string> {
  const staged = await disk.stageAsync(BYTES);
  await disk.publishAsync(staged.sha256);
  return staged.sha256;
}

it("R19-03 a blob read failure reaches the caller with no raw OS error on the cause chain", async () => {
  const dir = dataDir("r19-03-read");
  const disk = await openDisk(dir);
  const sha = await published(disk);
  control.failRead = true;
  process.env["C2_OFFLOOP_READ_FAIL_READ"] = "EIO";
  let thrown: unknown;
  try {
    await disk.readAsync(sha).catch((error: unknown) => { thrown = error; });
  } finally {
    control.reset();
  }
  expectFullySanitized(thrown, dir);
}, 20_000);

it("R19-03 getArtifact hands the caller a fully sanitized StoreUnavailable", async () => {
  const dir = dataDir("r19-03-get");
  const disk = await openDisk(dir);
  const sha = await published(disk);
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
  control.failRead = true;
  process.env["C2_OFFLOOP_READ_FAIL_READ"] = "EIO";
  let thrown: unknown;
  try {
    await store.getArtifact(GOAL, sha).catch((error: unknown) => { thrown = error; });
  } finally {
    control.reset();
  }
  expectFullySanitized(thrown, dir);
}, 20_000);

it("R19-03 a publish directory fsync failure is a sanitized StoreUnavailable", async () => {
  const dir = dataDir("r19-03-publish-fsync");
  const disk = await openDisk(dir, {
    beforeFinalInstall() {
      if (control.faultDirFsync) control.failFsync = true;
    },
  });
  const staged = await disk.stageAsync(BYTES);
  control.faultDirFsync = true;
  let thrown: unknown;
  try {
    await disk.publishAsync(staged.sha256).catch((error: unknown) => { thrown = error; });
  } finally {
    control.reset();
  }
  expectFullySanitized(thrown, dir);
  // The rename landed, so the blob is readable; only the durability fsync failed.
  expect(await disk.readAsync(staged.sha256)).toEqual(BYTES);
}, 20_000);

it("R19-03 a reclaim directory fsync failure is a sanitized StoreUnavailable", async () => {
  const dir = dataDir("r19-03-reclaim-fsync");
  const disk = await openDisk(dir, {
    afterGenerationCheck() {
      if (control.faultDirFsync) control.failFsync = true;
    },
  });
  const sha = await published(disk);
  const generation = await disk.inspectGenerationAsync(sha);
  expect(generation).not.toBeNull();
  control.faultDirFsync = true;
  let thrown: unknown;
  try {
    await disk.removeGenerationAsync(sha, generation).catch((error: unknown) => { thrown = error; });
  } finally {
    generation?.close();
    control.reset();
  }
  expectFullySanitized(thrown, dir);
}, 20_000);

it("R19-03 a failed publish readback restores the working directory before its async cleanup", async () => {
  const dir = dataDir("r19-03-cwd");
  const launch = process.cwd();
  const disk = await openDisk(dir);
  const staged = await disk.stageAsync(BYTES);
  expect(process.cwd()).toBe(launch);
  control.failOpen = ".tmp-";
  const pending = disk.publishAsync(staged.sha256).catch((error: unknown) => error);
  try {
    await control.waitGate();
    // The cleanup fsync is parked. Nothing may still sit inside the blob prefix.
    expect(process.cwd()).toBe(launch);
  } finally {
    control.fsyncRelease();
    await pending;
    control.reset();
  }
  expect(process.cwd()).toBe(launch);
  await disk.readAsync(staged.sha256).catch(() => undefined);
  expect(process.cwd()).toBe(launch);
}, 20_000);
