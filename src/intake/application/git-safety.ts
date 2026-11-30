// Git metadata alias equivalence rule and filesystem safety checks (INV-INT-4, C7-FIX-01, C7-FIX-02).
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
} from "node:fs";
import { platform, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

// Codepoints ignored by Git's core.protectHFS:
// U+200C..U+200F, U+202A..U+202E, U+206A..U+206F, U+FEFF.
const HFS_IGNORABLE_RE = /[\u200C-\u200F\u202A-\u202E\u206A-\u206F\uFEFF]/g;
const TRAILING_DOTS_SPACES_RE = /[. ]+$/;
const NTFS_GIT_SHORTNAME_RE = /^git~\d+$/;

/**
 * Git metadata alias equivalence rule (C7-FIX-01/02):
 * NFC normalize -> strip core.protectHFS ignorable codepoints -> strip trailing dots/spaces -> lowercase.
 * Rejects ".git" and NTFS short names "git~1" (etc.).
 */
export function isGitMetadataAlias(component: string): boolean {
  const normalized = component
    .normalize("NFC")
    .replace(HFS_IGNORABLE_RE, "")
    .replace(TRAILING_DOTS_SPACES_RE, "")
    .toLowerCase();
  return normalized === ".git" || NTFS_GIT_SHORTNAME_RE.test(normalized);
}

/**
 * Ensures no path component from `stopAt` down to `targetPath` (inclusive) is a symlink.
 */
export function assertNoSymlinkInPath(targetPath: string, stopAt?: string): void {
  const absTarget = resolve(targetPath);
  const absStop = stopAt ? resolve(stopAt) : "/";
  const parts: string[] = [];
  let cur = absTarget;
  for (;;) {
    parts.push(cur);
    if (cur === absStop) break;
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  parts.reverse();
  for (const p of parts) {
    try {
      const st = lstatSync(p);
      if (st.isSymbolicLink()) {
        throw new Error(`work directory path contains a symlink: ${p}`);
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes("contains a symlink")) {
        throw err;
      }
      // Component does not exist yet -> safe.
    }
  }
}

const DARWIN_CANONICAL_ROOT_ALIASES: Readonly<Record<string, string>> = {
  "/var": "/private/var",
  "/tmp": "/private/tmp",
  "/etc": "/private/etc",
};

/**
 * Walks EVERY path component from `/` down to `targetPath` via `lstatSync` and rejects any symlink,
 * allowing ONLY canonical macOS top-level OS aliases (`/var -> /private/var`, `/tmp -> /private/tmp`,
 * `/etc -> /private/etc`) verified via `realpathSync` (R5-05 / A2 #2).
 */
export function assertNoUntrustedSymlinkInAncestors(targetPath: string): void {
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

  for (const p of parts) {
    let st: ReturnType<typeof lstatSync>;
    try {
      st = lstatSync(p);
    } catch (err) {
      if ((err as { code?: string }).code === "ENOENT") {
        // Component does not exist yet -> no further components can exist either.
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
      throw new Error(`work directory path contains a symlink: ${p}`);
    }
  }
}

/**
 * Creates every missing component along `targetDir` via a kernel-pinned single-segment walk from `/`
 * (R24-02 / A1 #2 / A2 #4). The process cwd is pinned to each verified directory vnode BEFORE the
 * next single-segment `openSync`/`mkdirSync`, so swapping a writable upper ancestor to a symlink
 * between verification and creation can NEVER redirect `mkdirSync` into a bystander target: the
 * relative `mkdirSync(seg)` lands inside the already-pinned (original) directory, and the subsequent
 * absolute prefix `(dev, ino)` re-verification rejects the swapped path with 0 bystander writes.
 * Only canonical macOS root OS aliases (`/var`, `/tmp`, `/etc`) are canonicalized up front.
 */
export function ensureDirectoryPathSegmentsVerified(targetDir: string, mode = 0o755): void {
  let absTarget = resolve(targetDir);
  if (platform() === "darwin") {
    for (const [alias, real] of Object.entries(DARWIN_CANONICAL_ROOT_ALIASES)) {
      if (absTarget === alias || absTarget.startsWith(`${alias}/`)) {
        let realAlias: string;
        try {
          realAlias = realpathSync(alias);
        } catch {
          throw new Error(`directory path contains untrusted symlink: ${alias}`);
        }
        if (realAlias !== real) {
          throw new Error(`directory path contains untrusted symlink: ${alias}`);
        }
        absTarget = real + absTarget.slice(alias.length);
        break;
      }
    }
  }
  const segments = absTarget.split("/").filter((s) => s.length > 0);
  const procRt = (
    globalThis as { process?: { cwd?: () => string; chdir?: (d: string) => void } }
  ).process;
  const origCwd = procRt?.cwd?.() ?? ".";
  const oDirectory = (constants as unknown as Record<string, number | undefined>)["O_DIRECTORY"] ?? 0;
  const dirFlags = constants.O_RDONLY | oDirectory | (constants.O_NOFOLLOW ?? 0);
  const lstatId = (p: string): { isSymbolicLink(): boolean; isDirectory(): boolean; dev: number; ino: number } =>
    lstatSync(p) as unknown as { isSymbolicLink(): boolean; isDirectory(): boolean; dev: number; ino: number };

  let curFd = openSync("/", dirFlags);
  try {
    procRt?.chdir?.("/");
    const rootFst = fstatSync(curFd);
    const rootDot = lstatId(".");
    if (rootDot.dev !== rootFst.dev || rootDot.ino !== rootFst.ino) {
      throw new Error("directory walk root changed during verification (TOCTOU)");
    }
    let prefix = "";
    for (const seg of segments) {
      const parentPath = prefix === "" ? "/" : prefix;
      const verifyPinnedParent = (): void => {
        const dot = lstatId(".");
        const fst = fstatSync(curFd);
        if (dot.isSymbolicLink() || !dot.isDirectory() || dot.dev !== fst.dev || dot.ino !== fst.ino) {
          throw new Error(`directory path changed during walk (TOCTOU): ${parentPath}`);
        }
        const parentSt = lstatId(parentPath);
        if (
          parentSt.isSymbolicLink() ||
          !parentSt.isDirectory() ||
          parentSt.dev !== fst.dev ||
          parentSt.ino !== fst.ino
        ) {
          throw new Error(`directory path contains untrusted symlink: ${parentPath}`);
        }
      };
      verifyPinnedParent();
      prefix = `${prefix}/${seg}`;
      let nextFd: number;
      try {
        nextFd = openSync(seg, dirFlags);
      } catch (err) {
        if ((err as { code?: string }).code !== "ENOENT") {
          throw err;
        }
        // Re-verify the pinned parent immediately before the single-segment relative mkdir.
        verifyPinnedParent();
        mkdirSync(seg, { mode });
        nextFd = openSync(seg, dirFlags);
      }
      try {
        procRt?.chdir?.(seg);
        const dot = lstatId(".");
        const nfst = fstatSync(nextFd);
        if (dot.isSymbolicLink() || !dot.isDirectory() || dot.dev !== nfst.dev || dot.ino !== nfst.ino) {
          throw new Error(`directory path component is not a directory: ${prefix}`);
        }
        const prefSt = lstatId(prefix);
        if (
          prefSt.isSymbolicLink() ||
          !prefSt.isDirectory() ||
          prefSt.dev !== nfst.dev ||
          prefSt.ino !== nfst.ino
        ) {
          throw new Error(`directory path contains untrusted symlink: ${prefix}`);
        }
      } catch (err) {
        closeSync(nextFd);
        throw err;
      }
      closeSync(curFd);
      curFd = nextFd;
    }
  } finally {
    try {
      procRt?.chdir?.(origCwd);
    } catch {
      // ignore
    }
    try {
      closeSync(curFd);
    } catch {
      // ignore
    }
  }
}

export type SafeReadResult =
  | { readonly ok: true; readonly bytes: Buffer; readonly mode: number }
  | { readonly ok: false; readonly code: "enoent" | "symlink" | "not_regular" | "too_large" | "io" };

/**
 * Opens `absPath` non-blockingly with O_NONBLOCK | O_NOFOLLOW, verifies no intermediate symlink
 * below `anchorDir` (when supplied), verifies regular file + byte cap on the SAME fd via fstatSync,
 * and reads from that fd so symlinks, FIFOs (without writers), sockets, devices, directories, and
 * TOCTOU swaps are rejected without blocking (A1 #6 / A2 C5).
 */
export function readRegularFileNoFollow(absPath: string, maxBytes: number, anchorDir?: string): SafeReadResult {
  if (anchorDir !== undefined) {
    try {
      assertNoSymlinkInPath(absPath, anchorDir);
    } catch {
      return { ok: false, code: "symlink" };
    }
  }
  const flags = constants.O_RDONLY | (constants.O_NONBLOCK ?? 0) | (constants.O_NOFOLLOW ?? 0);
  let fd: number | null = null;
  try {
    fd = openSync(absPath, flags);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ENOENT" || code === "ENOTDIR") return { ok: false, code: "enoent" };
    if (code === "ELOOP" || code === "EMLINK") return { ok: false, code: "symlink" };
    if (code === "ENXIO") return { ok: false, code: "not_regular" };
    try {
      const st = lstatSync(absPath);
      if (st.isSymbolicLink()) return { ok: false, code: "symlink" };
      if (!st.isFile()) return { ok: false, code: "not_regular" };
    } catch {
      // ignore
    }
    return { ok: false, code: "io" };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) {
      return { ok: false, code: "not_regular" };
    }
    if (st.size > maxBytes) {
      return { ok: false, code: "too_large" };
    }
    const bytes = readFileSync(fd);
    if (bytes.length > maxBytes) {
      return { ok: false, code: "too_large" };
    }
    return { ok: true, bytes, mode: st.mode };
  } catch {
    return { ok: false, code: "io" };
  } finally {
    closeSync(fd);
  }
}

/**
 * Recursively scans a source directory BEFORE any copy or git invocation.
 * Rejects symlinked or non-directory roots, symlinks, special files (FIFO/socket/device),
 * and any git-alias path component.
 */
export function scanSourceTreeSafety(rootDir: string, displayPrefix: string): void {
  let rootSt: ReturnType<typeof lstatSync>;
  try {
    rootSt = lstatSync(rootDir);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ENOENT") return;
    throw err;
  }
  if (rootSt.isSymbolicLink()) {
    throw new Error(`symlink not allowed: ${displayPrefix}`);
  }
  if (!rootSt.isDirectory()) {
    throw new Error(`special file not allowed: ${displayPrefix}`);
  }

  const walk = (absDir: string, relPrefix: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(absDir);
    } catch {
      return;
    }
    for (const name of entries) {
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      const display = displayPrefix ? `${displayPrefix}/${rel}` : rel;
      if (isGitMetadataAlias(name)) {
        throw new Error(`git metadata not allowed: ${display}`);
      }
      const abs = join(absDir, name);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        throw new Error(`symlink not allowed: ${display}`);
      }
      if (st.isDirectory()) {
        walk(abs, rel);
      } else if (!st.isFile()) {
        throw new Error(`special file not allowed: ${display}`);
      }
    }
  };
  walk(rootDir, "");
}

/**
 * Post-copy check on the target filesystem BEFORE invoking git:
 * queries `.git` in the copy root and every copied directory so the target OS's
 * own case-folding and Unicode normalization rules catch any platform-specific alias.
 */
export function assertNoTargetFsGitEntry(rootDir: string, displayPrefix: string): void {
  const stack: Array<{ abs: string; rel: string }> = [{ abs: rootDir, rel: "" }];
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const gitProbe = join(cur.abs, ".git");
    let foundGit = false;
    try {
      lstatSync(gitProbe);
      foundGit = true;
    } catch {
      foundGit = false;
    }
    if (foundGit) {
      const loc = cur.rel ? `${displayPrefix}/${cur.rel}/.git` : `${displayPrefix}/.git`;
      throw new Error(`git metadata not allowed: ${loc}`);
    }
    for (const name of readdirSync(cur.abs)) {
      if (isGitMetadataAlias(name)) {
        const loc = cur.rel ? `${displayPrefix}/${cur.rel}/${name}` : `${displayPrefix}/${name}`;
        throw new Error(`git metadata not allowed: ${loc}`);
      }
      const abs = join(cur.abs, name);
      const st = lstatSync(abs);
      if (st.isSymbolicLink()) {
        const loc = cur.rel ? `${displayPrefix}/${cur.rel}/${name}` : `${displayPrefix}/${name}`;
        throw new Error(`symlink not allowed: ${loc}`);
      }
      if (st.isDirectory()) {
        stack.push({ abs, rel: cur.rel ? `${cur.rel}/${name}` : name });
      }
    }
  }
}

/**
 * Removes a directory tree that may contain read-only (0500/0400) directories and files,
 * such as snapshots frozen by C1's snapshotWorkCopy.
 */
export function removeReadOnlyTree(rootDir: string): void {
  if (!existsSync(rootDir)) return;
  const unfreeze = (dir: string): void => {
    try {
      chmodSync(dir, 0o700);
    } catch {
      // Ignore chmod errors.
    }
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const abs = join(dir, name);
      try {
        const st = lstatSync(abs);
        if (st.isDirectory()) {
          unfreeze(abs);
        }
      } catch {
        // Ignore entries disappearing mid-cleanup.
      }
    }
  };
  unfreeze(rootDir);
  rmSync(rootDir, { recursive: true, force: true });
}

function collectForbiddenRootVariants(forbiddenRoots: readonly string[]): string[] {
  const out = new Set<string>();
  for (const raw of forbiddenRoots) {
    if (!raw || raw.trim().length === 0) continue;
    const abs = resolve(raw);
    out.add(abs);
    try {
      out.add(realpathSync(abs));
    } catch {
      // Root may not exist yet; keep resolved form.
    }
  }
  return [...out];
}

function isPathInsideAnyRoot(candidatePath: string, roots: readonly string[]): boolean {
  const variants = new Set<string>([resolve(candidatePath)]);
  try {
    variants.add(realpathSync(candidatePath));
  } catch {
    // Path may not exist; resolved form is still checked.
  }
  for (const v of variants) {
    for (const root of roots) {
      if (v === root || v.startsWith(`${root}/`)) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Strips empty ("") and relative (non-"/"-prefixed) segments as well as any directory inside
 * `forbiddenRoots` from a colon-delimited PATH string so neither direct lookup nor git sub-helpers
 * can ever resolve executables from cwd or untrusted fixture/work trees (R6-03 / A1-C4).
 */
export function sanitizeTrustedPathEnv(pathEnv: string, forbiddenRoots: readonly string[] = []): string {
  const roots = collectForbiddenRootVariants(forbiddenRoots);
  const safeSegments: string[] = [];
  for (const seg of pathEnv.split(":")) {
    if (!seg || !seg.startsWith("/")) continue;
    if (isPathInsideAnyRoot(seg, roots)) continue;
    safeSegments.push(seg);
  }
  return safeSegments.join(":");
}

export interface CanonicalTrustedGitResult {
  readonly gitBin: string;
  readonly trustedGitDir: string;
}

/**
 * Shared canonical system-toolchain `git` resolver across all intake entrypoints (R9-02 / A2 #2 / A1 C1).
 * NEVER searches caller `PATH`. Resolves strictly from `CANONICAL_SYSTEM_GIT_DIRS`
 * (`["/usr/bin", "/bin", "/opt/homebrew/bin", "/usr/local/bin"]`) to a verified regular executable,
 * non-world-writable canonical absolute path excluding `forbiddenRoots`, `tmpdir()`, and `TMPDIR`.
 * An explicit `explicitTestGitBin` override is permitted ONLY when `NODE_ENV === "test"`.
 */
export function resolveCanonicalTrustedGit(
  forbiddenRoots: readonly string[] = [],
  explicitTestGitBin?: string,
): CanonicalTrustedGitResult {
  const proc = readRuntimeProc();
  const runtimeCwd = typeof proc.cwd === "function" ? proc.cwd() : "";
  const strictForbidden = [...forbiddenRoots, runtimeCwd, tmpdir(), proc.env?.["TMPDIR"] ?? ""];
  const trustedGitDir = resolveTrustedSystemGitDir(strictForbidden);

  if (explicitTestGitBin !== undefined) {
    if (proc.env?.["NODE_ENV"] !== "test") {
      throw new Error(`explicit gitBin override is only permitted in NODE_ENV=test: ${explicitTestGitBin}`);
    }
    if (!explicitTestGitBin.startsWith("/")) {
      throw new Error(`untrusted relative git binary path: ${explicitTestGitBin}`);
    }
    const baseRoots = collectForbiddenRootVariants(forbiddenRoots);
    try {
      const st = statSync(explicitTestGitBin);
      if (!st.isFile() || (st.mode & 0o111) === 0 || (st.mode & 0o002) !== 0) {
        throw new Error(`untrusted or non-executable git binary: ${explicitTestGitBin}`);
      }
      const real = realpathSync(explicitTestGitBin);
      const realSt = statSync(real);
      if (!realSt.isFile() || (realSt.mode & 0o111) === 0 || (realSt.mode & 0o002) !== 0) {
        throw new Error(`untrusted or non-executable git binary: ${explicitTestGitBin}`);
      }
      if (isPathInsideAnyRoot(explicitTestGitBin, baseRoots) || isPathInsideAnyRoot(real, baseRoots)) {
        throw new Error(`untrusted or non-executable git binary: ${explicitTestGitBin}`);
      }
      return { gitBin: real, trustedGitDir };
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("untrusted")) throw err;
      throw new Error(`untrusted or non-executable git binary: ${explicitTestGitBin}`);
    }
  }

  return {
    gitBin: join(trustedGitDir, "git"),
    trustedGitDir,
  };
}

/**
 * Resolves `git` to a verified canonical absolute executable path strictly from canonical system
 * toolchain directories (R9-02 / A2 #2 / A1 C1). Caller `pathEnv` is intentionally IGNORED.
 */
export function resolveTrustedGitBinary(
  _ignoredPathEnv: string,
  forbiddenRoots: readonly string[] = [],
  explicitGitBin?: string,
): string {
  const override = explicitGitBin !== undefined && explicitGitBin !== "git" ? explicitGitBin : undefined;
  return resolveCanonicalTrustedGit(forbiddenRoots, override).gitBin;
}

export const CANONICAL_SYSTEM_GIT_DIRS = ["/usr/bin", "/bin", "/opt/homebrew/bin", "/usr/local/bin"] as const;
export const CANONICAL_SYSTEM_TOOLCHAIN_DIRS = CANONICAL_SYSTEM_GIT_DIRS;

export interface TrustedTargetPathResult {
  readonly pathEnv: string;
  readonly dirs: readonly string[];
  readonly verifiedTrustedExecDir: string | null;
  readonly verifiedNodeExecPath: string | null;
}

function readRuntimeProc(): {
  readonly env?: Record<string, string | undefined>;
  readonly execPath?: string;
  readonly cwd?: () => string;
} {
  return (
    (
      globalThis as {
        process?: {
          env?: Record<string, string | undefined>;
          execPath?: string;
          cwd?: () => string;
        };
      }
    ).process ?? {}
  );
}

function verifyTrustedToolchainDir(dir: string, forbidden: readonly string[]): string | null {
  if (typeof dir !== "string" || !dir.startsWith("/")) return null;
  try {
    const dirSt = statSync(dir);
    if (!dirSt.isDirectory() || (dirSt.mode & 0o002) !== 0) return null;
    const realDir = realpathSync(dir);
    const realDirSt = statSync(realDir);
    if (!realDirSt.isDirectory() || (realDirSt.mode & 0o002) !== 0) return null;
    if (isPathInsideAnyRoot(dir, forbidden) || isPathInsideAnyRoot(realDir, forbidden)) return null;
    return realDir;
  } catch {
    return null;
  }
}

/**
 * Builds a constrained, verified trusted toolchain PATH for local-ci target execution (R9-01 / A1 C1 / A2 #1).
 * NEVER reads caller PATH. Combines optional verified startup `trustedExecDir`, the verified canonical
 * directory of `process.execPath` (Node runtime), and verified canonical system toolchain directories,
 * rejecting any directory that is non-absolute, world-writable, or inside `forbiddenRoots`.
 */
export function buildTrustedTargetPathEnv(
  forbiddenRoots: readonly string[] = [],
  options?: { readonly trustedExecDir?: string; readonly nodeExecPath?: string },
): TrustedTargetPathResult {
  const proc = readRuntimeProc();
  const isTestEnv = proc.env?.["NODE_ENV"] === "test";
  const baseForbidden = collectForbiddenRootVariants(forbiddenRoots);
  const strictForbidden = collectForbiddenRootVariants([
    ...forbiddenRoots,
    tmpdir(),
    proc.env?.["TMPDIR"] ?? "",
  ]);

  let verifiedTrustedExecDir: string | null = null;
  if (options?.trustedExecDir !== undefined) {
    const allowedForbidden = isTestEnv ? baseForbidden : strictForbidden;
    const checked = verifyTrustedToolchainDir(options.trustedExecDir, allowedForbidden);
    if (checked === null) {
      throw new Error(`untrusted trustedExecDir: ${options.trustedExecDir}`);
    }
    verifiedTrustedExecDir = checked;
  }

  let verifiedNodeExecPath: string | null = null;
  let verifiedNodeDir: string | null = null;
  const rawNodeExec = options?.nodeExecPath ?? proc.execPath;
  if (typeof rawNodeExec === "string" && rawNodeExec.startsWith("/")) {
    try {
      const st = statSync(rawNodeExec);
      if (st.isFile() && (st.mode & 0o111) !== 0 && (st.mode & 0o002) === 0) {
        const realNode = realpathSync(rawNodeExec);
        const realSt = statSync(realNode);
        if (
          realSt.isFile() &&
          (realSt.mode & 0o111) !== 0 &&
          (realSt.mode & 0o002) === 0 &&
          !isPathInsideAnyRoot(rawNodeExec, strictForbidden) &&
          !isPathInsideAnyRoot(realNode, strictForbidden)
        ) {
          const nodeDir = verifyTrustedToolchainDir(dirname(realNode), strictForbidden);
          if (nodeDir !== null) {
            verifiedNodeExecPath = realNode;
            verifiedNodeDir = nodeDir;
          }
        }
      }
    } catch {
      // Ignore unresolvable node execPath; fall back to canonical system dirs.
    }
  }

  const dirs: string[] = [];
  const pushUnique = (d: string | null) => {
    if (d !== null && !dirs.includes(d)) {
      dirs.push(d);
    }
  };
  pushUnique(verifiedTrustedExecDir);
  pushUnique(verifiedNodeDir);
  for (const sysDir of CANONICAL_SYSTEM_TOOLCHAIN_DIRS) {
    pushUnique(verifyTrustedToolchainDir(sysDir, strictForbidden));
  }

  if (dirs.length === 0) {
    throw new Error("trusted target toolchain PATH unavailable");
  }
  return {
    pathEnv: dirs.join(":"),
    dirs,
    verifiedTrustedExecDir,
    verifiedNodeExecPath,
  };
}

const HOSTILE_WORKCOPY_GIT_ENV_KEYS = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_CONFIG_PARAMETERS",
  "GIT_CONFIG_COUNT",
  "GIT_EXEC_PATH",
  "GIT_TEMPLATE_DIR",
  "GIT_EXTERNAL_DIFF",
  "GIT_SSH_COMMAND",
] as const;

/**
 * Resolves a single verified canonical system directory containing a regular executable,
 * non-world-writable `git` binary strictly from fixed system locations, rejecting any path
 * inside `forbiddenRoots` (repo, fixtures, workcopy, snapshot, caller cwd, TMPDIR) (R8-01 / A1 C1).
 */
export function resolveTrustedSystemGitDir(forbiddenRoots: readonly string[] = []): string {
  const roots = collectForbiddenRootVariants(forbiddenRoots);
  for (const sysDir of CANONICAL_SYSTEM_GIT_DIRS) {
    try {
      const dirSt = statSync(sysDir);
      if (!dirSt.isDirectory() || (dirSt.mode & 0o002) !== 0) continue;
      const realDir = realpathSync(sysDir);
      const realDirSt = statSync(realDir);
      if (!realDirSt.isDirectory() || (realDirSt.mode & 0o002) !== 0) continue;
      if (isPathInsideAnyRoot(sysDir, roots) || isPathInsideAnyRoot(realDir, roots)) continue;

      const candidate = join(sysDir, "git");
      const st = statSync(candidate);
      if (!st.isFile() || (st.mode & 0o111) === 0 || (st.mode & 0o002) !== 0) continue;
      const realGit = realpathSync(candidate);
      const realSt = statSync(realGit);
      if (!realSt.isFile() || (realSt.mode & 0o111) === 0 || (realSt.mode & 0o002) !== 0) continue;
      const realGitDir = dirname(realGit);
      const realGitDirSt = statSync(realGitDir);
      if (!realGitDirSt.isDirectory() || (realGitDirSt.mode & 0o002) !== 0) continue;
      if (
        isPathInsideAnyRoot(candidate, roots) ||
        isPathInsideAnyRoot(realGit, roots) ||
        isPathInsideAnyRoot(realGitDir, roots)
      ) {
        continue;
      }
      return realGitDir;
    } catch {
      continue;
    }
  }
  throw new Error("trusted canonical system git directory not found");
}

/**
 * Temporarily scopes the runtime process environment (`PATH` to the single verified system `git`
 * directory, `TMPDIR` to `safeTmpDir`, and strips hostile `GIT_*` overrides) around C1's
 * `snapshotWorkCopy` / `verifyWorkCopy` calls, restoring every saved variable in `finally` (R8-01 / A1 C1).
 */
export function withTrustedWorkcopyEnv<T>(trustedGitDir: string, safeTmpDir: string, fn: () => T): T {
  const proc = (
    globalThis as {
      process?: { env?: Record<string, string | undefined> };
    }
  ).process;
  const env = proc?.env;
  if (!env) return fn();

  const saved = new Map<string, string | undefined>();
  const keysToManage = ["PATH", "TMPDIR", ...HOSTILE_WORKCOPY_GIT_ENV_KEYS];
  for (const k of keysToManage) {
    saved.set(k, env[k]);
  }
  try {
    env["PATH"] = trustedGitDir;
    env["TMPDIR"] = safeTmpDir;
    for (const k of HOSTILE_WORKCOPY_GIT_ENV_KEYS) {
      delete env[k];
    }
    return fn();
  } finally {
    for (const [k, v] of saved.entries()) {
      if (v === undefined) {
        delete env[k];
      } else {
        env[k] = v;
      }
    }
  }
}
