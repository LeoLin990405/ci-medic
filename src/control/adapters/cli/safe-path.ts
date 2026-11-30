// Shared path confinement, symlink rejection, identifier validation, and atomic 0600 file helpers (R1-C6/C7).
import { spawnSync } from "node:child_process";
import * as nodeFs from "node:fs";
import { createHash, randomBytes } from "node:crypto";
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
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

export const TRAP_ITEM_ID_RE = /^[a-z0-9-]{1,64}$/;

export function isValidTrapItemId(id: string): boolean {
  return TRAP_ITEM_ID_RE.test(id);
}

/** Validate a strict relative path (C1 relpath): non-empty, no leading slash, no backslashes, no NUL, no `.` or `..` segments. */
export function isSafeRelPath(relPath: string): boolean {
  if (relPath.length === 0 || relPath.includes("\0") || relPath.includes("\\")) return false;
  if (relPath.startsWith("/") || relPath.endsWith("/")) return false;
  const segments = relPath.split("/");
  return segments.every((seg) => seg.length > 0 && seg !== "." && seg !== "..");
}

function isInsideReal(rootReal: string, candidateReal: string, allowEqual: boolean): boolean {
  const rel = relative(rootReal, candidateReal);
  if (rel === "") return allowEqual;
  return !rel.startsWith("..") && !rel.startsWith("/");
}

/**
 * Verify that `relPath` stays strictly inside `rootDir` with zero symlinks on any traversed segment.
 * Rejects `..`, leading `/`, symlinks on intermediate directories or final target, and realpath escapes.
 */
export function resolveConfinedPath(
  rootDir: string,
  relPath: string,
  opts: { mustExist?: boolean; allowDir?: boolean } = {},
): { ok: true; absPath: string } | { ok: false; error: string } {
  if (!isSafeRelPath(relPath)) {
    return { ok: false, error: `path outside root or invalid relpath: ${relPath}` };
  }
  const rootAbs = resolve(rootDir);
  if (isSymlinkPath(rootAbs)) {
    return { ok: false, error: `symlink not allowed on root directory: ${rootDir}` };
  }
  if (!existsSync(rootAbs)) {
    return { ok: false, error: `root directory missing: ${rootDir}` };
  }
  const rootReal = realpathSync(rootAbs);
  const segments = relPath.split("/");
  let cursor = rootAbs;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    cursor = join(cursor, seg);
    let st: ReturnType<typeof lstatSync> | null = null;
    try {
      st = lstatSync(cursor);
    } catch {
      st = null;
    }
    if (st === null) {
      if (opts.mustExist) return { ok: false, error: `missing confined path: ${relPath}` };
      // Remaining components do not exist yet; safe because all existing prefixes were verified non-symlink.
      const finalAbs = resolve(rootAbs, relPath);
      if (!isInsideReal(rootAbs, finalAbs, false)) {
        return { ok: false, error: `path outside root: ${relPath}` };
      }
      return { ok: true, absPath: finalAbs };
    }
    if (st.isSymbolicLink()) {
      return { ok: false, error: `symlink not allowed: ${relPath}` };
    }
    if (i < segments.length - 1 && !st.isDirectory()) {
      return { ok: false, error: `non-directory path segment in ${relPath}` };
    }
    if (i === segments.length - 1 && !opts.allowDir && !st.isFile()) {
      return { ok: false, error: `path is not a regular file: ${relPath}` };
    }
  }

  const targetReal = realpathSync(cursor);
  if (!isInsideReal(rootReal, targetReal, false)) {
    return { ok: false, error: `path outside root: ${relPath}` };
  }
  return { ok: true, absPath: cursor };
}

/** Verify every existing directory component under `rootDir/segments...` is a non-symlink directory inside `rootDir`. */
export function assertNoSymlinkSubdir(
  rootDir: string,
  segments: readonly string[],
): { ok: true; absPath: string } | { ok: false; error: string } {
  const rootAbs = resolve(rootDir);
  if (isSymlinkPath(rootAbs)) {
    return { ok: false, error: `symlink not allowed on root directory: ${rootDir}` };
  }
  if (!existsSync(rootAbs)) {
    return { ok: false, error: `root directory missing: ${rootDir}` };
  }
  const rootReal = realpathSync(rootAbs);
  let cursor = rootAbs;
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\") || seg.includes("\0")) {
      return { ok: false, error: `invalid directory segment: ${seg}` };
    }
    cursor = join(cursor, seg);
    let st: ReturnType<typeof lstatSync> | null = null;
    try {
      st = lstatSync(cursor);
    } catch {
      st = null;
    }
    if (st === null) continue;
    if (st.isSymbolicLink()) {
      return { ok: false, error: `symlink not allowed: ${seg}` };
    }
    if (!st.isDirectory()) {
      return { ok: false, error: `not a directory: ${seg}` };
    }
    const realCursor = realpathSync(cursor);
    if (!isInsideReal(rootReal, realCursor, false)) {
      return { ok: false, error: `directory escapes root: ${seg}` };
    }
  }
  return { ok: true, absPath: cursor };
}

/**
 * R9-01/R9-02 (A1 #2 / A2 #2): Open and read a regular file strictly relative to a dirfd-anchored,
 * `(dev, ino)`-verified directory handle (`O_RDONLY | O_NONBLOCK | O_NOFOLLOW`), rejecting POSIX FIFOs,
 * symlinks, devices, directories, oversized files, and post-lock directory replacements without blocking.
 */
export function readRegularFileAnchored(
  dirPath: string,
  fileName: string,
  opts: {
    subSegments?: readonly string[];
    expectedDir?: DirIdentity;
    expectedLeafDir?: DirIdentity;
    maxBytes?: number;
    requireSingleLink?: boolean;
    requireCurrentUser?: boolean;
  } = {},
): { status: "missing" } | { status: "ok"; text: string; bytes: Uint8Array } | { status: "error"; error: string } {
  const anchored = withAnchoredDirHandle(
    dirPath,
    opts.subSegments ?? [],
    {
      ...(opts.expectedDir ? { expectedRootDir: opts.expectedDir } : {}),
      ...(opts.expectedLeafDir ? { expectedLeafDir: opts.expectedLeafDir } : {}),
      createMissing: false,
    },
    ({ rel }) =>
      readRegularFileNonBlocking(rel(fileName), {
        ...(opts.maxBytes !== undefined ? { maxBytes: opts.maxBytes } : {}),
        ...(opts.requireSingleLink !== undefined ? { requireSingleLink: opts.requireSingleLink } : {}),
        ...(opts.requireCurrentUser !== undefined ? { requireCurrentUser: opts.requireCurrentUser } : {}),
      }),
  );
  if (!anchored.ok) {
    if (!opts.expectedDir && !opts.expectedLeafDir && anchored.error.includes("ENOENT")) {
      return { status: "missing" };
    }
    return { status: "error", error: anchored.error };
  }
  return anchored.value;
}

/**
 * R8-01 (A1 #5): Open and read a regular file non-blockingly (`O_RDONLY | O_NONBLOCK | O_NOFOLLOW`),
 * verifying `fstatSync(fd)` is a regular file and bounded by `maxBytes` so a POSIX FIFO, symlink,
 * device, directory, or oversized file NEVER blocks or OOMs metadata/pidfile readers.
 */
export function readRegularFileNonBlocking(
  filePath: string,
  opts: {
    maxBytes?: number;
    requireSingleLink?: boolean;
    requireCurrentUser?: boolean;
  } = {},
): { status: "missing" } | { status: "ok"; text: string; bytes: Uint8Array } | { status: "error"; error: string } {
  const maxBytes = opts.maxBytes ?? 64 * 1024;
  if (isSymlinkPath(filePath)) {
    return { status: "error", error: `symlink not allowed: ${filePath}` };
  }
  const flags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ENOENT") return { status: "missing" };
    if (code === "ELOOP") return { status: "error", error: `symlink not allowed: ${filePath}` };
    return { status: "error", error: `unreadable file (${code ?? "open failed"}): ${filePath}` };
  }
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile()) {
      return { status: "error", error: `not a regular file (FIFO/device/directory rejected): ${filePath}` };
    }
    if (opts.requireSingleLink && st.nlink !== 1n) {
      return { status: "error", error: `unexpected hardlink count nlink=${st.nlink.toString()}: ${filePath}` };
    }
    if (opts.requireCurrentUser) {
      const getUidFn = (process as unknown as { getuid?: () => number }).getuid;
      if (typeof getUidFn === "function" && st.uid !== BigInt(getUidFn())) {
        return { status: "error", error: `file not owned by current user: ${filePath}` };
      }
    }
    if (st.size > BigInt(maxBytes)) {
      return { status: "error", error: `file exceeds byte limit (${String(maxBytes)}): ${filePath}` };
    }
    const chunks: Uint8Array[] = [];
    let total = 0;
    const chunkSize = Math.min(64 * 1024, Math.max(64, maxBytes + 1));
    const buf = new Uint8Array(chunkSize);
    while (true) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        return { status: "error", error: `file exceeded byte limit (${String(maxBytes)}): ${filePath}` };
      }
      chunks.push(buf.slice(0, n));
    }
    const bytes = Buffer.concat(chunks);
    return { status: "ok", text: bytes.toString("utf8"), bytes };
  } catch (err) {
    return { status: "error", error: err instanceof Error ? err.message : `failed reading ${filePath}` };
  } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
  }
}

export const DEFAULT_MAX_HASH_FILE_BYTES = 64 * 1024 * 1024;

/**
 * R11-01 + R12-02 (A1 Imp #2 / A2 Imp #3): Compute SHA-256 of a regular file via verified directory handle
 * (`O_RDONLY | O_NOFOLLOW | O_NONBLOCK`) using constant-memory 64 KiB chunked streaming with an explicit byte ceiling.
 */
export function hashRegularFileAnchored(
  dirPath: string,
  fileName: string,
  opts: {
    expectedDir?: DirIdentity;
    subSegments?: readonly string[];
    maxBytes?: number;
  } = {},
): { status: "missing" } | { status: "ok"; sha256: string; byteLength: number } | { status: "error"; error: string } {
  const effectiveMaxBytes = opts.maxBytes ?? DEFAULT_MAX_HASH_FILE_BYTES;
  const anchored = withAnchoredDirHandle(
    dirPath,
    opts.subSegments ?? [],
    {
      ...(opts.expectedDir ? { expectedRootDir: opts.expectedDir } : {}),
      createMissing: false,
    },
    ({ rel }) => {
      const fileRef = rel(fileName);
      if (isSymlinkPath(fileRef)) {
        return { status: "error" as const, error: `symlink not allowed: ${fileRef}` };
      }
      const flags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0);
      let fd: number;
      try {
        fd = openSync(fileRef, flags);
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === "ENOENT") return { status: "missing" as const };
        if (code === "ELOOP") return { status: "error" as const, error: `symlink not allowed: ${fileRef}` };
        return { status: "error" as const, error: `unreadable file (${code ?? "open failed"}): ${fileRef}` };
      }
      try {
        const st = fstatSync(fd, { bigint: true });
        if (!st.isFile()) {
          return { status: "error" as const, error: `not a regular file (FIFO/device/directory rejected): ${fileRef}` };
        }
        if (st.size > BigInt(effectiveMaxBytes)) {
          return { status: "error" as const, error: `file exceeds byte limit (${String(effectiveMaxBytes)}): ${fileRef}` };
        }
        const hash = createHash("sha256") as unknown as {
          update(input: string | Uint8Array): unknown;
          digest(encoding: "hex"): string;
        };
        const buf = new Uint8Array(64 * 1024);
        let total = 0;
        while (true) {
          const n = readSync(fd, buf, 0, buf.length, null);
          if (n <= 0) break;
          total += n;
          if (total > effectiveMaxBytes) {
            return { status: "error" as const, error: `file exceeded byte limit (${String(effectiveMaxBytes)}): ${fileRef}` };
          }
          hash.update(n === buf.length ? buf : buf.subarray(0, n));
        }
        return { status: "ok" as const, sha256: hash.digest("hex"), byteLength: total };
      } catch (err) {
        return {
          status: "error" as const,
          error: err instanceof Error ? err.message : `failed hashing ${fileRef}`,
        };
      } finally {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
    },
  );
  if (!anchored.ok) {
    if (!opts.expectedDir && anchored.error.includes("ENOENT")) {
      return { status: "missing" };
    }
    return { status: "error", error: anchored.error };
  }
  return anchored.value;
}

/** Verify `targetPath` is anchored at `anchorRoot` with zero symlinks on anchor or any intermediate component. */
export function assertTrustedSubtree(
  anchorRoot: string,
  targetPath: string,
): { ok: true; absPath: string } | { ok: false; error: string } {
  const anchorAbs = resolve(anchorRoot);
  if (isSymlinkPath(anchorAbs)) {
    return { ok: false, error: `symlink not allowed on anchor root: ${anchorRoot}` };
  }
  if (!existsSync(anchorAbs)) {
    return { ok: false, error: `anchor root missing: ${anchorRoot}` };
  }
  const targetAbs = resolve(targetPath);
  if (isSymlinkPath(targetAbs)) {
    return { ok: false, error: `symlink not allowed on target root: ${targetPath}` };
  }
  const rel = relative(anchorAbs, targetAbs).replaceAll("\\", "/");
  if (rel === "") {
    return { ok: true, absPath: anchorAbs };
  }
  if (rel.startsWith("..") || rel.startsWith("/")) {
    return { ok: false, error: `path outside trusted root: ${targetPath}` };
  }
  const segments = rel.split("/").filter((s) => s.length > 0);
  const sub = assertNoSymlinkSubdir(anchorAbs, segments);
  if (!sub.ok) return sub;
  if (existsSync(targetAbs)) {
    const anchorReal = realpathSync(anchorAbs);
    const targetReal = realpathSync(targetAbs);
    if (!isInsideReal(anchorReal, targetReal, true)) {
      return { ok: false, error: `path escapes trusted root: ${targetPath}` };
    }
  }
  return { ok: true, absPath: targetAbs };
}

/** Check whether `targetPath` exists as a symlink (works even for dangling symlinks). */
export function isSymlinkPath(targetPath: string): boolean {
  try {
    return lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Validate that a custom `CIMEDIC_DATA_DIR` (outside default repo `./data`) is private to the current user:
 * - Rejects empty/NUL paths, filesystem root `/`, and any symlink at the target path.
 * - If existing: must be a regular directory, NOT world-writable (`0o002`), and owned by the current OS user.
 * - If not yet created: nearest existing ancestor must not be a symlink and, unless sticky-temp (`0o1000`),
 *   must not be world-writable and must be owned by the current OS user.
 */
export function validatePrivateDataDir(dataDir: string): { ok: true } | { ok: false; error: string } {
  if (!dataDir || dataDir.includes("\0")) {
    return { ok: false, error: "CIMEDIC_DATA_DIR is empty or contains NUL bytes" };
  }
  const absDir = resolve(dataDir);
  if (absDir === "/" || absDir.length === 0) {
    return { ok: false, error: "CIMEDIC_DATA_DIR must not be filesystem root" };
  }
  if (isSymlinkPath(absDir)) {
    return { ok: false, error: `CIMEDIC_DATA_DIR must not be a symlink: ${dataDir}` };
  }
  const getuid = (process as unknown as { getuid?: () => number }).getuid;
  const currentUid = typeof getuid === "function" ? BigInt(getuid()) : null;

  if (existsSync(absDir)) {
    let st: { isDirectory(): boolean; isSymbolicLink(): boolean; mode: bigint; uid: bigint };
    try {
      st = lstatSync(absDir, { bigint: true });
    } catch (err) {
      return {
        ok: false,
        error: `CIMEDIC_DATA_DIR stat failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }
    if (st.isSymbolicLink()) {
      return { ok: false, error: `CIMEDIC_DATA_DIR must not be a symlink: ${dataDir}` };
    }
    if (!st.isDirectory()) {
      return { ok: false, error: `CIMEDIC_DATA_DIR is not a directory: ${dataDir}` };
    }
    if ((st.mode & 0o002n) !== 0n) {
      return { ok: false, error: `CIMEDIC_DATA_DIR must not be world-writable: ${dataDir}` };
    }
    if (currentUid !== null && st.uid !== currentUid) {
      return { ok: false, error: `CIMEDIC_DATA_DIR must be owned by the current OS user: ${dataDir}` };
    }
    return { ok: true };
  }

  let cursor = dirname(absDir);
  while (cursor && cursor !== "/" && !existsSync(cursor)) {
    if (isSymlinkPath(cursor)) {
      return { ok: false, error: `CIMEDIC_DATA_DIR parent must not be a symlink: ${cursor}` };
    }
    const next = dirname(cursor);
    if (next === cursor) break;
    cursor = next;
  }
  if (existsSync(cursor)) {
    const anc = lstatSync(cursor, { bigint: true });
    if (anc.isSymbolicLink() && cursor !== "/var" && cursor !== "/tmp") {
      return { ok: false, error: `CIMEDIC_DATA_DIR ancestor must not be a symlink: ${cursor}` };
    }
    const ancReal = realpathSync(cursor);
    const ancRealSt = lstatSync(ancReal, { bigint: true });
    if (!ancRealSt.isDirectory()) {
      return { ok: false, error: `CIMEDIC_DATA_DIR ancestor is not a directory: ${cursor}` };
    }
    const isSticky = (ancRealSt.mode & 0o1000n) !== 0n;
    if (!isSticky) {
      if ((ancRealSt.mode & 0o002n) !== 0n) {
        return { ok: false, error: `CIMEDIC_DATA_DIR ancestor must not be world-writable: ${cursor}` };
      }
      if (currentUid !== null && ancRealSt.uid !== currentUid) {
        return { ok: false, error: `CIMEDIC_DATA_DIR ancestor must be owned by the current OS user: ${cursor}` };
      }
    }
  }
  return { ok: true };
}

interface DirInodeEntry {
  abs: string;
  dev: bigint;
  ino: bigint;
}

function captureAncestorChain(
  rootAbs: string,
  parentSegments: readonly string[],
): { ok: true; chain: DirInodeEntry[] } | { ok: false; error: string } {
  const rootReal = realpathSync(rootAbs);
  const chain: DirInodeEntry[] = [];
  let cursor = rootAbs;
  const checkOne = (dirPath: string, label: string, allowEqual: boolean): { ok: true; entry: DirInodeEntry } | { ok: false; error: string } => {
    let st: { isDirectory(): boolean; isSymbolicLink(): boolean; dev: bigint; ino: bigint };
    try {
      st = lstatSync(dirPath, { bigint: true });
    } catch (err) {
      return { ok: false, error: `ancestor stat failed (${label}): ${err instanceof Error ? err.message : String(err)}` };
    }
    if (st.isSymbolicLink()) return { ok: false, error: `symlink not allowed: ${label}` };
    if (!st.isDirectory()) return { ok: false, error: `not a directory: ${label}` };
    const real = realpathSync(dirPath);
    if (!isInsideReal(rootReal, real, allowEqual)) {
      return { ok: false, error: `directory escapes root: ${label}` };
    }
    return { ok: true, entry: { abs: dirPath, dev: st.dev, ino: st.ino } };
  };

  const rootCheck = checkOne(cursor, rootAbs, true);
  if (!rootCheck.ok) return rootCheck;
  chain.push(rootCheck.entry);
  for (const seg of parentSegments) {
    cursor = join(cursor, seg);
    const segCheck = checkOne(cursor, seg, false);
    if (!segCheck.ok) return segCheck;
    chain.push(segCheck.entry);
  }
  return { ok: true, chain };
}

function sameAncestorChain(a: readonly DirInodeEntry[], b: readonly DirInodeEntry[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]!.dev !== b[i]!.dev || a[i]!.ino !== b[i]!.ino) return false;
  }
  return true;
}

function fsyncDirectoryStrict(dirPath: string): void {
  const flags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_DIRECTORY ?? 0);
  const fd = openSync(dirPath, flags);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export interface DirIdentity {
  dev: bigint;
  ino: bigint;
}

export interface AnchoredDirContext {
  dirFd: number;
  dev: bigint;
  ino: bigint;
  dirRef: string;
  rel(singleSegmentName: string): string;
}

let cachedProcSelfFdSupported: boolean | null = null;

function supportsProcSelfFd(dirFd: number): boolean {
  if (cachedProcSelfFdSupported !== null) return cachedProcSelfFdSupported;
  try {
    const st = lstatSync(`/proc/self/fd/${String(dirFd)}/.`, { bigint: true });
    cachedProcSelfFdSupported = st.isDirectory();
  } catch {
    cachedProcSelfFdSupported = false;
  }
  return cachedProcSelfFdSupported;
}

function assertSingleSegmentName(seg: string): void {
  if (seg.length === 0 || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\") || seg.includes("\0")) {
    throw new Error(`invalid single path segment: ${seg}`);
  }
}

/** Open a directory with `O_RDONLY | O_DIRECTORY | O_NOFOLLOW` and return its verified kernel `(dev, ino)`. */
export function statVerifiedDirectory(
  dirPath: string,
): { ok: true; dev: bigint; ino: bigint; absPath: string } | { ok: false; error: string } {
  const absPath = resolve(dirPath);
  if (isSymlinkPath(absPath)) {
    return { ok: false, error: `symlink not allowed on directory: ${dirPath}` };
  }
  const openFlags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_DIRECTORY ?? 0);
  let fd: number;
  try {
    fd = openSync(absPath, openFlags);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ELOOP") return { ok: false, error: `symlink not allowed on directory: ${dirPath}` };
    return { ok: false, error: `cannot open directory ${dirPath}: ${err instanceof Error ? err.message : String(err)}` };
  }
  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isDirectory()) {
      return { ok: false, error: `not a directory: ${dirPath}` };
    }
    return { ok: true, dev: st.dev, ino: st.ino, absPath };
  } catch (err) {
    return { ok: false, error: `cannot stat directory ${dirPath}: ${err instanceof Error ? err.message : String(err)}` };
    } finally {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
  }
}

const ANCHORED_LEAF_HELPER = `
"use strict";
const fs = require("node:fs");
const op = process.argv[1];
const dir = process.argv[2];
const dev = process.argv[3];
const ino = process.argv[4];
const payload = JSON.parse(process.argv[5]);
function send(obj) { process.stdout.write(JSON.stringify(obj)); }
try {
  process.chdir(dir);
  const dot = fs.statSync(".", { bigint: true });
  if (!dot.isDirectory() || String(dot.dev) !== dev || String(dot.ino) !== ino) {
    send({ ok: false, error: "directory identity mismatch after chdir" });
  } else if (op === "read") {
    const out = [];
    const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | (fs.constants.O_NONBLOCK || 0);
    for (const item of payload) {
      let fd;
      try {
        fd = fs.openSync("./" + item.name, flags);
      } catch (err) {
        if (err && err.code === "ENOENT") { out.push({ name: item.name, missing: true }); continue; }
        const code = err && err.code ? String(err.code) : "ERR";
        out.push({ name: item.name, error: code + " non-regular leaf " + item.name });
        continue;
      }
      try {
        const st = fs.fstatSync(fd, { bigint: true });
        if (!st.isFile()) { out.push({ name: item.name, error: "non-regular leaf " + item.name }); continue; }
        if (Number(st.size) > item.maxBytes) { out.push({ name: item.name, error: "leaf exceeds byte bound " + item.name }); continue; }
        const buf = Buffer.alloc(Number(st.size));
        let off = 0;
        while (off < buf.length) {
          const n = fs.readSync(fd, buf, off, buf.length - off, off);
          if (n <= 0) break;
          off += n;
        }
        out.push({ name: item.name, missing: false, b64: buf.toString("base64"), dev: String(st.dev), ino: String(st.ino), mode: String(Number(st.mode & 511n)) });
      } finally {
        try { fs.closeSync(fd); } catch (closeErr) { void closeErr; }
      }
    }
    send({ ok: true, files: out });
  } else if (op === "unlink") {
    const out = [];
    for (const item of payload) {
      let st;
      try {
        st = fs.lstatSync("./" + item.name, { bigint: true });
      } catch (err) {
        if (err && err.code === "ENOENT") { out.push({ name: item.name, missing: true }); continue; }
        out.push({ name: item.name, error: err && err.message ? err.message : "lstat failed" });
        continue;
      }
      if (st.isSymbolicLink() || !st.isFile() || String(st.dev) !== item.dev || String(st.ino) !== item.ino) {
        out.push({ name: item.name, error: "refusing to unlink leaf whose identity does not match " + item.name });
        continue;
      }
      fs.unlinkSync("./" + item.name);
      out.push({ name: item.name, missing: false });
    }
    send({ ok: true, files: out });
  } else {
    send({ ok: false, error: "unknown anchored leaf op" });
  }
} catch (err) {
  send({ ok: false, error: err && err.message ? err.message : "anchored leaf helper failed" });
}
`;

function rejectLeafName(name: string): string | null {
  if (name.length === 0 || name === "." || name === ".." || name.includes("/") || name.includes("\\") || name.includes("\0")) {
    return `invalid leaf name: ${name}`;
  }
  return null;
}

function runAnchoredLeafHelper(
  op: "read" | "unlink",
  dirPath: string,
  identity: DirIdentity,
  payload: unknown,
): { ok: true; files: Array<Record<string, unknown>> } | { ok: false; error: string } {
  const nodeBin = (process as unknown as { execPath: string }).execPath;
  const spawned = spawnSync(
    nodeBin,
    ["-e", ANCHORED_LEAF_HELPER, "--", op, dirPath, String(identity.dev), String(identity.ino), JSON.stringify(payload)],
    { encoding: "utf8", timeout: 5_000, maxBuffer: 48 * 1024 * 1024 } as { encoding: "utf8" },
  );
  if (spawned.status !== 0) {
    return { ok: false, error: `anchored leaf helper failed: ${spawned.stderr || String(spawned.status)}` };
  }
  const stdout = spawned.stdout;
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout) as unknown;
  } catch {
    return { ok: false, error: "anchored leaf helper returned non-JSON" };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, error: "anchored leaf helper returned a non-object" };
  }
  const obj = parsed as { ok?: unknown; error?: unknown; files?: unknown };
  if (obj.ok !== true) {
    return { ok: false, error: typeof obj.error === "string" ? obj.error : "anchored leaf helper rejected the directory" };
  }
  if (!Array.isArray(obj.files)) return { ok: false, error: "anchored leaf helper omitted file results" };
  return { ok: true, files: obj.files.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object" && !Array.isArray(row)) };
}

type AnchoredLeafRead =
  | { missing: true }
  | { missing: false; text: string; bytes: Uint8Array; mode: number; dev: bigint; ino: bigint };

function decodeAnchoredReadRow(name: string, row: Record<string, unknown> | undefined): { ok: true; value: AnchoredLeafRead } | { ok: false; error: string } {
  if (!row) return { ok: false, error: `anchored read omitted ${name}` };
  if (row["missing"] === true) return { ok: true, value: { missing: true } };
  if (typeof row["error"] === "string") return { ok: false, error: row["error"] };
  if (typeof row["b64"] !== "string" || typeof row["dev"] !== "string" || typeof row["ino"] !== "string") {
    return { ok: false, error: `anchored read returned an incomplete result for ${name}` };
  }
  const bytes = (Buffer.from as (input: string, encoding: string) => Uint8Array & { toString(encoding: "utf8"): string })(
    row["b64"],
    "base64",
  );
  const modeRaw = typeof row["mode"] === "string" ? Number(row["mode"]) : 0o644;
  const mode = Number.isInteger(modeRaw) && modeRaw >= 0 && modeRaw <= 0o777 ? modeRaw : 0o644;
  return {
    ok: true,
    value: {
      missing: false,
      bytes,
      mode,
      text: bytes.toString("utf8"),
      dev: BigInt(row["dev"]),
      ino: BigInt(row["ino"]),
    },
  };
}

/**
 * Read every named leaf in one helper process. The helper `chdir`s, checks `stat(".")`,
 * and opens each `./name` with `O_NOFOLLOW | O_NONBLOCK`.
 */
export function readLeavesAnchoredInDir(
  dirPath: string,
  identity: DirIdentity,
  leaves: readonly { name: string; maxBytes: number }[],
): { ok: true; byName: Map<string, AnchoredLeafRead> } | { ok: false; error: string } {
  for (const leaf of leaves) {
    const badName = rejectLeafName(leaf.name);
    if (badName) return { ok: false, error: badName };
  }
  const dir = statVerifiedDirectory(dirPath);
  if (!dir.ok) return dir;
  if (dir.dev !== identity.dev || dir.ino !== identity.ino) {
    return { ok: false, error: "directory identity mismatch before anchored read" };
  }
  if (leaves.length === 0) return { ok: true, byName: new Map() };
  const ran = runAnchoredLeafHelper("read", dir.absPath, identity, leaves);
  if (!ran.ok) return ran;
  const byName = new Map<string, AnchoredLeafRead>();
  for (const leaf of leaves) {
    const decoded = decodeAnchoredReadRow(leaf.name, ran.files.find((item) => item["name"] === leaf.name));
    if (!decoded.ok) return decoded;
    byName.set(leaf.name, decoded.value);
  }
  return { ok: true, byName };
}

/**
 * Read one leaf inside a directory whose `(dev, ino)` was captured before this call.
 * The helper `chdir`s, re-checks `stat(".")`, and opens `./name` with `O_NOFOLLOW | O_NONBLOCK`.
 */
export function readLeafAnchoredInDir(
  dirPath: string,
  identity: DirIdentity,
  name: string,
  maxBytes: number,
):
  | { ok: true; missing: true }
  | { ok: true; missing: false; text: string; dev: bigint; ino: bigint }
  | { ok: false; error: string } {
  const read = readLeavesAnchoredInDir(dirPath, identity, [{ name, maxBytes }]);
  if (!read.ok) return read;
  const value = read.byName.get(name);
  if (!value) return { ok: false, error: `anchored read omitted ${name}` };
  if (value.missing) return { ok: true, missing: true };
  return { ok: true, missing: false, text: value.text, dev: value.dev, ino: value.ino };
}

/**
 * Unlink one leaf only when the directory identity and the created file `(dev, ino)` both still match.
 */
export function unlinkLeafAnchoredInDir(
  dirPath: string,
  identity: DirIdentity,
  name: string,
  fileIdentity: DirIdentity,
): { ok: true } | { ok: false; error: string } {
  const badName = rejectLeafName(name);
  if (badName) return { ok: false, error: badName };
  const dir = statVerifiedDirectory(dirPath);
  if (!dir.ok) return { ok: false, error: dir.error };
  if (dir.dev !== identity.dev || dir.ino !== identity.ino) {
    return { ok: false, error: `directory identity mismatch before anchored unlink of ${name}` };
  }
  const ran = runAnchoredLeafHelper("unlink", dir.absPath, identity, [
    { name, dev: String(fileIdentity.dev), ino: String(fileIdentity.ino) },
  ]);
  if (!ran.ok) return ran;
  const row = ran.files.find((item) => item["name"] === name);
  if (!row) return { ok: false, error: `anchored unlink omitted ${name}` };
  if (row["missing"] === true) return { ok: true };
  if (typeof row["error"] === "string") return { ok: false, error: row["error"] };
  return { ok: true };
}

/**
 * R8-03 (A1 #4 / A2 #6): Anchor directory traversal, missing intermediate directory creation (`mkdir`),
 * `(dev, ino)` verification, and child file operations strictly to opened directory file descriptors (`dirfd`).
 * - Verifies `expectedRootDir` on `fstatSync(rootFd)` BEFORE creating ANY child directory or stepping inside.
 * - On Linux, resolves every single-segment child operation via `/proc/self/fd/<dirfd>/<name>` (direct kernel dirfd lookup).
 * - On macOS, pins kernel `u_cdir` vnode step-by-step via relative `./<seg>` verified against `fstatSync(fd)` `(dev, ino)`
 *   so operations NEVER re-resolve ancestor paths and always restore the original `cwd` in `finally`.
 */
export function withAnchoredDirHandle<T>(
  rootDir: string,
  segments: readonly string[],
  opts: {
    expectedRootDir?: DirIdentity;
    expectedLeafDir?: DirIdentity;
    createMissing?: boolean;
    dirMode?: number;
  },
  op: (ctx: AnchoredDirContext) => T,
): { ok: true; value: T; rootIdentity: DirIdentity; leafIdentity: DirIdentity } | { ok: false; error: string } {
  for (const seg of segments) {
    if (seg.length === 0 || seg === "." || seg === ".." || seg.includes("/") || seg.includes("\\") || seg.includes("\0")) {
      return { ok: false, error: `invalid directory segment: ${seg}` };
    }
  }
  const rootAbs = resolve(rootDir);
  if (isSymlinkPath(rootAbs)) {
    return { ok: false, error: `symlink not allowed on root directory: ${rootDir}` };
  }

  const dirFlags = fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_DIRECTORY ?? 0);
  const openedFds: number[] = [];
  let savedCwd: string | null = null;

  const procDir = process as unknown as { cwd(): string; chdir(dir: string): void };
  const closeAll = (): void => {
    if (savedCwd !== null) {
      try {
        procDir.chdir(savedCwd);
      } catch {
        // ignore if original cwd disappeared
      }
      savedCwd = null;
    }
    for (let i = openedFds.length - 1; i >= 0; i -= 1) {
      try {
        closeSync(openedFds[i]!);
      } catch {
        // ignore
      }
    }
    openedFds.length = 0;
  };

  try {
    let rootFd: number;
    try {
      rootFd = openSync(rootAbs, dirFlags);
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "ELOOP") return { ok: false, error: `symlink not allowed on root directory: ${rootDir}` };
      return { ok: false, error: `cannot open root directory ${rootDir}: ${err instanceof Error ? err.message : String(err)}` };
    }
    openedFds.push(rootFd);

    const rootSt = fstatSync(rootFd, { bigint: true });
    if (!rootSt.isDirectory()) {
      return { ok: false, error: `root path is not a directory: ${rootDir}` };
    }
    const rootIdentity: DirIdentity = { dev: rootSt.dev, ino: rootSt.ino };
    if (
      opts.expectedRootDir &&
      (rootIdentity.dev !== opts.expectedRootDir.dev || rootIdentity.ino !== opts.expectedRootDir.ino)
    ) {
      return {
        ok: false,
        error: `bound root directory identity mismatch (dev/ino changed) before traversal: ${rootDir}`,
      };
    }

    const useProcFd = supportsProcSelfFd(rootFd);
    if (!useProcFd) {
      savedCwd = procDir.cwd();
      procDir.chdir(rootAbs);
      const dotSt = lstatSync(".", { bigint: true });
      if (dotSt.isSymbolicLink() || !dotSt.isDirectory() || dotSt.dev !== rootIdentity.dev || dotSt.ino !== rootIdentity.ino) {
        return { ok: false, error: `root directory changed during handle anchor: ${rootDir}` };
      }
    }

    let curFd = rootFd;
    let curIdentity: DirIdentity = rootIdentity;
    const dirMode = opts.dirMode ?? 0o700;

    for (const seg of segments) {
      const childRef = useProcFd ? `/proc/self/fd/${String(curFd)}/${seg}` : `./${seg}`;
      let childFd: number;
      try {
        childFd = openSync(childRef, dirFlags);
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === "ENOENT" && opts.createMissing) {
          try {
            mkdirSync(childRef, { mode: dirMode });
          } catch (mkdirErr) {
            if ((mkdirErr as { code?: string }).code !== "EEXIST") {
              return {
                ok: false,
                error: `mkdir failed for ${seg}: ${mkdirErr instanceof Error ? mkdirErr.message : String(mkdirErr)}`,
              };
            }
          }
          try {
            childFd = openSync(childRef, dirFlags);
          } catch (reopenErr) {
            const rCode = (reopenErr as { code?: string }).code;
            if (rCode === "ELOOP") return { ok: false, error: `symlink not allowed: ${seg}` };
            return {
              ok: false,
              error: `failed opening created directory ${seg}: ${reopenErr instanceof Error ? reopenErr.message : String(reopenErr)}`,
            };
          }
        } else if (code === "ELOOP") {
          return { ok: false, error: `symlink not allowed: ${seg}` };
        } else if (code === "ENOTDIR") {
          return { ok: false, error: `not a directory: ${seg}` };
        } else {
          return {
            ok: false,
            error: `cannot open directory segment ${seg}: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      }
      openedFds.push(childFd);
      const childSt = fstatSync(childFd, { bigint: true });
      if (!childSt.isDirectory()) {
        return { ok: false, error: `not a directory: ${seg}` };
      }
      if (!useProcFd) {
        procDir.chdir(childRef);
        const dotSt = lstatSync(".", { bigint: true });
        const parentSt = lstatSync("..", { bigint: true });
        if (
          dotSt.isSymbolicLink() ||
          !dotSt.isDirectory() ||
          dotSt.dev !== childSt.dev ||
          dotSt.ino !== childSt.ino ||
          parentSt.dev !== curIdentity.dev ||
          parentSt.ino !== curIdentity.ino
        ) {
          return { ok: false, error: `directory segment changed during handle anchor: ${seg}` };
        }
      }
      curFd = childFd;
      curIdentity = { dev: childSt.dev, ino: childSt.ino };
    }

    if (
      opts.expectedLeafDir &&
      (curIdentity.dev !== opts.expectedLeafDir.dev || curIdentity.ino !== opts.expectedLeafDir.ino)
    ) {
      return {
        ok: false,
        error: `bound parent directory identity mismatch (dev/ino changed) before operation`,
      };
    }

    const leafFd = curFd;
    const dirRef = useProcFd ? `/proc/self/fd/${String(leafFd)}` : ".";
    const rel = (singleSegmentName: string): string => {
      assertSingleSegmentName(singleSegmentName);
      return useProcFd ? `/proc/self/fd/${String(leafFd)}/${singleSegmentName}` : `./${singleSegmentName}`;
    };

    const value = op({ dirFd: leafFd, dev: curIdentity.dev, ino: curIdentity.ino, dirRef, rel });
    return { ok: true, value, rootIdentity, leafIdentity: curIdentity };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "anchored directory operation failed" };
  } finally {
    closeAll();
  }
}

/**
 * Atomically write a secret file with mode `0600` via an exclusively created temp file (`O_EXCL | O_NOFOLLOW`, mode `0600`)
 * anchored to the verified parent directory handle (`dirfd`) followed by handle-relative rename and post-rename inode verification.
 */
function writeEntireBuffer(
  fd: number,
  content: string | Uint8Array,
  writeChunk?: (fd: number, buffer: Uint8Array, offset: number) => number,
): void {
  const buf = typeof content === "string" ? Buffer.from(content) : content;
  const writeAt = writeSync as unknown as (fd: number, buffer: Uint8Array, offset: number, length: number) => number;
  let offset = 0;
  while (offset < buf.length) {
    const n = writeChunk ? writeChunk(fd, buf, offset) : writeAt(fd, buf, offset, buf.length - offset);
    if (!Number.isSafeInteger(n) || n <= 0) {
      throw new Error("short write made no progress");
    }
    if (n > buf.length - offset) {
      throw new Error("short write reported more bytes than requested");
    }
    offset += n;
  }
}

export function writeFileAtomic0600(targetPath: string, content: string): void {
  const absTarget = resolve(targetPath);
  const dir = dirname(absTarget);
  const fileName = absTarget.slice(dir.length).replace(/^\/+/, "");
  const res = writeFileAtomicConfined(dir, fileName, content, { mode: 0o600, fsync: true });
  if (!res.ok) {
    throw new Error(res.error);
  }
}

/**
 * Atomically write a text file strictly confined inside `rootDir` using `dirfd`-anchored handle traversal
 * (`withAnchoredDirHandle`): verifies `expectedRootDir` BEFORE creating any intermediate directories,
 * verifies `expectedParentDir` BEFORE creating any temp file, performs `open`/`rename`/`unlink`/post-rename `fstat`
 * strictly relative to the opened parent directory handle, and `fsync`s the verified directory fd directly.
 */
export function writeFileAtomicConfined(
  rootDir: string,
  relPath: string,
  content: string | Uint8Array,
  opts: {
    mode?: number;
    fsync?: boolean;
    fsyncFd?: (fd: number) => void;
    fsyncDir?: (dir: string) => void;
    writeChunk?: (fd: number, buffer: Uint8Array, offset: number) => number;
    expectedRootDir?: { dev: bigint; ino: bigint };
    expectedParentDir?: { dev: bigint; ino: bigint };
    tempPrefix?: string;
    onBeforeRename?: () => void;
    onAfterRename?: () => void;
  } = {},
):
  | { ok: true; absPath: string; writtenIdentity?: { dev: bigint; ino: bigint } }
  | { ok: false; error: string; writtenIdentity?: { dev: bigint; ino: bigint } } {
  if (!isSafeRelPath(relPath)) {
    return { ok: false, error: `path outside root or invalid relpath: ${relPath}` };
  }
  const rootAbs = resolve(rootDir);
  if (isSymlinkPath(rootAbs)) {
    return { ok: false, error: `symlink not allowed on root directory: ${rootDir}` };
  }
  if (!existsSync(rootAbs)) {
    return { ok: false, error: `root directory missing: ${rootDir}` };
  }

  const segments = relPath.split("/");
  const parentSegments = segments.slice(0, -1);
  const fileName = segments[segments.length - 1]!;
  const targetPath = resolve(rootAbs, relPath);
  const dir = dirname(targetPath);
  const mode = opts.mode ?? 0o600;
  const openFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;

  const anchored = withAnchoredDirHandle<
    | { ok: true; absPath: string; writtenIdentity?: { dev: bigint; ino: bigint } }
    | { ok: false; error: string; writtenIdentity?: { dev: bigint; ino: bigint } }
  >(
    rootAbs,
    parentSegments,
    {
      ...(opts.expectedRootDir ? { expectedRootDir: opts.expectedRootDir } : {}),
      ...(opts.expectedParentDir ? { expectedLeafDir: opts.expectedParentDir } : {}),
      createMissing: true,
      dirMode: 0o700,
    },
    (handle) => {
      const targetRel = handle.rel(fileName);
      if (isSymlinkPath(targetRel)) {
        return { ok: false, error: `symlink not allowed: ${relPath}` };
      }

      const chainBefore = captureAncestorChain(rootAbs, parentSegments);
      if (!chainBefore.ok) return chainBefore;
      const leafBefore = chainBefore.chain[chainBefore.chain.length - 1];
      if (!leafBefore || leafBefore.dev !== handle.dev || leafBefore.ino !== handle.ino) {
        return { ok: false, error: `parent directory handle identity mismatch before open: ${relPath}` };
      }

      const prefix = opts.tempPrefix ?? ".tmp-";
      if (
        !/^\.[A-Za-z0-9._-]+$/.test(prefix) ||
        prefix.includes("/") ||
        prefix.includes("\\") ||
        prefix === "." ||
        prefix === ".."
      ) {
        return { ok: false, error: `invalid tempPrefix: ${prefix}` };
      }
      const tmpName = `${prefix}${String(process.pid)}-${randomBytes(8).toString("hex")}`;
      const tmpRel = handle.rel(tmpName);
      let fd: number;
      let tmpDev = 0n;
      let tmpIno = 0n;
      try {
        fd = openSync(tmpRel, openFlags, mode);
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : "open failed" };
      }

      try {
        const fdStat = fstatSync(fd, { bigint: true });
        if (!fdStat.isFile()) {
          throw new Error(`opened temp file is not a regular file: ${relPath}`);
        }
        if ((fdStat.mode & 0o002n) !== 0n) {
          throw new Error(`opened temp file has world-writable mode: ${relPath}`);
        }
        tmpDev = fdStat.dev;
        tmpIno = fdStat.ino;
        const chainAfterOpen = captureAncestorChain(rootAbs, parentSegments);
        if (!chainAfterOpen.ok || !sameAncestorChain(chainBefore.chain, chainAfterOpen.chain)) {
          throw new Error(`parent directory chain changed during open: ${relPath}`);
        }
        writeEntireBuffer(fd, content, opts.writeChunk);
        (nodeFs as unknown as { fchmodSync(fd: number, mode: number): void }).fchmodSync(fd, mode);
        if (opts.fsync || opts.fsyncFd) {
          (opts.fsyncFd ?? fsyncSync)(fd);
        }
      } catch (err) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
        try {
          unlinkSync(tmpRel);
        } catch {
          // ignore
        }
        return { ok: false, error: err instanceof Error ? err.message : "write failed" };
      }
      closeSync(fd);

      try {
        opts.onBeforeRename?.();
        const chainBeforeRename = captureAncestorChain(rootAbs, parentSegments);
        if (!chainBeforeRename.ok) {
          try {
            unlinkSync(tmpRel);
          } catch {
            // ignore
          }
          return chainBeforeRename;
        }
        if (!sameAncestorChain(chainBefore.chain, chainBeforeRename.chain)) {
          try {
            unlinkSync(tmpRel);
          } catch {
            // ignore
          }
          return { ok: false, error: `parent directory chain changed during write: ${relPath}` };
        }
        if (isSymlinkPath(targetRel)) {
          try {
            unlinkSync(tmpRel);
          } catch {
            // ignore
          }
          return { ok: false, error: `symlink not allowed: ${relPath}` };
        }
        renameSync(tmpRel, targetRel);
        opts.onAfterRename?.();

        const chainAfterRename = captureAncestorChain(rootAbs, parentSegments);
        if (!chainAfterRename.ok) return chainAfterRename;
        if (!sameAncestorChain(chainBefore.chain, chainAfterRename.chain)) {
          return { ok: false, error: `parent directory chain changed after rename: ${relPath}` };
        }
        let destFd: number;
        let writtenIdentity: { dev: bigint; ino: bigint } | undefined;
        try {
          destFd = openSync(
            targetRel,
            fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0),
          );
        } catch (err) {
          return {
            ok: false,
            error: `post-rename verification open failed (${relPath}): ${err instanceof Error ? err.message : String(err)}`,
          };
        }
        try {
          const destStat = fstatSync(destFd, { bigint: true });
          if (!destStat.isFile()) {
            return { ok: false, error: `post-rename destination is not a regular file: ${relPath}` };
          }
          if (destStat.dev !== tmpDev || destStat.ino !== tmpIno) {
            return { ok: false, error: `post-rename destination inode mismatch (dev/ino changed): ${relPath}` };
          }
          writtenIdentity = { dev: destStat.dev, ino: destStat.ino };
        } finally {
          try {
            closeSync(destFd);
          } catch {
            // ignore
          }
        }

        if (opts.fsync || opts.fsyncDir) {
          try {
            if (opts.fsyncDir) {
              opts.fsyncDir(dir);
            } else {
              fsyncSync(handle.dirFd);
            }
          } catch (err) {
            return {
              ok: false,
              error: err instanceof Error ? err.message : "directory fsync failed",
              ...(writtenIdentity ? { writtenIdentity } : {}),
            };
          }
        }
        return { ok: true, absPath: targetPath, ...(writtenIdentity ? { writtenIdentity } : {}) };
      } catch (err) {
        try {
          unlinkSync(tmpRel);
        } catch {
          // ignore
        }
        return { ok: false, error: err instanceof Error ? err.message : "rename failed" };
      }
    },
  );

  if (!anchored.ok) return anchored;
  return anchored.value;
}

/**
 * R22-02 / R22-04: Strictly write-once file creation inside a SINGLE `withAnchoredDirHandle` transaction
 * pinned to `expectedRootDir` and `expectedParentDir`. Performs existence check, exclusive creation
 * (`O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW`, or temp + `linkSync` when `atomicViaLink` is true),
 * post-open `fstat`, ancestor-chain checks before create and before/after open-directory `fsync`.
 * NEVER overwrites an existing file regardless of permissions or size.
 */
export function writeFileExclusiveConfined(
  rootDir: string,
  relPath: string,
  content: string,
  opts: {
    mode?: number;
    fsync?: boolean;
    fsyncFd?: (fd: number) => void;
    fsyncDir?: (dir: string) => void;
    writeChunk?: (fd: number, buffer: Uint8Array, offset: number) => number;
    expectedRootDir?: DirIdentity;
    expectedParentDir?: DirIdentity;
    createMissing?: boolean;
    atomicViaLink?: boolean;
    /**
     * R42-03 (A1 #3 + A2 #2): stage the validated temp inside a private `0o700` staging subdirectory
     * (created/pinned by this publisher) at `0o440` BEFORE the final identity+byte verification and the
     * exclusive link, so no slot-writable temp path spans the `linkSync` submission boundary. The
     * caller's requested `mode` is restored on the published inode only AFTER post-link byte verification.
     */
    isolatedStaging?: boolean;
    tempPrefix?: string;
    onBeforeCreate?: () => void;
    /** Runs after the temp file bytes are fsynced and before the write-once link. Throw to abort. */
    onAfterFileFsync?: () => void;
    /** Runs immediately before `linkSync` of the temp file onto the final name. Throw to abort. */
    onBeforeLink?: () => void;
  } = {},
): { ok: true; absPath: string } | { ok: false; error: string; exists?: boolean; resultVisible?: boolean } {
  if (!isSafeRelPath(relPath)) {
    return { ok: false, error: `path outside root or invalid relpath: ${relPath}` };
  }
  const rootAbs = resolve(rootDir);
  if (isSymlinkPath(rootAbs)) {
    return { ok: false, error: `symlink not allowed on root directory: ${rootDir}` };
  }
  if (!existsSync(rootAbs)) {
    return { ok: false, error: `root directory missing: ${rootDir}` };
  }

  const segments = relPath.split("/");
  const parentSegments = segments.slice(0, -1);
  const fileName = segments[segments.length - 1]!;
  const targetPath = resolve(rootAbs, relPath);
  const dir = dirname(targetPath);
  const mode = opts.mode ?? 0o600;
  const openFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;

  const anchored = withAnchoredDirHandle<
    { ok: true; absPath: string } | { ok: false; error: string; exists?: boolean; resultVisible?: boolean }
  >(
    rootAbs,
    parentSegments,
    {
      ...(opts.expectedRootDir ? { expectedRootDir: opts.expectedRootDir } : {}),
      ...(opts.expectedParentDir ? { expectedLeafDir: opts.expectedParentDir } : {}),
      createMissing: opts.createMissing ?? false,
      dirMode: 0o700,
    },
    (handle) => {
      const targetRel = handle.rel(fileName);
      const checkNotExists = ():
        | { ok: true }
        | { ok: false; error: string; exists?: boolean } => {
        try {
          const st = lstatSync(targetRel, { bigint: true });
          if (st.isSymbolicLink()) {
            return { ok: false, error: `symlink not allowed: ${relPath}` };
          }
          return { ok: false, exists: true, error: `${fileName} already exists (write-once)` };
        } catch (err) {
          const code = (err as { code?: string }).code;
          if (code === "ENOENT") return { ok: true };
          return {
            ok: false,
            error: `cannot inspect ${relPath}: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
      };

      const preCheck = checkNotExists();
      if (!preCheck.ok) return preCheck;

      const chainBefore = captureAncestorChain(rootAbs, parentSegments);
      if (!chainBefore.ok) return chainBefore;
      const leafBefore = chainBefore.chain[chainBefore.chain.length - 1];
      if (!leafBefore || leafBefore.dev !== handle.dev || leafBefore.ino !== handle.ino) {
        return { ok: false, error: `parent directory handle identity mismatch before create: ${relPath}` };
      }

      opts.onBeforeCreate?.();
      const chainBeforeCreate = captureAncestorChain(rootAbs, parentSegments);
      if (!chainBeforeCreate.ok || !sameAncestorChain(chainBefore.chain, chainBeforeCreate.chain)) {
        return { ok: false, error: `parent directory chain changed before create: ${relPath}` };
      }

      const verifySameAncestorChain = (phase: string): { ok: true } | { ok: false; error: string } => {
        const current = captureAncestorChain(rootAbs, parentSegments);
        if (!current.ok) return current;
        if (!sameAncestorChain(chainBefore.chain, current.chain)) {
          return { ok: false, error: `parent directory chain changed ${phase}: ${relPath}` };
        }
        return { ok: true };
      };

      let expectedDev = 0n;
      let expectedIno = 0n;

      if (opts.atomicViaLink) {
        const prefix = opts.tempPrefix ?? ".tmp-";
        if (
          !/^\.[A-Za-z0-9._-]+$/.test(prefix) ||
          prefix.includes("/") ||
          prefix.includes("\\") ||
          prefix === "." ||
          prefix === ".."
        ) {
          return { ok: false, error: `invalid tempPrefix: ${prefix}` };
        }
        const tmpName = `${prefix}${String(process.pid)}-${randomBytes(8).toString("hex")}`;
        const tmpRel = handle.rel(tmpName);
        // R41-04 (A2 #3): bind the publish to the EXACT validated bytes, not merely the temp inode/type.
        // The digest + byte length of the already-redacted/schema-validated buffer are fixed here, and the
        // temp fd stays OPEN (O_RDWR) across the link so the pinned inode's actual bytes can be read back
        // and re-hashed immediately before the exclusive link (and re-verified right after it).
        const expectedBytes = Buffer.from(content, "utf8");
        const newSha256 = (): { update(input: string | Uint8Array): unknown; digest(encoding: "hex"): string } =>
          createHash("sha256") as unknown as {
            update(input: string | Uint8Array): unknown;
            digest(encoding: "hex"): string;
          };
        const expectedHash = newSha256();
        expectedHash.update(expectedBytes);
        const expectedDigest = expectedHash.digest("hex");
        const pinnedBytesMatch = (pinnedFd: number): boolean => {
          const cap = expectedBytes.length + 1;
          const hash = newSha256();
          let total = 0;
          while (total < cap) {
            const buf = new Uint8Array(Math.min(64 * 1024, cap - total));
            let n: number;
            try {
              n = readSync(pinnedFd, buf, 0, buf.length, total);
            } catch {
              return false;
            }
            if (n <= 0) break;
            hash.update(buf.subarray(0, n));
            total += n;
          }
          if (total !== expectedBytes.length) return false;
          return hash.digest("hex") === expectedDigest;
        };
        const closePinnedFd = (pinnedFd: number): void => {
          try {
            closeSync(pinnedFd);
          } catch {
            // ignore
          }
        };
        // R42-03 (A1 #3 + A2 #2): with isolated staging, the validated temp is generated, fsynced and
        // byte-verified inside a private 0o700 staging subdirectory pinned by THIS publisher, at 0o440
        // (no write bits) before the final check + link. A slot-dir writer can no longer open the temp
        // for in-place mutation across the submission boundary; any pre-link tamper (including a
        // same-UID owner chmod escalation) fails closed with ZERO result.json visible.
        const isolated = opts.isolatedStaging === true;
        const stageName = isolated
          ? `${prefix}stage-${String(process.pid)}-${randomBytes(8).toString("hex")}`
          : null;
        const stageRel = stageName !== null ? handle.rel(stageName) : null;
        let stageIdentity: DirIdentity | null = null;
        const linkSrc = stageRel !== null ? `${stageRel}/${tmpName}` : tmpRel;
        const removeTempAndStage = (): void => {
          try {
            unlinkSync(linkSrc);
          } catch {
            // ignore
          }
          if (stageRel !== null) {
            try {
              (nodeFs as unknown as { rmdirSync(path: string): void }).rmdirSync(stageRel);
            } catch {
              // ignore
            }
          }
        };
        if (stageRel !== null) {
          try {
            mkdirSync(stageRel, { mode: 0o700 });
          } catch (err) {
            return {
              ok: false,
              error: `failed creating isolated staging dir: ${err instanceof Error ? err.message : "unknown"}`,
            };
          }
          let stageFd: number;
          try {
            stageFd = openSync(
              stageRel,
              fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_DIRECTORY ?? 0),
            );
          } catch (err) {
            try {
              (nodeFs as unknown as { rmdirSync(path: string): void }).rmdirSync(stageRel);
            } catch {
              // ignore
            }
            return {
              ok: false,
              error: `failed opening isolated staging dir: ${err instanceof Error ? err.message : "unknown"}`,
            };
          }
          try {
            (nodeFs as unknown as { fchmodSync(fd: number, mode: number): void }).fchmodSync(stageFd, 0o700);
            const stageSt = fstatSync(stageFd, { bigint: true });
            if (!stageSt.isDirectory() || (stageSt.mode & 0o777n) !== 0o700n) {
              throw new Error(`isolated staging dir is not a private 0o700 directory: ${relPath}`);
            }
            const getUidFn = (process as unknown as { getuid?: () => number }).getuid;
            if (typeof getUidFn === "function" && stageSt.uid !== BigInt(getUidFn())) {
              throw new Error(`isolated staging dir is not owned by current user: ${relPath}`);
            }
            stageIdentity = { dev: stageSt.dev, ino: stageSt.ino };
          } catch (err) {
            try {
              closeSync(stageFd);
            } catch {
              // ignore
            }
            try {
              (nodeFs as unknown as { rmdirSync(path: string): void }).rmdirSync(stageRel);
            } catch {
              // ignore
            }
            return { ok: false, error: err instanceof Error ? err.message : "staging verification failed" };
          }
          try {
            closeSync(stageFd);
          } catch {
            // ignore
          }
        }

        let fd: number;
        if (stageName !== null && stageIdentity !== null) {
          const staged = withAnchoredDirHandle<
            { ok: true; fd: number; dev: bigint; ino: bigint } | { ok: false; error: string }
          >(
            rootAbs,
            [...parentSegments, stageName],
            {
              ...(opts.expectedRootDir ? { expectedRootDir: opts.expectedRootDir } : {}),
              expectedLeafDir: stageIdentity,
              createMissing: false,
            },
            (inner) => {
              const innerTmpRel = inner.rel(tmpName);
              let innerFd: number;
              try {
                const oRdwr = (fsConstants as unknown as { O_RDWR?: number }).O_RDWR ?? 2;
                innerFd = openSync(
                  innerTmpRel,
                  oRdwr | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
                  0o600,
                );
              } catch (err) {
                return { ok: false, error: err instanceof Error ? err.message : "open failed" };
              }
              try {
                const fdStat = fstatSync(innerFd, { bigint: true });
                if (!fdStat.isFile() || fdStat.nlink !== 1n) {
                  throw new Error(`opened temp file is not a regular single-link file: ${relPath}`);
                }
                if ((fdStat.mode & 0o002n) !== 0n) {
                  throw new Error(`opened temp file has world-writable mode: ${relPath}`);
                }
                writeEntireBuffer(innerFd, content, opts.writeChunk);
                // R42-03: lock the staged bytes read-only BEFORE fsync so no writable window spans the
                // commit boundary; the still-open pinned fd keeps reading them back for verification.
                (nodeFs as unknown as { fchmodSync(fd: number, mode: number): void }).fchmodSync(innerFd, 0o440);
                const lockedStat = fstatSync(innerFd, { bigint: true });
                if ((lockedStat.mode & 0o222n) !== 0n) {
                  throw new Error(`staged temp file could not be locked read-only: ${relPath}`);
                }
                if (opts.fsync || opts.fsyncFd) {
                  (opts.fsyncFd ?? fsyncSync)(innerFd);
                }
                opts.onAfterFileFsync?.();
                return { ok: true, fd: innerFd, dev: fdStat.dev, ino: fdStat.ino };
              } catch (err) {
                closePinnedFd(innerFd);
                try {
                  unlinkSync(innerTmpRel);
                } catch {
                  // ignore
                }
                return { ok: false, error: err instanceof Error ? err.message : "write failed" };
              }
            },
          );
          if (!staged.ok) {
            removeTempAndStage();
            return { ok: false, error: staged.error };
          }
          if (!staged.value.ok) {
            removeTempAndStage();
            return { ok: false, error: staged.value.error };
          }
          fd = staged.value.fd;
          expectedDev = staged.value.dev;
          expectedIno = staged.value.ino;
        } else {
          try {
            const oRdwr = (fsConstants as unknown as { O_RDWR?: number }).O_RDWR ?? 2;
            fd = openSync(tmpRel, oRdwr | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW, mode);
          } catch (err) {
            return { ok: false, error: err instanceof Error ? err.message : "open failed" };
          }
          try {
            const fdStat = fstatSync(fd, { bigint: true });
            if (!fdStat.isFile() || fdStat.nlink !== 1n) {
              throw new Error(`opened temp file is not a regular single-link file: ${relPath}`);
            }
            if ((fdStat.mode & 0o002n) !== 0n) {
              throw new Error(`opened temp file has world-writable mode: ${relPath}`);
            }
            expectedDev = fdStat.dev;
            expectedIno = fdStat.ino;
            const afterOpenChain = verifySameAncestorChain("during open");
            if (!afterOpenChain.ok) throw new Error(afterOpenChain.error);
            writeEntireBuffer(fd, content, opts.writeChunk);
            if (opts.fsync || opts.fsyncFd) {
              (opts.fsyncFd ?? fsyncSync)(fd);
            }
            opts.onAfterFileFsync?.();
          } catch (err) {
            closePinnedFd(fd);
            removeTempAndStage();
            return { ok: false, error: err instanceof Error ? err.message : "write failed" };
          }
        }

        const beforeLinkChain = verifySameAncestorChain("before link");
        if (!beforeLinkChain.ok) {
          closePinnedFd(fd);
          removeTempAndStage();
          return beforeLinkChain;
        }
        const preLinkExists = checkNotExists();
        if (!preLinkExists.ok) {
          closePinnedFd(fd);
          removeTempAndStage();
          return preLinkExists;
        }
        try {
          opts.onBeforeLink?.();
          // R42-03: re-verify the staging directory entry's identity and private mode from the pinned
          // parent handle immediately before the link; a swapped/escalated stage can never commit.
          if (stageRel !== null && stageIdentity !== null) {
            const stageNow = lstatSync(stageRel, { bigint: true });
            if (
              stageNow.isSymbolicLink() ||
              !stageNow.isDirectory() ||
              stageNow.dev !== stageIdentity.dev ||
              stageNow.ino !== stageIdentity.ino ||
              (stageNow.mode & 0o777n) !== 0o700n
            ) {
              throw new Error(`isolated staging dir identity changed before link: ${relPath}`);
            }
          }
          // R39-04 (A1 #4 + A2 #3): re-verify the temp file's identity immediately before the exclusive
          // link. If the temp directory entry was swapped in between, the name now points at an impostor
          // inode and must NEVER claim the write-once target.
          const preLinkTemp = lstatSync(linkSrc, { bigint: true });
          if (
            preLinkTemp.isSymbolicLink() ||
            !preLinkTemp.isFile() ||
            preLinkTemp.dev !== expectedDev ||
            preLinkTemp.ino !== expectedIno
          ) {
            throw new Error(`temp file identity changed before link: ${relPath}`);
          }
          // R42-03: the staged temp must STILL be read-only at the commit boundary (a chmod escalation
          // without a byte change is itself a tamper signal).
          if (isolated && (preLinkTemp.mode & 0o222n) !== 0n) {
            throw new Error(`staged temp file became writable before link: ${relPath}`);
          }
          // R41-04: the identity check alone cannot see an IN-PLACE byte mutation on the same inode.
          // Read the pinned fd's actual bytes back and require the exact validated length + sha256.
          if (!pinnedBytesMatch(fd)) {
            throw new Error(`temp file bytes changed after fsync (length/digest mismatch): ${relPath}`);
          }
          linkSync(linkSrc, targetRel);
        } catch (err) {
          closePinnedFd(fd);
          removeTempAndStage();
          const code = (err as { code?: string }).code;
          if (code === "EEXIST") {
            return { ok: false, exists: true, error: `${fileName} already exists (write-once)` };
          }
          return { ok: false, error: err instanceof Error ? err.message : "exclusive link failed" };
        }
        // R41-04: re-verify the published bytes through the still-pinned fd after the link; a mutation
        // in this residual window is reported as result-visible (never silently claimed as verified).
        if (!pinnedBytesMatch(fd)) {
          closePinnedFd(fd);
          removeTempAndStage();
          return { ok: false, resultVisible: true, error: `published bytes changed after link (length/digest mismatch): ${relPath}` };
        }
        if (isolated) {
          // R42-03: restore the caller's requested final mode only AFTER the published bytes verified.
          try {
            (nodeFs as unknown as { fchmodSync(fd: number, mode: number): void }).fchmodSync(fd, mode);
          } catch (err) {
            closePinnedFd(fd);
            removeTempAndStage();
            return {
              ok: false,
              resultVisible: true,
              error: `published result mode restore failed: ${err instanceof Error ? err.message : "unknown"}`,
            };
          }
        }
        closePinnedFd(fd);
        removeTempAndStage();
      } else {
        let fd: number;
        try {
          fd = openSync(targetRel, openFlags, mode);
        } catch (err) {
          const code = (err as { code?: string }).code;
          if (code === "EEXIST") {
            return { ok: false, exists: true, error: `${fileName} already exists (write-once)` };
          }
          if (code === "ELOOP") {
            return { ok: false, error: `symlink not allowed: ${relPath}` };
          }
          return { ok: false, error: err instanceof Error ? err.message : "exclusive open failed" };
        }
        try {
          const fdStat = fstatSync(fd, { bigint: true });
          if (!fdStat.isFile() || fdStat.nlink !== 1n) {
            throw new Error(`opened exclusive file is not a regular single-link file: ${relPath}`);
          }
          if ((fdStat.mode & 0o002n) !== 0n) {
            throw new Error(`opened exclusive file has world-writable mode: ${relPath}`);
          }
          expectedDev = fdStat.dev;
          expectedIno = fdStat.ino;
          const afterOpenChain = verifySameAncestorChain("during open");
          if (!afterOpenChain.ok) throw new Error(afterOpenChain.error);
          writeEntireBuffer(fd, content, opts.writeChunk);
          if (opts.fsync || opts.fsyncFd) {
            (opts.fsyncFd ?? fsyncSync)(fd);
          }
        } catch (err) {
          try {
            closeSync(fd);
          } catch {
            // ignore
          }
          try {
            if (expectedIno !== 0n) {
              const cur = lstatSync(targetRel, { bigint: true });
              if (!cur.isSymbolicLink() && cur.dev === expectedDev && cur.ino === expectedIno) {
                unlinkSync(targetRel);
              }
            }
          } catch {
            // ignore
          }
          return { ok: false, error: err instanceof Error ? err.message : "exclusive write failed" };
        }
        closeSync(fd);
      }

      try {
        const destStat = lstatSync(targetRel, { bigint: true });
        if (destStat.isSymbolicLink() || !destStat.isFile() || destStat.nlink !== 1n) {
          return { ok: false, resultVisible: true, error: `post-create destination is not a regular single-link file: ${relPath}` };
        }
        if (destStat.dev !== expectedDev || destStat.ino !== expectedIno) {
          return { ok: false, resultVisible: true, error: `post-create destination inode mismatch (dev/ino changed): ${relPath}` };
        }
      } catch (err) {
        return {
          ok: false,
          resultVisible: true,
          error: `post-create verification failed (${relPath}): ${err instanceof Error ? err.message : String(err)}`,
        };
      }

      const beforeDirFsyncChain = verifySameAncestorChain("before dir fsync");
      if (!beforeDirFsyncChain.ok) return { ...beforeDirFsyncChain, resultVisible: true };

      if (opts.fsync || opts.fsyncDir) {
        try {
          if (opts.fsyncDir) {
            opts.fsyncDir(dir);
          } else {
            fsyncSync(handle.dirFd);
          }
        } catch (err) {
          return {
            ok: false,
            resultVisible: true,
            error: err instanceof Error ? err.message : "directory fsync failed",
          };
        }
      }

      const afterDirFsyncChain = verifySameAncestorChain("after dir fsync");
      if (!afterDirFsyncChain.ok) return { ...afterDirFsyncChain, resultVisible: true };

      return { ok: true, absPath: targetPath };
    },
  );

  if (!anchored.ok) return anchored;
  return anchored.value;
}
