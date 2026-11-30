// Shared fixture patch applier (R51, C7-FIX-01, C6-MOCK-01).
// Operates on a plain directory WITHOUT `.git`, creating a temporary GIT_DIR outside `dir`.
// Unconditionally verifies the work directory matches the trusted base_tree and confines every patch path
// to regular non-symlink `fixtures/<fixture>/scenarios/<scenario>/step-<k>.diff` files.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { platform, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ulid } from "ulid";
import {
  assertNoUntrustedSymlinkInAncestors,
  isGitMetadataAlias,
  readRegularFileNoFollow,
  resolveCanonicalTrustedGit,
  scanSourceTreeSafety,
} from "./git-safety.js";
import { copyRegularTree } from "./reset-fixture.js";
import { validateTrustedLockDocument } from "./trusted-lock-schema.js";

export interface AppliedPatchStep {
  readonly step: number;
  readonly diff: string;
  readonly tree: string;
}

export interface ApplyFixturePatchesOptions {
  readonly repoRoot?: string;
  readonly fixturesRoot?: string;
  readonly patchBaseDir?: string;
  readonly gitBin?: string;
  readonly pathEnv?: string;
  readonly maxFileBytes?: number;
  readonly maxTotalBytes?: number;
  readonly beforePublishSwapHook?: (stagePublishDir: string, targetDir: string) => void;
  readonly renameFn?: (oldPath: string, newPath: string) => void;
  readonly rollbackRenameFn?: (oldPath: string, newPath: string) => void;
  readonly rmBackupFn?: (backupDir: string) => void;
  readonly unlinkJournalFn?: (journalPath: string) => void;
  readonly rmAbandonedNewTreeFn?: (failedPath: string, defaultRm: () => void) => void;
  readonly writeCommittedJournalFn?: (
    txDir: string,
    journalPath: string,
    payload: Record<string, unknown>,
    defaultWrite: () => void,
  ) => void;
  readonly fsyncFileFn?: (fd: number, filePath: string) => void;
  readonly fsyncDirFn?: (dirPath: string) => void;
  readonly lockTimeoutMs?: number;
  /** R23-06: test-only observer fired on every TRUSTED.lock load (expect exactly one per public apply). */
  readonly trustedLockLoadObserver?: () => void;
}

interface InternalStaticLockApplyPatchesOptions extends ApplyFixturePatchesOptions {
  readonly expectedBaseTree: string;
}

const DEFAULT_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const STEP_NUM_RE = /^step-([1-9][0-9]*)\.diff$/;
const SCENARIO_PATCH_REL_RE = /^([a-z0-9-]{1,64})\/scenarios\/([a-z0-9-]{1,64})\/step-([1-9][0-9]*)\.diff$/;
const FIXTURE_REL_PATCH_RE = /^scenarios\/([a-z0-9-]{1,64})\/step-([1-9][0-9]*)\.diff$/;
const MAX_LOCK_BYTES = 4 * 1024 * 1024;

function stepNumberOf(diffPath: string): number {
  const m = STEP_NUM_RE.exec(basename(diffPath));
  if (!m) {
    throw new Error(`invalid patch filename (expected step-<k>.diff): ${diffPath}`);
  }
  return Number(m[1]);
}

function hasSymlinkSegment(baseDir: string, relPosix: string): boolean {
  let cur = baseDir;
  for (const seg of relPosix.split("/")) {
    if (!seg || seg === "." || seg === "..") return true;
    cur = join(cur, seg);
    const st = lstatSync(cur);
    if (st.isSymbolicLink()) return true;
  }
  return false;
}

function resolveAndValidatePatches(
  patchPaths: readonly string[],
  fixturesRoot: string,
  patchBaseDir: string | undefined,
  repoRoot: string,
): {
  readonly fixtureName: string;
  readonly scenarioId: string;
  readonly ordered: ReadonlyArray<{ readonly orig: string; readonly abs: string; readonly step: number }>;
} {
  if (patchPaths.length === 0) {
    throw new Error("invalid patch list: at least one patch is required");
  }
  if (!existsSync(fixturesRoot)) {
    throw new Error(`untrusted fixtures root: ${fixturesRoot}`);
  }
  const canonicalFixtures = realpathSync(fixturesRoot);

  let fixtureName: string | null = null;
  let scenarioId: string | null = null;
  const resolvedList: Array<{ orig: string; abs: string; step: number }> = [];

  for (const diffRel of patchPaths) {
    const step = stepNumberOf(diffRel);
    const diffAbs = patchBaseDir ? resolve(patchBaseDir, diffRel) : resolve(repoRoot, diffRel);
    let st: { isFile(): boolean; isSymbolicLink(): boolean };
    try {
      st = lstatSync(diffAbs);
    } catch {
      throw new Error(`invalid patch path (not found): ${diffRel}`);
    }
    if (st.isSymbolicLink()) {
      throw new Error(`symlink patch not allowed: ${diffRel}`);
    }
    if (!st.isFile()) {
      throw new Error(`invalid patch path (not a regular file): ${diffRel}`);
    }
    const realDiff = realpathSync(diffAbs);
    const relFromFixtures = relative(canonicalFixtures, realDiff).replaceAll("\\", "/");
    if (relFromFixtures.startsWith("..") || relFromFixtures.startsWith("/")) {
      throw new Error(`untrusted patch outside fixtures root: ${diffRel}`);
    }
    if (hasSymlinkSegment(canonicalFixtures, relFromFixtures)) {
      throw new Error(`symlink component in patch path not allowed: ${diffRel}`);
    }
    const match = SCENARIO_PATCH_REL_RE.exec(relFromFixtures);
    if (!match) {
      throw new Error(`invalid patch location (must be fixtures/<fixture>/scenarios/<scenario>/step-<k>.diff): ${diffRel}`);
    }
    const fx = match[1]!;
    const sc = match[2]!;
    if (fixtureName === null) {
      fixtureName = fx;
      scenarioId = sc;
    } else if (fixtureName !== fx || scenarioId !== sc) {
      throw new Error(`invalid patch list: mixed scenarios (${fixtureName}/${scenarioId} vs ${fx}/${sc})`);
    }
    resolvedList.push({ orig: diffRel, abs: realDiff, step });
  }

  resolvedList.sort((a, b) => a.step - b.step);
  return { fixtureName: fixtureName!, scenarioId: scenarioId!, ordered: resolvedList };
}

interface ParsedTrustedLock {
  entries?: Array<{
    name?: string;
    scenarios?: Array<{ id?: string; base_tree?: string; trusted_trees?: string[] }>;
  }>;
}

function loadTrustedLock(canonicalFixtures: string, onLoad?: () => void): ParsedTrustedLock {
  onLoad?.();
  const lockPath = join(canonicalFixtures, "TRUSTED.lock");
  const lockRead = readRegularFileNoFollow(lockPath, MAX_LOCK_BYTES, canonicalFixtures);
  if (!lockRead.ok) {
    if (lockRead.code === "enoent") {
      throw new Error(`tree_mismatch: missing TRUSTED.lock at ${lockPath}`);
    }
    throw new Error("tree_mismatch: TRUSTED.lock must be a regular non-symlink file");
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(lockRead.bytes.toString("utf8")) as unknown;
  } catch {
    throw new Error("tree_mismatch: invalid TRUSTED.lock JSON");
  }
  // R7-05 (A1 C6 / A2 #5): enforce strict C1 expected_trees validation by default (allowHeldEmptyExpected: false).
  const check = validateTrustedLockDocument(parsed);
  if (!check.ok) {
    throw new Error(`tree_mismatch: TRUSTED.lock failed C1 schema validation (${check.errors.join("; ")})`);
  }
  return parsed as ParsedTrustedLock;
}

function lookupTrustedBaseTreeFromLock(parsed: ParsedTrustedLock, fixtureName: string, scenarioId: string): string {
  const baseTree = parsed.entries
    ?.find((f) => f.name === fixtureName)
    ?.scenarios?.find((s) => s.id === scenarioId)?.base_tree;
  if (typeof baseTree !== "string" || !/^[0-9a-f]{40}$/.test(baseTree)) {
    throw new Error(`tree_mismatch: missing trusted base_tree for ${fixtureName}/${scenarioId}`);
  }
  return baseTree;
}

// R22-01 (A1 #2): per-step published trees MUST match the issued trusted_trees sequence exactly.
function lookupTrustedStepTreesFromLock(
  parsed: ParsedTrustedLock,
  fixtureName: string,
  scenarioId: string,
): readonly string[] {
  const trees = parsed.entries
    ?.find((f) => f.name === fixtureName)
    ?.scenarios?.find((s) => s.id === scenarioId)?.trusted_trees;
  if (!Array.isArray(trees)) {
    throw new Error(`tree_mismatch: missing trusted_trees for ${fixtureName}/${scenarioId}`);
  }
  return trees;
}

function resolveFixtureFromRelativePatches(
  patchPaths: readonly string[],
  canonicalFixtures: string,
  baseTree: string,
  lockSnapshot?: ParsedTrustedLock,
): { readonly fixtureName: string; readonly scenarioId: string; readonly baseTree: string } | null {
  let scenarioId: string | null = null;
  for (const p of patchPaths) {
    const m = FIXTURE_REL_PATCH_RE.exec(p);
    if (!m) return null;
    const sc = m[1]!;
    if (scenarioId === null) {
      scenarioId = sc;
    } else if (scenarioId !== sc) {
      throw new Error(`invalid patch list: mixed scenarios (${scenarioId} vs ${sc})`);
    }
  }
  if (scenarioId === null) return null;

  const lock = lockSnapshot ?? loadTrustedLock(canonicalFixtures);
  const candidates: Array<{ fixtureName: string; baseTree: string }> = [];
  for (const fx of lock.entries ?? []) {
    if (typeof fx.name !== "string" || fx.name.length === 0) continue;
    const sc = fx.scenarios?.find((s) => s.id === scenarioId);
    if (sc && typeof sc.base_tree === "string" && /^[0-9a-f]{40}$/.test(sc.base_tree)) {
      candidates.push({ fixtureName: fx.name, baseTree: sc.base_tree });
    }
  }
  if (candidates.length === 0) {
    throw new Error(`tree_mismatch: unknown trusted scenario ${scenarioId}`);
  }
  const exactMatches = candidates.filter((c) => c.baseTree === baseTree);
  if (exactMatches.length === 1) {
    return { fixtureName: exactMatches[0]!.fixtureName, scenarioId, baseTree: exactMatches[0]!.baseTree };
  }
  if (exactMatches.length > 1) {
    throw new Error(`ambiguous trusted scenario ${scenarioId}; pass patchBaseDir`);
  }
  throw new Error(`tree_mismatch: expected ${candidates[0]!.baseTree}, got ${baseTree}`);
}

function cleanGitEnv(
  workTree: string,
  gitDir: string,
  indexFile: string,
  homeDir: string,
  pathEnv: string,
): Record<string, string> {
  return {
    PATH: pathEnv,
    HOME: homeDir,
    LANG: "C",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_DIR: gitDir,
    GIT_INDEX_FILE: indexFile,
    GIT_WORK_TREE: workTree,
  };
}

const DEFAULT_MAX_STAGE_FILE_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_STAGE_TOTAL_BYTES = 64 * 1024 * 1024;
const DEFAULT_PATCH_LOCK_TIMEOUT_MS = 5_000;
const SAFE_TX_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;
const ORPHAN_JOURNAL_TMP_RE = /^(?:journal|committed\.seal|rollback-cleaning\.seal)\.tmp-[A-Za-z0-9_-]{8,64}$/;
const COMMITTED_SEAL_FILENAME = "committed.seal";
const ROLLBACK_CLEANING_SEAL_FILENAME = "rollback-cleaning.seal";
const HEX40_RE = /^[0-9a-f]{40}$/;
const SLEEP_WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4));
const TRUSTED_PATCH_PYTHON = "/usr/bin/python3";
const MINIMAL_FLOCK_ENV: Readonly<Record<string, string>> = {
  PATH: "/usr/bin:/bin",
  LANG: "C",
  LC_ALL: "C",
  PYTHONNOUSERSITE: "1",
  PYTHONDONTWRITEBYTECODE: "1",
};
const PATCH_FLOCK_EX_NB_PY = [
  "import errno, fcntl, sys",
  "try:",
  "    fcntl.flock(3, fcntl.LOCK_EX | fcntl.LOCK_NB)",
  "    print('LOCKED')",
  "    sys.exit(0)",
  "except OSError as e:",
  "    if e.errno in (errno.EAGAIN, errno.EWOULDBLOCK):",
  "        print('BUSY')",
  "        sys.exit(11)",
  "    print('ERR:' + str(e.errno))",
  "    sys.exit(2)",
].join("\n");

function errorCodeOf(err: unknown): string {
  if (err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string") {
    return (err as { code: string }).code;
  }
  return err instanceof Error ? err.message : String(err);
}

function isTrustedExecutable(absPath: string): boolean {
  if (!absPath.startsWith("/")) return false;
  try {
    const st = statSync(absPath);
    return st.isFile() && (st.mode & 0o111) !== 0 && (st.mode & 0o002) === 0;
  } catch {
    return false;
  }
}

function tryPatchFlockExclusiveNonBlocking(fd: number): "locked" | "busy" | { readonly error: string } {
  const osName = platform();
  if (osName === "darwin" || isTrustedExecutable(TRUSTED_PATCH_PYTHON)) {
    if (!isTrustedExecutable(TRUSTED_PATCH_PYTHON)) {
      return { error: "flock_helper_unavailable" };
    }
    const res = spawnSync(TRUSTED_PATCH_PYTHON, ["-I", "-S", "-c", PATCH_FLOCK_EX_NB_PY], {
      cwd: "/",
      env: MINIMAL_FLOCK_ENV,
      stdio: ["ignore", "pipe", "pipe", fd],
      encoding: "utf8",
      timeout: 5_000,
    } as Parameters<typeof spawnSync>[2]);
    if (res.status === 0 && typeof res.stdout === "string" && res.stdout.trim() === "LOCKED") {
      return "locked";
    }
    if (res.status === 11 || (typeof res.stdout === "string" && res.stdout.trim() === "BUSY")) {
      return "busy";
    }
    return { error: `flock_failed:${res.status ?? "err"}` };
  }
  if (osName === "linux" && isTrustedExecutable("/usr/bin/flock")) {
    const res = spawnSync("/usr/bin/flock", ["-n", "3"], {
      cwd: "/",
      env: MINIMAL_FLOCK_ENV,
      stdio: ["ignore", "pipe", "pipe", fd],
      encoding: "utf8",
      timeout: 5_000,
    } as Parameters<typeof spawnSync>[2]);
    if (res.status === 0) return "locked";
    if (res.status === 1) return "busy";
    return { error: `flock_bin_failed:${res.status ?? "err"}` };
  }
  return { error: `flock_unsupported:${osName}` };
}

function ensurePatchLockDir(): string {
  const proc = (globalThis as { process?: { getuid?: () => number } }).process;
  const uid = typeof proc?.getuid === "function" ? proc.getuid() : undefined;
  // Anchor the fixed kernel-lock directory under canonical host `/tmp` (invariant to per-process TMPDIR
  // overrides so two processes with different TMPDIR values always contend on the exact same lockfile inode,
  // and isolated TMPDIR sandboxes remain 100% clean, R9-04 / A1 C3 / A2 #5).
  let baseDir: string;
  try {
    baseDir = realpathSync("/tmp");
  } catch {
    baseDir = realpathSync(tmpdir());
  }
  const lockDir = join(baseDir, `cimedic-patch-locks-${uid !== undefined ? String(uid) : "user"}`);
  mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const st = lstatSync(lockDir) as unknown as {
    isSymbolicLink(): boolean;
    isDirectory(): boolean;
    mode: number;
    uid?: number;
  };
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`unsafe patch lock directory (not a real directory): ${lockDir}`);
  }
  if (uid !== undefined && typeof st.uid === "number" && st.uid !== uid) {
    throw new Error(`unsafe patch lock directory (uid mismatch): ${lockDir}`);
  }
  if ((st.mode & 0o077) !== 0) {
    chmodSync(lockDir, 0o700);
  }
  return realpathSync(lockDir);
}

/**
 * Computes the deterministic, fixed OS kernel `flock(LOCK_EX)` lockfile path for a target directory
 * (stored in a private per-UID lock directory outside the target's parent directory and NEVER unlinked
 * under contention, R9-04 / A1 C3 / A2 #5).
 */
export function resolvePatchTargetLockPath(targetDir: string): string {
  const absTarget = resolve(targetDir);
  const rawParent = dirname(absTarget);
  assertNoUntrustedSymlinkInAncestors(rawParent);
  const parentSt = lstatSync(rawParent);
  if (parentSt.isSymbolicLink() || !parentSt.isDirectory()) {
    throw new Error(`target parent directory must be a non-symlink directory: ${rawParent}`);
  }
  const canonicalParent = realpathSync(rawParent);
  const targetBase = basename(absTarget);
  const lockDir = ensurePatchLockDir();
  const key = createHash("sha256").update(`${canonicalParent}\0${targetBase}`).digest("hex");
  return join(lockDir, `${key}.lock`);
}

const UNSUPPORTED_DIR_FSYNC_CODES = new Set(["EINVAL", "ENOTSUP", "EOPNOTSUPP", "EBADF"]);

function fsyncFileStrict(
  fd: number,
  filePath: string,
  fsyncFileFn?: (fd: number, filePath: string) => void,
): void {
  if (fsyncFileFn) {
    fsyncFileFn(fd, filePath);
    return;
  }
  fsyncSync(fd);
}

function fsyncDirStrict(dirPath: string, fsyncDirFn?: (dirPath: string) => void): void {
  if (fsyncDirFn) {
    fsyncDirFn(dirPath);
    return;
  }
  let fd: number | null = null;
  try {
    fd = openSync(dirPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    fsyncSync(fd);
  } catch (err) {
    if (UNSUPPORTED_DIR_FSYNC_CODES.has(errorCodeOf(err))) {
      return;
    }
    throw err;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function fsyncDirBestEffort(dirPath: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(dirPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    fsyncSync(fd);
  } catch {
    // Best-effort directory fsync for post-commit/post-rollback cleanup only.
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function currentProcessUid(): number | undefined {
  const proc = (globalThis as { process?: { getuid?: () => number } }).process;
  return typeof proc?.getuid === "function" ? proc.getuid() : undefined;
}

interface LstatInodeLike {
  isDirectory(): boolean;
  isFile(): boolean;
  isSymbolicLink(): boolean;
  mode: number;
  dev?: number;
  ino?: number;
  uid?: number;
}

function lstatWithInode(p: string): LstatInodeLike {
  return lstatSync(p) as unknown as LstatInodeLike;
}

function patchTxDirPath(parentDir: string, targetBase: string): string {
  return join(parentDir, `.cimedic-patch-tx-${targetBase}`);
}

function validateControlledPatchTxDir(txDirPath: string): { readonly dev: number; readonly ino: number } {
  const lSt = lstatWithInode(txDirPath);
  if (lSt.isSymbolicLink() || !lSt.isDirectory()) {
    throw new Error(`unsafe patch recovery tx directory (not a real directory): ${txDirPath}`);
  }
  const fd = openSync(txDirPath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const fSt = fstatSync(fd);
    if (
      !fSt.isDirectory() ||
      (typeof lSt.dev === "number" && fSt.dev !== lSt.dev) ||
      (typeof lSt.ino === "number" && fSt.ino !== lSt.ino)
    ) {
      throw new Error(`unsafe patch recovery tx directory (identity mismatch): ${txDirPath}`);
    }
    const uid = currentProcessUid();
    if (uid !== undefined && typeof fSt.uid === "number" && fSt.uid !== uid) {
      throw new Error(`unsafe patch recovery tx directory (uid mismatch): ${txDirPath}`);
    }
    if ((fSt.mode & 0o077) !== 0) {
      throw new Error(`unsafe patch recovery tx directory (loose permissions): ${txDirPath}`);
    }
    return { dev: fSt.dev, ino: fSt.ino };
  } finally {
    closeSync(fd);
  }
}

function ensureControlledPatchTxDir(
  rawParentDir: string,
  canonicalParent: string,
  targetBase: string,
): { readonly rawTxDir: string; readonly canonicalTxDir: string } {
  const rawTxDir = patchTxDirPath(rawParentDir, targetBase);
  const canonicalTxDir = patchTxDirPath(canonicalParent, targetBase);
  if (!existsSync(canonicalTxDir)) {
    mkdirSync(canonicalTxDir, { mode: 0o700 });
    chmodSync(canonicalTxDir, 0o700);
    fsyncDirBestEffort(canonicalParent);
  }
  validateControlledPatchTxDir(canonicalTxDir);
  if (realpathSync(rawTxDir) !== realpathSync(canonicalTxDir)) {
    throw new Error(`unsafe patch recovery tx directory (path mismatch): ${rawTxDir}`);
  }
  return { rawTxDir, canonicalTxDir };
}

function cleanupOrphanedJournalTmps(txDir: string): void {
  let entries: string[];
  try {
    entries = readdirSync(txDir);
  } catch {
    return;
  }
  for (const name of entries) {
    if (!ORPHAN_JOURNAL_TMP_RE.test(name)) continue;
    const p = join(txDir, name);
    try {
      const st = lstatSync(p);
      if (!st.isSymbolicLink() && st.isFile()) {
        unlinkSync(p);
      }
    } catch {
      // best-effort cleanup of orphaned temp journal files
    }
  }
}

function tryRemoveEmptyTxDir(txDir: string, parentDir: string): void {
  try {
    const st = lstatSync(txDir);
    if (st.isSymbolicLink() || !st.isDirectory()) return;
    if (readdirSync(txDir).length !== 0) return;
    rmSync(txDir, { recursive: true, force: true });
    fsyncDirBestEffort(parentDir);
  } catch {
    // best-effort retirement when txDir is completely empty
  }
}

function isPathAbsentEnoent(p: string): boolean {
  try {
    lstatSync(p);
    return false;
  } catch (err) {
    return errorCodeOf(err) === "ENOENT";
  }
}

function assertBackupDirIdentity(
  backupPath: string,
  expectedDev: number | null,
  expectedIno: number | null,
): void {
  if (
    expectedDev === null ||
    expectedIno === null ||
    !Number.isInteger(expectedDev) ||
    !Number.isInteger(expectedIno) ||
    expectedDev < 0 ||
    expectedIno < 0
  ) {
    throw new Error(
      `unsafe patch backup recovery metadata (missing valid target_dev/target_ino); refusing to delete ${backupPath}`,
    );
  }
  const bSt = lstatWithInode(backupPath);
  if (bSt.isSymbolicLink() || !bSt.isDirectory()) {
    throw new Error(`unsafe backup directory in patch recovery (not a regular directory): ${backupPath}`);
  }
  if (
    typeof bSt.dev !== "number" ||
    typeof bSt.ino !== "number" ||
    bSt.dev !== expectedDev ||
    bSt.ino !== expectedIno
  ) {
    throw new Error(
      `patch backup directory identity mismatch (expected dev=${expectedDev}, ino=${expectedIno}, got dev=${String(bSt.dev)}, ino=${String(bSt.ino)}); refusing to delete ${backupPath}`,
    );
  }
}

interface PatchSwapJournalPayload {
  readonly journal_version?: 1 | 2;
  readonly tx_id: string;
  readonly target_name: string;
  readonly backup_name: string;
  readonly stage_name: string;
  readonly old_tree: string;
  readonly new_tree: string;
  readonly phase: "swapping" | "committed" | "rolling_back";
  readonly parent_dir: string;
  readonly target_dev: number;
  readonly target_ino: number;
  readonly stage_dev: number;
  readonly stage_ino: number;
}

const ROLLING_BACK_SLOT_FILENAME = "rolling-back.slot";
const ROLLING_BACK_SLOT_SIZE = 256;
const ROLLING_BACK_SLOT_IDLE = "0".repeat(ROLLING_BACK_SLOT_SIZE);

function preallocateRollingBackSlot(
  txDir: string,
  fsyncFileFn?: (fd: number, filePath: string) => void,
): void {
  const slotPath = join(txDir, ROLLING_BACK_SLOT_FILENAME);
  const data = Buffer.from(ROLLING_BACK_SLOT_IDLE, "utf8");
  let fd: number | null = null;
  try {
    fd = openSync(
      slotPath,
      constants.O_WRONLY | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw new Error(`unsafe rolling-back slot (not a regular file): ${slotPath}`);
    }
    let offset = 0;
    while (offset < data.length) {
      const written = writeSync(fd, data.subarray(offset));
      if (written <= 0) throw new Error(`short write while preallocating rolling-back slot: ${slotPath}`);
      offset += written;
    }
    fsyncFileStrict(fd, slotPath, fsyncFileFn);
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
  }
}

function unlinkRollingBackSlotBestEffort(txDir: string): void {
  const slotPath = join(txDir, ROLLING_BACK_SLOT_FILENAME);
  try {
    const st = lstatSync(slotPath);
    if (!st.isSymbolicLink() && st.isFile()) {
      unlinkSync(slotPath);
    }
  } catch {
    // ignore ENOENT or secondary cleanup error
  }
}

function hasActiveRollingBackSlot(txDir: string): boolean {
  const slotPath = join(txDir, ROLLING_BACK_SLOT_FILENAME);
  try {
    const st = lstatSync(slotPath);
    if (st.isSymbolicLink() || !st.isFile()) return false;
  } catch (err) {
    if (errorCodeOf(err) === "ENOENT") return false;
    return true;
  }
  const readRes = readRegularFileNoFollow(slotPath, 4 * 1024, txDir);
  if (!readRes.ok) return true;
  return readRes.bytes.toString("utf8") !== ROLLING_BACK_SLOT_IDLE;
}

function writeCommittedSealAtomic(
  txDir: string,
  payload: PatchSwapJournalPayload,
  fsyncFileFn?: (fd: number, filePath: string) => void,
  fsyncDirFn?: (dirPath: string) => void,
): void {
  const sealPath = join(txDir, COMMITTED_SEAL_FILENAME);
  const tmpPath = join(txDir, `${COMMITTED_SEAL_FILENAME}.tmp-${ulid()}`);
  const data = Buffer.from(
    `${JSON.stringify(
      {
        tx_id: payload.tx_id,
        new_tree: payload.new_tree,
        target_dev: payload.target_dev,
        target_ino: payload.target_ino,
      },
      null,
      2,
    )}\n`,
    "utf8",
  );
  const fd = openSync(
    tmpPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    let offset = 0;
    while (offset < data.length) {
      const written = writeSync(fd, data.subarray(offset));
      if (written <= 0) throw new Error(`short write while persisting patch commit seal: ${tmpPath}`);
      offset += written;
    }
    fsyncFileStrict(fd, tmpPath, fsyncFileFn);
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
    renameSync(tmpPath, sealPath);
    fsyncDirStrict(txDir, fsyncDirFn);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

function unlinkCommittedSealBestEffort(txDir: string): void {
  const sealPath = join(txDir, COMMITTED_SEAL_FILENAME);
  try {
    const st = lstatSync(sealPath);
    if (!st.isSymbolicLink() && st.isFile()) {
      unlinkSync(sealPath);
    }
  } catch {
    // ignore ENOENT or secondary cleanup error
  }
}

function hasValidCommittedSeal(
  txDir: string,
  expected: {
    readonly txId: string;
    readonly newTree: string;
    readonly targetDev: number | null;
    readonly targetIno: number | null;
  },
): boolean {
  if (expected.targetDev === null || expected.targetIno === null) return false;
  const sealPath = join(txDir, COMMITTED_SEAL_FILENAME);
  const readRes = readRegularFileNoFollow(sealPath, 4 * 1024, txDir);
  if (!readRes.ok) return false;
  try {
    const raw = JSON.parse(readRes.bytes.toString("utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false;
    const obj = raw as Record<string, unknown>;
    return (
      obj["tx_id"] === expected.txId &&
      obj["new_tree"] === expected.newTree &&
      obj["target_dev"] === expected.targetDev &&
      obj["target_ino"] === expected.targetIno
    );
  } catch {
    return false;
  }
}

function transitionJournalToRollingBack(
  txDir: string,
  journalPath: string,
  payload: PatchSwapJournalPayload,
  fsyncFileFn?: (fd: number, filePath: string) => void,
  fsyncDirFn?: (dirPath: string) => void,
): void {
  unlinkCommittedSealBestEffort(txDir);
  const rollingBackPayload: PatchSwapJournalPayload = {
    ...payload,
    journal_version: 2,
    phase: "rolling_back",
  };
  try {
    writePatchJournalAtomic(txDir, journalPath, rollingBackPayload, fsyncFileFn, fsyncDirFn);
    return;
  } catch {
    // R14-05 (A1 #7 / A2 #7): Non-destructive fallback when temp-file creation, rename, or txDir fsync
    // fails (e.g. ENOSPC). NEVER truncate or overwrite the sole `journal.json` in place — write into the
    // separate pre-allocated `rolling-back.slot` so `journal.json` stays 100% parseable even across a crash!
  }
  const slotPath = join(txDir, ROLLING_BACK_SLOT_FILENAME);
  let fd: number | null = null;
  try {
    const marker = `ROLLING_BACK:${payload.tx_id}\n`.padEnd(ROLLING_BACK_SLOT_SIZE, " ");
    const data = Buffer.from(marker.slice(0, ROLLING_BACK_SLOT_SIZE), "utf8");
    fd = openSync(slotPath, constants.O_WRONLY | (constants.O_NOFOLLOW ?? 0), 0o600);
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      throw new Error(`unsafe rolling-back slot during fallback transition: ${slotPath}`);
    }
    let offset = 0;
    while (offset < data.length) {
      const written = writeSync(fd, data.subarray(offset));
      if (written <= 0) throw new Error(`short write while marking rolling-back slot: ${slotPath}`);
      offset += written;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    fsyncDirBestEffort(txDir);
  } catch {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    // Even if writing rolling-back.slot fails under total I/O failure, `journal.json` remains intact and
    // `committed.seal` is absent (journal_version: 2), so recovery unambiguously rolls back to `backupDir`.
  }
}

function writePatchJournalAtomic(
  txDir: string,
  journalPath: string,
  payload: PatchSwapJournalPayload,
  fsyncFileFn?: (fd: number, filePath: string) => void,
  fsyncDirFn?: (dirPath: string) => void,
): void {
  const tmpPath = join(txDir, `journal.tmp-${ulid()}`);
  const data = Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, "utf8");
  const fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
  try {
    let offset = 0;
    while (offset < data.length) {
      const written = writeSync(fd, data.subarray(offset));
      if (written <= 0) throw new Error(`short write while persisting patch journal: ${tmpPath}`);
      offset += written;
    }
    fsyncFileStrict(fd, tmpPath, fsyncFileFn);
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
    renameSync(tmpPath, journalPath);
    fsyncDirStrict(txDir, fsyncDirFn);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

/**
 * Acquires a real OS kernel `flock(LOCK_EX)` on the fixed lockfile path for `(parentDir, targetBase)`.
 * The lockfile is NEVER unlinked while or after holding the lock, eliminating the stale-lock race
 * where a second contender could unlink a newly-acquired lock by path (R9-04 / A1 C3 / A2 #5).
 * On process crash (SIGKILL), the OS kernel automatically releases the open-file-description lock.
 */
function acquirePatchTargetLock(parentDir: string, targetBase: string, timeoutMs: number): () => void {
  const lockFile = resolvePatchTargetLockPath(join(parentDir, targetBase));
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const openFlags =
    constants.O_WRONLY | constants.O_CREAT | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
  const fd = openSync(lockFile, openFlags, 0o600);
  let closed = false;
  const closeFd = () => {
    if (closed) return;
    closed = true;
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
  };
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      closeFd();
      throw new Error(`unsafe patch target lock file (not a regular file): ${lockFile}`);
    }
    for (;;) {
      const lockRes = tryPatchFlockExclusiveNonBlocking(fd);
      if (lockRes === "locked") {
        return closeFd;
      }
      if (lockRes !== "busy") {
        closeFd();
        throw new Error(`failed to acquire kernel patch target lock (${lockRes.error}): ${lockFile}`);
      }
      if (Date.now() >= deadline) {
        closeFd();
        throw new Error(`patch target lock busy (timed out after ${timeoutMs}ms): ${lockFile}`);
      }
      Atomics.wait(SLEEP_WAIT_ARRAY, 0, 0, 15);
    }
  } catch (err) {
    closeFd();
    throw err;
  }
}

function computeDirectoryGitTree(dirPath: string, gitBin: string, pathEnv: string): string | null {
  let tmpVerify: string | null = null;
  try {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) return null;
    if (existsSync(join(dirPath, ".git"))) return null;
    tmpVerify = mkdtempSync(join(tmpdir(), "cimedic-patch-treechk-"));
    const repoParent = join(tmpVerify, "repo");
    const homeDir = join(tmpVerify, "home");
    const indexFile = join(tmpVerify, "index");
    const init = spawnSync(
      gitBin,
      ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "init", "--quiet", repoParent],
      {
        encoding: "utf8",
        env: {
          PATH: pathEnv,
          HOME: homeDir,
          LANG: "C",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
      },
    );
    if (init.status !== 0) return null;
    const gitDir = join(repoParent, ".git");
    const env = cleanGitEnv(dirPath, gitDir, indexFile, homeDir, pathEnv);
    const add = spawnSync(
      gitBin,
      ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", dirPath, "add", "-A", "-f", "."],
      { encoding: "utf8", env },
    );
    if (add.status !== 0) return null;
    const wt = spawnSync(
      gitBin,
      ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", dirPath, "write-tree"],
      { encoding: "utf8", env },
    );
    if (wt.status !== 0) return null;
    const hash = wt.stdout.trim();
    return HEX40_RE.test(hash) ? hash : null;
  } catch {
    return null;
  } finally {
    if (tmpVerify !== null) {
      try {
        rmSync(tmpVerify, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}

type RollbackCleaningSealPayload = {
  readonly path: string;
  readonly dev: number;
  readonly ino: number;
  readonly new_tree: string;
};

function parseRollbackCleaningSeal(bytes: string): RollbackCleaningSealPayload | null {
  try {
    const parsed = JSON.parse(bytes) as Record<string, unknown>;
    const pathVal = typeof parsed["path"] === "string" ? parsed["path"] : null;
    const devVal = typeof parsed["dev"] === "number" && Number.isInteger(parsed["dev"]) ? parsed["dev"] : null;
    const inoVal = typeof parsed["ino"] === "number" && Number.isInteger(parsed["ino"]) ? parsed["ino"] : null;
    const newTree =
      typeof parsed["new_tree"] === "string" && HEX40_RE.test(parsed["new_tree"]) ? parsed["new_tree"] : null;
    if (pathVal === null || devVal === null || inoVal === null || newTree === null) return null;
    return { path: pathVal, dev: devVal, ino: inoVal, new_tree: newTree };
  } catch {
    return null;
  }
}

function writeRollbackCleaningSeal(
  txDir: string,
  failedPath: string,
  newTree: string,
  fsyncFileFn?: (fd: number, filePath: string) => void,
  fsyncDirFn?: (dirPath: string) => void,
): void {
  const st = lstatWithInode(failedPath);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`unsafe rollback cleaning seal (not a directory): ${failedPath}`);
  }
  if (typeof st.dev !== "number" || typeof st.ino !== "number") {
    throw new Error(`unsafe rollback cleaning seal (missing inode): ${failedPath}`);
  }
  const sealPath = join(txDir, ROLLBACK_CLEANING_SEAL_FILENAME);
  const payload: RollbackCleaningSealPayload = {
    path: failedPath,
    dev: st.dev,
    ino: st.ino,
    new_tree: newTree,
  };
  const tmpPath = join(txDir, `${ROLLBACK_CLEANING_SEAL_FILENAME}.tmp-${ulid()}`);
  const data = Buffer.from(`${JSON.stringify(payload)}\n`, "utf8");
  const fd = openSync(
    tmpPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    let offset = 0;
    while (offset < data.length) {
      const written = writeSync(fd, data.subarray(offset));
      if (written <= 0) throw new Error(`short write while persisting rollback cleaning seal: ${tmpPath}`);
      offset += written;
    }
    fsyncFileStrict(fd, tmpPath, fsyncFileFn);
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
    renameSync(tmpPath, sealPath);
    fsyncDirStrict(txDir, fsyncDirFn);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

function readValidRollbackCleaningSeal(
  txDir: string,
  failedPath: string,
): RollbackCleaningSealPayload | null {
  const sealPath = join(txDir, ROLLBACK_CLEANING_SEAL_FILENAME);
  const readRes = readRegularFileNoFollow(sealPath, 4096, txDir);
  if (!readRes.ok) {
    if (readRes.code === "enoent") return null;
    throw new Error(`unreadable rollback cleaning seal (${readRes.code}): ${sealPath}`);
  }
  const parsed = parseRollbackCleaningSeal(readRes.bytes.toString("utf8"));
  if (parsed === null) {
    throw new Error(`corrupt rollback cleaning seal: ${sealPath}`);
  }
  if (resolve(parsed.path) !== resolve(failedPath)) {
    throw new Error(`rollback cleaning seal path mismatch (seal=${parsed.path}, failed=${failedPath})`);
  }
  return parsed;
}

function unlinkRollbackCleaningSealBestEffort(txDir: string): void {
  const sealPath = join(txDir, ROLLBACK_CLEANING_SEAL_FILENAME);
  try {
    unlinkSync(sealPath);
  } catch {
    // ignore
  }
}

/**
 * Shared durable sealed-cleaning procedure for removing `failed-<txId>` during BOTH journal restart
 * recovery AND direct in-process post-publish rollback (R19-06 / R20-03 / A2 #2 / A1 Imp #2):
 * 1. Validates existing `rollback-cleaning.seal` OR verifies full tree/inode and persists+fsyncs a
 *    new `rollback-cleaning.seal` + parent `txDir` strictly BEFORE any recursive deletion begins.
 * 2. Executes recursive deletion without swallowing errors and strictly confirms `ENOENT` afterwards.
 * 3. Leaves `rollback-cleaning.seal` intact until strictly AFTER `journal.json` retirement + `txDir` fsync.
 */
function deleteAbandonedNewTreeSealed(params: {
  readonly canonicalTxDir: string;
  readonly failedDir: string;
  readonly newTree: string;
  readonly verifyBeforeSeal: () => boolean;
  readonly fsyncFileFn?: (fd: number, filePath: string) => void;
  readonly fsyncDirFn?: (dirPath: string) => void;
  readonly rmAbandonedNewTreeFn?: (failedPath: string, defaultRm: () => void) => void;
}): boolean {
  const { canonicalTxDir, failedDir, newTree, verifyBeforeSeal, fsyncFileFn, fsyncDirFn, rmAbandonedNewTreeFn } = params;
  if (!existsSync(failedDir)) return false;
  const boundSeal = isPathAbsentEnoent(join(canonicalTxDir, ROLLBACK_CLEANING_SEAL_FILENAME))
    ? null
    : readValidRollbackCleaningSeal(canonicalTxDir, failedDir);
  if (boundSeal !== null) {
    const st = lstatWithInode(failedDir);
    if (
      typeof st.dev !== "number" ||
      typeof st.ino !== "number" ||
      st.dev !== boundSeal.dev ||
      st.ino !== boundSeal.ino
    ) {
      throw new Error(
        `unsafe failed stage directory in recovery journal (${failedDir}): rollback-cleaning seal inode mismatch`,
      );
    }
    if (boundSeal.new_tree !== newTree) {
      throw new Error(
        `unsafe failed stage directory in recovery journal (${failedDir}): rollback-cleaning new_tree mismatch`,
      );
    }
  } else if (!verifyBeforeSeal()) {
    throw new Error(
      `unsafe failed stage directory in recovery journal (${failedDir}): tree mismatch; refusing to delete`,
    );
  }
  if (boundSeal === null) {
    writeRollbackCleaningSeal(canonicalTxDir, failedDir, newTree, fsyncFileFn, fsyncDirFn);
  }
  const defaultRm = (): void => {
    rmSync(failedDir, { recursive: true, force: true });
  };
  if (rmAbandonedNewTreeFn !== undefined) {
    rmAbandonedNewTreeFn(failedDir, defaultRm);
  } else {
    defaultRm();
  }
  if (!isPathAbsentEnoent(failedDir)) {
    throw new Error(`failed to confirm abandoned tree ENOENT after rollback cleanup: ${failedDir}`);
  }
  return true;
}

function recoverInterruptedPatchSwap(
  parentDir: string,
  targetDir: string,
  targetBase: string,
  gitInfo: { readonly gitBin: string; readonly pathEnv: string },
  fsyncFileFn?: (fd: number, filePath: string) => void,
  fsyncDirFn?: (dirPath: string) => void,
  unlinkJournalFn?: (journalPath: string) => void,
  rmAbandonedNewTreeFn?: (failedPath: string, defaultRm: () => void) => void,
): void {
  const doUnlinkJournal = unlinkJournalFn ?? unlinkSync;
  const canonicalParent = realpathSync(parentDir);
  const canonicalTxDir = patchTxDirPath(canonicalParent, targetBase);
  try {
    lstatSync(canonicalTxDir);
  } catch (err) {
    if (errorCodeOf(err) === "ENOENT") return;
    throw err;
  }
  validateControlledPatchTxDir(canonicalTxDir);

  const journalFile = join(canonicalTxDir, "journal.json");
  try {
    const jSt = lstatSync(journalFile);
    if (jSt.isSymbolicLink() || !jSt.isFile()) {
      throw new Error(`unsafe patch recovery journal (not a regular file): ${journalFile}`);
    }
  } catch (err) {
    if (errorCodeOf(err) === "ENOENT") {
      // No active journal exists (e.g., interrupted atomic temp journal write, OR post-commit / post-rollback
      // cleanup interrupted after durable `unlink(journal.json)` + `fsync(txDir)` before removing seals):
      // clean up orphaned temp journals, orphan `committed.seal`, orphan `rollback-cleaning.seal`, and orphan
      // `rolling-back.slot` idempotently so recovery never deadlocks (R10-04 / R17-01 / R19-06 / A1 #3 / A2 #2, Imp #1).
      cleanupOrphanedJournalTmps(canonicalTxDir);
      const hadOrphanSeal = !isPathAbsentEnoent(join(canonicalTxDir, COMMITTED_SEAL_FILENAME));
      const hadOrphanRollbackCleaningSeal = !isPathAbsentEnoent(
        join(canonicalTxDir, ROLLBACK_CLEANING_SEAL_FILENAME),
      );
      const hadOrphanSlot = !isPathAbsentEnoent(join(canonicalTxDir, ROLLING_BACK_SLOT_FILENAME));
      unlinkCommittedSealBestEffort(canonicalTxDir);
      unlinkRollbackCleaningSealBestEffort(canonicalTxDir);
      unlinkRollingBackSlotBestEffort(canonicalTxDir);
      if (hadOrphanSeal || hadOrphanRollbackCleaningSeal || hadOrphanSlot) {
        fsyncDirStrict(canonicalTxDir, fsyncDirFn);
      }
      tryRemoveEmptyTxDir(canonicalTxDir, canonicalParent);
      return;
    }
    throw err;
  }

  const readRes = readRegularFileNoFollow(journalFile, 16 * 1024, canonicalTxDir);
  if (!readRes.ok) {
    throw new Error(`unreadable patch recovery journal (${readRes.code}): ${journalFile}`);
  }
  let parsed: Record<string, unknown>;
  try {
    const raw = JSON.parse(readRes.bytes.toString("utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      throw new Error("not an object");
    }
    parsed = raw as Record<string, unknown>;
  } catch {
    throw new Error(`corrupt patch recovery journal JSON: ${journalFile}`);
  }

  const rawVersion = parsed["journal_version"];
  const journalVersion: 1 | 2 | null =
    rawVersion === 2 ? 2 : rawVersion === undefined || rawVersion === 1 ? 1 : null;
  const txId = parsed["tx_id"];
  const targetName = parsed["target_name"];
  const backupName = parsed["backup_name"];
  const stageName = parsed["stage_name"];
  const oldTree = typeof parsed["old_tree"] === "string" && HEX40_RE.test(parsed["old_tree"]) ? parsed["old_tree"] : null;
  const newTree = typeof parsed["new_tree"] === "string" && HEX40_RE.test(parsed["new_tree"]) ? parsed["new_tree"] : null;
  const phase =
    parsed["phase"] === "swapping" || parsed["phase"] === "committed" || parsed["phase"] === "rolling_back"
      ? parsed["phase"]
      : null;

  if (
    journalVersion === null ||
    typeof txId !== "string" ||
    !SAFE_TX_ID_RE.test(txId) ||
    targetName !== targetBase ||
    backupName !== `backup-${txId}` ||
    stageName !== `stage-${txId}` ||
    oldTree === null ||
    newTree === null ||
    phase === null
  ) {
    throw new Error(`invalid patch recovery journal metadata: ${journalFile}`);
  }
  const effectivePhase: "swapping" | "committed" | "rolling_back" =
    phase === "rolling_back" || (journalVersion === 2 && hasActiveRollingBackSlot(canonicalTxDir))
      ? "rolling_back"
      : phase;

  const sameParent = typeof parsed["parent_dir"] === "string" && parsed["parent_dir"] === canonicalParent;
  const expectedTargetDev =
    typeof parsed["target_dev"] === "number" && Number.isInteger(parsed["target_dev"]) ? parsed["target_dev"] : null;
  const expectedTargetIno =
    typeof parsed["target_ino"] === "number" && Number.isInteger(parsed["target_ino"]) ? parsed["target_ino"] : null;
  const expectedStageDev =
    typeof parsed["stage_dev"] === "number" && Number.isInteger(parsed["stage_dev"]) ? parsed["stage_dev"] : null;
  const expectedStageIno =
    typeof parsed["stage_ino"] === "number" && Number.isInteger(parsed["stage_ino"]) ? parsed["stage_ino"] : null;

  const verifyDirMatchesTreeAndOptionalInode = (
    dirPath: string,
    expectedTree: string,
    expDev: number | null,
    expIno: number | null,
  ): boolean => {
    try {
      const st = lstatWithInode(dirPath);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
      if (
        sameParent &&
        expDev !== null &&
        expIno !== null &&
        typeof st.dev === "number" &&
        typeof st.ino === "number" &&
        (st.dev !== expDev || st.ino !== expIno)
      ) {
        return false;
      }
      const actualTree = computeDirectoryGitTree(dirPath, gitInfo.gitBin, gitInfo.pathEnv);
      return actualTree === expectedTree;
    } catch {
      return false;
    }
  };

  const backupPath = join(canonicalTxDir, backupName);
  const stagePath = join(canonicalTxDir, stageName);
  const failedPath = join(canonicalTxDir, `failed-${txId}`);
  const sealPath = join(canonicalTxDir, COMMITTED_SEAL_FILENAME);
  const targetExists = existsSync(targetDir);
  const backupExists = existsSync(backupPath);

  const deleteAbandonedNewTreeIfPresent = (failedDir: string): void => {
    deleteAbandonedNewTreeSealed({
      canonicalTxDir,
      failedDir,
      newTree,
      verifyBeforeSeal: () => verifyDirMatchesTreeAndOptionalInode(failedDir, newTree, expectedStageDev, expectedStageIno),
      ...(fsyncFileFn ? { fsyncFileFn } : {}),
      ...(fsyncDirFn ? { fsyncDirFn } : {}),
      ...(rmAbandonedNewTreeFn ? { rmAbandonedNewTreeFn } : {}),
    });
  };

  const cleanupVerifiedAbortedArtifacts = (): boolean => {
    let deletedObsoleteTree = false;
    if (existsSync(failedPath)) {
      deleteAbandonedNewTreeIfPresent(failedPath);
      deletedObsoleteTree = true;
    }
    if (existsSync(stagePath)) {
      if (!verifyDirMatchesTreeAndOptionalInode(stagePath, newTree, expectedStageDev, expectedStageIno)) {
        throw new Error(
          `unsafe staging directory in recovery journal (${stagePath}): tree mismatch; refusing to delete`,
        );
      }
      try {
        rmSync(stagePath, { recursive: true, force: true });
        deletedObsoleteTree = true;
      } catch {
        // best-effort cleanup of verified rolled-back/abandoned stage dir
      }
    }
    unlinkCommittedSealBestEffort(canonicalTxDir);
    unlinkRollingBackSlotBestEffort(canonicalTxDir);
    cleanupOrphanedJournalTmps(canonicalTxDir);
    return deletedObsoleteTree;
  };

  const restoreVerifiedBackupToTarget = (moveCurrentTargetAside: boolean): void => {
    if (effectivePhase !== "swapping" && !sameParent) {
      throw new Error(
        `unsafe patch rollback journal (parent_dir mismatch for ${canonicalParent}); refusing to restore ${backupPath}`,
      );
    }
    if (effectivePhase !== "swapping") {
      assertBackupDirIdentity(backupPath, expectedTargetDev, expectedTargetIno);
    }
    const bSt = lstatSync(backupPath);
    if (bSt.isSymbolicLink() || !bSt.isDirectory()) {
      throw new Error(`unsafe backup directory in recovery journal: ${backupPath}`);
    }
    if (!verifyDirMatchesTreeAndOptionalInode(backupPath, oldTree, expectedTargetDev, expectedTargetIno)) {
      throw new Error(
        `patch recovery backup tree mismatch (expected ${oldTree}) for ${backupPath}; refusing to move unverified tree into ${targetDir}`,
      );
    }
    if (moveCurrentTargetAside) {
      const actualTargetTree = computeDirectoryGitTree(targetDir, gitInfo.gitBin, gitInfo.pathEnv);
      if (actualTargetTree !== newTree) {
        throw new Error(
          `unrecovered patch rollback journal (${journalFile}): target tree mismatch (${String(actualTargetTree)}); refusing to displace ${targetDir}`,
        );
      }
    }
    // R16-04 (A2 #6): Persist and fsync explicit `phase: "rolling_back"` intent (preserving `old_tree` & `new_tree`)
    // in `journal.json` BEFORE moving any directories, so a subsequent parent-dir `fsync` failure after moving
    // `backupPath -> targetDir` leaves a cleanly re-entrant `rolling_back` journal instead of `committed`/`swapping`.
    if (phase !== "rolling_back") {
      unlinkCommittedSealBestEffort(canonicalTxDir);
      const rollingBackPayload: PatchSwapJournalPayload = {
        journal_version: 2,
        tx_id: txId,
        target_name: targetBase,
        backup_name: backupName,
        stage_name: stageName,
        old_tree: oldTree,
        new_tree: newTree,
        phase: "rolling_back",
        parent_dir: typeof parsed["parent_dir"] === "string" ? parsed["parent_dir"] : canonicalParent,
        target_dev: expectedTargetDev ?? -1,
        target_ino: expectedTargetIno ?? -1,
        stage_dev: expectedStageDev ?? -1,
        stage_ino: expectedStageIno ?? -1,
      };
      writePatchJournalAtomic(canonicalTxDir, journalFile, rollingBackPayload, fsyncFileFn, fsyncDirFn);
    }
    if (moveCurrentTargetAside) {
      if (existsSync(failedPath)) {
        if (!verifyDirMatchesTreeAndOptionalInode(failedPath, newTree, expectedStageDev, expectedStageIno)) {
          throw new Error(`unsafe existing failed stage directory (${failedPath}); refusing to overwrite during rollback`);
        }
        rmSync(failedPath, { recursive: true, force: true });
      }
      renameSync(targetDir, failedPath);
    }
    renameSync(backupPath, targetDir);
    // R14-05 (A2 #7) / R19-06 (A2 Imp #1): Strictly fsync canonicalParent BEFORE deleting obsolete trees and
    // retiring journal.json, and remove `rollback-cleaning.seal` ONLY AFTER retired journal persistence!
    fsyncDirStrict(canonicalParent, fsyncDirFn);
    const deletedObsoleteTree = cleanupVerifiedAbortedArtifacts();
    if (deletedObsoleteTree) {
      fsyncDirStrict(canonicalTxDir, fsyncDirFn);
    }
    doUnlinkJournal(journalFile);
    fsyncDirStrict(canonicalTxDir, fsyncDirFn);
    unlinkRollbackCleaningSealBestEffort(canonicalTxDir);
    fsyncDirStrict(canonicalTxDir, fsyncDirFn);
    tryRemoveEmptyTxDir(canonicalTxDir, canonicalParent);
  };

  if (!targetExists && backupExists) {
    // R13-03 (A1 #5 / A2 #1): Restore verified backup for `swapping`, `rolling_back`, AND even `committed`
    // when `!targetExists && backupExists` (a genuinely finalized commit NEVER moves `targetDir` away; this
    // state only occurs when pre-commit fsync failed after renaming `committed`, journal overwrite also failed,
    // step-1 rollback moved `targetDir -> failed-${txId}`, and step-2 rollback failed!).
    restoreVerifiedBackupToTarget(false);
    return;
  }

  if (targetExists && backupExists) {
    const bSt = lstatSync(backupPath);
    if (bSt.isSymbolicLink() || !bSt.isDirectory()) {
      throw new Error(`unsafe backup directory in recovery journal: ${backupPath}`);
    }
    const actualTargetTree = computeDirectoryGitTree(targetDir, gitInfo.gitBin, gitInfo.pathEnv);

    // R13-03 / R14-05 (A1 #5, #7 / A2 #1, #7): Explicit durable `rolling_back` recovery — displace failed
    // `targetDir` and restore verified `backupPath` (`oldTree`) atomically, NEVER deleting `backupPath`!
    if (effectivePhase === "rolling_back") {
      restoreVerifiedBackupToTarget(true);
      return;
    }

    // R10-04 / R11-06 / R13-03 / R14-05 / R15-05 (A1 #7 / A2 #7):
    // - For `journal_version === 2` (R14+): `phase === "committed"` requires valid `committed.seal`;
    //   absent `committed.seal` unambiguously means pre-commit durability failed -> roll back to verified `oldTree`.
    // - For unversioned / `journal_version === 1` `phase === "committed"` WITHOUT `committed.seal`:
    //   cannot distinguish R12 post-commit backup cleanup interruption from R13 pre-seal crash ->
    //   FAIL CLOSED leaving `targetDir`, `backupPath`, and `journal.json` completely untouched (NEVER `rmSync(backupPath)`!).
    if (effectivePhase === "committed" && actualTargetTree === newTree) {
      if (!sameParent) {
        throw new Error(
          `unsafe committed patch recovery journal (parent_dir mismatch for ${canonicalParent}); refusing to delete ${backupPath}`,
        );
      }
      assertBackupDirIdentity(backupPath, expectedTargetDev, expectedTargetIno);
      if (isPathAbsentEnoent(sealPath)) {
        if (journalVersion === 2) {
          restoreVerifiedBackupToTarget(true);
          return;
        }
        throw new Error(
          `ambiguous unversioned committed patch recovery journal (${journalFile}): missing committed.seal; refusing to delete ${backupPath}`,
        );
      }
      if (
        !hasValidCommittedSeal(canonicalTxDir, {
          txId,
          newTree,
          targetDev: expectedTargetDev,
          targetIno: expectedTargetIno,
        })
      ) {
        throw new Error(
          `unsafe committed patch recovery seal (${sealPath}): mismatch or corrupt; refusing to delete ${backupPath}`,
        );
      }
      if (existsSync(stagePath) && verifyDirMatchesTreeAndOptionalInode(stagePath, newTree, expectedStageDev, expectedStageIno)) {
        try {
          rmSync(stagePath, { recursive: true, force: true });
        } catch {
          // best-effort cleanup
        }
      }
      rmSync(backupPath, { recursive: true, force: true });
      if (!isPathAbsentEnoent(backupPath)) {
        throw new Error(`failed to confirm backup directory ENOENT after committed recovery delete: ${backupPath}`);
      }
      // Strictly fsync parent dir BEFORE unlinking recovery records (A2 #7), and keep `committed.seal` intact
      // until AFTER `journal.json` is unlinked AND `canonicalTxDir` is fsynced (R17-01 / A1 #3 / A2 #2)!
      fsyncDirStrict(canonicalParent, fsyncDirFn);
      unlinkRollingBackSlotBestEffort(canonicalTxDir);
      cleanupOrphanedJournalTmps(canonicalTxDir);
      doUnlinkJournal(journalFile);
      fsyncDirStrict(canonicalTxDir, fsyncDirFn);
      unlinkCommittedSealBestEffort(canonicalTxDir);
      fsyncDirStrict(canonicalTxDir, fsyncDirFn);
      tryRemoveEmptyTxDir(canonicalTxDir, canonicalParent);
      return;
    }
    // R15-05 (A1 #7): NEVER auto-promote `effectivePhase === "swapping"` to `committed` or delete `backupPath`!
    // Without a durable commit + seal, if `targetDir === newTree` and verified `backupPath === oldTree`
    // (same parent + verified inode), roll back safely via `restoreVerifiedBackupToTarget(true)`; on any
    // ambiguity or mismatch, fall through to fail-closed preservation of target, backup, and journal.
    if (
      effectivePhase === "swapping" &&
      sameParent &&
      expectedTargetDev !== null &&
      expectedTargetIno !== null &&
      expectedTargetDev >= 0 &&
      expectedTargetIno >= 0 &&
      actualTargetTree === newTree &&
      verifyDirMatchesTreeAndOptionalInode(backupPath, oldTree, expectedTargetDev, expectedTargetIno)
    ) {
      restoreVerifiedBackupToTarget(true);
      return;
    }
    // Unrecovered double-failure (e.g., foreign occupant blocked rollback): fail closed and preserve BOTH backup & journal!
    throw new Error(
      `unrecovered patch swap journal exists: both target (${targetDir}) and previous verified backup (${backupPath}) are present; refusing to destroy backup`,
    );
  }

  if (targetExists && !backupExists) {
    const actualTargetTree = computeDirectoryGitTree(targetDir, gitInfo.gitBin, gitInfo.pathEnv);
    if (effectivePhase === "swapping") {
      // R16-04 (A1 #4 / A2 #6): Without `committed.seal`, a missing backup while `targetDir === new_tree`
      // does NOT prove commit completion. NEVER accept `new_tree` or delete `journal.json` — only `old_tree`
      // (interrupted before swapping `targetDir -> backupPath`) is safe to clear.
      if (actualTargetTree === newTree) {
        throw new Error(
          `unsafe swapping patch recovery journal (${journalFile}): backup missing while target matches unsealed new_tree; refusing to promote or delete journal`,
        );
      }
      if (actualTargetTree !== oldTree) {
        throw new Error(
          `unrecovered patch swap journal (${journalFile}): target tree mismatch (${String(actualTargetTree)})`,
        );
      }
    } else if (effectivePhase === "rolling_back") {
      if (actualTargetTree !== oldTree) {
        throw new Error(
          `unrecovered patch rollback journal (${journalFile}): target tree mismatch (${String(actualTargetTree)})`,
        );
      }
    } else {
      // effectivePhase === "committed"
      const isV2UnsealedRollbackCompletion =
        journalVersion === 2 && isPathAbsentEnoent(sealPath) && actualTargetTree === oldTree;
      if (!isV2UnsealedRollbackCompletion) {
        if (actualTargetTree !== newTree) {
          throw new Error(
            `unrecovered patch committed journal (${journalFile}): target tree mismatch (${String(actualTargetTree)})`,
          );
        }
        if (
          journalVersion === 2 &&
          !hasValidCommittedSeal(canonicalTxDir, {
            txId,
            newTree,
            targetDev: expectedTargetDev,
            targetIno: expectedTargetIno,
          })
        ) {
          throw new Error(
            `unsafe committed patch recovery journal (${journalFile}): backup missing without valid committed.seal; refusing to delete journal`,
          );
        }
      }
    }
    let deletedObsoleteTree = false;
    if (existsSync(failedPath)) {
      deleteAbandonedNewTreeIfPresent(failedPath);
      deletedObsoleteTree = true;
    }
    if (existsSync(stagePath)) {
      if (!verifyDirMatchesTreeAndOptionalInode(stagePath, newTree, expectedStageDev, expectedStageIno)) {
        throw new Error(
          `unsafe staging directory in recovery journal (${stagePath}): tree mismatch; refusing to delete`,
        );
      }
      rmSync(stagePath, { recursive: true, force: true });
      deletedObsoleteTree = true;
    }
    // Strictly fsync canonicalParent BEFORE unlinking recovery journal (A2 #7), and keep `committed.seal`
    // and `rollback-cleaning.seal` intact until AFTER obsolete tree deletion + `journal.json` unlink AND
    // `canonicalTxDir` fsync complete (R17-01 / R19-06 / A1 #3 / A2 #2, Imp #1)!
    fsyncDirStrict(canonicalParent, fsyncDirFn);
    unlinkRollingBackSlotBestEffort(canonicalTxDir);
    cleanupOrphanedJournalTmps(canonicalTxDir);
    if (deletedObsoleteTree) {
      fsyncDirStrict(canonicalTxDir, fsyncDirFn);
    }
    doUnlinkJournal(journalFile);
    fsyncDirStrict(canonicalTxDir, fsyncDirFn);
    unlinkCommittedSealBestEffort(canonicalTxDir);
    unlinkRollbackCleaningSealBestEffort(canonicalTxDir);
    fsyncDirStrict(canonicalTxDir, fsyncDirFn);
    tryRemoveEmptyTxDir(canonicalTxDir, canonicalParent);
    return;
  }

  throw new Error(
    `unrecovered patch swap journal (${journalFile}): neither target (${targetDir}) nor backup (${backupPath}) exists`,
  );
}

/**
 * Materializes a complete fresh directory tree of brand-new regular-file inodes (O_CREAT | O_EXCL | O_WRONLY)
 * inside a private `0o700` per-target transaction directory on the same filesystem as `targetDir` and publishes
 * via atomic-journaled directory swap with double-failure preservation and resilient post-commit recovery
 * (R7-03 / R8-04 / R9-04 / R10-04 / A1 C3 / A2 #4).
 */
function publishVerifiedStageTransactionally(
  stageDir: string,
  targetDir: string,
  opts: {
    readonly oldTree: string;
    readonly newTree: string;
    readonly maxFileBytes: number;
    readonly maxTotalBytes: number;
    readonly beforePublishSwapHook?: (stagePublishDir: string, targetDir: string) => void;
    readonly renameFn?: (oldPath: string, newPath: string) => void;
    readonly rollbackRenameFn?: (oldPath: string, newPath: string) => void;
    readonly rmBackupFn?: (backupDir: string) => void;
    readonly unlinkJournalFn?: (journalPath: string) => void;
    readonly rmAbandonedNewTreeFn?: ApplyFixturePatchesOptions["rmAbandonedNewTreeFn"];
    readonly writeCommittedJournalFn?: ApplyFixturePatchesOptions["writeCommittedJournalFn"];
    readonly fsyncFileFn?: ApplyFixturePatchesOptions["fsyncFileFn"];
    readonly fsyncDirFn?: ApplyFixturePatchesOptions["fsyncDirFn"];
  },
): void {
  assertNoUntrustedSymlinkInAncestors(targetDir);
  const targetSt = lstatWithInode(targetDir);
  if (targetSt.isSymbolicLink() || !targetSt.isDirectory()) {
    throw new Error(`target directory must be a non-symlink directory: ${targetDir}`);
  }
  const targetMode = targetSt.mode & 0o777;
  const rawParentDir = dirname(targetDir);
  const parentDir = realpathSync(rawParentDir);
  const targetBase = basename(targetDir);
  const { rawTxDir, canonicalTxDir } = ensureControlledPatchTxDir(rawParentDir, parentDir, targetBase);
  const txId = ulid();
  const stageName = `stage-${txId}`;
  const backupName = `backup-${txId}`;
  const stagePublishDir = join(rawTxDir, stageName);
  const backupDir = join(rawTxDir, backupName);
  const journalFile = join(rawTxDir, "journal.json");
  const doRename = opts.renameFn ?? renameSync;
  const doRollbackRename = opts.rollbackRenameFn ?? renameSync;
  const doRmBackup = opts.rmBackupFn ?? ((p: string) => rmSync(p, { recursive: true, force: true }));
  const doUnlinkJournal = opts.unlinkJournalFn ?? unlinkSync;

  let totalBytes = 0;
  let journalWritten = false;
  let movedTargetToBackup = false;
  let publishedNewTarget = false;
  let rollbackFailed = false;
  try {
    mkdirSync(stagePublishDir, { mode: targetMode });
    const materializeFreshInodes = (src: string, dst: string): void => {
      for (const name of readdirSync(src).sort()) {
        if (isGitMetadataAlias(name)) {
          throw new Error(`git metadata not allowed in patched tree: ${name}`);
        }
        const sPath = join(src, name);
        const dPath = join(dst, name);
        const sSt = lstatSync(sPath);
        if (sSt.isSymbolicLink()) {
          throw new Error(`symlink not allowed in patched tree: ${name}`);
        }
        if (sSt.isDirectory()) {
          const dirMode = sSt.mode & 0o777;
          mkdirSync(dPath, { mode: dirMode });
          materializeFreshInodes(sPath, dPath);
          fsyncDirStrict(dPath, opts.fsyncDirFn);
        } else if (sSt.isFile()) {
          const readRes = readRegularFileNoFollow(sPath, opts.maxFileBytes);
          if (!readRes.ok) {
            throw new Error(`failed to read verified staged file: ${name} (${readRes.code})`);
          }
          totalBytes += readRes.bytes.length;
          if (totalBytes > opts.maxTotalBytes) {
            throw new Error(`patched tree exceeds max total bytes (${opts.maxTotalBytes})`);
          }
          const mode = readRes.mode & 0o777;
          const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
          const fd = openSync(dPath, flags, mode);
          try {
            let offset = 0;
            while (offset < readRes.bytes.length) {
              const written = writeSync(fd, readRes.bytes.subarray(offset));
              if (written <= 0) throw new Error(`short write while staging ${name}`);
              offset += written;
            }
            fsyncFileStrict(fd, dPath, opts.fsyncFileFn);
          } finally {
            closeSync(fd);
          }
          chmodSync(dPath, mode);
        } else {
          throw new Error(`special file not allowed in patched tree: ${name}`);
        }
      }
    };

    materializeFreshInodes(stageDir, stagePublishDir);
    chmodSync(stagePublishDir, targetMode);
    fsyncDirStrict(stagePublishDir, opts.fsyncDirFn);
    scanSourceTreeSafety(stagePublishDir, targetDir);
    opts.beforePublishSwapHook?.(stagePublishDir, targetDir);

    const stageSt = lstatWithInode(stagePublishDir);
    const journalPayload: PatchSwapJournalPayload = {
      journal_version: 2,
      tx_id: txId,
      target_name: targetBase,
      backup_name: backupName,
      stage_name: stageName,
      old_tree: opts.oldTree,
      new_tree: opts.newTree,
      phase: "swapping",
      parent_dir: parentDir,
      target_dev: targetSt.dev ?? -1,
      target_ino: targetSt.ino ?? -1,
      stage_dev: stageSt.dev ?? -1,
      stage_ino: stageSt.ino ?? -1,
    };

    // Pre-allocate independent `rolling-back.slot` BEFORE publishing `journal.json` so `writePatchJournalAtomic`
    // fsyncs both entries in `rawTxDir` atomically prior to rename #1 (R14-05 / A1 #7 / A2 #7).
    preallocateRollingBackSlot(rawTxDir, opts.fsyncFileFn);

    // Atomically publish and fsync crash-recovery journal inside controlled 0o700 txDir BEFORE rename #1
    // via temp file + strict fsyncFile + rename + strict fsyncDir so an interrupted write or sync error
    // aborts cleanly BEFORE touching targetDir (R10-04 / R12-03 / A1 C5 / A2 #5).
    writePatchJournalAtomic(rawTxDir, journalFile, journalPayload, opts.fsyncFileFn, opts.fsyncDirFn);
    journalWritten = true;

    try {
      doRename(targetDir, backupDir);
      movedTargetToBackup = true;
      doRename(stagePublishDir, targetDir);
      publishedNewTarget = true;
    } catch (swapErr) {
      if (movedTargetToBackup) {
        try {
          doRollbackRename(backupDir, targetDir);
          movedTargetToBackup = false;
          let rollbackSyncOk = false;
          try {
            fsyncDirStrict(parentDir, opts.fsyncDirFn);
            rollbackSyncOk = true;
          } catch {
            // R14-05 (A2 #7): Do NOT delete recovery journal when parentDir fsync fails after rollback rename!
            rollbackFailed = true;
          }
          if (rollbackSyncOk) {
            try {
              unlinkRollingBackSlotBestEffort(rawTxDir);
              unlinkSync(journalFile);
              fsyncDirStrict(rawTxDir, opts.fsyncDirFn);
            } catch {
              rollbackFailed = true;
            }
          }
        } catch (rollbackErr) {
          rollbackFailed = true;
          // Preserve backupDir AND recovery journal intact inside txDir; surface BOTH errors to caller!
          const swapMsg = swapErr instanceof Error ? swapErr.message : String(swapErr);
          const rbMsg = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
          throw new Error(
            `patch publish swap failed (${swapMsg}) AND rollback failed (${rbMsg}); previous verified tree preserved at ${backupDir} with recovery journal ${journalFile}`,
          );
        }
      }
      throw swapErr;
    }

    // R12-03 / R13-03 / R14-05 (A1 #5, #7 / A2 #1, #7): Durable Commit Boundary + Two-Step Commit Seal + Non-Destructive Slot!
    try {
      fsyncDirStrict(parentDir, opts.fsyncDirFn);
      const committedPayload: PatchSwapJournalPayload = {
        ...journalPayload,
        journal_version: 2,
        phase: "committed",
      };
      const defaultWriteCommitted = (): void => {
        writePatchJournalAtomic(rawTxDir, journalFile, committedPayload, opts.fsyncFileFn, opts.fsyncDirFn);
      };
      if (opts.writeCommittedJournalFn) {
        opts.writeCommittedJournalFn(
          rawTxDir,
          journalFile,
          committedPayload as unknown as Record<string, unknown>,
          defaultWriteCommitted,
        );
      } else {
        defaultWriteCommitted();
      }
      writeCommittedSealAtomic(rawTxDir, committedPayload, opts.fsyncFileFn, opts.fsyncDirFn);
    } catch (commitErr) {
      transitionJournalToRollingBack(rawTxDir, journalFile, journalPayload, opts.fsyncFileFn, opts.fsyncDirFn);
      const failedStageDir = join(canonicalTxDir, `failed-${txId}`);
      try {
        assertBackupDirIdentity(backupDir, targetSt.dev ?? null, targetSt.ino ?? null);
        doRollbackRename(targetDir, failedStageDir);
        doRollbackRename(backupDir, targetDir);
        publishedNewTarget = false;
        movedTargetToBackup = false;
        let rollbackParentSyncOk = false;
        try {
          fsyncDirStrict(parentDir, opts.fsyncDirFn);
          rollbackParentSyncOk = true;
        } catch {
          // R14-05 (A2 #7): NEVER delete journalFile when rollback parentDir fsync fails!
          rollbackFailed = true;
        }
        if (rollbackParentSyncOk) {
          // R20-03 (A2 #2 + A1 Imp #2): Route direct post-publish rollback through the EXACT same durable
          // sealed-cleaning procedure as restart recovery: persist & fsync rollback-cleaning.seal + txDir
          // BEFORE deleting failed-<txId>, NEVER swallow deletion errors, confirm ENOENT before journal
          // retirement, and unlink rollback-cleaning.seal strictly AFTER retired journal persistence!
          const deletedFailedTree = deleteAbandonedNewTreeSealed({
            canonicalTxDir,
            failedDir: failedStageDir,
            newTree: opts.newTree,
            verifyBeforeSeal: () => {
              const fSt = lstatWithInode(failedStageDir);
              return (
                !fSt.isSymbolicLink() &&
                fSt.isDirectory() &&
                (typeof stageSt.dev !== "number" ||
                  typeof stageSt.ino !== "number" ||
                  (fSt.dev === stageSt.dev && fSt.ino === stageSt.ino))
              );
            },
            ...(opts.fsyncFileFn ? { fsyncFileFn: opts.fsyncFileFn } : {}),
            ...(opts.fsyncDirFn ? { fsyncDirFn: opts.fsyncDirFn } : {}),
            ...(opts.rmAbandonedNewTreeFn ? { rmAbandonedNewTreeFn: opts.rmAbandonedNewTreeFn } : {}),
          });
          if (deletedFailedTree) {
            fsyncDirStrict(canonicalTxDir, opts.fsyncDirFn);
          }
          unlinkCommittedSealBestEffort(canonicalTxDir);
          unlinkRollingBackSlotBestEffort(canonicalTxDir);
          cleanupOrphanedJournalTmps(canonicalTxDir);
          unlinkSync(journalFile);
          fsyncDirStrict(canonicalTxDir, opts.fsyncDirFn);
          unlinkRollbackCleaningSealBestEffort(canonicalTxDir);
          fsyncDirStrict(canonicalTxDir, opts.fsyncDirFn);
          tryRemoveEmptyTxDir(canonicalTxDir, parentDir);
        }
      } catch (rollbackErr) {
        rollbackFailed = true;
        const commitMsg = commitErr instanceof Error ? commitErr.message : String(commitErr);
        const rbMsg = rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr);
        throw new Error(
          `patch pre-commit durability failed (${commitMsg}) AND rollback failed (${rbMsg}); previous verified tree preserved at ${backupDir} with recovery journal ${journalFile}`,
        );
      }
      throw commitErr;
    }

    // 2. Verify backupDir is still the exact non-symlink original target directory (dev, ino) BEFORE deleting!
    //    Refuse fail-closed on mismatch without calling doRmBackup or unlinking journalFile.
    assertBackupDirIdentity(backupDir, targetSt.dev ?? null, targetSt.ino ?? null);

    // 3. Delete backupDir completely and confirm it is gone (ENOENT) BEFORE unlinking journalFile + fsync parent.
    let backupConfirmedGone = false;
    try {
      doRmBackup(backupDir);
      backupConfirmedGone = isPathAbsentEnoent(backupDir);
    } catch {
      // Post-committed backup cleanup error MUST NOT fail an already-published patch;
      // retain durable phase="committed" journal + committed.seal so next recovery verifies (dev, ino) and finishes cleanup!
      backupConfirmedGone = false;
    }

    if (backupConfirmedGone) {
      cleanupOrphanedJournalTmps(canonicalTxDir);
      try {
        fsyncDirStrict(parentDir, opts.fsyncDirFn);
        unlinkRollingBackSlotBestEffort(rawTxDir);
        // R17-01 (A1 #3 / A2 #2): Keep `committed.seal` intact until AFTER `journal.json` is unlinked
        // AND `rawTxDir` is fsynced, then unlink `committed.seal` and fsync `rawTxDir` again!
        doUnlinkJournal(journalFile);
        fsyncDirStrict(rawTxDir, opts.fsyncDirFn);
        unlinkCommittedSealBestEffort(rawTxDir);
        fsyncDirStrict(rawTxDir, opts.fsyncDirFn);
      } catch {
        // Next call sees either committed journal+valid seal OR orphan seal (if journal was already unlinked)
        // and finishes cleanup idempotently while preserving `new_tree`.
      }
      tryRemoveEmptyTxDir(canonicalTxDir, parentDir);
    }
  } finally {
    if (existsSync(stagePublishDir)) {
      try {
        rmSync(stagePublishDir, { recursive: true, force: true });
      } catch {
        // best-effort cleanup of unpublished staging tree
      }
    }
    if (journalWritten && !movedTargetToBackup && !publishedNewTarget && !rollbackFailed && existsSync(journalFile)) {
      try {
        unlinkRollingBackSlotBestEffort(rawTxDir);
        unlinkSync(journalFile);
      } catch {
        // ignore
      }
    }
    if (!rollbackFailed) {
      cleanupOrphanedJournalTmps(canonicalTxDir);
      tryRemoveEmptyTxDir(canonicalTxDir, parentDir);
    }
  }
}

/**
 * Applies fixture patches cumulatively in ascending numeric `step-<k>.diff` order
 * using a temporary external GIT_DIR and private staging work tree, leaving `dir` without `.git`
 * and byte-for-byte unchanged at the last verified step if any step fails mid-way (R6-04 / A2-5).
 * Public entry unconditionally checks `base_tree` against strictly validated `fixtures/TRUSTED.lock`
 * (never accepting caller-supplied base-tree overrides, R8-05 / A1 C4 / A2 Imp #2) and confines
 * every patch to `fixtures/<fixture>/scenarios/<scenario>/step-<k>.diff`.
 */
export function applyFixturePatches(
  dir: string,
  patchPaths: readonly string[],
  options?: ApplyFixturePatchesOptions,
): AppliedPatchStep[] {
  return applyFixturePatchesInternal(dir, patchPaths, options, undefined);
}

/**
 * Internal static-lock helper for computing candidate `trusted_trees` in `fixtures-lock.ts` BEFORE
 * `TRUSTED.lock` is issued (R8-05 / A1 C4). MUST NOT be re-exported from `src/intake/index.ts`.
 */
export function applyFixturePatchesForStaticLock(
  dir: string,
  patchPaths: readonly string[],
  options: InternalStaticLockApplyPatchesOptions,
): AppliedPatchStep[] {
  if (typeof options.expectedBaseTree !== "string" || !/^[0-9a-f]{40}$/.test(options.expectedBaseTree)) {
    throw new Error(`tree_mismatch: invalid static expectedBaseTree (${String(options.expectedBaseTree)})`);
  }
  return applyFixturePatchesInternal(dir, patchPaths, options, options.expectedBaseTree);
}

function applyFixturePatchesInternal(
  dir: string,
  patchPaths: readonly string[],
  options: ApplyFixturePatchesOptions | undefined,
  staticExpectedBaseTree: string | undefined,
): AppliedPatchStep[] {
  const absDir = resolve(dir);
  const parentDir = dirname(absDir);
  const targetBase = basename(absDir);
  assertNoUntrustedSymlinkInAncestors(parentDir);
  if (!existsSync(parentDir)) {
    throw new Error(`directory does not exist: ${absDir}`);
  }

  const isDisposableStaticLockCalc = staticExpectedBaseTree !== undefined;
  const releaseTargetLock = isDisposableStaticLockCalc
    ? () => undefined
    : acquirePatchTargetLock(
        parentDir,
        targetBase,
        options?.lockTimeoutMs ?? DEFAULT_PATCH_LOCK_TIMEOUT_MS,
      );
  try {
    if (!isDisposableStaticLockCalc) {
      const recoveryGit = resolveCanonicalTrustedGit([absDir], options?.gitBin);
      // Auto-recover any interrupted swap (between rename #1 & #2, OR post-rename #2 via old_tree/new_tree)
      // BEFORE checking absDir existence (R8-04 / R9-04 / A1 C3 / A2 #5).
      recoverInterruptedPatchSwap(
        parentDir,
        absDir,
        targetBase,
        {
          gitBin: recoveryGit.gitBin,
          pathEnv: recoveryGit.trustedGitDir,
        },
        options?.fsyncFileFn,
        options?.fsyncDirFn,
        options?.unlinkJournalFn,
        options?.rmAbandonedNewTreeFn,
      );
    }

    if (!existsSync(absDir)) {
      throw new Error(`directory does not exist: ${absDir}`);
    }
    if (existsSync(join(absDir, ".git"))) {
      throw new Error(`git metadata not allowed: ${join(absDir, ".git")}`);
    }
    scanSourceTreeSafety(absDir, absDir);

  if (patchPaths.length === 0) {
    throw new Error("invalid patch list: at least one patch is required");
  }

  const rt = (
    globalThis as {
      process?: {
        env?: Record<string, string | undefined>;
        cwd?: () => string;
      };
    }
  ).process;
  const envFixturesRoot = rt?.env?.["CIMEDIC_FIXTURES_ROOT"];
  const envFixturesResolved =
    typeof envFixturesRoot === "string" && envFixturesRoot.trim().length > 0
      ? resolve(rt?.cwd?.() ?? DEFAULT_REPO_ROOT, envFixturesRoot.trim())
      : undefined;
  const fixturesRoot = resolve(
    options?.fixturesRoot ??
      (options?.repoRoot !== undefined
        ? join(resolve(options.repoRoot), "fixtures")
        : (envFixturesResolved ?? join(DEFAULT_REPO_ROOT, "fixtures"))),
  );
  const repoRoot = resolve(
    options?.repoRoot ??
      (options?.fixturesRoot !== undefined || envFixturesResolved !== undefined
        ? dirname(fixturesRoot)
        : DEFAULT_REPO_ROOT),
  );
  if (!existsSync(fixturesRoot)) {
    throw new Error(`untrusted fixtures root: ${fixturesRoot}`);
  }
  const canonicalFixtures = realpathSync(fixturesRoot);
  // R23-06: public apply paths pin one verified lock view; internal static-lock hash calculations keep the
  // prior on-demand loads so held-empty `expected:{}` staging locks do not fail strict validation.
  const trustedLockSnapshot = isDisposableStaticLockCalc
    ? undefined
    : loadTrustedLock(canonicalFixtures, options?.trustedLockLoadObserver);

  const tempRoot = mkdtempSync(join(tmpdir(), "cimedic-patch-git-"));
  try {
    const forbiddenGitRoots = [canonicalFixtures, absDir, tempRoot];
    const { gitBin, trustedGitDir } = resolveCanonicalTrustedGit(forbiddenGitRoots, options?.gitBin);
    // Include canonical `/bin` alongside `trustedGitDir` (both root-owned system dirs) for POSIX git helpers.
    const pathEnv = trustedGitDir === "/bin" ? "/bin" : `${trustedGitDir}:/bin`;

    const repoParent = join(tempRoot, "repo");
    const homeDir = join(tempRoot, "home");
    const indexFile = join(tempRoot, "index");
    const stageDir = join(tempRoot, "stage");

    // Stage a private copy of `absDir` so mid-step failures NEVER leave unverified mutations in `absDir` (R6-04 / A2-5).
    copyRegularTree(absDir, stageDir);

    const init = spawnSync(
      gitBin,
      ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "init", "--quiet", repoParent],
      {
        encoding: "utf8",
        env: {
          PATH: pathEnv,
          HOME: homeDir,
          LANG: "C",
          GIT_CONFIG_NOSYSTEM: "1",
          GIT_CONFIG_GLOBAL: "/dev/null",
        },
      },
    );
    if (init.status !== 0) {
      throw new Error(`git init failed: ${init.stderr}`);
    }

    const gitDir = join(repoParent, ".git");
    const env = cleanGitEnv(stageDir, gitDir, indexFile, homeDir, pathEnv);
    const git = (args: string[]) =>
      spawnSync(gitBin, ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", stageDir, ...args], {
        encoding: "utf8",
        env,
      });

    const add = git(["add", "-A", "-f", "."]);
    if (add.status !== 0) {
      throw new Error(`git add failed: ${add.stderr}`);
    }
    const baseWrite = git(["write-tree"]);
    if (baseWrite.status !== 0) {
      throw new Error(`git write-tree failed: ${baseWrite.stderr}`);
    }
    const baseTree = baseWrite.stdout.trim();

    // R51 2-arg contract: resolve `scenarios/<scenario>/step-<k>.diff` against fixtures/TRUSTED.lock
    // using the verified work directory's base_tree when `options?.patchBaseDir` is omitted (A1 #7 / A2 C8).
    let effectivePatchBaseDir = options?.patchBaseDir;
    let resolvedLockBaseTree: string | undefined;
    if (effectivePatchBaseDir === undefined) {
      const bound = resolveFixtureFromRelativePatches(patchPaths, canonicalFixtures, baseTree, trustedLockSnapshot);
      if (bound !== null) {
        effectivePatchBaseDir = join(canonicalFixtures, bound.fixtureName);
        resolvedLockBaseTree = bound.baseTree;
      }
    }

    const validated = resolveAndValidatePatches(patchPaths, canonicalFixtures, effectivePatchBaseDir, repoRoot);
    const requiredBaseTree =
      staticExpectedBaseTree ??
      resolvedLockBaseTree ??
      lookupTrustedBaseTreeFromLock(
        trustedLockSnapshot ?? loadTrustedLock(canonicalFixtures),
        validated.fixtureName,
        validated.scenarioId,
      );

    if (baseTree !== requiredBaseTree) {
      throw new Error(`tree_mismatch: expected ${requiredBaseTree}, got ${baseTree}`);
    }

    // R22-01 (A1 #2): the public entry verifies EVERY step's produced tree against the issued
    // trusted_trees BEFORE publishing; internal disposable static-lock calculations never publish.
    const trustedStepTrees = isDisposableStaticLockCalc
      ? undefined
      : lookupTrustedStepTreesFromLock(
          trustedLockSnapshot ?? loadTrustedLock(canonicalFixtures),
          validated.fixtureName,
          validated.scenarioId,
        );

    const results: AppliedPatchStep[] = [];
    let currentCommittedTree = baseTree;
    for (let i = 0; i < validated.ordered.length; i += 1) {
      const entry = validated.ordered[i]!;
      const check = git(["apply", "--check", "--index", entry.abs]);
      if (check.status !== 0) {
        throw new Error(`patch failed at step ${i + 1} (${entry.orig}): ${check.stderr.trim()}`);
      }
      const apply = git(["apply", "--index", entry.abs]);
      if (apply.status !== 0) {
        throw new Error(`patch apply failed at step ${i + 1} (${entry.orig}): ${apply.stderr.trim()}`);
      }
      const written = git(["write-tree"]);
      if (written.status !== 0) {
        throw new Error(`git write-tree failed after step ${i + 1}: ${written.stderr}`);
      }
      const tree = written.stdout.trim();
      if (!/^[0-9a-f]{40}$/.test(tree)) {
        throw new Error(`invalid git tree hash: ${tree}`);
      }
      // R22-01 (A1 #2): reject a drifted-but-cleanly-applied patch BEFORE any publish/swap so `absDir`
      // stays byte-for-byte at base_tree (step 1) or the last verified trusted tree (step i+1).
      if (trustedStepTrees !== undefined && !(i < trustedStepTrees.length && trustedStepTrees[i] === tree)) {
        throw new Error(
          `tree_mismatch: step ${i + 1} produced untrusted tree ${tree} (expected ${trustedStepTrees[i] ?? "none"})`,
        );
      }
      // Re-verify staged tree safety and publish via transactional fresh-inode directory swap (R7-03 / R9-04 / A1 C3 / A2 #5).
      // Internal disposable static-lock hash calculations never publish back to `plainWork` (immediately deleted by fixtures-lock.ts).
      scanSourceTreeSafety(stageDir, absDir);
      if (!isDisposableStaticLockCalc) {
        // If a prior step's post-commit journal unlink or backup cleanup failed transiently, reconcile it before step i+1.
        if (i > 0 && existsSync(patchTxDirPath(realpathSync(parentDir), targetBase))) {
          recoverInterruptedPatchSwap(parentDir, absDir, targetBase, { gitBin, pathEnv });
        }
        publishVerifiedStageTransactionally(stageDir, absDir, {
          oldTree: currentCommittedTree,
          newTree: tree,
          maxFileBytes: options?.maxFileBytes ?? DEFAULT_MAX_STAGE_FILE_BYTES,
          maxTotalBytes: options?.maxTotalBytes ?? DEFAULT_MAX_STAGE_TOTAL_BYTES,
          ...(options?.beforePublishSwapHook ? { beforePublishSwapHook: options.beforePublishSwapHook } : {}),
          ...(options?.renameFn ? { renameFn: options.renameFn } : {}),
          ...(options?.rollbackRenameFn ? { rollbackRenameFn: options.rollbackRenameFn } : {}),
          ...(options?.rmBackupFn ? { rmBackupFn: options.rmBackupFn } : {}),
          ...(options?.unlinkJournalFn ? { unlinkJournalFn: options.unlinkJournalFn } : {}),
          ...(options?.rmAbandonedNewTreeFn ? { rmAbandonedNewTreeFn: options.rmAbandonedNewTreeFn } : {}),
          ...(options?.writeCommittedJournalFn ? { writeCommittedJournalFn: options.writeCommittedJournalFn } : {}),
          ...(options?.fsyncFileFn ? { fsyncFileFn: options.fsyncFileFn } : {}),
          ...(options?.fsyncDirFn ? { fsyncDirFn: options.fsyncDirFn } : {}),
        });
      }
      currentCommittedTree = tree;
      results.push({ step: i + 1, diff: entry.orig, tree });
    }
    return results;
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
  } finally {
    releaseTargetLock();
  }
}
