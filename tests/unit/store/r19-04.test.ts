// R19-04: the publish must be bound to the file generation it verified, the
// read must classify its failure at the moment it opens the leaf, it must refuse
// a short read instead of hashing a zero-padded buffer, it must check the 10 MiB
// cap before allocating, and getArtifact must honor the caller's signal while it
// waits for the shared queue and while it reads from disk.
import { mkdirSync, readdirSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";
import { useTmpDirs } from "../../helpers/repo.js";

const tmp = useTmpDirs();
const GOAL = "g_01JD00000000000000000000C2";
const BODY = new TextEncoder().encode("r19-04-body");
/** A blob whose tail is zero bytes: a truncated read of it hashes as complete. */
const ZERO_TAILED = new Uint8Array([0x61, 0x62, 0x63, 0x00, 0x00]);
const OTHER = new TextEncoder().encode("r19-04-swapped");
/** Same length as BODY, different bytes: an in-place rewrite keeps the inode. */
const MUTATED = new TextEncoder().encode("r19-04-bodX");
const OVERSIZE = 10 * 1024 * 1024 + 1;

const control = vi.hoisted(() => {
  const box = {
    /** openSync fails with this code for this path substring. */
    failOpen: "",
    failOpenCode: "EIO",
    /** openSync returns a directory fd for this path substring. */
    openAsDir: "",
    /** Replaces the verified temp leaf with an unverified generation. */
    swapTemp: false,
    /** Rewrites the verified temp leaf's content in place, keeping its inode. */
    mutateTemp: false,
    /** realpathSync fails with this code for this path substring. */
    failRealpath: "",
    failRealpathCode: "ENOENT",
    /** lstatSync fails with this code for this path substring. */
    failLstat: "",
    failLstatCode: "ENOENT",
    /** How many matching lstatSync calls pass before the failure lands. */
    failLstatAfter: 0,
    failLstatSeen: 0,
    /** Set once the publish readback has verified the temp leaf. */
    verified: false,
    /** Shortens the first asynchronous read by one byte, then reports EOF. */
    shortRead: false,
    shortReads: 0,
    /** Parks the next asynchronous read until its gate opens. */
    gateRead: false,
    readGate: Promise.resolve(),
    readRelease: (): void => undefined,
    /** Resolves once the parked read has actually been issued. */
    noteReadStarted: (): void => undefined,
    whenReadStarted: Promise.resolve() as Promise<void>,
    armReadStarted(): void {
      box.whenReadStarted = new Promise<void>((resolve) => {
        box.noteReadStarted = resolve;
      });
    },
    reset(): void {
      delete process.env["C2_OFFLOOP_READ_FAIL_OPEN"];
      delete process.env["C2_OFFLOOP_READ_AS_DIR"];
      delete process.env["C2_OFFLOOP_READ_SHORT"];
      delete process.env["C2_OFFLOOP_READ_STALL_MS"];
      box.failOpen = "";
      box.failOpenCode = "EIO";
      box.openAsDir = "";
      box.swapTemp = false;
      box.mutateTemp = false;
      box.failRealpath = "";
      box.failRealpathCode = "ENOENT";
      box.failLstat = "";
      box.failLstatCode = "ENOENT";
      box.failLstatAfter = 0;
      box.failLstatSeen = 0;
      box.verified = false;
      box.shortRead = false;
      box.shortReads = 0;
      box.gateRead = false;
      box.readGate = Promise.resolve();
      box.readRelease = () => undefined;
      box.noteReadStarted = () => undefined;
      box.whenReadStarted = Promise.resolve();
    },
  };
  box.reset();
  return box;
});

const osError = vi.hoisted(() => {
  return (code: string, syscall: string, path: string): Error => {
    const error = new Error(`${code}: ${syscall} failed, ${syscall} '${path}'`) as Error & { code?: string };
    error.code = code;
    return error;
  };
});

vi.mock("node:fs", async (importOriginal) => {
  const actual = (await importOriginal()) as Record<string, unknown>;
  const openSyncImpl = actual["openSync"] as (path: string, flags: number, mode?: number) => number;
  const readImpl = actual["read"] as (...args: unknown[]) => void;
  const realpathSyncImpl = actual["realpathSync"] as (path: string) => string;
  const lstatSyncImpl = actual["lstatSync"] as (path: string) => unknown;
  const dirOpen = (actual["constants"] as { O_DIRECTORY: number }).O_DIRECTORY;
  return {
    ...actual,
    openSync: (path: string, flags: number, mode?: number) => {
      const name = String(path);
      if (control.openAsDir !== "" && name.includes(control.openAsDir)) {
        // The leaf is not a regular file: opening it hands back a directory fd.
        return openSyncImpl(name.startsWith("/") ? join(name, "..") : ".", dirOpen);
      }
      if (control.failOpen !== "" && name.includes(control.failOpen)) {
        throw osError(control.failOpenCode, "open", name);
      }
      return openSyncImpl(path, flags, mode);
    },
    realpathSync: (path: string) => {
      const name = String(path);
      if (control.failRealpath !== "" && name.includes(control.failRealpath)) {
        throw osError(control.failRealpathCode, "realpath", name);
      }
      return realpathSyncImpl(name);
    },
    realpath: (path: string, options: unknown, cb?: (error: Error | null, resolved: string) => void) => {
      const done = typeof options === "function"
        ? options as (error: Error | null, resolved: string) => void
        : cb!;
      const name = String(path);
      if (control.failRealpath !== "" && name.includes(control.failRealpath)) {
        done(osError(control.failRealpathCode, "realpath", name), "");
        return;
      }
      try {
        done(null, realpathSyncImpl(name));
      } catch (error) {
        done(error as Error, "");
      }
    },
    lstatSync: (path: string) => {
      const name = String(path);
      if (control.failLstat !== "" && name.includes(control.failLstat)) {
        control.failLstatSeen += 1;
        if (control.failLstatSeen > control.failLstatAfter) {
          throw osError(control.failLstatCode, "lstat", name);
        }
      }
      return lstatSyncImpl(name);
    },
    open: (path: string, flags: number, callback: (error: Error | null, fd: number) => void) => {
      try {
        const name = String(path);
        if (control.openAsDir !== "" && name.includes(control.openAsDir)) {
          callback(null, openSyncImpl(name.startsWith("/") ? join(name, "..") : ".", dirOpen));
          return;
        }
        if (control.failOpen !== "" && name.includes(control.failOpen)) {
          callback(osError(control.failOpenCode, "open", name), -1);
          return;
        }
        callback(null, openSyncImpl(path, flags));
      } catch (error) {
        callback(error as Error, -1);
      }
    },
    lstat: (path: string, callback: (error: Error | null, info?: unknown) => void) => {
      try {
        const name = String(path);
        if (control.failLstat !== "" && name.includes(control.failLstat)) {
          control.failLstatSeen += 1;
          if (control.failLstatSeen > control.failLstatAfter) {
            callback(osError(control.failLstatCode, "lstat", name));
            return;
          }
        }
        callback(null, lstatSyncImpl(name));
      } catch (error) {
        callback(error as Error);
      }
    },
    read: (...args: unknown[]) => {
      if (control.gateRead) {
        control.gateRead = false;
        const callback = args[args.length - 1] as (error: unknown, bytesRead: number) => void;
        const release = (): void => { readImpl(...args); };
        void control.readGate.then(release, release);
        control.noteReadStarted();
        return undefined;
      }
      if (control.swapTemp || control.mutateTemp) {
        // The publish readback finished verifying this leaf.
        control.verified = true;
      }
      if (control.shortRead) {
        const callback = args[args.length - 1] as (error: unknown, bytesRead: number) => void;
        const buffer = args[1] as Uint8Array;
        const length = args[3] as number;
        control.shortReads += 1;
        const count = control.shortReads === 1 ? Math.max(0, length - 1) : 0;
        void Promise.resolve().then(() => { callback(null, count, buffer); });
        return undefined;
      }
      return readImpl(...args);
    },
  };
});

interface Disk {
  stageAsync(bytes: Uint8Array): Promise<{ sha256: string; bytes: number }>;
  publishAsync(sha: string, confirm?: () => Promise<void>): Promise<void>;
  readAsync(sha: string, signal?: unknown): Promise<Uint8Array | null>;
}

interface ArtifactStore {
  getArtifact(goalId: string, sha: string, opts?: { signal?: AbortSignal }): Promise<Uint8Array | null>;
}

interface DiskHooks {
  afterBlobAnchorCheck?: () => void;
}

async function openDisk(dir: string, hooks?: DiskHooks): Promise<Disk> {
  const DiskArtifacts = await importOrFail<new (dir: string, hostId?: string, hooks?: DiskHooks) => Disk>(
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

async function bindStore(dir: string, db: Queryable): Promise<ArtifactStore> {
  const bindPostgres = await importOrFail<(store: ArtifactStore, client: Queryable, config: unknown) => void>(
    "src/infra/store/postgres/engine.ts",
    "bindPostgres",
  );
  const store = {} as ArtifactStore;
  bindPostgres(store, db, { tenant_id: "default", data_dir: dir, host_id: "host-a" });
  return store;
}

interface Queryable {
  query(sql: string, params?: readonly unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

class RefDb implements Queryable {
  readonly sql: string[] = [];
  hold: Promise<void> = Promise.resolve();
  releaseHold: () => void = () => undefined;

  async query(sql: string): Promise<{ rows: Record<string, unknown>[] }> {
    this.sql.push(sql);
    if (sql.includes("SELECT 1 FROM artifact_refs")) {
      await this.hold;
      return { rows: [{ ok: 1 }] };
    }
    return { rows: [] };
  }
}

it("R19-04 a publish whose verified temp leaf is swapped commits nothing", async () => {
  const dir = dataDir("r19-04-swap");
  let tempPath = "";
  const disk = await openDisk(dir, {
    // Fires after the readback verified the leaf and immediately before the
    // rename's own syscall: the window a concurrent writer can swap in.
    afterBlobAnchorCheck: () => {
      if (!control.verified || !control.swapTemp || tempPath === "") return;
      control.swapTemp = false;
      unlinkSync(tempPath);
      writeFileSync(tempPath, OTHER);
    },
  });
  const first = await disk.stageAsync(BODY);
  await disk.publishAsync(first.sha256);
  // The readable blob is in place. Stage the same content again and swap the
  // verified temp leaf before the rename.
  const staged = await disk.stageAsync(BODY);
  const prefixDir = join(dir, "blobs", staged.sha256.slice(0, 2));
  const tempName = readdirSync(prefixDir).find((name) => name.startsWith(".tmp-"));
  expect(tempName).toBeDefined();
  tempPath = join(prefixDir, tempName ?? "");
  control.swapTemp = true;
  let thrown: unknown;
  try {
    await disk.publishAsync(staged.sha256).catch((error: unknown) => { thrown = error; });
  } finally {
    control.reset();
  }
  expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
  // The prior readable blob survived: the swap never reached the final name.
  expect(await disk.readAsync(staged.sha256)).toEqual(BODY);
}, 20_000);

it("R20-03 a publish whose verified temp leaf is rewritten in place commits nothing", async () => {
  const dir = dataDir("r20-03-mutate");
  let tempPath = "";
  const disk = await openDisk(dir, {
    // Fires after the readback verified the leaf and immediately before the
    // rename's own syscall: the window a concurrent writer can rewrite in.
    afterBlobAnchorCheck: () => {
      if (!control.verified || !control.mutateTemp || tempPath === "") return;
      control.mutateTemp = false;
      // Rewrite the bytes in place. The leaf keeps its inode and its length, so
      // the generation check the rename relies on still matches, and only the
      // content differs from what the readback hashed.
      writeFileSync(tempPath, MUTATED);
    },
  });
  const first = await disk.stageAsync(BODY);
  await disk.publishAsync(first.sha256);
  // The readable blob is in place. Stage the same content again and rewrite the
  // verified temp leaf's bytes before the rename.
  const staged = await disk.stageAsync(BODY);
  const prefixDir = join(dir, "blobs", staged.sha256.slice(0, 2));
  const tempName = readdirSync(prefixDir).find((name) => name.startsWith(".tmp-"));
  expect(tempName).toBeDefined();
  tempPath = join(prefixDir, tempName ?? "");
  control.mutateTemp = true;
  let thrown: unknown;
  try {
    await disk.publishAsync(staged.sha256).catch((error: unknown) => { thrown = error; });
  } finally {
    control.reset();
  }
  expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
  // The prior readable blob survived: the rewritten bytes never reached the
  // final name, so the evidence a reader already had is still byte-identical.
  expect(await disk.readAsync(staged.sha256)).toEqual(BODY);
}, 20_000);

/** Captures a read outcome as either bytes, null, or a thrown error name. */
async function readOutcome(disk: Disk, sha: string): Promise<{ bytes: Uint8Array | null; name: string }> {
  try {
    return { bytes: await disk.readAsync(sha), name: "" };
  } catch (error) {
    return { bytes: null, name: (error as { name?: string }).name ?? "unknown" };
  }
}

it("R19-04 a read whose leaf vanishes between the precheck and the open is missing, not a failure", async () => {
  const dir = dataDir("r19-04-vanish");
  const disk = await openDisk(dir);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  control.failOpen = staged.sha256;
  control.failOpenCode = "ENOENT";
  process.env["C2_OFFLOOP_READ_FAIL_OPEN"] = "ENOENT";
  let outcome: { bytes: Uint8Array | null; name: string };
  try {
    outcome = await readOutcome(disk, staged.sha256);
  } finally {
    control.reset();
  }
  expect(outcome.name).toBe("");
  expect(outcome.bytes).toBeNull();
}, 20_000);

it("R19-04 a read whose leaf is not a regular file is ArtifactCorrupt", async () => {
  const dir = dataDir("r19-04-nonregular");
  const disk = await openDisk(dir);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  control.openAsDir = staged.sha256;
  process.env["C2_OFFLOOP_READ_AS_DIR"] = "1";
  let outcome: { bytes: Uint8Array | null; name: string };
  try {
    outcome = await readOutcome(disk, staged.sha256);
  } finally {
    control.reset();
  }
  expect(outcome.name).toBe("ArtifactCorrupt");
}, 20_000);

it("R19-04 a real I/O failure at the open is StoreUnavailable", async () => {
  const dir = dataDir("r19-04-openio");
  const disk = await openDisk(dir);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  control.failOpen = staged.sha256;
  control.failOpenCode = "EIO";
  process.env["C2_OFFLOOP_READ_FAIL_OPEN"] = "EIO";
  let outcome: { bytes: Uint8Array | null; name: string };
  try {
    outcome = await readOutcome(disk, staged.sha256);
  } finally {
    control.reset();
  }
  expect(outcome.name).toBe("StoreUnavailable");
}, 20_000);

it("R19-04 a short read is refused instead of hashing a zero-padded buffer", async () => {
  const dir = dataDir("r19-04-short");
  const disk = await openDisk(dir);
  const staged = await disk.stageAsync(ZERO_TAILED);
  await disk.publishAsync(staged.sha256);
  control.shortRead = true;
  process.env["C2_OFFLOOP_READ_SHORT"] = "1";
  let outcome: { bytes: Uint8Array | null; name: string };
  try {
    outcome = await readOutcome(disk, staged.sha256);
  } finally {
    control.reset();
  }
  expect(outcome.name).toBe("StoreUnavailable");
  expect(outcome.bytes).toBeNull();
}, 20_000);

it("R19-04 a blob over the 10 MiB cap is refused before the buffer is allocated", async () => {
  const dir = dataDir("r19-04-oversize");
  const disk = await openDisk(dir);
  const sha = "cd".repeat(32);
  const prefix = join(dir, "blobs", sha.slice(0, 2));
  mkdirSync(prefix, { recursive: true, mode: 0o700 });
  writeFileSync(join(prefix, sha), new Uint8Array(OVERSIZE));
  let outcome: { bytes: Uint8Array | null; name: string };
  try {
    outcome = await readOutcome(disk, sha);
  } finally {
    control.reset();
  }
  expect(outcome.name).toBe("StoreUnavailable");
}, 20_000);

it("R19-04 getArtifact answers an already aborted signal with Aborted and touches nothing", async () => {
  const dir = dataDir("r19-04-aborted");
  const disk = await openDisk(dir);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  const db = new RefDb();
  const store = await bindStore(dir, db);
  const controller = new AbortController();
  controller.abort();
  let thrown: unknown;
  try {
    await store.getArtifact(GOAL, staged.sha256, { signal: controller.signal }).catch((error: unknown) => { thrown = error; });
  } finally {
    control.reset();
  }
  expect((thrown as { name?: string } | undefined)?.name).toBe("Aborted");
  expect(db.sql).toEqual([]);
}, 20_000);

it("R19-04 getArtifact cancels its wait on the shared queue when the caller aborts", async () => {
  const dir = dataDir("r19-04-queue");
  const disk = await openDisk(dir);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  const db = new RefDb();
  const store = await bindStore(dir, db);
  // Hold the reference read so getArtifact queues behind it.
  let releaseHold: () => void = () => undefined;
  db.hold = new Promise((resolve) => { releaseHold = () => resolve(); });
  const first = store.getArtifact(GOAL, staged.sha256);
  await new Promise((resolve) => { setTimeout(resolve, 5); });
  const controller = new AbortController();
  const second = store.getArtifact(GOAL, staged.sha256, { signal: controller.signal });
  await new Promise((resolve) => { setTimeout(resolve, 5); });
  controller.abort();
  let thrown: unknown;
  try {
    const settled = await Promise.race([
      second.catch((error: unknown) => { thrown = error; return "settled" as const; }),
      new Promise((resolve) => { setTimeout(() => resolve("queued"), 1000); }),
    ]);
    expect(settled).toBe("settled");
  } finally {
    releaseHold();
    await first.catch(() => undefined);
    control.reset();
  }
  expect((thrown as { name?: string } | undefined)?.name).toBe("Aborted");
}, 20_000);

it("R19-04 getArtifact cancels its disk read when the caller aborts mid-flight", async () => {
  const dir = dataDir("r19-04-read-abort");
  const disk = await openDisk(dir);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  const db = new RefDb();
  const store = await bindStore(dir, db);
  const controller = new AbortController();
  process.env["C2_OFFLOOP_READ_STALL_MS"] = "10000";
  const pending = store.getArtifact(GOAL, staged.sha256, { signal: controller.signal });
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  controller.abort();
  let thrown: unknown;
  try {
    await pending.catch((error: unknown) => { thrown = error; });
  } finally {
    control.reset();
  }
  expect((thrown as { name?: string } | undefined)?.name).toBe("Aborted");
}, 20_000);

/**
 * Every message a sanitized error carries, including any nested cause. A raw
 * filesystem error names the host path in its message, and `util.inspect`
 * expands a non-enumerable `cause`, so both must be absent (C2-PORT-02a).
 */
function errorText(error: unknown): string {
  const parts: string[] = [];
  let current: unknown = error;
  for (let depth = 0; depth < 8 && current !== null && current !== undefined; depth += 1) {
    if (typeof current === "object") {
      const message = (current as { message?: unknown }).message;
      if (typeof message === "string") parts.push(message);
      current = (current as { cause?: unknown }).cause;
    } else {
      parts.push(String(current));
      current = undefined;
    }
  }
  return parts.join("\n");
}

it("R20-04 a prefix check whose realpath fails hands the caller a sanitized error", async () => {
  const dir = dataDir("r20-04-realpath");
  const disk = await openDisk(dir);
  // The prefix verification resolves the directory it just walked. A volume
  // that fails that syscall must not name the host path to the caller.
  control.failRealpath = "blobs";
  control.failRealpathCode = "ENOENT";
  let thrown: unknown;
  try {
    await disk.stageAsync(BODY).catch((error: unknown) => { thrown = error; });
  } finally {
    control.reset();
  }
  expect((thrown as { name?: string } | undefined)?.name).toBe("StoreUnavailable");
  expect(errorText(thrown)).not.toContain(dir);
  expect((thrown as { cause?: { code?: string; message?: string } } | undefined)?.cause?.code).toBe("ENOENT");
  expect((thrown as { cause?: { message?: string } } | undefined)?.cause?.message).not.toContain(dir);
}, 20_000);

it("R25-02 cold create does not chdir the host across the await", async () => {
  const dir = dataDir("r20-04-chdir");
  // R25-02: mkdir is bound to the parent inode inside the helper. The host
  // process must not move its cwd across the await.
  const chdir = vi.spyOn(process as unknown as { chdir(path: string): void }, "chdir");
  const disk = await openDisk(dir);
  try {
    await disk.stageAsync(BODY);
    expect(chdir).not.toHaveBeenCalled();
  } finally {
    chdir.mockRestore();
    control.reset();
  }
}, 20_000);

it("R20-04 a read whose leaf vanishes at the pinFile precheck is missing, not a failure", async () => {
  const dir = dataDir("r20-04-pinfile");
  const disk = await openDisk(dir);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  // The leaf passes the exists precheck and is gone by the lstat that follows
  // it. Absent evidence is null, not a store failure (C2-ART-02a).
  control.failLstat = staged.sha256;
  control.failLstatCode = "ENOENT";
  // The first matching lstat is the exists precheck, which must still see the
  // leaf; the failure lands on the pinFile lstat that follows it.
  control.failLstatAfter = 1;
  let outcome: { bytes: Uint8Array | null; name: string };
  try {
    outcome = await readOutcome(disk, staged.sha256);
  } finally {
    control.reset();
  }
  expect(outcome.name).toBe("");
  expect(outcome.bytes).toBeNull();
}, 20_000);

it("R20-04 getArtifact answers an abort while its disk read stays permanently stalled", async () => {
  const dir = dataDir("r20-04-stalled");
  const disk = await openDisk(dir);
  const staged = await disk.stageAsync(BODY);
  await disk.publishAsync(staged.sha256);
  const db = new RefDb();
  const store = await bindStore(dir, db);
  const controller = new AbortController();
  // The helper read busy-waits and never answers until the abort kills it. A
  // signal check that ran before the read started would hide a read that
  // ignores abort.
  process.env["C2_OFFLOOP_READ_STALL_MS"] = "10000";
  const pending = store.getArtifact(GOAL, staged.sha256, { signal: controller.signal });
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  controller.abort();
  let thrown: unknown;
  try {
    const settled = await Promise.race([
      pending.catch((error: unknown) => { thrown = error; return "settled" as const; }),
      new Promise((resolve) => { setTimeout(() => resolve("stalled"), 2000); }),
    ]);
    expect(settled).toBe("settled");
  } finally {
    control.reset();
  }
  expect((thrown as { name?: string } | undefined)?.name).toBe("Aborted");
}, 20_000);
