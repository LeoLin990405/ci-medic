// Content-addressed files under <dataDir>/blobs/<aa>/<sha256>.
// Every path segment is lstat'd and opened with O_NOFOLLOW. A symlinked
// data directory or prefix is refused. The blobs directory must be a real
// directory owned by this user and no wider than 0700.
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomBytes } from "node:crypto";
import * as nodeFs from "node:fs";
import { closeSync, constants, fstat, fsync, fsyncSync, lstat, lstatSync, mkdirSync, open, openSync, read, readdir, readdirSync, readSync, realpathSync, renameSync, rmSync, unlinkSync, write, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Aborted, ArtifactCorrupt, InvalidEvent, scrubIoCause, StoreError, StoreUnavailable } from "../errors.js";
import { MigrationRefused } from "../migrate.js";
import { anchoredAbortChildren, anchoredChildStopped, anchoredCommitPending, anchoredInstall, anchoredStat, anchoredUnlink, anchoredWrite, warmAnchoredIoAsync } from "./anchored-io.js";
import { anchoredRead, anchoredRemoveTree } from "./anchored-fs.js";
import { acquireBlobLock, releaseBlobLock } from "./blob-lock.js";
import { offloopRdFixed } from "./offloop-stall.js";
import { anchoredMkdir, warmAnchoredMkdirAsync } from "./child-mkdir.js";

const SHA = /^[0-9a-f]{64}$/;
const TEMP_FOUR = /^\.tmp-(.+)-(\d+)-([A-Za-z0-9]+)-([A-Za-z0-9]+)$/;
const TEMP_THREE = /^\.tmp-(.+)-(\d+)-([A-Za-z0-9]+)$/;
const BOOT = randomBytes(3).toString("hex");

/** A leaf that is genuinely not there. Anything else is a store failure. */
const MISSING_CODES = new Set(["ENOENT", "ENOTDIR"]);

function missingLeaf(error: unknown): boolean {
  const code = (error as { code?: string }).code;
  return typeof code === "string" && MISSING_CODES.has(code);
}

/**
 * The sanitized failure the disk boundary hands upward. The message is the
 * error name. The cause keeps only the errno, never the host path or stack
 * the failed syscall named (C2-ART-02, C2-PORT-02a, R19-03, R22-06).
 */
function diskFailure(error: unknown): StoreUnavailable {
  const failure = new StoreUnavailable();
  const cause = scrubIoCause(error);
  if (cause !== undefined) (failure as { cause?: unknown }).cause = cause;
  return failure;
}

/**
 * Drops a raw `cause` from a store error that is about to cross the boundary.
 * A caller's own error keeps its chain: only errors this module produced are
 * rewritten here.
 */
function withoutCause(error: StoreError): StoreError {
  const current = (error as { cause?: unknown }).cause;
  if (current === undefined) return error;
  const clean = scrubIoCause(current);
  if (clean === undefined) {
    delete (error as { cause?: unknown }).cause;
    return error;
  }
  (error as { cause?: unknown }).cause = clean;
  return error;
}

/**
 * What a caught filesystem error becomes at the disk boundary. The store's own
 * errors and the migration refusal pass through untouched; everything else,
 * including an I/O or permission failure on the same call that also reports a
 * missing leaf, becomes a sanitized StoreUnavailable.
 */
function normalizeDiskError(error: unknown): unknown {
  if (error instanceof StoreError || error instanceof MigrationRefused) {
    return error instanceof StoreError ? withoutCause(error) : error;
  }
  return diskFailure(error);
}

/** One synchronous filesystem call at the disk boundary. */
function fsCall<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    throw normalizeDiskError(error);
  }
}

/** One asynchronous filesystem call at the disk boundary. */
async function fsCallAsync<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw normalizeDiskError(error);
  }
}

/** Every fstat crosses the disk boundary, including the ones that used to throw raw. */
function fstatSync(fd: number): ReturnType<typeof nodeFs.fstatSync> {
  return fsCall(() => nodeFs.fstatSync(fd));
}

export interface DiskHooks {
  beforeArtifactRename?: () => void | Promise<void>;
  afterArtifactRename?: () => void | Promise<void>;
  beforeBlobMutate?: () => void;
  /** Runs after hold() records directory identity and before the tree is reopened. */
  beforeBlobOpen?: () => void;
  /** Runs after the directory fd is held and immediately before unlink, rename, or open. */
  beforeBlobSyscall?: () => void;
  /** Runs after the last anchor check and immediately before the blob syscall. */
  afterBlobAnchorCheck?: () => void;
  /** Runs after the lock directory inode is captured and before the helper opens SQLite. */
  beforeBlobLockOpen?: () => void;
  /** Runs after the verified bytes are in memory and before they are installed. */
  beforeFinalInstall?: () => void | Promise<void>;
  /** Runs after the directory inode is captured and before the anchored temp create. */
  beforeAnchoredCreate?: () => void | Promise<void>;
  /** Runs after the child has written the staged candidate and before it is committed. */
  beforeStagedCommit?: () => void | Promise<void>;
  /** Runs after the staging directory is created and before it is opened or chmodded. */
  afterStageMkdir?: (stageDir?: string) => void | Promise<void>;
  /** Runs after the staged candidate is verified and before the final rename. */
  beforeFinalRename?: () => void | Promise<void>;
  /** Runs after the child has re-checked the pinned directory and before the publish rename. */
  afterPinnedCheck?: () => void | Promise<void>;
  /** Runs after the last pin/check and immediately before the publish rename syscall (R25-02). */
  beforePinnedSyscall?: () => void | Promise<void>;
  /** Runs after a read has the directory fd and before the leaf is opened. */
  afterReadPin?: () => void | Promise<void>;
  /** Runs after the last read pin/check and immediately before the leaf open syscall (R25-02). */
  beforeReadSyscall?: () => void | Promise<void>;
  /** Runs after rename completed in the helper and before the helper ACK (R25-04). */
  afterRenameBeforeAck?: () => void | Promise<void>;
  /** Runs after a short write has landed mid-buffer and before that temp is removed. */
  afterShortWrite?: () => void | Promise<void>;
  /** Runs after the parent was vetted and recorded, immediately before it is reopened by path to create a child. */
  beforeCreateChildOpen?: () => void;
  /** Runs after the parent is verified and immediately before the child directory is created. */
  beforeChildMkdir?: () => void;
  /** Runs after the generation (dev, ino) check and immediately before the unlink. */
  afterGenerationCheck?: () => void;
  /** Runs once the cross-process blob lock is held, before the critical section. */
  onBlobLockAcquired?: () => void;
  /** Runs after the critical section has released the cross-process blob lock. */
  onBlobLockReleased?: () => void;
}

interface DirIdent {
  dev: number;
  ino: number;
}

/** Captured leaf identity while a per-sha lock is held; keeps an open fd so
 * inode reuse cannot masquerade as the same generation (R15-02). */
export interface GenerationHandle {
  dev: number;
  ino: number;
  fd?: number;
  close(): void;
}

/**
 * A temp leaf whose content the readback hashed, handed back with its
 * descriptor still open. The install re-reads the bytes through this
 * descriptor and binds the directory entry to the inode it names immediately
 * before the rename, so the published bytes are the bytes that were checked and
 * the inode cannot be recycled or redirected while it is held (C2-ART-01/03,
 * R20-03).
 */
interface VerifiedGeneration {
  readonly dev: number;
  readonly ino: number;
  readonly size: number;
  readonly sha256: string;
  readonly fd: number;
  close(): void;
}

/** How long a waiter spends trying to take the cross-process blob lock before failing. */
const BLOB_LOCK_BUSY_MS = 5000;

/** One budget for acquire, directory fsync, read, and release on an artifact path (R21-02). */
export const ARTIFACT_IO_BUDGET_MS = 10_000;

/**
 * Reject when `deadline` passes even if `pending` never settles. A late result
 * is ignored, and a late failure is observed here so it cannot surface as an
 * unhandled rejection after the budget already won.
 */
function withDeadline<T>(pending: Promise<T>, deadline: number, hold?: () => boolean, root?: string): Promise<T> {
  const remaining = deadline - Date.now();
  if (!(remaining > 0)) {
    if (hold?.() === true) return pending;
    return Promise.reject(new StoreUnavailable());
  }
  // A late rejection after the budget won must not become unhandled — including
  // helper IPC timeouts that settle after this waiter has already returned.
  const pendingSafe = pending.then((value) => value, (error: unknown) => {
    throw error;
  });
  void pendingSafe.catch(() => undefined);
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (failed: boolean, value: unknown): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      if (failed) reject(value);
      else resolve(value as T);
    };
    timer = setTimeout(() => {
      // Keep aborting even when a commit was noted: the request's child is
      // killed and exit is awaited before the blob lock is released (R25-04).
      // A 0ms timer runs after every other timer queued for this deadline,
      // including the helper kill. Do not wait for pending: a parent hook or a
      // hung fsync would pin the caller (R22-04, R21-02). Do wait until a
      // killed helper has exited, so the blob lock is not released first (R24-04).
      // Wait only this root's children so another data root cannot overwrite the
      // exit observation (R26-04).
      void hold;
      if (root !== undefined) anchoredAbortChildren(root);
      setTimeout(() => {
        anchoredChildStopped(root).then(() => {
          finish(true, new StoreUnavailable());
        }, () => {
          finish(true, new StoreUnavailable());
        });
      }, 0);
    }, remaining);
    pendingSafe.then((value) => {
      finish(false, value);
    }, (error: unknown) => {
      anchoredChildStopped(root).then(() => {
        finish(true, error);
      }, () => {
        finish(true, error);
      });
    });
  });
}

/**
 * Bound directory preparation, sweeps, and opens by the same absolute deadline
 * and caller signal without waiting for the underlying call to answer. A hung
 * host filesystem call stays behind, but the serialized artifact job settles
 * and the queue can serve schedulerAlive and the next caller (R30-04).
 */
function boundedByDeadline<T>(pending: Promise<T>, deadline: number, signal?: WaitSignal): Promise<T> {
  const remaining = deadline - Date.now();
  if (!(remaining > 0)) {
    void pending.catch(() => undefined);
    return Promise.reject(new StoreUnavailable());
  }
  if (stopped(signal)) {
    void pending.catch(() => undefined);
    return Promise.reject(new Aborted());
  }
  void pending.catch(() => undefined);
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (failed: boolean, value: unknown): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      if (failed) reject(value);
      else resolve(value as T);
    };
    const timer = setTimeout(() => finish(true, new StoreUnavailable()), remaining);
    const onAbort = (): void => finish(true, new Aborted());
    signal?.addEventListener?.("abort", onAbort);
    pending.then((value) => finish(false, value), (error: unknown) => finish(true, error));
  });
}

/** Async continuation that already holds BEGIN IMMEDIATE on a lock file.
 * Only that continuation may re-enter. An independent caller, including one
 * that arrives while this process is still waiting on SQLite, queues and
 * takes the lock itself. A second handle inside the holder would drop the
 * POSIX lock the first still relies on. */
const blobLockScope = new AsyncLocalStorage<ReadonlySet<string>>();
const asyncBlobTails = new Map<string, Promise<void>>();

/** Time left for COMMIT or ROLLBACK. A spent deadline still gets a short IPC grace; the blob lock itself waits for child exit (R25-04). */
function releaseBudget(deadline: number): number {
  const left = deadline - Date.now();
  return left > 0 ? left : 50;
}

function holdsBlobLock(lockPath: string): boolean {
  return blobLockScope.getStore()?.has(lockPath) === true;
}

function scopeWith(lockPath: string): ReadonlySet<string> {
  const held = new Set(blobLockScope.getStore());
  held.add(lockPath);
  return held;
}

interface WaitSignal {
  readonly aborted: boolean;
  addEventListener?(type: "abort", listener: () => void): void;
  removeEventListener?(type: "abort", listener: () => void): void;
}

function stopped(signal?: WaitSignal): boolean {
  return signal?.aborted === true;
}

/** Async bulk read on an already-open fd, off the Node.js event loop. */
function readInto(fd: number, buffer: Uint8Array, offset: number, length: number, position: number): Promise<number> {
  return new Promise((resolve, reject) => {
    read(fd, buffer, offset, length, position, (error, bytesRead) => {
      if (error !== null && error !== undefined) reject(error);
      else resolve(bytesRead);
    });
  });
}

/** Async bulk write on an already-open fd, off the Node.js event loop. */
function writeInto(fd: number, buffer: Uint8Array, offset: number, length: number, position: number): Promise<number> {
  return new Promise((resolve, reject) => {
    write(fd, buffer, offset, length, position, (error, written) => {
      if (error !== null && error !== undefined) reject(error);
      else resolve(written);
    });
  });
}

/** Async fsync on an already-open fd, off the Node.js event loop. */
function fsyncFd(fd: number): Promise<void> {
  return new Promise((resolve, reject) => {
    fsync(fd, (error) => {
      if (error !== null && error !== undefined) reject(error);
      else resolve();
    });
  });
}

/** The subset of a Stats object the disk boundary reads. */
interface NodeStat {
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
  isFile(): boolean;
  readonly dev: number;
  readonly ino: number;
  readonly mode: number;
  readonly size: number;
  readonly uid?: number;
  readonly nlink?: number;
  readonly mtimeMs?: number;
}

/** Async lstat by path, off the Node.js event loop. */
function lstatAsync(path: string): Promise<NodeStat> {
  return new Promise((resolve, reject) => {
    lstat(path, (error, info) => {
      if (error !== null && error !== undefined) reject(error);
      else resolve(info as NodeStat);
    });
  });
}

/** Async realpath by path, off the Node.js event loop (R25-05). */
function realpathAsync(path: string): Promise<string> {
  const fn = (nodeFs as {
    realpath?: (path: string, cb: (error: Error | null, resolved: string) => void) => void;
  }).realpath;
  if (fn === undefined) {
    return Promise.resolve(fsCall(() => realpathSync(path)));
  }
  return new Promise((resolve, reject) => {
    fn(path, (error, resolved) => {
      if (error !== null && error !== undefined) reject(error);
      else resolve(resolved);
    });
  });
}

/** Async open by path, off the Node.js event loop. */
function openAsync(path: string, flags: number): Promise<number> {
  return new Promise((resolve, reject) => {
    open(path, flags, (error, fd) => {
      if (error !== null && error !== undefined) reject(error);
      else resolve(fd);
    });
  });
}

/** Async fstat on an already-open fd, off the Node.js event loop. */
function fstatAsync(fd: number): Promise<NodeStat> {
  return new Promise((resolve, reject) => {
    fstat(fd, (error, info) => {
      if (error !== null && error !== undefined) reject(error);
      else resolve(info as NodeStat);
    });
  });
}

async function existsAsync(path: string): Promise<boolean> {
  try {
    await lstatAsync(path);
    return true;
  } catch (error) {
    if (missingLeaf(error)) return false;
    throw diskFailure(error);
  }
}

/** Async directory listing, off the Node.js event loop. */
function readdirAsync(path: string): Promise<string[]> {
  return new Promise((resolve, reject) => {
    readdir(path, (error, names) => {
      if (error !== null && error !== undefined) reject(error);
      else resolve(names as string[]);
    });
  });
}

function sleepOrAbort(ms: number, signal?: WaitSignal): Promise<void> {
  if (stopped(signal)) return Promise.reject(new Aborted());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener?.("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      reject(new Aborted());
    };
    signal?.addEventListener?.("abort", onAbort);
  });
}

/**
 * Bound one pending operation by the caller's signal. A read that the volume
 * never answers would otherwise hold the promise forever: the signal check
 * between reads never runs, so the abort must reject while the read is still
 * outstanding. The underlying promise is left alone, so a late answer or a
 * late failure is observed but never surfaces twice (R20-04).
 */
function abortable<T>(pending: Promise<T>, signal?: WaitSignal): Promise<T> {
  if (signal === undefined) return pending;
  if (stopped(signal)) return Promise.reject(new Aborted());
  const listen = signal.addEventListener;
  if (listen === undefined) return pending;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (failed: boolean, value: unknown): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener?.("abort", onAbort);
      if (failed) reject(value);
      else resolve(value as T);
    };
    const onAbort = (): void => {
      finish(true, new Aborted());
    };
    listen.call(signal, "abort", onAbort);
    if (stopped(signal)) {
      finish(true, new Aborted());
      return;
    }
    pending.then((value) => {
      finish(false, value);
    }, (error: unknown) => {
      finish(true, error);
    });
  });
}

/**
 * Wait for the previous in-process holder. An abort rejects this waiter only.
 * The previous promise stays untouched, so the holder and later waiters keep
 * moving. The caller must still resolve its own tail, or the queue stalls.
 */
function waitForTurn(previous: Promise<void>, signal?: WaitSignal, deadline?: number): Promise<void> {
  if (stopped(signal)) return Promise.reject(new Aborted());
  if (deadline !== undefined && !(deadline > Date.now())) return Promise.reject(new StoreUnavailable());
  const listen = signal?.addEventListener;
  const timed = deadline !== undefined;
  if ((signal === undefined || listen === undefined) && !timed) return previous;
  return new Promise((resolve, reject) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (error?: unknown): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      signal?.removeEventListener?.("abort", onAbort);
      if (error !== undefined) reject(error);
      else resolve();
    };
    const onAbort = (): void => {
      finish(new Aborted());
    };
    if (listen !== undefined && signal !== undefined) listen.call(signal, "abort", onAbort);
    if (stopped(signal)) {
      finish(new Aborted());
      return;
    }
    if (deadline !== undefined) {
      const left = deadline - Date.now();
      if (!(left > 0)) {
        finish(new StoreUnavailable());
        return;
      }
      timer = setTimeout(() => {
        finish(new StoreUnavailable());
      }, left);
    }
    previous.then(() => {
      if (stopped(signal)) finish(new Aborted());
      else if (deadline !== undefined && !(deadline > Date.now())) finish(new StoreUnavailable());
      else finish();
    }, (error: unknown) => {
      finish(error);
    });
  });
}

/** Marker written beside the lock when a root first gets its lock identity (R24-03). */
const LOCK_ANCHOR = ".c2-lock-root";
/**
 * Initialization marker on the data-dir (parent of `blobs/`). Lock leaf and
 * `.c2-lock-root` share the mutable blobs directory; an attacker who removes
 * both can otherwise recreate a lock while a holder still owns the old inode
 * (R25-03). This sibling lives outside that pair so the refuse-create gate
 * survives dual-name loss without treating planted orphan SHA leaves as an
 * initialized volume.
 */
const VOLUME_MARKER = "../.c2-blob-initialized";

function lockAnchorState(root: string): "set" | "absent" | "bad" {
  try {
    const info = lstatSync(join(root, LOCK_ANCHOR));
    if (info.isSymbolicLink() || !info.isFile()) return "bad";
    return "set";
  } catch (error) {
    if (missingLeaf(error)) return "absent";
    return "bad";
  }
}

function writeLockAnchor(root: string): boolean {
  try {
    const fd = openSync(join(root, LOCK_ANCHOR), FILE_WRITE, 0o600);
    closeSync(fd);
    return true;
  } catch (error) {
    if ((error as { code?: string }).code !== "EEXIST") return false;
    return lockAnchorState(root) === "set";
  }
}

function volumeMarkerPresent(root: string): boolean {
  try {
    const info = lstatSync(join(root, VOLUME_MARKER));
    return !info.isSymbolicLink() && info.isFile();
  } catch {
    return false;
  }
}

function writeVolumeMarker(root: string): boolean {
  try {
    const fd = openSync(join(root, VOLUME_MARKER), FILE_WRITE, 0o600);
    closeSync(fd);
    return true;
  } catch (error) {
    if ((error as { code?: string }).code !== "EEXIST") return false;
    return volumeMarkerPresent(root);
  }
}

/**
 * Persistent bootstrap mutex shared with the lock helper. Creation, identity
 * init, the staleness decision, and stale recovery all run under it so two
 * processes cannot diverge onto two lock inodes (R27-03). Never unlinked.
 */
function openBootSync(root: string, busyMs: number): DatabaseSync | undefined {
  const bootPath = join(root, ".blob-fs.boot");
  try {
    const fd = openSync(bootPath, constants.O_WRONLY | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    closeSync(fd);
  } catch {
    return undefined;
  }
  let boot: DatabaseSync | undefined;
  try {
    boot = new DatabaseSync(bootPath);
    boot.exec(`PRAGMA busy_timeout = ${busyMs}`);
    boot.exec("PRAGMA journal_mode = MEMORY");
    boot.exec("BEGIN IMMEDIATE");
    return boot;
  } catch {
    try { boot?.close(); } catch { /* already closed */ }
    return undefined;
  }
}

function closeBootSync(boot: DatabaseSync | undefined): void {
  if (boot === undefined) return;
  try { boot.exec("ROLLBACK"); } catch { /* already closed */ }
  try { boot.close(); } catch { /* already closed */ }
}

function openPinnedBlobLock(
  root: string,
  idents: Map<string, DirIdent>,
  busyMs: number,
  blocking: boolean,
): DatabaseSync {
  sameIdent(root, idents);
  const anchor = lockAnchorState(root);
  if (anchor === "bad") throw new StoreUnavailable();
  let created = false;
  let lockInfo: ReturnType<typeof lstatSync> | undefined;
  try {
    lockInfo = lstatSync(join(root, ".blob-fs.lock"));
  } catch (error) {
    if (!missingLeaf(error)) throw normalizeDiskError(error);
    // The root already initialized its lock. A missing leaf is a split, not a
    // first-time create, even when the name is simply absent (R24-03 / R25-03).
    // The parent-dir volume marker covers dual-name loss of lock+anchor.
    if (anchor === "set" || volumeMarkerPresent(root)) throw new StoreUnavailable();
    lockInfo = undefined;
    created = true;
  }
  if (lockInfo !== undefined) {
    const links = (lockInfo as { nlink?: number }).nlink;
    if (lockInfo.isSymbolicLink() || !lockInfo.isFile() || (links !== undefined && links !== 1)) throw new ArtifactCorrupt();
  }
  const boot = openBootSync(root, blocking ? busyMs : 0);
  if (boot === undefined) {
    throw new StoreUnavailable();
  }
  const lockPath = join(root, ".blob-fs.lock");
  let db: DatabaseSync;
  try {
    db = new DatabaseSync(lockPath);
  } catch (error) {
    closeBootSync(boot);
    throw new StoreUnavailable();
  }
  try {
    db.exec(`PRAGMA busy_timeout = ${blocking ? busyMs : 0}`);
  } catch (error) {
    try { db.close(); } catch { /* already closed */ }
    closeBootSync(boot);
    throw new StoreUnavailable();
  }
  try {
    db.exec("BEGIN IMMEDIATE");
    let opened = lockInfo ?? lstatSync(lockPath);
    const parent = lstatSync(root);
    let held = lockFileStat(opened.dev, opened.ino) ?? { dev: opened.dev, ino: opened.ino };
    let sealed = sealLockIdentity(db, held, { dev: parent.dev, ino: parent.ino }, created);
    if (sealed === "stale") {
      try { db.exec("ROLLBACK"); } catch { /* already closed */ }
      db.close();
      if (lockAnchorState(root) !== "absent") throw new StoreUnavailable();
      try { unlinkSync(join(root, VOLUME_MARKER)); } catch { /* gone */ }
      try { unlinkSync(lockPath); } catch { /* gone */ }
      created = true;
      db = new DatabaseSync(lockPath);
      db.exec(`PRAGMA busy_timeout = ${blocking ? busyMs : 0}`);
      db.exec("BEGIN IMMEDIATE");
      opened = lstatSync(lockPath);
      held = lockFileStat(opened.dev, opened.ino) ?? { dev: opened.dev, ino: opened.ino };
      sealed = sealLockIdentity(db, held, { dev: parent.dev, ino: parent.ino }, true);
    }
    if (sealed !== true) {
      try { db.exec("ROLLBACK"); } catch { /* already closed */ }
      db.close();
      throw new StoreUnavailable();
    }
    if (created) {
      db.exec("COMMIT");
      db.exec("BEGIN IMMEDIATE");
    }
    if (!writeLockAnchor(root) || !writeVolumeMarker(root)) {
      try { db.exec("ROLLBACK"); } catch { /* already closed */ }
      db.close();
      throw new StoreUnavailable();
    }
  } catch (error) {
    try { db.close(); } catch { /* already closed */ }
    closeBootSync(boot);
    throw blobLockContention(error);
  }
  closeBootSync(boot);
  return db;
}

function lockFileStat(dev: number, ino: number): { dev: number; ino: number } | undefined {
  let names: string[] = [];
  try {
    names = readdirSync("/dev/fd");
  } catch {
    return undefined;
  }
  for (const name of names) {
    const fd = Number(name);
    if (!Number.isInteger(fd) || fd < 0) continue;
    try {
      const info = fstatSync(fd);
      if (info.isFile() && !info.isSymbolicLink() && info.dev === dev && info.ino === ino) {
        return { dev: info.dev, ino: info.ino };
      }
    } catch {
      // A descriptor that disappeared between the listing and the stat.
    }
  }
  return undefined;
}

function sealLockIdentity(
  db: DatabaseSync,
  file: { dev: number; ino: number },
  parent: { dev: number; ino: number },
  created: boolean,
): boolean | "stale" {
  db.exec("CREATE TABLE IF NOT EXISTS c2_lock_identity (id INTEGER PRIMARY KEY CHECK (id = 1), dev INTEGER NOT NULL, ino INTEGER NOT NULL, parent_dev INTEGER NOT NULL, parent_ino INTEGER NOT NULL)");
  const rows = db.prepare("SELECT dev, ino, parent_dev, parent_ino FROM c2_lock_identity WHERE id = 1").all() as Array<{
    dev: number;
    ino: number;
    parent_dev: number;
    parent_ino: number;
  }>;
  const row = rows[0];
  if (row === undefined) {
    if (!created) return "stale";
    db.prepare("INSERT INTO c2_lock_identity (id, dev, ino, parent_dev, parent_ino) VALUES (1, ?, ?, ?, ?)").run(file.dev, file.ino, parent.dev, parent.ino);
    return true;
  }
  return Number(row.dev) === file.dev && Number(row.ino) === file.ino
    && Number(row.parent_dev) === parent.dev && Number(row.parent_ino) === parent.ino;
}

/**
 * The lock-leaf vetting that used to run just before the SQLite open, kept on
 * the main thread inside the directory pin: refuse a symlinked or hard-linked
 * lock file. Returns the absolute path the worker opens. Only the SQLite open
 * and the transaction moved off the event loop; this check and the pin's
 * identity re-check still gate it (R20-01).
 */
async function checkLockLeafAsync(root: string, idents: Map<string, DirIdent>): Promise<{ dev: number; ino: number } | undefined> {
  await sameIdentAsync(root, idents);
  const lockPath = join(root, ".blob-fs.lock");
  let lockInfo: NodeStat;
  try {
    lockInfo = await lstatAsync(lockPath);
  } catch (error) {
    if (missingLeaf(error)) return undefined;
    throw normalizeDiskError(error);
  }
  const links = lockInfo.nlink;
  if (lockInfo.isSymbolicLink() || !lockInfo.isFile() || (links !== undefined && links !== 1)) throw new ArtifactCorrupt();
  return { dev: lockInfo.dev, ino: lockInfo.ino };
}

function checkLockLeaf(root: string, idents: Map<string, DirIdent>): { dev: number; ino: number } | undefined {
  sameIdent(root, idents);
  const lockPath = join(root, ".blob-fs.lock");
  let lockInfo: ReturnType<typeof lstatSync>;
  try {
    lockInfo = lstatSync(lockPath);
  } catch (error) {
    // Only a leaf that is genuinely absent may be created. EIO, EACCES, and
    // every other lstat failure stay closed (R22-03).
    if (missingLeaf(error)) return undefined;
    throw normalizeDiskError(error);
  }
  const links = (lockInfo as { nlink?: number }).nlink;
  if (lockInfo.isSymbolicLink() || !lockInfo.isFile() || (links !== undefined && links !== 1)) throw new ArtifactCorrupt();
  return { dev: lockInfo.dev, ino: lockInfo.ino };
}

function withBlobLock<T>(dataDir: string, root: string, idents: Map<string, DirIdent>, hooks: DiskHooks | undefined, fn: () => T): T {
  const lockPath = join(root, ".blob-fs.lock");
  if (holdsBlobLock(lockPath)) return fn();
  return pinBlob(dataDir, root, undefined, true, hooks, idents, () => {
    sameIdent(root, idents);
    let db: DatabaseSync | undefined;
    try {
      db = openPinnedBlobLock(root, idents, BLOB_LOCK_BUSY_MS, true);
      try {
        hooks?.onBlobLockAcquired?.();
        try {
          const result = blobLockScope.run(scopeWith(lockPath), fn);
          db.exec("COMMIT");
          return result;
        } catch (error) {
          try {
            db.exec("ROLLBACK");
          } catch {
            // The transaction is already gone; closing the handle releases the lock.
          }
          throw error;
        }
      } finally {
        db?.close();
        hooks?.onBlobLockReleased?.();
      }
    } finally {
      sameIdent(root, idents);
    }
  });
}

async function withBlobLockAsync<T>(
  dataDir: string,
  root: string,
  idents: Map<string, DirIdent>,
  hooks: DiskHooks | undefined,
  signal: WaitSignal | undefined,
  fn: () => T | Promise<T>,
  budget?: number,
): Promise<T> {
  const lockPath = join(root, ".blob-fs.lock");
  if (holdsBlobLock(lockPath)) return fn();
  const previous = asyncBlobTails.get(lockPath) ?? Promise.resolve();
  let released = false;
  let release!: () => void;
  const tail = new Promise<void>((resolve) => {
    release = () => {
      if (released) return;
      released = true;
      resolve();
    };
  });
  asyncBlobTails.set(lockPath, previous.then(() => tail));
  // The caller's artifact budget when one was started earlier; otherwise this
  // lock round-trip is its own 10s. The queue wait spends that same deadline
  // (R24-04), not only the critical section after the turn arrives.
  const deadline = budget ?? Date.now() + ARTIFACT_IO_BUDGET_MS;
  try {
    await waitForTurn(previous, signal, deadline);
  } catch (error) {
    // This waiter is leaving. Resolve its tail now, or every later publish
    // stays behind a promise nobody will settle.
    release();
    throw error;
  }
  if (holdsBlobLock(lockPath)) {
    release();
    return fn();
  }
  // Acquire, the critical section, and release all spend the remaining time (R21-02).
  let acquired = false;
  try {
    for (;;) {
      if (stopped(signal)) throw new Aborted();
      if (Date.now() >= deadline) throw new StoreUnavailable();
      // Capture the directory inode from the pinned fd. This walk does not
      // change the process cwd: a warm publish must not move the host (R21-04).
      // The helper re-checks that inode after its own chdir (R21-02).
      const pinnedLock = await pinBlobOffLoop(dataDir, root, undefined, hooks, idents);
      let anchor: { dev: number; ino: number };
      let lockLeaf: { dev: number; ino: number } | undefined;
      try {
        lockLeaf = await checkLockLeafAsync(root, idents);
        const here = await fsCallAsync(() => fstatAsync(pinnedLock.parentFd));
        if (here.isSymbolicLink() || !here.isDirectory()) throw new StoreUnavailable();
        anchor = { dev: here.dev, ino: here.ino };
      } finally {
        pinnedLock.closeFds();
      }
      hooks?.beforeBlobLockOpen?.();
      const taken = await acquireBlobLock(root, anchor.dev, anchor.ino, 0, deadline - Date.now(), lockLeaf);
      // Only a busy lock retries; any other open failure is a store failure.
      if (!taken.ok) {
        if (!taken.busy) throw new StoreUnavailable();
        await sleepOrAbort(5, signal);
        continue;
      }
      acquired = true;
      // The helper took the lock after the last abort check; an abort that
      // landed in that window must release it before it is stranded.
      if (stopped(signal)) {
        await releaseBlobLock(root, false, deadline - Date.now());
        acquired = false;
        throw new Aborted();
      }
      hooks?.onBlobLockAcquired?.();
      try {
        // Re-entry sees the lock as held. The deadline still bounds fn, so a
        // hang inside the critical section cannot outlive the artifact budget.
        const result = await blobLockScope.run(scopeWith(lockPath), () =>
          withDeadline(Promise.resolve().then(fn), deadline, anchoredCommitPending, root),
        );
        await releaseBlobLock(root, true, releaseBudget(deadline));
        acquired = false;
        return result;
      } catch (error) {
        // The artifact budget can already be spent. Kill this root's mutating
        // child and wait for its real exit before releasing the blob lock
        // (R26-04, R28-03). A waiter that never acquired the lock owes no
        // release and must not wait for another request's child (R29-03).
        if (acquired) {
          anchoredAbortChildren(root);
          await anchoredChildStopped(root).catch(() => undefined);
          await releaseBlobLock(root, false, releaseBudget(deadline)).catch(() => undefined);
          acquired = false;
        }
        throw error;
      } finally {
        hooks?.onBlobLockReleased?.();
        await sameIdentAsync(root, idents);
      }
    }
  } finally {
    release();
  }
}

/** SQLITE_BUSY / SQLITE_LOCKED after the busy timeout means another process owns the blob volume. */
function blobLockContention(error: unknown): unknown {
  const errcode = (error as { errcode?: number }).errcode;
  const message = error instanceof Error ? error.message : "";
  if (errcode === 5 || errcode === 6 || /database (is|table is) locked/i.test(message)) {
    return new StoreUnavailable();
  }
  return error;
}

let helpersWarm: Promise<void> | undefined;

/** Start both shared helpers once per process and wait for their ready frames. */
export function warmDiskHelpersAsync(): Promise<void> {
  if (helpersWarm === undefined) {
    helpersWarm = Promise.all([warmAnchoredIoAsync(), warmAnchoredMkdirAsync()]).then(() => undefined);
  }
  return helpersWarm;
}

export class DiskArtifacts {
  private readonly dataDir: string;
  private readonly hostId: string;
  private readonly hooks: DiskHooks | undefined;
  private readonly staged = new Map<string, string>();
  private readonly idents = new Map<string, DirIdent>();

  constructor(dataDir: string, hostId = "host", hooks?: DiskHooks) {
    // Fixed here, against the launch directory. pinBlob() and ensurePrivateChild()
    // change the working directory, so a relative name would later resolve a
    // second time and name <launch>/data/data.
    this.dataDir = resolve(dataDir);
    this.hostId = safeHost(hostId);
    this.hooks = hooks;
  }

  digest(bytes: Uint8Array): string {
    return sha256(bytes);
  }

  async put(bytes: Uint8Array, signal?: WaitSignal): Promise<{ sha256: string; bytes: number }> {
    const root = this.prepare();
    const fd = this.openRoot(root);
    try {
      const digest = sha256(bytes);
      const dir = this.prefix(root, digest);
      const file = this.child(dir, digest);
      this.removeLegacyTemp(dir, digest);
      const temp = join(dir, `.tmp-${this.hostId}-${pid()}-${BOOT}-${randomBytes(4).toString("hex")}`);
      this.writeExclusive(temp, bytes);
      await this.hooks?.beforeArtifactRename?.();
      try {
        await this.replaceAsync(temp, file, signal, signal !== undefined);
      } catch (error) {
        if (!(error instanceof StoreUnavailable)) throw error;
        // A before-rename hook can shorten the temp. The bytes are still here, so write them once more.
        this.writeExclusive(temp, bytes);
        await this.replaceAsync(temp, file, signal, signal !== undefined);
      }
      await this.hooks?.afterArtifactRename?.();
      return { sha256: digest, bytes: bytes.byteLength };
    } finally {
      closeSync(fd);
    }
  }

  read(sha: string): Uint8Array | null {
    if (!SHA.test(sha)) throw new InvalidEvent({ errors: [{ path: "/sha256", code: "invalid" }] });
    const root = this.prepare();
    const fd = this.openRoot(root);
    try {
      const dir = join(root, sha.slice(0, 2));
      if (!exists(dir)) return null;
      this.pinDirectory(dir);
      const file = this.child(dir, sha);
      if (!exists(file)) return null;
      const bytes = this.bytesOf(file);
      if (sha256(bytes) !== sha) throw new ArtifactCorrupt();
      return bytes;
    } finally {
      closeSync(fd);
    }
  }

  stage(bytes: Uint8Array): { sha256: string; bytes: number } {
    const root = this.prepare();
    const fd = this.openRoot(root);
    try {
      const digest = sha256(bytes);
      const dir = this.prefix(root, digest);
      const temp = join(dir, `.tmp-${this.hostId}-${pid()}-${BOOT}-${randomBytes(4).toString("hex")}`);
      this.writeExclusive(temp, bytes);
      this.staged.set(digest, temp);
      return { sha256: digest, bytes: bytes.byteLength };
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Same staging as stage(), with the temp write and both fsyncs on the
   * libuv threadpool. putBlob runs on the shared serialized connection, so a
   * synchronous write here stalls every stop-lane claim behind it.
   */
  async stageAsync(bytes: Uint8Array, deadline = Date.now() + ARTIFACT_IO_BUDGET_MS, signal?: WaitSignal): Promise<{ sha256: string; bytes: number }> {
    if (Date.now() >= deadline) throw new StoreUnavailable();
    if (stopped(signal)) throw new Aborted();
    const root = await this.prepareAsync(signal, deadline);
    const fd = await this.openRootAsync(root);
    try {
      const digest = sha256(bytes);
      const dir = await this.prefixAsync(root, digest);
      await this.removeLegacyTempAsync(dir, digest);
      if (Date.now() >= deadline) throw new StoreUnavailable();
      const temp = join(dir, `.tmp-${this.hostId}-${pid()}-${BOOT}-${randomBytes(4).toString("hex")}`);
      await this.writeTempAsync(temp, bytes, deadline);
      this.staged.set(digest, temp);
      if (Date.now() >= deadline) throw new StoreUnavailable();
      return { sha256: digest, bytes: bytes.byteLength };
    } finally {
      closeSync(fd);
    }
  }

  async publish(sha: string, confirm?: () => Promise<void>, signal?: WaitSignal): Promise<void> {
    const temp = this.staged.get(sha);
    if (temp === undefined) throw new ArtifactCorrupt();
    const root = this.prepare();
    const fd = this.openRoot(root);
    try {
      const dir = this.prefix(root, sha);
      const file = this.child(dir, sha);
      await this.hooks?.beforeArtifactRename?.();
      if (confirm !== undefined) await confirm();
      await this.replaceAsync(temp, file, signal, true);
      this.staged.delete(sha);
      await this.hooks?.afterArtifactRename?.();
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Same publish as publish(), with the prefix directory fsync and the rename's
   * directory fsync on the libuv threadpool. The synchronous prefix used to run
   * before the first await, so a slow volume stalled the stop lane before the
   * rotation step could even start.
   */
  async publishAsync(sha: string, confirm?: () => Promise<void>, signal?: WaitSignal, deadline = Date.now() + ARTIFACT_IO_BUDGET_MS, reuseIntact = false): Promise<void> {
    if (Date.now() >= deadline) throw new StoreUnavailable();
    const temp = this.staged.get(sha);
    if (temp === undefined) throw new ArtifactCorrupt();
    const root = await this.prepareAsync(signal, deadline);
    const fd = await this.openRootAsync(root);
    try {
      const dir = await this.prefixAsync(root, sha);
      const file = await this.childAsync(dir, sha);
      await this.hooks?.beforeArtifactRename?.();
      if (confirm !== undefined) await confirm();
      if (Date.now() >= deadline) throw new StoreUnavailable();
      await this.replaceAsync(temp, file, signal, true, deadline, reuseIntact);
      this.staged.delete(sha);
      await this.hooks?.afterArtifactRename?.();
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Same best-effort discard as discard(), with the directory fsync on the
   * libuv threadpool. putBlob's failure path runs it while a stop-lane claim can
   * be waiting, so the synchronous fsync used to hold the event loop (R19-01).
   */
  async discardAsync(sha: string, deadline = Date.now() + ARTIFACT_IO_BUDGET_MS): Promise<void> {
    if (Date.now() >= deadline) return;
    const temp = this.staged.get(sha);
    this.staged.delete(sha);
    if (temp === undefined || !basename(temp).startsWith(".tmp-") || !(await existsAsync(temp))) return;
    const dir = dirname(temp);
    const leaf = basename(temp);
    try {
      await this.recallFromAsync(dirname(dir), dir);
      await this.pinFileAsync(temp);
      const info = await fsCallAsync(() => lstatAsync(temp));
      if (Date.now() >= deadline) return;
      await unlinkPinnedAsync(this.dataDir, dir, leaf, info.dev, info.ino, this.hooks, this.idents, deadline);
      await this.recallFromAsync(dirname(dir), dir);
    } catch {
      // A swapped directory is not followed.
    }
  }

  discard(sha: string): void {
    const temp = this.staged.get(sha);
    this.staged.delete(sha);
    if (temp === undefined || !basename(temp).startsWith(".tmp-") || !exists(temp)) return;
    const dir = dirname(temp);
    const leaf = basename(temp);
    try {
      this.recallFrom(dirname(dir), dir);
      this.pinFile(temp);
      this.operate(dir, undefined, true, () => {
        unlinkPath(temp);
      });
      this.recallFrom(dirname(dir), dir);
    } catch {
      // A swapped directory is not followed.
    }
  }

  listFinal(): string[] {
    const root = this.prepare();
    const fd = this.openRoot(root);
    try {
      const found: string[] = [];
      let names: string[] = [];
      try {
        names = readdirSync(root);
      } catch {
        return found;
      }
      for (const prefix of names) {
        if (!/^[0-9a-f]{2}$/.test(prefix)) continue;
        const dir = join(root, prefix);
        let info: ReturnType<typeof lstatSync>;
        try {
          info = fsCall(() => lstatSync(dir));
        } catch {
          continue;
        }
        if (info.isSymbolicLink() || !info.isDirectory()) continue;
        let files: string[] = [];
        try {
          files = readdirSync(dir);
        } catch {
          continue;
        }
        for (const name of files) {
          if (!SHA.test(name)) continue;
          const file = join(dir, name);
          try {
            const fileInfo = fsCall(() => lstatSync(file));
            if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) continue;
          } catch {
            continue;
          }
          found.push(name);
        }
      }
      return found;
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Same scan as listFinal(), with the directory listings and the per-leaf
   * lstat on the libuv threadpool. Reclaim runs this over every prefix, so the
   * synchronous version held the event loop for the whole walk (R19-01).
   */
  async listFinalAsync(): Promise<string[]> {
    const root = await this.prepareAsync();
    const fd = await this.openRootAsync(root);
    try {
      const found: string[] = [];
      let names: string[] = [];
      try {
        names = await readdirAsync(root);
      } catch {
        return found;
      }
      for (const prefix of names) {
        if (!/^[0-9a-f]{2}$/.test(prefix)) continue;
        const dir = join(root, prefix);
        let info: NodeStat;
        try {
          info = await fsCallAsync(() => lstatAsync(dir));
        } catch {
          continue;
        }
        if (info.isSymbolicLink() || !info.isDirectory()) continue;
        let files: string[] = [];
        try {
          files = await readdirAsync(dir);
        } catch {
          continue;
        }
        for (const name of files) {
          if (!SHA.test(name)) continue;
          const file = join(dir, name);
          try {
            const fileInfo = await fsCallAsync(() => lstatAsync(file));
            if (fileInfo.isSymbolicLink() || !fileInfo.isFile()) continue;
          } catch {
            continue;
          }
          found.push(name);
        }
      }
      return found;
    } finally {
      closeSync(fd);
    }
  }

  remove(sha: string): void {
    if (!SHA.test(sha)) throw new InvalidEvent({ errors: [{ path: "/sha256", code: "invalid" }] });
    const root = this.prepare();
    const fd = this.openRoot(root);
    try {
      const dir = join(root, sha.slice(0, 2));
      if (!exists(dir)) return;
      this.pinDirectory(dir);
      this.hold(root, dir);
      const file = join(dir, sha);
      if (!exists(file)) return;
      this.pinFile(file);
      // Capture the exact generation the caller verified. A re-upload that
      // replaced the file owns a different inode; the unlink skips it
      // (R12-03). The whole block is synchronous, so no re-upload can
      // interleave between the capture and the syscall.
      const mark = lstatSync(file);
      this.recallFrom(root, dir);
      this.unlinkMatching(dir, root, sha, { dev: mark.dev, ino: mark.ino, close: () => undefined });
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Identity of the published leaf, taken while the caller still holds the
   * per-sha lock and before any recheck that can go stale (R13-04).
   */
  inspectGeneration(sha: string): GenerationHandle | null {
    if (!SHA.test(sha)) throw new InvalidEvent({ errors: [{ path: "/sha256", code: "invalid" }] });
    const root = this.prepare();
    const fd = this.openRoot(root);
    try {
      const dir = join(root, sha.slice(0, 2));
      if (!exists(dir)) return null;
      this.pinDirectory(dir);
      const file = join(dir, sha);
      if (!exists(file)) return null;
      this.pinFile(file);
      this.recallFrom(root, dir);
      this.hold(root, dir);
      let handle: GenerationHandle | null = null;
      try {
        handle = this.operate(dir, sha, false, () => {
          let opened = -1;
          try {
            const expected = lstatSync(file);
            if (expected.isSymbolicLink() || !expected.isFile()) return null;
            try {
              opened = fsCall(() => openSync(file, FILE_READ));
            } catch {
              return null;
            }
            const info = fstatSync(opened);
            if (!info.isFile() || info.isSymbolicLink() || info.dev !== expected.dev || info.ino !== expected.ino) return null;
            const links = (info as { nlink?: number }).nlink;
            if (links !== undefined && links < 1) return null;
            const fd = opened;
            opened = -1;
            let closed = false;
            return {
              dev: info.dev,
              ino: info.ino,
              fd,
              close: (): void => {
                if (closed) return;
                closed = true;
                closeSync(fd);
              },
            };
          } finally {
            if (opened >= 0) closeSync(opened);
          }
        });
        return handle;
      } finally {
        try {
          this.recallFrom(root, dir);
        } catch (error) {
          // The directory changed during the handover. The caller never sees
          // the handle, so the opened generation fd must close before rethrow.
          handle?.close();
          throw error;
        }
      }
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Same capture as inspectGeneration, with the prefix directory fsync on the
   * libuv threadpool. Reclaim runs outside the serialized upload queue, so the
   * synchronous pin used to hold the event loop for the whole capture.
   */
  async inspectGenerationAsync(sha: string): Promise<GenerationHandle | null> {
    if (!SHA.test(sha)) throw new InvalidEvent({ errors: [{ path: "/sha256", code: "invalid" }] });
    const deadline = Date.now() + ARTIFACT_IO_BUDGET_MS;
    const root = await this.prepareAsync(undefined, deadline);
    const fd = await this.openRootAsync(root);
    try {
      const dir = join(root, sha.slice(0, 2));
      if (!(await existsAsync(dir))) return null;
      await this.pinDirectoryAsync(dir, deadline);
      const file = join(dir, sha);
      if (!(await existsAsync(file))) return null;
      await this.pinFileAsync(file);
      await this.recallFromAsync(root, dir);
      await this.holdAsync(root, dir);
      const pinned = await pinBlobOffLoop(this.dataDir, dir, undefined, this.hooks, this.idents);
      try {
        const parent = await fsCallAsync(() => fstatAsync(pinned.parentFd));
        if (!parent.isDirectory() || parent.isSymbolicLink()) throw new StoreUnavailable();
        const stat = await anchoredStat(dir, parent.dev, parent.ino, sha, deadline);
        if (stat === null) return null;
        return { dev: stat.dev, ino: stat.ino, close: (): void => undefined };
      } finally {
        pinned.closeFds();
      }
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Unlink only when the leaf is still the generation captured before the
   * rechecks. A publish that landed after the lock was lost owns a new inode.
   */
  removeGeneration(sha: string, candidate: GenerationHandle | null): void {
    if (candidate === null) return;
    if (!SHA.test(sha)) throw new InvalidEvent({ errors: [{ path: "/sha256", code: "invalid" }] });
    const root = this.prepare();
    const fd = this.openRoot(root);
    try {
      const dir = join(root, sha.slice(0, 2));
      if (!exists(dir)) return;
      this.pinDirectory(dir);
      this.hold(root, dir);
      const file = join(dir, sha);
      if (!exists(file)) return;
      this.pinFile(file);
      try {
        this.unlinkMatching(dir, root, sha, candidate);
      } finally {
        candidate.close?.();
      }
    } finally {
      closeSync(fd);
    }
  }

  async removeGenerationAsync(sha: string, candidate: GenerationHandle | null, signal?: WaitSignal, deadline = Date.now() + ARTIFACT_IO_BUDGET_MS): Promise<void> {
    if (candidate === null) return;
    if (!SHA.test(sha)) throw new InvalidEvent({ errors: [{ path: "/sha256", code: "invalid" }] });
    const root = await this.prepareAsync(signal, deadline);
    const fd = await this.openRootAsync(root);
    try {
      const dir = join(root, sha.slice(0, 2));
      if (!(await existsAsync(dir))) return;
      await this.pinDirectoryAsync(dir, deadline);
      await this.holdAsync(root, dir);
      const file = join(dir, sha);
      if (!(await existsAsync(file))) return;
      await this.pinFileAsync(file);
      try {
        await withBlobLockAsync(this.dataDir, root, this.idents, this.hooks, signal, async () => {
          const matched = await this.generationMatchesAsync(dir, sha, candidate);
          if (!matched) return;
          await unlinkPinnedAsync(this.dataDir, dir, sha, candidate.dev, candidate.ino, this.hooks, this.idents, deadline);
        }, deadline);
      } finally {
        candidate.close?.();
      }
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Install a fresh inode for an existing verified leaf. A re-seal of a blob
   * that reclaim could still see must not keep the inode GC already observed.
   */
  rotateGeneration(sha: string): void {
    if (!SHA.test(sha)) throw new InvalidEvent({ errors: [{ path: "/sha256", code: "invalid" }] });
    const bytes = this.read(sha);
    if (bytes === null) throw new StoreUnavailable();
    const root = this.prepare();
    const fd = this.openRoot(root);
    try {
      const dir = this.prefix(root, sha);
      const temp = join(dir, `.tmp-${this.hostId}-${pid()}-${BOOT}-${randomBytes(4).toString("hex")}`);
      this.writeExclusive(temp, bytes);
      this.replace(temp, this.child(dir, sha));
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Same inode install as rotateGeneration, but the cross-process lock wait
   * yields, and the bulk read, write, and fsync run off the Node.js event loop.
   * The SQLite lock stays on this thread; only the bytes I/O moves to the
   * libuv threadpool, so a stop-lane claim never stalls on a slow shared volume.
   */
  async rotateGenerationAsync(sha: string, signal?: WaitSignal, deadline = Date.now() + ARTIFACT_IO_BUDGET_MS): Promise<void> {
    if (stopped(signal)) throw new Aborted();
    if (!SHA.test(sha)) throw new InvalidEvent({ errors: [{ path: "/sha256", code: "invalid" }] });
    const root = await this.prepareAsync(signal, deadline);
    await withBlobLockAsync(this.dataDir, root, this.idents, this.hooks, signal, async () => {
      if (stopped(signal)) throw new Aborted();
      const bytes = await this.readAsync(sha, signal, deadline);
      if (bytes === null) throw new StoreUnavailable();
      if (stopped(signal)) throw new Aborted();
      const dir = await this.prefixAsync(root, sha);
      const temp = join(dir, `.tmp-${this.hostId}-${pid()}-${BOOT}-${randomBytes(4).toString("hex")}`);
      await this.writeTempAsync(temp, bytes, deadline);
      try {
        if (stopped(signal)) throw new Aborted();
        await this.renameTempAsync(temp, this.child(dir, sha), deadline, signal);
      } catch (error) {
        // An abort that landed after the write, or a rename that failed, still
        // owns this temp leaf. Nothing else will ever rename it, so it would
        // sit in the blob directory until the 24h sweep.
        await this.unlinkTempAsync(dir, temp);
        throw error;
      }
    });
  }

  /**
   * Read a published leaf the way read() does, with the bulk read and the
   * prefix directory fsync on the libuv threadpool. putArtifact's verifiedSize
   * readback and reclaim's generation read both go through here, so a slow
   * volume no longer holds the Node.js event loop. The caller signal ends both
   * the queue wait and an in-flight read (R19-04).
   */
  async readAsync(sha: string, signal?: WaitSignal, deadline = Date.now() + ARTIFACT_IO_BUDGET_MS): Promise<Uint8Array | null> {
    if (!SHA.test(sha)) throw new InvalidEvent({ errors: [{ path: "/sha256", code: "invalid" }] });
    if (stopped(signal)) throw new Aborted();
    const root = await this.prepareAsync(signal, deadline);
    const fd = await this.openRootAsync(root);
    try {
      const dir = join(root, sha.slice(0, 2));
      if (!(await existsAsync(dir))) return null;
      await this.pinDirectoryAsync(dir, deadline);
      // The leaf is classified where it is actually looked up rather than at a
      // precheck that can go stale: a leaf that vanished between the two is
      // missing evidence, not a store failure (C2-ART-02a, R20-04).
      const file = await this.childOrMissingAsync(dir, sha);
      if (file === null) return null;
      const read = await this.readLeafAsync(dir, file, deadline, signal);
      if (read === null) return null;
      if (stopped(signal)) throw new Aborted();
      // The helper caps the allocation before the buffer exists; this check
      // keeps the port invariant explicit.
      if (!Number.isSafeInteger(read.size) || read.size < 0 || read.size > BLOB_READ_MAX_BYTES) throw new StoreUnavailable();
      if (sha256(read.bytes) !== sha) throw new ArtifactCorrupt();
      return read.bytes;
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Create the temp leaf inside the directory inode the pin just captured.
   * The child re-checks that inode and opens the leaf by a relative name, so a
   * parent swapped after the pin is not re-walked with join(dir, leaf) (R22-01).
   */
  private async writeTempAsync(temp: string, bytes: Uint8Array, deadline?: number): Promise<void> {
    const dir = dirname(temp);
    const rootDir = dirname(dir);
    const leaf = basename(temp);
    await this.holdAsync(rootDir, dir);
    const pinned = await pinBlobOffLoop(this.dataDir, dir, undefined, this.hooks, this.idents);
    try {
      const parent = await fsCallAsync(() => fstatAsync(pinned.parentFd));
      if (!parent.isDirectory() || parent.isSymbolicLink()) throw new StoreUnavailable();
      await this.hooks?.beforeAnchoredCreate?.();
      const wrote = await anchoredWrite(dir, parent.dev, parent.ino, leaf, bytes, deadline);
      if (!wrote) throw new StoreUnavailable();
      await fsCallAsync(() => fsyncFd(pinned.parentFd));
    } catch (error) {
      if (error instanceof StoreUnavailable || error instanceof ArtifactCorrupt || error instanceof MigrationRefused) throw error;
      if (error instanceof StoreError) throw error;
      throw new StoreUnavailable();
    } finally {
      pinned.restoreCwd();
      pinned.closeFds();
      await this.recallFromAsync(rootDir, dir);
    }
  }

  /**
   * Everything the rename needs before it runs: the final leaf must not be a
   * symlink, and the temp leaf must still hash to that final name. The digest
   * readback used to be a synchronous read of the whole temp leaf, which held
   * the Node.js event loop for the size of the blob. It now runs on the libuv
   * threadpool, with the directory pin dropped before the first await so a
   * concurrent pin can never resolve a name against this directory. The verified
   * generation comes back so the rename can be bound to it (R19-04).
   */
  private async verifyRenameAsync(dir: string, tempLeaf: string, finalLeaf: string): Promise<VerifiedGeneration> {
    const rootDir = dirname(dir);
    await this.holdAsync(rootDir, dir);
    const pinned = await pinBlobOffLoop(this.dataDir, dir, tempLeaf, this.hooks, this.idents);
    let opened = -1;
    let closed = false;
    let handed = false;
    const release = (): void => {
      if (closed) return;
      closed = true;
      if (opened >= 0) {
        try {
          closeSync(opened);
        } catch {
          // The generation fd is already closed.
        }
      }
    };
    try {
      const kind = await leafKindAsync(join(dir, finalLeaf));
      if (kind === "symlink") throw new ArtifactCorrupt();
      opened = await fsCallAsync(() => openAsync(join(dir, tempLeaf), FILE_READ));
      pinned.restoreCwd();
      const info = await fsCallAsync(() => fstatAsync(opened));
      if (!info.isFile() || info.isSymbolicLink()) throw new StoreUnavailable();
      // Refuse before the buffer exists. A safe integer can still be far past
      // the artifact cap, and allocating it is the stall this check exists to
      // stop (R21-04).
      if (!Number.isSafeInteger(info.size) || info.size < 0 || info.size > BLOB_READ_MAX_BYTES) {
        throw new StoreUnavailable();
      }
      const out = new Uint8Array(info.size);
      let offset = 0;
      while (offset < out.length) {
        const count = await fsCallAsync(() => readInto(opened, out, offset, out.length - offset, offset));
        if (!Number.isInteger(count) || count <= 0) throw new StoreUnavailable();
        offset += count;
      }
      if (offset !== info.size) throw new StoreUnavailable();
      const digest = sha256(out);
      if (digest !== finalLeaf) throw new StoreUnavailable();
      // The descriptor stays open across the install. Holding it is what makes
      // the publish safe: the bytes are re-read through this same fd, so a
      // rewrite of the temp leaf after the readback is caught before the rename
      // can overwrite a readable blob (C2-ART-01/03, R20-03). Ownership of the
      // descriptor passes to the returned handle, so the failure path below is
      // the only one that closes it here.
      handed = true;
      return { dev: info.dev, ino: info.ino, size: info.size, sha256: digest, fd: opened, close: release };
    } catch (error) {
      // The temp leaf is unusable, so it must not survive this call: nothing
      // else will ever rename it. The working directory is restored before the
      // cleanup is awaited, so the nested pin starts from the launch directory
      // instead of this blob prefix (R19-03).
      pinned.restoreCwd();
      await this.unlinkTempAsync(dir, join(dir, tempLeaf));
      throw error;
    } finally {
      if (!handed) release();
      pinned.restoreCwd();
      pinned.closeFds();
      await this.recallFromAsync(rootDir, dir);
    }
  }

  /**
   * Install the bytes the second hash just copied. The child writes that buffer
   * into a new exclusive file and renames the file onto the final leaf, after
   * it has chdir'd and checked the directory inode captured here. A rename of
   * the temp name would publish a directory entry, not these bytes (R21-04).
   * The directory fsync stays on the parent after the child has installed, so
   * a fault hook can still fail that fsync without a same-path rename (R22-05).
   */
  private async installVerifiedAsync(
    dir: string,
    tempLeaf: string,
    finalLeaf: string,
    verified: VerifiedGeneration,
    deadline: number,
    signal?: WaitSignal,
    replaceExisting = false,
  ): Promise<void> {
    const rootDir = dirname(dir);
    await this.holdAsync(rootDir, dir);
    const pinned = await pinBlobOffLoop(this.dataDir, dir, tempLeaf, this.hooks, this.idents);
    let existed = false;
    try {
      const prior = await lstatAsync(join(dir, finalLeaf));
      existed = prior.isFile() && !prior.isSymbolicLink();
    } catch (error) {
      if (!missingLeaf(error)) throw normalizeDiskError(error);
    }
    try {
      // The entry must still name the generation this descriptor holds.
      await assertSameEntryAsync(join(dir, tempLeaf), verified);
      // A size change is refused before the buffer exists.
      const held = await fsCallAsync(() => fstatAsync(verified.fd));
      if (!held.isFile() || held.size !== verified.size) throw new StoreUnavailable();
      const parent = await fsCallAsync(() => fstatAsync(pinned.parentFd));
      if (!parent.isDirectory() || parent.isSymbolicLink()) throw new StoreUnavailable();
      const bytes = await assertVerifiedBytesAsync(verified);
      // The directory inode above is from the pinned fd, which does not follow
      // a rename of the path. The hook runs only after the bytes are copied.
      await this.hooks?.beforeFinalInstall?.();
      if (Date.now() >= deadline) throw new StoreUnavailable();
      const stageLeaf = `.tmp-${this.hostId}-${pid()}-${BOOT}-${randomBytes(4).toString("hex")}`;
      const stageDir = `.stg-${randomBytes(4).toString("hex")}`;
      const installHooks: {
        stageDir: string;
        deadline: number;
        signal?: WaitSignal;
        onMkdir?: () => void | Promise<void>;
        onStaged?: () => void | Promise<void>;
        onVerified?: () => void | Promise<void>;
        onPinned?: () => void | Promise<void>;
        onSyscall?: () => void | Promise<void>;
        onAck?: () => void | Promise<void>;
        onPartial?: () => void | Promise<void>;
        replaceExisting: boolean;
      } = { stageDir, deadline, replaceExisting };
      if (signal !== undefined) installHooks.signal = signal;
      if (this.hooks?.afterStageMkdir !== undefined) installHooks.onMkdir = this.hooks.afterStageMkdir;
      if (this.hooks?.beforeStagedCommit !== undefined) {
        const stagedHook = this.hooks.beforeStagedCommit;
        installHooks.onStaged = () => stagedHook();
      }
      if (this.hooks?.beforeFinalRename !== undefined) {
        const renameHook = this.hooks.beforeFinalRename;
        installHooks.onVerified = () => renameHook();
      }
      if (this.hooks?.afterPinnedCheck !== undefined) {
        const pinnedHook = this.hooks.afterPinnedCheck;
        installHooks.onPinned = () => pinnedHook();
      }
      if (this.hooks?.beforePinnedSyscall !== undefined) {
        const syscallHook = this.hooks.beforePinnedSyscall;
        installHooks.onSyscall = () => syscallHook();
      }
      if (this.hooks?.afterRenameBeforeAck !== undefined) {
        const ackHook = this.hooks.afterRenameBeforeAck;
        installHooks.onAck = () => ackHook();
      }
      if (this.hooks?.afterShortWrite !== undefined) {
        const shortHook = this.hooks.afterShortWrite;
        installHooks.onPartial = () => shortHook();
      }
      const rootInfo = await fsCallAsync(() => lstatAsync(rootDir));
      if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) throw new StoreUnavailable();
      const anchoredOptions = { ...installHooks, rootDev: rootInfo.dev, rootIno: rootInfo.ino };
      const installed = await anchoredInstall(dir, parent.dev, parent.ino, stageLeaf, finalLeaf, bytes, anchoredOptions);
      if (stopped(signal)) {
        // A leaf that already existed is referenced evidence. Cancelling the
        // re-upload must not unlink it. Only a file this install created,
        // which no row can name until COMMIT, is removed (R24-01).
        if (installed && !existed) {
          try {
            const published = await fsCallAsync(() => lstatAsync(join(dir, finalLeaf)));
            await anchoredUnlink(dir, parent.dev, parent.ino, finalLeaf, published.dev, published.ino, deadline);
          } catch {
            // The rename did not leave a leaf this lock still owns.
          }
        }
        throw new Aborted();
      }
      if (!installed) throw new StoreUnavailable();
      const removed = await anchoredUnlink(dir, parent.dev, parent.ino, tempLeaf, verified.dev, verified.ino, deadline);
      if (!removed) throw new StoreUnavailable();
      await fsCallAsync(() => fsyncFd(pinned.parentFd));
    } finally {
      pinned.restoreCwd();
      pinned.closeFds();
      await this.recallFromAsync(rootDir, dir);
    }
  }

  /** Rename the temp leaf to its final name under the pinned directory, then fsync the dir off-thread. */
  private async renameTempAsync(temp: string, file: string, deadline = Date.now() + ARTIFACT_IO_BUDGET_MS, signal?: WaitSignal): Promise<void> {
    const dir = dirname(file);
    const rootDir = dirname(dir);
    const tempLeaf = basename(temp);
    const finalLeaf = basename(file);
    if (!SHA.test(finalLeaf)) throw new InvalidEvent({ errors: [{ path: "/sha256", code: "invalid" }] });
    await this.holdAsync(rootDir, dir);
    // The verified generation is held open across the install, so its identity
    // and its bytes are re-checked against the descriptor immediately before
    // the rename rather than trusted from the earlier readback (R20-03).
    const verified = await this.verifyRenameAsync(dir, tempLeaf, finalLeaf);
    try {
      await this.installVerifiedAsync(dir, tempLeaf, finalLeaf, verified, deadline, signal, true);
    } finally {
      verified.close();
    }
    await this.pinFileAsync(file);
    await this.recallFromAsync(rootDir, dir);
  }

  /** Best-effort unlink of a temp leaf, re-pinned so the name never resolves through a swapped directory. */
  private unlinkTempPinned(dir: string, leaf: string): void {
    const pinned = pinBlobDir(this.dataDir, dir, undefined, this.hooks, this.idents);
    try {
      unlinkPath(join(dir, leaf));
    } finally {
      pinned.restoreCwd();
      pinned.closeFds();
    }
  }

  /**
   * Same best-effort unlink as unlinkTempPinned, off the event loop. A rotation
   * that aborts after its temp write still owns that leaf, and the abort path
   * must not block the stop lane to clean it up.
   */
  private async unlinkTempAsync(dir: string, temp: string): Promise<void> {
    const leaf = basename(temp);
    try {
      const info = await fsCallAsync(() => lstatAsync(temp));
      await unlinkPinnedAsync(this.dataDir, dir, leaf, info.dev, info.ino, this.hooks, this.idents);
    } catch {
      // The temp leaf is already gone, or the directory was swapped.
    }
  }

  private prepare(): string {
    assertDataDirectory(this.dataDir);
    const root = assertPrivateBlobs(this.dataDir, this.hooks);
    // Recorded before any blob hook, so a later reopen can see a swapped data directory.
    this.recall(this.dataDir);
    sweepTree(this.dataDir, root, this.hostId, this.hooks, this.idents);
    return root;
  }

  /**
   * Same walk and identity checks as prepare(), with the temp sweep on the
   * libuv threadpool. The sweep reads every prefix directory, so on a volume
   * with many prefixes the synchronous version held the event loop for the
   * whole scan and stalled the stop lane (R19-01).
   */
  private async prepareAsync(signal?: WaitSignal, deadline = Date.now() + ARTIFACT_IO_BUDGET_MS): Promise<string> {
    const work = (async (): Promise<string> => {
      await assertDataDirectoryAsync(this.dataDir, signal, deadline);
      const root = await assertPrivateBlobsAsync(this.dataDir, this.hooks, signal, deadline);
      if (stopped(signal)) throw new Aborted();
      if (Date.now() >= deadline) throw new StoreUnavailable();
      // Recorded before any blob hook, so a later reopen can see a swapped data directory.
      await sameIdentAsync(this.dataDir, this.idents);
      await sweepTreeAsync(this.dataDir, root, this.hostId, this.hooks, this.idents, signal, deadline);
      return root;
    })();
    // A host filesystem call that never answers must not pin the serialized
    // queue past the artifact deadline. The work keeps its signal so it stops
    // at the next step instead of mutating after the caller is gone (R30-04).
    return await boundedByDeadline(work, deadline, signal);
  }

  private recall(path: string): void {
    sameIdent(path, this.idents);
  }

  private recallFrom(root: string, dir: string): void {
    this.recall(root);
    if (dir !== root) this.recall(dir);
  }

  private async recallFromAsync(root: string, dir: string): Promise<void> {
    await sameIdentAsync(root, this.idents);
    if (dir !== root) await sameIdentAsync(dir, this.idents);
  }

  private hold(root: string, dir: string): void {
    this.recallFrom(root, dir);
    this.hooks?.beforeBlobMutate?.();
    this.recallFrom(root, dir);
  }

  private async openRootAsync(root: string): Promise<number> {
    await sameIdentAsync(root, this.idents);
    const info = await fsCallAsync(() => lstatAsync(root));
    if (info.isSymbolicLink() || !info.isDirectory()) throw new ArtifactCorrupt();
    const fd = await fsCallAsync(() => openAsync(root, DIR_OPEN));
    try {
      const opened = await fsCallAsync(() => fstatAsync(fd));
      if (!opened.isDirectory() || opened.isSymbolicLink()) throw new ArtifactCorrupt();
      await sameIdentAsync(root, this.idents);
    } catch (error) {
      closeSync(fd);
      throw error;
    }
    return fd;
  }

  private openRoot(root: string): number {
    this.recall(root);
    const info = fsCall(() => lstatSync(root));
    if (info.isSymbolicLink() || !info.isDirectory()) throw new ArtifactCorrupt();
    const fd = fsCall(() => openSync(root, DIR_OPEN));
    try {
      const opened = fstatSync(fd);
      if (!opened.isDirectory() || opened.isSymbolicLink()) throw new ArtifactCorrupt();
      this.recall(root);
    } catch (error) {
      closeSync(fd);
      throw error;
    }
    return fd;
  }

  private prefix(root: string, digest: string): string {
    const leaf = digest.slice(0, 2);
    const dir = join(root, leaf);
    if (!exists(dir)) {
      this.pinDirectory(root);
      // pinDirectory just recorded this directory. ensurePrivateChild reopens it
      // by path and must get that same inode back.
      ensurePrivateChild(root, leaf, this.idents, this.hooks);
    }
    this.pinDirectory(dir);
    this.inside(root, dir);
    return dir;
  }

  /**
   * Same walk and identity checks as prefix(), with the directory fsyncs on the
   * libuv threadpool. putBlob, putArtifact and reclaim all reach here before
   * their first await, which is what used to stall the stop lane.
   */
  private async prefixAsync(root: string, digest: string): Promise<string> {
    const leaf = digest.slice(0, 2);
    const dir = join(root, leaf);
    if (!(await existsAsync(dir))) {
      await this.pinDirectoryAsync(root);
      // pinDirectoryAsync just recorded this directory. ensurePrivateChild
      // reopens it by path and must get that same inode back.
      await ensurePrivateChildAsync(root, leaf, this.idents, this.hooks);
    }
    await this.pinDirectoryAsync(dir);
    await this.insideAsync(root, dir);
    return dir;
  }

  private child(dir: string, name: string): string {
    if (!SHA.test(name)) throw new InvalidEvent({ errors: [{ path: "/sha256", code: "invalid" }] });
    const file = join(dir, name);
    if (!exists(file)) return file;
    this.pinFile(file);
    this.inside(resolve(dir, ".."), file);
    return file;
  }

  /**
   * Same naming and containment checks as child(), but a leaf that is genuinely
   * not there is reported as null instead of being pinned. A read that finds
   * the leaf gone answers null, which is what absent evidence means to the
   * caller; the mutation and publish paths keep the throwing form, because
   * there the leaf must exist (C2-ART-02a, R20-04).
   */
  private async childAsync(dir: string, name: string): Promise<string> {
    if (!SHA.test(name)) throw new InvalidEvent({ errors: [{ path: "/sha256", code: "invalid" }] });
    const file = join(dir, name);
    if (!(await existsAsync(file))) return file;
    await this.pinFileAsync(file);
    await this.insideAsync(resolve(dir, ".."), file);
    return file;
  }

  private async childOrMissingAsync(dir: string, name: string): Promise<string | null> {
    if (!SHA.test(name)) throw new InvalidEvent({ errors: [{ path: "/sha256", code: "invalid" }] });
    const file = join(dir, name);
    if (!(await existsAsync(file))) return null;
    if (!(await this.pinFileOrMissingAsync(file))) return null;
    if (!(await this.insideOrMissingAsync(resolve(dir, ".."), file))) return null;
    return file;
  }

  private async pinFileAsync(path: string): Promise<void> {
    const info = await fsCallAsync(() => lstatAsync(path));
    if (info.isSymbolicLink() || !info.isFile()) throw new ArtifactCorrupt();
  }

  private async pinFileOrMissingAsync(path: string): Promise<boolean> {
    let info: NodeStat;
    try {
      info = await lstatAsync(path);
    } catch (error) {
      if (missingLeaf(error)) return false;
      throw normalizeDiskError(error);
    }
    if (info.isSymbolicLink() || !info.isFile()) throw new ArtifactCorrupt();
    return true;
  }

  private async holdAsync(root: string, dir: string): Promise<void> {
    await sameIdentAsync(root, this.idents);
    if (dir !== root) await sameIdentAsync(dir, this.idents);
    this.hooks?.beforeBlobMutate?.();
    await sameIdentAsync(root, this.idents);
    if (dir !== root) await sameIdentAsync(dir, this.idents);
  }

  /**
   * Read a leaf through the anchored helper. The helper creates a private
   * `.rd-*`, links the verified leaf into it, reopens it with O_NOFOLLOW, and
   * removes only that object. No host path is opened or unlinked (R29-01).
   */
  private async readLeafAsync(
    dir: string,
    file: string,
    deadline = Date.now() + ARTIFACT_IO_BUDGET_MS,
    signal?: WaitSignal,
  ): Promise<{ bytes: Uint8Array; dev: number; ino: number; size: number } | null> {
    const leaf = basename(file);
    const rootDir = dirname(dir);
    await this.holdAsync(rootDir, dir);
    const pinned = await pinBlobOffLoop(this.dataDir, dir, undefined, this.hooks, this.idents);
    try {
      const parent = await fsCallAsync(() => fstatAsync(pinned.parentFd));
      if (!parent.isDirectory() || parent.isSymbolicLink()) throw new StoreUnavailable();
      // The hook runs after the directory fd is pinned and before the helper
      // links the leaf. A prefix swapped here no longer matches the fd (R24-02).
      await this.hooks?.afterReadPin?.();
      const root = await fsCallAsync(() => lstatAsync(rootDir));
      if (root.isSymbolicLink() || !root.isDirectory()) throw new StoreUnavailable();
      const rdName = offloopRdFixed() ?? `.rd-${pid()}-${randomBytes(4).toString("hex")}`;
      const outcome = await anchoredRead(
        rootDir,
        root.dev,
        root.ino,
        dir,
        parent.dev,
        parent.ino,
        leaf,
        rdName,
        BLOB_READ_MAX_BYTES,
        deadline,
        this.hooks?.beforeReadSyscall,
        signal,
      );
      if (outcome === null) return null;
      return { bytes: outcome.bytes, dev: outcome.dev, ino: outcome.ino, size: outcome.size };
    } finally {
      pinned.closeFds();
    }
  }

  private async generationMatchesAsync(dir: string, sha: string, candidate: GenerationHandle): Promise<boolean> {
    const file = join(dir, sha);
    const generationFd = candidate.fd;
    const unlinked = async (): Promise<boolean> => {
      if (generationFd === undefined) return false;
      const held = await fsCallAsync(() => fstatAsync(generationFd));
      return (held as { nlink?: number }).nlink === 0;
    };
    if (await unlinked()) return false;
    let current: NodeStat;
    try {
      current = await fsCallAsync(() => lstatAsync(file));
    } catch (error) {
      if (missingLeaf(error)) return false;
      throw normalizeDiskError(error);
    }
    if (current.dev !== candidate.dev || current.ino !== candidate.ino) return false;
    this.hooks?.afterGenerationCheck?.();
    if (await unlinked()) return false;
    let finalInfo: NodeStat;
    try {
      finalInfo = await fsCallAsync(() => lstatAsync(file));
    } catch (error) {
      if (missingLeaf(error)) return false;
      throw normalizeDiskError(error);
    }
    if (finalInfo.dev !== candidate.dev || finalInfo.ino !== candidate.ino) return false;
    return !(await unlinked());
  }

  private childOrMissing(dir: string, name: string): string | null {
    if (!SHA.test(name)) throw new InvalidEvent({ errors: [{ path: "/sha256", code: "invalid" }] });
    const file = join(dir, name);
    if (!exists(file)) return null;
    if (!this.pinFileOrMissing(file)) return null;
    // A leaf that passed lstat and is gone before realpath is missing evidence.
    // The mutation path keeps the throwing inside() (C2-ART-02a, R21-05).
    if (!this.insideOrMissing(resolve(dir, ".."), file)) return null;
    return file;
  }

  private bytesOf(file: string): Uint8Array {
    this.pinFile(file);
    const dir = dirname(file);
    const root = dirname(dir);
    this.hold(root, dir);
    try {
      return this.operate(dir, undefined, false, () => {
        const expected = lstatSync(file);
        if (expected.isSymbolicLink() || !expected.isFile()) throw new ArtifactCorrupt();
        const opened = fsCall(() => openSync(file, FILE_READ));
        try {
          const info = fstatSync(opened);
          if (!info.isFile() || info.isSymbolicLink() || info.dev !== expected.dev || info.ino !== expected.ino) {
            throw new ArtifactCorrupt();
          }
          const out = new Uint8Array(info.size);
          let offset = 0;
          while (offset < out.length) {
            const count = fsCall(() => readSync(opened, out, offset, out.length - offset, offset));
            if (count <= 0) break;
            offset += count;
          }
          return out;
        } finally {
          closeSync(opened);
        }
      });
    } finally {
      this.recallFrom(root, dir);
    }
  }

  private writeExclusive(file: string, bytes: Uint8Array): void {
    const dir = dirname(file);
    const root = dirname(dir);
    this.hold(root, dir);
    try {
      this.operate(dir, undefined, true, () => {
        let opened = -1;
        try {
          opened = openSync(file, FILE_WRITE, 0o644);
          const writeAt = writeSync as unknown as (
            fd: number,
            buffer: Uint8Array,
            offset: number,
            length: number,
            position: number,
          ) => number;
          let offset = 0;
          while (offset < bytes.byteLength) {
            const n = writeAt(opened, bytes, offset, bytes.byteLength - offset, offset);
            if (!Number.isInteger(n) || n <= 0) throw new StoreUnavailable();
            offset += n;
          }
          const written = fstatSync(opened);
          if (!written.isFile() || written.size !== bytes.byteLength) throw new StoreUnavailable();
          fsyncSync(opened);
        } catch (error) {
          if (opened >= 0) {
            try {
              closeSync(opened);
            } catch {
              // The temp fd is already closed.
            }
            opened = -1;
            try {
              unlinkSync(file);
            } catch {
              // The temp leaf is already gone.
            }
          }
          if (error instanceof StoreUnavailable || error instanceof ArtifactCorrupt) throw error;
          throw new StoreUnavailable();
        } finally {
          if (opened >= 0) closeSync(opened);
        }
      });
    } finally {
      this.recallFrom(root, dir);
    }
  }

  private replace(temp: string, file: string): void {
    const dir = dirname(file);
    const root = dirname(dir);
    const tempLeaf = basename(temp);
    const finalLeaf = basename(file);
    if (!SHA.test(finalLeaf)) throw new InvalidEvent({ errors: [{ path: "/sha256", code: "invalid" }] });
    this.hold(root, dir);
    const renameBody = (): void => {
      const kind = leafKind(file);
      if (kind === "symlink") throw new ArtifactCorrupt();
      if (digestOfLeaf(temp) !== finalLeaf) {
        unlinkPath(temp);
        throw new StoreUnavailable();
      }
      fsCall(() => renameSync(temp, file));
    };
    withBlobLock(this.dataDir, root, this.idents, this.hooks, () => this.operate(dir, tempLeaf, true, renameBody));
    this.pinFile(file);
    this.recallFrom(root, dir);
  }

  private async replaceAsync(temp: string, file: string, signal: WaitSignal | undefined, yieldWhileWaiting: boolean, deadline?: number, reuseIntact = false): Promise<void> {
    const dir = dirname(file);
    const root = dirname(dir);
    const tempLeaf = basename(temp);
    const finalLeaf = basename(file);
    if (!SHA.test(finalLeaf)) throw new InvalidEvent({ errors: [{ path: "/sha256", code: "invalid" }] });
    await this.holdAsync(root, dir);
    const budget = deadline ?? Date.now() + ARTIFACT_IO_BUDGET_MS;
    const syncRenameBody = (): void => {
      const kind = leafKind(file);
      if (kind === "symlink") throw new ArtifactCorrupt();
      if (digestOfLeaf(temp) !== finalLeaf) {
        unlinkPath(temp);
        throw new StoreUnavailable();
      }
      renameSync(temp, file);
    };
    // The readback and the install stay inside the cross-process blob lock, the
    // same order they had when the readback was a synchronous read.
    const asyncRenameBody = async (): Promise<void> => {
      // A hook that watches the staged commit still has to see that commit.
      // An unobserved re-upload of an intact leaf reuses it (R24-01).
      const watchInstall = this.hooks?.afterStageMkdir !== undefined
        || this.hooks?.beforeStagedCommit !== undefined
        || this.hooks?.beforeFinalRename !== undefined
        || this.hooks?.afterPinnedCheck !== undefined
        || this.hooks?.beforePinnedSyscall !== undefined
        || this.hooks?.afterRenameBeforeAck !== undefined
        || this.hooks?.afterShortWrite !== undefined
        || this.hooks?.beforeFinalInstall !== undefined;
      // Only a caller that already has an artifact row reuses the leaf. A bare
      // republish still installs a new generation (R7, R13-04). Tamper hooks
      // still see that install.
      if (reuseIntact && !watchInstall && await this.reuseIntactAsync(dir, finalLeaf, temp, budget)) return;
      const verified = await this.verifyRenameAsync(dir, tempLeaf, finalLeaf);
      try {
        // The verified generation is held open across the install, so the bytes
        // that are renamed are the bytes that were checked (R20-03).
        await this.installVerifiedAsync(dir, tempLeaf, finalLeaf, verified, budget, signal, !reuseIntact);
      } finally {
        verified.close();
      }
    };
    if (!yieldWhileWaiting) {
      withBlobLock(this.dataDir, root, this.idents, this.hooks, () => this.operate(dir, tempLeaf, true, syncRenameBody));
    } else {
      await withBlobLockAsync(this.dataDir, root, this.idents, this.hooks, signal, asyncRenameBody, budget);
    }
    await this.pinFileAsync(file);
    await this.recallFromAsync(root, dir);
  }

  /**
   * A leaf that already hashes to its own name is the evidence other goals
   * reference. Re-uploading those bytes must not replace the inode, and the
   * temp is the only thing removed (R24-01).
   */
  private async reuseIntactAsync(dir: string, finalLeaf: string, temp: string, deadline: number): Promise<boolean> {
    const file = join(dir, finalLeaf);
    let info: NodeStat;
    try {
      info = await lstatAsync(file);
    } catch (error) {
      if (missingLeaf(error)) return false;
      throw normalizeDiskError(error);
    }
    if (info.isSymbolicLink() || !info.isFile()) return false;
    if (Date.now() >= deadline) throw new StoreUnavailable();
    const read = await this.readLeafAsync(dir, file, deadline);
    if (read === null) return false;
    if (!Number.isSafeInteger(read.size) || read.size < 0 || read.size > BLOB_READ_MAX_BYTES) return false;
    if (sha256(read.bytes) !== finalLeaf) return false;
    await this.unlinkTempAsync(dir, temp);
    return true;
  }

  private unlinkMatching(dir: string, root: string, sha: string, candidate: GenerationHandle): void {
    this.recallFrom(root, dir);
    withBlobLock(this.dataDir, root, this.idents, this.hooks, () => this.operate(dir, undefined, true, () => {
      this.unlinkGeneration(join(dir, sha), candidate);
    }));
    this.recallFrom(root, dir);
  }

  /**
   * Same generation checks as unlinkMatching, with the directory fsync on the
   * libuv threadpool. The blob lock is already held by the caller, so this only
   * re-enters the scope and never queues behind another holder.
   */
  private async unlinkMatchingAsync(dir: string, root: string, sha: string, candidate: GenerationHandle): Promise<void> {
    this.recallFrom(root, dir);
    await withBlobLockAsync(this.dataDir, root, this.idents, this.hooks, undefined, async () => {
      const matched = await this.generationMatchesAsync(dir, sha, candidate);
      if (!matched) return;
      await unlinkPinnedAsync(this.dataDir, dir, sha, candidate.dev, candidate.ino, this.hooks, this.idents);
    });
    this.recallFrom(root, dir);
  }

  /**
   * The generation checks before an unlink. The unlink itself is separate so
   * the async GC path can run it off the event loop (R22-05).
   */
  private generationMatches(file: string, candidate: GenerationHandle): boolean {
    const dev = candidate.dev;
    const ino = candidate.ino;
    const skipIfUnlinked = (): boolean => {
      if (candidate.fd === undefined) return false;
      const held = fstatSync(candidate.fd);
      const links = (held as { nlink?: number }).nlink;
      return links === 0;
    };
    if (skipIfUnlinked()) return false;
    let current: ReturnType<typeof lstatSync>;
    try {
      current = lstatSync(file);
    } catch (error) {
      if (missingLeaf(error)) return false;
      throw normalizeDiskError(error);
    }
    if (current.dev !== dev || current.ino !== ino) return false;
    this.hooks?.afterGenerationCheck?.();
    if (skipIfUnlinked()) return false;
    let final: ReturnType<typeof lstatSync>;
    try {
      final = lstatSync(file);
    } catch (error) {
      if (missingLeaf(error)) return false;
      throw normalizeDiskError(error);
    }
    if (final.dev !== dev || final.ino !== ino) return false;
    return !skipIfUnlinked();
  }

  /**
   * The unlink itself, under the per-sha lock and against the pinned directory.
   * A recheck that finds a different generation, or a link count of zero, skips
   * the unlink (R12-03, R13-04).
   */
  private unlinkGeneration(file: string, candidate: GenerationHandle): void {
    if (!this.generationMatches(file, candidate)) return;
    unlinkPath(file);
  }

  /** Open, rename, and unlink run against the pinned directory, never a looked-up path. */
  private operate<T>(dir: string, tempLeaf: string | undefined, sync: boolean, fn: () => T): T {
    return pinBlob(this.dataDir, dir, tempLeaf, sync, this.hooks, this.idents, fn);
  }

  /**
   * Same pinned-directory discipline as operate(), with the directory fsync on
   * the libuv threadpool. `fn` runs against absolute names matched to the
   * pinned fds; the host cwd never moves.
   */
  private operateAsync<T>(dir: string, tempLeaf: string | undefined, fn: () => T): Promise<T> {
    return pinBlobAsync(this.dataDir, dir, tempLeaf, this.hooks, this.idents, fn);
  }

  private async removeLegacyTempAsync(dir: string, digest: string): Promise<void> {
    const legacy = `${digest}.tmp`;
    const full = join(dir, legacy);
    if (!(await existsAsync(full))) return;
    await this.pinFileAsync(full);
    const root = dirname(dir);
    await this.recallFromAsync(root, dir);
    try {
      const info = await fsCallAsync(() => lstatAsync(full));
      await unlinkPinnedAsync(this.dataDir, dir, legacy, info.dev, info.ino, this.hooks, this.idents);
    } catch {
      // Already gone, or the directory was swapped.
    }
    await this.recallFromAsync(root, dir);
  }

  private removeLegacyTemp(dir: string, digest: string): void {
    const legacy = `${digest}.tmp`;
    const full = join(dir, legacy);
    if (!exists(full)) return;
    this.pinFile(full);
    const root = dirname(dir);
    this.recallFrom(root, dir);
    try {
      this.operate(dir, undefined, true, () => {
        unlinkPath(full);
      });
    } catch {
      // Already gone, or the directory was swapped.
    }
    this.recallFrom(root, dir);
  }

  private pinDirectory(path: string): void {
    this.recall(path);
    const info = fsCall(() => lstatSync(path));
    if (info.isSymbolicLink() || !info.isDirectory()) throw new ArtifactCorrupt();
    const fd = fsCall(() => openSync(path, DIR_OPEN));
    try {
      const opened = fstatSync(fd);
      if (!opened.isDirectory() || opened.isSymbolicLink()) throw new ArtifactCorrupt();
      fsyncSync(fd);
      this.recall(path);
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Same identity checks and fsync as pinDirectory, with the fsync on the
   * libuv threadpool. Every prefix directory walk on the upload, artifact and
   * reclaim paths goes through here.
   */
  private async pinDirectoryAsync(path: string, deadline = Date.now() + ARTIFACT_IO_BUDGET_MS): Promise<void> {
    await sameIdentAsync(path, this.idents);
    const info = await fsCallAsync(() => lstatAsync(path));
    if (info.isSymbolicLink() || !info.isDirectory()) throw new ArtifactCorrupt();
    const fd = await fsCallAsync(() => openAsync(path, DIR_OPEN));
    try {
      const opened = await fsCallAsync(() => fstatAsync(fd));
      if (!opened.isDirectory() || opened.isSymbolicLink()) throw new ArtifactCorrupt();
      await withDeadline(fsCallAsync(() => fsyncFd(fd)), deadline);
      await sameIdentAsync(path, this.idents);
    } finally {
      closeSync(fd);
    }
  }

  private pinFile(path: string): void {
    const info = fsCall(() => lstatSync(path));
    if (info.isSymbolicLink() || !info.isFile()) throw new ArtifactCorrupt();
  }

  /**
   * Same identity check as pinFile, but a leaf that is genuinely not there is
   * reported as absent instead of raised as a store failure. The read path
   * runs an exists precheck before this, and a leaf that vanishes in that
   * window is missing evidence, not corruption (C2-ART-02a, R20-04).
   */
  private pinFileOrMissing(path: string): boolean {
    let info: ReturnType<typeof lstatSync>;
    try {
      info = lstatSync(path);
    } catch (error) {
      if (missingLeaf(error)) return false;
      throw normalizeDiskError(error);
    }
    if (info.isSymbolicLink() || !info.isFile()) throw new ArtifactCorrupt();
    return true;
  }

  private inside(root: string, path: string): void {
    // The resolution can fail on a volume that is mid-mount or whose ancestor
    // disappeared, and the raw error names the host path, so it is normalized
    // at the boundary like every other syscall here (C2-PORT-02, R20-04).
    const from = fsCall(() => realpathSync(root));
    const to = fsCall(() => realpathSync(path));
    const rel = relative(from, to);
    if (rel.startsWith("..") || rel === "") throw new ArtifactCorrupt();
  }

  /**
   * Same containment check as inside(), but a target that disappeared before
   * realpath is absent evidence rather than a store failure (C2-ART-02a, R21-05).
   * Any other filesystem failure is still normalized, and a path that resolves
   * outside the root is still corruption.
   */
  private insideOrMissing(root: string, path: string): boolean {
    const from = fsCall(() => realpathSync(root));
    let to: string;
    try {
      to = realpathSync(path);
    } catch (error) {
      if (missingLeaf(error)) return false;
      throw normalizeDiskError(error);
    }
    const rel = relative(from, to);
    if (rel.startsWith("..") || rel === "") throw new ArtifactCorrupt();
    return true;
  }

  /** Async realpath containment for stop-lane paths (R25-05). */
  private async insideAsync(root: string, path: string): Promise<void> {
    const from = await fsCallAsync(() => realpathAsync(root));
    const to = await fsCallAsync(() => realpathAsync(path));
    const rel = relative(from, to);
    if (rel.startsWith("..") || rel === "") throw new ArtifactCorrupt();
  }

  private async insideOrMissingAsync(root: string, path: string): Promise<boolean> {
    const from = await fsCallAsync(() => realpathAsync(root));
    let to: string;
    try {
      to = await realpathAsync(path);
    } catch (error) {
      if (missingLeaf(error)) return false;
      throw normalizeDiskError(error);
    }
    const rel = relative(from, to);
    if (rel.startsWith("..") || rel === "") throw new ArtifactCorrupt();
    return true;
  }
}

export function sweepBlobTemps(dataDir: string, hostId: string): void {
  // Absolute before any use: sweepTree changes the working directory.
  const dir = resolve(dataDir);
  const root = join(dir, "blobs");
  if (!exists(root)) return;
  let info: ReturnType<typeof lstatSync>;
  try {
    info = fsCall(() => lstatSync(root));
  } catch {
    return;
  }
  if (info.isSymbolicLink() || !info.isDirectory()) return;
  const known = new Map<string, DirIdent>();
  sweepTree(dir, root, safeHost(hostId), undefined, known);
}

export function assertPrivateBlobs(dataDir: string, hooks?: DiskHooks): string {
  // Absolute before any use: ensurePrivateChild changes the working directory.
  const dataPath = resolve(dataDir);
  assertDataDirectory(dataPath);
  const root = join(dataPath, "blobs");
  assertTrustedAncestors(root);
  const known = new Map<string, DirIdent>();
  if (!exists(dataPath)) {
    sameIdent(dirname(dataPath), known);
    ensurePrivateChild(dirname(dataPath), basename(dataPath), known, hooks);
  }
  if (!exists(root)) {
    sameIdent(dataPath, known);
    ensurePrivateChild(dataPath, "blobs", known, hooks);
  }
  const info = fsCall(() => lstatSync(root));
  if (info.isSymbolicLink() || !info.isDirectory()) throw new ArtifactCorrupt();
  const mode = info.mode & 0o777;
  if ((mode & 0o077) !== 0) throw new MigrationRefused("blobs directory permissions too wide");
  const uid = userId();
  const owner = (info as { uid?: number }).uid;
  if (uid !== undefined && owner !== undefined && owner !== uid) {
    throw new MigrationRefused("blobs directory owner mismatch");
  }
  return root;
}

/**
 * Same checks as assertPrivateBlobs, with the two directory creations and their
 * fsyncs on the libuv threadpool. A first upload into an empty data directory
 * used to create `blobs` and the prefix with synchronous fsyncs on the event
 * loop, stalling the stop lane (R19-01).
 */
export async function assertPrivateBlobsAsync(dataDir: string, hooks?: DiskHooks, signal?: WaitSignal, deadline = Date.now() + ARTIFACT_IO_BUDGET_MS): Promise<string> {
  // Absolute before any use: ensurePrivateChildAsync names absolute paths.
  const dataPath = resolve(dataDir);
  await assertDataDirectoryAsync(dataPath, signal, deadline);
  const root = join(dataPath, "blobs");
  await assertTrustedAncestorsAsync(root, signal, deadline);
  const known = new Map<string, DirIdent>();
  if (!(await existsAsync(dataPath))) {
    if (stopped(signal)) throw new Aborted();
    if (Date.now() >= deadline) throw new StoreUnavailable();
    await sameIdentAsync(dirname(dataPath), known);
    await ensurePrivateChildAsync(dirname(dataPath), basename(dataPath), known, hooks);
  }
  if (!(await existsAsync(root))) {
    if (stopped(signal)) throw new Aborted();
    if (Date.now() >= deadline) throw new StoreUnavailable();
    await sameIdentAsync(dataPath, known);
    await ensurePrivateChildAsync(dataPath, "blobs", known, hooks);
  }
  const info = await fsCallAsync(() => lstatAsync(root));
  if (info.isSymbolicLink() || !info.isDirectory()) throw new ArtifactCorrupt();
  const mode = info.mode & 0o777;
  if ((mode & 0o077) !== 0) throw new MigrationRefused("blobs directory permissions too wide");
  const uid = userId();
  const owner = (info as { uid?: number }).uid;
  if (uid !== undefined && owner !== undefined && owner !== uid) {
    throw new MigrationRefused("blobs directory owner mismatch");
  }
  return root;
}

/**
 * Create `leaf` inside `parentPath`, or tighten an existing one to 0700.
 * `known` holds the identity the caller recorded when it vetted the parent. The
 * reopen below is by path, so the fd it returns is compared with that identity
 * before anything is created or chmodded.
 */
function ensurePrivateChild(
  parentPath: string,
  leaf: string,
  known: ReadonlyMap<string, DirIdent>,
  hooks: DiskHooks | undefined,
): void {
  assertOneSegment(leaf);
  hooks?.beforeCreateChildOpen?.();
  const parentFd = fsCall(() => openSync(parentPath, DIR_OPEN));
  const childPath = join(parentPath, leaf);
  try {
    const parentStat = fstatSync(parentFd);
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) throw new ArtifactCorrupt();
    matchRecorded(parentStat, parentStat, known.get(resolve(parentPath)));
    const named = fsCall(() => lstatSync(parentPath));
    if (named.isSymbolicLink() || !named.isDirectory()) throw new ArtifactCorrupt();
    if (named.dev !== parentStat.dev || named.ino !== parentStat.ino) throw new StoreUnavailable();
    // No host cwd move: creation and the child open are absolute, and the
    // child fd is matched to the named entry after the mkdir (R28-01).
    let created = false;
    try {
      mkdirSync(childPath, { mode: 0o700 });
      created = true;
    } catch (error) {
      if ((error as { code?: string }).code !== "EEXIST") throw normalizeDiskError(error);
    }
    // The mkdir hook can swap the parent after the real mkdir. Re-check the
    // named parent inode before opening the child by path, so a symlinked
    // replacement cannot be chmodded (R7/R28-01).
    const parentAfter = fsCall(() => lstatSync(parentPath));
    if (parentAfter.isSymbolicLink() || !parentAfter.isDirectory() || parentAfter.dev !== parentStat.dev || parentAfter.ino !== parentStat.ino) {
      throw new StoreUnavailable();
    }
    let childFd: number;
    try {
      childFd = fsCall(() => openSync(childPath, DIR_OPEN));
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "ELOOP" || code === "ENOTDIR") throw new ArtifactCorrupt();
      throw error;
    }
    try {
      const child = fstatSync(childFd);
      if (!child.isDirectory() || child.isSymbolicLink()) throw new ArtifactCorrupt();
      const childNamed = fsCall(() => lstatSync(childPath));
      if (childNamed.isSymbolicLink() || !childNamed.isDirectory() || childNamed.dev !== child.dev || childNamed.ino !== child.ino) {
        throw new StoreUnavailable();
      }
      const uid = userId();
      const owner = (child as { uid?: number }).uid;
      if (uid !== undefined && owner !== undefined && owner !== uid) throw new StoreUnavailable();
      fchmodOwned(childFd, 0o700);
      fsCall(() => fsyncSync(childFd));
      if (created) fsCall(() => fsyncSync(parentFd));
    } finally {
      closeSync(childFd);
    }
  } finally {
    closeSync(parentFd);
  }
}

/**
 * Same creation and identity checks as ensurePrivateChild, with the mkdir and
 * both directory fsyncs on the libuv threadpool. The cwd is restored before the
 * first await, exactly as pinBlobAsync does, so a concurrent pin can never
 * resolve a relative name against this directory.
 */
async function ensurePrivateChildAsync(
  parentPath: string,
  leaf: string,
  known: ReadonlyMap<string, DirIdent>,
  hooks: DiskHooks | undefined,
): Promise<void> {
  assertOneSegment(leaf);
  hooks?.beforeCreateChildOpen?.();
  const parentFd = await fsCallAsync(() => openAsync(parentPath, DIR_OPEN));
  try {
    const parentStat = await fsCallAsync(() => fstatAsync(parentFd));
    if (!parentStat.isDirectory() || parentStat.isSymbolicLink()) throw new ArtifactCorrupt();
    matchRecorded(parentStat, parentStat, known.get(resolve(parentPath)));
    const named = await fsCallAsync(() => lstatAsync(parentPath));
    if (named.isSymbolicLink() || !named.isDirectory()) throw new ArtifactCorrupt();
    if (named.dev !== parentStat.dev || named.ino !== parentStat.ino) throw new StoreUnavailable();
    // Do not chdir the host across an await (R25-02). Creation is bound to the
    // verified parent inode inside the helper.
    hooks?.beforeChildMkdir?.();
    const made = await anchoredMkdir(parentPath, parentStat.dev, parentStat.ino, leaf, 0o700);
    if (made.corrupt) throw new ArtifactCorrupt();
    if (!made.ok) throw new StoreUnavailable();
  } finally {
    closeSync(parentFd);
  }
}

function fchmodOwned(fd: number, mode: number): void {
  const fn = (nodeFs as { fchmodSync?: (fd: number, mode: number) => void }).fchmodSync;
  if (fn === undefined) throw new StoreUnavailable();
  fn(fd, mode);
}

/**
 * Binds the install to the generation the readback verified. The directory entry
 * must still name the inode this descriptor holds: a concurrent writer that
 * replaced the temp leaf in the window between the digest read and the rename
 * owns a different inode, and committing it would publish bytes nobody checked
 * while the prior readable blob is overwritten (C2-ART-01, C2-ART-03, R19-04).
 */
function assertSameEntry(tempLeaf: string, verified: VerifiedGeneration): void {
  let current: ReturnType<typeof lstatSync>;
  try {
    current = lstatSync(tempLeaf);
  } catch (error) {
    if (missingLeaf(error)) throw new StoreUnavailable();
    throw normalizeDiskError(error);
  }
  if (!current.isFile() || current.isSymbolicLink()) throw new StoreUnavailable();
  if (current.dev !== verified.dev || current.ino !== verified.ino) throw new StoreUnavailable();
}

async function assertSameEntryAsync(tempLeaf: string, verified: VerifiedGeneration): Promise<void> {
  let current: NodeStat;
  try {
    current = await lstatAsync(tempLeaf);
  } catch (error) {
    if (missingLeaf(error)) throw new StoreUnavailable();
    throw normalizeDiskError(error);
  }
  if (!current.isFile() || current.isSymbolicLink()) throw new StoreUnavailable();
  if (current.dev !== verified.dev || current.ino !== verified.ino) throw new StoreUnavailable();
}

/**
 * Re-reads the held generation and requires it to still hash to the name it is
 * about to be installed under. The descriptor survived the readback, so this is
 * the only statement that can see a rewrite of the same inode: a writer that
 * mutated the temp leaf's content after the readback is caught here, before the
 * rename can overwrite a readable blob (C2-ART-03, R20-03).
 */
async function assertVerifiedBytesAsync(verified: VerifiedGeneration): Promise<Uint8Array> {
  if (!Number.isSafeInteger(verified.size) || verified.size < 0 || verified.size > BLOB_READ_MAX_BYTES) {
    throw new StoreUnavailable();
  }
  const out = new Uint8Array(verified.size);
  let offset = 0;
  while (offset < out.length) {
    const count = await fsCallAsync(() => readInto(verified.fd, out, offset, out.length - offset, offset));
    if (!Number.isInteger(count) || count <= 0) throw new StoreUnavailable();
    offset += count;
  }
  if (offset !== verified.size) throw new StoreUnavailable();
  if (sha256(out) !== verified.sha256) throw new StoreUnavailable();
  return out;
}

function leafKind(name: string): "missing" | "symlink" | "file" | "other" {
  try {
    const info = lstatSync(name);
    if (info.isSymbolicLink()) return "symlink";
    if (info.isFile()) return "file";
    return "other";
  } catch (error) {
    if (missingLeaf(error)) return "missing";
    throw normalizeDiskError(error);
  }
}

async function leafKindAsync(name: string): Promise<"missing" | "symlink" | "file" | "other"> {
  try {
    const info = await lstatAsync(name);
    if (info.isSymbolicLink()) return "symlink";
    if (info.isFile()) return "file";
    return "other";
  } catch (error) {
    if (missingLeaf(error)) return "missing";
    throw normalizeDiskError(error);
  }
}

function digestOfLeaf(name: string): string | undefined {
  assertOneSegment(basename(name));
  let opened: number;
  try {
    opened = openSync(name, FILE_READ);
  } catch (error) {
    if (missingLeaf(error)) return undefined;
    throw normalizeDiskError(error);
  }
  try {
    const info = fsCall(() => fstatSync(opened));
    if (!info.isFile() || info.isSymbolicLink()) return undefined;
    const out = new Uint8Array(info.size);
    let offset = 0;
    while (offset < out.length) {
      const count = readSync(opened, out, offset, out.length - offset, offset);
      if (count <= 0) return undefined;
      offset += count;
    }
    if (offset !== info.size) return undefined;
    return sha256(out);
  } finally {
    closeSync(opened);
  }
}

function assertDataDirectory(dataDir: string): void {
  const path = resolve(dataDir);
  assertTrustedAncestors(path);
  if (!exists(path)) return;
  const info = fsCall(() => lstatSync(path));
  if (info.isSymbolicLink()) throw new ArtifactCorrupt();
}

async function assertDataDirectoryAsync(dataDir: string, signal?: WaitSignal, deadline = Date.now() + ARTIFACT_IO_BUDGET_MS): Promise<void> {
  const path = resolve(dataDir);
  await assertTrustedAncestorsAsync(path, signal, deadline);
  if (!(await existsAsync(path))) return;
  const info = await fsCallAsync(() => lstatAsync(path));
  if (info.isSymbolicLink()) throw new ArtifactCorrupt();
}

const SYSTEM_ROOTS = new Set(["/", "/private", "/var", "/tmp", "/private/var", "/private/tmp"]);

function assertTrustedAncestors(path: string): void {
  const stop = resolve(tmpdir());
  let current = resolve(path);
  // macOS substitutes /var and /tmp with symlinks. A host whose tmpdir is
  // /tmp must still accept a data directory under /var/folders, and must
  // still reject a symlink inside that data directory.
  while (current !== stop && !SYSTEM_ROOTS.has(current)) {
    const parent = dirname(current);
    if (parent === current) break;
    if (exists(current)) {
      // The exists() lstat above already succeeded. This second look is its own
      // syscall, and a raw failure here would name the host path (R21-05).
      const info = fsCall(() => lstatSync(current));
      if (info.isSymbolicLink()) throw new ArtifactCorrupt();
    }
    current = parent;
  }
}

async function assertTrustedAncestorsAsync(path: string, signal?: WaitSignal, deadline = Date.now() + ARTIFACT_IO_BUDGET_MS): Promise<void> {
  const stop = resolve(tmpdir());
  let current = resolve(path);
  while (current !== stop && !SYSTEM_ROOTS.has(current)) {
    if (stopped(signal)) throw new Aborted();
    if (Date.now() >= deadline) throw new StoreUnavailable();
    const parent = dirname(current);
    if (parent === current) break;
    if (await existsAsync(current)) {
      const info = await fsCallAsync(() => lstatAsync(current));
      if (info.isSymbolicLink()) throw new ArtifactCorrupt();
    }
    current = parent;
  }
}

function sweepTree(
  dataDir: string,
  root: string,
  hostId: string,
  hooks: DiskHooks | undefined,
  idents: Map<string, DirIdent>,
): void {
  sameIdent(root, idents);
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  for (const name of names) {
    const path = join(root, name);
    let info: ReturnType<typeof lstatSync>;
    try {
      info = fsCall(() => lstatSync(path));
    } catch {
      continue;
    }
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      if (name.startsWith(".pub-") || name.startsWith(".rd-")) {
        const aged = (info as { mtimeMs?: number }).mtimeMs;
        if (typeof aged === "number" && Date.now() - aged >= STALE_STAGE_MS) {
          try { rmSync(path, { recursive: true, force: true }); } catch { /* in use or gone */ }
        }
        continue;
      }
      sweepTree(dataDir, path, hostId, hooks, idents);
      // An emptied orphan staging dir is reclaimed too (R27-01).
      if (name.startsWith(".stg-")) {
        const aged = (info as { mtimeMs?: number }).mtimeMs;
        if (typeof aged === "number" && Date.now() - aged >= STALE_STAGE_MS) {
          try { rmSync(path, { recursive: true, force: true }); } catch { /* in use or gone */ }
        }
      }
      continue;
    }
    const stamped = (info as { mtimeMs?: number }).mtimeMs;
    const mtimeMs = typeof stamped === "number" ? stamped : Date.now();
    if (!ownedDeadTemp(name, hostId, mtimeMs) && !orphanStageLeaf(name, mtimeMs)) continue;
    sameIdent(root, idents);
    try {
      pinBlob(dataDir, root, undefined, true, hooks, idents, () => {
        unlinkPath(join(root, name));
      });
    } catch (error) {
      if (error instanceof StoreUnavailable) throw error;
      if (error instanceof ArtifactCorrupt) throw error;
      if (error instanceof MigrationRefused) throw error;
    }
    sameIdent(root, idents);
  }
  sameIdent(root, idents);
}

/**
 * Same sweep as sweepTree, with the directory listing and the per-entry lstat on
 * the libuv threadpool. The sweep runs on every disk entry point, so on a volume
 * with many prefixes the synchronous version held the event loop for the whole
 * walk and stalled the stop lane (R19-01).
 */
async function sweepTreeAsync(
  dataDir: string,
  root: string,
  hostId: string,
  hooks: DiskHooks | undefined,
  idents: Map<string, DirIdent>,
  signal?: WaitSignal,
  deadline = Date.now() + ARTIFACT_IO_BUDGET_MS,
): Promise<void> {
  if (stopped(signal)) throw new Aborted();
  await sameIdentAsync(root, idents);
  let names: string[];
  try {
    names = await readdirAsync(root);
  } catch {
    return;
  }
  const rootInfo = await fsCallAsync(() => lstatAsync(root));
  if (rootInfo.isSymbolicLink() || !rootInfo.isDirectory()) return;
  // A sweep may use only part of the request budget. It is best effort: running
  // out of time leaves the rest for the next call instead of blocking the
  // serialized artifact queue (R30-04).
  const sweepDeadline = Math.min(deadline, Date.now() + Math.max(25, Math.floor((deadline - Date.now()) / 4)));
  const cutoff = Date.now() - STALE_STAGE_MS;
  for (const name of names) {
    if (stopped(signal)) throw new Aborted();
    if (Date.now() >= sweepDeadline) return;
    const path = join(root, name);
    let info: NodeStat;
    try {
      info = await lstatAsync(path);
    } catch {
      continue;
    }
    if (info.isSymbolicLink()) continue;
    if (info.isDirectory()) {
      if (name.startsWith(".pub-") || name.startsWith(".rd-")) {
        const aged = info.mtimeMs;
        if (typeof aged === "number" && Date.now() - aged >= STALE_STAGE_MS) {
          // The recursive remove runs in an anchored child, off this loop, so
          // a slow volume cannot hold the stop lane (R29-02).
          await anchoredRemoveTree(root, rootInfo.dev, rootInfo.ino, relative(root, path), cutoff, sweepDeadline, signal)
            .catch(() => false);
        }
        continue;
      }
      await sweepTreeAsync(dataDir, path, hostId, hooks, idents, signal, sweepDeadline);
      if (name.startsWith(".stg-")) {
        const aged = info.mtimeMs;
        if (typeof aged === "number" && Date.now() - aged >= STALE_STAGE_MS) {
          await anchoredRemoveTree(root, rootInfo.dev, rootInfo.ino, relative(root, path), cutoff, sweepDeadline, signal)
            .catch(() => false);
        }
      }
      continue;
    }
    const stamped = info.mtimeMs;
    const mtimeMs = typeof stamped === "number" ? stamped : Date.now();
    if (!ownedDeadTemp(name, hostId, mtimeMs) && !orphanStageLeaf(name, mtimeMs)) continue;
    await sameIdentAsync(root, idents);
    try {
      // The unlink runs in a child, off the event loop, so a slow volume cannot
      // stall the stop lane mid-sweep (R20-01, R21-01).
      await unlinkPinnedAsync(dataDir, root, name, info.dev, info.ino, hooks, idents);
    } catch (error) {
      if (error instanceof StoreUnavailable) throw error;
      if (error instanceof ArtifactCorrupt) throw error;
      if (error instanceof MigrationRefused) throw error;
    }
    await sameIdentAsync(root, idents);
  }
  await sameIdentAsync(root, idents);
}

interface PinnedDir {
  readonly parentFd: number;
  restoreCwd(): void;
  closeFds(): void;
}

/**
 * Pin the directory walk without running the caller's syscall. Every segment
 * fd stays open and is matched to its named entry, so a caller can bind the
 * leaf syscall to the captured inode without moving the host cwd. `closeFds`
 * releases the pins; `restoreCwd` is a compatibility no-op.
 */
function pinBlobDir(
  dataDir: string,
  dir: string,
  tempLeaf: string | undefined,
  hooks: DiskHooks | undefined,
  idents: ReadonlyMap<string, DirIdent>,
  _bindCwd = true,
): PinnedDir {
  // Retained signature for the synchronous callers. No host cwd is bound: the
  // walk opens every segment by absolute path and matches it to the parent fd,
  // so a warm publish can run beside another data root without moving the host
  // (R21-04, R28-01).
  return pinBlobDirAbsolute(dataDir, dir, tempLeaf, hooks, idents);
}

/**
 * Same checks as pinBlobDir, without moving the host cwd. Segment opens use the
 * absolute path and are matched to the parent fd, so a warm publish can run
 * beside another data root without moving the host cwd (R21-04).
 */
function pinBlobDirAbsolute(
  dataDir: string,
  dir: string,
  tempLeaf: string | undefined,
  hooks: DiskHooks | undefined,
  idents: ReadonlyMap<string, DirIdent>,
): PinnedDir {
  if (tempLeaf !== undefined) assertOneSegment(tempLeaf);
  const segments = directorySegments(dataDir, dir);
  const fds: number[] = [];
  let fdsClosed = false;
  const restoreCwd = (): void => {
    // This pin never calls chdir, so there is nothing to put back.
  };
  const closeFds = (): void => {
    if (fdsClosed) return;
    fdsClosed = true;
    for (let index = fds.length - 1; index >= 0; index -= 1) {
      const fd = fds[index];
      if (fd === undefined) continue;
      try {
        closeSync(fd);
      } catch {
        // Already closed.
      }
    }
  };
  try {
    hooks?.beforeBlobOpen?.();
    const dataFd = openMatchedDir(dataDir, idents);
    fds.push(dataFd);
    let parentFd = dataFd;
    let current = resolve(dataDir);
    for (const segment of segments) {
      current = resolve(current, segment);
      const opened = openSegmentAbsolute(segment, parentFd, segment === "blobs", current, idents);
      fds.push(opened);
      parentFd = opened;
    }
    const above = fds.length >= 2 ? fds[fds.length - 2] ?? dataFd : dataFd;
    hooks?.beforeBlobSyscall?.();
    guardPinAbsolute(parentFd, above, dir, tempLeaf, idents, dataFd, dataDir);
    hooks?.afterBlobAnchorCheck?.();
    guardPinAbsolute(parentFd, above, dir, tempLeaf, idents, dataFd, dataDir);
    return { parentFd, restoreCwd, closeFds };
  } catch (error) {
    closeFds();
    throw error;
  }
}

function openSegmentAbsolute(
  name: string,
  parentFd: number,
  blobsRoot: boolean,
  currentPath: string,
  idents: ReadonlyMap<string, DirIdent>,
): number {
  assertOneSegment(name);
  const info = fsCall(() => lstatSync(currentPath));
  if (info.isSymbolicLink() || !info.isDirectory()) throw new ArtifactCorrupt();
  const mode = info.mode & 0o777;
  const uid = userId();
  const owner = (info as { uid?: number }).uid;
  if (uid !== undefined && owner !== undefined && owner !== uid) {
    if (blobsRoot) throw new MigrationRefused("blobs directory owner mismatch");
    throw new StoreUnavailable();
  }
  if (blobsRoot) {
    if ((mode & 0o077) !== 0) throw new MigrationRefused("blobs directory permissions too wide");
  } else if ((mode & 0o022) !== 0) {
    throw new StoreUnavailable();
  }
  const fd = fsCall(() => openSync(currentPath, DIR_OPEN));
  try {
    const opened = fstatSync(fd);
    if (!opened.isDirectory() || opened.dev !== info.dev || opened.ino !== info.ino) throw new StoreUnavailable();
    let named: ReturnType<typeof lstatSync>;
    const parentPath = resolve(currentPath, "..");
    let parentNamed: ReturnType<typeof lstatSync>;
    try {
      named = fsCall(() => lstatSync(currentPath));
      parentNamed = fsCall(() => lstatSync(parentPath));
    } catch {
      throw new StoreUnavailable();
    }
    if (named.isSymbolicLink() || !named.isDirectory()) throw new StoreUnavailable();
    if (named.dev !== opened.dev || named.ino !== opened.ino) throw new StoreUnavailable();
    const parent = fstatSync(parentFd);
    if (parentNamed.isSymbolicLink() || !parentNamed.isDirectory()) throw new StoreUnavailable();
    if (parentNamed.dev !== parent.dev || parentNamed.ino !== parent.ino) throw new StoreUnavailable();
    const recorded = idents.get(resolve(currentPath));
    matchRecorded(opened, info, recorded);
    matchRecorded(opened, named, recorded);
    matchRecorded(parent, parentNamed, idents.get(parentPath));
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function guardPinAbsolute(
  prefixFd: number,
  parentFd: number,
  anchorPath: string,
  tempLeaf: string | undefined,
  idents: ReadonlyMap<string, DirIdent>,
  dataFd: number,
  dataDir: string,
): void {
  try {
    const opened = fstatSync(prefixFd);
    const parent = fstatSync(parentFd);
    const dataOpened = fstatSync(dataFd);
    const parentPath = resolve(anchorPath, "..");
    let named: ReturnType<typeof lstatSync>;
    let parentNamed: ReturnType<typeof lstatSync>;
    let dataNamed: ReturnType<typeof lstatSync>;
    try {
      named = fsCall(() => lstatSync(anchorPath));
      parentNamed = fsCall(() => lstatSync(parentPath));
      dataNamed = fsCall(() => lstatSync(dataDir));
    } catch {
      throw new StoreUnavailable();
    }
    if (opened.isSymbolicLink() || !opened.isDirectory()) throw new StoreUnavailable();
    if (named.isSymbolicLink() || !named.isDirectory()) throw new StoreUnavailable();
    if (named.dev !== opened.dev || named.ino !== opened.ino) throw new StoreUnavailable();
    if (parentNamed.isSymbolicLink() || !parentNamed.isDirectory()) throw new StoreUnavailable();
    if (parentNamed.dev !== parent.dev || parentNamed.ino !== parent.ino) throw new StoreUnavailable();
    if (dataNamed.isSymbolicLink() || !dataNamed.isDirectory()) throw new StoreUnavailable();
    if (dataNamed.dev !== dataOpened.dev || dataNamed.ino !== dataOpened.ino) throw new StoreUnavailable();
    matchRecorded(opened, named, idents.get(resolve(anchorPath)));
    matchRecorded(parent, parentNamed, idents.get(parentPath));
    matchRecorded(dataOpened, dataNamed, idents.get(resolve(dataDir)));
  } catch (error) {
    cleanupTempAt(anchorPath, tempLeaf, prefixFd);
    throw error;
  }
}

/**
 * Unlink a temp leaf only while this process is still inside the pinned inode.
 * A path that no longer names that inode is left untouched: re-walking
 * join(dir, leaf) would delete the leaf in whatever directory replaced it (R22-01).
 */
function cleanupTempAt(dir: string, tempLeaf: string | undefined, pinnedFd: number): void {
  if (tempLeaf === undefined || !tempLeaf.startsWith(".tmp-")) return;
  try {
    const named = lstatSync(dir);
    const opened = fstatSync(pinnedFd);
    if (named.isSymbolicLink() || !named.isDirectory() || named.dev !== opened.dev || named.ino !== opened.ino) return;
    let leafInfo: ReturnType<typeof lstatSync>;
    try {
      leafInfo = lstatSync(join(dir, tempLeaf));
    } catch {
      return;
    }
    if (leafInfo.isSymbolicLink()) return;
    void anchoredUnlink(dir, opened.dev, opened.ino, tempLeaf, leafInfo.dev, leafInfo.ino).catch(() => undefined);
  } catch {
    // The staged name is already gone, or the directory was swapped. Do not follow it.
  }
}

async function openMatchedDirAsync(path: string, idents: ReadonlyMap<string, DirIdent>): Promise<number> {
  let fd: number;
  try {
    fd = await openAsync(path, DIR_OPEN);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ELOOP" || code === "ENOTDIR") throw new ArtifactCorrupt();
    throw normalizeDiskError(error);
  }
  try {
    const opened = await fsCallAsync(() => fstatAsync(fd));
    if (!opened.isDirectory()) throw new ArtifactCorrupt();
    const named = await fsCallAsync(() => lstatAsync(path));
    if (named.isSymbolicLink() || !named.isDirectory()) throw new ArtifactCorrupt();
    if (named.dev !== opened.dev || named.ino !== opened.ino) throw new StoreUnavailable();
    matchRecorded(opened, named, idents.get(resolve(path)));
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

async function openSegmentOffLoop(
  name: string,
  parentFd: number,
  blobsRoot: boolean,
  currentPath: string,
  idents: ReadonlyMap<string, DirIdent>,
): Promise<number> {
  assertOneSegment(name);
  const info = await fsCallAsync(() => lstatAsync(currentPath));
  if (info.isSymbolicLink() || !info.isDirectory()) throw new ArtifactCorrupt();
  const mode = info.mode & 0o777;
  const uid = userId();
  const owner = info.uid;
  if (uid !== undefined && owner !== undefined && owner !== uid) {
    if (blobsRoot) throw new MigrationRefused("blobs directory owner mismatch");
    throw new StoreUnavailable();
  }
  if (blobsRoot) {
    if ((mode & 0o077) !== 0) throw new MigrationRefused("blobs directory permissions too wide");
  } else if ((mode & 0o022) !== 0) {
    throw new StoreUnavailable();
  }
  const fd = await fsCallAsync(() => openAsync(currentPath, DIR_OPEN));
  try {
    const opened = await fsCallAsync(() => fstatAsync(fd));
    if (!opened.isDirectory() || opened.dev !== info.dev || opened.ino !== info.ino) throw new StoreUnavailable();
    const named = await fsCallAsync(() => lstatAsync(currentPath));
    const parentPath = resolve(currentPath, "..");
    const parentNamed = await fsCallAsync(() => lstatAsync(parentPath));
    if (named.isSymbolicLink() || !named.isDirectory()) throw new StoreUnavailable();
    if (named.dev !== opened.dev || named.ino !== opened.ino) throw new StoreUnavailable();
    const parent = await fsCallAsync(() => fstatAsync(parentFd));
    if (parentNamed.isSymbolicLink() || !parentNamed.isDirectory()) throw new StoreUnavailable();
    if (parentNamed.dev !== parent.dev || parentNamed.ino !== parent.ino) throw new StoreUnavailable();
    const recorded = idents.get(resolve(currentPath));
    matchRecorded(opened, info, recorded);
    matchRecorded(opened, named, recorded);
    matchRecorded(parent, parentNamed, idents.get(parentPath));
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

async function guardPinOffLoop(
  prefixFd: number,
  parentFd: number,
  anchorPath: string,
  tempLeaf: string | undefined,
  idents: ReadonlyMap<string, DirIdent>,
  dataFd: number,
  dataDir: string,
): Promise<void> {
  try {
    const opened = await fsCallAsync(() => fstatAsync(prefixFd));
    const parent = await fsCallAsync(() => fstatAsync(parentFd));
    const dataOpened = await fsCallAsync(() => fstatAsync(dataFd));
    const parentPath = resolve(anchorPath, "..");
    const named = await fsCallAsync(() => lstatAsync(anchorPath));
    const parentNamed = await fsCallAsync(() => lstatAsync(parentPath));
    const dataNamed = await fsCallAsync(() => lstatAsync(dataDir));
    if (opened.isSymbolicLink() || !opened.isDirectory()) throw new StoreUnavailable();
    if (named.isSymbolicLink() || !named.isDirectory()) throw new StoreUnavailable();
    if (named.dev !== opened.dev || named.ino !== opened.ino) throw new StoreUnavailable();
    if (parentNamed.isSymbolicLink() || !parentNamed.isDirectory()) throw new StoreUnavailable();
    if (parentNamed.dev !== parent.dev || parentNamed.ino !== parent.ino) throw new StoreUnavailable();
    if (dataNamed.isSymbolicLink() || !dataNamed.isDirectory()) throw new StoreUnavailable();
    if (dataNamed.dev !== dataOpened.dev || dataNamed.ino !== dataOpened.ino) throw new StoreUnavailable();
    matchRecorded(opened, named, idents.get(resolve(anchorPath)));
    matchRecorded(parent, parentNamed, idents.get(parentPath));
    matchRecorded(dataOpened, dataNamed, idents.get(resolve(dataDir)));
  } catch (error) {
    cleanupTempAt(anchorPath, tempLeaf, prefixFd);
    throw error;
  }
}

/** Directory pin for async callers. Opens stay on the libuv threadpool, so a stalled stat does not freeze the host loop (R23-06). */
async function pinBlobOffLoop(
  dataDir: string,
  dir: string,
  tempLeaf: string | undefined,
  hooks: DiskHooks | undefined,
  idents: ReadonlyMap<string, DirIdent>,
): Promise<PinnedDir> {
  if (tempLeaf !== undefined) assertOneSegment(tempLeaf);
  const segments = directorySegments(dataDir, dir);
  const fds: number[] = [];
  let fdsClosed = false;
  const restoreCwd = (): void => {};
  const closeFds = (): void => {
    if (fdsClosed) return;
    fdsClosed = true;
    for (let index = fds.length - 1; index >= 0; index -= 1) {
      const fd = fds[index];
      if (fd === undefined) continue;
      try {
        closeSync(fd);
      } catch {
        // Already closed.
      }
    }
  };
  try {
    hooks?.beforeBlobOpen?.();
    const dataFd = await openMatchedDirAsync(dataDir, idents);
    fds.push(dataFd);
    let parentFd = dataFd;
    let current = resolve(dataDir);
    for (const segment of segments) {
      current = resolve(current, segment);
      const opened = await openSegmentOffLoop(segment, parentFd, segment === "blobs", current, idents);
      fds.push(opened);
      parentFd = opened;
    }
    const above = fds.length >= 2 ? fds[fds.length - 2] ?? dataFd : dataFd;
    hooks?.beforeBlobSyscall?.();
    await guardPinOffLoop(parentFd, above, dir, tempLeaf, idents, dataFd, dataDir);
    hooks?.afterBlobAnchorCheck?.();
    await guardPinOffLoop(parentFd, above, dir, tempLeaf, idents, dataFd, dataDir);
    return { parentFd, restoreCwd, closeFds };
  } catch (error) {
    closeFds();
    throw error;
  }
}

function pinBlob<T>(
  dataDir: string,
  dir: string,
  tempLeaf: string | undefined,
  sync: boolean,
  hooks: DiskHooks | undefined,
  idents: ReadonlyMap<string, DirIdent>,
  fn: () => T,
): T {
  const pinned = pinBlobDir(dataDir, dir, tempLeaf, hooks, idents);
  try {
    const result = fn();
    if (sync) fsyncSync(pinned.parentFd);
    return result;
  } finally {
    pinned.restoreCwd();
    pinned.closeFds();
  }
}

/**
 * Same pinning and lock order as pinBlob, but the directory fsync runs on the
 * libuv threadpool. `fn` must finish its syscalls synchronously: the cwd is
 * restored before the first await, exactly as writeTempAsync does, so a
 * concurrent pin can never resolve a relative name against this directory.
 */
async function pinBlobAsync<T>(
  dataDir: string,
  dir: string,
  tempLeaf: string | undefined,
  hooks: DiskHooks | undefined,
  idents: ReadonlyMap<string, DirIdent>,
  fn: () => T,
): Promise<T> {
  const pinned = pinBlobDir(dataDir, dir, tempLeaf, hooks, idents);
  try {
    const result = fn();
    pinned.restoreCwd();
    // The directory fsync is the only statement that can reject with a raw OS
    // error here, and it runs after the caller's `fn` already succeeded. It is
    // normalized, so a publish or reclaim that fails to make its rename durable
    // still hands the caller the sanitized StoreUnavailable (R19-03).
    await fsCallAsync(() => fsyncFd(pinned.parentFd));
    return result;
  } finally {
    pinned.restoreCwd();
    pinned.closeFds();
  }
}

/**
 * Unlink one leaf without calling unlinkSync on this thread. The directory
 * inode is captured from the pin, and the child refuses a directory that no
 * longer has that inode (R21-01).
 */
async function unlinkPinnedAsync(
  dataDir: string,
  dir: string,
  leaf: string,
  fileDev: number,
  fileIno: number,
  hooks: DiskHooks | undefined,
  idents: ReadonlyMap<string, DirIdent>,
  deadline?: number,
): Promise<void> {
  const pinned = await pinBlobOffLoop(dataDir, dir, undefined, hooks, idents);
  try {
    const parent = await fsCallAsync(() => fstatAsync(pinned.parentFd));
    if (!parent.isDirectory() || parent.isSymbolicLink()) throw new StoreUnavailable();
    pinned.restoreCwd();
    const removed = await anchoredUnlink(dir, parent.dev, parent.ino, leaf, fileDev, fileIno, deadline);
    if (!removed) throw new StoreUnavailable();
    await fsCallAsync(() => fsyncFd(pinned.parentFd));
  } finally {
    pinned.restoreCwd();
    pinned.closeFds();
  }
}

function openMatchedDir(path: string, idents: ReadonlyMap<string, DirIdent>): number {
  // Open the inode first. A swap before this open disagrees with the identity
  // hold() recorded. A swap during the following lstat disagrees with this fd.
  let fd: number;
  try {
    fd = openSync(path, DIR_OPEN);
  } catch (error) {
    const code = (error as { code?: string }).code;
    if (code === "ELOOP" || code === "ENOTDIR") throw new ArtifactCorrupt();
    throw normalizeDiskError(error);
  }
  try {
    const opened = fstatSync(fd);
    if (!opened.isDirectory()) throw new ArtifactCorrupt();
    let named: ReturnType<typeof lstatSync>;
    try {
      named = fsCall(() => lstatSync(path));
    } catch {
      throw new StoreUnavailable();
    }
    if (named.isSymbolicLink() || !named.isDirectory()) throw new ArtifactCorrupt();
    if (named.dev !== opened.dev || named.ino !== opened.ino) throw new StoreUnavailable();
    matchRecorded(opened, named, idents.get(resolve(path)));
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function directorySegments(dataDir: string, dir: string): string[] {
  const rel = relative(resolve(dataDir), resolve(dir));
  if (rel === "" || rel.startsWith("..")) throw new StoreUnavailable();
  const parts = rel.split("/");
  if (parts.length === 0 || parts[0] !== "blobs") throw new StoreUnavailable();
  for (const part of parts) assertOneSegment(part);
  return parts;
}

function assertOneSegment(name: string): void {
  if (name.length === 0 || name === "." || name === ".." || name.includes("/") || name.includes("\0")) {
    throw new StoreUnavailable();
  }
}

function unlinkPath(path: string): void {
  assertOneSegment(basename(path));
  try {
    unlinkSync(path);
  } catch (error) {
    if (missingLeaf(error)) return;
    throw normalizeDiskError(error);
  }
}

function matchRecorded(
  opened: { dev: number; ino: number },
  named: { dev: number; ino: number },
  ident: DirIdent | undefined,
): void {
  if (ident === undefined) return;
  if (opened.dev !== ident.dev || opened.ino !== ident.ino) throw new StoreUnavailable();
  if (named.dev !== ident.dev || named.ino !== ident.ino) throw new StoreUnavailable();
}

function sameIdent(path: string, known: Map<string, DirIdent>): void {
  const key = resolve(path);
  const info = fsCall(() => lstatSync(path));
  if (info.isSymbolicLink()) throw new ArtifactCorrupt();
  const next = { dev: info.dev, ino: info.ino };
  const prev = known.get(key);
  if (prev === undefined) {
    known.set(key, next);
    return;
  }
  if (prev.dev !== next.dev || prev.ino !== next.ino) throw new StoreUnavailable();
}

async function sameIdentAsync(path: string, known: Map<string, DirIdent>): Promise<void> {
  const key = resolve(path);
  const info = await fsCallAsync(() => lstatAsync(path));
  if (info.isSymbolicLink()) throw new ArtifactCorrupt();
  const next = { dev: info.dev, ino: info.ino };
  const prev = known.get(key);
  if (prev === undefined) {
    known.set(key, next);
    return;
  }
  if (prev.dev !== next.dev || prev.ino !== next.ino) throw new StoreUnavailable();
}

const DIR_OPEN = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const FILE_READ = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const FILE_WRITE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW | constants.O_NONBLOCK;

/**
 * C2-ART-03a: a staged name is reclaimed only after this host proved its
 * recorded pid dead, or after a full frozen day. The old 30-second mtime rule
 * could delete another host's or a paused local process's active artifact.
 */
const STALE_STAGE_MS = 24 * 60 * 60 * 1000;

function orphanStageLeaf(name: string, mtimeMs: number): boolean {
  if (!name.startsWith(".br-") && !name.startsWith(".tmp-")) return false;
  return Date.now() - mtimeMs >= STALE_STAGE_MS;
}

/** Largest leaf a read will allocate a buffer for: the artifact size ceiling (C2-PORT-03). */
const BLOB_READ_MAX_BYTES = 10 * 1024 * 1024;
function ownedDeadTemp(name: string, hostId: string, mtimeMs: number): boolean {
  const parsed = parseTemp(name);
  if (parsed === undefined) return false;
  if (Date.now() - mtimeMs >= STALE_STAGE_MS) return true;
  if (parsed.host !== hostId) return false;
  if (!pidAlive(parsed.pid)) return true;
  return parsed.boot !== undefined && parsed.pid === pid() && parsed.boot !== BOOT;
}

function parseTemp(name: string): { host: string; pid: number; boot?: string } | undefined {
  const four = TEMP_FOUR.exec(name);
  if (four !== null) {
    const host = four[1];
    const pidText = four[2];
    const boot = four[3];
    if (host === undefined || pidText === undefined || boot === undefined) return undefined;
    return { host, pid: Number(pidText), boot };
  }
  const three = TEMP_THREE.exec(name);
  if (three === null) return undefined;
  const host = three[1];
  const pidText = three[2];
  if (host === undefined || pidText === undefined) return undefined;
  return { host, pid: Number(pidText) };
}

function exists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    // Only a leaf that is genuinely not there counts as missing. An I/O or
    // permission failure on the same call is a store failure, not a blob that
    // is absent, and answering "missing" would drop the error on the floor.
    if (missingLeaf(error)) return false;
    throw diskFailure(error);
  }
}

function pid(): number {
  return (process as { pid?: number }).pid ?? 0;
}

function userId(): number | undefined {
  return (process as { getuid?: () => number }).getuid?.();
}

function pidAlive(pidNumber: number): boolean {
  if (!Number.isInteger(pidNumber) || pidNumber <= 0) return false;
  const kill = (process as { kill?: (pid: number, signal: number) => void }).kill;
  if (kill === undefined) return true;
  try {
    kill(pidNumber, 0);
    return true;
  } catch (error) {
    const code = (error as { code?: string }).code;
    return code === "EPERM";
  }
}

function safeHost(hostId: string): string {
  const cleaned = hostId.replace(/[^A-Za-z0-9_-]/g, "").slice(0, 32);
  return cleaned.length > 0 ? cleaned : "host";
}

function sha256(bytes: Uint8Array): string {
  const hash = createHash("sha256");
  const update = hash.update as unknown as (data: Uint8Array) => { digest(encoding: "hex"): string };
  return update.call(hash, bytes).digest("hex");
}
