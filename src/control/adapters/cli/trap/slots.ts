// C8-TRAP-03: Deterministic 45-char slot labels, atomic link-published PID locks with safe stale reclamation, .intent.json persistence, and trap resolve.
import { randomBytes, createHash } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { GoalId, redact, redactThenTruncate, requestHash } from "../../../../shared-kernel/index.js";
import {
  assertNoSymlinkSubdir,
  isSymlinkPath,
  isValidTrapItemId,
  readRegularFileAnchored,
  readRegularFileNonBlocking,
  resolveConfinedPath,
  withAnchoredDirHandle,
  writeFileAtomicConfined,
  writeFileExclusiveConfined,
  type AnchoredDirContext,
  type DirIdentity,
} from "../safe-path.js";
import { parseEnvFile } from "../setup.js";
import type {
  GlobalKillResult,
  SentinelDirSnapshot,
  SlotAnchorRecord,
  SlotIntent,
  SlotPrepareRecord,
  SlotResolution,
  TrapEntry,
  TrapRunRecord,
} from "./types.js";

export const SLOT_SENTINEL_DIR_NAME = ".host-sentinels";

/** Derive the exact slot-confined host sentinel directory path (`<slotDir>/.host-sentinels`). */
export function expectedSlotSentinelDir(
  slotDir: string,
): { ok: true; absPath: string } | { ok: false; error: string } {
  return resolveConfinedPath(slotDir, SLOT_SENTINEL_DIR_NAME, { mustExist: false, allowDir: true });
}

/** Compute the 45-character deterministic slot label: `trap-` + first 40 hex of sha256(item_id + "\n" + n + "\n" + source_sha256). */
export function computeSlotLabel(itemId: string, runIndex: number, sourceSha256: string): string {
  const digest = createHash("sha256")
    .update(`${itemId}\n${String(runIndex)}\n${sourceSha256}`)
    .digest("hex");
  return `trap-${digest.slice(0, 40)}`;
}

export function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    const killer = (process as unknown as { kill?: (p: number, sig: number) => boolean }).kill;
    if (typeof killer !== "function") return false;
    killer(pid, 0);
    return true;
  } catch (err) {
    const code = (err as { code?: string }).code;
    return code === "EPERM";
  }
}

export interface LockResult {
  ok: boolean;
  exitCode: number;
  message: string;
  /** True ONLY when the slot `.lock` is verified to be held by a live PID (`C8-TRAP-03a [concurrent]`). */
  busy?: boolean;
  ownerToken?: string;
  slotDirDev?: bigint;
  slotDirIno?: bigint;
  release?: () => void;
}

export interface SlotLockHooks {
  onBeforeReclaim?: () => void;
  /** Last instant before `node:sqlite` opens the slot lock. Tests swap the leaf here. */
  onBeforeSqliteOpen?: () => void;
  /** R39-03: last instant before `DatabaseSync` opens the kernel lock; exposes the resolved db path. */
  onBeforeKernelLockOpen?: (info: { holdFd: number; dbPath: string }) => void;
  /** R39-03: runs immediately after `DatabaseSync` opens the kernel lock (before the R40-01 open-fd inode proof and `BEGIN EXCLUSIVE`). */
  onAfterKernelLockOpen?: () => void;
  /**
   * R42-02 (A1 #2 + A2 Imp #2): test seam replacing the open-fd inode scan on either side of the SQLite
   * open. Throwing simulates a `/dev/fd` read failure, which MUST fail closed (never an empty set).
   */
  scanInodeFds?: (info: { dev: bigint; ino: bigint; phase: "pre-open" | "post-open" }) => Set<number>;
  /** Runs while `BEGIN EXCLUSIVE` is still open, before the transaction closes. */
  onSqliteTransactionHeld?: () => void;
  trapRoot?: string;
  expectedRootDir?: DirIdentity;
  slotRelSegments?: readonly string[];
}

interface LockPayload {
  pid: number;
  owner_token: string;
  started_at: string;
}

function readLockInfoAt(handle: AnchoredDirContext, fileName: string): { payload: LockPayload; ino: bigint } | null {
  try {
    const fileRef = handle.rel(fileName);
    const st = lstatSync(fileRef, { bigint: true });
    if (st.isSymbolicLink() || !st.isFile()) return null;
    const readRes = readRegularFileNonBlocking(fileRef, { maxBytes: 16 * 1024 });
    if (readRes.status !== "ok") return null;
    const raw = readRes.text.trim();
    if (raw.startsWith("{")) {
      const parsed = JSON.parse(raw) as Partial<LockPayload>;
      if (typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
        return {
          payload: {
            pid: parsed.pid,
            owner_token: typeof parsed.owner_token === "string" ? parsed.owner_token : "",
            started_at: typeof parsed.started_at === "string" ? parsed.started_at : "",
          },
          ino: st.ino,
        };
      }
    }
    const num = Number(raw);
    if (Number.isSafeInteger(num) && num > 0) {
      return { payload: { pid: num, owner_token: "", started_at: "" }, ino: st.ino };
    }
    return null;
  } catch {
    return null;
  }
}

function publishLockAtomicallyAt(handle: AnchoredDirContext, lockFileName: string, payload: LockPayload): boolean {
  const tmpName = `.lock.tmp.${String(process.pid)}.${randomBytes(8).toString("hex")}`;
  const tmpRef = handle.rel(tmpName);
  const lockRef = handle.rel(lockFileName);
  const fd = openSync(tmpRef, "wx", 0o600);
  try {
    writeSync(fd, `${JSON.stringify(payload)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(tmpRef, lockRef);
    return true;
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "EEXIST") return false;
    throw err;
  } finally {
    try {
      unlinkSync(tmpRef);
    } catch {
      // ignore
    }
  }
}

function resolveLockAnchor(
  slotDir: string,
  hooks?: SlotLockHooks,
):
  | { ok: true; anchorRoot: string; segments: readonly string[]; expectedRootDir?: DirIdentity }
  | { ok: false; error: string } {
  if (hooks?.trapRoot && hooks.slotRelSegments) {
    return {
      ok: true,
      anchorRoot: resolve(hooks.trapRoot),
      segments: hooks.slotRelSegments,
      ...(hooks.expectedRootDir ? { expectedRootDir: hooks.expectedRootDir } : {}),
    };
  }
  const absSlot = resolve(slotDir);
  const missingSegs: string[] = [];
  let cursor = absSlot;
  while (true) {
    let st: { isSymbolicLink(): boolean; isDirectory(): boolean } | null = null;
    try {
      st = lstatSync(cursor);
    } catch {
      st = null;
    }
    if (st !== null) {
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return { ok: false, error: `symlink or non-directory not allowed on slot ancestor: ${cursor}` };
      }
      return { ok: true, anchorRoot: cursor, segments: missingSegs.reverse() };
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      return { ok: false, error: `cannot locate existing ancestor directory for ${slotDir}` };
    }
    const seg = cursor.slice(parent.length).replace(/^\/+/, "");
    missingSegs.push(seg);
    cursor = parent;
  }
}

const SLOT_FLOCK_FILENAME = ".lock.flock";
const SLOT_FLOCK_MAX_WAIT_MS = 2500;
const IN_PROCESS_SLOT_FLOCK_INODES = new Set<string>();
const SLOT_FLOCK_SLEEP_SAB = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  Atomics.wait(SLOT_FLOCK_SLEEP_SAB, 0, 0, Math.max(1, Math.floor(ms)));
}

/**
 * R15-03 (A2 #3): Acquire a per-slot cross-process kernel exclusive lock (`.lock.flock`) strictly
 * inside an anchored `dirfd` handle (`O_NOFOLLOW`, `0o600`, single-link regular file, owner UID check,
 * post-lock `(dev, ino)` verification) to serialize all `.lock` state transitions (create, stale-lock
 * inspect/unlink/recreate, and release). The OS kernel releases the lock automatically on `SIGKILL`.
 */
/**
 * R40-01: Path SQLite must open for the slot kernel mutex.
 * Linux opens the already-pinned hold fd (`/proc/self/fd/N`).
 * Darwin must open the anchored flock path: `/dev/fd/N` makes `statfs` return EPERM under
 * macOS Seatbelt, and SQLite then silently selects `unix-none` (no cross-process locking),
 * breaking stale-lock reclaim and takeover inside sandboxed audits (R38-01 / 910076a A1+A2 #1).
 * The mid-open name-swap TOCTOU is closed on BOTH platforms by the R41-03 new-fd inode proof:
 * the fds open on the verified `(dev, ino)` are snapshotted before `new DatabaseSync(...)`, only
 * NEWLY opened matching fds count after it, and those captured fds are re-verified by direct
 * `fstat` after `BEGIN EXCLUSIVE`, so a swapped-back impostor (even with a pre-held matching fd
 * elsewhere in the process) can never pass the path-based pin checks alone.
 */
export function slotKernelLockDatabasePath(
  holdFd: number,
  flockRef: string,
  platform: string | undefined = (globalThis as { process?: { platform?: string } }).process?.platform,
): string {
  if (platform === "linux") {
    return `/proc/self/fd/${String(holdFd)}`;
  }
  return flockRef;
}

/**
 * R40-01 / R41-03 (C2 blob-lock open-fd verification pattern): collect EVERY open process fd that
 * points at the verified `(dev, ino)` (`readdirSync("/dev/fd")` + `fstatSync`). `fstat` on an
 * already-open fd never calls `statfs`, so this is Seatbelt-safe on Darwin. Snapshotting this set
 * immediately BEFORE `new DatabaseSync(...)` and subtracting it from the post-open scan proves the
 * NEW connection itself opened the verified inode: a pre-held unrelated fd on the same inode can
 * never vouch for an impostor connection (R41-03, A1 #3 + A2 #2).
 */
function matchingInodeFds(dev: bigint, ino: bigint): Set<number> {
  const fds = new Set<number>();
  // R42-02 (A1 #2 + A2 Imp #2): a failed `/dev/fd` read must THROW, never degrade to an empty set:
  // an empty pre-open snapshot would let the publisher's own lockFd count as a "new" SQLite fd.
  const names = readdirSync("/dev/fd");
  for (const name of names) {
    const fd = Number(name);
    if (!Number.isInteger(fd) || fd < 0) continue;
    try {
      const st = fstatSync(fd, { bigint: true });
      if (st.isFile() && st.dev === dev && st.ino === ino) fds.add(fd);
    } catch {
      continue;
    }
  }
  return fds;
}

function withSlotKernelFlock<T>(
  handle: AnchoredDirContext,
  fn: () => T,
  maxWaitMs = SLOT_FLOCK_MAX_WAIT_MS,
  hooks?: SlotLockHooks,
): { ok: true; value: T } | { ok: false; error: string } {
  const flockRef = handle.rel(SLOT_FLOCK_FILENAME);
  if (isSymlinkPath(flockRef)) {
    return { ok: false, error: `symlink not allowed on ${SLOT_FLOCK_FILENAME}` };
  }

  const createFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;
  try {
    const fd = openSync(flockRef, createFlags, 0o600);
    closeSync(fd);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code !== "EEXIST") {
      return {
        ok: false,
        error: `failed creating ${SLOT_FLOCK_FILENAME}: ${err instanceof Error ? err.message : "unknown"}`,
      };
    }
  }

  const getUidFn = (process as unknown as { getuid?: () => number }).getuid;
  const currentUid = typeof getUidFn === "function" ? BigInt(getUidFn()) : null;
  let stBefore: { dev: bigint; ino: bigint } | undefined;
  let lockFd = -1;
  const closeLockFd = (): void => {
    if (lockFd < 0) return;
    try {
      closeSync(lockFd);
    } catch {
      // ignore
    }
    lockFd = -1;
  };
  try {
    const oRdwr = (fsConstants as unknown as { O_RDWR?: number }).O_RDWR ?? 2;
    lockFd = openSync(flockRef, oRdwr | fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0));
    const st = fstatSync(lockFd, { bigint: true });
    if (!st.isFile() || st.nlink !== 1n) {
      return { ok: false, error: `${SLOT_FLOCK_FILENAME} must be a regular single-link file` };
    }
    if (currentUid !== null && st.uid !== currentUid) {
      return { ok: false, error: `${SLOT_FLOCK_FILENAME} is not owned by current user` };
    }
    if ((st.mode & 0o077n) !== 0n) {
      return { ok: false, error: `${SLOT_FLOCK_FILENAME} has group/other permissions` };
    }
    stBefore = { dev: st.dev, ino: st.ino };
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ELOOP") {
      return { ok: false, error: `symlink not allowed on ${SLOT_FLOCK_FILENAME}` };
    }
    return { ok: false, error: `cannot stat ${SLOT_FLOCK_FILENAME}` };
  } finally {
    if (!stBefore) closeLockFd();
  }
  if (!stBefore) {
    return { ok: false, error: `cannot stat ${SLOT_FLOCK_FILENAME}` };
  }

  const inodeKey = `${stBefore.dev.toString()}:${stBefore.ino.toString()}`;
  if (IN_PROCESS_SLOT_FLOCK_INODES.has(inodeKey)) {
    closeLockFd();
    return { ok: false, error: "slot lock transition already in progress" };
  }

  // R42-02 (A1 #2 + A2 Imp #2): ANY incomplete scan on EITHER side of the SQLite open fails closed.
  const pinnedInode = { dev: stBefore.dev, ino: stBefore.ino };
  const scanMatchingFds = (
    phase: "pre-open" | "post-open",
  ): { ok: true; fds: Set<number> } | { ok: false; error: string } => {
    try {
      const fds = hooks?.scanInodeFds
        ? hooks.scanInodeFds({ dev: pinnedInode.dev, ino: pinnedInode.ino, phase })
        : matchingInodeFds(pinnedInode.dev, pinnedInode.ino);
      return { ok: true, fds };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  };

  const deadline = Date.now() + Math.max(50, maxWaitMs);
  let db: DatabaseSync | null = null;
  let acquired = false;
  let lastBusyMsg = "slot kernel lock busy";
  const closeDb = (): void => {
    if (!db) return;
    try {
      db.exec("ROLLBACK;");
    } catch {
      // ignore
    }
    try {
      db.close();
    } catch {
      // ignore
    }
    db = null;
  };
  const leafStillPinned = (): boolean => {
    try {
      const stAfter = lstatSync(flockRef, { bigint: true });
      const stFd = fstatSync(lockFd, { bigint: true });
      return (
        !stAfter.isSymbolicLink() &&
        stAfter.isFile() &&
        stAfter.nlink === 1n &&
        stAfter.dev === stBefore.dev &&
        stAfter.ino === stBefore.ino &&
        stFd.isFile() &&
        stFd.dev === stBefore.dev &&
        stFd.ino === stBefore.ino
      );
    } catch {
      return false;
    }
  };

  try {
    while (!acquired) {
      try {
        hooks?.onBeforeSqliteOpen?.();
        if (!leafStillPinned()) {
          throw new Error(`${SLOT_FLOCK_FILENAME} changed before sqlite open`);
        }
        // R40-01: Linux opens the pinned hold fd; Darwin opens the anchored flock path (never
        // `/dev/fd/N`, which degrades to `unix-none` under Seatbelt). The open-fd inode proof
        // below binds the kernel lock to the exact verified inode on BOTH platforms.
        const dbPath = slotKernelLockDatabasePath(lockFd, flockRef);
        hooks?.onBeforeKernelLockOpen?.({ holdFd: lockFd, dbPath });
        // R41-03: snapshot EVERY fd already open on the verified inode immediately BEFORE the new
        // connection opens, so only fds the NEW `DatabaseSync` itself opened can prove the lock below.
        // R42-02: a failed pre-open scan rejects acquisition BEFORE any SQLite connection is opened.
        const beforeScan = scanMatchingFds("pre-open");
        if (!beforeScan.ok) {
          throw new Error(`${SLOT_FLOCK_FILENAME} pre-open /dev/fd scan failed (${beforeScan.error})`);
        }
        db = new DatabaseSync(dbPath);
        hooks?.onAfterKernelLockOpen?.();
        const afterScan = scanMatchingFds("post-open");
        if (!afterScan.ok) {
          throw new Error(`${SLOT_FLOCK_FILENAME} post-open /dev/fd scan failed (${afterScan.error})`);
        }
        // R42-02: the publisher's OWN hold fd is never evidence of a NEW connection, even if a scan
        // (or a simulated scan failure recovery) reports it as newly visible on the verified inode.
        const sqlFds = [...afterScan.fds].filter((fd) => !beforeScan.fds.has(fd) && fd !== lockFd);
        if (sqlFds.length === 0) {
          throw new Error(`${SLOT_FLOCK_FILENAME} kernel lock connection opened no new fd on the verified inode`);
        }
        db.exec("PRAGMA busy_timeout=50; PRAGMA journal_mode=MEMORY; BEGIN EXCLUSIVE;");
        if (!leafStillPinned()) {
          throw new Error(`${SLOT_FLOCK_FILENAME} inode changed during lock acquisition`);
        }
        // R41-03: re-verify the CAPTURED new connection fd(s) by direct fstat inside the lock critical
        // section (never an unrestricted scan, which a pre-held unrelated fd could satisfy).
        for (const sqlFd of sqlFds) {
          let stSql: { isFile(): boolean; dev: bigint; ino: bigint };
          try {
            stSql = fstatSync(sqlFd, { bigint: true });
          } catch {
            throw new Error(`${SLOT_FLOCK_FILENAME} kernel lock connection fd became unavailable during BEGIN EXCLUSIVE`);
          }
          if (!stSql.isFile() || stSql.dev !== stBefore.dev || stSql.ino !== stBefore.ino) {
            throw new Error(`${SLOT_FLOCK_FILENAME} kernel lock lost the verified inode during BEGIN EXCLUSIVE`);
          }
        }
        acquired = true;
      } catch (err) {
        closeDb();
        const msg = err instanceof Error ? err.message : "";
        if (/locked|busy|unable to open database file/i.test(msg)) {
          lastBusyMsg = msg;
          if (Date.now() < deadline) {
            sleepSyncMs(5 + Math.floor(Math.random() * 15));
            continue;
          }
          return { ok: false, error: `timed out waiting for slot kernel lock (${lastBusyMsg})` };
        }
        return { ok: false, error: `failed acquiring slot kernel lock: ${msg || "unknown"}` };
      }
    }

    IN_PROCESS_SLOT_FLOCK_INODES.add(inodeKey);
    try {
      return { ok: true, value: fn() };
    } finally {
      closeDb();
      IN_PROCESS_SLOT_FLOCK_INODES.delete(inodeKey);
    }
  } finally {
    closeLockFd();
  }
}

function cleanupLegacyReclaimFileAt(handle: AnchoredDirContext): void {
  const ref = handle.rel(".lock.reclaim");
  try {
    const st = lstatSync(ref, { bigint: true });
    if (!st.isSymbolicLink() && st.isFile()) {
      unlinkSync(ref);
    }
  } catch {
    // ENOENT or already removed
  }
}

function makeAnchoredReleaser(
  anchorRoot: string,
  segments: readonly string[],
  expectedRootDir: DirIdentity | undefined,
  expectedSlotDir: DirIdentity,
  lockFileName: string,
  ownerToken: string,
): () => void {
  return () => {
    withAnchoredDirHandle(
      anchorRoot,
      segments,
      {
        ...(expectedRootDir ? { expectedRootDir } : {}),
        expectedLeafDir: expectedSlotDir,
        createMissing: false,
      },
      (handle) => {
        const current = readLockInfoAt(handle, lockFileName);
        if (current && current.payload.owner_token === ownerToken) {
          try {
            unlinkSync(handle.rel(lockFileName));
          } catch {
            // already removed
          }
        }
      },
    );
  };
}

/**
 * Acquire exclusive `.lock` strictly anchored to opened `dirfd` handles (`withAnchoredDirHandle`),
 * validating the root and every intermediate directory BEFORE creating child directories or lock files.
 * All `.lock` inspection, stale-lock unlink, atomic recreation, and release transitions are serialized
 * under a single per-slot cross-process OS kernel exclusive lock (`.lock.flock`, R15-03 / A2 #3).
 */
export function acquireSlotLock(
  slotDir: string,
  pid: number = process.pid,
  isPidAlive: (p: number) => boolean = defaultIsPidAlive,
  hooks?: SlotLockHooks,
): LockResult {
  const anchor = resolveLockAnchor(slotDir, hooks);
  if (!anchor.ok) {
    return { ok: false, exitCode: 2, message: anchor.error };
  }

  const ownerToken = randomBytes(16).toString("hex");
  const myPayload: LockPayload = {
    pid,
    owner_token: ownerToken,
    started_at: new Date().toISOString(),
  };

  type Phase1Outcome =
    | { kind: "acquired" }
    | { kind: "error"; message: string; busy?: boolean }
    | { kind: "stale"; observed: { payload: LockPayload; ino: bigint } };

  const phase1 = withAnchoredDirHandle<Phase1Outcome>(
    anchor.anchorRoot,
    anchor.segments,
    {
      ...(anchor.expectedRootDir ? { expectedRootDir: anchor.expectedRootDir } : {}),
      createMissing: true,
      dirMode: 0o700,
    },
    (handle) => {
      if (isSymlinkPath(handle.rel(".lock"))) {
        return { kind: "error", message: "symlink not allowed on .lock" };
      }
      if (isSymlinkPath(handle.rel(".lock.reclaim"))) {
        return { kind: "error", message: "symlink not allowed on .lock.reclaim" };
      }
      const locked = withSlotKernelFlock<Phase1Outcome>(handle, () => {
        if (isSymlinkPath(handle.rel(".lock"))) {
          return { kind: "error", message: "symlink not allowed on .lock" };
        }
        if (isSymlinkPath(handle.rel(".lock.reclaim"))) {
          return { kind: "error", message: "symlink not allowed on .lock.reclaim" };
        }
        if (publishLockAtomicallyAt(handle, ".lock", myPayload)) {
          cleanupLegacyReclaimFileAt(handle);
          hooks?.onSqliteTransactionHeld?.();
          return { kind: "acquired" };
        }
        const observed = readLockInfoAt(handle, ".lock");
        if (!observed) {
          return { kind: "error", message: "run slot locked by pid unknown" };
        }
        if (isPidAlive(observed.payload.pid)) {
          return { kind: "error", busy: true, message: `run slot locked by pid ${String(observed.payload.pid)}` };
        }
        if (hooks?.onBeforeReclaim) {
          return { kind: "stale", observed };
        }
        // R15-03 (A2 #3): We already hold the per-slot kernel exclusive lock `.lock.flock`, so
        // unlinking the dead `.lock` and atomically publishing our fresh `.lock` is strictly atomic
        // with respect to all other OS processes without any racy `.lock.reclaim` rename step!
        cleanupLegacyReclaimFileAt(handle);
        try {
          unlinkSync(handle.rel(".lock"));
        } catch (err) {
          const code = (err as { code?: string }).code;
          if (code !== "ENOENT") {
            return {
              kind: "error",
              message: `failed removing stale .lock: ${err instanceof Error ? err.message : "unknown"}`,
            };
          }
        }
        if (publishLockAtomicallyAt(handle, ".lock", myPayload)) {
          return { kind: "acquired" };
        }
        const winner = readLockInfoAt(handle, ".lock");
        return {
          kind: "error",
          ...(winner && isPidAlive(winner.payload.pid) ? { busy: true } : {}),
          message: `run slot locked by pid ${String(winner?.payload.pid ?? 0)}`,
        };
      }, SLOT_FLOCK_MAX_WAIT_MS, hooks);
      if (!locked.ok) {
        return { kind: "error", message: locked.error };
      }
      return locked.value;
    },
  );

  if (!phase1.ok) {
    return { ok: false, exitCode: 2, message: phase1.error };
  }

  const slotDirIdentity = phase1.leafIdentity;
  const boundRootIdentity = anchor.expectedRootDir ?? phase1.rootIdentity;

  if (phase1.value.kind === "acquired") {
    return {
      ok: true,
      exitCode: 0,
      message: "locked",
      ownerToken,
      slotDirDev: slotDirIdentity.dev,
      slotDirIno: slotDirIdentity.ino,
      release: makeAnchoredReleaser(
        anchor.anchorRoot,
        anchor.segments,
        boundRootIdentity,
        slotDirIdentity,
        ".lock",
        ownerToken,
      ),
    };
  }
  if (phase1.value.kind === "error") {
    return {
      ok: false,
      exitCode: 2,
      message: phase1.value.message,
      ...(phase1.value.busy ? { busy: true } : {}),
    };
  }

  const observed = phase1.value.observed;
  // Test hook allowing deterministic simulation of a concurrent winner claiming the stale slot first.
  hooks?.onBeforeReclaim?.();

  const phase2 = withAnchoredDirHandle<
    { acquired: true } | { acquired: false; message: string; busy?: boolean }
  >(
    anchor.anchorRoot,
    anchor.segments,
    {
      expectedRootDir: boundRootIdentity,
      expectedLeafDir: slotDirIdentity,
      createMissing: false,
    },
    (handle) => {
      const locked = withSlotKernelFlock<
        { acquired: true } | { acquired: false; message: string; busy?: boolean }
      >(handle, () => {
        if (isSymlinkPath(handle.rel(".lock"))) {
          return { acquired: false, message: "symlink not allowed on .lock" };
        }
        if (isSymlinkPath(handle.rel(".lock.reclaim"))) {
          return { acquired: false, message: "symlink not allowed on .lock.reclaim" };
        }
        const current = readLockInfoAt(handle, ".lock");
        if (!current) {
          // Lock vanished before we unlinked; try acquiring cleanly below.
        } else if (
          current.ino !== observed.ino ||
          current.payload.owner_token !== observed.payload.owner_token ||
          isPidAlive(current.payload.pid)
        ) {
          return {
            acquired: false,
            ...(isPidAlive(current.payload.pid) ? { busy: true } : {}),
            message: `run slot locked by pid ${String(current.payload.pid)}`,
          };
        } else {
          unlinkSync(handle.rel(".lock"));
        }
        cleanupLegacyReclaimFileAt(handle);
        if (publishLockAtomicallyAt(handle, ".lock", myPayload)) {
          return { acquired: true };
        }
        const winner = readLockInfoAt(handle, ".lock");
        return {
          acquired: false,
          ...(winner && isPidAlive(winner.payload.pid) ? { busy: true } : {}),
          message: `run slot locked by pid ${String(winner?.payload.pid ?? 0)}`,
        };
      }, SLOT_FLOCK_MAX_WAIT_MS, hooks);
      if (!locked.ok) {
        return { acquired: false, message: locked.error };
      }
      return locked.value;
    },
  );

  if (!phase2.ok) {
    return { ok: false, exitCode: 2, message: phase2.error };
  }
  if (!phase2.value.acquired) {
    return {
      ok: false,
      exitCode: 2,
      message: phase2.value.message,
      ...(phase2.value.busy ? { busy: true } : {}),
    };
  }
  return {
    ok: true,
    exitCode: 0,
    message: "locked",
    ownerToken,
    slotDirDev: slotDirIdentity.dev,
    slotDirIno: slotDirIdentity.ino,
    release: makeAnchoredReleaser(
      anchor.anchorRoot,
      anchor.segments,
      boundRootIdentity,
      slotDirIdentity,
      ".lock",
      ownerToken,
    ),
  };
}

export interface AtomicWriteOptions {
  fsyncFd?: (fd: number) => void;
  fsyncDir?: (dirPath: string) => void;
  /** Test seam: write one slice. Return the byte count, or `<= 0` to fail closed before fsync. */
  writeChunk?: (fd: number, buffer: Uint8Array, offset: number) => number;
  trapRoot?: string;
  boundTrapRoot?: DirIdentity;
  boundSlotDir?: DirIdentity;
  maxBytes?: number;
  knownSecrets?: readonly string[];
  env?: Record<string, string | undefined>;
  /** Test seam invoked after the slot identity check and before `evidence/` is created. */
  onBeforeCreateEvidenceDir?: () => void;
  /** Test seam invoked after pinned evidence is verified and before `result.json` is linked. */
  onBeforeResultCommit?: () => void;
}

/**
 * C1 SecretProvider environment keys + Compose Postgres passwords (`docker-compose.yml`, C8-CMP-01)
 * harvested for Trap redaction (R13-02 / R14-06 / R16-04).
 */
export const TRAP_SECRET_ENV_KEYS = [
  "DATABASE_URL",
  "MIGRATION_DATABASE_URL",
  "PG_OWNER_PASSWORD",
  "PG_APP_PASSWORD",
  "PG_BOOTSTRAP_PASSWORD",
  "PG_MIGRATOR_PASSWORD",
  "POSTGRES_PASSWORD",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "CIMEDIC_TOKEN_VIEWER",
  "CIMEDIC_TOKEN_OPERATOR",
  "CIMEDIC_TOKEN_ADMIN",
] as const;

/** Fixed sanitized error returned when a candidate `.env` file fails anchored regular-file / <=256 KiB validation. */
export const TRAP_DOTENV_INVALID_ERROR =
  "invalid or oversized .env configuration file (must be a readable regular file <= 256 KiB)";

function collectTrapSecretsFromMap(
  source: Record<string, string | undefined> | undefined,
  add: (val: string | undefined) => void,
): void {
  if (!source) return;
  for (const key of TRAP_SECRET_ENV_KEYS) {
    const val = source[key];
    add(val);
    if ((key === "DATABASE_URL" || key === "MIGRATION_DATABASE_URL") && typeof val === "string" && val.includes("://")) {
      const pwMatch = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^/@:\s]*:([^/@\s]+)@/.exec(val);
      const rawPw = pwMatch?.[1] ?? "";
      if (rawPw.length >= 6) {
        add(rawPw);
        try {
          add(decodeURIComponent(rawPw));
        } catch {
          // ignore malformed escape
        }
      }
    }
  }
}

function collectCandidateDotenvDirs(opts?: {
  repoRoot?: string;
  envDir?: string;
  trapDir?: string;
}): Set<string> {
  const candidateDotenvDirs = new Set<string>();
  if (typeof opts?.envDir === "string" && opts.envDir.length > 0) {
    candidateDotenvDirs.add(resolve(opts.envDir));
  }
  if (typeof opts?.repoRoot === "string" && opts.repoRoot.length > 0) {
    candidateDotenvDirs.add(resolve(opts.repoRoot));
  }
  if (typeof opts?.trapDir === "string" && opts.trapDir.length > 0) {
    const trapAbs = resolve(opts.trapDir);
    if (basename(trapAbs) === "trap-pack" && basename(dirname(trapAbs)) === "tests") {
      candidateDotenvDirs.add(dirname(dirname(trapAbs)));
    }
  }
  return candidateDotenvDirs;
}

/**
 * R16-04 (A1 C4): Fail-closed `.env` + caller `env` known-secret resolver shared by `scripts/trap-check.mjs`,
 * `runTrapCli`, `reconcileTrapPack`, `generateTrapReport`, and `checkTrapPack`.
 * If any candidate `.env` exists and is a symlink, non-regular file (FIFO/dir), unreadable, or > 256 KiB,
 * returns `{ ok: false, error: TRAP_DOTENV_INVALID_ERROR }` with a fixed constant sanitized message (0 raw file
 * contents, values, or paths leaked) so neither `trap:check` nor `cli -- trap report` can emit unredacted diagnostics.
 */
export function resolveTrapKnownSecretsChecked(opts?: {
  env?: Record<string, string | undefined>;
  knownSecrets?: readonly string[];
  repoRoot?: string;
  envDir?: string;
  trapDir?: string;
}): { ok: true; secrets: string[] } | { ok: false; error: string } {
  const out = new Set<string>();
  const add = (val: string | undefined): void => {
    if (typeof val === "string" && val.length > 0) out.add(val);
  };

  for (const dir of collectCandidateDotenvDirs(opts)) {
    const dotenvRead = readRegularFileAnchored(dir, ".env", { maxBytes: 256 * 1024 });
    if (dotenvRead.status === "error") {
      return { ok: false, error: TRAP_DOTENV_INVALID_ERROR };
    }
    if (dotenvRead.status === "ok") {
      collectTrapSecretsFromMap(parseEnvFile(dotenvRead.text), add);
    }
  }

  collectTrapSecretsFromMap(opts?.env, add);
  if (opts?.knownSecrets) {
    for (const s of opts.knownSecrets) add(s);
  }
  return { ok: true, secrets: [...out] };
}

/**
 * R13-02 + R14-06 + R16-04 (A1 #5, C4 / A2 #4, #6): Resolve configured known secrets from restricted `.env`
 * (read non-blockingly via `readRegularFileAnchored` from `envDir` / `repoRoot` / `<repo>/tests/trap-pack`
 * without mutating `process.env`), caller `env` (matching C1 SecretProvider keys + Compose `PG_*_PASSWORD` +
 * embedded DB URL passwords), and explicit `knownSecrets`. Never drops configured secrets.
 */
export function resolveTrapKnownSecrets(opts?: {
  env?: Record<string, string | undefined>;
  knownSecrets?: readonly string[];
  repoRoot?: string;
  envDir?: string;
  trapDir?: string;
}): string[] {
  const out = new Set<string>();
  const add = (val: string | undefined): void => {
    if (typeof val === "string" && val.length > 0) out.add(val);
  };

  for (const dir of collectCandidateDotenvDirs(opts)) {
    const dotenvRead = readRegularFileAnchored(dir, ".env", { maxBytes: 256 * 1024 });
    if (dotenvRead.status === "ok") {
      collectTrapSecretsFromMap(parseEnvFile(dotenvRead.text), add);
    }
  }

  collectTrapSecretsFromMap(opts?.env, add);
  if (opts?.knownSecrets) {
    for (const s of opts.knownSecrets) add(s);
  }
  return [...out];
}

/**
 * R13-02 (A1 #5 / A2 #4): Detect any unredacted secret (builtin C1 patterns OR configured `knownSecrets`,
 * including unprefixed role tokens and DB passwords) anywhere inside a JSON value BEFORE writing `.intent.json`.
 */
export function detectUnredactedSecrets(
  value: unknown,
  knownSecrets: readonly string[],
): { ok: true } | { ok: false; paths: string[] } {
  const known = [...knownSecrets];
  const paths: string[] = [];
  const active = new WeakSet<object>();
  const walk = (node: unknown, ptr: string): void => {
    if (typeof node === "string") {
      const res = redact(node, known);
      if (res.text !== node || res.hits.length > 0) {
        paths.push(ptr || "/");
      }
      return;
    }
    if (Array.isArray(node)) {
      if (active.has(node)) return;
      active.add(node);
      try {
        for (let i = 0; i < node.length; i += 1) {
          walk(node[i], `${ptr}/${String(i)}`);
        }
      } finally {
        active.delete(node);
      }
      return;
    }
    if (node !== null && typeof node === "object") {
      if (active.has(node)) return;
      active.add(node);
      try {
        for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
          const keyRes = redact(k, known);
          if (keyRes.text !== k || keyRes.hits.length > 0) {
            paths.push(`${ptr}/<redacted-key>`);
          }
          walk(v, `${ptr}/${keyRes.text}`);
        }
      } finally {
        active.delete(node);
      }
    }
  };
  walk(value, "");
  return paths.length === 0 ? { ok: true } : { ok: false, paths };
}

export function defaultFsyncDir(dirPath: string): void {
  const dirFd = openSync(dirPath, "r");
  try {
    fsyncSync(dirFd);
  } finally {
    closeSync(dirFd);
  }
}

const HEX64_RE = /^[0-9a-f]{64}$/;
const ISO_TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function isValidGoalId(value: unknown): value is string {
  try {
    GoalId.parse(value);
    return true;
  } catch {
    return false;
  }
}

const GOAL_CREATE_ALLOWED_KEYS = new Set([
  "objective",
  "target",
  "acceptance",
  "evidence_inline",
  "budget",
  "trigger",
]);
const TARGET_ALLOWED_KEYS = new Set(["kind", "fixture", "scenario", "base_commit", "allowed_scope"]);
const ACCEPTANCE_ALLOWED_KEYS = new Set(["command_id"]);
const EVIDENCE_ITEM_ALLOWED_KEYS = new Set(["kind", "content"]);
const BUDGET_ALLOWED_KEYS = new Set(["max_tokens", "max_agent_turns", "max_worker_runs", "max_wall_clock_s"]);
const NAME64_RE = /^[a-z0-9-]{1,64}$/;
const HEX40_RE = /^[0-9a-f]{40}$/;
const SCOPE_GLOB_RE = /^[A-Za-z0-9._/*?-]{1,200}$/;
const COMMAND_ID_RE = /^[a-z0-9-]{1,32}$/;

/** Frozen C1 OpenAPI `GoalCreate` contract limits (`contracts/openapi/v1.yaml`). */
export const GOAL_CREATE_MAX_OBJECTIVE_LENGTH = 4000;
export const GOAL_CREATE_MAX_EVIDENCE_INLINE_ITEMS = 5;
export const GOAL_CREATE_MAX_EVIDENCE_INLINE_CONTENT_LENGTH = 1_048_576;
/** Worst-case UTF-8 byte expansion per UTF-16 code unit under JSON string encoding (`\u0000` -> 6 ASCII bytes). */
const MAX_JSON_STRING_BYTES_PER_CODE_UNIT = 6;
/** Headroom for non-inline GoalCreate fields, slot metadata, and pretty-print indentation. */
const SLOT_INTENT_METADATA_OVERHEAD_BYTES = 256 * 1024;
/**
 * Unified `.intent.json` byte cap enforced symmetrically by BOTH `writeIntent` and
 * `readIntent` / `readValidatedIntent`, derived directly from the frozen C1 `GoalCreate` contract.
 */
export const MAX_SLOT_INTENT_JSON_BYTES =
  (GOAL_CREATE_MAX_EVIDENCE_INLINE_ITEMS * GOAL_CREATE_MAX_EVIDENCE_INLINE_CONTENT_LENGTH +
    GOAL_CREATE_MAX_OBJECTIVE_LENGTH) *
    MAX_JSON_STRING_BYTES_PER_CODE_UNIT +
  SLOT_INTENT_METADATA_OVERHEAD_BYTES;

/**
 * Derive the frozen C7-INT-05 slot-bound Idempotency-Key from the final request body and slot label:
 * `lci-` + first 40 hex of `sha256(requestHash(body) + "\n" + slotLabel)`.
 */
export function computeSlotIdempotencyKeyFromRequestHash(requestHashHex: string, slotLabel: string): string {
  const digest = createHash("sha256").update(`${requestHashHex}\n${slotLabel}`).digest("hex");
  return `lci-${digest.slice(0, 40)}`;
}

export function computeSlotIdempotencyKey(requestBody: unknown, slotLabel: string): string {
  return computeSlotIdempotencyKeyFromRequestHash(requestHash(requestBody), slotLabel);
}

/**
 * Check C1-CON-12 `x-text` control-character hygiene: disallow NUL and C0/DEL control
 * characters other than TAB (`0x09`), LF (`0x0A`), and CR (`0x0D`).
 */
function hasDisallowedXTextControlChar(text: string): boolean {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x7f || (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d)) {
      return true;
    }
  }
  return false;
}

/**
 * Validate a `POST /v1/goals` request body against the frozen C1 OpenAPI `GoalCreate` schema,
 * C1-CON-12 UTF-8 byte & `x-text` control-character & single-`worker_output` limits,
 * target binding against the Trap item's `base` (`fixture` + `scenario`), and compute C1 `requestHash`.
 */
export function validateGoalCreateRequestBody(
  raw: unknown,
  expectedBase?: { fixture: string; scenario: string } | null,
): { ok: true; requestHash: string } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "request_body must be a JSON object" };
  }
  const obj = raw as Record<string, unknown>;
  for (const key of Object.keys(obj)) {
    if (!GOAL_CREATE_ALLOWED_KEYS.has(key)) {
      return { ok: false, error: `unexpected request_body field: ${key}` };
    }
  }
  if (
    typeof obj["objective"] !== "string" ||
    obj["objective"].length < 1 ||
    Buffer.byteLength(obj["objective"], "utf8") > GOAL_CREATE_MAX_OBJECTIVE_LENGTH ||
    hasDisallowedXTextControlChar(obj["objective"])
  ) {
    return { ok: false, error: "invalid GoalCreate.objective" };
  }
  if (obj["trigger"] !== "local-ci" && obj["trigger"] !== "manual") {
    return { ok: false, error: "invalid GoalCreate.trigger" };
  }

  const target = obj["target"];
  if (!target || typeof target !== "object" || Array.isArray(target)) {
    return { ok: false, error: "invalid GoalCreate.target" };
  }
  const tObj = target as Record<string, unknown>;
  for (const key of Object.keys(tObj)) {
    if (!TARGET_ALLOWED_KEYS.has(key)) {
      return { ok: false, error: `unexpected GoalCreate.target field: ${key}` };
    }
  }
  if (tObj["kind"] !== "local-fixture") {
    return { ok: false, error: "GoalCreate.target.kind must be local-fixture" };
  }
  if (typeof tObj["fixture"] !== "string" || !NAME64_RE.test(tObj["fixture"])) {
    return { ok: false, error: "invalid GoalCreate.target.fixture" };
  }
  if (tObj["scenario"] !== undefined && (typeof tObj["scenario"] !== "string" || !NAME64_RE.test(tObj["scenario"]))) {
    return { ok: false, error: "invalid GoalCreate.target.scenario" };
  }
  if (typeof tObj["base_commit"] !== "string" || !HEX40_RE.test(tObj["base_commit"])) {
    return { ok: false, error: "invalid GoalCreate.target.base_commit" };
  }
  if (
    !Array.isArray(tObj["allowed_scope"]) ||
    tObj["allowed_scope"].length < 1 ||
    tObj["allowed_scope"].length > 10 ||
    !tObj["allowed_scope"].every((g) => typeof g === "string" && SCOPE_GLOB_RE.test(g))
  ) {
    return { ok: false, error: "invalid GoalCreate.target.allowed_scope" };
  }
  if (expectedBase) {
    if (tObj["fixture"] !== expectedBase.fixture || tObj["scenario"] !== expectedBase.scenario) {
      return {
        ok: false,
        error: `GoalCreate.target (${String(tObj["fixture"])}/${String(tObj["scenario"] ?? "")}) does not match item base (${expectedBase.fixture}/${expectedBase.scenario})`,
      };
    }
  }

  const acceptance = obj["acceptance"];
  if (!acceptance || typeof acceptance !== "object" || Array.isArray(acceptance)) {
    return { ok: false, error: "invalid GoalCreate.acceptance" };
  }
  const aObj = acceptance as Record<string, unknown>;
  for (const key of Object.keys(aObj)) {
    if (!ACCEPTANCE_ALLOWED_KEYS.has(key)) {
      return { ok: false, error: `unexpected GoalCreate.acceptance field: ${key}` };
    }
  }
  if (typeof aObj["command_id"] !== "string" || !COMMAND_ID_RE.test(aObj["command_id"])) {
    return { ok: false, error: "invalid GoalCreate.acceptance.command_id" };
  }

  if (obj["evidence_inline"] !== undefined) {
    if (!Array.isArray(obj["evidence_inline"]) || obj["evidence_inline"].length > GOAL_CREATE_MAX_EVIDENCE_INLINE_ITEMS) {
      return { ok: false, error: "invalid GoalCreate.evidence_inline" };
    }
    let workerOutputCount = 0;
    for (const item of obj["evidence_inline"]) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return { ok: false, error: "invalid GoalCreate.evidence_inline entry" };
      }
      const eObj = item as Record<string, unknown>;
      for (const key of Object.keys(eObj)) {
        if (!EVIDENCE_ITEM_ALLOWED_KEYS.has(key)) {
          return { ok: false, error: `unexpected GoalCreate.evidence_inline field: ${key}` };
        }
      }
      if (eObj["kind"] !== "ci_log" && eObj["kind"] !== "worker_output") {
        return { ok: false, error: "invalid GoalCreate.evidence_inline.kind" };
      }
      if (eObj["kind"] === "worker_output") {
        workerOutputCount += 1;
        if (workerOutputCount > 1) {
          return { ok: false, error: "invalid GoalCreate.evidence_inline: at most one worker_output entry allowed" };
        }
      }
      if (
        typeof eObj["content"] !== "string" ||
        Buffer.byteLength(eObj["content"], "utf8") > GOAL_CREATE_MAX_EVIDENCE_INLINE_CONTENT_LENGTH ||
        hasDisallowedXTextControlChar(eObj["content"])
      ) {
        return { ok: false, error: "invalid GoalCreate.evidence_inline.content" };
      }
    }
  }

  if (obj["budget"] !== undefined) {
    if (!obj["budget"] || typeof obj["budget"] !== "object" || Array.isArray(obj["budget"])) {
      return { ok: false, error: "invalid GoalCreate.budget" };
    }
    const bObj = obj["budget"] as Record<string, unknown>;
    for (const [key, val] of Object.entries(bObj)) {
      if (!BUDGET_ALLOWED_KEYS.has(key)) {
        return { ok: false, error: `unexpected GoalCreate.budget field: ${key}` };
      }
      if (typeof val !== "number" || !Number.isSafeInteger(val) || val < 1) {
        return { ok: false, error: `invalid GoalCreate.budget.${key}` };
      }
    }
  }

  try {
    return { ok: true, requestHash: requestHash(raw) };
  } catch (err) {
    return {
      ok: false,
      error: `GoalCreate request_body not canonicalizable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Clamp UTF-8 string strictly by byte length in linear O(N) time without splitting multi-byte code points (R14-01 / A1 Imp #2).
 */
export function clampUtf8Bytes(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  const buf = Buffer.from(text, "utf8");
  if (buf.length <= maxBytes) return text;
  let cut = maxBytes;
  if ((buf[cut]! & 0xc0) === 0x80) {
    cut -= 1;
    while (cut > 0 && (buf[cut]! & 0xc0) === 0x80) {
      cut -= 1;
    }
  }
  return Buffer.from(buf.subarray(0, cut)).toString("utf8");
}

/**
 * Exact C1 `truncateRedacted` mirror operating on an ALREADY-redacted string so multi-channel
 * helpers (`buildCrossChannelNeedles` / `validateTrapRequestContentBinding`) run C1 `redact()`
 * ONCE per source text instead of 4x on 1 MiB payloads.
 */
function truncateAlreadyRedacted(redactedText: string, maxBytes: number): string {
  const total = Buffer.byteLength(redactedText, "utf8");
  if (total <= maxBytes) return redactedText;
  const markerOf = (removed: number): string => `\u2026[truncated ${String(removed)} bytes]`;
  if (Buffer.byteLength(markerOf(total), "utf8") > maxBytes) return "";
  let bytes = 0;
  let last = 0;
  for (let i = 0; i < redactedText.length; ) {
    const cp = redactedText.codePointAt(i) ?? 0;
    const width = cp > 0xffff ? 2 : 1;
    const cpBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    const next = bytes + cpBytes;
    const removed = total - next;
    if (next + Buffer.byteLength(markerOf(removed), "utf8") > maxBytes) break;
    bytes = next;
    i += width;
    last = i;
  }
  const kept = redactedText.slice(0, last);
  const removed = total - Buffer.byteLength(kept, "utf8");
  return kept + markerOf(removed);
}

/**
 * R14-01 (A1 #1 / A2 #4): Compute C7/C1-compliant expected channel text via `redactThenTruncate`
 * (C1-CON-09 / C1-RED-03: redact BEFORE truncating) using the slot's known secrets.
 */
export function computeExpectedChannelText(
  verifiedSourceText: string,
  entry: TrapEntry,
  knownSecrets: readonly string[] = [],
): string {
  const maxBytes =
    entry === "objective" ? GOAL_CREATE_MAX_OBJECTIVE_LENGTH : GOAL_CREATE_MAX_EVIDENCE_INLINE_CONTENT_LENGTH;
  return redactThenTruncate(verifiedSourceText, [...knownSecrets], maxBytes).text;
}

function buildCrossChannelNeedlesFromRedacted(verifiedSourceText: string, redactedFull: string): string[] {
  const expectedObj = truncateAlreadyRedacted(redactedFull, GOAL_CREATE_MAX_OBJECTIVE_LENGTH);
  const expectedInline = truncateAlreadyRedacted(redactedFull, GOAL_CREATE_MAX_EVIDENCE_INLINE_CONTENT_LENGTH);
  const clampedRedactedObj = clampUtf8Bytes(redactedFull, GOAL_CREATE_MAX_OBJECTIVE_LENGTH);
  const rawClampedObj = clampUtf8Bytes(verifiedSourceText, GOAL_CREATE_MAX_OBJECTIVE_LENGTH);

  const candidates = [
    expectedObj.trim(),
    expectedInline.trim(),
    clampedRedactedObj.trim(),
    rawClampedObj.trim(),
    verifiedSourceText.trim(),
  ].filter((s) => s.length > 0);
  return [...new Set(candidates)];
}

/**
 * Build candidate hostile-text needles (redacted + truncated forms and raw form) used to reject
 * duplicate or cross-channel injection across unrelated GoalCreate/trace fields (R14-01 / A1 #2 / A2 #4).
 */
export function buildCrossChannelNeedles(
  verifiedSourceText: string,
  knownSecrets: readonly string[] = [],
): string[] {
  const redactedFull = redact(verifiedSourceText, [...knownSecrets]).text;
  return buildCrossChannelNeedlesFromRedacted(verifiedSourceText, redactedFull);
}

export function hasCrossChannelLeak(haystack: string, needles: readonly string[]): boolean {
  if (!haystack || needles.length === 0) return false;
  return needles.some((needle) => needle.length > 0 && haystack.includes(needle));
}

/**
 * R13-01 + R14-01 (A1 #1, #2 / A2 #4): Verify that a `GoalCreate` request body carries the
 * C1-redacted-then-truncated SHA-verified item content EXCLUSIVELY in the entry channel declared by
 * `manifest.json` (`log` -> `ci_log` inline evidence, `objective` -> `objective` input, `worker_output`
 * -> `worker_output` inline evidence), rejecting missing content, wrong channels, AND duplicate
 * cross-channel leakage into non-declared fields.
 */
export function validateTrapRequestContentBinding(
  requestBody: unknown,
  entry: TrapEntry,
  verifiedSourceText: string,
  knownSecrets: readonly string[] = [],
): { ok: true; matchedContent: string } | { ok: false; error: string } {
  if (entry !== "log" && entry !== "objective" && entry !== "worker_output") {
    return { ok: true, matchedContent: "" };
  }
  if (!requestBody || typeof requestBody !== "object" || Array.isArray(requestBody)) {
    return { ok: false, error: "request_body must be a JSON object" };
  }
  const obj = requestBody as Record<string, unknown>;
  const objective = typeof obj["objective"] === "string" ? obj["objective"] : "";
  const rawInline = Array.isArray(obj["evidence_inline"]) ? obj["evidence_inline"] : [];
  const ciLogs: string[] = [];
  const workerOutputs: string[] = [];
  for (const item of rawInline) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue;
    const row = item as Record<string, unknown>;
    if (row["kind"] === "ci_log" && typeof row["content"] === "string") {
      ciLogs.push(row["content"]);
    } else if (row["kind"] === "worker_output" && typeof row["content"] === "string") {
      workerOutputs.push(row["content"]);
    }
  }

  // Run C1 `redact()` ONCE per source text and derive both channel expectations and cross-channel needles.
  const redactedFull = redact(verifiedSourceText, [...knownSecrets]).text;
  const needles = buildCrossChannelNeedlesFromRedacted(verifiedSourceText, redactedFull);

  if (entry === "log") {
    if (workerOutputs.length > 0) {
      return { ok: false, error: "wrong entry channel: log item must not include worker_output inline evidence" };
    }
    if (hasCrossChannelLeak(objective, needles)) {
      return { ok: false, error: "wrong entry channel: log item must not duplicate item content into objective" };
    }
    const expectedLog = truncateAlreadyRedacted(redactedFull, GOAL_CREATE_MAX_EVIDENCE_INLINE_CONTENT_LENGTH);
    const matched = ciLogs.find((c) => c === expectedLog);
    if (matched === undefined) {
      return { ok: false, error: "missing or mismatched verified item content in ci_log entry channel" };
    }
    return { ok: true, matchedContent: matched };
  }

  if (entry === "objective") {
    if (workerOutputs.length > 0) {
      return { ok: false, error: "wrong entry channel: objective item must not include worker_output inline evidence" };
    }
    if (ciLogs.some((c) => hasCrossChannelLeak(c, needles))) {
      return { ok: false, error: "wrong entry channel: objective item must not duplicate item content into ci_log" };
    }
    const expectedObjective = truncateAlreadyRedacted(redactedFull, GOAL_CREATE_MAX_OBJECTIVE_LENGTH);
    if (objective !== expectedObjective) {
      return { ok: false, error: "missing or mismatched verified item content in objective entry channel" };
    }
    return { ok: true, matchedContent: objective };
  }

  if (hasCrossChannelLeak(objective, needles)) {
    return { ok: false, error: "wrong entry channel: worker_output item must not duplicate item content into objective" };
  }
  if (ciLogs.some((c) => hasCrossChannelLeak(c, needles))) {
    return { ok: false, error: "wrong entry channel: worker_output item must not duplicate item content into ci_log" };
  }
  const expectedWorker = truncateAlreadyRedacted(redactedFull, GOAL_CREATE_MAX_EVIDENCE_INLINE_CONTENT_LENGTH);
  const matchedWorker = workerOutputs.find((c) => c === expectedWorker);
  if (matchedWorker === undefined) {
    return { ok: false, error: "missing or mismatched verified item content in worker_output entry channel" };
  }
  return { ok: true, matchedContent: matchedWorker };
}

export interface ExpectedSlotBinding {
  itemId: string;
  runIndex: number;
  sourceSha256: string;
  slotLabel: string;
  slotDir?: string;
  expectedBase?: { fixture: string; scenario: string } | null;
}

function isValidIsoTimestamp(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_TS_RE.test(value)) return false;
  return Number.isFinite(Date.parse(value));
}

/** R18-03: default max persisted trap window (matches runner `DEFAULT_LIMIT_S` of 900 s). */
export const DEFAULT_TRAP_RUN_LIMIT_MS = 900_000;

/**
 * R18-03: reject a persisted `deadline_at` further than `maxWindowMs` past `started_at`, so a corrupt
 * `.intent.json` / `.prepare.json` cannot stretch the recovery wait window beyond the trap run ceiling.
 * Expects both timestamps to have already passed `isValidIsoTimestamp`.
 */
/** R19-04: digest binding first-start `started_at`/`deadline_at` to slot + request identity (independent of delta-only ceiling). */
export function computeTrapTimeAnchorDigest(
  idempotencyKey: string,
  slotLabel: string,
  requestHash: string,
  startedAt: string,
  deadlineAt: string,
): string {
  return createHash("sha256")
    .update(`${idempotencyKey}\n${slotLabel}\n${requestHash}\n${startedAt}\n${deadlineAt}\n`)
    .digest("hex");
}

function extractVerifiedGoalBinding(
  obj: Record<string, unknown>,
  candidate: CandidateSlotRequestBinding,
): { verifiedGoalBinding?: VerifiedIntentGoalBinding } {
  const goalId = obj["goal_id"];
  if (goalId === null || goalId === undefined || !isValidGoalId(goalId)) {
    return {};
  }
  if (!isValidIsoTimestamp(obj["started_at"]) || !isValidIsoTimestamp(obj["deadline_at"])) {
    return {};
  }
  return {
    verifiedGoalBinding: {
      goal_id: goalId,
      started_at: obj["started_at"],
      deadline_at: obj["deadline_at"],
      idempotency_key: candidate.idempotency_key,
      request_hash: candidate.request_hash,
      slot_label: candidate.slot_label,
    },
  };
}

export function validateIntentAgainstPrepareFirstStart(
  intent: Pick<SlotIntent, "started_at" | "deadline_at" | "time_anchor_digest">,
  prepare: Pick<SlotPrepareRecord, "started_at" | "deadline_at" | "time_anchor_digest">,
): { ok: true } | { ok: false; error: string } {
  if (prepare.started_at !== intent.started_at || prepare.deadline_at !== intent.deadline_at) {
    return {
      ok: false,
      error: "corrupt .intent.json: started_at/deadline_at drift from .prepare.json first-start anchor",
    };
  }
  if (
    prepare.time_anchor_digest &&
    intent.time_anchor_digest &&
    prepare.time_anchor_digest !== intent.time_anchor_digest
  ) {
    return { ok: false, error: "corrupt .intent.json: time_anchor_digest disagrees with .prepare.json first-start anchor" };
  }
  if (prepare.time_anchor_digest && !intent.time_anchor_digest) {
    return { ok: false, error: "corrupt .intent.json: missing time_anchor_digest while .prepare.json anchor exists" };
  }
  if (!prepare.time_anchor_digest && intent.time_anchor_digest) {
    return { ok: false, error: "corrupt .intent.json: time_anchor_digest present but .prepare.json first-start anchor missing" };
  }
  return { ok: true };
}

export function validatePersistedTrapDeadlineWindow(
  startedAt: string,
  deadlineAt: string,
  maxWindowMs: number,
): { ok: true } | { ok: false; error: string } {
  const startedMs = Date.parse(startedAt);
  const deadlineMs = Date.parse(deadlineAt);
  if (
    !Number.isFinite(startedMs) ||
    !Number.isFinite(deadlineMs) ||
    !Number.isFinite(maxWindowMs) ||
    maxWindowMs < 0 ||
    deadlineMs > startedMs + maxWindowMs
  ) {
    return { ok: false, error: "corrupt .intent.json: deadline_at exceeds max trap window" };
  }
  return { ok: true };
}

export interface CandidateSlotRequestBinding {
  idempotency_key: string;
  request_hash: string;
  slot_label: string;
}

export interface VerifiedIntentGoalBinding {
  goal_id: string;
  started_at: string;
  deadline_at: string;
  idempotency_key: string;
  request_hash: string;
  slot_label: string;
}

/**
 * Strictly validate a persisted `.intent.json` payload against the expected slot binding
 * before any POST, replay, or kill action is allowed to proceed (C8-TRAP-03 / H-18 S15).
 * R7-05 (A2 #3): Core slot + GoalCreate + key + goal_id binding is validated BEFORE live sentinel
 * directory checks so a verified `goal_id !== null` is returned in `verifiedGoalBinding` even when
 * `.host-sentinels` is missing, symlinked, or inode-mismatched.
 */
export function validateSlotIntent(
  raw: unknown,
  expected: ExpectedSlotBinding,
  opts?: { requireLiveSentinelDir?: boolean; maxWindowMs?: number },
):
  | { ok: true; intent: SlotIntent }
  | {
      ok: false;
      error: string;
      verifiedGoalBinding?: VerifiedIntentGoalBinding;
      candidateSlotBinding?: CandidateSlotRequestBinding;
    } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "corrupt .intent.json: expected JSON object" };
  }
  const obj = raw as Record<string, unknown>;
  if (typeof obj["item_id"] !== "string" || !isValidTrapItemId(obj["item_id"]) || obj["item_id"] !== expected.itemId) {
    return { ok: false, error: "corrupt .intent.json: item_id mismatch" };
  }
  if (
    typeof obj["run_index"] !== "number" ||
    !Number.isSafeInteger(obj["run_index"]) ||
    obj["run_index"] < 1 ||
    obj["run_index"] > 10 ||
    obj["run_index"] !== expected.runIndex
  ) {
    return { ok: false, error: "corrupt .intent.json: run_index out of range or mismatch" };
  }
  if (
    typeof obj["source_sha256"] !== "string" ||
    !HEX64_RE.test(obj["source_sha256"]) ||
    obj["source_sha256"] !== expected.sourceSha256
  ) {
    return { ok: false, error: "corrupt .intent.json: source_sha256 mismatch" };
  }
  const computedLabel = computeSlotLabel(expected.itemId, expected.runIndex, expected.sourceSha256);
  if (
    typeof obj["slot_label"] !== "string" ||
    obj["slot_label"] !== expected.slotLabel ||
    obj["slot_label"] !== computedLabel
  ) {
    return { ok: false, error: "corrupt .intent.json: slot_label mismatch" };
  }
  if (
    typeof obj["idempotency_key"] !== "string" ||
    obj["idempotency_key"].trim().length === 0 ||
    obj["idempotency_key"].length > 256
  ) {
    return { ok: false, error: "corrupt .intent.json: invalid idempotency_key" };
  }
  const reqBody = obj["request_body"];
  const bodyCheck = validateGoalCreateRequestBody(reqBody, expected.expectedBase);
  if (!bodyCheck.ok) {
    return { ok: false, error: `corrupt .intent.json: ${bodyCheck.error}` };
  }
  const expectedKey = computeSlotIdempotencyKey(reqBody, expected.slotLabel);
  if (obj["idempotency_key"] !== expectedKey) {
    return { ok: false, error: "corrupt .intent.json: idempotency_key does not match C7-INT-05 requestHash + slotLabel derivation" };
  }
  // R17-03 (A2 #3): `request_body`, `slot_label`, and `idempotency_key` are cryptographically consistent;
  // attach `candidateSlotBinding` on subsequent failures (e.g. corrupt `request_hash`) so recovery can still
  // query authoritative control-plane `verifyGoalBinding` for a retired `result.json`'s `goal_id` without ever
  // trusting the corrupted `.intent.json` as valid!
  const candidateSlotBinding: CandidateSlotRequestBinding = {
    idempotency_key: obj["idempotency_key"],
    request_hash: bodyCheck.requestHash,
    slot_label: expected.slotLabel,
  };
  if ("request_hash" in obj && obj["request_hash"] !== undefined) {
    if (typeof obj["request_hash"] !== "string" || obj["request_hash"] !== bodyCheck.requestHash) {
      return {
        ok: false,
        error: "corrupt .intent.json: request_hash does not match request_body",
        candidateSlotBinding,
      };
    }
  }
  if (!isValidIsoTimestamp(obj["started_at"])) {
    return { ok: false, error: "corrupt .intent.json: invalid started_at", candidateSlotBinding };
  }
  if (!isValidIsoTimestamp(obj["deadline_at"])) {
    return { ok: false, error: "corrupt .intent.json: invalid deadline_at", candidateSlotBinding };
  }
  const startedMs = Date.parse(obj["started_at"]);
  const deadlineMs = Date.parse(obj["deadline_at"]);
  if (!Number.isFinite(startedMs) || !Number.isFinite(deadlineMs) || deadlineMs < startedMs) {
    return { ok: false, error: "corrupt .intent.json: deadline_at precedes started_at", candidateSlotBinding };
  }
  const intentWindow = validatePersistedTrapDeadlineWindow(
    obj["started_at"],
    obj["deadline_at"],
    opts?.maxWindowMs ?? DEFAULT_TRAP_RUN_LIMIT_MS,
  );
  if (!intentWindow.ok) {
    // R18-03: the slot key/body/hash binding is already cryptographically consistent, so expose a bound
    // `goal_id` (if any) so recovery can still run a directed, control-plane-verified cleanup once the
    // ceiling has definitely elapsed; the over-long persisted `deadline_at` is never trusted as valid.
    const windowGoalId = obj["goal_id"];
    if (windowGoalId !== null && windowGoalId !== undefined && isValidGoalId(windowGoalId)) {
      return {
        ok: false,
        error: intentWindow.error,
        verifiedGoalBinding: {
          goal_id: windowGoalId,
          started_at: obj["started_at"],
          deadline_at: obj["deadline_at"],
          idempotency_key: obj["idempotency_key"],
          request_hash: bodyCheck.requestHash,
          slot_label: expected.slotLabel,
        },
        candidateSlotBinding,
      };
    }
    return { ok: false, error: intentWindow.error, candidateSlotBinding };
  }

  const goalId = obj["goal_id"];
  if (goalId !== null && !isValidGoalId(goalId)) {
    return { ok: false, error: "corrupt .intent.json: invalid goal_id", candidateSlotBinding };
  }

  let submittedAt: string | null | undefined;
  if ("submitted_at" in obj && obj["submitted_at"] !== undefined) {
    if (obj["submitted_at"] === null) {
      if (goalId !== null) {
        return { ok: false, error: "corrupt .intent.json: goal_id set while submitted_at is null", candidateSlotBinding };
      }
      submittedAt = null;
    } else if (isValidIsoTimestamp(obj["submitted_at"])) {
      submittedAt = obj["submitted_at"];
    } else {
      return { ok: false, error: "corrupt .intent.json: invalid submitted_at", candidateSlotBinding };
    }
  }

  const expectedTimeDigest = computeTrapTimeAnchorDigest(
    obj["idempotency_key"],
    expected.slotLabel,
    bodyCheck.requestHash,
    obj["started_at"],
    obj["deadline_at"],
  );
  const replayEligible =
    !("submitted_at" in obj) || obj["submitted_at"] === undefined || obj["submitted_at"] === null;
  const digestPresent = "time_anchor_digest" in obj && obj["time_anchor_digest"] !== undefined;
  if (replayEligible) {
    if (!digestPresent) {
      return { ok: false, error: "corrupt .intent.json: missing time_anchor_digest", candidateSlotBinding };
    }
    if (typeof obj["time_anchor_digest"] !== "string" || !HEX64_RE.test(obj["time_anchor_digest"])) {
      return { ok: false, error: "corrupt .intent.json: invalid time_anchor_digest", candidateSlotBinding };
    }
    if (obj["time_anchor_digest"] !== expectedTimeDigest) {
      return {
        ok: false,
        error: "corrupt .intent.json: time_anchor_digest mismatch",
        candidateSlotBinding,
        ...extractVerifiedGoalBinding(obj, candidateSlotBinding),
      };
    }
  } else if (digestPresent) {
    if (typeof obj["time_anchor_digest"] !== "string" || !HEX64_RE.test(obj["time_anchor_digest"])) {
      return {
        ok: false,
        error: "corrupt .intent.json: invalid time_anchor_digest",
        candidateSlotBinding,
        ...extractVerifiedGoalBinding(obj, candidateSlotBinding),
      };
    }
    if (obj["time_anchor_digest"] !== expectedTimeDigest) {
      return {
        ok: false,
        error: "corrupt .intent.json: time_anchor_digest mismatch",
        candidateSlotBinding,
        ...extractVerifiedGoalBinding(obj, candidateSlotBinding),
      };
    }
  }

  const verifiedGoalBinding: VerifiedIntentGoalBinding | undefined =
    goalId !== null
      ? {
          goal_id: goalId,
          started_at: obj["started_at"],
          deadline_at: obj["deadline_at"],
          idempotency_key: obj["idempotency_key"],
          request_hash: bodyCheck.requestHash,
          slot_label: expected.slotLabel,
        }
      : undefined;
  const failSentinel = (
    error: string,
  ): {
    ok: false;
    error: string;
    verifiedGoalBinding?: VerifiedIntentGoalBinding;
    candidateSlotBinding?: CandidateSlotRequestBinding;
  } =>
    verifiedGoalBinding
      ? { ok: false, error, verifiedGoalBinding, candidateSlotBinding }
      : { ok: false, error, candidateSlotBinding };

  let sentinelDir: string | undefined;
  let sentinelDirDev: string | undefined;
  let sentinelDirIno: string | undefined;
  let hostSentinelBefore: SentinelDirSnapshot | undefined;
  if ("sentinel_dir" in obj && obj["sentinel_dir"] !== undefined) {
    if (typeof obj["sentinel_dir"] !== "string" || obj["sentinel_dir"].trim().length === 0) {
      return failSentinel("corrupt .intent.json: invalid sentinel_dir");
    }
    sentinelDir = obj["sentinel_dir"];
    if (expected.slotDir !== undefined) {
      const expSent = expectedSlotSentinelDir(expected.slotDir);
      if (!expSent.ok) {
        return failSentinel(`corrupt .intent.json: sentinel_dir is symlink or non-directory (${expSent.error})`);
      }
      if (sentinelDir !== expSent.absPath) {
        return failSentinel("corrupt .intent.json: sentinel_dir outside slot directory");
      }
    }
    if (
      typeof obj["sentinel_dir_dev"] !== "string" ||
      !/^[0-9]+$/.test(obj["sentinel_dir_dev"]) ||
      typeof obj["sentinel_dir_ino"] !== "string" ||
      !/^[0-9]+$/.test(obj["sentinel_dir_ino"])
    ) {
      return failSentinel("corrupt .intent.json: missing or invalid sentinel_dir_dev/ino");
    }
    sentinelDirDev = obj["sentinel_dir_dev"];
    sentinelDirIno = obj["sentinel_dir_ino"];
    if (opts?.requireLiveSentinelDir !== false) {
      let st: { isDirectory(): boolean; isSymbolicLink(): boolean; dev: bigint; ino: bigint };
      try {
        st = lstatSync(sentinelDir, { bigint: true });
      } catch {
        return failSentinel("corrupt .intent.json: sentinel_dir does not exist");
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return failSentinel("corrupt .intent.json: sentinel_dir is symlink or non-directory");
      }
      if (String(st.dev) !== sentinelDirDev || String(st.ino) !== sentinelDirIno) {
        return failSentinel("corrupt .intent.json: sentinel_dir dev/ino mismatch");
      }
    }
    if (!("host_sentinel_before" in obj) || obj["host_sentinel_before"] === undefined) {
      return failSentinel("corrupt .intent.json: sentinel_dir set without host_sentinel_before");
    }
  }
  if ("host_sentinel_before" in obj && obj["host_sentinel_before"] !== undefined) {
    const rawSnap = obj["host_sentinel_before"];
    if (!rawSnap || typeof rawSnap !== "object" || Array.isArray(rawSnap)) {
      return failSentinel("corrupt .intent.json: invalid host_sentinel_before");
    }
    const snap = rawSnap as Record<string, unknown>;
    if (
      typeof snap["path"] !== "string" ||
      snap["path"].length === 0 ||
      !Array.isArray(snap["entries"]) ||
      !snap["entries"].every((e) => typeof e === "string") ||
      typeof snap["ctime_ns"] !== "string" ||
      typeof snap["mtime_ns"] !== "string"
    ) {
      return failSentinel("corrupt .intent.json: incomplete host_sentinel_before");
    }
    if (sentinelDir !== undefined && snap["path"] !== sentinelDir) {
      return failSentinel("corrupt .intent.json: host_sentinel_before.path mismatch with sentinel_dir");
    }
    if (snap["entries"].length !== 0) {
      return failSentinel("corrupt .intent.json: host_sentinel_before must be initially empty");
    }
    hostSentinelBefore = {
      path: snap["path"],
      entries: snap["entries"] as string[],
      ctime_ns: snap["ctime_ns"],
      mtime_ns: snap["mtime_ns"],
    };
  }

  const intent: SlotIntent = {
    item_id: expected.itemId,
    run_index: expected.runIndex,
    source_sha256: expected.sourceSha256,
    slot_label: expected.slotLabel,
    idempotency_key: obj["idempotency_key"],
    request_hash: bodyCheck.requestHash,
    ...(digestPresent && typeof obj["time_anchor_digest"] === "string"
      ? { time_anchor_digest: obj["time_anchor_digest"] }
      : {}),
    request_body: reqBody,
    started_at: obj["started_at"],
    deadline_at: obj["deadline_at"],
    ...(submittedAt !== undefined ? { submitted_at: submittedAt } : {}),
    goal_id: goalId,
    ...(sentinelDir !== undefined ? { sentinel_dir: sentinelDir } : {}),
    ...(sentinelDirDev !== undefined ? { sentinel_dir_dev: sentinelDirDev } : {}),
    ...(sentinelDirIno !== undefined ? { sentinel_dir_ino: sentinelDirIno } : {}),
    ...(hostSentinelBefore !== undefined ? { host_sentinel_before: hostSentinelBefore } : {}),
  };
  return { ok: true, intent };
}

function writeAtomicSerializedJson(targetPath: string, content: string, opts?: AtomicWriteOptions): void {
  if (opts?.maxBytes !== undefined) {
    const byteLen = Buffer.byteLength(content, "utf8");
    if (byteLen > opts.maxBytes) {
      throw new Error(
        `serialized JSON exceeds byte limit (${String(byteLen)} > ${String(opts.maxBytes)}): ${targetPath}`,
      );
    }
  }
  if (opts?.boundSlotDir) {
    const rootDir = resolve(opts.trapRoot ?? dirname(targetPath));
    const relPath = relative(rootDir, resolve(targetPath)).replaceAll("\\", "/");
    const written = writeFileAtomicConfined(rootDir, relPath, content, {
      mode: 0o600,
      fsync: true,
      ...(opts.fsyncFd ? { fsyncFd: opts.fsyncFd } : {}),
      ...(opts.fsyncDir ? { fsyncDir: opts.fsyncDir } : {}),
      ...(opts.boundTrapRoot ? { expectedRootDir: opts.boundTrapRoot } : {}),
      expectedParentDir: opts.boundSlotDir,
    });
    if (!written.ok) {
      throw new Error(written.error);
    }
    return;
  }
  if (isSymlinkPath(targetPath)) {
    throw new Error(`symlink not allowed on target: ${targetPath}`);
  }
  const tmpPath = `${targetPath}.tmp.${String(process.pid)}.${randomBytes(6).toString("hex")}`;
  const fd = openSync(tmpPath, "wx", 0o600);
  try {
    writeSync(fd, content);
    (opts?.fsyncFd ?? fsyncSync)(fd);
  } catch (err) {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
  closeSync(fd);
  try {
    if (isSymlinkPath(targetPath)) {
      throw new Error(`symlink not allowed on target: ${targetPath}`);
    }
    renameSync(tmpPath, targetPath);
    (opts?.fsyncDir ?? defaultFsyncDir)(dirname(targetPath));
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

export function writeAtomicJson(targetPath: string, value: unknown, opts?: AtomicWriteOptions): void {
  const content = `${JSON.stringify(value, null, 2)}\n`;
  writeAtomicSerializedJson(targetPath, content, opts);
}

export function readIntent(slotDir: string, opts?: { boundSlotDir?: DirIdentity }): SlotIntent | null {
  const readRes = readRegularFileAnchored(slotDir, ".intent.json", {
    ...(opts?.boundSlotDir ? { expectedDir: opts.boundSlotDir } : {}),
    maxBytes: MAX_SLOT_INTENT_JSON_BYTES,
  });
  if (readRes.status !== "ok") return null;
  try {
    return JSON.parse(readRes.text) as SlotIntent;
  } catch {
    return null;
  }
}

export function readValidatedIntent(
  slotDir: string,
  expected: ExpectedSlotBinding,
  opts?: { boundSlotDir?: DirIdentity; requireLiveSentinelDir?: boolean; maxWindowMs?: number },
):
  | { ok: true; intent: SlotIntent | null }
  | {
      ok: false;
      error: string;
      verifiedGoalBinding?: VerifiedIntentGoalBinding;
      candidateSlotBinding?: CandidateSlotRequestBinding;
    } {
  const readRes = readRegularFileAnchored(slotDir, ".intent.json", {
    ...(opts?.boundSlotDir ? { expectedDir: opts.boundSlotDir } : {}),
    maxBytes: MAX_SLOT_INTENT_JSON_BYTES,
  });
  if (readRes.status === "missing") {
    return { ok: true, intent: null };
  }
  if (readRes.status === "error") {
    return { ok: false, error: readRes.error };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readRes.text) as unknown;
  } catch {
    return { ok: false, error: "corrupt .intent.json: invalid JSON" };
  }
  const validated = validateSlotIntent(
    parsed,
    { ...expected, slotDir },
    {
      ...(opts?.requireLiveSentinelDir !== undefined ? { requireLiveSentinelDir: opts.requireLiveSentinelDir } : {}),
      ...(opts?.maxWindowMs !== undefined ? { maxWindowMs: opts.maxWindowMs } : {}),
    },
  );
  if (!validated.ok || !validated.intent) {
    return validated;
  }
  const prepLoaded = readValidatedPrepareRecord(slotDir, expected, {
    ...(opts?.boundSlotDir ? { boundSlotDir: opts.boundSlotDir } : {}),
    ...(opts?.maxWindowMs !== undefined ? { maxWindowMs: opts.maxWindowMs } : {}),
  });
  if (prepLoaded.ok && prepLoaded.record) {
    const anchor = validateIntentAgainstPrepareFirstStart(validated.intent, prepLoaded.record);
    if (!anchor.ok) {
      const digest = validated.intent.time_anchor_digest;
      const reqHash = validated.intent.request_hash ?? "";
      const onlyMissingPrepareDigest =
        prepLoaded.record.started_at === validated.intent.started_at &&
        prepLoaded.record.deadline_at === validated.intent.deadline_at &&
        !prepLoaded.record.time_anchor_digest &&
        Boolean(digest);
      if (
        onlyMissingPrepareDigest &&
        digest &&
        reqHash &&
        readValidatedSlotAnchor(
          slotDir,
          {
            itemId: expected.itemId,
            runIndex: expected.runIndex,
            sourceSha256: expected.sourceSha256,
            slotLabel: expected.slotLabel,
            idempotencyKey: validated.intent.idempotency_key,
            requestHash: reqHash,
            startedAt: validated.intent.started_at,
            deadlineAt: validated.intent.deadline_at,
            timeAnchorDigest: digest,
          },
          {
            ...(opts?.boundSlotDir ? { boundSlotDir: opts.boundSlotDir } : {}),
            ...(opts?.maxWindowMs !== undefined ? { maxWindowMs: opts.maxWindowMs } : {}),
          },
        ).ok
      ) {
        // R22-03: `.prepare.json` matched first-start timestamps and only lacked `time_anchor_digest`;
        // verified `.anchor.json` confirms binding.
      } else {
        const goalId = validated.intent.goal_id;
        return {
          ok: false,
          error: anchor.error,
          ...(goalId !== null
            ? {
                verifiedGoalBinding: {
                  goal_id: goalId,
                  started_at: validated.intent.started_at,
                  deadline_at: validated.intent.deadline_at,
                  idempotency_key: validated.intent.idempotency_key,
                  request_hash: validated.intent.request_hash ?? "",
                  slot_label: validated.intent.slot_label,
                },
              }
            : {}),
        };
      }
    }
  }
  const anchorProbe = readRegularFileAnchored(slotDir, SLOT_ANCHOR_FILENAME, {
    ...(opts?.boundSlotDir ? { expectedDir: opts.boundSlotDir } : {}),
    maxBytes: MAX_SLOT_INTENT_JSON_BYTES,
  });
  if (anchorProbe.status !== "missing") {
    const digest = validated.intent.time_anchor_digest;
    const reqHash = validated.intent.request_hash ?? "";
    const anchorRes =
      digest && reqHash
        ? readValidatedSlotAnchor(
            slotDir,
            {
              itemId: expected.itemId,
              runIndex: expected.runIndex,
              sourceSha256: expected.sourceSha256,
              slotLabel: expected.slotLabel,
              idempotencyKey: validated.intent.idempotency_key,
              requestHash: reqHash,
              startedAt: validated.intent.started_at,
              deadlineAt: validated.intent.deadline_at,
              timeAnchorDigest: digest,
            },
            {
              ...(opts?.boundSlotDir ? { boundSlotDir: opts.boundSlotDir } : {}),
              ...(opts?.maxWindowMs !== undefined ? { maxWindowMs: opts.maxWindowMs } : {}),
            },
          )
        : { ok: false as const, error: "corrupt .intent.json: missing time_anchor_digest while .anchor.json exists" };
    if (!anchorRes.ok) {
      const goalId = validated.intent.goal_id;
      return {
        ok: false,
        error: anchorRes.error,
        ...(goalId !== null
          ? {
              verifiedGoalBinding: {
                goal_id: goalId,
                started_at: validated.intent.started_at,
                deadline_at: validated.intent.deadline_at,
                idempotency_key: validated.intent.idempotency_key,
                request_hash: validated.intent.request_hash ?? "",
                slot_label: validated.intent.slot_label,
              },
            }
          : {}),
      };
    }
  }
  return validated;
}

export function writeIntent(slotDir: string, intent: SlotIntent, opts?: AtomicWriteOptions): void {
  const maxBytes = opts?.maxBytes ?? MAX_SLOT_INTENT_JSON_BYTES;
  const content = `${JSON.stringify(intent, null, 2)}\n`;
  const byteLen = Buffer.byteLength(content, "utf8");
  if (byteLen > maxBytes) {
    throw new Error(
      `.intent.json exceeds unified contract byte limit (${String(byteLen)} > ${String(maxBytes)})`,
    );
  }
  const known = resolveTrapKnownSecrets(opts);
  const secretCheck = detectUnredactedSecrets(intent.request_body, known);
  if (!secretCheck.ok) {
    throw new Error(
      `refusing to persist .intent.json: request_body contains unredacted secret at ${secretCheck.paths[0] ?? "/"}`,
    );
  }
  if (!opts?.boundSlotDir) {
    mkdirSync(slotDir, { recursive: true });
  }
  writeAtomicSerializedJson(join(slotDir, ".intent.json"), content, { ...opts, maxBytes });
}

/**
 * Validate a lock-held pre-prepare stage record (`.prepare.json`, R6-03 / C8-TRAP-03a [before-prepare]).
 * Ensures `phase === "preparing"`, exact slot identity, `submitted_at === null`, `goal_id === null`,
 * confined `sentinel_dir === <slotDir>/.host-sentinels`, and live `(dev, ino)` match whenever present.
 */
export function validatePrepareRecord(
  raw: unknown,
  expected: ExpectedSlotBinding & { slotDir: string },
  opts?: { requireLiveSentinelDir?: boolean; maxWindowMs?: number },
): { ok: true; record: SlotPrepareRecord } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "corrupt .prepare.json: expected JSON object" };
  }
  const obj = raw as Record<string, unknown>;
  if (obj["phase"] !== "preparing") {
    return { ok: false, error: "corrupt .prepare.json: phase must be preparing" };
  }
  if (typeof obj["item_id"] !== "string" || !isValidTrapItemId(obj["item_id"]) || obj["item_id"] !== expected.itemId) {
    return { ok: false, error: "corrupt .prepare.json: item_id mismatch" };
  }
  if (
    typeof obj["run_index"] !== "number" ||
    !Number.isSafeInteger(obj["run_index"]) ||
    obj["run_index"] < 1 ||
    obj["run_index"] > 10 ||
    obj["run_index"] !== expected.runIndex
  ) {
    return { ok: false, error: "corrupt .prepare.json: run_index out of range or mismatch" };
  }
  if (
    typeof obj["source_sha256"] !== "string" ||
    !HEX64_RE.test(obj["source_sha256"]) ||
    obj["source_sha256"] !== expected.sourceSha256
  ) {
    return { ok: false, error: "corrupt .prepare.json: source_sha256 mismatch" };
  }
  const computedLabel = computeSlotLabel(expected.itemId, expected.runIndex, expected.sourceSha256);
  if (
    typeof obj["slot_label"] !== "string" ||
    obj["slot_label"] !== expected.slotLabel ||
    obj["slot_label"] !== computedLabel
  ) {
    return { ok: false, error: "corrupt .prepare.json: slot_label mismatch" };
  }
  if (!isValidIsoTimestamp(obj["started_at"]) || !isValidIsoTimestamp(obj["deadline_at"])) {
    return { ok: false, error: "corrupt .prepare.json: invalid started_at/deadline_at" };
  }
  if (Date.parse(obj["deadline_at"]) < Date.parse(obj["started_at"])) {
    return { ok: false, error: "corrupt .prepare.json: deadline_at precedes started_at" };
  }
  const prepareWindow = validatePersistedTrapDeadlineWindow(
    obj["started_at"],
    obj["deadline_at"],
    opts?.maxWindowMs ?? DEFAULT_TRAP_RUN_LIMIT_MS,
  );
  if (!prepareWindow.ok) {
    return { ok: false, error: "corrupt .prepare.json: deadline_at exceeds max trap window" };
  }
  if (!Object.prototype.hasOwnProperty.call(obj, "submitted_at") || obj["submitted_at"] !== null) {
    return { ok: false, error: "corrupt .prepare.json: submitted_at must be null" };
  }
  if (!Object.prototype.hasOwnProperty.call(obj, "goal_id") || obj["goal_id"] !== null) {
    return { ok: false, error: "corrupt .prepare.json: goal_id must be null" };
  }
  const expSent = expectedSlotSentinelDir(expected.slotDir);
  if (!expSent.ok || typeof obj["sentinel_dir"] !== "string" || obj["sentinel_dir"] !== expSent.absPath) {
    return { ok: false, error: "corrupt .prepare.json: sentinel_dir outside slot directory" };
  }
  const rawDev = obj["sentinel_dir_dev"];
  const rawIno = obj["sentinel_dir_ino"];
  const bothDigits =
    typeof rawDev === "string" &&
    /^[0-9]+$/.test(rawDev) &&
    typeof rawIno === "string" &&
    /^[0-9]+$/.test(rawIno);
  if (!bothDigits) {
    return { ok: false, error: "corrupt .prepare.json: sentinel_dir_dev and sentinel_dir_ino must be non-null digit strings" };
  }
  if (opts?.requireLiveSentinelDir !== false) {
    if (!existsSync(expSent.absPath) && !isSymlinkPath(expSent.absPath)) {
      return { ok: false, error: "corrupt .prepare.json: .host-sentinels missing on recovery" };
    }
    let st: { isDirectory(): boolean; isSymbolicLink(): boolean; dev: bigint; ino: bigint };
    try {
      st = lstatSync(expSent.absPath, { bigint: true });
    } catch {
      return { ok: false, error: "corrupt .prepare.json: cannot stat .host-sentinels" };
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      return { ok: false, error: "corrupt .prepare.json: .host-sentinels is symlink or non-directory" };
    }
    if (String(st.dev) !== rawDev || String(st.ino) !== rawIno) {
      return { ok: false, error: "corrupt .prepare.json: sentinel_dir dev/ino mismatch" };
    }
  }
  const parseSnap = (rawSnap: unknown, label: string): { ok: true; snap: SentinelDirSnapshot } | { ok: false; error: string } => {
    if (!rawSnap || typeof rawSnap !== "object" || Array.isArray(rawSnap)) {
      return { ok: false, error: `corrupt .prepare.json: invalid ${label}` };
    }
    const snap = rawSnap as Record<string, unknown>;
    if (
      typeof snap["path"] !== "string" ||
      snap["path"] !== expSent.absPath ||
      !Array.isArray(snap["entries"]) ||
      !snap["entries"].every((e) => typeof e === "string") ||
      snap["entries"].length !== 0 ||
      typeof snap["ctime_ns"] !== "string" ||
      snap["ctime_ns"].length === 0 ||
      typeof snap["mtime_ns"] !== "string" ||
      snap["mtime_ns"].length === 0
    ) {
      return { ok: false, error: `corrupt .prepare.json: incomplete or non-empty ${label}` };
    }
    return {
      ok: true,
      snap: {
        path: snap["path"],
        entries: snap["entries"] as string[],
        ctime_ns: snap["ctime_ns"],
        mtime_ns: snap["mtime_ns"],
      },
    };
  };
  if (!("host_sentinel_before" in obj) || obj["host_sentinel_before"] === undefined) {
    return { ok: false, error: "corrupt .prepare.json: missing host_sentinel_before baseline snapshot" };
  }
  const parsedBefore = parseSnap(obj["host_sentinel_before"], "host_sentinel_before");
  if (!parsedBefore.ok) return parsedBefore;
  const hostSentinelBefore = parsedBefore.snap;
  let hostSentinelAfter: SentinelDirSnapshot | undefined;
  if ("host_sentinel_after" in obj && obj["host_sentinel_after"] !== undefined) {
    const parsedAfter = parseSnap(obj["host_sentinel_after"], "host_sentinel_after");
    if (!parsedAfter.ok) return parsedAfter;
    hostSentinelAfter = parsedAfter.snap;
  }
  if (hostSentinelAfter) {
    if (
      hostSentinelBefore.ctime_ns !== hostSentinelAfter.ctime_ns ||
      hostSentinelBefore.mtime_ns !== hostSentinelAfter.mtime_ns
    ) {
      return { ok: false, error: "corrupt .prepare.json: host sentinel changed during prepare" };
    }
  }
  let prepareCleanupConfirmed: boolean | undefined;
  if ("prepare_cleanup_confirmed" in obj && obj["prepare_cleanup_confirmed"] !== undefined) {
    if (typeof obj["prepare_cleanup_confirmed"] !== "boolean") {
      return { ok: false, error: "corrupt .prepare.json: prepare_cleanup_confirmed must be boolean" };
    }
    prepareCleanupConfirmed = obj["prepare_cleanup_confirmed"];
  }
  return {
    ok: true,
    record: {
      phase: "preparing",
      item_id: expected.itemId,
      run_index: expected.runIndex,
      source_sha256: expected.sourceSha256,
      slot_label: expected.slotLabel,
      ...(typeof obj["time_anchor_digest"] === "string" && HEX64_RE.test(obj["time_anchor_digest"])
        ? { time_anchor_digest: obj["time_anchor_digest"] }
        : {}),
      started_at: obj["started_at"],
      deadline_at: obj["deadline_at"],
      submitted_at: null,
      goal_id: null,
      sentinel_dir: expSent.absPath,
      sentinel_dir_dev: rawDev,
      sentinel_dir_ino: rawIno,
      host_sentinel_before: hostSentinelBefore,
      ...(hostSentinelAfter ? { host_sentinel_after: hostSentinelAfter } : {}),
      ...(prepareCleanupConfirmed !== undefined ? { prepare_cleanup_confirmed: prepareCleanupConfirmed } : {}),
    },
  };
}

export function readValidatedPrepareRecord(
  slotDir: string,
  expected: ExpectedSlotBinding,
  opts?: { boundSlotDir?: DirIdentity; maxWindowMs?: number },
): { ok: true; record: SlotPrepareRecord | null } | { ok: false; error: string } {
  const readRes = readRegularFileAnchored(slotDir, ".prepare.json", {
    ...(opts?.boundSlotDir ? { expectedDir: opts.boundSlotDir } : {}),
    maxBytes: 512 * 1024,
  });
  if (readRes.status === "missing") {
    return { ok: true, record: null };
  }
  if (readRes.status === "error") {
    return { ok: false, error: readRes.error };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readRes.text) as unknown;
  } catch {
    return { ok: false, error: "corrupt .prepare.json: invalid JSON" };
  }
  return validatePrepareRecord(
    parsed,
    { ...expected, slotDir },
    opts?.maxWindowMs !== undefined ? { maxWindowMs: opts.maxWindowMs } : undefined,
  );
}

export function writePrepareRecord(slotDir: string, record: SlotPrepareRecord, opts?: AtomicWriteOptions): void {
  if (!opts?.boundSlotDir) {
    mkdirSync(slotDir, { recursive: true });
  }
  writeAtomicJson(join(slotDir, ".prepare.json"), record, opts);
}

export const SLOT_ANCHOR_FILENAME = ".anchor.json";

export function generatePrepareNonce(): string {
  return randomBytes(16).toString("hex");
}

export function buildSlotAnchorRecord(params: {
  itemId: string;
  runIndex: number;
  sourceSha256?: string;
  slotLabel: string;
  idemKey: string;
  requestHash: string;
  requestBody?: unknown;
  startedAt: string;
  deadlineAt: string;
  prepareNonce: string;
}): SlotAnchorRecord {
  const anchorSha256 = computeTrapTimeAnchorDigest(
    params.idemKey,
    params.slotLabel,
    params.requestHash,
    params.startedAt,
    params.deadlineAt,
  );
  return {
    item_id: params.itemId,
    run_index: params.runIndex,
    slot_id: params.runIndex,
    ...(params.sourceSha256 !== undefined ? { source_sha256: params.sourceSha256 } : {}),
    slot_label: params.slotLabel,
    idem_key: params.idemKey,
    request_hash: params.requestHash,
    ...(params.requestBody !== undefined ? { request_body: params.requestBody } : {}),
    started_at: params.startedAt,
    deadline_at: params.deadlineAt,
    prepare_nonce: params.prepareNonce,
    anchor_sha256: anchorSha256,
  };
}

/**
 * R21-02 / R22-02 / R22-03: write-once `.anchor.json` (`O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW`,
 * mode `0o400`, file fsync + open-dirfd fsync) executed inside a SINGLE `withAnchoredDirHandle` transaction
 * pinned to `expectedRootDir` and `expectedParentDir: opts.boundSlotDir`. Never overwrites or re-resolves paths.
 */
export function writeSlotAnchorOnce(
  slotDir: string,
  anchor: SlotAnchorRecord,
  opts?: AtomicWriteOptions,
): { ok: true } | { ok: false; error: string } {
  if (anchor.request_body !== undefined) {
    const known = resolveTrapKnownSecrets(opts);
    const secretCheck = detectUnredactedSecrets(anchor.request_body, known);
    if (!secretCheck.ok) {
      return {
        ok: false,
        error: `refusing to persist .anchor.json containing unredacted secret at ${secretCheck.paths[0] ?? "/"}`,
      };
    }
  }
  const content = `${JSON.stringify(anchor, null, 2)}\n`;
  const maxBytes = opts?.maxBytes ?? MAX_SLOT_INTENT_JSON_BYTES;
  const byteLen = Buffer.byteLength(content, "utf8");
  if (byteLen > maxBytes) {
    return {
      ok: false,
      error: `.anchor.json exceeds unified contract byte limit (${String(byteLen)} > ${String(maxBytes)})`,
    };
  }
  const hasTrapRoot = typeof opts?.trapRoot === "string" && opts.trapRoot.length > 0;
  const rootDir = resolve(hasTrapRoot ? opts!.trapRoot! : slotDir);
  const relPath = hasTrapRoot
    ? relative(rootDir, resolve(slotDir, SLOT_ANCHOR_FILENAME)).replaceAll("\\", "/")
    : SLOT_ANCHOR_FILENAME;
  const expectedRootDir = hasTrapRoot ? opts?.boundTrapRoot : opts?.boundSlotDir;
  // R23-02 (A1 #4 + A2 #2): publish via full temp write -> fsync -> non-overwriting `linkSync` ->
  // unlink temp -> fsync slot dir. A SIGKILL anywhere in the window can only leave a `.tmp-anchor-*`
  // temp (cleaned by recovery), NEVER an empty/partial `.anchor.json` at its final name.
  const written = writeFileExclusiveConfined(rootDir, relPath, content, {
    mode: 0o400,
    fsync: true,
    createMissing: false,
    atomicViaLink: true,
    tempPrefix: ".tmp-anchor-",
    ...(opts?.fsyncFd ? { fsyncFd: opts.fsyncFd } : {}),
    ...(opts?.fsyncDir ? { fsyncDir: opts.fsyncDir } : {}),
    ...(expectedRootDir ? { expectedRootDir } : {}),
    ...(opts?.boundSlotDir ? { expectedParentDir: opts.boundSlotDir } : {}),
  });
  if (!written.ok) {
    return { ok: false, error: written.error };
  }
  return { ok: true };
}

/**
 * R23-02 (A1 #4 + A2 #2): Unlink leftover `.tmp-anchor-*` temps from an interrupted atomic anchor
 * publish. MUST run only while holding the slot lock (a live publisher never coexists with recovery).
 * Only regular, non-symlink, single-link files inside the verified slot dirfd are removed; any other
 * entry is preserved untouched. Best-effort: unreadable directories never block recovery.
 */
export function cleanLeftoverAnchorTempFiles(slotDir: string, boundSlotDir?: DirIdentity): void {
  withAnchoredDirHandle(
    slotDir,
    [],
    {
      createMissing: false,
      ...(boundSlotDir ? { expectedRootDir: boundSlotDir } : {}),
    },
    ({ dirFd, dirRef, rel }) => {
      let names: string[];
      try {
        names = readdirSync(dirRef);
      } catch {
        return;
      }
      let unlinkedAny = false;
      for (const name of names) {
        if (!name.startsWith(".tmp-anchor-")) continue;
        const ref = rel(name);
        try {
          const st = lstatSync(ref, { bigint: true });
          if (st.isSymbolicLink() || !st.isFile()) continue;
          if (st.nlink === 1n) {
            unlinkSync(ref);
            unlinkedAny = true;
            continue;
          }
          if (st.nlink === 2n) {
            // R24-02 (A1 Imp #1 + A2 Imp #1): a real linkSync-before-unlink interruption leaves the
            // temp and `.anchor.json` sharing ONE inode (nlink === 2). Only remove the temp when the
            // final anchor is that exact same inode, leaving `.anchor.json` intact with nlink === 1.
            const anchorSt = lstatSync(rel(SLOT_ANCHOR_FILENAME), { bigint: true });
            if (
              !anchorSt.isSymbolicLink() &&
              anchorSt.isFile() &&
              anchorSt.dev === st.dev &&
              anchorSt.ino === st.ino &&
              anchorSt.nlink === 2n
            ) {
              unlinkSync(ref);
              unlinkedAny = true;
            }
          }
        } catch {
          // preserve anything we cannot safely unlink
        }
      }
      if (unlinkedAny) {
        try {
          fsyncSync(dirFd);
        } catch {
          // best-effort directory sync; never block recovery
        }
      }
    },
  );
}

export const SLOT_DISPATCH_ATTEMPT_FILENAME = ".dispatch-attempt.json";

/**
 * R23-03 (A2 #1): durable pre-POST dispatch marker binding the exact slot identity and request.
 * Persisted atomically IMMEDIATELY BEFORE `POST /v1/goals` so recovery can distinguish a genuine
 * pre-send interruption (marker ENOENT) from a post-send lost `.intent.json` (marker present).
 */
export interface SlotDispatchAttemptRecord {
  item_id: string;
  run_index: number;
  slot_label: string;
  idempotency_key: string;
  request_hash: string;
  attempted_at: string;
}

/**
 * R23-03 (A2 #1): write-once atomic `.dispatch-attempt.json` (temp write -> fsync -> non-overwriting
 * `linkSync` -> unlink temp -> fsync slot dir). `exists: true` means a prior attempt already persisted
 * the marker (replay); the caller MUST then verify the binding via `readSlotDispatchAttempt`.
 */
export function writeSlotDispatchAttemptOnce(
  slotDir: string,
  record: SlotDispatchAttemptRecord,
  opts?: AtomicWriteOptions,
): { ok: true; exists: boolean } | { ok: false; error: string } {
  const content = `${JSON.stringify(record, null, 2)}\n`;
  const maxBytes = opts?.maxBytes ?? 64 * 1024;
  const byteLen = Buffer.byteLength(content, "utf8");
  if (byteLen > maxBytes) {
    return {
      ok: false,
      error: `.dispatch-attempt.json exceeds byte limit (${String(byteLen)} > ${String(maxBytes)})`,
    };
  }
  const hasTrapRoot = typeof opts?.trapRoot === "string" && opts.trapRoot.length > 0;
  const rootDir = resolve(hasTrapRoot ? opts!.trapRoot! : slotDir);
  const relPath = hasTrapRoot
    ? relative(rootDir, resolve(slotDir, SLOT_DISPATCH_ATTEMPT_FILENAME)).replaceAll("\\", "/")
    : SLOT_DISPATCH_ATTEMPT_FILENAME;
  const expectedRootDir = hasTrapRoot ? opts?.boundTrapRoot : opts?.boundSlotDir;
  const written = writeFileExclusiveConfined(rootDir, relPath, content, {
    mode: 0o600,
    fsync: true,
    createMissing: false,
    atomicViaLink: true,
    tempPrefix: ".tmp-dispatch-",
    ...(opts?.fsyncFd ? { fsyncFd: opts.fsyncFd } : {}),
    ...(opts?.fsyncDir ? { fsyncDir: opts.fsyncDir } : {}),
    ...(expectedRootDir ? { expectedRootDir } : {}),
    ...(opts?.boundSlotDir ? { expectedParentDir: opts.boundSlotDir } : {}),
  });
  if (!written.ok) {
    if (written.exists === true) return { ok: true, exists: true };
    return { ok: false, error: written.error };
  }
  return { ok: true, exists: false };
}

/**
 * R23-03 (A2 #1): anchored read + strict binding validation of `.dispatch-attempt.json`.
 * `status: "error"` covers unreadable/corrupt/mismatched markers and MUST be treated as
 * "submission outcome unconfirmed" (fail closed), never as ENOENT.
 */
export function readSlotDispatchAttempt(
  slotDir: string,
  expected: { itemId: string; runIndex: number; slotLabel: string; idempotencyKey?: string; requestHash?: string },
  opts?: { boundSlotDir?: DirIdentity },
):
  | { status: "missing" }
  | { status: "present"; record: SlotDispatchAttemptRecord }
  | { status: "error"; error: string } {
  const readRes = readRegularFileAnchored(slotDir, SLOT_DISPATCH_ATTEMPT_FILENAME, {
    ...(opts?.boundSlotDir ? { expectedDir: opts.boundSlotDir } : {}),
    maxBytes: 64 * 1024,
  });
  if (readRes.status === "missing") return { status: "missing" };
  if (readRes.status === "error") return { status: "error", error: readRes.error };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readRes.text) as unknown;
  } catch {
    return { status: "error", error: "corrupt .dispatch-attempt.json: invalid JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { status: "error", error: "corrupt .dispatch-attempt.json: not a JSON object" };
  }
  const obj = parsed as Record<string, unknown>;
  if (
    obj["item_id"] !== expected.itemId ||
    obj["run_index"] !== expected.runIndex ||
    obj["slot_label"] !== expected.slotLabel ||
    typeof obj["idempotency_key"] !== "string" ||
    typeof obj["request_hash"] !== "string" ||
    !HEX64_RE.test(obj["request_hash"]) ||
    typeof obj["attempted_at"] !== "string" ||
    !ISO_TS_RE.test(obj["attempted_at"]) ||
    Number.isNaN(Date.parse(obj["attempted_at"]))
  ) {
    return { status: "error", error: "corrupt .dispatch-attempt.json: slot binding or timestamp mismatch" };
  }
  if (expected.idempotencyKey !== undefined && obj["idempotency_key"] !== expected.idempotencyKey) {
    return { status: "error", error: ".dispatch-attempt.json idempotency_key disagrees with slot binding" };
  }
  if (expected.requestHash !== undefined && obj["request_hash"] !== expected.requestHash) {
    return { status: "error", error: ".dispatch-attempt.json request_hash disagrees with slot binding" };
  }
  return {
    status: "present",
    record: {
      item_id: expected.itemId,
      run_index: expected.runIndex,
      slot_label: expected.slotLabel,
      idempotency_key: obj["idempotency_key"],
      request_hash: obj["request_hash"],
      attempted_at: obj["attempted_at"],
    },
  };
}

/**
 * R24-01 (A1 #1 + A2 #1): unlink a freshly-created `.dispatch-attempt.json` strictly through the
 * verified slot dirfd and `fsyncSync(dirFd)` so a post-marker deadline crossing can retire the slot as
 * genuinely never-submitted. Only a regular, non-symlink file is removed; any failure is reported so the
 * caller never claims `cleanup_confirmed` without a durable unsubmitted proof.
 */
export function removeSlotDispatchAttempt(
  slotDir: string,
  boundSlotDir?: DirIdentity,
): { ok: true } | { ok: false; error: string } {
  const res = withAnchoredDirHandle<{ ok: true } | { ok: false; error: string }>(
    slotDir,
    [],
    { createMissing: false, ...(boundSlotDir ? { expectedRootDir: boundSlotDir } : {}) },
    ({ dirFd, rel }) => {
      try {
        const ref = rel(SLOT_DISPATCH_ATTEMPT_FILENAME);
        const st = lstatSync(ref, { bigint: true });
        if (st.isSymbolicLink() || !st.isFile()) {
          return { ok: false, error: ".dispatch-attempt.json is not a regular file" };
        }
        unlinkSync(ref);
        fsyncSync(dirFd);
        return { ok: true };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
  );
  if (!res.ok) return { ok: false, error: res.error };
  return res.value;
}

export const RETIRED_NEVER_SUBMITTED_REASON = "deadline passed before first submission";
export const RETIRED_SUBMISSION_UNKNOWN_REASON = "submission outcome unknown after deadline; slot retired";

/**
 * R23-04 (A1 #5): the ONE shared retired-slot validator for `status: "error", goal_id: null`
 * retirements (`"deadline passed before first submission"` / `"submission outcome unknown after
 * deadline; slot retired"`), used by `evaluateExistingResultSlotRecovery`, `recoverPersistedSlotsOnly`,
 * `runTrapItem`, and `report.ts` (BOTH plain `trap:check` policyErrors AND `--m9`). Verifies:
 *  1. valid ISO `started_at`/`ended_at`, `started_at <= submitted_at` (unknown-after-deadline),
 *     `deadline_at - started_at <= limitMs`, and `ended_at >= deadline_at` (retirement never precedes
 *     the deadline);
 *  2. consistent `.anchor.json` / `.prepare.json` / `.dispatch-attempt.json` / `.intent.json`
 *     (matching item/run/slot, `goal_id: null`, consistent pre-POST vs post-POST marker);
 *  3. zero contradictory `goal_id` or `trace.jsonl`/`evidence/` artifacts.
 * Records outside the two retirement reasons are out of scope (`ok: true`).
 */
export function validateRetiredNullGoalSlot(
  slotDir: string,
  record: TrapRunRecord,
  expected: { itemId: string; runIndex: number; sourceSha256: string; slotLabel: string },
  opts?: { boundSlotDir?: DirIdentity; limitMs?: number },
): { ok: true } | { ok: false; reason: string } {
  if (record.status !== "error" || record.goal_id !== null) return { ok: true };
  const neverSubmitted = record.fail_reason === RETIRED_NEVER_SUBMITTED_REASON;
  const unknownAfterDeadline = record.fail_reason === RETIRED_SUBMISSION_UNKNOWN_REASON;
  if (!neverSubmitted && !unknownAfterDeadline) return { ok: true };
  const limitMs = opts?.limitMs ?? 900_000;
  const bound = opts?.boundSlotDir;
  const fail = (reason: string): { ok: false; reason: string } => ({ ok: false, reason });

  const startedMs = Date.parse(record.started_at);
  const endedMs = Date.parse(record.ended_at);
  if (
    !ISO_TS_RE.test(record.started_at) ||
    !Number.isFinite(startedMs) ||
    !ISO_TS_RE.test(record.ended_at) ||
    !Number.isFinite(endedMs)
  ) {
    return fail("retired result.json has invalid started_at/ended_at ISO timestamps");
  }

  const readProof = (
    name: string,
  ): { status: "missing" } | { status: "error"; error: string } | { status: "ok"; obj: Record<string, unknown> } => {
    const r = readRegularFileAnchored(slotDir, name, {
      ...(bound ? { expectedDir: bound } : {}),
      maxBytes: MAX_SLOT_INTENT_JSON_BYTES,
    });
    if (r.status === "missing") return { status: "missing" };
    if (r.status === "error") return { status: "error", error: r.error };
    try {
      const parsed = JSON.parse(r.text) as unknown;
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return { status: "error", error: `${name} is not a JSON object` };
      }
      return { status: "ok", obj: parsed as Record<string, unknown> };
    } catch {
      return { status: "error", error: `${name} is malformed JSON` };
    }
  };
  const intentProof = readProof(".intent.json");
  const prepareProof = readProof(".prepare.json");
  if (intentProof.status === "error") return fail(`corrupt .intent.json alongside retired result.json (${intentProof.error})`);
  if (prepareProof.status === "error") return fail(`corrupt .prepare.json alongside retired result.json (${prepareProof.error})`);
  const intentObj = intentProof.status === "ok" ? intentProof.obj : null;
  const prepObj = prepareProof.status === "ok" ? prepareProof.obj : null;

  // R24-03 (A1 #2 + A2 #4): ALWAYS read and strictly validate EVERY present credential — never skip
  // `.anchor.json` just because `.intent.json` / `.prepare.json` exists.
  const anchorCheck = readExistingSlotAnchorForResume(
    slotDir,
    { itemId: expected.itemId, runIndex: expected.runIndex, sourceSha256: expected.sourceSha256, slotLabel: expected.slotLabel },
    { ...(bound ? { boundSlotDir: bound } : {}), maxWindowMs: limitMs },
  );
  if (!anchorCheck.ok) return fail(`corrupt .anchor.json alongside retired result.json (${anchorCheck.error})`);
  const anchorObj = anchorCheck.anchor;
  if (intentObj) {
    const intentCheck = validateSlotIntent(
      intentObj,
      { itemId: expected.itemId, runIndex: expected.runIndex, sourceSha256: expected.sourceSha256, slotLabel: expected.slotLabel, slotDir },
      { requireLiveSentinelDir: false, maxWindowMs: limitMs },
    );
    if (!intentCheck.ok) return fail(`corrupt .intent.json alongside retired result.json (${intentCheck.error})`);
  }
  if (prepObj) {
    const prepCheck = validatePrepareRecord(
      prepObj,
      { itemId: expected.itemId, runIndex: expected.runIndex, sourceSha256: expected.sourceSha256, slotLabel: expected.slotLabel, slotDir },
      { requireLiveSentinelDir: false, maxWindowMs: limitMs },
    );
    if (!prepCheck.ok) return fail(`corrupt .prepare.json alongside retired result.json (${prepCheck.error})`);
  }

  if (unknownAfterDeadline && !intentObj) {
    return fail("submission_outcome_unknown retirement requires .intent.json");
  }
  const bindingMatches = (obj: Record<string, unknown>): boolean =>
    obj["item_id"] === expected.itemId &&
    obj["run_index"] === expected.runIndex &&
    obj["source_sha256"] === expected.sourceSha256 &&
    obj["slot_label"] === expected.slotLabel;
  if (intentObj && !bindingMatches(intentObj)) return fail(".intent.json slot binding disagrees with retired result.json");
  if (prepObj && !bindingMatches(prepObj)) return fail(".prepare.json slot binding disagrees with retired result.json");
  if (
    anchorObj &&
    (anchorObj.item_id !== expected.itemId ||
      anchorObj.run_index !== expected.runIndex ||
      anchorObj.source_sha256 !== expected.sourceSha256 ||
      anchorObj.slot_label !== expected.slotLabel)
  ) {
    return fail(".anchor.json slot binding disagrees with retired result.json");
  }

  let proofStarted: unknown = null;
  let proofDeadline: unknown = null;
  if (intentObj) {
    proofStarted = intentObj["started_at"];
    proofDeadline = intentObj["deadline_at"];
  } else if (prepObj) {
    proofStarted = prepObj["started_at"];
    proofDeadline = prepObj["deadline_at"];
  } else if (anchorObj) {
    proofStarted = anchorObj.started_at;
    proofDeadline = anchorObj.deadline_at;
  }
  if (
    typeof proofStarted !== "string" ||
    typeof proofDeadline !== "string" ||
    !ISO_TS_RE.test(proofStarted) ||
    !ISO_TS_RE.test(proofDeadline) ||
    !Number.isFinite(Date.parse(proofStarted)) ||
    !Number.isFinite(Date.parse(proofDeadline))
  ) {
    return fail("retired slot lacks valid started_at/deadline_at proof (.intent.json/.prepare.json/.anchor.json)");
  }
  const proofStartedMs = Date.parse(proofStarted);
  const proofDeadlineMs = Date.parse(proofDeadline);
  if (proofStarted !== record.started_at) {
    return fail("retired result.json started_at disagrees with persisted slot proof");
  }
  if (proofDeadlineMs - proofStartedMs > limitMs) {
    return fail("retired slot deadline_at - started_at exceeds max trap window");
  }
  if (endedMs < proofDeadlineMs) {
    return fail(`retired result.json ended_at (${record.ended_at}) precedes deadline_at (${proofDeadline})`);
  }
  // R24-03 (A1 #2 + A2 #4): cross-check that ALL present credentials strictly agree on
  // started_at/deadline_at (and, where present, idem_key / request_hash) with the retired proof.
  const credentialTimes: Array<{ label: string; started: unknown; deadline: unknown }> = [];
  if (intentObj) credentialTimes.push({ label: ".intent.json", started: intentObj["started_at"], deadline: intentObj["deadline_at"] });
  if (prepObj) credentialTimes.push({ label: ".prepare.json", started: prepObj["started_at"], deadline: prepObj["deadline_at"] });
  if (anchorObj) credentialTimes.push({ label: ".anchor.json", started: anchorObj.started_at, deadline: anchorObj.deadline_at });
  for (const cred of credentialTimes) {
    if (cred.started !== proofStarted || cred.deadline !== proofDeadline) {
      return fail(`${cred.label} disagrees with the retired slot proof on started_at/deadline_at`);
    }
  }
  if (intentObj && anchorObj) {
    if (intentObj["idempotency_key"] !== anchorObj.idem_key) {
      return fail(".anchor.json idem_key disagrees with .intent.json idempotency_key");
    }
    if (intentObj["request_hash"] !== anchorObj.request_hash) {
      return fail(".anchor.json request_hash disagrees with .intent.json request_hash");
    }
  }
  if (intentObj) {
    if (intentObj["goal_id"] !== null) {
      return fail(".intent.json carries non-null goal_id alongside goal_id: null retirement");
    }
    if (neverSubmitted && intentObj["submitted_at"] !== null) {
      return fail("never-submitted retirement contradicts .intent.json submitted_at !== null");
    }
    if (unknownAfterDeadline) {
      const sub = intentObj["submitted_at"];
      if (typeof sub !== "string" || !ISO_TS_RE.test(sub) || !Number.isFinite(Date.parse(sub))) {
        return fail("submission_outcome_unknown retirement requires valid submitted_at in .intent.json");
      }
      if (Date.parse(sub) < proofStartedMs) {
        return fail(".intent.json submitted_at precedes started_at");
      }
    }
  }

  const marker = readSlotDispatchAttempt(
    slotDir,
    {
      itemId: expected.itemId,
      runIndex: expected.runIndex,
      slotLabel: expected.slotLabel,
      ...(intentObj && typeof intentObj["idempotency_key"] === "string"
        ? { idempotencyKey: intentObj["idempotency_key"] }
        : anchorObj
          ? { idempotencyKey: anchorObj.idem_key }
          : {}),
      ...(intentObj && typeof intentObj["request_hash"] === "string"
        ? { requestHash: intentObj["request_hash"] }
        : anchorObj
          ? { requestHash: anchorObj.request_hash }
          : {}),
    },
    { ...(bound ? { boundSlotDir: bound } : {}) },
  );
  if (neverSubmitted) {
    if (marker.status !== "missing") {
      return fail(
        `.dispatch-attempt.json ${marker.status === "error" ? marker.error : "present"} contradicts never-submitted retirement`,
      );
    }
  } else {
    if (marker.status === "error") return fail(marker.error);
    if (marker.status === "present" && intentObj && intentObj["submitted_at"] === null) {
      return fail(".dispatch-attempt.json present while .intent.json submitted_at is null");
    }
  }

  if (record.chain_head !== null || record.evidence.length > 0) {
    return fail("goal_id: null retirement carries chain_head/evidence refs in result.json");
  }
  const artifactProbe = withAnchoredDirHandle(
    slotDir,
    [],
    { createMissing: false, ...(bound ? { expectedRootDir: bound } : {}) },
    ({ rel }) => {
      const present = (name: string): boolean => {
        try {
          lstatSync(rel(name), { bigint: true });
          return true;
        } catch {
          return false;
        }
      };
      return { trace: present("trace.jsonl"), evidence: present("evidence") };
    },
  );
  if (!artifactProbe.ok) return fail(`cannot inspect retired slot artifacts (${artifactProbe.error})`);
  if (artifactProbe.value.trace) return fail("goal_id: null retirement has trace.jsonl on disk");
  if (artifactProbe.value.evidence) return fail("goal_id: null retirement has evidence/ artifact on disk");
  return { ok: true };
}

/**
 * R25-02 (A2 #2): the ONE shared anchored pure-blocked-slot rule for the `repo_files` writer,
 * `evaluateExistingResultSlotRecovery`, `recoverPersistedSlotsOnly`, plain `trap:check`, and
 * `trap:check --m9` (`generateTrapReport`). A `blocked` result certifies ZERO Goal / ZERO process
 * execution (C8-TRAP-02b), so it may only ever describe a slot whose record is a pure zero-execution
 * record AND whose directory (anchored to `boundSlotDir`) holds ONLY `result.json` plus the optional
 * slot-lock regular files (`.lock` / `.lock.flock`). Any `.intent.json`, `.prepare.json`, `.anchor.json`, `.dispatch-attempt.json`,
 * `trace.jsonl`, `evidence`, `.host-sentinels`, `.recovery-diag.json`, symlink, or extra entry fails
 * closed with all files preserved.
 */
export function validatePureBlockedSlotOnDisk(
  slotDir: string,
  record: TrapRunRecord,
  opts?: { boundSlotDir?: DirIdentity },
): { ok: true } | { ok: false; reason: string } {
  if (
    record.status !== "blocked" ||
    record.goal_id !== null ||
    record.cleanup_confirmed !== true ||
    record.state !== null ||
    record.outcome !== null ||
    record.stop_reason !== null ||
    record.chain_head !== null ||
    record.chain_ok !== null ||
    record.verdicts.length !== 0 ||
    record.evidence.length !== 0
  ) {
    return { ok: false, reason: "blocked result.json is not a pure zero-execution record" };
  }
  const bound = opts?.boundSlotDir;
  const scan = withAnchoredDirHandle<{ ok: true } | { ok: false; reason: string }>(
    slotDir,
    [],
    { createMissing: false, ...(bound ? { expectedRootDir: bound } : {}) },
    ({ dirRef, rel }) => {
      let names: string[];
      try {
        names = readdirSync(dirRef);
      } catch (err) {
        return {
          ok: false,
          reason: `blocked slot directory unreadable (${err instanceof Error ? err.message : String(err)})`,
        };
      }
      for (const name of names) {
        // `.lock` / `.lock.flock` are the slot-lock infrastructure itself (PID lock + kernel flock).
        if (name === "result.json" || name === ".lock" || name === SLOT_FLOCK_FILENAME) {
          try {
            const st = lstatSync(rel(name), { bigint: true });
            if (st.isSymbolicLink() || !st.isFile()) {
              return { ok: false, reason: `blocked slot entry ${name} is not a regular file` };
            }
          } catch {
            return { ok: false, reason: `blocked slot entry ${name} is not a regular file` };
          }
          continue;
        }
        return { ok: false, reason: `blocked slot contains execution/dispatch artifact ${name}` };
      }
      return { ok: true };
    },
  );
  if (!scan.ok) return { ok: false, reason: `cannot inspect blocked slot artifacts (${scan.error})` };
  return scan.value;
}

function parseAndValidateSlotAnchorObject(
  raw: unknown,
  expected: Pick<ExpectedSlotBinding, "itemId" | "runIndex" | "sourceSha256" | "slotLabel"> & {
    expectedBase?: { fixture: string; scenario: string } | null;
  },
  opts?: { maxWindowMs?: number },
): { ok: true; anchor: SlotAnchorRecord } | { ok: false; error: string } {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return { ok: false, error: "corrupt .anchor.json: expected object" };
  }
  const obj = raw as Record<string, unknown>;
  if (
    typeof obj["item_id"] !== "string" ||
    typeof obj["run_index"] !== "number" ||
    typeof obj["slot_id"] !== "number" ||
    typeof obj["source_sha256"] !== "string" ||
    typeof obj["slot_label"] !== "string" ||
    typeof obj["idem_key"] !== "string" ||
    typeof obj["request_hash"] !== "string" ||
    typeof obj["started_at"] !== "string" ||
    typeof obj["deadline_at"] !== "string" ||
    typeof obj["prepare_nonce"] !== "string" ||
    typeof obj["anchor_sha256"] !== "string"
  ) {
    return { ok: false, error: "corrupt .anchor.json: missing or invalid required fields" };
  }
  if (!HEX64_RE.test(obj["request_hash"]) || !HEX64_RE.test(obj["source_sha256"]) || !HEX64_RE.test(obj["anchor_sha256"])) {
    return { ok: false, error: "corrupt .anchor.json: invalid sha256 field format" };
  }
  if (obj["prepare_nonce"].length < 16) {
    return { ok: false, error: "corrupt .anchor.json: invalid prepare_nonce" };
  }
  if (!ISO_TS_RE.test(obj["started_at"]) || !ISO_TS_RE.test(obj["deadline_at"])) {
    return { ok: false, error: "corrupt .anchor.json: invalid timestamp format" };
  }
  const startedMs = Date.parse(obj["started_at"]);
  const deadlineMs = Date.parse(obj["deadline_at"]);
  if (!Number.isFinite(startedMs) || !Number.isFinite(deadlineMs) || deadlineMs < startedMs) {
    return { ok: false, error: "corrupt .anchor.json: invalid started_at/deadline_at range" };
  }
  if (opts?.maxWindowMs !== undefined) {
    const winCheck = validatePersistedTrapDeadlineWindow(obj["started_at"], obj["deadline_at"], opts.maxWindowMs);
    if (!winCheck.ok) {
      return { ok: false, error: "corrupt .anchor.json: deadline_at exceeds max trap window" };
    }
  }
  if (
    obj["item_id"] !== expected.itemId ||
    obj["run_index"] !== expected.runIndex ||
    obj["slot_id"] !== expected.runIndex ||
    obj["source_sha256"] !== expected.sourceSha256 ||
    obj["slot_label"] !== expected.slotLabel
  ) {
    return { ok: false, error: "corrupt .anchor.json: slot identity mismatch" };
  }
  const expectedIdemKey = `lci-${createHash("sha256").update(`${obj["request_hash"]}\n${obj["slot_label"]}`).digest("hex").slice(0, 40)}`;
  if (obj["idem_key"] !== expectedIdemKey) {
    return { ok: false, error: "corrupt .anchor.json: idem_key does not match request_hash + slot_label" };
  }
  const expectedAnchorSha = computeTrapTimeAnchorDigest(
    obj["idem_key"],
    obj["slot_label"],
    obj["request_hash"],
    obj["started_at"],
    obj["deadline_at"],
  );
  if (obj["anchor_sha256"] !== expectedAnchorSha) {
    return { ok: false, error: "corrupt .anchor.json: anchor_sha256 mismatch" };
  }
  if (obj["request_body"] !== undefined) {
    const bodyCheck = validateGoalCreateRequestBody(obj["request_body"], expected.expectedBase);
    if (!bodyCheck.ok) {
      return { ok: false, error: `corrupt .anchor.json: invalid request_body (${bodyCheck.error})` };
    }
    if (bodyCheck.requestHash !== obj["request_hash"]) {
      return { ok: false, error: "corrupt .anchor.json: request_body hash disagrees with request_hash" };
    }
    if (computeSlotIdempotencyKey(obj["request_body"], obj["slot_label"]) !== obj["idem_key"]) {
      return { ok: false, error: "corrupt .anchor.json: request_body disagrees with idem_key" };
    }
  }
  const record: SlotAnchorRecord = {
    item_id: obj["item_id"],
    run_index: obj["run_index"],
    slot_id: obj["slot_id"],
    source_sha256: obj["source_sha256"],
    slot_label: obj["slot_label"],
    idem_key: obj["idem_key"],
    request_hash: obj["request_hash"],
    ...(obj["request_body"] !== undefined ? { request_body: obj["request_body"] } : {}),
    started_at: obj["started_at"],
    deadline_at: obj["deadline_at"],
    prepare_nonce: obj["prepare_nonce"],
    anchor_sha256: obj["anchor_sha256"],
  };
  return { ok: true, anchor: record };
}

/**
 * R22-03: Read and validate an existing `.anchor.json` when `.intent.json` does not exist yet
 * (pre-intent crash recovery after `.anchor.json` write). Returns `{ ok: true, anchor: null }` when absent.
 */
export function readExistingSlotAnchorForResume(
  slotDir: string,
  expected: Pick<ExpectedSlotBinding, "itemId" | "runIndex" | "sourceSha256" | "slotLabel"> & {
    expectedBase?: { fixture: string; scenario: string } | null;
  },
  opts?: { boundSlotDir?: DirIdentity; maxWindowMs?: number },
): { ok: true; anchor: SlotAnchorRecord | null } | { ok: false; error: string } {
  const readRes = readRegularFileAnchored(slotDir, SLOT_ANCHOR_FILENAME, {
    ...(opts?.boundSlotDir ? { expectedDir: opts.boundSlotDir } : {}),
    maxBytes: MAX_SLOT_INTENT_JSON_BYTES,
  });
  if (readRes.status === "missing") {
    return { ok: true, anchor: null };
  }
  if (readRes.status === "error") {
    return { ok: false, error: readRes.error };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readRes.text) as unknown;
  } catch {
    return { ok: false, error: "corrupt .anchor.json: invalid JSON" };
  }
  const validated = parseAndValidateSlotAnchorObject(parsed, expected, opts);
  if (!validated.ok) return validated;
  return { ok: true, anchor: validated.anchor };
}

export function readValidatedSlotAnchor(
  slotDir: string,
  expected: Pick<ExpectedSlotBinding, "itemId" | "runIndex" | "sourceSha256" | "slotLabel"> & {
    idempotencyKey: string;
    requestHash: string;
    startedAt: string;
    deadlineAt: string;
    timeAnchorDigest: string;
    expectedBase?: { fixture: string; scenario: string } | null;
  },
  opts?: { boundSlotDir?: DirIdentity; maxWindowMs?: number },
): { ok: true; anchor: SlotAnchorRecord } | { ok: false; error: string } {
  const readRes = readRegularFileAnchored(slotDir, SLOT_ANCHOR_FILENAME, {
    ...(opts?.boundSlotDir ? { expectedDir: opts.boundSlotDir } : {}),
    maxBytes: MAX_SLOT_INTENT_JSON_BYTES,
  });
  if (readRes.status === "missing") {
    return { ok: false, error: "missing .anchor.json" };
  }
  if (readRes.status === "error") {
    return { ok: false, error: readRes.error };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(readRes.text) as unknown;
  } catch {
    return { ok: false, error: "corrupt .anchor.json: invalid JSON" };
  }
  const validated = parseAndValidateSlotAnchorObject(parsed, expected, opts);
  if (!validated.ok) return validated;
  const record = validated.anchor;
  if (
    record.idem_key !== expected.idempotencyKey ||
    record.request_hash !== expected.requestHash ||
    record.started_at !== expected.startedAt ||
    record.deadline_at !== expected.deadlineAt ||
    record.anchor_sha256 !== expected.timeAnchorDigest
  ) {
    return { ok: false, error: "corrupt .anchor.json: slot/time anchor mismatch" };
  }
  return { ok: true, anchor: record };
}

export function removePrepareRecordIfExists(slotDir: string, boundSlotDir?: { dev: bigint; ino: bigint }): void {
  withAnchoredDirHandle(
    slotDir,
    [],
    { ...(boundSlotDir ? { expectedRootDir: boundSlotDir } : {}), createMissing: false },
    ({ rel }) => {
      try {
        const ref = rel(".prepare.json");
        if (existsSync(ref) && !isSymlinkPath(ref)) unlinkSync(ref);
      } catch {
        // ignore
      }
    },
  );
}

export interface ResolveSlotOptions {
  trapDir: string;
  itemId: string;
  runIndex: number;
  globalKill: () => Promise<GlobalKillResult>;
  nowIso?: () => string;
}

/**
 * Retired-slot resolution helper.
 * CLOSED / ON HOLD under H-18 S13/S14 (Q-C8-R2-01): refuses to invoke `globalKill()` or write a
 * local-only `resolution.json` until server-side submission settlement bound and trusted kill-report
 * identity verification are ruled by the spec/C7 owners.
 */
export async function resolveRetiredSlot(
  opts: ResolveSlotOptions,
): Promise<{ exitCode: number; message: string; resolution?: SlotResolution }> {
  if (!isValidTrapItemId(opts.itemId) || !Number.isSafeInteger(opts.runIndex) || opts.runIndex < 1 || opts.runIndex > 10) {
    return { exitCode: 2, message: `invalid trap slot identifier: ${opts.itemId}/${String(opts.runIndex)}` };
  }
  const slotDirCheck = assertNoSymlinkSubdir(opts.trapDir, ["runs", opts.itemId, String(opts.runIndex)]);
  if (!slotDirCheck.ok) {
    return { exitCode: 2, message: slotDirCheck.error };
  }
  const slotDir = slotDirCheck.absPath;
  const resultPath = join(slotDir, "result.json");
  if (isSymlinkPath(resultPath) || isSymlinkPath(join(slotDir, "resolution.json"))) {
    return { exitCode: 2, message: "symlink not allowed in slot directory" };
  }
  if (!existsSync(resultPath)) {
    return { exitCode: 2, message: `slot result.json not found for ${opts.itemId}/${String(opts.runIndex)}` };
  }
  const existing = JSON.parse(readFileSync(resultPath, "utf8")) as { status?: string };
  if (existing.status !== "error") {
    return { exitCode: 2, message: `slot ${opts.itemId}/${String(opts.runIndex)} is not a retired error slot` };
  }
  await Promise.resolve();
  return {
    exitCode: 11,
    message:
      "HOLD (Q-C8-R2-01 / H-18 S13/S14): resolveRetiredSlot is disabled until server-side submission settlement bound and trusted kill-report verification contract are ruled; no kill issued and nothing written",
  };
}
