import { spawn, type ChildProcessLike } from "node:child_process";
import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { assertNoUntrustedSymlinkInAncestors } from "./git-safety.js";
import { writeUtf8BufferFully } from "./utf8-fsync-write.js";

export interface PinnedCwdPublishResult {
  readonly ok: true;
}

/**
 * Optional deterministic fault-injection hooks (R25-01 / A1 #1 / A2 #1 / A2 #4). They fire at the
 * two residual TOCTOU windows so tests can prove the exclusive-directory publish and the hardlink
 * rollback backup keep the original output bytes & `(dev, ino)` intact with 0 bystander mutations.
 */
export interface PinnedCwdPublishHooks {
  /** Fires immediately AFTER the private staging dir is created, BEFORE the stage fd open (R27-03/R28-05).
   * Receives the actual (unpredictable) staging leaf name created by `mkdtempSync`. */
  readonly afterStageMkdirForTest?: (stageLeaf: string) => void;
  /** Fires immediately BEFORE `openSync(stageLeaf, dirFlags)`. Receives the actual staging leaf name. */
  readonly beforeStageOpenForTest?: (stageLeaf: string) => void;
  /** Fires immediately BEFORE the final publish step (after all pre-rename checks). */
  readonly beforePublishForTest?: () => void;
  /** Fires immediately BEFORE the final parent-directory `fsyncSync` (the commit point). */
  readonly beforeParentFsyncForTest?: () => void;
  /** Fires AFTER the output inode is recorded and BEFORE the publish link/rename (R29-05). */
  readonly afterOwnershipCheckForTest?: () => void;
  /** Fires immediately BEFORE the first-publish staging-payload unlink (R29-05). */
  readonly beforeFirstPublishUnlinkForTest?: () => void;
  /** R32-04: absolute python used for the flock holder. Tests point this at a missing path. */
  readonly lockPythonPathForTest?: string;
  /** R33-05: fired after the held-lock (dev, ino) is recorded from the fd and verified. */
  readonly afterLockRecordedForTest?: () => void;
}

const oDirectory = (constants as unknown as Record<string, number | undefined>)["O_DIRECTORY"] ?? 0;
const dirFlags = constants.O_RDONLY | oDirectory | (constants.O_NOFOLLOW ?? 0);
const fileFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);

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

interface PublishStat {
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
  isFile(): boolean;
  mode: number;
  dev: number;
  ino: number;
  uid?: number;
  nlink?: number;
  mtimeMs?: number;
}

const statOf = (path: string): PublishStat => lstatSync(path) as unknown as PublishStat;

/**
 * Atomic publish via a kernel cwd vnode pinned to `parentDir` plus a controlled mode-0o700 private
 * staging directory (R24-02 / A1 #2 / A2 #4). The payload is written/fsynced inside the staging dir
 * and bound by `(dev, ino)`; immediately before `renameSync` the staging dir, the staged payload, the
 * output leaf, and the pinned parent are ALL re-verified, so a tmp/staging/parent swap aborts BEFORE
 * the rename and any pre-existing output bytes & inode remain 100% untouched.
 */
export function publishUtf8ViaPinnedCwd(
  parentDir: string,
  absOut: string,
  tmpLeaf: string,
  content: string,
  fileMode: number,
  hooks?: PinnedCwdPublishHooks,
): void {
  const outLeaf = basename(absOut);
  if (outLeaf.length === 0 || outLeaf.includes("/") || outLeaf === "." || outLeaf === "..") {
    throw new Error(`unsafe output leaf: ${absOut}`);
  }
  if (tmpLeaf.length === 0 || tmpLeaf.includes("/") || tmpLeaf === "." || tmpLeaf === "..") {
    throw new Error(`unsafe staging leaf: ${tmpLeaf}`);
  }
  assertNoUntrustedSymlinkInAncestors(absOut);

  const procRt = (
    globalThis as { process?: { cwd?: () => string; chdir?: (d: string) => void } }
  ).process;
  const origCwd = procRt?.cwd?.() ?? ".";
  const currentUid = (process as unknown as { getuid?: () => number }).getuid?.();

  let parentFd: number | null = null;
  let stageFd: number | null = null;
  let pinned: { readonly dev: number; readonly ino: number } | null = null;
  let stagePinned: { readonly dev: number; readonly ino: number } | null = null;
  let stageLeaf: string | null = null;
  let createdDev: number | undefined;
  let createdIno: number | undefined;
  let oldDev: number | undefined;
  let oldIno: number | undefined;
  let backupLeaf: string | null = null;
  let preserveBackup = false;
  let payloadCreated = false;
  let renamed = false;
  let cwdState: "orig" | "parent" | "stage" = "orig";
  let lockHolder: KernelLock | null = null;
  let lockHeld = false;
  let lockDev = 0;
  let lockIno = 0;
  const lockLeaf = `.publish-lock-${outLeaf}`;

  const verifyPinnedCwd = (): boolean => {
    if (pinned === null) return false;
    try {
      const dot = statOf(".");
      const parentSt = statOf(resolve(parentDir));
      if (dot.isSymbolicLink() || parentSt.isSymbolicLink()) return false;
      if (!dot.isDirectory() || !parentSt.isDirectory()) return false;
      if (dot.dev !== pinned.dev || dot.ino !== pinned.ino) return false;
      if (parentSt.dev !== pinned.dev || parentSt.ino !== pinned.ino) return false;
      assertNoUntrustedSymlinkInAncestors(absOut);
      return true;
    } catch {
      return false;
    }
  };

  try {
    parentFd = openSync(parentDir, dirFlags);
    const dSt = fstatSync(parentFd);
    if (!dSt.isDirectory()) {
      throw new Error(`parent path is not a directory: ${parentDir}`);
    }
    // R25-01 (A1 #1 / A2 #1): a group/world-writable or foreign-uid parent cannot protect directory
    // entries, so refuse it BEFORE any staging mkdir (0 outputs, 0 residue).
    if ((dSt.mode & 0o022) !== 0) {
      throw new Error(`parent directory is group- or world-writable: ${parentDir}`);
    }
    if (currentUid !== undefined && typeof dSt.uid === "number" && dSt.uid !== currentUid) {
      throw new Error(`parent directory is not owned by the current user: ${parentDir}`);
    }
    pinned = { dev: dSt.dev, ino: dSt.ino };
    procRt?.chdir?.(parentDir);
    cwdState = "parent";
    if (!verifyPinnedCwd()) {
      throw new Error(`parent directory must not change during publish: ${parentDir}`);
    }

    // One kernel flock per output leaf. The lock dies with the holder, so a paused live
    // publisher cannot be stolen by age, and a second publisher cannot unlink the held inode.
    const heldLock = holdKernelLock(
      lockLeaf,
      `publish lock busy: ${absOut}`,
      parentFd,
      hooks?.lockPythonPathForTest,
    );
    lockHolder = heldLock;
    lockDev = heldLock.dev;
    lockIno = heldLock.ino;
    lockHeld = true;
    const verifyLockEntry = (): void => {
      let st: PublishStat;
      try {
        st = statOf(lockLeaf);
      } catch {
        // R33-05: a missing lock entry is a hard mismatch, never "unchanged".
        throw new Error(`publish lock entry is missing: ${absOut}`);
      }
      if (st.isSymbolicLink() || !st.isFile() || st.dev !== lockDev || st.ino !== lockIno) {
        throw new Error(`publish lock inode changed: ${absOut}`);
      }
    };
    // The lock was opened relative to the pinned parent cwd and its identity was captured
    // from the held fd, not from a second path lookup that a swapper could redirect.
    verifyLockEntry();
    hooks?.afterLockRecordedForTest?.();

    // R28-05 (A1 #4 / A2 #5): create a PRIVATE staging dir with mkdtempSync (unpredictable unique
    // name, mode 0o700, EEXIST-safe) inside the kernel-pinned parent cwd — never a predictable leaf
    // that a same-parent bystander could be swapped into. Capture the birth (dev, ino) immediately
    // and verify the opened fd matches it; identity is proven by the pinned inode, NOT inferred from
    // the parent link-count delta or a coarse 1s ctime lower bound (which could mistake a pre-existing
    // empty sibling directory in the SAME parent).
    stageLeaf = basename(mkdtempSync(`${tmpLeaf}-`));
    const birthSt = statOf(stageLeaf);
    if (birthSt.isSymbolicLink() || !birthSt.isDirectory()) {
      throw new Error(`staging directory failed exclusive identity verification: ${stageLeaf}`);
    }
    const birthDev = birthSt.dev;
    const birthIno = birthSt.ino;
    hooks?.afterStageMkdirForTest?.(stageLeaf);
    hooks?.beforeStageOpenForTest?.(stageLeaf);
    stageFd = openSync(stageLeaf, dirFlags);
    // R25-01 (A2 #4) + R26-03 (A1 #4) + R27-03 (A1 #4) + R28-05: the staging identity is captured from
    // the OPENED fd (O_DIRECTORY | O_NOFOLLOW, relative to the kernel-pinned parent cwd) and cross-checked
    // against the on-disk leaf AND the birth (dev, ino), ownership, and emptiness — all BEFORE fchmod,
    // so a swapped bystander is never chmod'd/removed.
    const sFst = fstatSync(stageFd);
    const sLst = statOf(stageLeaf);
    if (
      sLst.isSymbolicLink() ||
      !sFst.isDirectory() ||
      !sLst.isDirectory() ||
      sFst.dev !== sLst.dev ||
      sFst.ino !== sLst.ino ||
      sFst.dev !== birthDev ||
      sFst.ino !== birthIno ||
      (currentUid !== undefined && typeof sFst.uid === "number" && sFst.uid !== currentUid) ||
      readdirSync(stageLeaf).length !== 0
    ) {
      throw new Error(`staging directory failed exclusive identity verification: ${stageLeaf}`);
    }
    fchmodSync(stageFd, 0o700);
    const sSt = fstatSync(stageFd);
    if (!sSt.isDirectory() || (sSt.mode & 0o777) !== 0o700) {
      throw new Error(`staging directory must be a mode-0o700 directory: ${stageLeaf}`);
    }
    stagePinned = { dev: sSt.dev, ino: sSt.ino };

    procRt?.chdir?.(stageLeaf);
    cwdState = "stage";
    const stageDot = statOf(".");
    if (stageDot.dev !== stagePinned.dev || stageDot.ino !== stagePinned.ino) {
      throw new Error("staging directory changed during publish");
    }
    const stageParent = statOf("..");
    if (stageParent.dev !== pinned.dev || stageParent.ino !== pinned.ino) {
      throw new Error("staging parent changed during publish");
    }

    const fd = openSync("payload", fileFlags, fileMode);
    try {
      const cSt = fstatSync(fd);
      createdDev = cSt.dev;
      createdIno = cSt.ino;
      payloadCreated = true;
      writeUtf8BufferFully(fd, content);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    fsyncSync(stageFd);

    procRt?.chdir?.("..");
    cwdState = "parent";
    const backDot = statOf(".");
    if (backDot.dev !== pinned.dev || backDot.ino !== pinned.ino) {
      throw new Error(`parent directory must not change during publish: ${parentDir}`);
    }

    // Re-verify staging dir, staged payload inode, output leaf, and pinned parent BEFORE rename.
    const stageSt = statOf(stageLeaf);
    if (
      stageSt.isSymbolicLink() ||
      !stageSt.isDirectory() ||
      stageSt.dev !== stagePinned.dev ||
      stageSt.ino !== stagePinned.ino ||
      (stageSt.mode & 0o777) !== 0o700
    ) {
      throw new Error("staging directory changed before rename");
    }
    const payloadSt = statOf(`${stageLeaf}/payload`);
    if (
      payloadSt.isSymbolicLink() ||
      !payloadSt.isFile() ||
      payloadSt.dev !== createdDev ||
      payloadSt.ino !== createdIno ||
      payloadSt.nlink !== 1
    ) {
      throw new Error("staged payload inode changed before rename");
    }
    try {
      const oSt = statOf(outLeaf);
      if (oSt.isSymbolicLink() || !oSt.isFile()) {
        throw new Error(`output must be a regular non-symlink file: ${absOut}`);
      }
    } catch (err) {
      if ((err as { code?: string }).code !== "ENOENT") {
        throw err;
      }
    }
    if (!verifyPinnedCwd()) {
      throw new Error(`parent directory must not change before rename: ${parentDir}`);
    }

    hooks?.beforePublishForTest?.();
    verifyLockEntry();

    // R25-01 (A2 #4): re-verify staging dir + payload via RELATIVE names (resolved against the pinned
    // cwd). A tmpLeaf swap right before publish aborts BEFORE any rename; a parent-path swap does not
    // affect relative resolution and is caught by post-rename verifyPinnedCwd + hardlink rollback.
    const stageSt2 = statOf(stageLeaf);
    if (
      stageSt2.isSymbolicLink() ||
      !stageSt2.isDirectory() ||
      stageSt2.dev !== stagePinned.dev ||
      stageSt2.ino !== stagePinned.ino ||
      (stageSt2.mode & 0o777) !== 0o700
    ) {
      throw new Error("staging directory changed before publish");
    }
    const payloadSt2 = statOf(`${stageLeaf}/payload`);
    if (
      payloadSt2.isSymbolicLink() ||
      !payloadSt2.isFile() ||
      payloadSt2.dev !== createdDev ||
      payloadSt2.ino !== createdIno ||
      payloadSt2.nlink !== 1
    ) {
      throw new Error("staged payload inode changed before publish");
    }

    const verifyPublishedOut = (): void => {
      const outFd = openSync(outLeaf, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      try {
        const oFst = fstatSync(outFd);
        if (oFst.dev !== createdDev || oFst.ino !== createdIno) {
          throw new Error("published output inode mismatch");
        }
      } finally {
        closeSync(outFd);
      }
    };

    let outExists = false;
    try {
      const oSt = statOf(outLeaf);
      if (oSt.isSymbolicLink() || !oSt.isFile()) {
        throw new Error(`output must be a regular non-symlink file: ${absOut}`);
      }
      if (
        (currentUid !== undefined && typeof oSt.uid === "number" && oSt.uid !== currentUid) ||
        (oSt.mode & 0o022) !== 0
      ) {
        throw new Error(`output must be an owned non-writable-by-others regular file: ${absOut}`);
      }
      oldDev = oSt.dev;
      oldIno = oSt.ino;
      outExists = true;
    } catch (err) {
      if ((err as { code?: string }).code !== "ENOENT") {
        throw err;
      }
    }

    hooks?.afterOwnershipCheckForTest?.();
    let liveDev: number | undefined;
    let liveIno: number | undefined;
    let liveExists = false;
    try {
      const live = statOf(outLeaf);
      if (live.isSymbolicLink() || !live.isFile()) {
        throw new Error(`output must be a regular non-symlink file: ${absOut}`);
      }
      liveDev = live.dev;
      liveIno = live.ino;
      liveExists = true;
    } catch (err) {
      if ((err as { code?: string }).code !== "ENOENT") throw err;
    }
    if (outExists) {
      if (!liveExists || liveDev !== oldDev || liveIno !== oldIno) {
        throw new Error(`output target changed before publish: ${absOut}`);
      }
    } else if (liveExists) {
      throw new Error(`output target changed before publish: ${absOut}`);
    }

    if (!outExists) {
      // Exclusive publish: linkSync is EEXIST-safe and NEVER overwrites an existing outLeaf.
      linkSync(`${stageLeaf}/payload`, outLeaf);
      renamed = true;
      // R27-03 (A1 #3 / A2 #4): the post-link staging unlink is INSIDE the rollback boundary — if it
      // fails, remove the newly created output link so a failed first publish leaves 0 residue.
      try {
        hooks?.beforeFirstPublishUnlinkForTest?.();
        unlinkSync(`${stageLeaf}/payload`);
      } catch (err) {
        // R29-05: re-bind ownership immediately before the compensating unlink. If that unlink
        // fails, name the surviving inode so the caller can recover it.
        const recoverable = join(parentDir, outLeaf);
        try {
          const oSt = statOf(outLeaf);
          if (oSt.dev === createdDev && oSt.ino === createdIno) {
            unlinkSync(outLeaf);
            renamed = false;
          }
        } catch (undoErr) {
          throw new Error(
            `first publish cleanup unlink failed; recoverable output remains at ${recoverable}: ${undoErr instanceof Error ? undoErr.message : String(undoErr)}`,
          );
        }
        throw new Error(
          `first publish cleanup unlink failed; recoverable output remains at ${join(parentDir, stageLeaf, "payload")}: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    } else {
      // R25-01 (A2 #1): verified hardlink rollback backup BEFORE renameSync, so a post-rename
      // verification or parent fsync failure restores the EXACT original (dev, ino) & bytes.
      const backupName = `${stageLeaf}.rollback`;
      backupLeaf = backupName;
      linkSync(outLeaf, backupName);
      const bSt = statOf(backupName);
      if (bSt.isSymbolicLink() || !bSt.isFile() || bSt.dev !== oldDev || bSt.ino !== oldIno) {
        throw new Error("rollback backup inode mismatch");
      }
      renameSync(`${stageLeaf}/payload`, outLeaf);
      renamed = true;
    }

    // R26-03 (A1 #3 / A2 #2): post-publish verification + parent-dir fsync form the COMMIT boundary.
    // The rollback backup is deleted ONLY AFTER the parent fsync succeeds. On failure, restore the
    // original inode (overwrite) or remove the newly created link (first publish) BEFORE surfacing the
    // error, so a failed publish never loses the original bytes/inode nor leaves residue.
    try {
      verifyPublishedOut();
      if (!verifyPinnedCwd()) {
        throw new Error(`parent directory must not change during publish: ${parentDir}`);
      }
      hooks?.beforeParentFsyncForTest?.();
      fsyncSync(parentFd);
    } catch (err) {
      if (backupLeaf !== null) {
        const failedBackupLeaf = backupLeaf;
        try {
          // R28-05 (A1 #5 / A2 #5): never overwrite a target swapped in by a CONCURRENT publish — only
          // restore the backup over the inode THIS publish created. A foreign target is a conflict:
          // preserve the backup (sole old-inode link) and surface its recoverable path.
          const curOut = statOf(outLeaf);
          if (curOut.dev !== createdDev || curOut.ino !== createdIno) {
            preserveBackup = true;
            throw new Error(
              `publish failed and output target was swapped by a concurrent publish; prior output preserved at recoverable backup ${join(parentDir, failedBackupLeaf)}`,
            );
          }
          renameSync(backupLeaf, outLeaf);
          backupLeaf = null;
          renamed = false;
        } catch (restoreErr) {
          // R27-03 (A1 #3 / A2 #4): DOUBLE FAULT — the backup is the sole remaining link to the prior
          // output. Preserve it (never unlink in finally) and report its recoverable path.
          preserveBackup = true;
          throw new Error(
            `publish failed and backup restoration failed; prior output preserved at recoverable backup ${join(parentDir, failedBackupLeaf)}: ${restoreErr instanceof Error ? restoreErr.message : String(restoreErr)}`,
          );
        }
      } else {
        // R28-05 (A1 #5 / A2 #5): only remove the newly created link if outLeaf STILL holds this
        // publish's inode; a concurrent publish's swapped target must never be unlinked.
        try {
          const oSt = statOf(outLeaf);
          if (oSt.dev === createdDev && oSt.ino === createdIno) {
            unlinkSync(outLeaf);
            renamed = false;
          }
        } catch {
          // ignore
        }
      }
      throw err;
    }
    if (backupLeaf !== null) {
      unlinkSync(backupLeaf);
      backupLeaf = null;
    }
  } finally {
    try {
      if (cwdState === "stage") {
        try {
          procRt?.chdir?.("..");
          cwdState = "parent";
        } catch {
          // ignore
        }
      }
      if (cwdState === "parent" && stagePinned !== null) {
        if (!renamed && payloadCreated && createdDev !== undefined && createdIno !== undefined) {
          try {
            const pst = statOf(`${stageLeaf!}/payload`);
            if (pst.dev === createdDev && pst.ino === createdIno) {
              unlinkSync(`${stageLeaf!}/payload`);
            }
          } catch {
            // ignore
          }
        }
        // R25-01 (A2 #1): clean a lingering rollback backup ONLY when outLeaf holds the created or
        // the original inode (never delete an unrelated bystander file).
        // R27-03 (A1 #3 / A2 #4): on a double fault the backup is the sole old-inode link — keep it.
        if (backupLeaf !== null && !preserveBackup) {
          try {
            const oSt = statOf(outLeaf);
            const holdsCreated =
              createdDev !== undefined && oSt.dev === createdDev && oSt.ino === createdIno;
            const holdsOld = oldDev !== undefined && oSt.dev === oldDev && oSt.ino === oldIno;
            if (holdsCreated || holdsOld) {
              const bSt = statOf(backupLeaf);
              if (oldDev !== undefined && bSt.dev === oldDev && bSt.ino === oldIno) {
                unlinkSync(backupLeaf);
              }
            }
          } catch {
            // ignore
          }
        }
        try {
          const sst = statOf(stageLeaf!);
          if (sst.dev === stagePinned.dev && sst.ino === stagePinned.ino) {
            rmdirSync(stageLeaf!);
          }
        } catch {
          // ignore (e.g. ENOTEMPTY when a pre-existing collision payload must be preserved)
        }
      }
    } finally {
      let lockInodeChanged = false;
      if (lockHeld && cwdState === "parent") {
        try {
          const st = statOf(lockLeaf);
          lockInodeChanged = st.isSymbolicLink() || !st.isFile() || st.dev !== lockDev || st.ino !== lockIno;
        } catch {
          lockInodeChanged = true;
        }
      }
      if (lockHolder !== null) {
        const holder = lockHolder;
        lockHolder = null;
        releaseKernelLock(holder);
      }
      const lockError = lockInodeChanged
        ? new Error(`publish lock inode changed before release: ${absOut}`)
        : null;
      // R33-05: restore cwd and close descriptors before surfacing a lock mismatch, so a
      // failed publish never leaves the process cwd inside a directory the caller may remove.
      try {
        procRt?.chdir?.(origCwd);
      } catch {
        // ignore
      }
      if (stageFd !== null) {
        try {
          closeSync(stageFd);
        } catch {
          // ignore
        }
      }
      if (parentFd !== null) {
        try {
          closeSync(parentFd);
        } catch {
          // ignore
        }
      }
      if (lockError !== null) throw lockError;
    }
  }
}
