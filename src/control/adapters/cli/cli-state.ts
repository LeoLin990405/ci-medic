// Atomic CLI local state persistence (last-goal and pending-kill records under <dataDir>/cli/).
import { spawn, type ChildProcessLike } from "node:child_process";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  renameSync,
  rmdirSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import * as nodeFs from "node:fs";
import { platform, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { ulid } from "ulid";
import { writeUtf8BufferFully } from "../../../intake/index.js";
import {
  assertDirfdLeaf,
  dirfdAssertIdentity,
  dirfdMkdir,
  dirfdLinkToParent,
  dirfdMoveToBackup,
  dirfdRestoreBackup,
  dirfdUnlink,
  dirfdUnlinkIfInodeMatches,
  dirfdWriteFile,
  type DirfdOpOptions,
  type DirIdentity,
} from "./dirfd-ops.js";

const procGetUid = (process as unknown as { getuid?: () => number }).getuid?.bind(process);
const nodeReadSync = (
  nodeFs as unknown as {
    readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: number | null): number;
  }
).readSync;

const LOCK_HOLDER_PY = [
  "import errno, fcntl, sys",
  "ready = sys.argv[1]",
  "try:",
  "    try:",
  "        fcntl.flock(4, fcntl.LOCK_EX | fcntl.LOCK_NB)",
  "    except OSError as e:",
  "        if e.errno != errno.EBADF:",
  "            raise",
  "    fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)",
  "except OSError:",
  "    open(ready, 'w').write('BUSY')",
  "    sys.exit(11)",
  "open(ready, 'w').write('OK')",
  "try:",
  "    sys.stdin.read()",
  "except Exception:",
  "    pass",
  "sys.exit(0)",
].join("\n");

function holderStillAlive(child: ChildProcessLike): boolean {
  const exit = child as unknown as { exitCode?: number | null; signalCode?: string | null };
  // R34-06: an exited (possibly un-reaped) child is never "alive" just because kill(pid, 0)
  // still finds its zombie slot. The publisher also holds the lock fd directly, so a dead helper
  // no longer releases the lock regardless.
  if (exit.exitCode !== null && exit.exitCode !== undefined) return false;
  if (exit.signalCode !== null && exit.signalCode !== undefined) return false;
  if (typeof child.pid !== "number" || child.pid <= 0) return true;
  try {
    return child.kill(0);
  } catch {
    return false;
  }
}

function releaseKernelLock(lock: KernelLock): void {
  const child = lock.child;
  try {
    child.stdin?.end();
  } catch {
    // The pipe is already closed because the parent is going away.
  }
  const deadline = Date.now() + 2_000;
  while (holderStillAlive(child) && Date.now() < deadline) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
  }
  if (holderStillAlive(child)) {
    try {
      child.kill("SIGKILL");
    } catch {
      // The holder has already exited and the kernel dropped the lock.
    }
  }
  // R34-06: close the publisher-held lock fd LAST so the flock survives an early helper exit and
  // is released only when this publisher is truly done with the critical section.
  try {
    closeSync(lock.fd);
  } catch {
    // Already closed.
  }
}

interface KernelLock {
  readonly child: ChildProcessLike;
  readonly dev: number;
  readonly ino: number;
  readonly fd: number;
}

function holdKernelLock(lockPath: string, busyMessage: string, dirFd: number, pythonPath = "/usr/bin/python3"): KernelLock {
  let probe: Error | null = null;
  try {
    const st = statSync(pythonPath) as unknown as { isFile(): boolean };
    if (!st.isFile()) probe = new Error(`not a regular file: ${pythonPath}`);
  } catch (err) {
    probe = err instanceof Error ? err : new Error(String(err));
  }
  if (probe !== null) {
    throw new Error(`python3 lock holder failed to start: ${probe.message}`);
  }
  const fd = openSync(lockPath, constants.O_RDWR | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0), 0o600);
  const held = fstatSync(fd) as unknown as { dev: number; ino: number };
  const lockDev = held.dev;
  const lockIno = held.ino;
  const readyDir = mkdtempSync(join(tmpdir(), "cimedic-flock-"));
  const readyPath = join(readyDir, "ready");
  const spawnFailure: { error: Error | null } = { error: null };
  const child = spawn(pythonPath, ["-I", "-S", "-c", LOCK_HOLDER_PY, readyPath], {
    // FD 3 = lock-file inode; FD 4 = the pinned parent directory. flock(2) is per open file
    // description, so the publisher's own fds keep BOTH locks after the helper exits.
    stdio: ["pipe", "ignore", "ignore", fd, dirFd],
  });
  child.on("error", (err) => {
    spawnFailure.error = err instanceof Error ? err : new Error(String(err));
  });
  const deadline = Date.now() + 3_000;
  let status = "";
  while (status !== "OK" && status !== "BUSY" && spawnFailure.error === null && Date.now() < deadline) {
    try {
      status = readFileSync(readyPath, "utf8").trim();
    } catch {
      if (!holderStillAlive(child)) {
        spawnFailure.error = spawnFailure.error ?? new Error("exited before flock");
        break;
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  rmSync(readyDir, { recursive: true, force: true });
  if (spawnFailure.error !== null) {
    releaseKernelLock({ child, dev: lockDev, ino: lockIno, fd });
    throw new Error(`python3 lock holder failed to start: ${spawnFailure.error.message}`);
  }
  if (status !== "OK") {
    releaseKernelLock({ child, dev: lockDev, ino: lockIno, fd });
    throw new Error(busyMessage);
  }
  return { child, dev: lockDev, ino: lockIno, fd };
}

const DARWIN_CANONICAL_ROOT_ALIASES: Readonly<Record<string, string>> = {
  "/var": "/private/var",
  "/tmp": "/private/tmp",
  "/etc": "/private/etc",
};

// C1-CON-12 Idempotency-Key constraint (contracts/openapi/v1.yaml) plus path-safety guards.
const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9._:-]{8,128}$/;
const KILL_ID_RE = /^kill-[0-9a-f]{32}$/;
export const GOAL_ID_RE = /^g_[0-9A-HJKMNP-TV-Z]{26}$/;
const INSTANCE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const MAX_PENDING_KILL_BYTES = 64 * 1024;
const MAX_LAST_GOAL_BYTES = 4 * 1024;

export interface CliStateFsOps {
  readonly fsyncFileSync?: (fd: number, filePath: string) => void;
  readonly fsyncDirSync?: (fd: number, dirPath: string) => void;
  /** R23-03: optional write hook for deterministic short-write / failure injection in unit tests. */
  readonly writeBufferSync?: (
    fd: number,
    buffer: Buffer,
    offset?: number,
    length?: number,
    position?: number | null,
  ) => number;
  /** R27-04 (A1 #5 / A2 #5): Test-only hook fired before each trace file publish inside the ONE pinned
   *  verified output directory handle (index 0 = trace.jsonl, 1 = trace.head.json, 2 = trace.md). */
  readonly beforeTraceFilePublishForTest?: (leaf: string, index: number) => void;
  /** R29-04: fired after the staging directory is created and its birth (dev, ino) is bound,
   *  before any staged file is opened. */
  readonly afterTraceStagePinnedForTest?: (stageLeaf: string) => void;
  /** R30-02: fired after that file's backup rename and before the install rename.
   *  index 0 = trace.jsonl, 1 = trace.head.json, 2 = trace.md. */
  readonly onTraceInstallRenameForTest?: (index: number) => void;
  /** R30-02: fired while unlinking a moved backup AFTER the directory fsync has committed. */
  readonly onTraceBackupCleanupForTest?: (index: number) => void;
  /** R30-02: a post-commit backup-cleanup failure keeps the new snapshot and reports here. */
  readonly onTraceCommitWarning?: (message: string) => void;
  /** R32-03: fired after a crashed journal is restored and before the next generation is written. */
  readonly afterTraceRecoveryForTest?: () => void;
  /** R34-03: fired immediately before each actual backup move (leaf, index). */
  readonly beforeTraceBackupMoveForTest?: (leaf: string, index: number) => void;
  /** R34-03: fired immediately before each rollback mutation ("restore" | "reclaim", leaf). */
  readonly beforeTraceRollbackStepForTest?: (step: "restore" | "reclaim", leaf: string) => void;
  /** R34-03: fired immediately before the TRACE-directory commit fsync (after all installs). */
  readonly beforeTraceCommitDirFsyncForTest?: () => void;
  /** R32-04: fired after the journal is removed and before the export flock is released. */
  readonly onTraceWhileLockHeldAfterJournalCleanupForTest?: () => void;
  /** R33-05: fired after the output directory is pinned and before the lock/journal open. */
  readonly afterTraceDirPinnedForTest?: () => void;
  /** R33-05: fired after the held lock inode is recorded and verified, before journal read. */
  readonly afterTraceLockAcquiredForTest?: () => void;
  /** R32-03: options forwarded to the directory-install helper. */
  readonly dirfdRenameOptionsForTest?: DirfdOpOptions;
  /** R32-03: options forwarded to the directory-create helper. */
  readonly dirfdMkdirOptionsForTest?: DirfdOpOptions;
}

const CLI_O_DIRECTORY = (constants as unknown as Record<string, number | undefined>)["O_DIRECTORY"] ?? 0;
const CLI_DIR_FLAGS = constants.O_RDONLY | CLI_O_DIRECTORY | (constants.O_NOFOLLOW ?? 0);

type CliPinnedDir = {
  readonly fd: number;
  readonly devIno: { readonly dev: number; readonly ino: number } | null;
};

const cliProcRt = (
  globalThis as { process?: { cwd?: () => string; chdir?: (d: string) => void } }
).process;

/**
 * Walks/create every missing segment from `/` down to `absDir` ONE segment at a time via kernel-pinned
 * `chdir` + `O_DIRECTORY | O_NOFOLLOW` relative `openSync`/`mkdirSync` (R25-01 / A1 #1 / A2 #4,
 * mirroring git-safety `ensureDirectoryPathSegmentsVerified`). On success the process cwd is LEFT pinned
 * to `absDir` and the returned fd refers to that exact directory vnode; the caller MUST restore cwd.
 * A writable ancestor swapped to a bystander symlink mid-walk is rejected by the absolute-prefix
 * `(dev, ino)` re-verification with 0 bystander writes.
 */
function walkPinnedCliDirSegments(absDir: string, createMissing: boolean, mode = 0o700): CliPinnedDir {
  let absTarget = resolve(absDir);
  if (platform() === "darwin") {
    for (const [alias, real] of Object.entries(DARWIN_CANONICAL_ROOT_ALIASES)) {
      if (absTarget === alias || absTarget.startsWith(`${alias}/`)) {
        let realAlias: string;
        try {
          realAlias = realpathSync(alias);
        } catch {
          throw new Error(`CLI state path contains untrusted symlink: ${alias}`);
        }
        if (realAlias !== real) {
          throw new Error(`CLI state path contains untrusted symlink: ${alias}`);
        }
        absTarget = real + absTarget.slice(alias.length);
        break;
      }
    }
  }
  const segments = absTarget.split("/").filter((s) => s.length > 0);
  let curFd = openSync("/", CLI_DIR_FLAGS);
  try {
    cliProcRt?.chdir?.("/");
    const rootFst = fstatSync(curFd);
    const rootDot = cliLstat(".");
    if (rootDot.dev !== rootFst.dev || rootDot.ino !== rootFst.ino) {
      throw new Error("CLI state walk root changed during verification (TOCTOU)");
    }
    let prefix = "";
    for (const seg of segments) {
      const parentPath = prefix === "" ? "/" : prefix;
      const verifyPinnedParent = (): void => {
        const dot = cliLstat(".");
        const fst = fstatSync(curFd);
        if (dot.isSymbolicLink() || !dot.isDirectory() || dot.dev !== fst.dev || dot.ino !== fst.ino) {
          throw new Error(`CLI state path changed during walk (TOCTOU): ${parentPath}`);
        }
        const parentSt = cliLstat(parentPath);
        if (
          parentSt.isSymbolicLink() ||
          !parentSt.isDirectory() ||
          parentSt.dev !== fst.dev ||
          parentSt.ino !== fst.ino
        ) {
          throw new Error(`CLI state path contains untrusted symlink: ${parentPath}`);
        }
      };
      verifyPinnedParent();
      prefix = `${prefix}/${seg}`;
      let nextFd: number;
      try {
        nextFd = openSync(seg, CLI_DIR_FLAGS);
      } catch (err) {
        if (errorCodeOf(err) !== "ENOENT" || !createMissing) {
          throw err;
        }
        verifyPinnedParent();
        mkdirSync(seg, { mode });
        nextFd = openSync(seg, CLI_DIR_FLAGS);
      }
      try {
        cliProcRt?.chdir?.(seg);
        const dot = cliLstat(".");
        const nfst = fstatSync(nextFd);
        if (dot.isSymbolicLink() || !dot.isDirectory() || dot.dev !== nfst.dev || dot.ino !== nfst.ino) {
          throw new Error(`CLI state path component is not a directory: ${prefix}`);
        }
        const prefSt = cliLstat(prefix);
        if (
          prefSt.isSymbolicLink() ||
          !prefSt.isDirectory() ||
          prefSt.dev !== nfst.dev ||
          prefSt.ino !== nfst.ino
        ) {
          throw new Error(`CLI state path contains untrusted symlink: ${prefix}`);
        }
      } catch (err) {
        closeSync(nextFd);
        throw err;
      }
      closeSync(curFd);
      curFd = nextFd;
    }
    const fst = fstatSync(curFd);
    return { fd: curFd, devIno: statDevInoOf(fst) };
  } catch (err) {
    try {
      closeSync(curFd);
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Pins the process cwd to `absDir` via the kernel-pinned segment walk, runs `fn` (which MUST use
 * single-segment relative names), then restores cwd and closes the pinned fd. `fn` receives the pinned
 * directory fd + `(dev, ino)` so it can fsync and re-verify identity before/after each mutation.
 */
function withPinnedCliDir<T>(
  absDir: string,
  createMissing: boolean,
  fn: (pinned: CliPinnedDir) => T,
  mode = 0o700,
): T {
  const origCwd = cliProcRt?.cwd?.() ?? ".";
  let pinned: CliPinnedDir | null = null;
  try {
    pinned = walkPinnedCliDirSegments(absDir, createMissing, mode);
    const dot = cliLstat(".");
    if (
      pinned.devIno !== null &&
      (dot.isSymbolicLink() || !dot.isDirectory() || dot.dev !== pinned.devIno.dev || dot.ino !== pinned.devIno.ino)
    ) {
      throw new Error(`CLI state directory changed during pin (TOCTOU): ${absDir}`);
    }
    return fn(pinned);
  } finally {
    try {
      cliProcRt?.chdir?.(origCwd);
    } catch {
      // ignore
    }
    if (pinned !== null) {
      try {
        closeSync(pinned.fd);
      } catch {
        // ignore
      }
    }
  }
}

function fsyncDirectoryPathStrict(dirPath: string, fsOps?: CliStateFsOps): void {
  withPinnedCliDir(dirPath, false, ({ fd }) => {
    const fst = fstatSync(fd);
    if (!fst.isDirectory()) {
      throw new Error(`state path is not a directory: ${dirPath}`);
    }
    const doFsync = fsOps?.fsyncDirSync ?? ((f: number) => fsyncSync(f));
    doFsync(fd, dirPath);
  });
}

export interface PendingKillRecord {
  readonly idempotency_key: string;
  readonly scope: "goal" | "global";
  readonly actor_role?: "operator" | "admin";
  readonly goal_id?: string;
  readonly kill_id?: string;
  readonly goal_ids?: string[];
  /** Canonical target API base URL captured before the initial POST (R10-02 / A1 C1 / A2 #2). */
  readonly api_url?: string;
  /** Target backend instance identity captured via non-mutating probe before initial POST (R12-02 / A2 #4). */
  readonly instance_id?: string;
  /** True when the record was persisted before pre-POST backend identity binding succeeded (R13-01 / A1 #1 / A2 #2). */
  readonly unsubmitted?: boolean;
}

type WhatwgUrlLike = {
  readonly protocol: string;
  readonly username: string;
  readonly password: string;
  readonly hostname: string;
  readonly port: string;
  readonly pathname: string;
  readonly search: string;
  readonly hash: string;
};

const WhatwgURL = (globalThis as unknown as { URL: new (input: string) => WhatwgUrlLike }).URL;

export function canonicalizeApiUrl(rawUrl: unknown): string | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (
    trimmed.length === 0 ||
    /[\s\u0000-\u001f\u007f]/.test(trimmed) ||
    trimmed.includes("?") ||
    trimmed.includes("#") ||
    trimmed.includes("\\")
  ) {
    return null;
  }
  const schemeEnd = trimmed.indexOf("://");
  if (schemeEnd <= 0) return null;
  const afterScheme = trimmed.slice(schemeEnd + 3);
  const firstSlash = afterScheme.indexOf("/");
  const rawAuthority = firstSlash === -1 ? afterScheme : afterScheme.slice(0, firstSlash);
  if (rawAuthority.length === 0 || rawAuthority.includes("@")) {
    return null;
  }
  let parsed: WhatwgUrlLike;
  try {
    parsed = new WhatwgURL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username !== "" || parsed.password !== "") return null;
  if (parsed.search !== "" || parsed.hash !== "") return null;
  if (parsed.hostname.length === 0) return null;

  let port = parsed.port;
  if (port.length > 0) {
    const portNum = Number(port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) return null;
    if ((parsed.protocol === "http:" && portNum === 80) || (parsed.protocol === "https:" && portNum === 443)) {
      port = "";
    } else {
      port = String(portNum);
    }
  }
  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.protocol}//${parsed.hostname}${port ? `:${port}` : ""}${cleanPath}`;
}

export interface PendingKillInspection {
  readonly records: PendingKillRecord[];
  readonly corruptFiles: string[];
  readonly dirError?: string;
}

export function isValidPendingKillKey(key: unknown): key is string {
  return (
    typeof key === "string" &&
    IDEMPOTENCY_KEY_RE.test(key) &&
    !key.startsWith(".") &&
    !key.includes("..")
  );
}

function errorCodeOf(err: unknown): string {
  if (err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string") {
    return (err as { code: string }).code;
  }
  return err instanceof Error ? err.message : String(err);
}

const O_DIRECTORY_FLAG = (constants as unknown as Record<string, number | undefined>)["O_DIRECTORY"] ?? 0;

function statDevInoOf(st: unknown): { readonly dev: number; readonly ino: number } | null {
  if (!st || typeof st !== "object") return null;
  const rec = st as { dev?: unknown; ino?: unknown };
  if (typeof rec.dev === "number" && typeof rec.ino === "number") {
    return { dev: rec.dev, ino: rec.ino };
  }
  return null;
}

type CliWalkStat = {
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
  isFile(): boolean;
  mode: number;
  dev: number;
  ino: number;
  uid?: number;
};
const cliLstat = (p: string): CliWalkStat => lstatSync(p) as unknown as CliWalkStat;

/**
 * Walks EVERY path component from `/` down to `targetPath` via `lstatSync`, rejecting:
 * - any symlink (allowing ONLY canonical macOS root OS aliases `/var -> /private/var`,
 *   `/tmp -> /private/tmp`, `/etc -> /private/etc` verified via `realpathSync`),
 * - any existing parent directory strictly above `targetPath` that is group- or world-writable
 *   (`mode & 0o022 !== 0`, except root-owned sticky temp roots like `/tmp` / `/private/tmp`), or
 *   owned by another non-root user (R8-03 / R9-05 / A2 Imp #2).
 */
export function assertNoUntrustedSymlinkInCliAncestors(targetPath: string): void {
  const absTarget = resolve(targetPath);
  const parts: string[] = [];
  let cur = absTarget;
  for (;;) {
    parts.push(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  parts.reverse();
  const isDarwin = platform() === "darwin";
  const currentUid = procGetUid ? procGetUid() : undefined;

  for (let i = 0; i < parts.length; i += 1) {
    const p = parts[i]!;
    let st: ReturnType<typeof lstatSync> & { mode?: number; uid?: number };
    try {
      st = lstatSync(p) as ReturnType<typeof lstatSync> & { mode?: number; uid?: number };
    } catch (err) {
      if (errorCodeOf(err) === "ENOENT") {
        break;
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      if (isDarwin) {
        const expectedReal = DARWIN_CANONICAL_ROOT_ALIASES[p];
        if (expectedReal) {
          try {
            if (realpathSync(p) === expectedReal) {
              continue;
            }
          } catch {
            // Fall through and reject.
          }
        }
      }
      throw new Error(`CLI state path contains untrusted symlink ancestor: ${p}`);
    }
    if (i < parts.length - 1) {
      if (!st.isDirectory()) {
        throw new Error(`CLI state ancestor is not a directory: ${p}`);
      }
      const mode = typeof st.mode === "number" ? st.mode : 0;
      const uid = typeof st.uid === "number" ? st.uid : undefined;
      const isRootStickyTemp = uid === 0 && (mode & 0o1000) !== 0;
      if (!isRootStickyTemp && (mode & 0o022) !== 0) {
        throw new Error(`CLI state ancestor is group- or world-writable: ${p}`);
      }
      if (currentUid !== undefined && uid !== undefined && uid !== 0 && uid !== currentUid) {
        throw new Error(`CLI state ancestor uid mismatch: ${p}`);
      }
    }
  }
}

function assertSafeOwnedDir(dirPath: string): { readonly dev: number; readonly ino: number } | null {
  const st = lstatSync(dirPath) as unknown as {
    isSymbolicLink(): boolean;
    isDirectory(): boolean;
    mode: number;
    uid?: number;
    dev?: number;
    ino?: number;
  };
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`state directory is not a regular directory: ${dirPath}`);
  }
  if ((st.mode & 0o022) !== 0) {
    throw new Error(`state directory is group- or world-writable: ${dirPath}`);
  }
  const currentUid = procGetUid ? procGetUid() : undefined;
  if (currentUid !== undefined && typeof st.uid === "number" && st.uid !== currentUid) {
    throw new Error(`state directory uid mismatch: ${dirPath}`);
  }
  return statDevInoOf(st);
}

function openPinnedSafeOwnedDir(dirPath: string): {
  readonly fd: number;
  readonly devIno: { readonly dev: number; readonly ino: number } | null;
} {
  // R25-01 (A1 #1 / A2 #4): open the directory via the kernel-pinned single-segment walk from `/`
  // (never a full-path openSync), then restore cwd while keeping the verified fd open.
  const origCwd = cliProcRt?.cwd?.() ?? ".";
  let walked: CliPinnedDir;
  try {
    walked = walkPinnedCliDirSegments(dirPath, false);
  } finally {
    try {
      cliProcRt?.chdir?.(origCwd);
    } catch {
      // ignore
    }
  }
  const fd = walked.fd;
  try {
    const fst = fstatSync(fd) as unknown as {
      isDirectory(): boolean;
      mode: number;
      uid?: number;
      dev?: number;
      ino?: number;
    };
    if (!fst.isDirectory()) {
      throw new Error(`state directory fd is not a directory: ${dirPath}`);
    }
    if ((fst.mode & 0o022) !== 0) {
      throw new Error(`state directory is group- or world-writable: ${dirPath}`);
    }
    const currentUid = procGetUid ? procGetUid() : undefined;
    if (currentUid !== undefined && typeof fst.uid === "number" && fst.uid !== currentUid) {
      throw new Error(`state directory uid mismatch: ${dirPath}`);
    }
    const devIno = statDevInoOf(fst);
    const lstDevIno = assertSafeOwnedDir(dirPath);
    if (
      devIno !== null &&
      lstDevIno !== null &&
      (devIno.dev !== lstDevIno.dev || devIno.ino !== lstDevIno.ino)
    ) {
      throw new Error(`state directory changed during open (TOCTOU): ${dirPath}`);
    }
    return { fd, devIno };
  } catch (err) {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Unconditionally fsyncs every owned/creatable ancestor directory from the nearest durable pre-existing
 * ancestor down through `dirname(canonicalRoot)` (R16-03 / A1 #3 / A2 #4).
 * Ensures that if an earlier multi-level `mkdir` created `dataDir` (or intermediate ancestors) and failed
 * while syncing a parent directory entry, subsequent retries and `kill --resume` NEVER skip syncing
 * those ancestor directory entries before dispatching an HTTP POST.
 */
function fsyncDurableDataDirAncestors(canonicalRoot: string, fsOps?: CliStateFsOps): void {
  const currentUid = procGetUid ? procGetUid() : undefined;
  const ancestors: string[] = [];
  let cur = dirname(canonicalRoot);
  while (cur !== dirname(cur)) {
    const st = lstatSync(cur) as unknown as {
      isSymbolicLink(): boolean;
      isDirectory(): boolean;
      mode: number;
      uid?: number;
    };
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`CLI state ancestor is not a real directory: ${cur}`);
    }
    if (currentUid !== undefined && typeof st.uid === "number") {
      if (st.uid === currentUid) {
        ancestors.push(cur);
        cur = dirname(cur);
        continue;
      }
      // Root-owned sticky temp root (e.g. `/private/tmp` or `/tmp`) can hold newly created child entries.
      if (st.uid === 0 && (st.mode & 0o1000) !== 0 && (st.mode & 0o002) !== 0) {
        ancestors.push(cur);
      }
      break;
    }
    ancestors.push(cur);
    cur = dirname(cur);
  }
  ancestors.reverse();
  for (const dir of ancestors) {
    fsyncDirectoryPathStrict(dir, fsOps);
  }
}

function ensureAnchoredCliStateDir(
  dataDir: string,
  segments: readonly string[],
  fsOps?: CliStateFsOps,
): string {
  const absRoot = resolve(dataDir);
  assertNoUntrustedSymlinkInCliAncestors(absRoot);
  try {
    assertSafeOwnedDir(absRoot);
  } catch (err) {
    if (errorCodeOf(err) !== "ENOENT") {
      throw err;
    }
    // Create each missing prefix directory one by one and fsync both the new dir and its parent (R14-01 / A1 #5 / A2 #3).
    const missingParts: string[] = [];
    let probe = absRoot;
    while (true) {
      try {
        lstatSync(probe);
        break;
      } catch (e) {
        if (errorCodeOf(e) !== "ENOENT") throw e;
        missingParts.push(probe);
        const parent = dirname(probe);
        if (parent === probe) break;
        probe = parent;
      }
    }
    missingParts.reverse();
    for (const part of missingParts) {
      // R25-01 (A1 #1 / A2 #4): single-segment relative mkdir inside the kernel-pinned parent.
      withPinnedCliDir(dirname(part), false, () => {
        try {
          mkdirSync(basename(part), { mode: 0o700 });
        } catch (mkdirErr) {
          if (errorCodeOf(mkdirErr) !== "EEXIST") throw mkdirErr;
        }
      });
      assertNoUntrustedSymlinkInCliAncestors(part);
      assertSafeOwnedDir(part);
      const canonicalPart = realpathSync(part);
      fsyncDirectoryPathStrict(canonicalPart, fsOps);
      fsyncDirectoryPathStrict(dirname(canonicalPart), fsOps);
    }
    assertNoUntrustedSymlinkInCliAncestors(absRoot);
    assertSafeOwnedDir(absRoot);
  }
  const canonicalRoot = realpathSync(absRoot);
  // R15-02 / R16-03 (A1 #3 / A2 #4): Unconditionally fsync ALL creatable ancestor directories
  // (`nearest durable ancestor -> ... -> dirname(dataDir)`) AND the owned CLI state chain
  // (`dataDir -> cli -> pending-kill`) even when directories already existed (`!created`),
  // so retries and `kill --resume` after an earlier failed parent-dir fsync always reach durability before POST.
  fsyncDurableDataDirAncestors(canonicalRoot, fsOps);
  if (segments.length === 0) {
    fsyncDirectoryPathStrict(canonicalRoot, fsOps);
  }
  let cur = absRoot;
  for (let i = 0; i < segments.length; i += 1) {
    cur = join(cur, segments[i]!);
    try {
      assertSafeOwnedDir(cur);
    } catch (err) {
      if (errorCodeOf(err) !== "ENOENT") {
        throw err;
      }
      // R25-01 (A1 #1 / A2 #4): single-segment relative mkdir inside the kernel-pinned parent.
      withPinnedCliDir(dirname(cur), false, () => {
        mkdirSync(basename(cur), { mode: 0o700 });
      });
      assertSafeOwnedDir(cur);
    }
    const expectedCanonical = join(canonicalRoot, ...segments.slice(0, i + 1));
    if (realpathSync(cur) !== expectedCanonical) {
      throw new Error(`state directory resolved outside anchored dataDir: ${cur}`);
    }
    fsyncDirectoryPathStrict(expectedCanonical, fsOps);
    fsyncDirectoryPathStrict(dirname(expectedCanonical), fsOps);
  }
  return join(canonicalRoot, ...segments);
}

type ExistingStateDirResolution =
  | {
      readonly ok: true;
      readonly canonicalDir: string;
      readonly dirFd: number;
      readonly verifyUnchanged: () => boolean;
      readonly close: () => void;
    }
  | { readonly ok: false; readonly missing: true }
  | { readonly ok: false; readonly missing: false; readonly error: string };

function resolveAnchoredExistingCliStateDir(
  dataDir: string,
  segments: readonly string[],
): ExistingStateDirResolution {
  const absRoot = resolve(dataDir);
  try {
    assertNoUntrustedSymlinkInCliAncestors(absRoot);
  } catch (err) {
    return {
      ok: false,
      missing: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  let rootDevIno: { readonly dev: number; readonly ino: number } | null = null;
  try {
    rootDevIno = assertSafeOwnedDir(absRoot);
  } catch (err) {
    if (errorCodeOf(err) === "ENOENT") {
      return { ok: false, missing: true };
    }
    return {
      ok: false,
      missing: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  const canonicalRoot = realpathSync(absRoot);
  let cur = absRoot;
  for (let i = 0; i < segments.length; i += 1) {
    cur = join(cur, segments[i]!);
    try {
      assertSafeOwnedDir(cur);
    } catch (err) {
      if (errorCodeOf(err) === "ENOENT") {
        return { ok: false, missing: true };
      }
      return {
        ok: false,
        missing: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    const expectedCanonical = join(canonicalRoot, ...segments.slice(0, i + 1));
    if (realpathSync(cur) !== expectedCanonical) {
      return {
        ok: false,
        missing: false,
        error: `state directory resolved outside anchored dataDir: ${cur}`,
      };
    }
  }
  const canonicalDir = join(canonicalRoot, ...segments);
  let pinned: { readonly fd: number; readonly devIno: { readonly dev: number; readonly ino: number } | null };
  try {
    pinned = openPinnedSafeOwnedDir(canonicalDir);
  } catch (err) {
    if (errorCodeOf(err) === "ENOENT") {
      return { ok: false, missing: true };
    }
    return {
      ok: false,
      missing: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    try {
      closeSync(pinned.fd);
    } catch {
      // ignore
    }
  };
  const verifyUnchanged = (): boolean => {
    try {
      assertNoUntrustedSymlinkInCliAncestors(absRoot);
      const curRootDevIno = assertSafeOwnedDir(absRoot);
      if (
        rootDevIno !== null &&
        curRootDevIno !== null &&
        (curRootDevIno.dev !== rootDevIno.dev || curRootDevIno.ino !== rootDevIno.ino)
      ) {
        return false;
      }
      if (realpathSync(absRoot) !== canonicalRoot) return false;
      const curDirDevIno = assertSafeOwnedDir(canonicalDir);
      if (
        pinned.devIno !== null &&
        curDirDevIno !== null &&
        (curDirDevIno.dev !== pinned.devIno.dev || curDirDevIno.ino !== pinned.devIno.ino)
      ) {
        return false;
      }
      return realpathSync(canonicalDir) === canonicalDir;
    } catch {
      return false;
    }
  };
  if (!verifyUnchanged()) {
    close();
    return {
      ok: false,
      missing: false,
      error: `state directory changed during validation (TOCTOU): ${canonicalDir}`,
    };
  }
  return { ok: true, canonicalDir, dirFd: pinned.fd, verifyUnchanged, close };
}

export type BoundedFileReadResult =
  | { readonly ok: true; readonly bytes: Buffer }
  | {
      readonly ok: false;
      readonly code: "enoent" | "symlink" | "not_regular" | "too_large" | "unsafe_mode" | "uid_mismatch" | "io";
    };

/**
 * Opens a regular file non-blockingly with O_NONBLOCK | O_NOFOLLOW, verifies regular file + byte cap
 * (and optional owner UID + non-world-writable mode) on the SAME fd via fstatSync, and reads from that
 * fd so symlinks, FIFOs, sockets, devices, directories, and oversized/untrusted files are rejected without blocking.
 */
export function readBoundedRegularFileNoFollow(
  filePath: string,
  maxBytes: number,
  opts?: { readonly requireTrustedOwnership?: boolean },
): BoundedFileReadResult {
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
  let fd: number | null = null;
  try {
    fd = openSync(filePath, flags);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { ok: false, code: "enoent" };
    if (code === "ELOOP" || code === "EMLINK") return { ok: false, code: "symlink" };
    if (code === "ENXIO") return { ok: false, code: "not_regular" };
    try {
      const st = lstatSync(filePath);
      if (st.isSymbolicLink()) return { ok: false, code: "symlink" };
      if (!st.isFile()) return { ok: false, code: "not_regular" };
    } catch {
      // ignore
    }
    return { ok: false, code: "io" };
  }
  try {
    const st = fstatSync(fd) as unknown as {
      isFile(): boolean;
      size: number;
      mode: number;
      uid?: number;
    };
    if (!st.isFile()) {
      return { ok: false, code: "not_regular" };
    }
    if (opts?.requireTrustedOwnership) {
      if ((st.mode & 0o022) !== 0) {
        return { ok: false, code: "unsafe_mode" };
      }
      const currentUid = procGetUid ? procGetUid() : undefined;
      if (currentUid !== undefined && typeof st.uid === "number" && st.uid !== currentUid) {
        return { ok: false, code: "uid_mismatch" };
      }
    }
    if (st.size > maxBytes) {
      return { ok: false, code: "too_large" };
    }
    // R33-05: bound the actual read, not just the pre-open size. A writer that grows the
    // file after fstat can never make this read more than maxBytes + 1 bytes.
    const bytes = Buffer.alloc(st.size + 1);
    let total = 0;
    while (total < bytes.length) {
      const n = nodeReadSync(fd, bytes, total, bytes.length - total, total);
      if (n <= 0) break;
      total += n;
    }
    if (total > maxBytes) {
      return { ok: false, code: "too_large" };
    }
    return { ok: true, bytes: bytes.subarray(0, total) };
  } catch {
    return { ok: false, code: "io" };
  } finally {
    closeSync(fd);
  }
}

export function ensureSafeDirNoSymlink(targetDir: string, mode = 0o700): string {
  const absTarget = resolve(targetDir);
  assertNoUntrustedSymlinkInCliAncestors(absTarget);
  // R26-04 (A2 #3): create (if missing) and verify the directory via the kernel-pinned single-segment
  // walk (cwd pinned to each verified parent), NEVER a full-path mkdirSync. An ancestor swapped right at
  // the mkdir boundary is caught by the pinned-parent re-verification, so the directory and the 3 trace
  // files are never created/written off-tree.
  withPinnedCliDir(absTarget, true, (pinned) => {
    const fst = fstatSync(pinned.fd) as unknown as {
      isDirectory(): boolean;
      mode: number;
      uid?: number;
    };
    if (!fst.isDirectory() || (fst.mode & 0o022) !== 0) {
      throw new Error(`trace output directory is not a safe owned directory: ${targetDir}`);
    }
    const currentUid = procGetUid ? procGetUid() : undefined;
    if (currentUid !== undefined && typeof fst.uid === "number" && fst.uid !== currentUid) {
      throw new Error(`trace output directory uid mismatch: ${targetDir}`);
    }
  }, mode);
  assertNoUntrustedSymlinkInCliAncestors(absTarget);
  assertSafeOwnedDir(absTarget);
  return realpathSync(absTarget);
}

export function writeAtomic(
  targetPath: string,
  content: string,
  mode = 0o600,
  fsOps?: CliStateFsOps,
): void {
  const parentDir = resolve(dirname(targetPath));
  assertNoUntrustedSymlinkInCliAncestors(parentDir);
  try {
    assertSafeOwnedDir(parentDir);
  } catch (err) {
    if (errorCodeOf(err) !== "ENOENT") {
      throw err;
    }
    // R25-01 (A1 #1 / A2 #4): create missing parent segments via the kernel-pinned walk (never a
    // full-path recursive mkdirSync).
    withPinnedCliDir(parentDir, true, () => undefined);
    assertNoUntrustedSymlinkInCliAncestors(parentDir);
    assertSafeOwnedDir(parentDir);
  }
  const canonicalParent = realpathSync(parentDir);
  const leaf = basename(targetPath);
  const canonicalTarget = join(canonicalParent, leaf);
  if (dirname(canonicalTarget) !== canonicalParent) {
    throw new Error(`target path escaped parent directory: ${targetPath}`);
  }

  // R25-01 (A1 #1 / A2 #4): all create/write/fsync/rename/unlink mutations use single-segment relative
  // names while the process cwd is kernel-pinned to the verified parent directory vnode.
  withPinnedCliDir(canonicalParent, false, (pinnedParent) => {
    writeAtomicRelative(pinnedParent, leaf, content, mode, fsOps, parentDir, canonicalParent);
  });
}

/**
 * R27-04 (A1 #5 / A2 #5): the atomic tmp-write + fsync + rename + dir-fsync body operating on an
 * ALREADY kernel-pinned, verified parent directory handle (cwd pinned to it). Shared by `writeAtomic`
 * (one file, one walk) and `publishTraceFilesPinned` (three files, ONE retained handle).
 */
function writeAtomicRelative(
  pinnedParent: CliPinnedDir,
  leaf: string,
  content: string,
  mode: number,
  fsOps: CliStateFsOps | undefined,
  parentDir: string,
  canonicalParent: string,
): void {
  const canonicalTarget = join(canonicalParent, leaf);
  const tmpLeaf = `${leaf}.tmp-${process.pid}-${ulid()}`;
  const tmpPath = join(canonicalParent, tmpLeaf);
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const doFsyncFile = fsOps?.fsyncFileSync ?? ((f: number) => fsyncSync(f));
  const doFsyncDir = fsOps?.fsyncDirSync ?? ((d: number) => fsyncSync(d));

  // Refuse replacing a symlink or non-regular target.
  try {
    const existing = lstatSync(leaf) as unknown as {
      isSymbolicLink(): boolean;
      isFile(): boolean;
      mode: number;
      uid?: number;
    };
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error(`target path is not a regular file: ${canonicalTarget}`);
    }
    if ((existing.mode & 0o022) !== 0) {
      throw new Error(`target file is group- or world-writable: ${canonicalTarget}`);
    }
    const currentUid = procGetUid ? procGetUid() : undefined;
    if (currentUid !== undefined && typeof existing.uid === "number" && existing.uid !== currentUid) {
      throw new Error(`target file uid mismatch: ${canonicalTarget}`);
    }
  } catch (err) {
    if (errorCodeOf(err) !== "ENOENT") {
      throw err;
    }
  }

  let fd: number | null = null;
  let renamed = false;
  try {
    fd = openSync(tmpLeaf, flags, mode);
    const doWrite = fsOps?.writeBufferSync ?? writeSync;
    writeUtf8BufferFully(fd, content, doWrite);
    doFsyncFile(fd, tmpPath);
    closeSync(fd);
    fd = null;
    // Re-verify parent (dev, ino) & ancestors and target non-symlink immediately before atomic rename (TOCTOU guard).
    assertNoUntrustedSymlinkInCliAncestors(parentDir);
    const curParentDevIno = assertSafeOwnedDir(canonicalParent);
    if (
      pinnedParent.devIno !== null &&
      curParentDevIno !== null &&
      (curParentDevIno.dev !== pinnedParent.devIno.dev || curParentDevIno.ino !== pinnedParent.devIno.ino)
    ) {
      throw new Error(`parent directory changed during write (TOCTOU): ${canonicalParent}`);
    }
    const dot = cliLstat(".");
    if (
      pinnedParent.devIno !== null &&
      (dot.isSymbolicLink() || !dot.isDirectory() || dot.dev !== pinnedParent.devIno.dev || dot.ino !== pinnedParent.devIno.ino)
    ) {
      throw new Error(`parent directory changed during write (TOCTOU): ${canonicalParent}`);
    }
    try {
      const recheck = lstatSync(leaf);
      if (recheck.isSymbolicLink() || !recheck.isFile()) {
        throw new Error(`target path is not a regular file: ${canonicalTarget}`);
      }
    } catch (err) {
      if (errorCodeOf(err) !== "ENOENT") {
        throw err;
      }
    }
    renameSync(tmpLeaf, leaf);
    renamed = true;
    // R14-01 (A1 #5 / A2 #3): Strictly fsync the pinned parent directory AFTER renameSync so the directory entry
    // is durable BEFORE any HTTP POST is dispatched; NEVER swallow directory fsync errors!
    doFsyncDir(pinnedParent.fd, canonicalParent);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    if (!renamed) {
      try {
        unlinkSync(tmpLeaf);
      } catch {
        // ignore
      }
    }
    throw err;
  }
}

const TRACE_EXPORT_LEAVES: ReadonlySet<string> = new Set(["trace.jsonl", "trace.head.json", "trace.md"]);
const TRACE_RUN_ID_RE = /^[0-9a-f]{8,32}$/;
const MAX_TRACE_JOURNAL_BYTES = 65_536;

interface TraceInstallIntent {
  readonly leaf: string;
  readonly sourceDev: number;
  readonly sourceIno: number;
}

interface TraceBackupIntent {
  readonly leaf: string;
  readonly bak: string;
  /** The pre-existing target inode this backup is allowed to hold (R34-05). */
  readonly sourceDev: number;
  readonly sourceIno: number;
}

interface TraceExportJournal {
  readonly phase: "installing" | "installed" | "committing" | "committed" | "rolling_back";
  readonly runId: string;
  readonly files: readonly string[];
  /** Backups that were ACTUALLY moved (not merely planned). */
  readonly backups: readonly { readonly leaf: string; readonly bak: string }[];
  readonly installed: readonly string[];
  /** R33-03: staged source (dev, ino) persisted BEFORE any target rename. */
  readonly intended: readonly TraceInstallIntent[];
  /** R34-03/05: every backup this publish may have created, with the old target inode. */
  readonly backupIntents: readonly TraceBackupIntent[];
}

function parseTraceExportJournal(raw: string): TraceExportJournal {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("refusing trace export journal");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("refusing trace export journal");
  }
  const body = parsed as Record<string, unknown>;
  if (body["v"] !== 1) throw new Error("refusing trace export journal");
  const phase = body["phase"];
  if (
    phase !== "installing" &&
    phase !== "installed" &&
    phase !== "committing" &&
    phase !== "committed" &&
    phase !== "rolling_back"
  ) {
    throw new Error("refusing trace export journal");
  }
  const runId = body["runId"];
  if (typeof runId !== "string" || !TRACE_RUN_ID_RE.test(runId)) throw new Error("refusing trace export journal");
  const files = body["files"];
  const installed = body["installed"];
  const backups = body["backups"];
  const rawIntended = body["intended"] ?? [];
  if (!Array.isArray(files) || !Array.isArray(installed) || !Array.isArray(backups)) {
    throw new Error("refusing trace export journal");
  }
  if (files.length > 3 || installed.length > 3 || backups.length > 3) throw new Error("refusing trace export journal");
  const fileSet = new Set<string>();
  for (const leaf of files) {
    if (typeof leaf !== "string" || !TRACE_EXPORT_LEAVES.has(leaf) || fileSet.has(leaf)) {
      throw new Error("refusing trace export journal");
    }
    fileSet.add(leaf);
  }
  const installedSet = new Set<string>();
  for (const leaf of installed) {
    if (typeof leaf !== "string" || !fileSet.has(leaf) || installedSet.has(leaf)) {
      throw new Error("refusing trace export journal");
    }
    installedSet.add(leaf);
  }
  if (!Array.isArray(rawIntended) || rawIntended.length > 3) throw new Error("refusing trace export journal");
  const intendedSet = new Set<string>();
  const parsedIntended: TraceInstallIntent[] = [];
  for (const item of rawIntended) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("refusing trace export journal");
    const leaf = (item as { leaf?: unknown }).leaf;
    const sourceDev = (item as { sourceDev?: unknown }).sourceDev;
    const sourceIno = (item as { sourceIno?: unknown }).sourceIno;
    if (
      typeof leaf !== "string" ||
      !fileSet.has(leaf) ||
      intendedSet.has(leaf) ||
      typeof sourceDev !== "number" ||
      typeof sourceIno !== "number"
    ) {
      throw new Error("refusing trace export journal");
    }
    intendedSet.add(leaf);
    parsedIntended.push({ leaf, sourceDev, sourceIno });
  }
  const parsedBackups: { leaf: string; bak: string }[] = [];
  const bakSet = new Set<string>();
  for (const item of backups) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("refusing trace export journal");
    const leaf = (item as { leaf?: unknown }).leaf;
    const bak = (item as { bak?: unknown }).bak;
    if (typeof leaf !== "string" || typeof bak !== "string" || !fileSet.has(leaf) || bakSet.has(leaf)) {
      throw new Error("refusing trace export journal");
    }
    if (bak !== `.bak.${runId}.${leaf}`) throw new Error("refusing trace export journal");
    bakSet.add(leaf);
    parsedBackups.push({ leaf, bak });
  }
  const rawBackupIntents = body["backupIntents"] ?? [];
  if (!Array.isArray(rawBackupIntents) || rawBackupIntents.length > 3) {
    throw new Error("refusing trace export journal");
  }
  const parsedBackupIntents: TraceBackupIntent[] = [];
  const backupIntentSet = new Set<string>();
  for (const item of rawBackupIntents) {
    if (!item || typeof item !== "object" || Array.isArray(item)) throw new Error("refusing trace export journal");
    const leaf = (item as { leaf?: unknown }).leaf;
    const bak = (item as { bak?: unknown }).bak;
    const sourceDev = (item as { sourceDev?: unknown }).sourceDev;
    const sourceIno = (item as { sourceIno?: unknown }).sourceIno;
    if (
      typeof leaf !== "string" ||
      !fileSet.has(leaf) ||
      backupIntentSet.has(leaf) ||
      typeof bak !== "string" ||
      bak !== `.bak.${runId}.${leaf}` ||
      typeof sourceDev !== "number" ||
      typeof sourceIno !== "number"
    ) {
      throw new Error("refusing trace export journal");
    }
    backupIntentSet.add(leaf);
    parsedBackupIntents.push({ leaf, bak, sourceDev, sourceIno });
  }
  return {
    phase,
    runId,
    files: files as string[],
    backups: parsedBackups,
    installed: installed as string[],
    intended: parsedIntended,
    backupIntents: parsedBackupIntents,
  };
}

function readTraceExportJournal(journalName: string): TraceExportJournal | null {
  // R33-05: open, type-check (fstat), and read the SAME O_NOFOLLOW descriptor relative
  // to the pinned output directory. A name swap between lstat and read cannot redirect it.
  // R34-04 (A2 #3): ALSO enforce owner + non-group/world-writable mode on that SAME fstat
  // descriptor. A journal planted by another user or writable by the group/world is refused
  // fail-closed before any recovery mutation can trust its `installed`/`backups` lists.
  const read = readBoundedRegularFileNoFollow(journalName, MAX_TRACE_JOURNAL_BYTES, {
    requireTrustedOwnership: true,
  });
  if (!read.ok) {
    if (read.code === "enoent") return null;
    if (read.code === "unsafe_mode") {
      throw new Error("trace export journal is group- or world-writable");
    }
    if (read.code === "uid_mismatch") {
      throw new Error("trace export journal owner mismatch");
    }
    throw new Error("trace export journal is not a bounded regular file");
  }
  return parseTraceExportJournal(read.bytes.toString("utf8"));
}

/**
 * R27-04 (A1 #5 / A2 #5): publish ALL trace files through ONE kernel-pinned, dev+ino-verified output
 * directory handle. The directory is created/opened/verified once; the SAME fd stays open and the cwd
 * stays pinned across every file publish. Before each publish the path is re-verified to still name
 * the pinned vnode, so a directory swap (before the first write, after creation, or between files)
 * fails closed with 0 writes into the swapped-in directory.
 */
export function publishTraceFilesPinned(
  targetDir: string,
  files: ReadonlyArray<{ readonly leaf: string; readonly content: string }>,
  fileMode = 0o644,
  fsOps?: CliStateFsOps,
): void {
  const absTarget = resolve(targetDir);
  assertNoUntrustedSymlinkInCliAncestors(absTarget);
  const origCwd = cliProcRt?.cwd?.() ?? ".";
  let pinned: CliPinnedDir | null = null;
  let stageLeaf: string | null = null;
  let stageBirth: DirIdentity | null = null;
  let parentId: DirIdentity | null = null;
  let canonicalDir = "";
  let lockName: string | null = null;
  let lockDev = -1;
  let lockIno = -1;
  let lockHolder: KernelLock | null = null;
  let keepExportJournal = false;
  const journalName = ".trace-export.journal";
  const stagedNames: string[] = [];
  const releaseExportLock = (): void => {
    let lockInodeChanged = false;
    if (lockName !== null) {
      try {
        const st = lstatSync(lockName) as unknown as {
          isSymbolicLink(): boolean;
          isFile(): boolean;
          dev: number;
          ino: number;
        };
        lockInodeChanged =
          st.isSymbolicLink() || !st.isFile() || st.dev !== lockDev || st.ino !== lockIno;
      } catch {
        // R33-05: a missing lock entry is a hard mismatch, never "unchanged".
        lockInodeChanged = true;
      }
    }
    if (lockHolder !== null) {
      const holder = lockHolder;
      lockHolder = null;
      releaseKernelLock(holder);
    }
    if (lockInodeChanged) {
      throw new Error("trace export lock inode changed before release");
    }
  };
  const cleanupStaging = (): void => {
    if (stageLeaf === null || stageBirth === null || canonicalDir.length === 0) return;
    try {
      cliProcRt?.chdir?.(stageLeaf);
    } catch {
      return;
    }
    let inStage = true;
    try {
      dirfdAssertIdentity(stageBirth);
    } catch {
      inStage = false;
    }
    if (inStage) {
      for (const name of stagedNames) {
        try {
          dirfdUnlink(stageBirth, name);
        } catch {
          // Already installed into the parent.
        }
      }
    }
    cliProcRt?.chdir?.("..");
    if (!inStage) return;
    try {
      const st = lstatSync(stageLeaf) as unknown as {
        isSymbolicLink(): boolean;
        isDirectory(): boolean;
        dev: number;
        ino: number;
      };
      if (!st.isSymbolicLink() && st.isDirectory() && st.dev === stageBirth.dev && st.ino === stageBirth.ino) {
        rmdirSync(stageLeaf);
      }
    } catch {
      // A swapped path is left in place. Never rmdir a different inode.
    }
    stageLeaf = null;
  };
  try {
    pinned = walkPinnedCliDirSegments(absTarget, true, 0o700);
    const fst = fstatSync(pinned.fd) as unknown as { isDirectory(): boolean; mode: number; uid?: number };
    if (!fst.isDirectory() || (fst.mode & 0o022) !== 0) {
      throw new Error(`trace output directory is not a safe owned directory: ${targetDir}`);
    }
    const currentUid = procGetUid ? procGetUid() : undefined;
    if (currentUid !== undefined && typeof fst.uid === "number" && fst.uid !== currentUid) {
      throw new Error(`trace output directory uid mismatch: ${targetDir}`);
    }
    const dot = cliLstat(".");
    if (
      pinned.devIno !== null &&
      (dot.isSymbolicLink() || !dot.isDirectory() || dot.dev !== pinned.devIno.dev || dot.ino !== pinned.devIno.ino)
    ) {
      throw new Error(`trace output directory changed during pin (TOCTOU): ${targetDir}`);
    }
    canonicalDir = realpathSync(absTarget);
    const pinnedStat = fstatSync(pinned.fd);
    parentId = { dev: pinnedStat.dev, ino: pinnedStat.ino };
    fsOps?.afterTraceDirPinnedForTest?.();
    const doFsyncDir = fsOps?.fsyncDirSync ?? ((d: number) => fsyncSync(d));
    const exportLock = ".trace-export.lock";
    assertDirfdLeaf(exportLock);
    assertDirfdLeaf(journalName);
    const heldLock = holdKernelLock(exportLock, `trace export busy: ${targetDir}`, pinned.fd);
    lockHolder = heldLock;
    lockDev = heldLock.dev;
    lockIno = heldLock.ino;
    lockName = exportLock;
    const verifyExportLock = (): void => {
      let st: { isSymbolicLink(): boolean; isFile(): boolean; dev: number; ino: number };
      try {
        st = lstatSync(exportLock) as unknown as typeof st;
      } catch {
        throw new Error("trace export lock entry is missing before publish");
      }
      if (st.isSymbolicLink() || !st.isFile() || st.dev !== lockDev || st.ino !== lockIno) {
        throw new Error("trace export lock inode changed before publish");
      }
    };
    // R33-05: the lock was opened relative to the pinned directory (cwd vnode) and its
    // identity was captured from the held fd. Re-verify the directory entry before any
    // recovery write, and treat missing/changed as a hard mismatch.
    verifyExportLock();
    fsOps?.afterTraceLockAcquiredForTest?.();
    const priorJournal = readTraceExportJournal(journalName);
    if (priorJournal !== null && priorJournal.intended.length === 0) {
      // R34-04 (A2 #3): a pre-R33-03 journal has no staged-inode intent. Its legacy `installed`
      // list cannot prove ownership of the on-disk trace files, so refuse it fail-closed and
      // leave every file, backup, and the journal itself untouched for offline inspection.
      keepExportJournal = true;
      throw new Error("refusing unverifiable legacy trace export journal");
    }

    type LeafStat = { dev: number; ino: number; isSymlink: boolean; isFile: boolean; mode: number; uid?: number };
    const statLeaf = (leaf: string): LeafStat | null => {
      try {
        const st = lstatSync(leaf) as unknown as {
          dev: number;
          ino: number;
          mode: number;
          uid?: number;
          isSymbolicLink(): boolean;
          isFile(): boolean;
        };
        return {
          dev: st.dev,
          ino: st.ino,
          isSymlink: st.isSymbolicLink(),
          isFile: st.isFile(),
          mode: st.mode,
          ...(typeof st.uid === "number" ? { uid: st.uid } : {}),
        };
      } catch (err) {
        if (errorCodeOf(err) === "ENOENT") return null;
        throw err;
      }
    };
    const quarantineUnlinkLeaf = (leaf: string, expected: { sourceDev: number; sourceIno: number }): void => {
      dirfdUnlinkIfInodeMatches(parentId!, leaf, { dev: expected.sourceDev, ino: expected.sourceIno });
    };
    const persistJournalState = (
      phase: TraceExportJournal["phase"],
      filesForState: readonly string[],
      runIdForState: string,
      installed: readonly string[],
      backups: readonly { leaf: string; bak: string }[],
      intendedForState: readonly TraceInstallIntent[],
      backupIntentsForState: readonly TraceBackupIntent[],
    ): void => {
      // The journal is a plain bounded file. writeAtomicRelative keeps the same dev+ino/TOCTOU
      // checks without spawning the directory helper for every installed leaf.
      writeAtomicRelative(
        pinned!,
        journalName,
        `${JSON.stringify({
          v: 1,
          phase,
          runId: runIdForState,
          files: filesForState,
          backups,
          installed,
          intended: intendedForState,
          backupIntents: backupIntentsForState,
        })}\n`,
        0o600,
        fsOps,
        canonicalDir,
        canonicalDir,
      );
    };
    const restoreBackupIntent = (item: TraceBackupIntent, intent: TraceInstallIntent | undefined): void => {
      const bakNow = statLeaf(item.bak);
      if (bakNow === null) return;
      if (bakNow.isSymlink || !bakNow.isFile || bakNow.dev !== item.sourceDev || bakNow.ino !== item.sourceIno) {
        keepExportJournal = true;
        throw new Error(`trace export rollback refused foreign backup inode at ${item.bak}`);
      }
      const target = statLeaf(item.leaf);
      if (target !== null) {
        if (!target.isSymlink && target.dev === item.sourceDev && target.ino === item.sourceIno) {
          // A previous interrupted rollback already restored this backup (or the move was
          // partial): drop the duplicate hardlink only after proving its inode.
          quarantineUnlinkLeaf(item.bak, item);
          return;
        }
        if (
          intent === undefined ||
          target.isSymlink ||
          target.dev !== intent.sourceDev ||
          target.ino !== intent.sourceIno
        ) {
          // Never overwrite a foreign target: keep the backup and journal for offline recovery.
          keepExportJournal = true;
          throw new Error(`trace export rollback refused foreign inode at ${item.leaf}`);
        }
        fsOps?.beforeTraceRollbackStepForTest?.("reclaim", item.leaf);
        quarantineUnlinkLeaf(item.leaf, intent);
      }
      fsOps?.beforeTraceRollbackStepForTest?.("restore", item.leaf);
      dirfdRestoreBackup(parentId!, item.bak, item.leaf, { dev: item.sourceDev, ino: item.sourceIno });
    };
    const rollbackTraceJournal = (prior: TraceExportJournal): void => {
      if (prior.phase !== "rolling_back") {
        // R34-03: persist the explicit rollback decision BEFORE mutating a single file. A crash
        // mid-rollback restarts in `rolling_back`, never in `committed`.
        try {
          persistJournalState(
            "rolling_back",
            prior.files,
            prior.runId,
            prior.installed,
            prior.backups,
            prior.intended,
            prior.backupIntents,
          );
        } catch {
          // A concurrent directory swap makes the path-based journal re-verification fail while
          // the held dirfd still names the original generation. Continue the inode-verified
          // rollback through that dirfd; the previous `installing` journal is idempotent on a
          // restart, so this path never deletes a backup without a recovery record.
        }
      }
      const intentByLeaf = new Map(prior.intended.map((item) => [item.leaf, item]));
      const effectiveBackupIntents: TraceBackupIntent[] = [...prior.backupIntents];
      const known = new Set(effectiveBackupIntents.map((item) => item.leaf));
      for (const item of prior.backups) {
        if (known.has(item.leaf)) continue;
        const bakNow = statLeaf(item.bak);
        if (bakNow === null || bakNow.isSymlink || !bakNow.isFile) continue;
        effectiveBackupIntents.push({ leaf: item.leaf, bak: item.bak, sourceDev: bakNow.dev, sourceIno: bakNow.ino });
      }
      // A leaf with a recorded backup PLAN is never reclaimed as a first-generation file even if
      // the backup move never happened: the pre-existing target must be left intact.
      const backedUp = new Set<string>([
        ...prior.backupIntents.map((item) => item.leaf),
        ...prior.backups.map((item) => item.leaf),
      ]);
      for (const intent of prior.intended) {
        if (backedUp.has(intent.leaf)) continue;
        const target = statLeaf(intent.leaf);
        if (target === null) continue;
        if (target.isSymlink || target.dev !== intent.sourceDev || target.ino !== intent.sourceIno) {
          keepExportJournal = true;
          throw new Error(`trace export rollback refused foreign inode at ${intent.leaf}`);
        }
        fsOps?.beforeTraceRollbackStepForTest?.("reclaim", intent.leaf);
        quarantineUnlinkLeaf(intent.leaf, intent);
      }
      for (const item of effectiveBackupIntents) {
        restoreBackupIntent(item, intentByLeaf.get(item.leaf));
      }
      doFsyncDir(pinned!.fd, canonicalDir);
      try {
        dirfdUnlink(parentId!, journalName);
      } catch {
        // The journal was already absent; a failed unlink keeps it for idempotent recovery.
      }
    };
    if (priorJournal !== null) {
      if (priorJournal.phase === "committed") {
        // R34-03: verify the ENTIRE committed generation before deleting a single backup.
        for (const intent of priorJournal.intended) {
          const target = statLeaf(intent.leaf);
          if (
            target === null ||
            target.isSymlink ||
            !target.isFile ||
            target.dev !== intent.sourceDev ||
            target.ino !== intent.sourceIno
          ) {
            keepExportJournal = true;
            throw new Error("committed trace export generation is incomplete or mismatched");
          }
        }
        const committedBackupIntents: TraceBackupIntent[] =
          priorJournal.backupIntents.length > 0
            ? [...priorJournal.backupIntents]
            : priorJournal.backups
                .map((item) => {
                  const bakNow = statLeaf(item.bak);
                  return bakNow === null || bakNow.isSymlink || !bakNow.isFile
                    ? null
                    : { leaf: item.leaf, bak: item.bak, sourceDev: bakNow.dev, sourceIno: bakNow.ino };
                })
                .filter((item): item is TraceBackupIntent => item !== null);
        for (const item of committedBackupIntents) {
          const bakNow = statLeaf(item.bak);
          if (bakNow === null) continue;
          if (bakNow.isSymlink || !bakNow.isFile || bakNow.dev !== item.sourceDev || bakNow.ino !== item.sourceIno) {
            keepExportJournal = true;
            throw new Error(`refusing to delete an unverified committed backup at ${item.bak}`);
          }
          quarantineUnlinkLeaf(item.bak, item);
        }
        doFsyncDir(pinned.fd, canonicalDir);
        try {
          dirfdUnlink(parentId, journalName);
        } catch {
          // Already absent.
        }
      } else {
        rollbackTraceJournal(priorJournal);
      }
      fsOps?.afterTraceRecoveryForTest?.();
    }
    if (priorJournal && !keepExportJournal) {
      try {
        dirfdUnlink(parentId, journalName);
      } catch {
        // The journal was already absent.
      }
    }

    // R30-02: the staging subdirectory's (dev, ino) is the value mkdir returns, before any
    // open inside it. A later write re-checks that identity, so a real directory swapped onto
    // the stage path cannot receive the export.
    stageLeaf = `.trace-stage-${randomBytes(8).toString("hex")}`;
    assertDirfdLeaf(stageLeaf);
    stageBirth = dirfdMkdir(parentId, stageLeaf, fsOps?.dirfdMkdirOptionsForTest);
    fsOps?.afterTraceStagePinnedForTest?.(stageLeaf);
    cliProcRt?.chdir?.(stageLeaf);
    try {
      dirfdAssertIdentity(stageBirth);
    } finally {
      cliProcRt?.chdir?.("..");
    }
    const useParentFd = Boolean(fsOps?.writeBufferSync || fsOps?.fsyncFileSync);
    const stageFlags =
      constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      (constants.O_NOFOLLOW ?? 0) |
      (constants.O_NONBLOCK ?? 0);
    for (const file of files) {
      assertDirfdLeaf(file.leaf);
      cliProcRt?.chdir?.(stageLeaf);
      try {
        if (useParentFd) {
          dirfdAssertIdentity(stageBirth);
          const dotStage = cliLstat(".");
          if (
            dotStage.isSymbolicLink() ||
            !dotStage.isDirectory() ||
            dotStage.dev !== stageBirth.dev ||
            dotStage.ino !== stageBirth.ino
          ) {
            throw new Error("trace staging directory changed before open (TOCTOU)");
          }
          const fd = openSync(`./${file.leaf}`, stageFlags, fileMode);
          stagedNames.push(file.leaf);
          try {
            writeUtf8BufferFully(fd, file.content, fsOps?.writeBufferSync ?? writeSync);
            (fsOps?.fsyncFileSync ?? ((f: number) => fsyncSync(f)))(fd, join(canonicalDir, stageLeaf, file.leaf));
          } finally {
            closeSync(fd);
          }
        } else {
          dirfdWriteFile(stageBirth, file.leaf, Buffer.from(file.content, "utf8"), fileMode);
          stagedNames.push(file.leaf);
        }
      } finally {
        cliProcRt?.chdir?.("..");
      }
    }

    // R33-03: capture the staged source (dev, ino) and persist it as install INTENT
    // before the first target rename. A crash after any rename but before the progress
    // write is recovered from this identity, not from an empty `installed` list.
    const intended: TraceInstallIntent[] = [];
    cliProcRt?.chdir?.(stageLeaf);
    try {
      for (const file of files) {
        const st = lstatSync(`./${file.leaf}`) as unknown as {
          dev: number;
          ino: number;
          isSymbolicLink(): boolean;
          isFile(): boolean;
        };
        if (st.isSymbolicLink() || !st.isFile()) {
          throw new Error(`staged trace file is not a regular file: ${file.leaf}`);
        }
        intended.push({ leaf: file.leaf, sourceDev: st.dev, sourceIno: st.ino });
      }
    } finally {
      cliProcRt?.chdir?.("..");
    }
    const intendedByLeaf = new Map(intended.map((item) => [item.leaf, item]));

    // R30-02 / R34-03: one all-or-nothing commit. The journal first records the install
    // intent, then the backup intents, then the backups that ACTUALLY moved. A failure before
    // the final directory fsync rolls back through the same explicit state machine; only a
    // durable `committed` record allows backup deletion.
    const runId = randomBytes(8).toString("hex");
    const fileLeaves = files.map((file) => file.leaf);
    if (parentId === null || pinned === null) {
      throw new Error("trace output directory is not pinned");
    }
    let journalWriteFailed = false;
    const backupIntents: TraceBackupIntent[] = [];
    const movedBackups: Array<{ leaf: string; bak: string }> = [];
    const persistJournal = (
      phase: TraceExportJournal["phase"],
      installed: readonly string[],
      backups: readonly { leaf: string; bak: string }[],
      intents: readonly TraceBackupIntent[],
    ): void => {
      try {
        persistJournalState(phase, fileLeaves, runId, installed, backups, intended, intents);
      } catch (err) {
        // R33-03: a journal persistence failure preserves the journal and fails the publish;
        // rolling back silently would hide the missing durable intent.
        journalWriteFailed = true;
        keepExportJournal = true;
        throw err;
      }
    };
    for (const file of files) {
      const existing = statLeaf(file.leaf);
      if (existing === null) continue;
      if (existing.isSymlink || !existing.isFile) {
        throw new Error(`target path is not a regular file: ${join(canonicalDir, file.leaf)}`);
      }
      if ((existing.mode & 0o022) !== 0) {
        throw new Error(`target file is group- or world-writable: ${join(canonicalDir, file.leaf)}`);
      }
      if (currentUid !== undefined && typeof existing.uid === "number" && existing.uid !== currentUid) {
        throw new Error(`target file uid mismatch: ${join(canonicalDir, file.leaf)}`);
      }
      const bak = `.bak.${runId}.${file.leaf}`;
      assertDirfdLeaf(bak);
      backupIntents.push({ leaf: file.leaf, bak, sourceDev: existing.dev, sourceIno: existing.ino });
    }
    if (!keepExportJournal) {
      persistJournal("installing", [], movedBackups, backupIntents);
    }
    let committed = false;
    const installedLeaves: string[] = [];
    try {
      // R34-03/05: move every pre-existing target to a hardlink-backed backup FIRST, using a
      // no-overwrite link plus a quarantine-verified name removal. A file that appears after the
      // initial plan is re-stat'ed and recorded before its own move.
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i]!;
        verifyExportLock();
        fsOps?.beforeTraceBackupMoveForTest?.(file.leaf, i);
        const current = statLeaf(file.leaf);
        if (current === null) continue;
        if (current.isSymlink || !current.isFile) {
          throw new Error(`target path is not a regular file: ${join(canonicalDir, file.leaf)}`);
        }
        if ((current.mode & 0o022) !== 0) {
          throw new Error(`target file is group- or world-writable: ${join(canonicalDir, file.leaf)}`);
        }
        if (currentUid !== undefined && typeof current.uid === "number" && current.uid !== currentUid) {
          throw new Error(`target file uid mismatch: ${join(canonicalDir, file.leaf)}`);
        }
        const planned = backupIntents.find((item) => item.leaf === file.leaf);
        const bak = planned?.bak ?? `.bak.${runId}.${file.leaf}`;
        assertDirfdLeaf(bak);
        const actual: TraceBackupIntent = {
          leaf: file.leaf,
          bak,
          sourceDev: current.dev,
          sourceIno: current.ino,
        };
        const plannedIndex = backupIntents.findIndex((item) => item.leaf === file.leaf);
        if (plannedIndex >= 0) {
          backupIntents[plannedIndex] = actual;
        } else {
          backupIntents.push(actual);
        }
        if (!keepExportJournal) {
          persistJournal("installing", installedLeaves, movedBackups, backupIntents);
        }
        dirfdMoveToBackup(parentId, file.leaf, bak, { dev: current.dev, ino: current.ino });
        movedBackups.push({ leaf: file.leaf, bak });
        if (!keepExportJournal) {
          persistJournal("installing", installedLeaves, movedBackups, backupIntents);
        }
      }

      // R34-05: install each staged file with an atomic NON-OVERWRITING hardlink, then remove the
      // staged source only after proving it is still this publish's inode. A file swapped into the
      // destination after any check makes link(2) fail EEXIST instead of clobbering it.
      for (let i = 0; i < files.length; i += 1) {
        const file = files[i]!;
        fsOps?.beforeTraceFilePublishForTest?.(file.leaf, i);
        verifyExportLock();
        assertNoUntrustedSymlinkInCliAncestors(absTarget);
        const curDevIno = assertSafeOwnedDir(absTarget);
        if (
          pinned.devIno !== null &&
          curDevIno !== null &&
          (curDevIno.dev !== pinned.devIno.dev || curDevIno.ino !== pinned.devIno.ino)
        ) {
          throw new Error(`trace output directory changed between publishes (TOCTOU): ${targetDir}`);
        }
        const dotNow = cliLstat(".");
        if (
          pinned.devIno !== null &&
          (dotNow.isSymbolicLink() || !dotNow.isDirectory() || dotNow.dev !== pinned.devIno.dev || dotNow.ino !== pinned.devIno.ino)
        ) {
          throw new Error(`trace output directory changed between publishes (TOCTOU): ${targetDir}`);
        }
        const intent = intendedByLeaf.get(file.leaf);
        if (!intent) throw new Error(`missing install intent for ${file.leaf}`);
        fsOps?.onTraceInstallRenameForTest?.(i);
        cliProcRt?.chdir?.(stageLeaf);
        let installErr: unknown = null;
        try {
          dirfdLinkToParent(
            stageBirth,
            parentId,
            file.leaf,
            file.leaf,
            { dev: intent.sourceDev, ino: intent.sourceIno },
            fsOps?.dirfdRenameOptionsForTest,
          );
          dirfdUnlinkIfInodeMatches(stageBirth, file.leaf, {
            dev: intent.sourceDev,
            ino: intent.sourceIno,
          });
        } catch (err) {
          installErr = err;
        } finally {
          cliProcRt?.chdir?.("..");
        }
        if (installErr !== null) throw installErr;
        installedLeaves.push(file.leaf);
        if (!keepExportJournal) {
          // Persist progress after every installed leaf so a crash mid-publish can still
          // remove the partial first generation on the next run.
          persistJournal("installing", installedLeaves, movedBackups, backupIntents);
        }
      }
      if (!keepExportJournal) {
        persistJournal("installed", installedLeaves, movedBackups, backupIntents);
        // R34-03: `committing` is persisted BEFORE the trace-directory fsync. A crash from here
        // on is recoverable as an explicit rollback (never an ambiguous `committed`).
        persistJournal("committing", installedLeaves, movedBackups, backupIntents);
      }
      fsOps?.beforeTraceCommitDirFsyncForTest?.();
      doFsyncDir(pinned.fd, canonicalDir);
      if (!keepExportJournal) {
        try {
          persistJournal("committed", installedLeaves, movedBackups, backupIntents);
        } catch (commitJournalErr) {
          // R34-03: the committed journal rename may be visible even when its directory fsync
          // failed. Do NOT leave that on-disk `committed` record over an in-memory rollback:
          // durably switch the same journal to `rolling_back` (or keep it truly committed on
          // restart by verifying the complete generation there).
          journalWriteFailed = false;
          keepExportJournal = false;
          throw commitJournalErr;
        }
      }
      committed = true;
      for (let i = 0; i < movedBackups.length; i += 1) {
        const item = movedBackups[i]!;
        const intent = backupIntents.find((entry) => entry.leaf === item.leaf);
        fsOps?.onTraceBackupCleanupForTest?.(i);
        if (intent) {
          // Only unlink the backup after proving its inode is the recorded old generation.
          dirfdUnlinkIfInodeMatches(parentId, item.bak, { dev: intent.sourceDev, ino: intent.sourceIno });
        } else {
          dirfdUnlink(parentId, item.bak);
        }
      }
    } catch (err) {
      if (committed) {
        // Post-commit backup cleanup is idempotent: keep the committed journal so a restart can
        // finish unlinking the proven backup inodes instead of orphaning them.
        keepExportJournal = true;
        fsOps?.onTraceCommitWarning?.("committed snapshot kept");
      } else if (!journalWriteFailed) {
        try {
          rollbackTraceJournal({
            phase: "installing",
            runId,
            files: fileLeaves,
            backups: movedBackups,
            installed: installedLeaves,
            intended,
            backupIntents,
          });
        } catch (rollbackErr) {
          keepExportJournal = true;
          fsOps?.onTraceCommitWarning?.(
            `trace export rollback failed; recoverable backups and journal retained: ${
              rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)
            }`,
          );
        }
        throw err;
      } else {
        keepExportJournal = true;
      }
      if (!committed) throw err;
    }
    cleanupStaging();
    if (!keepExportJournal && parentId !== null) {
      try {
        dirfdUnlink(parentId, journalName);
      } catch {
        // Already removed after a committed publish.
      }
    }
    fsOps?.onTraceWhileLockHeldAfterJournalCleanupForTest?.();
  } catch (err) {
    cleanupStaging();
    throw err;
  } finally {
    let lockError: Error | null = null;
    try {
      releaseExportLock();
    } catch (err) {
      lockError = err instanceof Error ? err : new Error(String(err));
    }
    // R33-05: always restore cwd and close the pinned fd before surfacing a lock mismatch.
    try {
      cliProcRt?.chdir?.(origCwd);
    } catch {
      // ignore
    }
    if (pinned !== null) {
      try {
        closeSync(pinned.fd);
      } catch {
        // ignore
      }
    }
    if (lockError !== null) throw lockError;
  }
}

export function saveLastGoal(dataDir: string, goalId: string, fsOps?: CliStateFsOps): void {
  // R25-05 (A1 #5 / A2 Imp #2): never persist a malformed/path-traversal/control-byte Goal ID as last-goal.
  if (!GOAL_ID_RE.test(goalId)) {
    throw new Error("invalid goal_id");
  }
  const canonicalCliDir = ensureAnchoredCliStateDir(dataDir, ["cli"], fsOps);
  writeAtomic(join(canonicalCliDir, "last-goal"), `${goalId}\n`, 0o600, fsOps);
}

export function readLastGoal(dataDir: string): string | null {
  const resolved = resolveAnchoredExistingCliStateDir(dataDir, ["cli"]);
  if (!resolved.ok) return null;
  try {
    if (!resolved.verifyUnchanged()) return null;
    const res = readBoundedRegularFileNoFollow(join(resolved.canonicalDir, "last-goal"), MAX_LAST_GOAL_BYTES, {
      requireTrustedOwnership: true,
    });
    if (!res.ok || !resolved.verifyUnchanged()) return null;
    const raw = res.bytes.toString("utf8").trim();
    return raw.length > 0 ? raw : null;
  } finally {
    resolved.close();
  }
}

export function savePendingKill(dataDir: string, record: PendingKillRecord, fsOps?: CliStateFsOps): void {
  if (!isValidPendingKillKey(record.idempotency_key)) {
    throw new Error(`invalid pending-kill idempotency_key: ${String(record.idempotency_key)}`);
  }
  let normalizedRecord: PendingKillRecord = record;
  if (record.api_url !== undefined) {
    const canonical = canonicalizeApiUrl(record.api_url);
    if (canonical === null) {
      throw new Error(`invalid pending-kill api_url: ${String(record.api_url)}`);
    }
    normalizedRecord = { ...normalizedRecord, api_url: canonical };
  }
  if (record.instance_id !== undefined) {
    if (typeof record.instance_id !== "string" || !INSTANCE_ID_RE.test(record.instance_id)) {
      throw new Error(`invalid pending-kill instance_id: ${String(record.instance_id)}`);
    }
  }
  const canonicalPendingDir = ensureAnchoredCliStateDir(dataDir, ["cli", "pending-kill"], fsOps);
  writeAtomic(
    join(canonicalPendingDir, `${normalizedRecord.idempotency_key}.json`),
    JSON.stringify(normalizedRecord),
    0o600,
    fsOps,
  );
}

/**
 * Strictly fsyncs the full pending-kill directory chain (`dataDir` -> `cli` -> `pending-kill`) AND
 * the existing pending-kill record file before `kill --resume` sends a mutating HTTP POST (R15-02 / A1 #4).
 */
export function ensurePendingKillDurable(dataDir: string, key: string, fsOps?: CliStateFsOps): void {
  if (!isValidPendingKillKey(key)) {
    throw new Error(`invalid pending-kill idempotency_key: ${String(key)}`);
  }
  const canonicalPendingDir = ensureAnchoredCliStateDir(dataDir, ["cli", "pending-kill"], fsOps);
  const recordLeaf = `${key}.json`;
  const recordPath = join(canonicalPendingDir, recordLeaf);
  if (dirname(recordPath) !== canonicalPendingDir) {
    throw new Error(`pending-kill path escaped directory: ${recordPath}`);
  }
  const doFsyncFile = fsOps?.fsyncFileSync ?? ((fd: number) => fsyncSync(fd));
  // R25-01 (A1 #1 / A2 #4): open/fsync the record via a single-segment relative name while cwd is
  // kernel-pinned to the pending-kill directory, then re-verify ancestors & dir identity (fail-closed).
  withPinnedCliDir(canonicalPendingDir, false, (pinned) => {
    const fd = openSync(recordLeaf, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    try {
      const fst = fstatSync(fd) as unknown as {
        isFile(): boolean;
        mode: number;
        uid?: number;
      };
      if (!fst.isFile()) {
        throw new Error(`pending-kill record is not a regular file: ${recordPath}`);
      }
      if ((fst.mode & 0o022) !== 0) {
        throw new Error(`pending-kill record is group- or world-writable: ${recordPath}`);
      }
      const currentUid = procGetUid ? procGetUid() : undefined;
      if (currentUid !== undefined && typeof fst.uid === "number" && fst.uid !== currentUid) {
        throw new Error(`pending-kill record uid mismatch: ${recordPath}`);
      }
      doFsyncFile(fd, recordPath);
    } finally {
      closeSync(fd);
    }
    assertNoUntrustedSymlinkInCliAncestors(recordPath);
    const curDirDevIno = assertSafeOwnedDir(canonicalPendingDir);
    if (
      pinned.devIno !== null &&
      curDirDevIno !== null &&
      (curDirDevIno.dev !== pinned.devIno.dev || curDirDevIno.ino !== pinned.devIno.ino)
    ) {
      throw new Error(`pending-kill directory changed during durability fsync (TOCTOU): ${canonicalPendingDir}`);
    }
  });
  fsyncDirectoryPathStrict(canonicalPendingDir, fsOps);
}

export function deletePendingKill(dataDir: string, key: string): void {
  if (!isValidPendingKillKey(key)) {
    return;
  }
  const resolved = resolveAnchoredExistingCliStateDir(dataDir, ["cli", "pending-kill"]);
  if (!resolved.ok) {
    return;
  }
  const recordLeaf = `${key}.json`;
  const targetPath = join(resolved.canonicalDir, recordLeaf);
  if (dirname(targetPath) !== resolved.canonicalDir) {
    resolved.close();
    return;
  }
  try {
    if (!resolved.verifyUnchanged()) return;
    // R25-01 (A1 #1 / A2 #4): open/unlink the record via a single-segment relative name while cwd is
    // kernel-pinned to the verified pending-kill directory vnode (never a full-path unlinkSync).
    withPinnedCliDir(resolved.canonicalDir, false, (pinned) => {
      let fd: number | null = null;
      try {
        fd = openSync(recordLeaf, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
        const fst = fstatSync(fd) as unknown as {
          isFile(): boolean;
          mode: number;
          uid?: number;
          dev?: number;
          ino?: number;
        };
        if (!fst.isFile() || (fst.mode & 0o022) !== 0) return;
        const currentUid = procGetUid ? procGetUid() : undefined;
        if (currentUid !== undefined && typeof fst.uid === "number" && fst.uid !== currentUid) {
          return;
        }
        if (!resolved.verifyUnchanged()) return;
        const lst = lstatSync(recordLeaf) as unknown as {
          isSymbolicLink(): boolean;
          isFile(): boolean;
          dev?: number;
          ino?: number;
        };
        if (lst.isSymbolicLink() || !lst.isFile()) return;
        if (
          typeof fst.dev === "number" &&
          typeof fst.ino === "number" &&
          (lst.dev !== fst.dev || lst.ino !== fst.ino)
        ) {
          return;
        }
        const dot = cliLstat(".");
        if (
          pinned.devIno !== null &&
          (dot.isSymbolicLink() || !dot.isDirectory() || dot.dev !== pinned.devIno.dev || dot.ino !== pinned.devIno.ino)
        ) {
          return;
        }
        unlinkSync(recordLeaf);
      } catch {
        // Ignore already removed files or inaccessible state directory.
      } finally {
        if (fd !== null) {
          try {
            closeSync(fd);
          } catch {
            // ignore
          }
        }
      }
    });
  } finally {
    resolved.close();
  }
}

export function inspectPendingKills(
  dataDir: string,
  opts?: { readonly beforeFileReadForTest?: () => void },
): PendingKillInspection {
  const resolved = resolveAnchoredExistingCliStateDir(dataDir, ["cli", "pending-kill"]);
  if (!resolved.ok) {
    if (resolved.missing) {
      return { records: [], corruptFiles: [] };
    }
    return {
      records: [],
      corruptFiles: [],
      dirError: resolved.error,
    };
  }

  const dir = resolved.canonicalDir;
  try {
    let names: string[];
    try {
      if (!resolved.verifyUnchanged()) {
        return {
          records: [],
          corruptFiles: [],
          dirError: "CLI state directory changed before listing (TOCTOU)",
        };
      }
      names = readdirSync(dir)
        .filter((n) => n.endsWith(".json"))
        .sort();
    } catch (err) {
      const code = errorCodeOf(err);
      if (code === "ENOENT") {
        return { records: [], corruptFiles: [] };
      }
      return {
        records: [],
        corruptFiles: [],
        dirError: err instanceof Error ? err.message : String(err),
      };
    }

    const records: PendingKillRecord[] = [];
    const corruptFiles: string[] = [];
    let invokedHook = false;
    for (const name of names) {
      if (name.includes("/") || name.includes("\\") || name.includes("..") || name.startsWith(".")) {
        corruptFiles.push(`${name} (invalid filename)`);
        continue;
      }
      if (!invokedHook && opts?.beforeFileReadForTest) {
        invokedHook = true;
        opts.beforeFileReadForTest();
      }
      if (!resolved.verifyUnchanged()) {
        return {
          records: [],
          corruptFiles: [],
          dirError: "CLI state directory changed during read (TOCTOU)",
        };
      }
      const fullPath = join(dir, name);
      const readRes = readBoundedRegularFileNoFollow(fullPath, MAX_PENDING_KILL_BYTES, {
        requireTrustedOwnership: true,
      });
      if (!resolved.verifyUnchanged()) {
        return {
          records: [],
          corruptFiles: [],
          dirError: "CLI state directory changed during read (TOCTOU)",
        };
      }
      if (!readRes.ok) {
        corruptFiles.push(`${name} (${readRes.code})`);
        continue;
      }
      try {
        const parsed: unknown = JSON.parse(readRes.bytes.toString("utf8"));
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
          corruptFiles.push(`${name} (not_object)`);
          continue;
        }
        const obj = parsed as Record<string, unknown>;
        const key = obj["idempotency_key"];
        const scope = obj["scope"];
        const goalId = obj["goal_id"];
        const actorRole = obj["actor_role"];
        const killId = obj["kill_id"];
        const goalIds = obj["goal_ids"];
        const rawApiUrl = obj["api_url"];
        const rawInstanceId = obj["instance_id"];
        const rawUnsubmitted = obj["unsubmitted"];

        if (!isValidPendingKillKey(key)) {
          corruptFiles.push(`${name} (invalid idempotency_key)`);
          continue;
        }
        if (name !== `${key}.json`) {
          corruptFiles.push(`${name} (filename does not match idempotency_key)`);
          continue;
        }
        const validScope = scope === "goal" || scope === "global";
        const validRole = actorRole === undefined || actorRole === "operator" || actorRole === "admin";
        // R24-01 (A2 #1): persisted Goal IDs must match the strict Crockford ULID grammar so a tampered
        // `..`/`../kill` record can never be resumed into a path-normalized global /v1/kill request.
        const validGoal =
          (scope === "global" && goalId === undefined) ||
          (scope === "goal" && typeof goalId === "string" && GOAL_ID_RE.test(goalId));
        const validKillId = killId === undefined || (typeof killId === "string" && KILL_ID_RE.test(killId));
        const validGoalIds =
          goalIds === undefined ||
          (Array.isArray(goalIds) && goalIds.every((g) => typeof g === "string" && GOAL_ID_RE.test(g)));
        const canonicalApiUrl = rawApiUrl === undefined ? undefined : canonicalizeApiUrl(rawApiUrl);
        const validApiUrl = rawApiUrl === undefined || canonicalApiUrl !== null;
        const validInstanceId =
          rawInstanceId === undefined || (typeof rawInstanceId === "string" && INSTANCE_ID_RE.test(rawInstanceId));
        const validUnsubmitted = rawUnsubmitted === undefined || typeof rawUnsubmitted === "boolean";

        if (
          validScope &&
          validRole &&
          validGoal &&
          validKillId &&
          validGoalIds &&
          validApiUrl &&
          validInstanceId &&
          validUnsubmitted
        ) {
          records.push({
            idempotency_key: key,
            scope,
            ...(actorRole !== undefined ? { actor_role: actorRole } : {}),
            ...(typeof goalId === "string" ? { goal_id: goalId } : {}),
            ...(typeof killId === "string" ? { kill_id: killId } : {}),
            ...(Array.isArray(goalIds) ? { goal_ids: [...(goalIds as string[])] } : {}),
            ...(typeof canonicalApiUrl === "string" ? { api_url: canonicalApiUrl } : {}),
            ...(typeof rawInstanceId === "string" ? { instance_id: rawInstanceId } : {}),
            ...(typeof rawUnsubmitted === "boolean" ? { unsubmitted: rawUnsubmitted } : {}),
          });
        } else {
          corruptFiles.push(`${name} (invalid record schema)`);
        }
      } catch {
        corruptFiles.push(`${name} (invalid json)`);
      }
    }
    return { records, corruptFiles };
  } finally {
    resolved.close();
  }
}

export function listPendingKills(dataDir: string): PendingKillRecord[] {
  return inspectPendingKills(dataDir).records;
}
