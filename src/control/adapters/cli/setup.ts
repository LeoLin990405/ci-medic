// C8-QS-02: `npm run setup` helper — initializes `.env` safely with atomic mode 0600 replacement,
// dirfd-anchored non-blocking bounded reads, process-lifetime kernel lock, and dedicated `.env.tmp-*` staging.
import { randomInt } from "node:crypto";
import {
  closeSync,
  constants as fsConstants,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  unlinkSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  isSymlinkPath,
  readRegularFileAnchored,
  statVerifiedDirectory,
  withAnchoredDirHandle,
  writeFileAtomicConfined,
  type DirIdentity,
} from "./safe-path.js";

const ALPHANUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
const MAX_ENV_FILE_BYTES = 256 * 1024;
const IN_PROCESS_ENV_LOCK_INODES = new Set<string>();

export interface SetupOptions {
  repoDir: string;
  examplePath?: string;
  envPath?: string;
  /** Optional test hook invoked immediately after acquiring the setup lock and before reading `.env` / `.env.example`. */
  onAfterLockBeforeRead?: () => void;
  /** Optional test hook invoked right after writing the atomic `.env.tmp-*` file and before renaming it to `.env`. */
  onBeforeRename?: () => void;
}

export interface SetupResult {
  ok: boolean;
  message: string;
  envPath: string;
}

function randomAlnum(length: number): string {
  let out = "";
  for (let i = 0; i < length; i += 1) {
    out += ALPHANUM.charAt(randomInt(0, ALPHANUM.length));
  }
  return out;
}

type NodeParseEnvFn = (content: string) => Record<string, string | undefined>;

function getNodeParseEnv(): NodeParseEnvFn | null {
  try {
    const getBuiltin = (process as unknown as { getBuiltinModule?: (id: string) => unknown }).getBuiltinModule;
    if (typeof getBuiltin !== "function") return null;
    const utilMod = getBuiltin("node:util") as { parseEnv?: unknown } | undefined;
    return typeof utilMod?.parseEnv === "function" ? (utilMod.parseEnv as NodeParseEnvFn) : null;
  } catch {
    return null;
  }
}

/**
 * R15-04 (A1 C3 / A2 #4): Parse a dotenv-formatted file using Node's native `util.parseEnv`
 * semantics (matching `node --env-file-if-exists=.env` identically for unquoted `#` inline
 * comments, `export ` prefixes, single/double/backtick quotes, and escapes), returning a plain
 * `Record<string, string>`. Falls back to a Node-dotenv-compatible parser if `parseEnv` is absent.
 */
export function parseEnvFile(text: string): Record<string, string> {
  const nativeParseEnv = getNodeParseEnv();
  if (nativeParseEnv) {
    const parsed = nativeParseEnv(text);
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === "string") out[k] = v;
    }
    return out;
  }

  const out: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    let line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    if (line.startsWith("export ")) {
      line = line.slice("export ".length).trimStart();
    }
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (key.length === 0) continue;
    const rawVal = line.slice(eq + 1).trimStart();
    if (rawVal.startsWith('"') || rawVal.startsWith("'") || rawVal.startsWith("`")) {
      const quote = rawVal.charAt(0);
      const end = rawVal.indexOf(quote, 1);
      const val = end >= 1 ? rawVal.slice(1, end) : rawVal.slice(1);
      out[key] = quote === '"' ? val.replace(/\\n/g, "\n").replace(/\\r/g, "\r").replace(/\\t/g, "\t") : val;
      continue;
    }
    const hashIdx = rawVal.indexOf("#");
    out[key] = (hashIdx >= 0 ? rawVal.slice(0, hashIdx) : rawVal).trim();
  }
  return out;
}

const ENV_ASSIGN_LINE_RE = /^(\s*)(export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=(.*)$/;

/**
 * R16-04 (A2 #6): Pre-write verification of a candidate `.env` text using the exact same Node dotenv
 * `parseEnvFile` parser before atomic replacement. Verifies:
 * 1. Every previously non-empty key in `beforeParsed` retains its exact original value.
 * 2. Every newly filled key in `filledKeys` parses to its exact expected non-empty value.
 */
export function verifyEnvWriteCandidate(
  beforeParsed: Record<string, string>,
  expectedValues: Record<string, string>,
  filledKeys: readonly string[],
  candidateText: string,
): { ok: true } | { ok: false; error: string } {
  const afterParsed = parseEnvFile(candidateText);
  for (const [k, origVal] of Object.entries(beforeParsed)) {
    if (origVal.length > 0 && afterParsed[k] !== origVal) {
      return {
        ok: false,
        error: `refusing to write .env: pre-write verification detected mutation of existing key ${k}`,
      };
    }
  }
  for (const k of filledKeys) {
    const expectedVal = expectedValues[k] ?? "";
    if (expectedVal.length === 0 || afterParsed[k] !== expectedVal) {
      return {
        ok: false,
        error: `refusing to write .env: pre-write verification failed for initialized key ${k}`,
      };
    }
  }
  return { ok: true };
}

/**
 * R16-04 (A2 #6): Update the LAST effective empty dotenv assignment for `key` (matching `export KEY=`,
 * `KEY=`, `KEY=""`, `export KEY= # comment`, etc.) without overwriting any earlier non-empty line or
 * mutating multiline quoted values of other keys. Re-parses the full candidate lines with `parseEnvFile`
 * to guarantee the in-place replacement takes effect cleanly; otherwise appends `${key}=${value}` at EOF.
 */
function setKeyInLines(
  lines: string[],
  key: string,
  value: string,
  preservedValues: Record<string, string>,
): void {
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const rawLine = lines[i] ?? "";
    const m = ENV_ASSIGN_LINE_RE.exec(rawLine);
    if (!m || m[3] !== key) continue;

    // Never overwrite an earlier line that itself defines a non-empty value for `key`.
    const singleParsed = parseEnvFile(`${rawLine}\n`);
    const singleVal = singleParsed[key];
    if (typeof singleVal === "string" && singleVal.length > 0) continue;

    const indent = m[1] ?? "";
    const exportPrefix = m[2] ? "export " : "";
    const trialLines = [...lines];
    trialLines[i] = `${indent}${exportPrefix}${key}=${value}`;
    const trialParsed = parseEnvFile(`${trialLines.join("\n")}\n`);
    if (trialParsed[key] !== value) continue;

    let preservesAll = true;
    for (const [k, origVal] of Object.entries(preservedValues)) {
      if (k === key || origVal.length === 0) continue;
      if (trialParsed[k] !== origVal) {
        preservesAll = false;
        break;
      }
    }
    if (!preservesAll) continue;

    lines[i] = trialLines[i]!;
    return;
  }
  lines.push(`${key}=${value}`);
}

function fillRoleTokens(
  lines: string[],
  current: Record<string, string>,
  filledKeys: string[],
  preservedValues: Record<string, string>,
): void {
  const tokenKeys = ["CIMEDIC_TOKEN_VIEWER", "CIMEDIC_TOKEN_OPERATOR", "CIMEDIC_TOKEN_ADMIN"] as const;
  const usedTokens = new Set<string>();
  for (const key of tokenKeys) {
    const existing = current[key];
    if (existing && existing.length > 0) usedTokens.add(existing);
  }
  for (const key of tokenKeys) {
    const existing = current[key];
    if (existing && existing.length > 0) continue;
    let candidate = randomAlnum(48);
    while (usedTokens.has(candidate)) candidate = randomAlnum(48);
    usedTokens.add(candidate);
    current[key] = candidate;
    setKeyInLines(lines, key, candidate, preservedValues);
    preservedValues[key] = candidate;
    filledKeys.push(key);
  }
}

function fillPostgresCredentials(
  lines: string[],
  current: Record<string, string>,
  filledKeys: string[],
  preservedValues: Record<string, string>,
): void {
  for (const pgKey of ["PG_OWNER_PASSWORD", "PG_APP_PASSWORD"] as const) {
    const existing = current[pgKey];
    if (existing && existing.length > 0) continue;
    const pw = randomAlnum(32);
    current[pgKey] = pw;
    setKeyInLines(lines, pgKey, pw, preservedValues);
    preservedValues[pgKey] = pw;
    filledKeys.push(pgKey);
  }

  if (!current["DATABASE_URL"] || current["DATABASE_URL"].length === 0) {
    const url = `postgres://cimedic_app:${current["PG_APP_PASSWORD"] ?? ""}@127.0.0.1:55433/cimedic`;
    current["DATABASE_URL"] = url;
    setKeyInLines(lines, "DATABASE_URL", url, preservedValues);
    preservedValues["DATABASE_URL"] = url;
    filledKeys.push("DATABASE_URL");
  }

  if (!current["MIGRATION_DATABASE_URL"] || current["MIGRATION_DATABASE_URL"].length === 0) {
    const url = `postgres://cimedic_owner:${current["PG_OWNER_PASSWORD"] ?? ""}@127.0.0.1:55433/cimedic`;
    current["MIGRATION_DATABASE_URL"] = url;
    setKeyInLines(lines, "MIGRATION_DATABASE_URL", url, preservedValues);
    preservedValues["MIGRATION_DATABASE_URL"] = url;
    filledKeys.push("MIGRATION_DATABASE_URL");
  }
}

/**
 * R13-06 (A2 #6): Acquire a process-lifetime OS exclusive kernel lock (`${envFileName}.flock`)
 * strictly inside the `(dev, ino)`-pinned parent directory handle (`withAnchoredDirHandle`).
 * Uses kernel `fcntl(F_SETLK, F_WRLCK)` via built-in `node:sqlite` `BEGIN EXCLUSIVE` (`busy_timeout=0`,
 * `journal_mode=MEMORY`) paired with an in-process inode guard so:
 * - Concurrent live runs (cross-process or same-process) fail immediately with `.env setup already in progress`.
 * - A `SIGKILL` or crash immediately releases the OS lock on process exit, never wedging subsequent retries.
 * - Symlinks, FIFOs, hardlinks, and group/world-accessible lock files are rejected non-blocking.
 */
function acquireEnvLock(
  envDir: string,
  boundEnvDir: DirIdentity,
  envFileName: string,
): { ok: true; release: () => void } | { ok: false; error: string } {
  const flockName = envFileName.startsWith(".") ? `${envFileName}.flock` : `.${envFileName}.flock`;
  const legacyLockName = `${envFileName}.lock`;

  const anchored = withAnchoredDirHandle(
    envDir,
    [],
    { expectedRootDir: boundEnvDir, createMissing: false },
    ({
      rel,
      dirFd,
    }): { ok: true; db: DatabaseSync; inodeKey: string } | { ok: false; error: string } => {
      const flockRef = rel(flockName);
      const legacyRef = rel(legacyLockName);
      if (isSymlinkPath(legacyRef)) {
        return { ok: false, error: "symlink not allowed on .env.lock" };
      }
      if (isSymlinkPath(flockRef)) {
        return { ok: false, error: `symlink not allowed on ${flockName}` };
      }

      const createFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;
      try {
        const fd = openSync(flockRef, createFlags, 0o600);
        try {
          fsyncSync(fd);
        } finally {
          closeSync(fd);
        }
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code !== "EEXIST") {
          return {
            ok: false,
            error: `failed creating ${flockName}: ${err instanceof Error ? err.message : "unknown"}`,
          };
        }
      }

      const getUidFn = (process as unknown as { getuid?: () => number }).getuid;
      const currentUid = typeof getUidFn === "function" ? BigInt(getUidFn()) : null;
      let stBefore: { dev: bigint; ino: bigint };
      let checkFd = -1;
      try {
        checkFd = openSync(
          flockRef,
          fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0),
        );
        const st = fstatSync(checkFd, { bigint: true });
        if (!st.isFile() || st.nlink !== 1n) {
          return { ok: false, error: `${flockName} must be a regular single-link file` };
        }
        if (currentUid !== null && st.uid !== currentUid) {
          return { ok: false, error: `${flockName} is not owned by current user` };
        }
        if ((st.mode & 0o077n) !== 0n) {
          return { ok: false, error: `${flockName} has group/other permissions` };
        }
        stBefore = { dev: st.dev, ino: st.ino };
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === "ELOOP") {
          return { ok: false, error: `symlink not allowed on ${flockName}` };
        }
        return { ok: false, error: `cannot stat ${flockName}` };
      } finally {
        if (checkFd >= 0) {
          try {
            closeSync(checkFd);
          } catch {
            // ignore
          }
        }
      }

      const inodeKey = `${stBefore.dev.toString()}:${stBefore.ino.toString()}`;
      if (IN_PROCESS_ENV_LOCK_INODES.has(inodeKey)) {
        return { ok: false, error: ".env setup already in progress" };
      }
      IN_PROCESS_ENV_LOCK_INODES.add(inodeKey);

      let db: DatabaseSync | null = null;
      try {
        db = new DatabaseSync(flockRef);
        db.exec("PRAGMA journal_mode=MEMORY; PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;");

        const stAfter = lstatSync(flockRef, { bigint: true });
        if (
          stAfter.isSymbolicLink() ||
          !stAfter.isFile() ||
          stAfter.nlink !== 1n ||
          stAfter.dev !== stBefore.dev ||
          stAfter.ino !== stBefore.ino
        ) {
          throw new Error(`${flockName} inode changed during lock acquisition`);
        }
      } catch (err) {
        if (db) {
          try {
            db.exec("ROLLBACK;");
          } catch {
            // ignore if transaction was not started
          }
          try {
            db.close();
          } catch {
            // ignore
          }
        }
        IN_PROCESS_ENV_LOCK_INODES.delete(inodeKey);
        const msg = err instanceof Error ? err.message : "";
        if (/locked|busy/i.test(msg)) {
          return { ok: false, error: ".env setup already in progress" };
        }
        return { ok: false, error: `failed acquiring setup OS lock: ${msg || "unknown"}` };
      }

      // Now that we hold the exclusive OS kernel lock, reclaim any stale legacy `.env.lock` regular file
      // left behind by a crashed pre-R13 run without following symlinks.
      try {
        const lst = lstatSync(legacyRef, { bigint: true });
        if (!lst.isSymbolicLink() && lst.isFile()) {
          unlinkSync(legacyRef);
          try {
            fsyncSync(dirFd);
          } catch {
            // best-effort directory fsync
          }
        }
      } catch {
        // ENOENT is normal
      }

      return { ok: true, db, inodeKey };
    },
  );

  if (!anchored.ok) {
    return { ok: false, error: anchored.error };
  }
  if (!anchored.value.ok) {
    return anchored.value;
  }

  const { db, inodeKey } = anchored.value;
  let released = false;
  return {
    ok: true,
    release: () => {
      if (released) return;
      released = true;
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
      IN_PROCESS_ENV_LOCK_INODES.delete(inodeKey);
    },
  };
}

/**
 * Create `.env` from `.env.example` if absent, fill ONLY empty role tokens (48-char distinct)
 * and Postgres passwords (32-char `[A-Za-z0-9]`), derive local Postgres URLs when empty,
 * reject symlinks & FIFOs via dirfd-anchored non-blocking reads, hold a process-lifetime kernel lock,
 * atomically replace via a `0600` `.env.tmp-*` staging file, and NEVER print any secret value.
 */
export function runSetup(opts: SetupOptions): SetupResult {
  const envPath = opts.envPath ?? join(opts.repoDir, ".env");
  const examplePath = opts.examplePath ?? join(opts.repoDir, ".env.example");
  const envAbs = resolve(envPath);
  const exampleAbs = resolve(examplePath);
  const envDir = dirname(envAbs);
  const envFileName = basename(envAbs);
  const exampleDir = dirname(exampleAbs);
  const exampleFileName = basename(exampleAbs);

  if (!envFileName || envFileName === "." || envFileName === "..") {
    return { ok: false, message: "invalid .env target path", envPath };
  }
  if (!exampleFileName || exampleFileName === "." || exampleFileName === "..") {
    return { ok: false, message: "invalid .env.example path", envPath };
  }

  const envDirStat = statVerifiedDirectory(envDir);
  if (!envDirStat.ok) {
    return { ok: false, message: envDirStat.error, envPath };
  }
  const boundEnvDir: DirIdentity = { dev: envDirStat.dev, ino: envDirStat.ino };

  let boundExampleDir: DirIdentity | undefined;
  if (exampleDir === envDir) {
    boundExampleDir = boundEnvDir;
  } else {
    const exDirStat = statVerifiedDirectory(exampleDir);
    if (exDirStat.ok) {
      boundExampleDir = { dev: exDirStat.dev, ino: exDirStat.ino };
    } else if (exDirStat.error.includes("symlink")) {
      return { ok: false, message: exDirStat.error, envPath };
    }
  }

  if (isSymlinkPath(envAbs)) {
    return { ok: false, message: "symlink not allowed for .env", envPath };
  }
  if (isSymlinkPath(exampleAbs)) {
    return { ok: false, message: "symlink not allowed for .env.example", envPath };
  }

  const lock = acquireEnvLock(envDir, boundEnvDir, envFileName);
  if (!lock.ok) {
    return { ok: false, message: lock.error, envPath };
  }

  try {
    opts.onAfterLockBeforeRead?.();

    // R13-06 (A2 #6): Single dirfd-anchored, non-blocking (`O_NOFOLLOW | O_NONBLOCK`), bounded regular-file
    // reads for BOTH `.env` and `.env.example` — eliminating FIFO hangs and check-to-open symlink TOCTOU!
    let content: string;
    const envRead = readRegularFileAnchored(envDir, envFileName, {
      expectedDir: boundEnvDir,
      maxBytes: MAX_ENV_FILE_BYTES,
    });
    if (envRead.status === "ok") {
      content = envRead.text;
    } else if (envRead.status === "error") {
      return { ok: false, message: envRead.error, envPath };
    } else {
      if (!boundExampleDir) {
        return { ok: false, message: ".env.example not found", envPath };
      }
      const exRead = readRegularFileAnchored(exampleDir, exampleFileName, {
        expectedDir: boundExampleDir,
        maxBytes: MAX_ENV_FILE_BYTES,
      });
      if (exRead.status === "ok") {
        content = exRead.text;
      } else if (exRead.status === "missing") {
        return { ok: false, message: ".env.example not found", envPath };
      } else {
        return { ok: false, message: exRead.error, envPath };
      }
    }

    const lines = content.replace(/\r\n/g, "\n").split("\n");
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    const current = parseEnvFile(content);
    const beforeParsed: Record<string, string> = { ...current };
    const preservedValues: Record<string, string> = { ...current };
    const filledKeys: string[] = [];

    fillRoleTokens(lines, current, filledKeys, preservedValues);
    fillPostgresCredentials(lines, current, filledKeys, preservedValues);

    const nextText = `${lines.join("\n")}\n`;
    const verifyRes = verifyEnvWriteCandidate(beforeParsed, current, filledKeys, nextText);
    if (!verifyRes.ok) {
      return { ok: false, message: verifyRes.error, envPath };
    }
    const tempPrefix = envFileName.startsWith(".") ? `${envFileName}.tmp-` : `.${envFileName}.tmp-`;
    const writeRes = writeFileAtomicConfined(envDir, envFileName, nextText, {
      mode: 0o600,
      fsync: true,
      expectedRootDir: boundEnvDir,
      expectedParentDir: boundEnvDir,
      tempPrefix,
      ...(opts.onBeforeRename ? { onBeforeRename: opts.onBeforeRename } : {}),
    });
    if (!writeRes.ok) {
      return { ok: false, message: writeRes.error, envPath };
    }

    const summary =
      filledKeys.length === 0
        ? "setup complete: .env already initialized (mode 0600)"
        : `setup complete: initialized ${filledKeys.join(", ")} in .env (mode 0600)`;
    return { ok: true, message: summary, envPath };
  } finally {
    lock.release();
  }
}
