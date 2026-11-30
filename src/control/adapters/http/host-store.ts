// Composition-root fail-closed store adapter for `src/main.ts` (R11-02 / R12-01 / Q-C7-D-21).
// Prior to C2 EventStoreFactory and C4 Scheduler/Dispatcher merge, `/healthz` returns 200,
// `/readyz` reports `db: false, scheduler: false` (503), and store-backed routes fail closed (503).
import { randomBytes } from "node:crypto";
import * as nodeFs from "node:fs";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  realpathSync,
  writeSync,
} from "node:fs";
import { basename, join, resolve } from "node:path";
import { TraceServiceError, type EventReaderPort } from "../../../audit/index.js";
import type {
  ArtifactBlobStorePort,
  GoalEventStorePort,
  TrustedFixtureLoaderPort,
} from "../../../orchestration/index.js";
import type { AuditSink, ReadinessChecks } from "../../ports/http-deps.js";

export type HostGoalEventStorePort = GoalEventStorePort & {
  /** Optional backing store persistent instance identifier (e.g. DB metadata UUID), changing whenever the store is replaced. */
  readonly getInstanceId?: () => Promise<string> | string;
};

export interface HostWiredPorts {
  readonly store: HostGoalEventStorePort;
  readonly artifactStore: ArtifactBlobStorePort;
  readonly fixtureLoader: TrustedFixtureLoaderPort;
  readonly eventReader: EventReaderPort;
  readonly auditSink: AuditSink;
  readonly readiness: ReadinessChecks;
}

export const MAX_STORE_INSTANCE_FILE_BYTES = 4096;
const STORE_INSTANCE_FILE_NAME = ".cimedic-store-instance-id";
const STORE_INSTANCE_TOKEN_RE = /^[0-9a-f]{32,128}$/i;
const ABORT_FH_CLOSE_BUDGET_MS = 50;
const TEMP_UNLINK_CLEANUP_BUDGET_MS = 200;
const O_DIRECTORY_FLAG = (constants as unknown as Record<string, number | undefined>)["O_DIRECTORY"] ?? 0;

interface AsyncStatLike {
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
  readonly size: number;
  readonly dev?: number;
  readonly ino?: number;
}

interface AsyncFileHandleLike {
  stat(): Promise<AsyncStatLike>;
  read(
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number | null,
  ): Promise<{ readonly bytesRead: number; readonly buffer: Uint8Array }>;
  write(data: string | Uint8Array): Promise<{ readonly bytesWritten: number }>;
  sync(): Promise<void>;
  close(): Promise<void>;
}

export interface HostStoreFsPromisesOps {
  readonly open: (path: string, flags: number, mode?: number) => Promise<AsyncFileHandleLike>;
  readonly lstat: (path: string) => Promise<AsyncStatLike>;
  readonly mkdir: (path: string, options?: { recursive?: boolean; mode?: number }) => Promise<unknown>;
  readonly realpath: (path: string) => Promise<string>;
  readonly readdir: (path: string) => Promise<string[]>;
  readonly link?: (existingPath: string, newPath: string) => Promise<void>;
  readonly unlink?: (path: string) => Promise<void>;
}

const DEFAULT_FS_PROMISES = (nodeFs as unknown as { promises: HostStoreFsPromisesOps }).promises;
const nodeReadSync = (
  nodeFs as unknown as {
    readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: number | null): number;
  }
).readSync;

function errorCodeOf(err: unknown): string | undefined {
  return err && typeof err === "object" && "code" in err ? String((err as { code?: unknown }).code) : undefined;
}

function fsyncDirectoryStrict(dirPath: string): void {
  const dirFd = openSync(
    dirPath,
    constants.O_RDONLY | O_DIRECTORY_FLAG | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const fst = fstatSync(dirFd);
    if (!fst.isDirectory()) {
      throw new Error(`store identity path is not a directory: ${dirPath}`);
    }
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}

function readOrCreatePersistentStoreToken(canonicalDataDir: string): string {
  const tokenPath = join(canonicalDataDir, STORE_INSTANCE_FILE_NAME);
  const createFlags =
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const newToken = randomBytes(32).toString("hex");
  let createdFd: number | null = null;
  try {
    createdFd = openSync(tokenPath, createFlags, 0o600);
    writeSync(createdFd, `${newToken}\n`);
    fsyncSync(createdFd);
    closeSync(createdFd);
    createdFd = null;
    fsyncDirectoryStrict(canonicalDataDir);
    return newToken;
  } catch (err) {
    if (createdFd !== null) {
      try {
        closeSync(createdFd);
      } catch {
        // ignore
      }
    }
    if (errorCodeOf(err) !== "EEXIST") {
      throw err;
    }
  }
  const readFd = openSync(tokenPath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0));
  try {
    const fst = fstatSync(readFd);
    if (!fst.isFile()) {
      throw new Error(`persistent store identity is not a regular file: ${tokenPath}`);
    }
    if (fst.size > MAX_STORE_INSTANCE_FILE_BYTES) {
      throw new Error(`oversized persistent store identity file (>${MAX_STORE_INSTANCE_FILE_BYTES} bytes): ${tokenPath}`);
    }
    const buf = Buffer.alloc(MAX_STORE_INSTANCE_FILE_BYTES + 1);
    let totalRead = 0;
    while (totalRead <= MAX_STORE_INSTANCE_FILE_BYTES) {
      const n = nodeReadSync(readFd, buf, totalRead, buf.length - totalRead, null);
      if (n <= 0) break;
      totalRead += n;
    }
    if (totalRead > MAX_STORE_INSTANCE_FILE_BYTES) {
      throw new Error(`oversized persistent store identity file (>${MAX_STORE_INSTANCE_FILE_BYTES} bytes): ${tokenPath}`);
    }
    const token = buf.subarray(0, totalRead).toString("utf8").trim();
    if (!STORE_INSTANCE_TOKEN_RE.test(token)) {
      throw new Error(`corrupt persistent store identity file: ${tokenPath}`);
    }
    return token;
  } finally {
    closeSync(readFd);
  }
}

function collectSqliteFileInodes(canonicalDataDir: string, explicitSqlitePath?: string): string[] {
  const results = new Map<string, string>();
  const inspectFile = (filePath: string, key: string): void => {
    try {
      const st = lstatSync(filePath) as unknown as {
        isSymbolicLink(): boolean;
        isFile(): boolean;
        dev?: number;
        ino?: number;
      };
      if (st.isSymbolicLink() || !st.isFile()) return;
      if (typeof st.dev === "number" && typeof st.ino === "number") {
        results.set(key, `${key}:${st.dev}:${st.ino}`);
      }
    } catch {
      // file absent
    }
  };
  if (explicitSqlitePath) {
    inspectFile(resolve(explicitSqlitePath), basename(explicitSqlitePath));
  }
  try {
    const names = readdirSync(canonicalDataDir);
    for (const name of names) {
      if (/\.(db|sqlite|sqlite3)$/i.test(name)) {
        inspectFile(join(canonicalDataDir, name), name);
      }
    }
  } catch {
    // ignore
  }
  return [...results.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, v]) => v);
}

/**
 * Derive a restart-stable, replacement-sensitive store identity for local SQLite host mode (R14-01 / R15-01):
 * - Non-SQLite stores (e.g. Postgres) MUST supply persistent DB identity via `HostGoalEventStorePort.getInstanceId()`;
 *   falling back to a local token + URL fails to distinguish same-URL DB replacement, so non-SQLite fails closed.
 * - For SQLite: persists an atomic 256-bit random token in `<dataDir>/.cimedic-store-instance-id` (`O_NONBLOCK | O_NOFOLLOW`,
 *   file + dir fsync) and incorporates `(dev, ino)` of SQLite DB file(s) in `dataDir`.
 */
export function resolvePersistentHostStoreIdentity(opts: {
  readonly store: string;
  readonly dataDir: string;
  readonly dbUrl?: string;
  readonly sqliteFilePath?: string;
}): string {
  if (opts.store !== "sqlite") {
    throw new Error(
      `persistent host store identity requires backing store getInstanceId() for store=${opts.store}`,
    );
  }
  const absDataDir = resolve(opts.dataDir);
  try {
    const st = lstatSync(absDataDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`host data_dir must be a real directory: ${absDataDir}`);
    }
  } catch (err) {
    if (errorCodeOf(err) !== "ENOENT") {
      throw err;
    }
    mkdirSync(absDataDir, { recursive: true, mode: 0o700 });
    fsyncDirectoryStrict(absDataDir);
  }
  const canonicalDataDir = realpathSync(absDataDir);
  const persistentToken = readOrCreatePersistentStoreToken(canonicalDataDir);
  const dbInodes = collectSqliteFileInodes(canonicalDataDir, opts.sqliteFilePath);

  return `${opts.store}:${canonicalDataDir}:tok=${persistentToken}:files=[${dbInodes.join(",")}]`;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    const err = new Error("store identity resolution aborted") as Error & { code?: string };
    err.code = "ABORT_ERR";
    throw err;
  }
}

async function awaitWithAbort<T>(
  work: Promise<T>,
  signal?: AbortSignal,
  onLateResolve?: (val: T) => void,
): Promise<T> {
  if (signal?.aborted) {
    if (onLateResolve) {
      work.then(
        (val) => {
          onLateResolve(val);
        },
        () => undefined,
      );
    } else {
      work.catch(() => undefined);
    }
    throwIfAborted(signal);
  }
  if (!signal) return await work;
  work.catch(() => undefined);
  return await new Promise<T>((resolveFn, rejectFn) => {
    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      const err = new Error("store identity resolution aborted") as Error & { code?: string };
      err.code = "ABORT_ERR";
      rejectFn(err);
    };
    signal.addEventListener("abort", onAbort, { once: true });
    work.then(
      (val) => {
        if (settled) {
          onLateResolve?.(val);
          return;
        }
        settled = true;
        signal.removeEventListener("abort", onAbort);
        resolveFn(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener("abort", onAbort);
        rejectFn(err);
      },
    );
  });
}

async function unlinkIdentityTempAsync(
  tmpPath: string | undefined,
  unlinkFn?: (path: string) => Promise<void>,
  signal?: AbortSignal,
  timeoutMs = TEMP_UNLINK_CLEANUP_BUDGET_MS,
): Promise<void> {
  if (tmpPath === undefined || !unlinkFn) return;
  let unlinkPromise: Promise<void>;
  try {
    unlinkPromise = Promise.resolve(unlinkFn(tmpPath));
  } catch {
    return;
  }
  // Attach rejection sink immediately so detaching on abort/timeout never leaks unhandled rejections.
  unlinkPromise.catch(() => undefined);
  if (signal?.aborted) {
    return;
  }
  await new Promise<void>((resolveFn) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      signal?.removeEventListener("abort", finish);
      resolveFn();
    };
    timer = setTimeout(finish, Math.max(1, timeoutMs));
    if (signal) {
      signal.addEventListener("abort", finish, { once: true });
    }
    unlinkPromise.then(finish, finish);
  });
}

function closeLateFileHandle(
  fh: AsyncFileHandleLike,
  tmpPath?: string,
  unlinkFn?: (path: string) => Promise<void>,
): void {
  void closeFileHandleBounded(fh).finally(() => {
    void unlinkIdentityTempAsync(tmpPath, unlinkFn);
  });
}

async function closeFileHandleBounded(fh: AsyncFileHandleLike): Promise<void> {
  let closePromise: Promise<void>;
  try {
    closePromise = Promise.resolve(fh.close());
  } catch {
    return;
  }
  closePromise.catch(() => undefined);
  await new Promise<void>((resolveFn) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const finish = () => {
      if (settled) return;
      settled = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      resolveFn();
    };
    timer = setTimeout(finish, ABORT_FH_CLOSE_BUDGET_MS);
    closePromise.then(finish, finish);
  });
}

async function fsyncDirectoryStrictAsync(
  dirPath: string,
  fsp: HostStoreFsPromisesOps,
  signal?: AbortSignal,
): Promise<void> {
  const fh = await awaitWithAbort(
    fsp.open(
      dirPath,
      constants.O_RDONLY | O_DIRECTORY_FLAG | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    ),
    signal,
    closeLateFileHandle,
  );
  try {
    const fst = await awaitWithAbort(fh.stat(), signal);
    if (!fst.isDirectory()) {
      throw new Error(`store identity path is not a directory: ${dirPath}`);
    }
    await awaitWithAbort(fh.sync(), signal);
  } finally {
    await closeFileHandleBounded(fh);
  }
}

async function readExistingPersistentStoreTokenAsync(
  tokenPath: string,
  fsp: HostStoreFsPromisesOps,
  signal?: AbortSignal,
): Promise<string> {
  const readFh = await awaitWithAbort(
    fsp.open(tokenPath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0)),
    signal,
    closeLateFileHandle,
  );
  try {
    const fst = await awaitWithAbort(readFh.stat(), signal);
    if (!fst.isFile()) {
      throw new Error(`persistent store identity is not a regular file: ${tokenPath}`);
    }
    if (fst.size > MAX_STORE_INSTANCE_FILE_BYTES) {
      throw new Error(`oversized persistent store identity file (>${MAX_STORE_INSTANCE_FILE_BYTES} bytes): ${tokenPath}`);
    }
    const buf = Buffer.alloc(MAX_STORE_INSTANCE_FILE_BYTES + 1);
    let totalRead = 0;
    while (totalRead <= MAX_STORE_INSTANCE_FILE_BYTES) {
      const chunk = await awaitWithAbort(
        readFh.read(buf, totalRead, buf.length - totalRead, totalRead),
        signal,
      );
      if (chunk.bytesRead <= 0) break;
      totalRead += chunk.bytesRead;
    }
    if (totalRead > MAX_STORE_INSTANCE_FILE_BYTES) {
      throw new Error(`oversized persistent store identity file (>${MAX_STORE_INSTANCE_FILE_BYTES} bytes): ${tokenPath}`);
    }
    const token = buf.subarray(0, totalRead).toString("utf8").trim();
    if (!STORE_INSTANCE_TOKEN_RE.test(token)) {
      throw new Error(`corrupt persistent store identity file: ${tokenPath}`);
    }
    return token;
  } finally {
    await closeFileHandleBounded(readFh);
  }
}

async function readOrCreatePersistentStoreTokenAsync(
  canonicalDataDir: string,
  createIfMissing: boolean,
  fsp: HostStoreFsPromisesOps,
  signal?: AbortSignal,
): Promise<string> {
  const tokenPath = join(canonicalDataDir, STORE_INSTANCE_FILE_NAME);
  // R19-01 (A1 C1 + A2 C4): ALWAYS open & read existing `tokenPath` FIRST so restarting over an intact
  // SQLite directory preserves its exact persisted identity (never overwriting via POSIX rename!).
  try {
    const existingToken = await readExistingPersistentStoreTokenAsync(tokenPath, fsp, signal);
    // R22-04 (A2 Imp #1): on the creating startup path, a concurrent creator's `link` may have
    // published this entry before its directory fsync completed; sync canonicalDataDir BEFORE
    // returning so a later crash cannot lose the directory entry and strand pending kills.
    if (createIfMissing) {
      await fsyncDirectoryStrictAsync(canonicalDataDir, fsp, signal);
    }
    return existingToken;
  } catch (err) {
    if (!createIfMissing || errorCodeOf(err) !== "ENOENT") {
      throw err;
    }
  }

  const createFlags =
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const newToken = randomBytes(32).toString("hex");
  const tmpPath = join(
    canonicalDataDir,
    `identity.tmp.${(process as unknown as { pid: number }).pid}.${randomBytes(8).toString("hex")}`,
  );
  let createdFh: AsyncFileHandleLike | null = null;
  let linkPendingInBackground = false;
  let tmpUnlinked = false;
  const unlinkTmpOnce = async (): Promise<void> => {
    if (tmpUnlinked) return;
    tmpUnlinked = true;
    await unlinkIdentityTempAsync(tmpPath, fsp.unlink, signal);
  };
  try {
    createdFh = await awaitWithAbort(
      fsp.open(tmpPath, createFlags, 0o600),
      signal,
      (fh) => {
        tmpUnlinked = true;
        closeLateFileHandle(fh, tmpPath, fsp.unlink);
      },
    );
    await awaitWithAbort(createdFh.write(`${newToken}\n`), signal);
    await awaitWithAbort(createdFh.sync(), signal);
    await closeFileHandleBounded(createdFh);
    createdFh = null;
    throwIfAborted(signal);

    if (fsp.link) {
      // Primary path (all production runs & link-capable fsOps): atomic, non-overwriting async `link`,
      // immediately followed by parent directory `fsync`, then abortable/bounded temp `unlink` (R20-04).
      const linkPromise = fsp.link(tmpPath, tokenPath);
      let linkCompleted = false;
      try {
        await awaitWithAbort(linkPromise, signal);
        linkCompleted = true;
        await fsyncDirectoryStrictAsync(canonicalDataDir, fsp, signal);
        await unlinkTmpOnce();
        throwIfAborted(signal);
        return newToken;
      } catch (linkErr) {
        if (errorCodeOf(linkErr) === "ABORT_ERR") {
          if (!linkCompleted) {
            linkPendingInBackground = true;
            void linkPromise
              .catch(() => undefined)
              .finally(() => {
                void unlinkTmpOnce();
              });
          } else {
            void unlinkTmpOnce();
          }
          throw linkErr;
        }
        await unlinkTmpOnce();
        throwIfAborted(signal);
        if (errorCodeOf(linkErr) !== "EEXIST") {
          throw linkErr;
        }
      }
    } else {
      // Safe non-overwriting atomic publish fallback ONLY for unit-test `fsOps` stubs without `link`.
      await unlinkTmpOnce();
      throwIfAborted(signal);
      let directFh: AsyncFileHandleLike | null = null;
      try {
        directFh = await awaitWithAbort(
          fsp.open(tokenPath, createFlags, 0o600),
          signal,
          closeLateFileHandle,
        );
        await awaitWithAbort(directFh.write(`${newToken}\n`), signal);
        await awaitWithAbort(directFh.sync(), signal);
        await closeFileHandleBounded(directFh);
        directFh = null;
        await fsyncDirectoryStrictAsync(canonicalDataDir, fsp, signal);
        return newToken;
      } catch (directErr) {
        if (directFh !== null) {
          await closeFileHandleBounded(directFh);
        }
        if (errorCodeOf(directErr) !== "EEXIST") {
          throw directErr;
        }
      }
    }
  } finally {
    if (createdFh !== null) {
      await closeFileHandleBounded(createdFh);
    }
    if (!linkPendingInBackground) {
      await unlinkTmpOnce();
    }
  }
  // Concurrent starter won the non-overwriting race (`EEXIST`):
  // R20-04 (A1 Imp #1): Guarantee parent directory `fsync` BEFORE returning the winner's persisted token!
  await fsyncDirectoryStrictAsync(canonicalDataDir, fsp, signal);
  return await readExistingPersistentStoreTokenAsync(tokenPath, fsp, signal);
}

async function collectSqliteFileInodesAsync(
  canonicalDataDir: string,
  explicitSqlitePath: string | undefined,
  fsp: HostStoreFsPromisesOps,
  signal?: AbortSignal,
): Promise<string[]> {
  const results = new Map<string, string>();
  const inspectFile = async (filePath: string, key: string): Promise<void> => {
    try {
      const st = await awaitWithAbort(fsp.lstat(filePath), signal);
      if (st.isSymbolicLink() || !st.isFile()) return;
      if (typeof st.dev === "number" && typeof st.ino === "number") {
        results.set(key, `${key}:${st.dev}:${st.ino}`);
      }
    } catch (err) {
      if (errorCodeOf(err) === "ABORT_ERR") throw err;
    }
  };
  if (explicitSqlitePath) {
    await inspectFile(resolve(explicitSqlitePath), basename(explicitSqlitePath));
  }
  try {
    const names = await awaitWithAbort(fsp.readdir(canonicalDataDir), signal);
    for (const name of names) {
      if (/\.(db|sqlite|sqlite3)$/i.test(name)) {
        await inspectFile(join(canonicalDataDir, name), name);
      }
    }
  } catch (err) {
    if (errorCodeOf(err) === "ABORT_ERR") throw err;
  }
  return [...results.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([, v]) => v);
}

/**
 * Fully asynchronous, bounded (<= 4096 bytes), abortable SQLite host store identity resolver (R16-05 / A1 #5 / A2 #7).
 * Executes 0 synchronous `fs` calls so slow disk I/O or oversized files never block the Node event loop,
 * `/healthz`, `kill` deadlines, or `SIGTERM` shutdown drain.
 * - Pass `createIfMissing: true` ONLY during startup off request handlers.
 * - Request paths default to `createIfMissing: false` (read-only, 0 mkdir/create/fsync side effects).
 */
export async function resolvePersistentHostStoreIdentityAsync(opts: {
  readonly store: string;
  readonly dataDir: string;
  readonly dbUrl?: string;
  readonly sqliteFilePath?: string;
  readonly createIfMissing?: boolean;
  readonly signal?: AbortSignal;
  readonly fsOps?: Partial<HostStoreFsPromisesOps>;
}): Promise<string> {
  if (opts.store !== "sqlite") {
    throw new Error(
      `persistent host store identity requires backing store getInstanceId() for store=${opts.store}`,
    );
  }
  throwIfAborted(opts.signal);
  const usingCustomOpen = opts.fsOps?.open !== undefined;
  const fsp: HostStoreFsPromisesOps = {
    open: opts.fsOps?.open ?? DEFAULT_FS_PROMISES.open,
    lstat: opts.fsOps?.lstat ?? DEFAULT_FS_PROMISES.lstat,
    mkdir: opts.fsOps?.mkdir ?? DEFAULT_FS_PROMISES.mkdir,
    realpath: opts.fsOps?.realpath ?? DEFAULT_FS_PROMISES.realpath,
    readdir: opts.fsOps?.readdir ?? DEFAULT_FS_PROMISES.readdir,
    ...(opts.fsOps?.link
      ? { link: opts.fsOps.link }
      : !usingCustomOpen && DEFAULT_FS_PROMISES.link
        ? { link: DEFAULT_FS_PROMISES.link }
        : {}),
    ...(opts.fsOps?.unlink
      ? { unlink: opts.fsOps.unlink }
      : !usingCustomOpen && DEFAULT_FS_PROMISES.unlink
        ? { unlink: DEFAULT_FS_PROMISES.unlink }
        : {}),
  };
  const createIfMissing = opts.createIfMissing === true;
  const absDataDir = resolve(opts.dataDir);
  try {
    const st = await awaitWithAbort(fsp.lstat(absDataDir), opts.signal);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`host data_dir must be a real directory: ${absDataDir}`);
    }
  } catch (err) {
    if (!createIfMissing || errorCodeOf(err) !== "ENOENT") {
      throw err;
    }
    await awaitWithAbort(fsp.mkdir(absDataDir, { recursive: true, mode: 0o700 }), opts.signal);
    await fsyncDirectoryStrictAsync(absDataDir, fsp, opts.signal);
  }
  const canonicalDataDir = await awaitWithAbort(fsp.realpath(absDataDir), opts.signal);
  const persistentToken = await readOrCreatePersistentStoreTokenAsync(
    canonicalDataDir,
    createIfMissing,
    fsp,
    opts.signal,
  );
  const dbInodes = await collectSqliteFileInodesAsync(canonicalDataDir, opts.sqliteFilePath, fsp, opts.signal);
  return `${opts.store}:${canonicalDataDir}:tok=${persistentToken}:files=[${dbInodes.join(",")}]`;
}

class StoreUnavailableError extends Error {
  readonly code = "store_unavailable";
  constructor(message = "store_unavailable") {
    super(message);
    this.name = "StoreUnavailable";
  }
}

function unavailable(): Promise<never> {
  return Promise.reject(new StoreUnavailableError("store_unavailable"));
}

/**
 * Default composition-root wiring before C2 EventStoreFactory & C4 Scheduler/Dispatcher merge (Q-C7-D-21).
 * Fails closed honestly on readiness (`db: false, scheduler: false`) and all store-backed operations (`503`).
 */
export function createFailClosedHostPorts(): HostWiredPorts {
  const store: GoalEventStorePort = {
    findGoalByExternalRef: () => unavailable(),
    countActiveGoals: () => unavailable(),
    createGoal: () => unavailable(),
    getGoal: () => unavailable(),
    readEvents: () => unavailable(),
    serverNowMs: () => unavailable(),
    requestKill: () => unavailable(),
    resumeKill: () => unavailable(),
    recordOperatorAction: () => unavailable(),
  };

  const artifactStore: ArtifactBlobStorePort = {
    putBlob: () => unavailable(),
    getArtifact: () => unavailable(),
  };

  const fixtureLoader: TrustedFixtureLoaderPort = {
    loadForTarget: () => null,
  };

  const eventReader: EventReaderPort = {
    getGoal: () => Promise.reject(new TraceServiceError("not_ready", "store_unavailable")),
    readSnapshot: () => Promise.reject(new TraceServiceError("not_ready", "store_unavailable")),
    recordOperatorAction: () => Promise.reject(new TraceServiceError("not_ready", "store_unavailable")),
  };

  const auditSink: AuditSink = {
    recordOperatorAction: () => unavailable(),
  };

  const readiness: ReadinessChecks = {
    db: async () => false,
    migrations: async () => false,
    events_append_only: async () => false,
    agent_runtime: async () => true,
    flags_preconditions: async () => true,
    sandbox: async () => true,
    sandbox_topology: async () => true,
    scheduler: async () => false,
  };

  return { store, artifactStore, fixtureLoader, eventReader, auditSink, readiness };
}
