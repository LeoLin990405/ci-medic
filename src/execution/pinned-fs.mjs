// Shared kernel-pinned dirfd/CWD filesystem primitives for launcher.js and watchdog.mjs (R12-03, A1 C4, A2 #3).
// Mirrors src/execution/adapters/fs/safe-fs.ts without TypeScript compilation so standalone Node supervisor
// scripts never follow swapped parent-directory symlinks or mutate files outside trustedRoot.
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

function isAbsPath(p) {
  return p.startsWith("/") || p.startsWith("\\") || /^[a-zA-Z]:/.test(p);
}

function statIdentity(st) {
  if (st && typeof st.dev === "number" && typeof st.ino === "number") {
    return { dev: st.dev, ino: st.ino };
  }
  return null;
}

function dirOpenFlagsValue() {
  return (
    (fs.constants.O_RDONLY || 0) |
    (fs.constants.O_DIRECTORY || 0) |
    (fs.constants.O_NOFOLLOW || 0)
  );
}

function closePinnedDirs(handles) {
  for (let i = handles.length - 1; i >= 0; i -= 1) {
    try {
      fs.closeSync(handles[i].fd);
    } catch {
      // ignore close error
    }
  }
}

function ensureTrustedRoot(trustedRoot, createMissing = true, mode = 0o700) {
  const absRoot = path.resolve(trustedRoot);
  try {
    const st = fs.lstatSync(absRoot);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`ESCAPE_OR_SYMLINK: refusing symlink or non-directory trusted root (${absRoot})`);
    }
  } catch (err) {
    if (createMissing && err && err.code === "ENOENT") {
      fs.mkdirSync(absRoot, { recursive: true, mode });
    } else {
      throw err;
    }
  }
  return fs.realpathSync(absRoot);
}

function resolveSegmentsWithin(trustedRoot, targetPath, createMissing = true, mode = 0o700) {
  const realRoot = ensureTrustedRoot(trustedRoot, createMissing, mode);
  const absRoot = path.resolve(trustedRoot);
  const absTarget = path.resolve(targetPath);

  let rel = path.relative(absRoot, absTarget);
  if (rel.startsWith("..") || isAbsPath(rel)) {
    rel = path.relative(realRoot, absTarget);
  }
  if (rel.startsWith("..") || isAbsPath(rel)) {
    throw new Error(`ESCAPE_OR_SYMLINK: path escapes trusted root (${targetPath})`);
  }
  const segments = rel === "" ? [] : rel.split(path.sep).filter(Boolean);
  for (const seg of segments) {
    if (seg === "." || seg === "..") {
      throw new Error(`ESCAPE_OR_SYMLINK: unsafe path segment (${targetPath})`);
    }
  }
  return { realRoot, segments };
}

function openPinnedDirHandleAt(openTarget, canonicalDirPath) {
  let dfd;
  try {
    dfd = fs.openSync(openTarget, dirOpenFlagsValue());
  } catch (err) {
    if (err && (err.code === "ELOOP" || err.code === "ENOTDIR")) {
      throw new Error(`ESCAPE_OR_SYMLINK: refusing symlink or non-directory ancestor (${canonicalDirPath}) [${err.code}]`);
    }
    throw err;
  }
  try {
    const st = fs.fstatSync(dfd);
    const id = statIdentity(st);
    if (!st.isDirectory() || !id) {
      throw new Error(`ESCAPE_OR_SYMLINK: refusing non-directory ancestor via fstat (${canonicalDirPath})`);
    }
    return { dirPath: canonicalDirPath, fd: dfd, identity: id };
  } catch (err) {
    try { fs.closeSync(dfd); } catch { /* ignore */ }
    throw err;
  }
}

function verifyPinnedDirsIntact(pinnedDirs, realRoot) {
  for (const pinned of pinnedDirs) {
    let curSt;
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

export function withPinnedParentCwd(pinnedDirs, realRoot, parentHandle, fn) {
  const cwdOpenFlags = (fs.constants.O_RDONLY || 0) | (fs.constants.O_DIRECTORY || 0);
  const origCwdFd = fs.openSync(".", cwdOpenFlags);
  let origCwdId;
  let origCwdPath;
  try {
    const origSt = fs.fstatSync(origCwdFd);
    origCwdId = statIdentity(origSt);
    if (!origSt.isDirectory() || !origCwdId) {
      throw new Error("ESCAPE_OR_SYMLINK: failed to capture original working directory identity");
    }
    const realpathNative = fs.realpathSync.native;
    origCwdPath = typeof realpathNative === "function" ? realpathNative(".") : fs.realpathSync(".");
  } catch (err) {
    try { fs.closeSync(origCwdFd); } catch { /* ignore */ }
    throw err;
  }

  let chdirEntered = false;
  let result;
  let fnErr = null;
  let fnThrew = false;
  let restoreErr = null;
  try {
    verifyPinnedDirsIntact(pinnedDirs, realRoot);
    const chdirTarget =
      process.platform === "linux" && fs.existsSync(`/proc/self/fd/${parentHandle.fd}`)
        ? `/proc/self/fd/${parentHandle.fd}`
        : parentHandle.dirPath;
    process.chdir(chdirTarget);
    chdirEntered = true;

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
          process.chdir(origCwdPath);
        } catch (firstErr) {
          if (process.platform === "linux" && fs.existsSync(`/proc/self/fd/${origCwdFd}`)) {
            process.chdir(`/proc/self/fd/${origCwdFd}`);
          } else {
            throw firstErr;
          }
        }
        const restoredSt = fs.lstatSync(".");
        const restoredId = statIdentity(restoredSt);
        if (!restoredId || restoredId.dev !== origCwdId.dev || restoredId.ino !== origCwdId.ino) {
          restoreErr = new Error("ESCAPE_OR_SYMLINK: failed to verify restored working directory identity");
        }
      } catch (e) {
        restoreErr = e;
      }
    }
    try { fs.closeSync(origCwdFd); } catch { /* ignore */ }
  }
  if (restoreErr) throw restoreErr;
  if (fnThrew) throw fnErr;
  return result;
}

export function pinDirectoryChainWithin(trustedRoot, targetDir, opts) {
  const createMissing = opts && opts.createMissing === true;
  const mode = (opts && opts.mode) || 0o700;
  const { realRoot, segments } = resolveSegmentsWithin(trustedRoot, targetDir, createMissing, mode);
  const pinnedDirs = [];
  try {
    pinnedDirs.push(openPinnedDirHandleAt(realRoot, realRoot));
    let cursor = realRoot;
    for (const seg of segments) {
      const parentHandle = pinnedDirs[pinnedDirs.length - 1];
      cursor = path.join(cursor, seg);
      const nextHandle = withPinnedParentCwd(pinnedDirs, realRoot, parentHandle, () => {
        const relSeg = `./${seg}`;
        try {
          return openPinnedDirHandleAt(relSeg, cursor);
        } catch (err) {
          if (!createMissing || !err || err.code !== "ENOENT") {
            throw err;
          }
          try {
            fs.mkdirSync(relSeg, { mode });
          } catch (mkErr) {
            if (!mkErr || mkErr.code !== "EEXIST") throw mkErr;
          }
          return openPinnedDirHandleAt(relSeg, cursor);
        }
      });
      pinnedDirs.push(nextHandle);
    }
    verifyPinnedDirsIntact(pinnedDirs, realRoot);
    return { realRoot, pinnedDirs, dirPath: cursor };
  } catch (err) {
    closePinnedDirs(pinnedDirs);
    throw err;
  }
}

export function ensurePinnedDirWithin(trustedRoot, targetDir, mode = 0o700) {
  const chain = pinDirectoryChainWithin(trustedRoot, targetDir, { createMissing: true, mode });
  try {
    verifyPinnedDirsIntact(chain.pinnedDirs, chain.realRoot);
    return chain.dirPath;
  } finally {
    closePinnedDirs(chain.pinnedDirs);
  }
}

export function atomicPinnedWriteFile(trustedRoot, filePath, content, mode = 0o600) {
  const leaf = path.basename(filePath);
  if (!leaf || leaf === "." || leaf === "..") {
    throw new Error(`ESCAPE_OR_SYMLINK: unsafe file leaf (${filePath})`);
  }
  const chain = pinDirectoryChainWithin(trustedRoot, path.dirname(filePath), { createMissing: true, mode: 0o700 });
  const parentHandle = chain.pinnedDirs[chain.pinnedDirs.length - 1];
  try {
    withPinnedParentCwd(chain.pinnedDirs, chain.realRoot, parentHandle, () => {
      const relLeaf = `./${leaf}`;
      try {
        const st = fs.lstatSync(relLeaf);
        if (st.isSymbolicLink() || st.isDirectory()) {
          throw new Error(`ESCAPE_OR_SYMLINK: refusing to write symlink or directory (${filePath})`);
        }
      } catch (err) {
        if (!err || err.code !== "ENOENT") throw err;
      }
      const tmpLeaf = `./.tmp-${process.pid}-${randomBytes(8).toString("hex")}`;
      const flags =
        fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_EXCL |
        (fs.constants.O_NOFOLLOW || 0);
      const fd = fs.openSync(tmpLeaf, flags, mode);
      try {
        fs.writeSync(fd, content, 0, "utf8");
        fs.fsyncSync(fd);
      } catch (err) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
        try { fs.unlinkSync(tmpLeaf); } catch { /* ignore */ }
        throw err;
      }
      fs.closeSync(fd);
      try {
        fs.renameSync(tmpLeaf, relLeaf);
      } catch (err) {
        try { fs.unlinkSync(tmpLeaf); } catch { /* ignore */ }
        throw err;
      }
    });
    // R17-02 (A1 C2, A2 C1): Propagate real parent-directory fsync failures (never swallow EIO/ENOSPC!).
    fs.fsyncSync(parentHandle.fd);
  } finally {
    closePinnedDirs(chain.pinnedDirs);
  }
}

export function openPinnedAppendFile(trustedRoot, filePath, mode = 0o600, opts) {
  const leaf = path.basename(filePath);
  if (!leaf || leaf === "." || leaf === "..") {
    throw new Error(`ESCAPE_OR_SYMLINK: unsafe file leaf (${filePath})`);
  }
  const createMissing = !(opts && opts.createMissing === false);
  const chain = pinDirectoryChainWithin(trustedRoot, path.dirname(filePath), { createMissing, mode: 0o700 });
  const parentHandle = chain.pinnedDirs[chain.pinnedDirs.length - 1];
  try {
    return withPinnedParentCwd(chain.pinnedDirs, chain.realRoot, parentHandle, () => {
      const relLeaf = `./${leaf}`;
      const openFlags =
        fs.constants.O_WRONLY |
        fs.constants.O_CREAT |
        fs.constants.O_APPEND |
        (fs.constants.O_NOFOLLOW || 0) |
        (fs.constants.O_NONBLOCK || 0);
      const fd = fs.openSync(relLeaf, openFlags, mode);
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile()) {
          throw new Error(`Refusing non-regular file (FIFO/special) (${filePath})`);
        }
        if (st.nlink !== 1) {
          throw new Error(`Refusing hardlinked file (nlink=${st.nlink}) (${filePath})`);
        }
        return fd;
      } catch (err) {
        try { fs.closeSync(fd); } catch { /* ignore */ }
        throw err;
      }
    });
  } finally {
    closePinnedDirs(chain.pinnedDirs);
  }
}

export function safeAppendPinnedFile(trustedRoot, filePath, line, opts) {
  const fd = openPinnedAppendFile(trustedRoot, filePath, 0o600, opts);
  try {
    fs.writeSync(fd, line, undefined, "utf8");
    if (opts && opts.fsync) {
      fs.fsyncSync(fd);
    }
  } finally {
    fs.closeSync(fd);
  }
}

const DEFAULT_MAX_PINNED_READ_BYTES = 1024 * 1024;

export function readPinnedRegularFile(trustedRoot, filePath, opts) {
  const maxBytes =
    opts && typeof opts.maxBytes === "number" && Number.isFinite(opts.maxBytes) && opts.maxBytes > 0
      ? Math.floor(opts.maxBytes)
      : DEFAULT_MAX_PINNED_READ_BYTES;
  const leaf = path.basename(filePath);
  if (!leaf || leaf === "." || leaf === "..") {
    throw new Error(`ESCAPE_OR_SYMLINK: unsafe file leaf (${filePath})`);
  }
  const chain = pinDirectoryChainWithin(trustedRoot, path.dirname(filePath), { createMissing: false, mode: 0o700 });
  const parentHandle = chain.pinnedDirs[chain.pinnedDirs.length - 1];
  try {
    return withPinnedParentCwd(chain.pinnedDirs, chain.realRoot, parentHandle, () => {
      const relLeaf = `./${leaf}`;
      const openFlags =
        fs.constants.O_RDONLY |
        (fs.constants.O_NOFOLLOW || 0) |
        (fs.constants.O_NONBLOCK || 0);
      const fd = fs.openSync(relLeaf, openFlags);
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.nlink !== 1) {
          throw new Error(`ESCAPE_OR_SYMLINK: refusing non-regular or hardlinked file (${filePath})`);
        }
        if (st.size > maxBytes) {
          throw new Error(`FILE_TOO_LARGE: pinned file exceeds ${maxBytes} bytes (${filePath})`);
        }
        const chunks = [];
        let total = 0;
        const buf = Buffer.allocUnsafe(Math.min(65536, maxBytes + 1));
        for (;;) {
          const n = fs.readSync(fd, buf, 0, buf.length, null);
          if (n <= 0) break;
          total += n;
          if (total > maxBytes) {
            throw new Error(`FILE_TOO_LARGE: pinned file exceeds ${maxBytes} bytes (${filePath})`);
          }
          chunks.push(Buffer.from(buf.subarray(0, n)));
        }
        return Buffer.concat(chunks, total).toString("utf8");
      } finally {
        fs.closeSync(fd);
      }
    });
  } finally {
    closePinnedDirs(chain.pinnedDirs);
  }
}

export function overwritePinnedPreallocatedFile(trustedRoot, filePath, content) {
  const leaf = path.basename(filePath);
  if (!leaf || leaf === "." || leaf === "..") {
    throw new Error(`ESCAPE_OR_SYMLINK: unsafe file leaf (${filePath})`);
  }
  const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
  const chain = pinDirectoryChainWithin(trustedRoot, path.dirname(filePath), { createMissing: false, mode: 0o700 });
  const parentHandle = chain.pinnedDirs[chain.pinnedDirs.length - 1];
  try {
    withPinnedParentCwd(chain.pinnedDirs, chain.realRoot, parentHandle, () => {
      const relLeaf = `./${leaf}`;
      const openFlags =
        fs.constants.O_WRONLY |
        (fs.constants.O_NOFOLLOW || 0) |
        (fs.constants.O_NONBLOCK || 0);
      const fd = fs.openSync(relLeaf, openFlags);
      try {
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.nlink !== 1) {
          throw new Error(`ESCAPE_OR_SYMLINK: refusing non-regular or hardlinked file (${filePath})`);
        }
        if (st.size < bytes.byteLength) {
          throw new Error(`SLOT_TOO_SMALL: preallocated slot (${st.size}) smaller than payload (${bytes.byteLength})`);
        }
        let offset = 0;
        while (offset < bytes.byteLength) {
          const written = fs.writeSync(fd, bytes, offset, bytes.byteLength - offset, offset);
          if (written <= 0) {
            throw new Error(`SHORT_WRITE: failed to overwrite preallocated file (${filePath})`);
          }
          offset += written;
        }
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    });
  } finally {
    closePinnedDirs(chain.pinnedDirs);
  }
}

export function overwritePinnedPreallocatedFileAsync(trustedRoot, filePath, content) {
  const leaf = path.basename(filePath);
  if (!leaf || leaf === "." || leaf === "..") {
    return Promise.reject(new Error(`ESCAPE_OR_SYMLINK: unsafe file leaf (${filePath})`));
  }
  const bytes = typeof content === "string" ? Buffer.from(content, "utf8") : Buffer.from(content);
  let fd = null;
  try {
    const chain = pinDirectoryChainWithin(trustedRoot, path.dirname(filePath), { createMissing: false, mode: 0o700 });
    const parentHandle = chain.pinnedDirs[chain.pinnedDirs.length - 1];
    try {
      fd = withPinnedParentCwd(chain.pinnedDirs, chain.realRoot, parentHandle, () => {
        const relLeaf = `./${leaf}`;
        const openFlags =
          fs.constants.O_WRONLY |
          (fs.constants.O_NOFOLLOW || 0) |
          (fs.constants.O_NONBLOCK || 0);
        const openedFd = fs.openSync(relLeaf, openFlags);
        try {
          const st = fs.fstatSync(openedFd);
          if (!st.isFile() || st.nlink !== 1) {
            throw new Error(`ESCAPE_OR_SYMLINK: refusing non-regular or hardlinked file (${filePath})`);
          }
          if (st.size < bytes.byteLength) {
            throw new Error(`SLOT_TOO_SMALL: preallocated slot (${st.size}) smaller than payload (${bytes.byteLength})`);
          }
          return openedFd;
        } catch (err) {
          try {
            fs.closeSync(openedFd);
          } catch {
            // ignore close error
          }
          throw err;
        }
      });
    } finally {
      closePinnedDirs(chain.pinnedDirs);
    }
  } catch (err) {
    return Promise.reject(err);
  }

  return new Promise((resolve, reject) => {
    let closed = false;
    const closeFd = (done) => {
      if (closed || fd === null) {
        done();
        return;
      }
      closed = true;
      const targetFd = fd;
      fd = null;
      fs.close(targetFd, () => done());
    };
    let offset = 0;
    const writeNext = () => {
      if (offset >= bytes.byteLength) {
        fs.fsync(fd, (fsyncErr) => {
          closeFd(() => {
            if (fsyncErr) reject(fsyncErr);
            else resolve();
          });
        });
        return;
      }
      fs.write(fd, bytes, offset, bytes.byteLength - offset, offset, (writeErr, written) => {
        if (writeErr) {
          closeFd(() => reject(writeErr));
          return;
        }
        if (written <= 0) {
          closeFd(() => reject(new Error(`SHORT_WRITE: failed to overwrite preallocated file (${filePath})`)));
          return;
        }
        offset += written;
        writeNext();
      });
    };
    writeNext();
  });
}

export function unlinkPinnedFile(trustedRoot, filePath) {
  const leaf = path.basename(filePath);
  if (!leaf || leaf === "." || leaf === "..") {
    throw new Error(`ESCAPE_OR_SYMLINK: unsafe file leaf (${filePath})`);
  }
  const chain = pinDirectoryChainWithin(trustedRoot, path.dirname(filePath), { createMissing: false, mode: 0o700 });
  const parentHandle = chain.pinnedDirs[chain.pinnedDirs.length - 1];
  try {
    withPinnedParentCwd(chain.pinnedDirs, chain.realRoot, parentHandle, () => {
      const relLeaf = `./${leaf}`;
      const st = fs.lstatSync(relLeaf);
      if (st.isDirectory()) {
        throw new Error(`ESCAPE_OR_SYMLINK: refusing to unlink directory (${filePath})`);
      }
      fs.unlinkSync(relLeaf);
    });
    // R17-02 (A1 C2, A2 C1): Propagate real parent-directory fsync failures (never swallow EIO/ENOSPC!).
    fs.fsyncSync(parentHandle.fd);
  } finally {
    closePinnedDirs(chain.pinnedDirs);
  }
}
