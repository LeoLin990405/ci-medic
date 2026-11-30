// Host-side path confinement and symlink/hardlink-safe filesystem primitives (R2-6 / Auditor1 #6 / Auditor2 C6).
// Anchors every workspace, hint, and review operation at the trusted dataDir, verifying every ancestor segment via lstat
// and performing hint file writes via exclusive O_CREAT | O_EXCL | O_NOFOLLOW temp file + atomic rename.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const CONTROL_OR_WHITESPACE_RE = /[\u0000-\u001f\u007f\s]/;

/**
 * Validate that a path identifier (`taskId`, `outboxId`, `goalId`) is strictly a single safe path segment
 * (non-empty, <= 160 chars, no `/`, `\`, `..`, `.`, control characters, or whitespace) BEFORE any `path.join`
 * or filesystem operation (R16-05 / A2 C4).
 */
export function assertSafeSingleSegmentId(value: string, label: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > 160 ||
    value === "." ||
    value === ".." ||
    value.includes("..") ||
    value.includes("/") ||
    value.includes("\\") ||
    CONTROL_OR_WHITESPACE_RE.test(value)
  ) {
    throw new Error(`Invalid single-segment ${label}: ${JSON.stringify(value)}`);
  }
  return value;
}

function ensureTrustedRoot(trustedRoot: string): string {
  const absRoot = path.resolve(trustedRoot);
  try {
    const st = fs.lstatSync(absRoot);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Refusing symlink or non-directory trusted root (${absRoot})`);
    }
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") {
      fs.mkdirSync(absRoot, { recursive: true, mode: 0o700 });
    } else {
      throw err;
    }
  }
  return fs.realpathSync(absRoot);
}

function isAbsPath(p: string): boolean {
  return p.startsWith("/") || p.startsWith("\\") || /^[a-zA-Z]:/.test(p);
}

function resolveSegmentsWithin(
  trustedRoot: string,
  targetPath: string,
): { readonly realRoot: string; readonly segments: string[] } {
  const realRoot = ensureTrustedRoot(trustedRoot);
  const absRoot = path.resolve(trustedRoot);
  const absTarget = path.resolve(targetPath);

  let rel = path.relative(absRoot, absTarget);
  if (rel.startsWith("..") || isAbsPath(rel)) {
    rel = path.relative(realRoot, absTarget);
  }
  if (rel.startsWith("..") || isAbsPath(rel)) {
    throw new Error(`Path escapes trusted dataDir (${targetPath})`);
  }
  const segments = rel === "" ? [] : rel.split(path.sep).filter((s) => s.length > 0);
  for (const seg of segments) {
    if (seg === "." || seg === "..") {
      throw new Error(`Unsafe path segment inside trusted dataDir (${targetPath})`);
    }
  }
  return { realRoot, segments };
}

export function assertNoSymlinkAncestorsWithin(
  trustedRoot: string,
  targetPath: string,
  includeLeaf = false,
): string {
  const { realRoot, segments } = resolveSegmentsWithin(trustedRoot, targetPath);
  const checkCount = includeLeaf ? segments.length : Math.max(0, segments.length - 1);
  let cursor = realRoot;
  for (let i = 0; i < checkCount; i += 1) {
    const seg = segments[i] ?? "";
    cursor = path.join(cursor, seg);
    try {
      const st = fs.lstatSync(cursor);
      if (st.isSymbolicLink()) {
        throw new Error(`Refusing to traverse symlink ancestor (${cursor})`);
      }
      if (i < segments.length - 1 && !st.isDirectory()) {
        throw new Error(`Refusing non-directory ancestor (${cursor})`);
      }
    } catch (err) {
      if ((err as { code?: string }).code === "ENOENT") {
        break;
      }
      throw err;
    }
  }
  return path.join(realRoot, ...segments);
}

export function ensureSafeDirWithin(trustedRoot: string, targetDir: string, mode = 0o700): string {
  const chain = pinDirectoryChainWithin(trustedRoot, targetDir, { createMissing: true, mode });
  try {
    verifyPinnedDirsIntact(chain.pinnedDirs, chain.realRoot);
    return chain.dirPath;
  } finally {
    closePinnedDirs(chain.pinnedDirs);
  }
}

export function isSafeDirWithin(trustedRoot: string, targetDir: string): boolean {
  try {
    const chain = pinDirectoryChainWithin(trustedRoot, targetDir, { createMissing: false });
    try {
      verifyPinnedDirsIntact(chain.pinnedDirs, chain.realRoot);
      return true;
    } finally {
      closePinnedDirs(chain.pinnedDirs);
    }
  } catch {
    return false;
  }
}

/**
 * R30-03 (A1 #3 / A2 #1): open a directory through a verified ancestor dirfd chain
 * (`O_DIRECTORY | O_NOFOLLOW`) and KEEP the deepest descriptor held for the caller's subsequent
 * fchmod / write / delete. When `expectedIdentity` is given, the held descriptor's exact `(dev, ino)`
 * must still match it — a same-UID swap landing between the caller's earlier check and this final open
 * aborts with `REPO_IDENTITY_MISMATCH` and never touches the impostor. The caller owns `release()`.
 */
export function pinVerifiedDirFdWithin(
  trustedRoot: string,
  targetDir: string,
  expectedIdentity?: { readonly dev: number; readonly ino: number },
): { readonly fd: number; readonly identity: StatIdentity; readonly release: () => void } {
  const chain = pinDirectoryChainWithin(trustedRoot, targetDir, { createMissing: false });
  const deepest = chain.pinnedDirs[chain.pinnedDirs.length - 1];
  if (!deepest) {
    closePinnedDirs(chain.pinnedDirs);
    throw new Error(`ESCAPE_OR_SYMLINK: missing pinned directory handle (${targetDir})`);
  }
  if (
    expectedIdentity &&
    (deepest.identity.dev !== expectedIdentity.dev || deepest.identity.ino !== expectedIdentity.ino)
  ) {
    closePinnedDirs(chain.pinnedDirs);
    throw new Error(`REPO_IDENTITY_MISMATCH: pinned directory identity changed at open (${targetDir})`);
  }
  return {
    fd: deepest.fd,
    identity: deepest.identity,
    release: () => closePinnedDirs(chain.pinnedDirs),
  };
}

interface StatIdentity {
  readonly dev: number;
  readonly ino: number;
}

function statIdentity(st: unknown): StatIdentity | null {
  const raw = st as { dev?: unknown; ino?: unknown } | null | undefined;
  if (raw && typeof raw.dev === "number" && typeof raw.ino === "number") {
    return { dev: raw.dev, ino: raw.ino };
  }
  return null;
}

interface PinnedDirHandle {
  readonly dirPath: string;
  readonly fd: number;
  readonly identity: StatIdentity;
}

function closePinnedDirs(handles: readonly PinnedDirHandle[]): void {
  for (let i = handles.length - 1; i >= 0; i -= 1) {
    const h = handles[i];
    if (!h) continue;
    try {
      fs.closeSync(h.fd);
    } catch {
      // ignore close error
    }
  }
}

function dirOpenFlagsValue(): number {
  const fsConst = fs.constants as unknown as Record<string, number | undefined>;
  return (
    (fsConst["O_RDONLY"] ?? 0) |
    (fsConst["O_DIRECTORY"] ?? 0) |
    (fsConst["O_NOFOLLOW"] ?? 0)
  );
}

const processCwdOps = process as unknown as {
  readonly cwd: () => string;
  readonly chdir: (dir: string) => void;
};

function openPinnedDirHandleAt(openTarget: string, canonicalDirPath: string): PinnedDirHandle {
  const openNumeric = fs.openSync as unknown as (p: string, flags: number) => number;
  let dfd: number;
  try {
    dfd = openNumeric(openTarget, dirOpenFlagsValue());
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ELOOP" || code === "ENOTDIR") {
      throw new Error(`ESCAPE_OR_SYMLINK: refusing symlink or non-directory ancestor (${canonicalDirPath}) [${code}]`);
    }
    throw err;
  }
  try {
    const st = fs.fstatSync(dfd);
    const id = statIdentity(st);
    if (!st.isDirectory() || !id) {
      throw new Error(`Refusing non-directory ancestor via fstat (${canonicalDirPath})`);
    }
    return { dirPath: canonicalDirPath, fd: dfd, identity: id };
  } catch (err) {
    try { fs.closeSync(dfd); } catch { /* ignore */ }
    throw err;
  }
}

function openPinnedDirHandle(dirPath: string): PinnedDirHandle {
  return openPinnedDirHandleAt(dirPath, dirPath);
}

function verifyPinnedDirsIntact(pinnedDirs: readonly PinnedDirHandle[], realRoot: string): void {
  for (const pinned of pinnedDirs) {
    let curSt: ReturnType<typeof fs.lstatSync>;
    try {
      curSt = fs.lstatSync(pinned.dirPath);
    } catch {
      throw new Error(`ESCAPE_OR_SYMLINK: pinned directory disappeared (${pinned.dirPath})`);
    }
    const curId = statIdentity(curSt);
    if (
      curSt.isSymbolicLink() ||
      !curSt.isDirectory() ||
      !curId ||
      curId.dev !== pinned.identity.dev ||
      curId.ino !== pinned.identity.ino
    ) {
      throw new Error(`ESCAPE_OR_SYMLINK: pinned directory replaced or symlinked (${pinned.dirPath})`);
    }
  }
  const deepest = pinnedDirs[pinnedDirs.length - 1];
  if (deepest) {
    const realDeep = fs.realpathSync(deepest.dirPath);
    const rel = path.relative(realRoot, realDeep);
    if (rel.startsWith("..") || isAbsPath(rel)) {
      throw new Error(`ESCAPE_OR_SYMLINK: pinned directory escaped trusted root (${deepest.dirPath})`);
    }
  }
}

/**
 * R11-01 (A1 #1 / A2 #2): Execute a strictly synchronous single-segment relative ("./<leaf>")
 * filesystem operation anchored to the kernel CWD vnode of an already-pinned O_DIRECTORY|O_NOFOLLOW
 * parent dirfd. Even if an attacker replaces any ancestor directory with a symlink immediately before
 * mkdirSync / unlinkSync / rmdirSync / renameSync / openSync, the kernel resolves "./<leaf>" inside
 * the pinned parent inode and NEVER traverses the swapped ancestor path!
 */
function withPinnedParentCwd<T>(
  pinnedDirs: readonly PinnedDirHandle[],
  realRoot: string,
  parentHandle: PinnedDirHandle,
  fn: () => T,
): T {
  if (typeof processCwdOps.chdir !== "function") {
    throw new Error(`ESCAPE_OR_SYMLINK: process.chdir unavailable for kernel-pinned parent mutation (${parentHandle.dirPath})`);
  }
  const openNumeric = fs.openSync as unknown as (p: string, flags: number) => number;
  const fsConst = fs.constants as unknown as Record<string, number | undefined>;
  const cwdOpenFlags = (fsConst["O_RDONLY"] ?? 0) | (fsConst["O_DIRECTORY"] ?? 0);
  const origCwdFd = openNumeric(".", cwdOpenFlags);
  let origCwdId: StatIdentity | null = null;
  let origCwdPath: string;
  try {
    const origSt = fs.fstatSync(origCwdFd);
    origCwdId = statIdentity(origSt);
    if (!origSt.isDirectory() || !origCwdId) {
      throw new Error("ESCAPE_OR_SYMLINK: failed to capture original working directory identity");
    }
    // Use native realpath(3) rather than JS fs.realpathSync/process.cwd() so test mocks on process.cwd() cannot poison restoration!
    const realpathNative = (fs.realpathSync as unknown as { native?: (p: string) => string }).native;
    origCwdPath = typeof realpathNative === "function" ? realpathNative(".") : fs.realpathSync(".");
  } catch (err) {
    try { fs.closeSync(origCwdFd); } catch { /* ignore */ }
    throw err;
  }

  let chdirEntered = false;
  let result!: T;
  let fnErr: unknown = null;
  let fnThrew = false;
  let restoreErr: unknown = null;
  try {
    verifyPinnedDirsIntact(pinnedDirs, realRoot);
    const chdirTarget =
      process.platform === "linux" && fs.existsSync(`/proc/self/fd/${parentHandle.fd}`)
        ? `/proc/self/fd/${parentHandle.fd}`
        : parentHandle.dirPath;
    processCwdOps.chdir(chdirTarget);
    chdirEntered = true;

    // Verify kernel CWD vnode identity matches the pinned parent dirfd's exact (dev, ino)
    const dotSt = fs.lstatSync(".");
    const dotId = statIdentity(dotSt);
    if (
      dotSt.isSymbolicLink() ||
      !dotSt.isDirectory() ||
      !dotId ||
      dotId.dev !== parentHandle.identity.dev ||
      dotId.ino !== parentHandle.identity.ino
    ) {
      throw new Error(`ESCAPE_OR_SYMLINK: pinned parent CWD identity mismatch (${parentHandle.dirPath})`);
    }
    verifyPinnedDirsIntact(pinnedDirs, realRoot);
    result = fn();
  } catch (e) {
    fnErr = e;
    fnThrew = true;
  } finally {
    if (chdirEntered) {
      try {
        try {
          processCwdOps.chdir(origCwdPath);
        } catch (firstErr) {
          if (process.platform === "linux" && fs.existsSync(`/proc/self/fd/${origCwdFd}`)) {
            processCwdOps.chdir(`/proc/self/fd/${origCwdFd}`);
          } else {
            throw firstErr;
          }
        }
        const restoredSt = fs.lstatSync(".");
        const restoredId = statIdentity(restoredSt);
        if (!restoredId || restoredId.dev !== origCwdId.dev || restoredId.ino !== origCwdId.ino) {
          restoreErr = new Error("ESCAPE_OR_SYMLINK: failed to verify restored original working directory identity");
        }
      } catch (e) {
        restoreErr = e;
      }
    }
    try { fs.closeSync(origCwdFd); } catch { /* ignore */ }
  }
  if (restoreErr) {
    throw restoreErr;
  }
  if (fnThrew) {
    throw fnErr;
  }
  return result;
}

function pinDirectoryChainWithin(
  trustedRoot: string,
  targetDir: string,
  opts?: { readonly createMissing?: boolean; readonly mode?: number },
): { readonly realRoot: string; readonly pinnedDirs: PinnedDirHandle[]; readonly dirPath: string } {
  const { realRoot, segments } = resolveSegmentsWithin(trustedRoot, targetDir);
  const pinnedDirs: PinnedDirHandle[] = [];
  const createMissing = opts?.createMissing === true;
  const mode = opts?.mode ?? 0o700;
  try {
    pinnedDirs.push(openPinnedDirHandle(realRoot));
    let cursor = realRoot;
    for (const seg of segments) {
      const parentHandle = pinnedDirs[pinnedDirs.length - 1];
      if (!parentHandle) {
        throw new Error(`ESCAPE_OR_SYMLINK: missing pinned parent for ${seg}`);
      }
      cursor = path.join(cursor, seg);
      const relSeg = `./${seg}`;
      if (createMissing) {
        withPinnedParentCwd(pinnedDirs, realRoot, parentHandle, () => {
          try {
            const st = fs.lstatSync(relSeg);
            if (st.isSymbolicLink()) {
              throw new Error(`ESCAPE_OR_SYMLINK: refusing symlink directory (${cursor})`);
            }
            if (!st.isDirectory()) {
              throw new Error(`ESCAPE_OR_SYMLINK: refusing non-directory ancestor (${cursor})`);
            }
          } catch (err) {
            if ((err as { code?: string }).code === "ENOENT") {
              try {
                fs.mkdirSync(relSeg, { mode });
              } catch (mkErr) {
                if ((mkErr as { code?: string }).code !== "EEXIST") {
                  throw mkErr;
                }
              }
            } else {
              throw err;
            }
          }
        });
        verifyPinnedDirsIntact(pinnedDirs, realRoot);
      }
      const nextHandle = withPinnedParentCwd(pinnedDirs, realRoot, parentHandle, () =>
        openPinnedDirHandleAt(relSeg, cursor),
      );
      pinnedDirs.push(nextHandle);
      verifyPinnedDirsIntact(pinnedDirs, realRoot);
    }
    return { realRoot, pinnedDirs, dirPath: cursor };
  } catch (err) {
    closePinnedDirs(pinnedDirs);
    throw err;
  }
}

function resolveDirfdOpenPath(parent: PinnedDirHandle, leafName: string): string {
  // On Linux, /proc/self/fd/<dirfd>/<leaf> resolves relative to the pinned kernel dirfd without
  // re-traversing mutable ancestor path components!
  if (process.platform === "linux") {
    const procFdParent = `/proc/self/fd/${parent.fd}`;
    if (fs.existsSync(procFdParent)) {
      return `${procFdParent}/${leafName}`;
    }
  }
  return path.join(parent.dirPath, leafName);
}

const fsWithDirOps = fs as unknown as {
  readonly rmdirSync?: (p: string) => void;
  readonly fchmodSync?: (fd: number, mode: number) => void;
};

function removePinnedEntryRecursive(
  pinnedDirs: PinnedDirHandle[],
  realRoot: string,
  parentHandle: PinnedDirHandle,
  entryName: string,
  expectedIdentity?: { readonly dev: number; readonly ino: number },
): void {
  if (!entryName || entryName === "." || entryName === "..") {
    throw new Error(`ESCAPE_OR_SYMLINK: unsafe delete entry (${entryName})`);
  }
  const fullPath = path.join(parentHandle.dirPath, entryName);
  const relEntry = `./${entryName}`;
  const inspection = withPinnedParentCwd(pinnedDirs, realRoot, parentHandle, () => {
    let st: ReturnType<typeof fs.lstatSync>;
    try {
      st = fs.lstatSync(relEntry);
    } catch (err) {
      if ((err as { code?: string }).code === "ENOENT") {
        return { kind: "missing" as const };
      }
      throw err;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) {
      // R30-03: a caller-pinned directory identity must never be satisfied by a swapped file/symlink.
      if (expectedIdentity) {
        throw new Error(`identity_changed: refusing to remove swapped target (${fullPath})`);
      }
      try {
        fs.unlinkSync(relEntry);
      } catch (err) {
        if ((err as { code?: string }).code !== "ENOENT") throw err;
      }
      return { kind: "unlinked" as const };
    }
    let childHandle: PinnedDirHandle;
    try {
      childHandle = openPinnedDirHandleAt(relEntry, fullPath);
    } catch (err) {
      if ((err as { code?: string }).code === "ENOENT") {
        return { kind: "missing" as const };
      }
      throw err;
    }
    // R30-03 (A1 #3 / A2 #1): verify the EXPECTED identity at the final open boundary (the held fd's
    // exact (dev,ino)), not merely at an earlier path lstat. A swap landing before this open aborts
    // without modifying the impostor's contents or mode bits.
    if (
      expectedIdentity &&
      (childHandle.identity.dev !== expectedIdentity.dev || childHandle.identity.ino !== expectedIdentity.ino)
    ) {
      try { fs.closeSync(childHandle.fd); } catch { /* ignore */ }
      throw new Error(`identity_changed: refusing to remove swapped target (${fullPath})`);
    }
    return { kind: "dir" as const, mode: st.mode, childHandle };
  });

  verifyPinnedDirsIntact(pinnedDirs, realRoot);
  if (inspection.kind === "missing" || inspection.kind === "unlinked") {
    return;
  }

  const { childHandle } = inspection;
  pinnedDirs.push(childHandle);
  try {
    verifyPinnedDirsIntact(pinnedDirs, realRoot);
    if ((inspection.mode & 0o700) !== 0o700 && typeof fsWithDirOps.fchmodSync === "function") {
      try {
        fsWithDirOps.fchmodSync(childHandle.fd, 0o700);
      } catch {
        // best-effort: proceed if already writable or owned differently
      }
    }
    const names = withPinnedParentCwd(pinnedDirs, realRoot, childHandle, () => fs.readdirSync("."));
    verifyPinnedDirsIntact(pinnedDirs, realRoot);
    for (const childName of names) {
      removePinnedEntryRecursive(pinnedDirs, realRoot, childHandle, childName);
    }
  } finally {
    pinnedDirs.pop();
    try {
      fs.closeSync(childHandle.fd);
    } catch {
      // ignore close error
    }
  }

  withPinnedParentCwd(pinnedDirs, realRoot, parentHandle, () => {
    try {
      if (typeof fsWithDirOps.rmdirSync === "function") {
        fsWithDirOps.rmdirSync(relEntry);
      } else {
        fs.rmSync(relEntry, { recursive: false, force: false });
      }
    } catch (err) {
      if ((err as { code?: string }).code !== "ENOENT") throw err;
    }
  });
  verifyPinnedDirsIntact(pinnedDirs, realRoot);
}

export function safeRmWithin(
  trustedRoot: string,
  targetPath: string,
  expectedIdentity?: { readonly dev: number; readonly ino: number },
): void {
  const { realRoot, segments } = resolveSegmentsWithin(trustedRoot, targetPath);
  if (segments.length === 0) {
    throw new Error(`Refusing to remove trusted root itself (${targetPath})`);
  }
  const parentPath = path.join(realRoot, ...segments.slice(0, -1));
  const leafName = segments[segments.length - 1] ?? "";
  let chain: { readonly realRoot: string; readonly pinnedDirs: PinnedDirHandle[]; readonly dirPath: string };
  try {
    chain = pinDirectoryChainWithin(trustedRoot, parentPath, { createMissing: false });
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") {
      return;
    }
    throw err;
  }
  try {
    const parentHandle = chain.pinnedDirs[chain.pinnedDirs.length - 1];
    if (!parentHandle) {
      throw new Error(`ESCAPE_OR_SYMLINK: missing pinned parent for safeRmWithin (${targetPath})`);
    }
    // R29-03 (A1 #2 / A2 #2): when the caller pinned an expected (dev,ino), verify the leaf STILL is that
    // exact directory immediately before removal (relative to the pinned parent fd). A same-UID swap of
    // the target path after the caller's check must abort — never recursively delete the impostor.
    if (expectedIdentity) {
      let leafSt: ReturnType<typeof fs.lstatSync> | null = null;
      try {
        leafSt = withPinnedParentCwd(chain.pinnedDirs, chain.realRoot, parentHandle, () =>
          fs.lstatSync(`./${leafName}`),
        );
      } catch (err) {
        if ((err as { code?: string }).code === "ENOENT") {
          return;
        }
        throw err;
      }
      const leafRaw = leafSt as unknown as { dev?: number; ino?: number };
      if (
        leafSt.isSymbolicLink() ||
        !leafSt.isDirectory() ||
        leafRaw.dev !== expectedIdentity.dev ||
        leafRaw.ino !== expectedIdentity.ino
      ) {
        throw new Error(`identity_changed: refusing to remove swapped target (${targetPath})`);
      }
      // R30-03 (A1 #3 / A2 #1): isolate the verified leaf inside a fresh private 0700 quarantine directory
      // under the SAME pinned parent before recursive deletion. The rename is anchored to the pinned parent
      // dirfd; the renamed leaf's identity is re-verified inside the quarantine, so a swap landing between
      // the check above and the rename is caught and restored — the impostor is never recursively deleted.
      const isoName = `.rm-iso-${randomBytes(8).toString("hex")}`;
      const isoHandle = withPinnedParentCwd(chain.pinnedDirs, chain.realRoot, parentHandle, () => {
        fs.mkdirSync(`./${isoName}`, { mode: 0o700 });
        return openPinnedDirHandleAt(`./${isoName}`, path.join(parentHandle.dirPath, isoName));
      });
      chain.pinnedDirs.push(isoHandle);
      try {
        withPinnedParentCwd(chain.pinnedDirs, chain.realRoot, parentHandle, () => {
          fs.renameSync(`./${leafName}`, `./${isoName}/${leafName}`);
        });
        const renamedSt = withPinnedParentCwd(chain.pinnedDirs, chain.realRoot, isoHandle, () =>
          fs.lstatSync(`./${leafName}`),
        );
        const renamedId = statIdentity(renamedSt);
        if (
          !renamedId ||
          renamedId.dev !== expectedIdentity.dev ||
          renamedId.ino !== expectedIdentity.ino
        ) {
          // The rename moved an impostor: restore it to its original name and abort untouched.
          withPinnedParentCwd(chain.pinnedDirs, chain.realRoot, parentHandle, () => {
            fs.renameSync(`./${isoName}/${leafName}`, `./${leafName}`);
          });
          throw new Error(`identity_changed: refusing to remove swapped target (${targetPath})`);
        }
        removePinnedEntryRecursive(chain.pinnedDirs, chain.realRoot, isoHandle, leafName, expectedIdentity);
      } finally {
        chain.pinnedDirs.pop();
        try { fs.closeSync(isoHandle.fd); } catch { /* ignore */ }
        withPinnedParentCwd(chain.pinnedDirs, chain.realRoot, parentHandle, () => {
          try {
            if (typeof fsWithDirOps.rmdirSync === "function") fsWithDirOps.rmdirSync(`./${isoName}`);
            else fs.rmSync(`./${isoName}`, { recursive: false, force: false });
          } catch {
            // quarantine dir already removed or non-empty on abort; never force-delete by path
          }
        });
      }
    } else {
      removePinnedEntryRecursive(chain.pinnedDirs, chain.realRoot, parentHandle, leafName);
    }
  } finally {
    closePinnedDirs(chain.pinnedDirs);
  }
}

/**
 * R30-05 (A1 #4/#6 / A2 #5/#6): delete a regular leaf file anchored to a verified parent dirfd chain.
 * A symlinked or swapped ancestor can NEVER redirect the unlink outside `trustedRoot`. Returns
 * `"deleted"` or `"missing"` (ENOENT); any identity drift, symlink leaf, or permission/I/O error THROWS
 * (callers must not swallow cleanup failures). The leaf identity is re-verified via an O_NOFOLLOW open
 * immediately before the unlink, relative to the pinned parent kernel CWD.
 */
export function safeUnlinkFileWithin(trustedRoot: string, filePath: string): "deleted" | "missing" {
  const baseName = path.basename(filePath);
  if (!baseName || baseName === "." || baseName === "..") {
    throw new Error(`Invalid target filename (${filePath})`);
  }
  const { realRoot, segments } = resolveSegmentsWithin(trustedRoot, filePath);
  if (segments.length === 0) {
    throw new Error(`Refusing to unlink trusted root itself (${filePath})`);
  }
  const parentPath = path.join(realRoot, ...segments.slice(0, -1));
  const leafName = segments[segments.length - 1] ?? "";
  let chain: { readonly realRoot: string; readonly pinnedDirs: PinnedDirHandle[]; readonly dirPath: string };
  try {
    chain = pinDirectoryChainWithin(trustedRoot, parentPath, { createMissing: false });
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") {
      return "missing";
    }
    throw err;
  }
  try {
    const parentHandle = chain.pinnedDirs[chain.pinnedDirs.length - 1];
    if (!parentHandle) {
      throw new Error(`ESCAPE_OR_SYMLINK: missing pinned parent for safeUnlinkFileWithin (${filePath})`);
    }
    return withPinnedParentCwd(chain.pinnedDirs, chain.realRoot, parentHandle, (): "deleted" | "missing" => {
      const relLeaf = `./${leafName}`;
      let st: ReturnType<typeof fs.lstatSync>;
      try {
        st = fs.lstatSync(relLeaf);
      } catch (err) {
        if ((err as { code?: string }).code === "ENOENT") return "missing";
        throw err;
      }
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error(`ESCAPE_OR_SYMLINK: refusing to unlink symlink or non-regular leaf (${filePath})`);
      }
      const leafId = statIdentity(st);
      const fsConst = fs.constants as unknown as Record<string, number | undefined>;
      const openNumeric = fs.openSync as unknown as (p: string, flags: number) => number;
      const flags = (fsConst["O_RDONLY"] ?? 0) | (fsConst["O_NOFOLLOW"] ?? 0);
      let fd: number;
      try {
        fd = openNumeric(relLeaf, flags);
      } catch (err) {
        if ((err as { code?: string }).code === "ENOENT") return "missing";
        throw err;
      }
      try {
        const fst = fs.fstatSync(fd);
        const fid = statIdentity(fst);
        if (!fst.isFile() || !fid || !leafId || fid.dev !== leafId.dev || fid.ino !== leafId.ino) {
          throw new Error(`ESCAPE_OR_SYMLINK: leaf identity drifted before unlink (${filePath})`);
        }
        fs.unlinkSync(relLeaf);
        return "deleted";
      } finally {
        try { fs.closeSync(fd); } catch { /* ignore */ }
      }
    });
  } finally {
    closePinnedDirs(chain.pinnedDirs);
  }
}

export function atomicSafeWriteFile(
  trustedRoot: string,
  filePath: string,
  data: string | Uint8Array,
  mode = 0o600,
): void {
  const baseName = path.basename(filePath);
  if (!baseName || baseName === "." || baseName === "..") {
    throw new Error(`Invalid target filename (${filePath})`);
  }
  const chain = pinDirectoryChainWithin(trustedRoot, path.dirname(filePath), { createMissing: true, mode: 0o700 });
  const { realRoot, pinnedDirs, dirPath: safeParent } = chain;
  const parentHandle = pinnedDirs[pinnedDirs.length - 1];
  if (!parentHandle) {
    closePinnedDirs(pinnedDirs);
    throw new Error(`Failed to pin parent directory (${filePath})`);
  }

  try {
    verifyPinnedDirsIntact(pinnedDirs, realRoot);
    const safeTarget = path.join(safeParent, baseName);
    const relTarget = `./${baseName}`;
    const tmpName = `.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
    const relTmp = `./${tmpName}`;
    const tmpPath = path.join(safeParent, tmpName);
    const fsConst = fs.constants as unknown as Record<string, number | undefined>;
    const openNumeric = fs.openSync as unknown as (p: string, flags: number, m?: number) => number;
    const oWronly = fsConst["O_WRONLY"];
    const oCreat = fsConst["O_CREAT"];
    const oExcl = fsConst["O_EXCL"];
    const oNofollow = fsConst["O_NOFOLLOW"] ?? 0;

    // Open temp file & validate non-symlink target inside kernel-pinned parent CWD!
    const { fd, tmpId } = withPinnedParentCwd(pinnedDirs, realRoot, parentHandle, () => {
      try {
        const st = fs.lstatSync(relTarget);
        if (st.isSymbolicLink() || st.isDirectory()) {
          throw new Error(`Refusing to write to symlink or directory (${safeTarget})`);
        }
      } catch (err) {
        if ((err as { code?: string }).code !== "ENOENT") {
          throw err;
        }
      }

      const openedFd =
        typeof oWronly === "number" && typeof oCreat === "number" && typeof oExcl === "number"
          ? openNumeric(relTmp, oWronly | oCreat | oExcl | oNofollow, 0o600)
          : fs.openSync(relTmp, "wx", 0o600);
      try {
        const fdSt = fs.fstatSync(openedFd);
        const pathSt = fs.lstatSync(relTmp);
        const fdId = statIdentity(fdSt);
        const pathId = statIdentity(pathSt);
        if (
          !fdSt.isFile() ||
          pathSt.isSymbolicLink() ||
          !fdId ||
          !pathId ||
          fdId.dev !== pathId.dev ||
          fdId.ino !== pathId.ino
        ) {
          throw new Error(`ESCAPE_OR_SYMLINK: temp file inode mismatch (${tmpPath})`);
        }
        return { fd: openedFd, tmpId: fdId };
      } catch (err) {
        try { fs.closeSync(openedFd); } catch { /* ignore */ }
        try { fs.unlinkSync(relTmp); } catch { /* ignore */ }
        throw err;
      }
    });

    const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
    try {
      verifyPinnedDirsIntact(pinnedDirs, realRoot);
      let offset = 0;
      while (offset < bytes.byteLength) {
        const written = fs.writeSync(fd, bytes.subarray(offset));
        if (written <= 0) break;
        offset += written;
      }
      // R11-01 (A1 #1 / A2 #2): Apply final mode directly via fchmodSync on the open FD (zero path-based chmodSync)!
      if (mode !== 0o600) {
        if (typeof fsWithDirOps.fchmodSync !== "function") {
          throw new Error(`fchmodSync unavailable for pinned atomic write (${filePath})`);
        }
        fsWithDirOps.fchmodSync(fd, mode);
      }
      fs.fsyncSync(fd);
    } catch (err) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
      try {
        withPinnedParentCwd(pinnedDirs, realRoot, parentHandle, () => {
          fs.unlinkSync(relTmp);
        });
      } catch {
        // Never unlink if parent drifted outside trusted root!
      }
      throw err;
    }
    fs.closeSync(fd);

    try {
      withPinnedParentCwd(pinnedDirs, realRoot, parentHandle, () => {
        const preRenameTmpSt = fs.lstatSync(relTmp);
        const preRenameTmpId = statIdentity(preRenameTmpSt);
        if (
          preRenameTmpSt.isSymbolicLink() ||
          !preRenameTmpSt.isFile() ||
          !preRenameTmpId ||
          preRenameTmpId.dev !== tmpId.dev ||
          preRenameTmpId.ino !== tmpId.ino
        ) {
          throw new Error(`ESCAPE_OR_SYMLINK: temp file drifted before rename (${tmpPath})`);
        }
        try {
          const targetSt = fs.lstatSync(relTarget);
          if (targetSt.isSymbolicLink() || targetSt.isDirectory()) {
            throw new Error(`ESCAPE_OR_SYMLINK: target became symlink/directory before rename (${safeTarget})`);
          }
        } catch (tErr) {
          if ((tErr as { code?: string }).code !== "ENOENT") {
            throw tErr;
          }
        }
        fs.renameSync(relTmp, relTarget);
      });
      verifyPinnedDirsIntact(pinnedDirs, realRoot);
    } catch (err) {
      try {
        withPinnedParentCwd(pinnedDirs, realRoot, parentHandle, () => {
          fs.unlinkSync(relTmp);
        });
      } catch {
        // ignore cleanup failure if parent drifted
      }
      throw err;
    }

    // R17-02 (A1 C2, A2 C1): Propagate real parent-directory fsync failures (NEVER swallow EIO/ENOSPC!).
    // Fsync the ALREADY-PINNED parent dirfd directly (never re-open by path)!
    fs.fsyncSync(parentHandle.fd);
  } finally {
    closePinnedDirs(pinnedDirs);
  }
}

/**
 * R14-07 (A2 #7 / C6-INT-01, C6-TR-09, INV-TR-4): Exclusive descriptor-pinned file creation inside
 * a verified ancestor dirfd chain (`O_DIRECTORY | O_NOFOLLOW`), using `O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW`
 * and applying final file permissions via `fchmodSync(fd, mode)` BEFORE `closeSync(fd)` (zero path-based chmodSync).
 */
export function writeExclusivePinnedFileWithin(
  trustedRoot: string,
  filePath: string,
  bytes: Uint8Array,
  mode = 0o644,
): void {
  const baseName = path.basename(filePath);
  if (!baseName || baseName === "." || baseName === "..") {
    throw new Error(`Invalid target filename (${filePath})`);
  }
  const chain = pinDirectoryChainWithin(trustedRoot, path.dirname(filePath), { createMissing: true, mode: 0o700 });
  const { realRoot, pinnedDirs, dirPath: safeParent } = chain;
  const parentHandle = pinnedDirs[pinnedDirs.length - 1];
  if (!parentHandle) {
    closePinnedDirs(pinnedDirs);
    throw new Error(`Failed to pin parent directory (${filePath})`);
  }

  try {
    verifyPinnedDirsIntact(pinnedDirs, realRoot);
    const safeTarget = path.join(safeParent, baseName);
    const relTarget = `./${baseName}`;
    const fsConst = fs.constants as unknown as Record<string, number | undefined>;
    const openNumeric = fs.openSync as unknown as (p: string, flags: number, m?: number) => number;
    const oWronly = fsConst["O_WRONLY"];
    const oCreat = fsConst["O_CREAT"];
    const oExcl = fsConst["O_EXCL"];
    const oNofollow = fsConst["O_NOFOLLOW"] ?? 0;

    withPinnedParentCwd(pinnedDirs, realRoot, parentHandle, () => {
      try {
        fs.lstatSync(relTarget);
        throw new Error(
          `EEXIST: refusing to overwrite pre-existing file/symlink/hardlink during exclusive export (${safeTarget})`,
        );
      } catch (err) {
        if ((err as { code?: string }).code !== "ENOENT") {
          throw err;
        }
      }

      const fd =
        typeof oWronly === "number" && typeof oCreat === "number" && typeof oExcl === "number"
          ? openNumeric(relTarget, oWronly | oCreat | oExcl | oNofollow, 0o600)
          : fs.openSync(relTarget, "wx", 0o600);
      try {
        const fdSt = fs.fstatSync(fd);
        if (!fdSt.isFile() || fdSt.nlink !== 1) {
          throw new Error(`ESCAPE_OR_SYMLINK: refusing non-regular or hardlinked export target (${safeTarget})`);
        }
        let offset = 0;
        while (offset < bytes.byteLength) {
          const written = fs.writeSync(fd, bytes.subarray(offset));
          if (written <= 0) break;
          offset += written;
        }
        if (typeof fsWithDirOps.fchmodSync !== "function") {
          throw new Error(`fchmodSync unavailable for pinned exclusive write (${safeTarget})`);
        }
        fsWithDirOps.fchmodSync(fd, mode);
      } catch (err) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
        try { fs.unlinkSync(relTarget); } catch { /* ignore */ }
        throw err;
      }
      fs.closeSync(fd);
    });
    verifyPinnedDirsIntact(pinnedDirs, realRoot);
  } finally {
    closePinnedDirs(pinnedDirs);
  }
}

/**
 * R3-4 / R10-05 (A1 #3 / A2 #5): Protected append anchored by pinned ancestor dirfds using
 * O_WRONLY | O_APPEND | O_CREAT | O_NOFOLLOW | O_NONBLOCK + same-fd fstatSync & inode verification
 * BEFORE writing a single byte.
 */
export function safeAppendFileWithin(
  trustedRoot: string,
  filePath: string,
  data: string | Uint8Array,
  opts?: { readonly fsync?: boolean; readonly mode?: number },
): void {
  const baseName = path.basename(filePath);
  if (!baseName || baseName === "." || baseName === "..") {
    throw new Error(`Invalid append filename (${filePath})`);
  }
  const chain = pinDirectoryChainWithin(trustedRoot, path.dirname(filePath), { createMissing: true, mode: 0o700 });
  const { realRoot, pinnedDirs, dirPath: safeParent } = chain;
  const parentHandle = pinnedDirs[pinnedDirs.length - 1];
  if (!parentHandle) {
    closePinnedDirs(pinnedDirs);
    throw new Error(`Failed to pin parent directory (${filePath})`);
  }

  try {
    verifyPinnedDirsIntact(pinnedDirs, realRoot);
    const safeTarget = path.join(safeParent, baseName);
    const relTarget = `./${baseName}`;

    const fsConst = fs.constants as unknown as Record<string, number | undefined>;
    const openFlags =
      (fsConst["O_WRONLY"] ?? 1) |
      (fsConst["O_APPEND"] ?? 0) |
      (fsConst["O_CREAT"] ?? 0) |
      (fsConst["O_NOFOLLOW"] ?? 0) |
      (fsConst["O_NONBLOCK"] ?? 0);

    const fd = withPinnedParentCwd(pinnedDirs, realRoot, parentHandle, () =>
      fs.openSync(relTarget, openFlags, opts?.mode ?? 0o600),
    );
    try {
      verifyPinnedDirsIntact(pinnedDirs, realRoot);
      const st = fs.fstatSync(fd);
      if (!st.isFile()) {
        throw new Error(`Refusing to append to non-regular file (FIFO/special) (${safeTarget})`);
      }
      if (st.nlink !== 1) {
        throw new Error(`Refusing to append to hardlinked file (nlink=${st.nlink}) (${safeTarget})`);
      }
      const pathSt = fs.lstatSync(safeTarget);
      const fdId = statIdentity(st);
      const pathId = statIdentity(pathSt);
      if (
        pathSt.isSymbolicLink() ||
        !pathSt.isFile() ||
        !fdId ||
        !pathId ||
        fdId.dev !== pathId.dev ||
        fdId.ino !== pathId.ino
      ) {
        throw new Error(`ESCAPE_OR_SYMLINK: append target inode drift (${safeTarget})`);
      }
      const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
      let offset = 0;
      while (offset < bytes.byteLength) {
        const written = fs.writeSync(fd, bytes.subarray(offset));
        if (written <= 0) break;
        offset += written;
      }
      if (opts?.fsync) {
        fs.fsyncSync(fd);
      }
    } finally {
      fs.closeSync(fd);
    }
  } finally {
    closePinnedDirs(pinnedDirs);
  }
}

interface FsPromisesHandleLike {
  stat(): Promise<{ isFile(): boolean; nlink?: number; dev?: number; ino?: number }>;
  write(buffer: Uint8Array, offset?: number, length?: number): Promise<{ bytesWritten: number }>;
  sync?(): Promise<void>;
  datasync?(): Promise<void>;
  close(): Promise<void>;
}

interface FsPromisesLike {
  open(filePath: string, flags: number, mode: number): Promise<FsPromisesHandleLike>;
}

/**
 * R6-03 / R10-05: Non-blocking libuv thread-pool protected append anchored by pinned ancestor dirfds.
 */
export async function safeAppendFileWithinAsync(
  trustedRoot: string,
  filePath: string,
  data: string | Uint8Array,
  opts?: { readonly fsync?: boolean; readonly mode?: number },
): Promise<void> {
  const baseName = path.basename(filePath);
  if (!baseName || baseName === "." || baseName === "..") {
    throw new Error(`Invalid append filename (${filePath})`);
  }
  const fsPromises = (fs as unknown as { promises?: FsPromisesLike }).promises;
  if (!fsPromises || typeof fsPromises.open !== "function") {
    safeAppendFileWithin(trustedRoot, filePath, data, opts);
    return;
  }

  const chain = pinDirectoryChainWithin(trustedRoot, path.dirname(filePath), { createMissing: true, mode: 0o700 });
  const { realRoot, pinnedDirs, dirPath: safeParent } = chain;
  const parentHandle = pinnedDirs[pinnedDirs.length - 1];
  if (!parentHandle) {
    closePinnedDirs(pinnedDirs);
    throw new Error(`Failed to pin parent directory (${filePath})`);
  }

  try {
    verifyPinnedDirsIntact(pinnedDirs, realRoot);
    const safeTarget = path.join(safeParent, baseName);
    const openTarget = resolveDirfdOpenPath(parentHandle, baseName);

    const fsConst = fs.constants as unknown as Record<string, number | undefined>;
    const openFlags =
      (fsConst["O_WRONLY"] ?? 1) |
      (fsConst["O_APPEND"] ?? 0) |
      (fsConst["O_CREAT"] ?? 0) |
      (fsConst["O_NOFOLLOW"] ?? 0) |
      (fsConst["O_NONBLOCK"] ?? 0);

    const fh = await fsPromises.open(openTarget, openFlags, opts?.mode ?? 0o600);
    try {
      verifyPinnedDirsIntact(pinnedDirs, realRoot);
      const st = await fh.stat();
      if (!st.isFile()) {
        throw new Error(`Refusing to append to non-regular file (FIFO/special) (${safeTarget})`);
      }
      if (st.nlink !== 1) {
        throw new Error(`Refusing to append to hardlinked file (nlink=${String(st.nlink)}) (${safeTarget})`);
      }
      const pathSt = fs.lstatSync(safeTarget);
      const fdId = statIdentity(st);
      const pathId = statIdentity(pathSt);
      if (
        pathSt.isSymbolicLink() ||
        !pathSt.isFile() ||
        !fdId ||
        !pathId ||
        fdId.dev !== pathId.dev ||
        fdId.ino !== pathId.ino
      ) {
        throw new Error(`ESCAPE_OR_SYMLINK: async append target inode drift (${safeTarget})`);
      }
      const bytes = typeof data === "string" ? Buffer.from(data, "utf8") : data;
      let offset = 0;
      while (offset < bytes.byteLength) {
        const { bytesWritten } = await fh.write(bytes, offset, bytes.byteLength - offset);
        if (bytesWritten <= 0) break;
        offset += bytesWritten;
      }
      if (opts?.fsync) {
        if (fh.sync) {
          await fh.sync();
        } else if (fh.datasync) {
          await fh.datasync();
        }
      }
    } finally {
      await fh.close();
    }
  } finally {
    closePinnedDirs(pinnedDirs);
  }
}

export type BoundedReadResult =
  | { readonly ok: true; readonly bytes: Uint8Array }
  | {
      readonly ok: false;
      readonly code: "ENOENT" | "ESCAPE_OR_SYMLINK" | "NON_REGULAR" | "TOO_LARGE" | "READ_ERROR";
      readonly errnoCode?: string;
      readonly detail: string;
    };

const fsReadSyncSafe = (
  fs as unknown as {
    readSync(
      fd: number,
      buffer: Uint8Array,
      offset: number,
      length: number,
      position: number | null,
    ): number;
  }
).readSync;

export function readBoundedRegularFileWithin(
  trustedRoot: string,
  filePath: string,
  maxBytes: number,
): BoundedReadResult {
  const absRoot = path.resolve(trustedRoot);
  const fsConst = fs.constants as unknown as Record<string, number | undefined>;
  const openNumeric = fs.openSync as unknown as (p: string, flags: number) => number;
  const dirOpenFlags =
    (fsConst["O_RDONLY"] ?? 0) |
    (fsConst["O_DIRECTORY"] ?? 0) |
    (fsConst["O_NOFOLLOW"] ?? 0);

  let rootSt: ReturnType<typeof fs.lstatSync>;
  try {
    rootSt = fs.lstatSync(absRoot);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ENOENT") {
      return { ok: false, code: "ENOENT", errnoCode: code, detail: `trusted root missing (${absRoot})` };
    }
    return {
      ok: false,
      code: "READ_ERROR",
      ...(code ? { errnoCode: code } : {}),
      detail: err instanceof Error ? err.message : String(err),
    };
  }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    return { ok: false, code: "ESCAPE_OR_SYMLINK", detail: `symlink or non-directory trusted root (${absRoot})` };
  }
  const realRoot = fs.realpathSync(absRoot);
  const absTarget = path.resolve(filePath);
  let rel = path.relative(absRoot, absTarget);
  if (rel.startsWith("..") || isAbsPath(rel)) {
    rel = path.relative(realRoot, absTarget);
  }
  if (rel.startsWith("..") || isAbsPath(rel) || rel === "") {
    return { ok: false, code: "ESCAPE_OR_SYMLINK", detail: `path escapes trusted root (${filePath})` };
  }
  const segments = rel.split(path.sep).filter((s) => s.length > 0);
  if (segments.length === 0 || segments.some((s) => s === "." || s === "..")) {
    return { ok: false, code: "ESCAPE_OR_SYMLINK", detail: `unsafe path segment (${filePath})` };
  }

  // R9-07 (A2 #7 / A1 Imp #1): Pin trusted root and every ancestor directory with held
  // O_RDONLY | O_DIRECTORY | O_NOFOLLOW dirfds and record (dev, ino) BEFORE opening the leaf!
  const pinnedDirs: PinnedDirHandle[] = [];
  let fd: number | null = null;
  try {
    const openAndPinDir = (dirPath: string): { readonly ok: true } | { readonly ok: false; readonly result: BoundedReadResult } => {
      let dfd: number;
      try {
        dfd = openNumeric(dirPath, dirOpenFlags);
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === "ENOENT") {
          return { ok: false, result: { ok: false, code: "ENOENT", errnoCode: code, detail: `missing ancestor (${dirPath})` } };
        }
        if (code === "ELOOP" || code === "ENOTDIR") {
          return {
            ok: false,
            result: {
              ok: false,
              code: "ESCAPE_OR_SYMLINK",
              errnoCode: code,
              detail: `symlink or non-directory ancestor (${dirPath})`,
            },
          };
        }
        return {
          ok: false,
          result: {
            ok: false,
            code: "READ_ERROR",
            ...(code ? { errnoCode: code } : {}),
            detail: err instanceof Error ? err.message : String(err),
          },
        };
      }
      try {
        const st = fs.fstatSync(dfd);
        const id = statIdentity(st);
        if (!st.isDirectory() || !id) {
          fs.closeSync(dfd);
          return {
            ok: false,
            result: {
              ok: false,
              code: "ESCAPE_OR_SYMLINK",
              detail: `non-directory ancestor via fstat (${dirPath})`,
            },
          };
        }
        pinnedDirs.push({ dirPath, fd: dfd, identity: id });
        return { ok: true };
      } catch (err) {
        try {
          fs.closeSync(dfd);
        } catch {
          // ignore
        }
        const code = (err as { code?: string }).code;
        return {
          ok: false,
          result: {
            ok: false,
            code: "READ_ERROR",
            ...(code ? { errnoCode: code } : {}),
            detail: err instanceof Error ? err.message : String(err),
          },
        };
      }
    };

    const rootPinned = openAndPinDir(realRoot);
    if (!rootPinned.ok) return rootPinned.result;

    let cursor = realRoot;
    for (let i = 0; i < segments.length - 1; i += 1) {
      const seg = segments[i] ?? "";
      cursor = path.join(cursor, seg);
      const ancPinned = openAndPinDir(cursor);
      if (!ancPinned.ok) return ancPinned.result;
    }

    const leafName = segments[segments.length - 1] ?? "";
    const leafPath = path.join(cursor, leafName);
    const parentHandle = pinnedDirs[pinnedDirs.length - 1];
    const openLeafPath = parentHandle ? resolveDirfdOpenPath(parentHandle, leafName) : leafPath;
    const openFlags =
      (fsConst["O_RDONLY"] ?? 0) |
      (fsConst["O_NOFOLLOW"] ?? 0) |
      (fsConst["O_NONBLOCK"] ?? 0);

    try {
      fd = openNumeric(openLeafPath, openFlags);
    } catch (err) {
      const code = (err as { code?: string }).code;
      // Check if an ancestor was swapped to a symlink right before leaf openSync
      for (const pinned of pinnedDirs) {
        try {
          const curSt = fs.lstatSync(pinned.dirPath);
          const curId = statIdentity(curSt);
          if (
            curSt.isSymbolicLink() ||
            !curSt.isDirectory() ||
            !curId ||
            curId.dev !== pinned.identity.dev ||
            curId.ino !== pinned.identity.ino
          ) {
            return {
              ok: false,
              code: "ESCAPE_OR_SYMLINK",
              detail: `parent directory drift detected during open (${pinned.dirPath})`,
            };
          }
        } catch {
          return {
            ok: false,
            code: "ESCAPE_OR_SYMLINK",
            detail: `parent directory disappeared during open (${pinned.dirPath})`,
          };
        }
      }
      if (code === "ENOENT") {
        return { ok: false, code: "ENOENT", errnoCode: code, detail: `file missing (${leafPath})` };
      }
      if (code === "ELOOP") {
        return { ok: false, code: "ESCAPE_OR_SYMLINK", errnoCode: code, detail: `leaf symlink refused (${leafPath})` };
      }
      if (code === "EISDIR" || code === "ENXIO") {
        return { ok: false, code: "NON_REGULAR", errnoCode: code, detail: `non-regular file refused (${leafPath})` };
      }
      return {
        ok: false,
        code: "READ_ERROR",
        ...(code ? { errnoCode: code } : {}),
        detail: err instanceof Error ? err.message : String(err),
      };
    }

    // Post-open dirfd anchor verification BEFORE reading a single byte:
    // 1. Confirm EVERY pinned ancestor directory still has identical (dev, ino) and is NOT a symlink.
    for (const pinned of pinnedDirs) {
      let curSt: ReturnType<typeof fs.lstatSync>;
      try {
        curSt = fs.lstatSync(pinned.dirPath);
      } catch {
        return {
          ok: false,
          code: "ESCAPE_OR_SYMLINK",
          detail: `parent directory drift detected after open (${pinned.dirPath})`,
        };
      }
      const curId = statIdentity(curSt);
      if (
        curSt.isSymbolicLink() ||
        !curSt.isDirectory() ||
        !curId ||
        curId.dev !== pinned.identity.dev ||
        curId.ino !== pinned.identity.ino
      ) {
        return {
          ok: false,
          code: "ESCAPE_OR_SYMLINK",
          detail: `parent directory replaced during open (${pinned.dirPath})`,
        };
      }
    }

    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, code: "NON_REGULAR", detail: `non-regular file refused via fstat (${leafPath})` };
    }

    // 2. Confirm opened leaf fd's (dev, ino) matches lstatSync(leafPath) inside the verified unswapped parent
    //    (defeats even fleeting ABA parent swaps where parent is swapped out before openSync and restored right after!).
    let postLeafSt: ReturnType<typeof fs.lstatSync>;
    try {
      postLeafSt = fs.lstatSync(leafPath);
    } catch {
      return {
        ok: false,
        code: "ESCAPE_OR_SYMLINK",
        detail: `leaf path disappeared or drifted after open (${leafPath})`,
      };
    }
    const openedId = statIdentity(st);
    const postLeafId = statIdentity(postLeafSt);
    if (
      postLeafSt.isSymbolicLink() ||
      !postLeafSt.isFile() ||
      !openedId ||
      !postLeafId ||
      openedId.dev !== postLeafId.dev ||
      openedId.ino !== postLeafId.ino
    ) {
      return {
        ok: false,
        code: "ESCAPE_OR_SYMLINK",
        detail: `leaf inode drift detected (parent swap TOCTOU) (${leafPath})`,
      };
    }

    // 3. Confirm canonical leaf realpath stays strictly inside realRoot.
    let realLeaf: string;
    try {
      realLeaf = fs.realpathSync(leafPath);
    } catch {
      return {
        ok: false,
        code: "ESCAPE_OR_SYMLINK",
        detail: `leaf realpath verification failed (${leafPath})`,
      };
    }
    const relFinal = path.relative(realRoot, realLeaf);
    if (relFinal.startsWith("..") || isAbsPath(relFinal) || relFinal === "") {
      return {
        ok: false,
        code: "ESCAPE_OR_SYMLINK",
        detail: `leaf realpath escaped trusted root (${leafPath})`,
      };
    }

    if (st.size > maxBytes) {
      return {
        ok: false,
        code: "TOO_LARGE",
        detail: `file exceeds bounded limit (${st.size} > ${maxBytes})`,
      };
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    const chunkBuf = new Uint8Array(Math.min(16384, Math.max(1024, maxBytes + 1)));
    while (true) {
      const n = fsReadSyncSafe(fd, chunkBuf, 0, chunkBuf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        return {
          ok: false,
          code: "TOO_LARGE",
          detail: `file exceeded bounded read limit (> ${maxBytes} bytes)`,
        };
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
    }
    return { ok: true, bytes: Buffer.concat(chunks) };
  } catch (err) {
    const code = (err as { code?: string }).code;
    return {
      ok: false,
      code: "READ_ERROR",
      ...(code ? { errnoCode: code } : {}),
      detail: err instanceof Error ? err.message : String(err),
    };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
    closePinnedDirs(pinnedDirs);
  }
}

/**
 * R8-03 (Auditor 1 #5 / Auditor 2 C3): In-place overwrite of a pre-allocated regular file
 * anchored within trustedRoot. Uses O_WRONLY | O_NOFOLLOW (NO O_CREAT, NO O_TRUNC) so
 * existing allocated disk blocks are reused without requiring new inodes/blocks under ENOSPC.
 * Trailing bytes up to the pre-allocated size are filled with ASCII spaces (valid JSON whitespace).
 */
export function overwritePreallocatedRegularFileWithin(
  trustedRoot: string,
  filePath: string,
  content: string,
): boolean {
  const baseName = path.basename(filePath);
  if (!baseName || baseName === "." || baseName === "..") {
    return false;
  }
  let chain: { readonly realRoot: string; readonly pinnedDirs: PinnedDirHandle[]; readonly dirPath: string };
  try {
    chain = pinDirectoryChainWithin(trustedRoot, path.dirname(filePath), { createMissing: false });
  } catch {
    return false;
  }
  const { realRoot, pinnedDirs, dirPath: safeParent } = chain;
  const parentHandle = pinnedDirs[pinnedDirs.length - 1];
  if (!parentHandle) {
    closePinnedDirs(pinnedDirs);
    return false;
  }

  const payload = Buffer.from(content, "utf8");
  const fsConst = fs.constants as unknown as Record<string, number | undefined>;
  const openNumeric = fs.openSync as unknown as (p: string, flags: number) => number;
  const writeBufferSync = fs.writeSync as unknown as (
    fd: number,
    buf: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ) => number;
  const openFlags =
    (fsConst["O_WRONLY"] ?? 1) |
    (fsConst["O_NOFOLLOW"] ?? 0) |
    (fsConst["O_NONBLOCK"] ?? 0);
  let fd: number | null = null;
  try {
    verifyPinnedDirsIntact(pinnedDirs, realRoot);
    const safeTarget = path.join(safeParent, baseName);
    const relTarget = `./${baseName}`;
    fd = withPinnedParentCwd(pinnedDirs, realRoot, parentHandle, () => openNumeric(relTarget, openFlags));

    // R10-05 (A1 #3 / A2 #5): Verify pinned ancestor dirfds AND leaf inode identity BEFORE writing a single byte!
    verifyPinnedDirsIntact(pinnedDirs, realRoot);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size < payload.byteLength) {
      return false;
    }
    const pathSt = fs.lstatSync(safeTarget);
    const fdId = statIdentity(st);
    const pathId = statIdentity(pathSt);
    if (
      pathSt.isSymbolicLink() ||
      !pathSt.isFile() ||
      !fdId ||
      !pathId ||
      fdId.dev !== pathId.dev ||
      fdId.ino !== pathId.ino
    ) {
      return false;
    }
    const realLeaf = fs.realpathSync(safeTarget);
    const relFinal = path.relative(realRoot, realLeaf);
    if (relFinal.startsWith("..") || isAbsPath(relFinal) || relFinal === "") {
      return false;
    }

    const padded = new Uint8Array(st.size);
    padded.fill(0x20); // ASCII space (valid JSON trailing whitespace)
    padded.set(payload, 0);
    let offset = 0;
    while (offset < padded.byteLength) {
      const n = writeBufferSync(fd, padded, offset, padded.byteLength - offset, offset);
      if (n <= 0) return false;
      offset += n;
    }
    fs.fsyncSync(fd);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
    closePinnedDirs(pinnedDirs);
  }
}

/**
 * R9-06 / R10-05 (A1 #3 / A2 #5): Dirfd-anchored in-place binary overwrite of a pre-allocated regular file.
 * Verifies pinned ancestor dirfds and opened fd inode BEFORE writing a single byte.
 */
export function overwritePreallocatedBinaryFileWithin(
  trustedRoot: string,
  filePath: string,
  payload: Uint8Array,
): boolean {
  const baseName = path.basename(filePath);
  if (!baseName || baseName === "." || baseName === "..") {
    return false;
  }
  let chain: { readonly realRoot: string; readonly pinnedDirs: PinnedDirHandle[]; readonly dirPath: string };
  try {
    chain = pinDirectoryChainWithin(trustedRoot, path.dirname(filePath), { createMissing: false });
  } catch {
    return false;
  }
  const { realRoot, pinnedDirs, dirPath: safeParent } = chain;
  const parentHandle = pinnedDirs[pinnedDirs.length - 1];
  if (!parentHandle) {
    closePinnedDirs(pinnedDirs);
    return false;
  }

  const fsConst = fs.constants as unknown as Record<string, number | undefined>;
  const openNumeric = fs.openSync as unknown as (p: string, flags: number) => number;
  const writeBufferSync = fs.writeSync as unknown as (
    fd: number,
    buf: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ) => number;
  const openFlags =
    (fsConst["O_WRONLY"] ?? 1) |
    (fsConst["O_NOFOLLOW"] ?? 0) |
    (fsConst["O_NONBLOCK"] ?? 0);
  let fd: number | null = null;
  try {
    verifyPinnedDirsIntact(pinnedDirs, realRoot);
    const safeTarget = path.join(safeParent, baseName);
    const relTarget = `./${baseName}`;
    fd = withPinnedParentCwd(pinnedDirs, realRoot, parentHandle, () => openNumeric(relTarget, openFlags));

    // R10-05 (A1 #3 / A2 #5): Verify pinned ancestor dirfds AND leaf inode identity BEFORE writing a single byte!
    verifyPinnedDirsIntact(pinnedDirs, realRoot);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1 || st.size < payload.byteLength) {
      return false;
    }
    const pathSt = fs.lstatSync(safeTarget);
    const fdId = statIdentity(st);
    const pathId = statIdentity(pathSt);
    if (
      pathSt.isSymbolicLink() ||
      !pathSt.isFile() ||
      !fdId ||
      !pathId ||
      fdId.dev !== pathId.dev ||
      fdId.ino !== pathId.ino
    ) {
      return false;
    }
    const realLeaf = fs.realpathSync(safeTarget);
    const relFinal = path.relative(realRoot, realLeaf);
    if (relFinal.startsWith("..") || isAbsPath(relFinal) || relFinal === "") {
      return false;
    }

    let offset = 0;
    while (offset < payload.byteLength) {
      const n = writeBufferSync(fd, payload, offset, payload.byteLength - offset, offset);
      if (n <= 0) return false;
      offset += n;
    }
    fs.fsyncSync(fd);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // ignore close error
      }
    }
    closePinnedDirs(pinnedDirs);
  }
}

const fsFdOps = fs as unknown as {
  fchmodSync(fd: number, mode: number): void;
  rmdirSync(p: string): void;
};

function statNlink(st: unknown): number {
  const n = (st as { nlink?: unknown } | null | undefined)?.nlink;
  return typeof n === "number" ? n : 1;
}

/**
 * R12-03 (A1 C4, A2 #3): Freeze a snapshot tree read-only (0o500 dirs, 0o400/0o500 files) strictly
 * through kernel-pinned dirfds + fchmodSync on verified regular single-link (nlink === 1) FDs.
 * Zero path-based fs.chmodSync calls!
 */
export function safeFreezeReadOnlyTreeWithin(trustedRoot: string, targetDir: string): void {
  const chain = pinDirectoryChainWithin(trustedRoot, targetDir, { createMissing: false });
  const fsConst = fs.constants as unknown as Record<string, number | undefined>;
  const fileOpenFlags =
    (fsConst["O_RDONLY"] ?? 0) |
    (fsConst["O_NOFOLLOW"] ?? 0) |
    (fsConst["O_NONBLOCK"] ?? 0);
  const openNumeric = fs.openSync as unknown as (p: string, flags: number) => number;

  function walkFreeze(pinnedChain: PinnedDirHandle[], curHandle: PinnedDirHandle): void {
    const names = withPinnedParentCwd(pinnedChain, chain.realRoot, curHandle, () => fs.readdirSync("."));
    for (const name of names) {
      const rel = `./${name}`;
      const lst = withPinnedParentCwd(pinnedChain, chain.realRoot, curHandle, () => fs.lstatSync(rel));
      if (lst.isSymbolicLink()) continue;
      if (lst.isDirectory()) {
        const childPath = path.join(curHandle.dirPath, name);
        const childHandle = withPinnedParentCwd(pinnedChain, chain.realRoot, curHandle, () =>
          openPinnedDirHandleAt(rel, childPath),
        );
        try {
          walkFreeze([...pinnedChain, childHandle], childHandle);
        } finally {
          try { fs.closeSync(childHandle.fd); } catch { /* ignore */ }
        }
      } else if (lst.isFile()) {
        const fd = withPinnedParentCwd(pinnedChain, chain.realRoot, curHandle, () =>
          openNumeric(rel, fileOpenFlags),
        );
        try {
          const st = fs.fstatSync(fd);
          if (st.isFile() && st.nlink === 1) {
            fsFdOps.fchmodSync(fd, (st.mode & 0o111) !== 0 ? 0o500 : 0o400);
          }
        } finally {
          try { fs.closeSync(fd); } catch { /* ignore */ }
        }
      }
    }
    // Freeze directory bottom-up via already-pinned dirfd!
    fsFdOps.fchmodSync(curHandle.fd, 0o500);
  }

  try {
    const rootHandle = chain.pinnedDirs[chain.pinnedDirs.length - 1];
    if (rootHandle) {
      walkFreeze(chain.pinnedDirs, rootHandle);
    }
  } finally {
    closePinnedDirs(chain.pinnedDirs);
  }
}

/**
 * R12-03 (A1 C4, A2 #3): Safely make writable (optional) and recursively remove a confined directory tree
 * strictly through kernel-pinned dirfds + relative "./<leaf>" unlink/rmdir.
 * - Uses ONLY fchmodSync on verified open FDs (ZERO path-based fs.chmodSync!).
 * - REFUSES fchmodSync on symlinks and hardlinks (st.nlink !== 1)!
 * - When opts.allowChmod === false (e.g. post-run snapshot verification failed), skips ALL chmod calls!
 */
export function safeChmodAndRemoveTreeWithin(
  trustedRoot: string,
  targetDir: string,
  opts?: { readonly allowChmod?: boolean },
): void {
  const allowChmod = opts?.allowChmod !== false;
  const leaf = path.basename(targetDir);
  if (!leaf || leaf === "." || leaf === "..") {
    throw new Error(`ESCAPE_OR_SYMLINK: unsafe cleanup leaf (${targetDir})`);
  }
  let parentChain: { readonly realRoot: string; readonly pinnedDirs: PinnedDirHandle[]; readonly dirPath: string };
  try {
    parentChain = pinDirectoryChainWithin(trustedRoot, path.dirname(targetDir), { createMissing: false });
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return;
    throw err;
  }
  const parentHandle = parentChain.pinnedDirs[parentChain.pinnedDirs.length - 1];
  if (!parentHandle) {
    closePinnedDirs(parentChain.pinnedDirs);
    return;
  }

  const fsConst = fs.constants as unknown as Record<string, number | undefined>;
  const fileOpenFlags =
    (fsConst["O_RDONLY"] ?? 0) |
    (fsConst["O_NOFOLLOW"] ?? 0) |
    (fsConst["O_NONBLOCK"] ?? 0);
  const openNumeric = fs.openSync as unknown as (p: string, flags: number) => number;

  function cleanDirHandle(pinnedChain: PinnedDirHandle[], dirHandle: PinnedDirHandle): void {
    if (allowChmod) {
      try {
        fsFdOps.fchmodSync(dirHandle.fd, 0o700);
      } catch {
        // ignore fchmod race
      }
    }
    let names: string[];
    try {
      names = withPinnedParentCwd(pinnedChain, parentChain.realRoot, dirHandle, () => fs.readdirSync("."));
    } catch {
      return;
    }
    for (const name of names) {
      const rel = `./${name}`;
      let lst: ReturnType<typeof fs.lstatSync>;
      try {
        lst = withPinnedParentCwd(pinnedChain, parentChain.realRoot, dirHandle, () => fs.lstatSync(rel));
      } catch {
        continue;
      }
      if (lst.isSymbolicLink()) {
        withPinnedParentCwd(pinnedChain, parentChain.realRoot, dirHandle, () => {
          try { fs.unlinkSync(rel); } catch { /* ignore */ }
        });
        continue;
      }
      if (lst.isDirectory()) {
        const childPath = path.join(dirHandle.dirPath, name);
        let childHandle: PinnedDirHandle;
        try {
          childHandle = withPinnedParentCwd(pinnedChain, parentChain.realRoot, dirHandle, () =>
            openPinnedDirHandleAt(rel, childPath),
          );
        } catch {
          continue;
        }
        try {
          cleanDirHandle([...pinnedChain, childHandle], childHandle);
        } finally {
          try { fs.closeSync(childHandle.fd); } catch { /* ignore */ }
        }
        withPinnedParentCwd(pinnedChain, parentChain.realRoot, dirHandle, () => {
          try { fsFdOps.rmdirSync(rel); } catch { /* ignore */ }
        });
        continue;
      }
      if (allowChmod && lst.isFile() && statNlink(lst) === 1) {
        try {
          const fd = withPinnedParentCwd(pinnedChain, parentChain.realRoot, dirHandle, () =>
            openNumeric(rel, fileOpenFlags),
          );
          try {
            const st = fs.fstatSync(fd);
            // Strictly refuse fchmodSync on hardlinks (nlink !== 1) or non-regular files!
            if (st.isFile() && st.nlink === 1) {
              fsFdOps.fchmodSync(fd, 0o600);
            }
          } finally {
            try { fs.closeSync(fd); } catch { /* ignore */ }
          }
        } catch {
          // ignore open/fchmod error
        }
      }
      withPinnedParentCwd(pinnedChain, parentChain.realRoot, dirHandle, () => {
        try { fs.unlinkSync(rel); } catch { /* ignore */ }
      });
    }
  }

  try {
    const relTarget = `./${leaf}`;
    let topLst: ReturnType<typeof fs.lstatSync>;
    try {
      topLst = withPinnedParentCwd(parentChain.pinnedDirs, parentChain.realRoot, parentHandle, () =>
        fs.lstatSync(relTarget),
      );
    } catch (err) {
      if ((err as { code?: string }).code === "ENOENT") return;
      throw err;
    }
    if (topLst.isSymbolicLink()) {
      withPinnedParentCwd(parentChain.pinnedDirs, parentChain.realRoot, parentHandle, () => {
        try { fs.unlinkSync(relTarget); } catch { /* ignore */ }
      });
      return;
    }
    if (!topLst.isDirectory()) {
      if (allowChmod && topLst.isFile() && statNlink(topLst) === 1) {
        try {
          const fd = withPinnedParentCwd(parentChain.pinnedDirs, parentChain.realRoot, parentHandle, () =>
            openNumeric(relTarget, fileOpenFlags),
          );
          try {
            const st = fs.fstatSync(fd);
            if (st.isFile() && st.nlink === 1) {
              fsFdOps.fchmodSync(fd, 0o600);
            }
          } finally {
            try { fs.closeSync(fd); } catch { /* ignore */ }
          }
        } catch {
          // ignore
        }
      }
      withPinnedParentCwd(parentChain.pinnedDirs, parentChain.realRoot, parentHandle, () => {
        try { fs.unlinkSync(relTarget); } catch { /* ignore */ }
      });
      return;
    }

    const targetPath = path.join(parentHandle.dirPath, leaf);
    const topDirHandle = withPinnedParentCwd(parentChain.pinnedDirs, parentChain.realRoot, parentHandle, () =>
      openPinnedDirHandleAt(relTarget, targetPath),
    );
    try {
      cleanDirHandle([...parentChain.pinnedDirs, topDirHandle], topDirHandle);
    } finally {
      try { fs.closeSync(topDirHandle.fd); } catch { /* ignore */ }
    }
    withPinnedParentCwd(parentChain.pinnedDirs, parentChain.realRoot, parentHandle, () => {
      try { fsFdOps.rmdirSync(relTarget); } catch { /* ignore */ }
    });
  } finally {
    closePinnedDirs(parentChain.pinnedDirs);
  }
}
