// Host-side Git VCS adapter & snapshot evaluator (design D-2, D-4; C6-INT-01, C6-INT-02, C6-TR-06).
// Always disables system/global git config, hooks, and fsmonitor. Never writes git objects before snapshot judgement.
import { spawnSync } from "node:child_process";
import * as nodeCrypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { redact } from "../../../shared-kernel/index.js";
import { defaultScopePermits } from "../../domain/scope-matcher.js";
import {
  judgeSnapshot,
  MAX_OUT_OF_SCOPE_ENTRIES,
  MAX_SNAPSHOT_FILE_BYTES,
  MAX_SNAPSHOT_FILES,
  MAX_SNAPSHOT_TOTAL_BYTES,
  type SnapshotChangeFact,
} from "../../domain/snapshot-policy.js";
import type { CommitSnapshotResult, FileDiffStat, SnapshotEntry, TreeEntry, Vcs } from "../../ports/vcs.js";
import { preflightVerifiedPythonBinary, resolveVerifiedPythonBinary } from "../preflight.js";
import {
  assertNoSymlinkAncestorsWithin,
  assertSafeSingleSegmentId,
  ensureSafeDirWithin,
  pinVerifiedDirFdWithin,
  readBoundedRegularFileWithin,
  safeRmWithin,
  writeExclusivePinnedFileWithin,
} from "../fs/safe-fs.js";

const { createHash, randomBytes } = nodeCrypto as unknown as {
  readonly createHash: (algorithm: string) => {
    update(data: string | Uint8Array): { digest(encoding: "hex"): string };
  };
  readonly randomBytes: (size: number) => { toString(encoding: "hex"): string };
};

// R19-01 (Auditor 1 #1 / Auditor 2 #1 / C6-INT-01, C6-INT-02, C6-TR-06, D-2, D-4):
// EVERY host git subprocess is isolated from system config, global/user config, gitattributes, an
// inherited HOME, hooks, external diff / textconv drivers, and network transports. Git object and ref
// construction NEVER happens through a path that a same-UID `write_confinement="none"` process can swap
// between verification and the first write: objects are built inside a fresh private `0700` staging bare
// repository (linked to the verified repository by a read-only alternates file) and published into
// `<repo>.git` through descriptor-pinned writes only after every pinned descriptor is re-verified.
const BASE_GIT_ENV: Record<string, string> = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_ATTR_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  HOME: "",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};

const COMMIT_GIT_ENV: Record<string, string> = {
  ...BASE_GIT_ENV,
  GIT_AUTHOR_NAME: "CI Medic",
  GIT_AUTHOR_EMAIL: "cimedic@local",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_NAME: "CI Medic",
  GIT_COMMITTER_EMAIL: "cimedic@local",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};

const SAFE_GIT_FLAGS = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "core.autocrlf=false",
  "-c",
  "maintenance.auto=false",
  "-c",
  "gc.auto=0",
  "-c",
  "diff.external=",
  "-c",
  "diff.mnemonicPrefix=false",
  "-c",
  "protocol.allow=never",
  "-c",
  "protocol.file.allow=always",
];

// `git diff` MUST never shell out to an external diff driver or textconv filter, even when the
// repository-local config or attributes still define one.
const NO_EXTERNAL_DIFF_FLAGS = ["--no-ext-diff", "--no-textconv"];

function withNoExternalDiff(args: readonly string[]): string[] {
  const diffIdx = args.indexOf("diff");
  if (diffIdx === -1) return [...args];
  return [...args.slice(0, diffIdx + 1), ...NO_EXTERNAL_DIFF_FLAGS, ...args.slice(diffIdx + 1)];
}

const HELD_DIR_EXEC_PY = [
  "import os, sys",
  "os.fchdir(3)",
  "os.execvpe(sys.argv[1], sys.argv[1:], os.environ)",
].join("\n");

const HELD_DIR_WRITE_PY = [
  "import os, sys",
  "os.fchdir(3)",
  "nofollow = getattr(os, 'O_NOFOLLOW', 0)",
  "fd = os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_EXCL | nofollow, 0o600)",
  "try:",
  "    os.write(fd, sys.stdin.buffer.read())",
  "    os.fsync(fd)",
  "finally:",
  "    os.close(fd)",
].join("\n");

const HELD_DIR_REL_WRITE_PY = [
  "import os, sys",
  "os.fchdir(3)",
  "nofollow = getattr(os, 'O_NOFOLLOW', 0)",
  "dflags = os.O_RDONLY | os.O_DIRECTORY | nofollow",
  "rel = sys.argv[1]",
  "parts = [p for p in rel.split('/') if p]",
  "if not parts or any(p in ('.', '..') for p in parts):",
  "    raise SystemExit('unsafe name')",
  "parent = None",
  "owned = []",
  "try:",
  "    for seg in parts[:-1]:",
  "        try:",
  "            os.mkdir(seg, 0o700, dir_fd=parent) if parent is not None else os.mkdir(seg, 0o700)",
  "        except FileExistsError:",
  "            pass",
  "        nxt = os.open(seg, dflags, dir_fd=parent) if parent is not None else os.open(seg, dflags)",
  "        owned.append(nxt)",
  "        parent = nxt",
  "    leaf = parts[-1]",
  "    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | nofollow",
  "    fd = os.open(leaf, flags, 0o600, dir_fd=parent) if parent is not None else os.open(leaf, flags, 0o600)",
  "    try:",
  "        os.write(fd, sys.stdin.buffer.read())",
  "        os.fsync(fd)",
  "    finally:",
  "        os.close(fd)",
  "finally:",
  "    for d in reversed(owned):",
  "        try:",
  "            os.close(d)",
  "        except OSError:",
  "            pass",
].join("\n");

// Linux has no fchdir in Node. The child chdirs `/proc/self/fd/3` (the inherited
// directory descriptor) and then uses only relative names. The parent never passes
// a cwd path string, and never chdirs itself.
const LINUX_HELD_DIR_JS = [
  "'use strict';",
  "const { spawnSync } = require('child_process');",
  "const fs = require('fs');",
  "const op = process.argv[1];",
  "const nofollow = fs.constants.O_NOFOLLOW || 0;",
  "const oDir = fs.constants.O_DIRECTORY || 0;",
  "process.chdir('/proc/self/fd/3');",
  "function readStdin() { return fs.readFileSync(0); }",
  "function writeExclusive(name, bytes) {",
  "  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | nofollow;",
  "  const fd = fs.openSync(name, flags, 0o600);",
  "  try { fs.writeSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }",
  "}",
  "function openSeg(seg) {",
  "  try { fs.mkdirSync(seg, 0o700); } catch (err) { if (err.code !== 'EEXIST') throw err; }",
  "  const fd = fs.openSync(seg, fs.constants.O_RDONLY | oDir | nofollow);",
  "  process.chdir('/proc/self/fd/' + fd);",
  "  fs.closeSync(fd);",
  "}",
  "function writeAllFd(fd, buf) {",
  "  let off = 0;",
  "  while (off < buf.length) {",
  "    const n = fs.writeSync(fd, buf, off);",
  "    if (n <= 0) throw new Error('short write');",
  "    off += n;",
  "  }",
  "  if (typeof process.stdout.cork === 'function') { /* keep drain helpers discoverable */ }",
  "}",
  "if (op === 'write') {",
  "  writeExclusive(process.argv[2], readStdin());",
  "} else if (op === 'relwrite') {",
  "  const parts = String(process.argv[2] || '').split('/').filter(Boolean);",
  "  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..')) process.exit(1);",
  "  for (const seg of parts.slice(0, -1)) openSeg(seg);",
  "  writeExclusive(parts[parts.length - 1], readStdin());",
  "} else if (op === 'git') {",
  "  const input = readStdin();",
  "  const r = spawnSync(process.argv[2], process.argv.slice(3), {",
  "    env: process.env,",
  "    input,",
  "    encoding: 'buffer',",
  "    maxBuffer: 64 * 1024 * 1024,",
  "  });",
  "  // R28-03: drain full stdout/stderr before exit so >64KiB (and >1MiB) outputs are not truncated.",
  "  function drain(stream, buf) {",
  "    if (!buf || !buf.length) return;",
  "    let off = 0;",
  "    while (off < buf.length) {",
  "      const n = fs.writeSync(stream.fd, buf, off);",
  "      if (n <= 0) break;",
  "      off += n;",
  "    }",
  "  }",
  "  drain(process.stdout, r.stdout);",
  "  drain(process.stderr, r.stderr);",
  "  if (typeof process.stdout.destroySoon === 'function') process.stdout.destroySoon();",
  "  process.exitCode = r.status === null ? 1 : r.status;",
  "} else {",
  "  process.stderr.write('unknown held-dir op\\n');",
  "  process.exit(1);",
  "}",
].join("\n");

function runHeldDirNode(
  op: "write" | "relwrite" | "git",
  args: readonly string[],
  dirFd: number,
  input: string | Uint8Array | undefined,
  env?: Record<string, string>,
): { status: number | null; stdout: string; stderr: string } {
  return runSpawnSync(process.execPath, ["-e", LINUX_HELD_DIR_JS, op, ...args], {
    ...(input !== undefined ? { input } : { input: Buffer.alloc(0) }),
    ...(env ? { env } : {}),
    stdio: ["pipe", "pipe", "pipe", dirFd],
  });
}

function runSpawnSync(
  command: string,
  args: readonly string[],
  options: {
    input?: string | Uint8Array;
    env?: Record<string, string>;
    cwd?: string;
    stdio?: readonly ["pipe", "pipe", "pipe", number];
  },
): { status: number | null; stdout: string; stderr: string } {
  const run = spawnSync as unknown as (
    cmd: string,
    argv: readonly string[],
    opts: {
      input?: string | Uint8Array;
      env?: Record<string, string>;
      cwd?: string;
      encoding: "utf8";
      timeout: number;
      maxBuffer: number;
      stdio?: readonly ["pipe", "pipe", "pipe", number];
    },
  ) => { status: number | null; stdout: string; stderr: string };
  return run(command, args, {
    encoding: "utf8",
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
    ...options,
  });
}

/**
 * Run git against a directory the caller already holds open. A same-UID rename of the path
 * cannot redirect the write: Darwin fchdirs the fd, Linux chdirs `/proc/self/fd/N`.
 */
function writeBytesAtHeldDir(dirFd: number, name: string, bytes: Uint8Array): void {
  const py = verifiedPythonBinary();
  const res = py
    ? runSpawnSync(py, ["-c", HELD_DIR_WRITE_PY, name], {
        input: bytes,
        stdio: ["pipe", "pipe", "pipe", dirFd],
        env: { ...BASE_GIT_ENV },
      })
    : runHeldDirNode("write", [name], dirFd, bytes, { ...BASE_GIT_ENV });
  if (res.status !== 0) {
    throw new Error(`held write failed (${name}): ${(res.stderr ?? "").trim()}`);
  }
}

function writeRelFileAtHeldDir(dirFd: number, rel: string, bytes: Uint8Array): void {
  const py = verifiedPythonBinary();
  const res = py
    ? runSpawnSync(py, ["-c", HELD_DIR_REL_WRITE_PY, rel], {
        input: bytes,
        stdio: ["pipe", "pipe", "pipe", dirFd],
        env: { ...BASE_GIT_ENV },
      })
    : runHeldDirNode("relwrite", [rel], dirFd, bytes, { ...BASE_GIT_ENV });
  if (res.status !== 0) {
    throw new Error(`held rel write failed (${rel}): ${(res.stderr ?? "").trim()}`);
  }
}

function runGitAtDirFd(
  dirFd: number,
  args: readonly string[],
  options?: { input?: string | Uint8Array; env?: Record<string, string> },
): string {
  const gitArgs = [...SAFE_GIT_FLAGS, ...withNoExternalDiff(args)];
  const env = { ...(options?.env ?? BASE_GIT_ENV), GIT_DIR: "." };
  const py = verifiedPythonBinary();
  const res = py
    ? runSpawnSync(py, ["-c", HELD_DIR_EXEC_PY, "git", ...gitArgs], {
        env,
        stdio: ["pipe", "pipe", "pipe", dirFd],
        ...(options?.input !== undefined ? { input: options.input } : {}),
      })
    : runHeldDirNode("git", ["git", ...gitArgs], dirFd, options?.input, env);
  if (res.status !== 0) {
    throw new Error(`git ${args.slice(0, 3).join(" ")} failed (exit ${String(res.status)}): ${(res.stderr ?? "").trim()}`);
  }
  return res.stdout ?? "";
}

function runGitText(
  args: readonly string[],
  options?: { input?: string | Uint8Array; env?: Record<string, string>; cwd?: string },
): string {
  const res = spawnSync("git", [...SAFE_GIT_FLAGS, ...withNoExternalDiff(args)], {
    ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
    env: options?.env ?? BASE_GIT_ENV,
    encoding: "utf8",
    ...(options?.input !== undefined ? { input: options.input } : {}),
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.slice(0, 3).join(" ")} failed (exit ${String(res.status)}): ${res.stderr.trim()}`);
  }
  return res.stdout;
}

function runGitBytes(args: readonly string[], options?: { input?: Uint8Array }): Uint8Array {
  const res = spawnSync("git", [...SAFE_GIT_FLAGS, ...withNoExternalDiff(args)], {
    env: BASE_GIT_ENV,
    ...(options?.input !== undefined ? { input: options.input } : {}),
    timeout: 30_000,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (res.status !== 0) {
    const errText = res.stderr ? Buffer.from(res.stderr).toString("utf8").trim() : "";
    throw new Error(`git ${args.slice(0, 3).join(" ")} failed (exit ${String(res.status)}): ${errText}`);
  }
  return res.stdout ? new Uint8Array(res.stdout) : new Uint8Array(0);
}

interface Sha1Hasher {
  update(data: string | Uint8Array): Sha1Hasher;
  digest(encoding: "hex"): string;
}

function sha1Hasher(): Sha1Hasher {
  return createHash("sha1") as unknown as Sha1Hasher;
}

export interface GitVcsOptions {
  readonly dataDir?: string;
}

interface StatDevIno {
  readonly dev: number;
  readonly ino: number;
}

interface PinnedBareRepoIdentity {
  readonly dev: number;
  readonly ino: number;
  readonly objectsDev: number;
  readonly objectsIno: number;
  readonly realGitDir: string;
}

const MAX_GIT_CONFIG_BYTES = 64 * 1024;

const FORBIDDEN_GIT_CONFIG_KEYS = new Set([
  "hookspath",
  "fsmonitor",
  "sshcommand",
  "gitproxy",
  "askpass",
  "pager",
  "editor",
  "uploadpack",
  "receivepack",
  "textconv",
  "smudge",
  "clean",
  "helper",
]);

function captureStatDevIno(targetPath: string, expectedKind: "dir" | "file"): StatDevIno {
  let st: ReturnType<typeof fs.lstatSync>;
  try {
    st = fs.lstatSync(targetPath);
  } catch (err) {
    throw new Error(
      `REPO_LAYOUT_INVALID: cannot lstat ${targetPath}: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (st.isSymbolicLink()) {
    throw new Error(`ESCAPE_OR_SYMLINK: refusing symlink in git repository (${targetPath})`);
  }
  if (expectedKind === "dir" && !st.isDirectory()) {
    throw new Error(`REPO_LAYOUT_INVALID: expected directory at ${targetPath}`);
  }
  if (expectedKind === "file" && !st.isFile()) {
    throw new Error(`REPO_LAYOUT_INVALID: expected regular file at ${targetPath}`);
  }
  const raw = st as unknown as { dev?: unknown; ino?: unknown };
  if (typeof raw.dev !== "number" || typeof raw.ino !== "number") {
    throw new Error(`REPO_IDENTITY_UNAVAILABLE: missing (dev, ino) for ${targetPath}`);
  }
  return { dev: raw.dev, ino: raw.ino };
}

function validateGitConfigText(configText: string, configPath: string, requireBare: boolean): void {
  let currentSection = "";
  let sawCoreBareTrue = false;
  for (const rawLine of configText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    const secMatch = /^\[([^\]]+)\]/.exec(trimmed);
    if (secMatch) {
      const header = (secMatch[1] ?? "").trim();
      const sectionName = (header.split(/\s+/)[0] ?? "").toLowerCase();
      if (sectionName === "include" || sectionName === "includeif") {
        throw new Error(`REPO_CONFIG_FORBIDDEN: [${sectionName}] directive forbidden in ${configPath}`);
      }
      currentSection = sectionName;
      continue;
    }
    const eqIdx = trimmed.indexOf("=");
    const key = (eqIdx === -1 ? trimmed : trimmed.slice(0, eqIdx)).trim().toLowerCase();
    const rawVal = eqIdx === -1 ? "" : trimmed.slice(eqIdx + 1);
    const val = rawVal.replace(/\s*[#;].*$/, "").trim().toLowerCase();
    if (FORBIDDEN_GIT_CONFIG_KEYS.has(key)) {
      throw new Error(`REPO_CONFIG_FORBIDDEN: forbidden git config key '${key}' in ${configPath}`);
    }
    if (requireBare && currentSection === "core" && key === "worktree") {
      throw new Error(`REPO_CONFIG_FORBIDDEN: core.worktree forbidden in bare repo ${configPath}`);
    }
    if (currentSection === "core" && key === "bare") {
      if (val === "true") {
        sawCoreBareTrue = true;
      } else if (requireBare) {
        throw new Error(`REPO_LAYOUT_INVALID: bare repo config has core.bare=${val} (${configPath})`);
      }
    }
  }
  if (requireBare && !sawCoreBareTrue) {
    throw new Error(`REPO_LAYOUT_INVALID: bare repo config missing core.bare=true (${configPath})`);
  }
}

function verifyBareRepoLayoutAndConfig(
  gitDir: string,
  trustedAnchorRoot: string,
  requireBare: boolean,
): PinnedBareRepoIdentity {
  const repoId = captureStatDevIno(gitDir, "dir");
  if (requireBare) {
    let dotGitExists = true;
    try {
      fs.lstatSync(path.join(gitDir, ".git"));
    } catch (err) {
      if ((err as { code?: string }).code === "ENOENT") {
        dotGitExists = false;
      } else {
        throw err;
      }
    }
    if (dotGitExists) {
      throw new Error(`REPO_LAYOUT_INVALID: unexpected .git entry inside bare repository (${gitDir})`);
    }
  }

  captureStatDevIno(path.join(gitDir, "HEAD"), "file");
  const objectsId = captureStatDevIno(path.join(gitDir, "objects"), "dir");
  captureStatDevIno(path.join(gitDir, "refs"), "dir");
  captureStatDevIno(path.join(gitDir, "config"), "file");

  // Refuse objects/info/alternates (or symlinked objects/info) so objects can never redirect outside!
  const objectsInfoDir = path.join(gitDir, "objects", "info");
  try {
    const infoSt = fs.lstatSync(objectsInfoDir);
    if (infoSt.isSymbolicLink() || !infoSt.isDirectory()) {
      throw new Error(`ESCAPE_OR_SYMLINK: refusing symlink or non-directory objects/info (${objectsInfoDir})`);
    }
    let altExists = true;
    try {
      fs.lstatSync(path.join(objectsInfoDir, "alternates"));
    } catch (altErr) {
      if ((altErr as { code?: string }).code === "ENOENT") {
        altExists = false;
      } else {
        throw altErr;
      }
    }
    if (altExists) {
      throw new Error(`REPO_LAYOUT_INVALID: objects/info/alternates is forbidden in bare repository (${gitDir})`);
    }
  } catch (err) {
    if ((err as { code?: string }).code !== "ENOENT") {
      throw err;
    }
  }

  const configPath = path.join(gitDir, "config");
  const cfgRead = readBoundedRegularFileWithin(trustedAnchorRoot, configPath, MAX_GIT_CONFIG_BYTES);
  if (!cfgRead.ok) {
    throw new Error(`REPO_CONFIG_UNREADABLE: failed to read ${configPath} (${cfgRead.code}: ${cfgRead.detail})`);
  }
  validateGitConfigText(Buffer.from(cfgRead.bytes).toString("utf8"), configPath, requireBare);

  return {
    dev: repoId.dev,
    ino: repoId.ino,
    objectsDev: objectsId.dev,
    objectsIno: objectsId.ino,
    realGitDir: fs.realpathSync(gitDir),
  };
}

function assertPinnedBareRepoUnchanged(gitDir: string, expected: PinnedBareRepoIdentity): void {
  const curRepo = captureStatDevIno(gitDir, "dir");
  const curObj = captureStatDevIno(path.join(gitDir, "objects"), "dir");
  if (
    curRepo.dev !== expected.dev ||
    curRepo.ino !== expected.ino ||
    curObj.dev !== expected.objectsDev ||
    curObj.ino !== expected.objectsIno
  ) {
    throw new Error(`REPO_IDENTITY_MISMATCH: pinned bare repository inode changed or swapped (${gitDir})`);
  }
}

// ---------------------------------------------------------------------------
// R19-01 (A1 #1 / A2 #1): swap-proof host Git writes.
//
// Verification alone is not enough: a same-UID `write_confinement="none"` process may swap
// `<repo>.git`, `objects/`, or any deeper path between the check and the first Git subprocess write.
// Therefore every write path below:
//   1. takes an exclusive host lock on the host data root,
//   2. pins `O_DIRECTORY | O_NOFOLLOW` descriptors for `<repo>.git`, `objects`, `objects/pack`,
//      `refs`, `HEAD` and `config`,
//   3. builds all objects/refs inside a fresh private `0700` staging bare repository that reaches the
//      verified object store only through a read-only alternates file (ZERO subprocess writes through
//      a re-openable path),
//   4. re-verifies every pinned descriptor AND the pinned paths immediately before publishing, and
//   5. publishes only through descriptor-pinned exclusive writes.
// ---------------------------------------------------------------------------

const HOST_GIT_STAGE_DIRNAME = ".host-git-stage";
const HOST_GIT_LOCK_FILENAME = ".host-git.lock";
const HOST_GIT_LOCK_STALE_MS = 120_000;
const SAFE_GIT_REF_NAME_RE = /^refs\/[A-Za-z0-9._/-]+$/;const BARE_REPO_SUBDIRS = ["objects", "objects/info", "objects/pack", "refs", "refs/heads", "refs/tags", "info"] as const;

interface PinnedGitIdentity {
  readonly dev: number;
  readonly ino: number;
}

interface PinnedGitTarget {
  readonly gitDir: string;
  readonly objectsDir: string;
  readonly repoFd: number;
  readonly objectsFd: number;
  readonly packFd: number;
  readonly refsFd: number;
  readonly headFd: number;
  readonly configFd: number;
  readonly identity: {
    readonly repo: PinnedGitIdentity;
    readonly objects: PinnedGitIdentity;
    readonly pack: PinnedGitIdentity;
    readonly refs: PinnedGitIdentity;
    readonly head: PinnedGitIdentity;
    readonly config: PinnedGitIdentity;
  };
}

function gitFsConstants(): Record<string, number | undefined> {
  return fs.constants as unknown as Record<string, number | undefined>;
}

function openNoFollowDirFd(targetPath: string): number {
  const constants = gitFsConstants();
  const openNumeric = fs.openSync as unknown as (p: string, flags: number) => number;
  const flags = (constants["O_RDONLY"] ?? 0) | (constants["O_DIRECTORY"] ?? 0) | (constants["O_NOFOLLOW"] ?? 0);
  try {
    return openNumeric(targetPath, flags);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ELOOP" || code === "ENOTDIR") {
      throw new Error(`ESCAPE_OR_SYMLINK: refusing symlink or non-directory git path (${targetPath}) [${String(code)}]`);
    }
    throw err;
  }
}

function openNoFollowFileFd(targetPath: string): number {
  const constants = gitFsConstants();
  const openNumeric = fs.openSync as unknown as (p: string, flags: number) => number;
  const flags = (constants["O_RDONLY"] ?? 0) | (constants["O_NOFOLLOW"] ?? 0);
  try {
    return openNumeric(targetPath, flags);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code === "ELOOP" || code === "ENOTDIR") {
      throw new Error(`ESCAPE_OR_SYMLINK: refusing symlinked git file (${targetPath}) [${String(code)}]`);
    }
    throw err;
  }
}

function pinnedIdentityOfFd(fd: number, targetPath: string, kind: "dir" | "file"): PinnedGitIdentity {
  const st = fs.fstatSync(fd);
  const raw = st as unknown as { dev?: unknown; ino?: unknown };
  if (kind === "dir" ? !st.isDirectory() : !st.isFile()) {
    throw new Error(`REPO_LAYOUT_INVALID: pinned git path is no longer a ${kind} (${targetPath})`);
  }
  if (typeof raw.dev !== "number" || typeof raw.ino !== "number") {
    throw new Error(`REPO_IDENTITY_UNAVAILABLE: missing (dev, ino) for pinned ${targetPath}`);
  }
  return { dev: raw.dev, ino: raw.ino };
}

function pinVerifiedGitTarget(gitDir: string): PinnedGitTarget {
  const objectsDir = path.join(gitDir, "objects");
  const packDir = path.join(objectsDir, "pack");
  const refsDir = path.join(gitDir, "refs");
  const headPath = path.join(gitDir, "HEAD");
  const configPath = path.join(gitDir, "config");
  const repoFd = openNoFollowDirFd(gitDir);
  const opened: number[] = [repoFd];
  try {
    const objectsFd = openNoFollowDirFd(objectsDir);
    opened.push(objectsFd);
    let packFd: number;
    try {
      packFd = openNoFollowDirFd(packDir);
    } catch (err) {
      if ((err as { code?: string }).code !== "ENOENT") throw err;
      fs.mkdirSync(packDir, { recursive: true, mode: 0o700 });
      packFd = openNoFollowDirFd(packDir);
    }
    opened.push(packFd);
    const refsFd = openNoFollowDirFd(refsDir);
    opened.push(refsFd);
    const headFd = openNoFollowFileFd(headPath);
    opened.push(headFd);
    const configFd = openNoFollowFileFd(configPath);
    opened.push(configFd);
    return {
      gitDir,
      objectsDir,
      repoFd,
      objectsFd,
      packFd,
      refsFd,
      headFd,
      configFd,
      identity: {
        repo: pinnedIdentityOfFd(repoFd, gitDir, "dir"),
        objects: pinnedIdentityOfFd(objectsFd, objectsDir, "dir"),
        pack: pinnedIdentityOfFd(packFd, packDir, "dir"),
        refs: pinnedIdentityOfFd(refsFd, refsDir, "dir"),
        head: pinnedIdentityOfFd(headFd, headPath, "file"),
        config: pinnedIdentityOfFd(configFd, configPath, "file"),
      },
    };
  } catch (err) {
    for (const fd of opened) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    throw err;
  }
}

function closePinnedGitTarget(pins: PinnedGitTarget): void {
  for (const fd of [pins.repoFd, pins.objectsFd, pins.packFd, pins.refsFd, pins.headFd, pins.configFd]) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
  }
}

function assertSamePinnedIdentity(label: string, expected: PinnedGitIdentity, actual: PinnedGitIdentity): void {
  if (actual.dev !== expected.dev || actual.ino !== expected.ino) {
    throw new Error(`REPO_IDENTITY_MISMATCH: pinned git target changed or swapped (${label})`);
  }
}

/**
 * Re-verify every pinned descriptor (immune to path swaps) AND every pinned path (immune to
 * descriptor-level tricks) immediately before publishing objects/refs into `<repo>.git`.
 */
function verifyPinnedGitTargetIntact(pins: PinnedGitTarget): void {
  const fdChecks: ReadonlyArray<{ readonly fd: number; readonly expected: PinnedGitIdentity; readonly kind: "dir" | "file"; readonly label: string }> = [
    { fd: pins.repoFd, expected: pins.identity.repo, kind: "dir", label: pins.gitDir },
    { fd: pins.objectsFd, expected: pins.identity.objects, kind: "dir", label: pins.objectsDir },
    { fd: pins.packFd, expected: pins.identity.pack, kind: "dir", label: path.join(pins.objectsDir, "pack") },
    { fd: pins.refsFd, expected: pins.identity.refs, kind: "dir", label: path.join(pins.gitDir, "refs") },
    { fd: pins.headFd, expected: pins.identity.head, kind: "file", label: path.join(pins.gitDir, "HEAD") },
    { fd: pins.configFd, expected: pins.identity.config, kind: "file", label: path.join(pins.gitDir, "config") },
  ];
  for (const check of fdChecks) {
    assertSamePinnedIdentity(check.label, check.expected, pinnedIdentityOfFd(check.fd, check.label, check.kind));
  }
  const pathChecks: ReadonlyArray<{ readonly target: string; readonly expected: PinnedGitIdentity }> = [
    { target: pins.gitDir, expected: pins.identity.repo },
    { target: pins.objectsDir, expected: pins.identity.objects },
    { target: path.join(pins.objectsDir, "pack"), expected: pins.identity.pack },
    { target: path.join(pins.gitDir, "refs"), expected: pins.identity.refs },
    { target: path.join(pins.gitDir, "HEAD"), expected: pins.identity.head },
    { target: path.join(pins.gitDir, "config"), expected: pins.identity.config },
  ];
  for (const check of pathChecks) {
    let st: ReturnType<typeof fs.lstatSync>;
    try {
      st = fs.lstatSync(check.target);
    } catch (err) {
      if ((err as { code?: string }).code === "ENOENT") {
        throw new Error(`REPO_IDENTITY_MISMATCH: pinned git path disappeared (${check.target})`);
      }
      throw err;
    }
    if (st.isSymbolicLink()) {
      throw new Error(`ESCAPE_OR_SYMLINK: pinned git path replaced by a symlink (${check.target})`);
    }
    const raw = st as unknown as { dev?: unknown; ino?: unknown };
    if (typeof raw.dev !== "number" || typeof raw.ino !== "number") {
      throw new Error(`REPO_IDENTITY_UNAVAILABLE: missing (dev, ino) for pinned path (${check.target})`);
    }
    assertSamePinnedIdentity(check.target, check.expected, { dev: raw.dev, ino: raw.ino });
  }
}

interface HostGitLockHolder {
  depth: number;
  readonly fd: number;
}

const hostGitLocks = new Map<string, HostGitLockHolder>();

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

function readHostGitLockOwner(lockPath: string): { readonly pid: number; readonly at: number } | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { pid?: unknown; at?: unknown };
    if (typeof parsed.pid === "number" && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      return { pid: parsed.pid, at: typeof parsed.at === "number" && Number.isFinite(parsed.at) ? parsed.at : 0 };
    }
  } catch {
    // Unreadable/corrupt lock file -> treated as stale and reclaimed.
  }
  return null;
}

function releaseHostGitLock(lockPath: string): void {
  const held = hostGitLocks.get(lockPath);
  if (!held) return;
  held.depth -= 1;
  if (held.depth > 0) return;
  hostGitLocks.delete(lockPath);
  try { fs.closeSync(held.fd); } catch { /* ignore */ }
  try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
}

/**
 * Exclusive host lock for the Git data root. Re-entrant inside the host process (nested VCS calls),
 * fail-closed against a live foreign holder, and reclaims stale locks left by dead hosts.
 */
function acquireHostGitLock(hostRootDir: string): { readonly release: () => void } {
  const absRoot = path.resolve(hostRootDir);
  const lockPath = path.join(absRoot, HOST_GIT_LOCK_FILENAME);
  const held = hostGitLocks.get(lockPath);
  if (held) {
    held.depth += 1;
    return { release: () => { releaseHostGitLock(lockPath); } };
  }
  const constants = gitFsConstants();
  const openNumeric = fs.openSync as unknown as (p: string, flags: number, mode?: number) => number;
  const exclFlags = (constants["O_RDWR"] ?? 0) | (constants["O_CREAT"] ?? 0) | (constants["O_EXCL"] ?? 0);
  let fd: number | null = null;
  for (let attempt = 0; attempt < 4 && fd === null; attempt += 1) {
    try {
      fd = openNumeric(lockPath, exclFlags, 0o600);
    } catch (err) {
      if ((err as { code?: string }).code !== "EEXIST") throw err;
      const owner = readHostGitLockOwner(lockPath);
      const stale =
        owner === null ||
        owner.pid === process.pid ||
        !isPidAlive(owner.pid) ||
        Date.now() - owner.at > HOST_GIT_LOCK_STALE_MS;
      if (!stale) {
        throw new Error(`REPO_LOCK_BUSY: host git lock held by live pid ${owner.pid} (${lockPath})`);
      }
      try { fs.unlinkSync(lockPath); } catch { /* ignore */ }
    }
  }
  if (fd === null) {
    throw new Error(`REPO_LOCK_BUSY: unable to acquire exclusive host git lock (${lockPath})`);
  }
  try {
    fs.writeSync(fd, `${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`);
  } catch {
    // Lock content is advisory only; exclusivity comes from O_EXCL.
  }
  hostGitLocks.set(lockPath, { depth: 1, fd });
  return { release: () => { releaseHostGitLock(lockPath); } };
}

function resolveHostGitStageRoot(gitDir: string, dataDir?: string): string {
  if (typeof dataDir === "string" && dataDir.length > 0) {
    return path.join(path.resolve(dataDir), HOST_GIT_STAGE_DIRNAME);
  }
  // No bound dataDir: stage next to the repository root (never inside a work tree).
  const isNonBare = path.basename(gitDir) === ".git";
  const repoRoot = isNonBare ? path.dirname(gitDir) : gitDir;
  return path.join(path.dirname(path.resolve(repoRoot)), HOST_GIT_STAGE_DIRNAME);
}

interface HostGitStage {
  readonly stageDir: string;
  readonly anchorRoot: string;
  readonly stageFd: number;
  readonly identity: StatDevIno;
  readonly remove: () => void;
}

function assertStageIdentityUnchanged(stage: HostGitStage, label: string): void {
  const held = pinnedIdentityOfFd(stage.stageFd, stage.stageDir, "dir");
  if (held.dev !== stage.identity.dev || held.ino !== stage.identity.ino) {
    throw new Error(`REPO_IDENTITY_MISMATCH: staging directory fd changed during ${label} (${stage.stageDir})`);
  }
  const cur = captureStatDevIno(stage.stageDir, "dir");
  if (cur.dev !== held.dev || cur.ino !== held.ino) {
    throw new Error(`REPO_IDENTITY_MISMATCH: staging path no longer matches the held directory fd during ${label} (${stage.stageDir})`);
  }
}

function runGitInVerifiedStage(
  stage: HostGitStage,
  args: readonly string[],
  options?: { input?: string | Uint8Array; env?: Record<string, string>; cwd?: string },
): string {
  assertStageIdentityUnchanged(stage, `git ${args.slice(0, 2).join(" ")}`);
  const gitArgs = args[0]?.startsWith("--git-dir=") ? args.slice(1) : args;
  const out = runGitAtDirFd(stage.stageFd, gitArgs, options);
  assertStageIdentityUnchanged(stage, `git ${args.slice(0, 2).join(" ")} (post)`);
  return out;
}

function collectAuthorizedStagedObjectNames(stage: HostGitStage, tipCommits: readonly string[]): Set<string> {
  const names = new Set<string>();
  for (const tip of tipCommits) {
    if (!/^[0-9a-f]{40}$/.test(tip)) continue;
    const raw = runGitAtDirFd(stage.stageFd, ["rev-list", "--objects", tip]);
    for (const line of raw.split("\n")) {
      // `rev-list --objects` is `<oid>` or `<oid> <path>`. Only the first field is an object id.
      // A path token that happens to be hex must not enter the authorized closure.
      const oid = line.trim().split(/\s+/)[0] ?? "";
      if (/^[0-9a-f]{40}$/.test(oid) || /^[0-9a-f]{64}$/.test(oid)) names.add(oid);
    }
  }
  return names;
}

const MAX_STAGE_OBJECT_BYTES = 64 * 1024 * 1024;
const MAX_DECOMPRESSED_OBJECT_BYTES = 64 * 1024 * 1024;

/**
 * Fresh private `0700` bare repository used for ALL object/ref construction. The verified object
 * store is reachable read-only through `objects/info/alternates`, so no subprocess ever writes
 * through the (externally swappable) `<repo>.git` path.
 *
 * R20-01 (A1 #1 / A2 #1): the staging root and repository are created through pinned dirfd chains
 * (`O_DIRECTORY | O_NOFOLLOW`), the staging directory identity is re-verified after the subprocess
 * `init`, and cleanup uses pinned tree removal — never a swappable recursive path mkdir/rm.
 */
function createHostGitStage(stageRootDir: string, realGitDir: string): HostGitStage {
  const anchorRoot = path.dirname(stageRootDir);
  ensureSafeDirWithin(anchorRoot, stageRootDir, 0o700);
  const stageDir = path.join(stageRootDir, `stg-${randomBytes(12).toString("hex")}`);
  ensureSafeDirWithin(anchorRoot, stageDir, 0o700);
  const stageFd = openNoFollowDirFd(stageDir);
  const before = pinnedIdentityOfFd(stageFd, stageDir, "dir");
  const identity = captureStatDevIno(stageDir, "dir");
  if (before.dev !== identity.dev || before.ino !== identity.ino) {
    fs.closeSync(stageFd);
    throw new Error(`REPO_IDENTITY_MISMATCH: staging directory fd does not match its path (${stageDir})`);
  }
  const fchmodSync = (fs as unknown as { fchmodSync?(fd: number, mode: number): void }).fchmodSync;
  try {
    fchmodSync?.(stageFd, 0o700);
    runGitAtDirFd(stageFd, ["init", "--bare", "--quiet", "."]);
    fchmodSync?.(stageFd, 0o700);
  } catch (err) {
    fs.closeSync(stageFd);
    throw err;
  }
  // R29-03 (A1 #2 / A2 #2): capture the objects/info intermediate directory identity BEFORE the post-init
  // fd re-verification (the same-UID swap window). alternates is then written only while objects/info still
  // is the directory git init created — never into a swapped impostor reached by bare path.
  const infoDirPath = path.join(stageDir, "objects", "info");
  const infoIdentity = captureStatDevIno(infoDirPath, "dir");
  const afterInit = pinnedIdentityOfFd(stageFd, stageDir, "dir");
  if (afterInit.dev !== identity.dev || afterInit.ino !== identity.ino) {
    fs.closeSync(stageFd);
    throw new Error(`REPO_IDENTITY_MISMATCH: staging repository swapped during init (${stageDir})`);
  }
  if (!pathMatchesCapturedIdentity(infoDirPath, infoIdentity)) {
    fs.closeSync(stageFd);
    throw new Error(`REPO_IDENTITY_MISMATCH: staging objects/info directory swapped during init (${stageDir})`);
  }
  // R30-03 (A1 #3 / A2 #1): thread the verified objects/info identity through the FINAL open. The
  // alternates write goes through a held O_DIRECTORY|O_NOFOLLOW dirfd whose (dev,ino) must still equal
  // the git-init-created identity — a swap landing after the check above aborts without writing the
  // impostor (never re-open objects/info by bare path relative to the stage fd).
  let infoPin: { readonly fd: number; readonly release: () => void };
  try {
    infoPin = pinVerifiedDirFdWithin(stageDir, infoDirPath, infoIdentity);
  } catch (err) {
    fs.closeSync(stageFd);
    throw err;
  }
  try {
    writeBytesAtHeldDir(
      infoPin.fd,
      "alternates",
      Buffer.from(`${path.join(realGitDir, "objects")}\n`, "utf8"),
    );
  } finally {
    infoPin.release();
  }
  return {
    stageDir,
    anchorRoot,
    stageFd,
    identity,
    remove: () => {
      // R28-03: delete the path only when it still is the captured (dev,ino). The held fd can
      // survive a rename, so fd identity alone must never authorize rm of a swapped path.
      const samePath = pathMatchesCapturedIdentity(stageDir, identity);
      try { fs.closeSync(stageFd); } catch { /* ignore */ }
      if (samePath) {
        // R29-03: re-verify the captured (dev,ino) INSIDE safeRmWithin at removal time — a same-UID swap
        // landing between the check above (or during fd close) and the rm must abort, not delete the impostor.
        try { safeRmWithin(anchorRoot, stageDir, identity); } catch { /* ignore */ }
      }
    },
  };
}

function pathMatchesCapturedIdentity(dir: string, identity: { readonly dev: number; readonly ino: number }): boolean {
  try {
    const st = fs.lstatSync(dir);
    const raw = st as unknown as { dev?: unknown; ino?: unknown };
    return (
      !st.isSymbolicLink() &&
      st.isDirectory() &&
      raw.dev === identity.dev &&
      raw.ino === identity.ino
    );
  } catch {
    return false;
  }
}

function stagedLooseObjectExists(objectsDir: string, shard: string, file: string): boolean {
  try {
    fs.lstatSync(path.join(objectsDir, shard, file));
    return true;
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") return false;
    throw err;
  }
}

function objectHashAlgorithm(name: string): "sha1" | "sha256" {
  return name.length === 64 ? "sha256" : "sha1";
}

/**
 * R20-01 (A1 #1 / A2 #1 / C6-TR-06, D-4): recompute the Git object name from the EXACT decompressed
 * bytes that will be published (SHA-1 for 40-hex names, SHA-256 for 64-hex names) and validate the
 * `<type> <size>\0` header. `cat-file --batch-check` only echoes the queried name/type/size and never
 * recomputes the content hash, so it cannot detect a same-UID content drift inside the staging store.
 */
function inflateStagedLooseObjectBounded(name: string, raw: Uint8Array): Uint8Array {
  try {
    // R30-03 (A1 #5 / A2 #1): enforce the 64 MiB cap DURING decompression via zlib's streaming
    // maxOutputLength so the host NEVER allocates the full >64 MiB output before refusing. inflateSync
    // aborts with ERR_BUFFER_TOO_LARGE the moment the decompressed stream exceeds the cap.
    const inflateBounded = zlib.inflateSync as unknown as (
      buf: Uint8Array,
      opts: { maxOutputLength: number },
    ) => Uint8Array;
    const inflated = inflateBounded(Buffer.from(raw), { maxOutputLength: MAX_DECOMPRESSED_OBJECT_BYTES });
    return new Uint8Array(inflated);
  } catch (err) {
    const code = (err as { code?: string }).code;
    const msg = err instanceof Error ? err.message : String(err);
    if (code === "ERR_BUFFER_TOO_LARGE" || msg.includes("maxOutputLength") || msg.includes("too long")) {
      throw new Error(`REPO_OBJECT_TAMPERED: staged loose object decompressed size exceeds cap (${name})`);
    }
    throw new Error(`REPO_OBJECT_TAMPERED: staged loose object is not valid zlib (${name})`);
  }
}

function verifyLooseObjectContentHash(name: string, raw: Uint8Array): void {
  let inflated: Uint8Array;
  try {
    inflated = inflateStagedLooseObjectBounded(name, raw);
  } catch (err) {
    if (err instanceof Error) throw err;
    throw new Error(`REPO_OBJECT_TAMPERED: staged loose object is not valid zlib (${name})`);
  }
  const recomputed = createHash(objectHashAlgorithm(name)).update(inflated).digest("hex");
  if (recomputed !== name) {
    throw new Error(`REPO_OBJECT_TAMPERED: staged loose object content hash mismatch (${name})`);
  }
  const nulIdx = inflated.indexOf(0);
  const header = nulIdx > 0 ? Buffer.from(inflated.subarray(0, nulIdx)).toString("utf8") : "";
  const match = /^(blob|tree|commit|tag) (\d+)$/.exec(header);
  if (!match || Number(match[2]) !== inflated.byteLength - nulIdx - 1) {
    throw new Error(`REPO_OBJECT_TAMPERED: staged loose object header invalid (${name})`);
  }
}

function trailingChecksumMatches(raw: Uint8Array, hashLen: number, algo: "sha1" | "sha256"): boolean {
  if (raw.byteLength < hashLen) return false;
  const body = raw.subarray(0, raw.byteLength - hashLen);
  const expectedHex = Buffer.from(raw.subarray(raw.byteLength - hashLen)).toString("hex");
  const actualHex = createHash(algo).update(body).digest("hex");
  return actualHex === expectedHex;
}

/**
 * R20-01 (A2 #1): validate pack/idx (and rev/bitmap) trailing checksums on the EXACT bytes being
 * published. `.keep`/`.promisor`/`.mtimes` carry no checksum and no object content; they are published
 * only as the exact pinned-read bytes.
 */
function verifyStagedPackFileBytes(file: string, raw: Uint8Array): void {
  if (/\.(pack|idx|rev|bitmap)$/.test(file)) {
    if (!trailingChecksumMatches(raw, 20, "sha1") && !trailingChecksumMatches(raw, 32, "sha256")) {
      throw new Error(`REPO_OBJECT_TAMPERED: staged pack/idx checksum invalid (${file})`);
    }
  }
}

function readU32BE(buf: Uint8Array, off: number): number {
  return (buf[off] ?? 0) * 2 ** 24 + (buf[off + 1] ?? 0) * 2 ** 16 + (buf[off + 2] ?? 0) * 2 ** 8 + (buf[off + 3] ?? 0);
}

/**
 * R23-05 (A2 Imp #2): parse a real Git pack `.idx` (v1/v2, SHA-1 or SHA-256) into the object IDs it
 * indexes plus the packfile trailer checksum it records. The pack FILENAME hash is a pack checksum (a
 * different layer from object IDs), so authorization MUST use these indexed object IDs, and the pack MUST
 * be bound to its idx by comparing the idx-recorded pack trailer against the actual `.pack` trailer.
 */
function readPackIdxObjectNames(
  idx: Uint8Array,
): { readonly names: string[]; readonly packChecksum: string; readonly hashLen: number } | null {
  for (const hashLen of [20, 32]) {
    const isV2 =
      idx.byteLength >= 8 &&
      idx[0] === 0xff && idx[1] === 0x74 && idx[2] === 0x4f && idx[3] === 0x63 &&
      readU32BE(idx, 4) === 2;
    const fanoutStart = isV2 ? 8 : 0;
    if (idx.byteLength < fanoutStart + 256 * 4 + hashLen * 2) continue;
    const n = readU32BE(idx, fanoutStart + 255 * 4);
    if (n <= 0 || n > 10_000_000) continue;
    const names: string[] = [];
    let packChecksum: string;
    if (isV2) {
      const namesStart = fanoutStart + 256 * 4;
      const namesEnd = namesStart + n * hashLen;
      if (idx.byteLength < namesEnd + n * 4 + n * 4 + hashLen * 2) continue;
      for (let i = 0; i < n; i += 1) {
        names.push(Buffer.from(idx.subarray(namesStart + i * hashLen, namesStart + i * hashLen + hashLen)).toString("hex"));
      }
      packChecksum = Buffer.from(idx.subarray(idx.byteLength - hashLen * 2, idx.byteLength - hashLen)).toString("hex");
    } else {
      const entriesStart = fanoutStart + 256 * 4;
      const entriesEnd = entriesStart + n * (4 + hashLen);
      if (idx.byteLength < entriesEnd + hashLen * 2) continue;
      for (let i = 0; i < n; i += 1) {
        const off = entriesStart + i * (4 + hashLen) + 4;
        names.push(Buffer.from(idx.subarray(off, off + hashLen)).toString("hex"));
      }
      packChecksum = Buffer.from(idx.subarray(idx.byteLength - hashLen * 2, idx.byteLength - hashLen)).toString("hex");
    }
    // The fanout table must be monotonically consistent with the indexed names (tamper-evident).
    let prev = 0;
    let consistent = true;
    for (let bucket = 0; bucket < 256; bucket += 1) {
      const cum = readU32BE(idx, fanoutStart + bucket * 4);
      if (cum < prev || cum > n) { consistent = false; break; }
      prev = cum;
    }
    if (!consistent || prev !== n) continue;
    for (let i = 0; i < n; i += 1) {
      const firstByte = parseInt(names[i]!.slice(0, 2), 16);
      const lo = firstByte === 0 ? 0 : readU32BE(idx, fanoutStart + (firstByte - 1) * 4);
      const hi = readU32BE(idx, fanoutStart + firstByte * 4);
      if (i < lo || i >= hi) { consistent = false; break; }
    }
    if (!consistent) continue;
    return { names, packChecksum, hashLen };
  }
  return null;
}

const PINNED_PUBLISH_PY = [
  "import os, sys",
  "dirfd = 3",
  "rel = sys.argv[1]",
  "mode = int(sys.argv[2])",
  "tmp = sys.argv[3]",
  "def safe(name):",
  "    if name.startswith('/') or name == '' or '..' in name.split('/'):",
  "        raise SystemExit('unsafe name')",
  "safe(rel)",
  "safe(tmp)",
  "data = sys.stdin.buffer.read()",
  "fault = os.environ.get('CIMEDIC_PUBLISH_FAULT', '')",
  "payload = data[:-1] if fault == 'short' and len(data) > 1 else data",
  "nofollow = getattr(os, 'O_NOFOLLOW', 0)",
  "dflags = os.O_RDONLY | os.O_DIRECTORY | nofollow",
  "rflags = os.O_RDONLY | nofollow",
  "wflags = os.O_RDWR | os.O_CREAT | os.O_EXCL | nofollow",
  "def read_all(fd):",
  "    os.lseek(fd, 0, os.SEEK_SET)",
  "    chunks = []",
  "    while True:",
  "        chunk = os.read(fd, 1024 * 1024)",
  "        if not chunk:",
  "            return b''.join(chunks)",
  "        chunks.append(chunk)",
  "def write_all(fd, buf):",
  "    view = memoryview(buf)",
  "    off = 0",
  "    while off < len(view):",
  "        n = os.write(fd, view[off:])",
  "        if n <= 0:",
  "            raise SystemExit('short write')",
  "        off += n",
  "    os.fsync(fd)",
  "parts = [p for p in rel.split('/') if p]",
  "parent = dirfd",
  "owned = []",
  "try:",
  "    for seg in parts[:-1]:",
  "        try:",
  "            os.mkdir(seg, 0o700, dir_fd=parent)",
  "        except FileExistsError:",
  "            pass",
  "        nxt = os.open(seg, dflags, dir_fd=parent)",
  "        owned.append(nxt)",
  "        parent = nxt",
  "    leaf = parts[-1]",
  "    try:",
  "        existing_fd = os.open(leaf, rflags, dir_fd=parent)",
  "    except FileNotFoundError:",
  "        existing_fd = None",
  "    if existing_fd is not None:",
  "        try:",
  "            existing = read_all(existing_fd)",
  "        finally:",
  "            os.close(existing_fd)",
  "        if existing != data:",
  "            raise SystemExit('REPO_OBJECT_TAMPERED')",
  "        print('skip')",
  "    else:",
  "        try:",
  "            fd = os.open(tmp, wflags, 0o600, dir_fd=parent)",
  "            try:",
  "                write_all(fd, payload)",
  "                if read_all(fd) != data:",
  "                    raise SystemExit('short write')",
  "                os.fchmod(fd, mode)",
  "            finally:",
  "                os.close(fd)",
  "            os.rename(tmp, leaf, src_dir_fd=parent, dst_dir_fd=parent)",
  "        except BaseException:",
  "            try:",
  "                os.unlink(tmp, dir_fd=parent)",
  "            except FileNotFoundError:",
  "                pass",
  "            raise",
  "        print('wrote')",
  "finally:",
  "    for fd in owned:",
  "        os.close(fd)",
].join("\n");

const PINNED_PAIR_PY = [
  "import fcntl, os, sys",
  "dirfd = 3",
  "pack_rel, idx_rel = sys.argv[1], sys.argv[2]",
  "mode = int(sys.argv[3])",
  "pack_tmp, idx_tmp = sys.argv[4], sys.argv[5]",
  "pack_len = int(sys.argv[6])",
  "def safe(name):",
  "    if name.startswith('/') or name == '' or '..' in name.split('/'):",
  "        raise SystemExit('unsafe name')",
  "for name in (pack_rel, idx_rel, pack_tmp, idx_tmp):",
  "    safe(name)",
  "blob = sys.stdin.buffer.read()",
  "pack, idx = blob[:pack_len], blob[pack_len:]",
  "nofollow = getattr(os, 'O_NOFOLLOW', 0)",
  "rflags = os.O_RDONLY | nofollow",
  "wflags = os.O_RDWR | os.O_CREAT | os.O_EXCL | nofollow",
  "def read_all(fd):",
  "    os.lseek(fd, 0, os.SEEK_SET)",
  "    chunks = []",
  "    while True:",
  "        chunk = os.read(fd, 1024 * 1024)",
  "        if not chunk:",
  "            return b''.join(chunks)",
  "        chunks.append(chunk)",
  "def write_temp(parent, tmp, data):",
  "    fd = os.open(tmp, wflags, 0o600, dir_fd=parent)",
  "    try:",
  "        view = memoryview(data)",
  "        off = 0",
  "        while off < len(view):",
  "            n = os.write(fd, view[off:])",
  "            if n <= 0:",
  "                raise SystemExit('short write')",
  "            off += n",
  "        os.fsync(fd)",
  "        if read_all(fd) != data:",
  "            raise SystemExit('short write')",
  "        os.fchmod(fd, mode)",
  "    finally:",
  "        os.close(fd)",
  "def existing(parent, leaf):",
  "    try:",
  "        fd = os.open(leaf, rflags, dir_fd=parent)",
  "    except FileNotFoundError:",
  "        return None",
  "    try:",
  "        return read_all(fd)",
  "    finally:",
  "        os.close(fd)",
  "temps = []",
  "try:",
  "    fcntl.flock(dirfd, fcntl.LOCK_EX)",
  "    pack_have = existing(dirfd, pack_rel)",
  "    idx_have = existing(dirfd, idx_rel)",
  "    if pack_have is not None and pack_have != pack:",
  "        raise SystemExit('REPO_OBJECT_TAMPERED')",
  "    if idx_have is not None and idx_have != idx:",
  "        raise SystemExit('REPO_OBJECT_TAMPERED')",
  "    if pack_have is None:",
  "        write_temp(dirfd, pack_tmp, pack)",
  "        temps.append(pack_tmp)",
  "        os.rename(pack_tmp, pack_rel, src_dir_fd=dirfd, dst_dir_fd=dirfd)",
  "        temps.remove(pack_tmp)",
  "        os.fsync(dirfd)",
  "    if os.environ.get('CIMEDIC_PUBLISH_FAULT') == 'fail-idx':",
  "        raise SystemExit('idx publish failed')",
  "    if idx_have is None:",
  "        write_temp(dirfd, idx_tmp, idx)",
  "        temps.append(idx_tmp)",
  "        os.rename(idx_tmp, idx_rel, src_dir_fd=dirfd, dst_dir_fd=dirfd)",
  "        temps.remove(idx_tmp)",
  "        os.fsync(dirfd)",
  "    print('wrote' if (pack_have is None or idx_have is None) else 'skip')",
  "except BaseException:",
  "    for tmp in list(temps):",
  "        try:",
  "            os.unlink(tmp, dir_fd=dirfd)",
  "        except FileNotFoundError:",
  "            pass",
  "    raise",
  "finally:",
  "    try:",
  "        fcntl.flock(dirfd, fcntl.LOCK_UN)",
  "    except Exception:",
  "        pass",
].join("\n");

type PublishFault = "short" | "fail-idx" | null;
let publishInterruptForTests: ((relName: string) => PublishFault) | null = null;

/** Test-only fault injection for pinned object publication. Production leaves this unset. */
export function setGitPublishInterruptForTests(fn: ((relName: string) => PublishFault) | null): void {
  publishInterruptForTests = fn;
}

// R29-03: test-only override of the PUBLISH interpreter (runPinnedPython only). `null` forces the
// Python-less Node fallback so it can be exercised directly; `undefined` restores production resolution.
// General held-dir git helpers keep using verifiedPythonBinary() and are unaffected.
let publishPythonOverrideForTests: { readonly value: string | null } | null = null;
export function setGitPublishPythonForTests(value: string | null | undefined): void {
  publishPythonOverrideForTests = value === undefined ? null : { value };
}

let cachedVerifiedPython: { readonly key: string; readonly path: string | null } | null = null;

function verifiedPythonBinary(): string | null {
  // Same resolver preflight uses. Cache the verified path so publication does not
  // re-probe proc_pidinfo on every git invocation. A new preflight bind changes the key.
  const configured = preflightVerifiedPythonBinary() ?? "";
  const cacheKey = `${process.platform}\0${configured}`;
  if (cachedVerifiedPython?.key === cacheKey) return cachedVerifiedPython.path;
  let path: string | null = null;
  if (configured) {
    const bound = resolveVerifiedPythonBinary(configured);
    if (bound.ok) path = bound.pythonBinary;
  }
  if (!path && process.platform === "darwin") {
    const resolved = resolveVerifiedPythonBinary();
    if (!resolved.ok) throw new Error(resolved.reason);
    path = resolved.pythonBinary;
  }
  cachedVerifiedPython = { key: cacheKey, path };
  return path;
}

function pythonPublishEnv(fault: PublishFault, dirPath: string | null): Record<string, string> {
  return {
    PATH: "/usr/bin:/bin",
    LC_ALL: "C",
    TZ: "UTC",
    ...(fault ? { CIMEDIC_PUBLISH_FAULT: fault } : {}),
    ...(dirPath ? { CIMEDIC_PUBLISH_DIR: dirPath } : {}),
  };
}

const LINUX_PINNED_JS = [
  "'use strict';",
  "const fs = require('fs');",
  "const nofollow = fs.constants.O_NOFOLLOW || 0;",
  "const oDir = fs.constants.O_DIRECTORY || 0;",
  "const op = process.argv[1];",
  "const data = fs.readFileSync(0);",
  "const fault = process.env.CIMEDIC_PUBLISH_FAULT || '';",
  // R29-03: anchor to the inherited directory fd. Linux chdirs via /proc/self/fd/3 (no path trust).
  // The Python-less fallback also runs on Darwin (test-forced); there /proc is absent, so chdir to the
  // provided path ONLY after verifying its (dev,ino) matches the inherited fd — a swap aborts.
  "function chdirRoot() {",
  "  if (process.platform === 'linux') { process.chdir('/proc/self/fd/3'); return; }",
  "  const dirPath = process.env.CIMEDIC_PUBLISH_DIR;",
  "  if (!dirPath) throw new Error('missing CIMEDIC_PUBLISH_DIR');",
  "  const fdSt = fs.fstatSync(3);",
  "  const pathSt = fs.lstatSync(dirPath);",
  "  if (fdSt.dev !== pathSt.dev || fdSt.ino !== pathSt.ino) throw new Error('identity_changed');",
  "  process.chdir(dirPath);",
  "}",
  "function descend(rel) {",
  "  const parts = String(rel).split('/').filter(Boolean);",
  "  if (parts.length === 0 || parts.some((p) => p === '.' || p === '..')) throw new Error('unsafe name');",
  "  const leaf = parts.pop();",
  "  let acc = '';",
  "  for (const seg of parts) {",
  // O_DIRECTORY|O_NOFOLLOW refuses a symlinked intermediate segment. Linux anchors via the fd and chdirs
  // into each shard; the Darwin fallback keeps cwd at the root (no bare-path chdir), creates the cumulative
  // path, and returns the full relative leaf name.
  "    if (process.platform === 'linux') {",
  "      try { fs.mkdirSync(seg, 0o700); } catch (err) { if (err.code !== 'EEXIST') throw err; }",
  "      const fd = fs.openSync(seg, fs.constants.O_RDONLY | oDir | nofollow);",
  "      process.chdir('/proc/self/fd/' + fd);",
  "      fs.closeSync(fd);",
  "    } else {",
  "      acc = acc ? acc + '/' + seg : seg;",
  "      try { fs.mkdirSync(acc, 0o700); } catch (err) { if (err.code !== 'EEXIST') throw err; }",
  "      const fd = fs.openSync(acc, fs.constants.O_RDONLY | oDir | nofollow);",
  "      fs.closeSync(fd);",
  "    }",
  "  }",
  "  return process.platform === 'linux' ? leaf : parts.concat([leaf]).join('/');",
  "}",
  "function readIfExists(name) {",
  "  let fd;",
  "  try { fd = fs.openSync(name, fs.constants.O_RDONLY | nofollow); }",
  "  catch (err) { if (err.code === 'ENOENT') return null; throw err; }",
  "  try {",
  "    const st = fs.fstatSync(fd);",
  "    const buf = Buffer.alloc(st.size);",
  "    let off = 0;",
  "    while (off < buf.length) {",
  "      const n = fs.readSync(fd, buf, off, buf.length - off, off);",
  "      if (n <= 0) break;",
  "      off += n;",
  "    }",
  "    return buf.subarray(0, off);",
  "  } finally { fs.closeSync(fd); }",
  "}",
  "function sameBytes(a, b) { return a.length === b.length && a.equals(b); }",
  "function writeTemp(name, bytes, mode) {",
  "  const fd = fs.openSync(name, fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_EXCL | nofollow, 0o600);",
  "  try {",
  // R29-03: a 'short' fault simulates a truncated write (one byte fewer). The readback ALWAYS verifies
  // the FULL immutable expected bytes — never the truncated injection — so a short write throws and the
  // temp is cleaned up; the truncated object can never be renamed into the store.
  "    const target = (fault === 'short' && bytes.length > 1) ? bytes.length - 1 : bytes.length;",
  "    let off = 0;",
  "    while (off < target) {",
  "      const n = fs.writeSync(fd, bytes, off, target - off);",
  "      if (n <= 0) throw new Error('short write');",
  "      off += n;",
  "    }",
  "    fs.fsyncSync(fd);",
  "    const back = Buffer.alloc(bytes.length);",
  "    let roff = 0;",
  "    while (roff < back.length) {",
  "      const n = fs.readSync(fd, back, roff, back.length - roff, roff);",
  "      if (n <= 0) break;",
  "      roff += n;",
  "    }",
  "    if (roff !== bytes.length || !sameBytes(back, bytes)) throw new Error('short write');",
  "    fs.fchmodSync(fd, mode);",
  "  } finally { fs.closeSync(fd); }",
  "}",
  "chdirRoot();",
  "const lockFlags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | nofollow;",
  // R29-03: a SIGKILLed holder leaves the exclusive lock file behind. Recover ONLY when the recorded
  // holder pid is verifiably dead (ESRCH); a live or unverifiable holder fails closed. The kernel releases
  // nothing here (no flock in Node), so dead-holder recovery is what unbricks subsequent publishes.
  "function acquireLock() {",
  "  for (let attempt = 0; attempt < 2; attempt++) {",
  "    try { return fs.openSync('.cimedic-publish.lock', lockFlags, 0o600); }",
  "    catch (err) {",
  "      if (err.code !== 'EEXIST') throw err;",
  "      let holderPid = null;",
  "      try { const m = /pid=(\\d+)/.exec(fs.readFileSync('.cimedic-publish.lock', 'utf8')); if (m) holderPid = Number(m[1]); } catch (e) {}",
  "      if (holderPid === null || holderPid <= 0) throw err;",
  "      let dead = false;",
  "      try { process.kill(holderPid, 0); } catch (ke) { dead = ke.code === 'ESRCH'; }",
  "      if (!dead) throw err;",
  "      try { fs.unlinkSync('.cimedic-publish.lock'); } catch (e) {}",
  "    }",
  "  }",
  "  throw new Error('publish lock busy');",
  "}",
  "const lockFd = acquireLock();",
  "try { fs.writeSync(lockFd, 'pid=' + process.pid + '\\n'); } catch (e) {}",
  "const temps = [];",
  "let failed = null;",
  "try {",
  "  if (op === 'publish') {",
  "    const rel = process.argv[2];",
  "    const mode = Number(process.argv[3]);",
  "    const tmp = process.argv[4];",
  "    const leaf = descend(rel);",
  "    const existing = readIfExists(leaf);",
  "    if (existing && !sameBytes(existing, data)) throw new Error('REPO_OBJECT_TAMPERED');",
  "    if (!existing) {",
  // R29-03: register the temp BEFORE write/fsync so any failure still cleans it up; write the FULL data.
  // Store the ROOT-relative temp path so finally cleanup from the root finds it (Linux cwd is the shard;
  // the Darwin fallback keeps cwd at the root, so the temp already lives at the root).
  "      const relDir = process.platform === 'linux' ? String(rel).split('/').filter(Boolean).slice(0, -1).join('/') : '';",
  "      temps.push(relDir ? relDir + '/' + tmp : tmp);",
  "      writeTemp(tmp, data, mode);",
  "      fs.renameSync(tmp, leaf);",
  "      temps.pop();",
  "      process.stdout.write('wrote');",
  "    } else {",
  "      process.stdout.write('skip');",
  "    }",
  "  } else if (op === 'pair') {",
  "    const packRel = process.argv[2];",
  "    const idxRel = process.argv[3];",
  "    const mode = Number(process.argv[4]);",
  "    const packTmp = process.argv[5];",
  "    const idxTmp = process.argv[6];",
  "    const packLen = Number(process.argv[7]);",
  "    const pack = data.subarray(0, packLen);",
  "    const idx = data.subarray(packLen);",
  "    function holdParent(rel) {",
  "      chdirRoot();",
  "      const leaf = descend(rel);",
  "      const held = fs.openSync('.', fs.constants.O_RDONLY | oDir | nofollow);",
  "      return { leaf, held };",
  "    }",
  "    function enter(held) { if (process.platform === 'linux') process.chdir('/proc/self/fd/' + held); else throw new Error('pair publish requires Linux fd chdir'); }",
  "    const packAt = holdParent(packRel);",
  "    const idxAt = holdParent(idxRel);",
  "    enter(packAt.held);",
  "    const packHave = readIfExists(packAt.leaf);",
  "    enter(idxAt.held);",
  "    const idxHave = readIfExists(idxAt.leaf);",
  "    if (packHave && !sameBytes(packHave, pack)) throw new Error('REPO_OBJECT_TAMPERED');",
  "    if (idxHave && !sameBytes(idxHave, idx)) throw new Error('REPO_OBJECT_TAMPERED');",
  "    if (!packHave) {",
  "      enter(packAt.held);",
  "      temps.push({ held: packAt.held, name: packTmp });",
  "      writeTemp(packTmp, pack, mode);",
  "      fs.renameSync(packTmp, packAt.leaf);",
  "      temps.pop();",
  "    }",
  "    if (fault === 'fail-idx') throw new Error('idx publish failed');",
  "    if (!idxHave) {",
  "      enter(idxAt.held);",
  "      temps.push({ held: idxAt.held, name: idxTmp });",
  "      writeTemp(idxTmp, idx, mode);",
  "      fs.renameSync(idxTmp, idxAt.leaf);",
  "      temps.pop();",
  "    }",
  "    try { fs.closeSync(packAt.held); } catch (e) {}",
  "    try { fs.closeSync(idxAt.held); } catch (e) {}",
  "    process.stdout.write((!packHave || !idxHave) ? 'wrote' : 'skip');",
  "  } else {",
  "    throw new Error('unknown pinned op');",
  "  }",
  "} catch (err) {",
  "  failed = err;",
  "} finally {",
  "  try { chdirRoot(); } catch (e) {}",
  "  for (const t of temps) {",
  "    try {",
  "      if (typeof t === 'string') fs.unlinkSync(t);",
  "      else if (process.platform === 'linux') { process.chdir('/proc/self/fd/' + t.held); fs.unlinkSync(t.name); chdirRoot(); }",
  "    } catch (e) {}",
  "  }",
  "  try { fs.closeSync(lockFd); } catch (e) {}",
  "  try { fs.unlinkSync('.cimedic-publish.lock'); } catch (e) {}",
  "}",
  "if (failed) {",
  "  process.stderr.write(String(failed && failed.message ? failed.message : failed));",
  "  process.exit(1);",
  "}",
].join("\n");

function runPinnedPython(
  script: string,
  args: readonly string[],
  dirFd: number,
  input: Uint8Array,
  fault: PublishFault,
  dirPath: string | null,
): string {
  const run = spawnSync as unknown as (
    command: string,
    argv: readonly string[],
    options: {
      input: Uint8Array;
      stdio: readonly ["pipe", "pipe", "pipe", number];
      env: Record<string, string>;
      timeout: number;
    },
  ) => { status: number | null; stdout: Uint8Array; stderr: Uint8Array };
  // R29-03: the test override applies ONLY to publication. `null` forces the Python-less Node fallback
  // (also on Darwin, where the helper anchors via the verified CIMEDIC_PUBLISH_DIR path).
  const override = publishPythonOverrideForTests;
  const py = override ? override.value : verifiedPythonBinary();
  const forceNode = override !== null && py === null;
  const command = py ?? (process.platform === "linux" || forceNode ? process.execPath : "");
  const argv = py
    ? ["-c", script, ...args]
    : script === PINNED_PUBLISH_PY
      ? ["-e", LINUX_PINNED_JS, "publish", ...args]
      : script === PINNED_PAIR_PY
        ? ["-e", LINUX_PINNED_JS, "pair", ...args]
        : [];
  if (!command || argv.length === 0) {
    throw new Error("pinned publish requires the preflight-verified python interpreter");
  }
  const res = run(command, argv, {
    input,
    stdio: ["pipe", "pipe", "pipe", dirFd],
    env: pythonPublishEnv(fault, dirPath),
    timeout: 30_000,
  });
  if (res.status !== 0) {
    const detail = res.stderr ? Buffer.from(res.stderr).toString("utf8").trim() : "";
    throw new Error(`REPO_OBJECT_TAMPERED: pinned publish failed (${args[0] ?? "object"}${detail ? `: ${detail}` : ""})`);
  }
  return res.stdout ? Buffer.from(res.stdout).toString("utf8") : "";
}

function publishBytesAtDirFd(
  dirFd: number,
  relName: string,
  bytes: Uint8Array,
  mode: number,
  dirPath: string | null,
): boolean {
  // R28-03: fault injection goes through CIMEDIC_PUBLISH_FAULT in the pinned helper —
  // never a host-side /dev/null placeholder write.
  const fault = publishInterruptForTests?.(relName) ?? null;
  const tmp = `.tmp-${randomBytes(8).toString("hex")}`;
  const out = runPinnedPython(PINNED_PUBLISH_PY, [relName, String(mode), tmp], dirFd, bytes, fault, dirPath);
  return out.includes("wrote");
}

function publishPackPairAtDirFd(
  dirFd: number,
  packName: string,
  pack: Uint8Array,
  idxName: string,
  idx: Uint8Array,
  dirPath: string | null,
): boolean {
  const fault = publishInterruptForTests?.(packName) ?? null;
  const packTmp = `.tmp-${randomBytes(8).toString("hex")}`;
  const idxTmp = `.tmp-${randomBytes(8).toString("hex")}`;
  const input = Buffer.concat([Buffer.from(pack), Buffer.from(idx)]);
  const out = runPinnedPython(
    PINNED_PAIR_PY,
    [packName, idxName, "292", packTmp, idxTmp, String(pack.byteLength)],
    dirFd,
    input,
    fault,
    dirPath,
  );
  return out.includes("wrote");
}

function verifyPackBufferMatchesIdx(
  packName: string,
  pack: Uint8Array,
  idxName: string,
  idx: Uint8Array,
  parsed: { readonly names: readonly string[] },
): void {
  const parentDir = fs.realpathSync(os.tmpdir());
  const dir = fs.mkdtempSync(path.join(parentDir, "cimedic-pack-verify-"));
  const parentIdentity = captureStatDevIno(parentDir, "dir");
  // R30-03 (A1 #3 / A2 #1): capture the temp directory identity at creation and open it through a
  // verified parent dirfd chain (O_DIRECTORY|O_NOFOLLOW). A swap landing between mkdtemp and this final
  // open aborts BEFORE any fchmod/write/delete — the impostor's contents and mode bits stay intact.
  const createdIdentity = captureStatDevIno(dir, "dir");
  let pin: { readonly fd: number; readonly release: () => void };
  try {
    pin = pinVerifiedDirFdWithin(parentDir, dir, createdIdentity);
  } catch {
    throw new Error(`REPO_IDENTITY_MISMATCH: verify-pack temp directory swapped at open (${dir})`);
  }
  const dirFd = pin.fd;
  const held = fs.fstatSync(dirFd);
  let verifyOut = "";
  try {
    const fchmodSync = (fs as unknown as { fchmodSync?(fd: number, mode: number): void }).fchmodSync;
    fchmodSync?.(dirFd, 0o700);
    try {
      writeBytesAtHeldDir(dirFd, packName, pack);
      writeBytesAtHeldDir(dirFd, idxName, idx);
      verifyOut = runGitAtDirFd(dirFd, ["verify-pack", "-v", packName]);
    } catch {
      throw new Error(`REPO_OBJECT_TAMPERED: verify-pack failed (${packName})`);
    }
    const unpacked = new Set<string>();
    for (const line of verifyOut.split("\n")) {
      const parts = line.trim().split(/\s+/);
      const oid = parts[0] ?? "";
      const type = (parts[1] ?? "").toLowerCase();
      if (!/^[0-9a-f]{40}$/.test(oid) && !/^[0-9a-f]{64}$/.test(oid)) continue;
      if (type === "commit" || type === "blob" || type === "tree" || type === "tag" || type === "ofs_delta" || type === "ref_delta") {
        unpacked.add(oid);
      }
    }
    if (unpacked.size !== parsed.names.length) {
      throw new Error(`REPO_OBJECT_TAMPERED: pack/idx object set mismatch (${packName})`);
    }
    for (const name of parsed.names) {
      if (!unpacked.has(name)) {
        throw new Error(`REPO_OBJECT_TAMPERED: idx object missing from pack (${name} in ${packName})`);
      }
    }
  } finally {
    // R28-03: delete while the held fd still anchors (dev,ino); never close then rmSync(path).
    let samePath = false;
    try {
      const st = fs.fstatSync(dirFd);
      const heldRaw = held as unknown as { dev?: unknown; ino?: unknown };
      const stRaw = st as unknown as { dev?: unknown; ino?: unknown };
      samePath = stRaw.dev === heldRaw.dev && stRaw.ino === heldRaw.ino;
    } catch {
      samePath = false;
    }
    if (samePath && pathMatchesCapturedIdentity(parentDir, parentIdentity)) {
      try {
        const leaf = path.basename(dir);
        // R29-03: pin the removal to the held (dev,ino). The cleanup fstat above can itself be the swap
        // window; safeRmWithin re-verifies the leaf identity so a swapped verify dir is never deleted.
        const heldId = held as unknown as { dev: number; ino: number };
        safeRmWithin(parentDir, path.join(parentDir, leaf), { dev: heldId.dev, ino: heldId.ino });
      } catch { /* ignore */ }
    }
    pin.release();
  }
}

function publishStagedObjects(
  pins: PinnedGitTarget,
  stage: HostGitStage,
  authorizedNames: ReadonlySet<string>,
): number {
  const stageDir = stage.stageDir;
  assertStageIdentityUnchanged(stage, "publish");
  const stageObjectsDir = path.join(stageDir, "objects");
  let published = 0;
  let shardNames: string[] = [];
  try {
    shardNames = fs.readdirSync(stageObjectsDir).sort();
  } catch {
    return 0;
  }
  const looseTargets: Array<{ readonly shard: string; readonly file: string; readonly name: string }> = [];
  for (const shard of shardNames) {
    if (!/^[0-9a-f]{2}$/.test(shard)) continue;
    const shardDir = path.join(stageObjectsDir, shard);
    const shardSt = fs.lstatSync(shardDir);
    if (shardSt.isSymbolicLink() || !shardSt.isDirectory()) {
      throw new Error(`ESCAPE_OR_SYMLINK: refusing non-directory staged object shard (${shardDir})`);
    }
    for (const file of fs.readdirSync(shardDir).sort()) {
      if (!/^[0-9a-f]{38}$/.test(file) && !/^[0-9a-f]{62}$/.test(file)) continue;
      looseTargets.push({ shard, file, name: `${shard}${file}` });
    }
  }
  const stagePackDir = path.join(stageObjectsDir, "pack");
  let packFiles: string[] = [];
  try {
    packFiles = fs.readdirSync(stagePackDir).sort();
  } catch {
    packFiles = [];
  }
  for (const target of looseTargets) {
    if (!authorizedNames.has(target.name)) {
      throw new Error(`REPO_OBJECT_UNAUTHORIZED: staged loose object not in authorized closure (${target.name})`);
    }
  }
  const stageBytes = new Map<string, Uint8Array>();
  const readStageFileOnce = (absPath: string, label: string): Uint8Array => {
    const cached = stageBytes.get(absPath);
    if (cached) return cached;
    const read = readBoundedRegularFileWithin(stageDir, absPath, MAX_STAGE_OBJECT_BYTES);
    if (!read.ok) {
      throw new Error(`REPO_OBJECT_TAMPERED: staged object unreadable (${label}: ${read.code})`);
    }
    const bytes = new Uint8Array(read.bytes);
    stageBytes.set(absPath, bytes);
    return bytes;
  };
  const packHashes = new Set<string>();
  for (const file of packFiles) {
    const packHash = /^pack-([0-9a-f]{40,64})\.pack$/.exec(file)?.[1];
    if (packHash) packHashes.add(packHash);
  }
  for (const file of packFiles) {
    if (!/^pack-[0-9a-f]{40,64}\.idx$/.test(file)) continue;
    const packHash = /^pack-([0-9a-f]{40,64})\.idx$/.exec(file)?.[1];
    if (!packHash || !packHashes.has(packHash)) {
      throw new Error(`REPO_OBJECT_TAMPERED: orphan staged idx without matching pack (${file})`);
    }
  }
  for (const file of packFiles) {
    if (!/^pack-[0-9a-f]{40,64}\.(pack|idx|rev|promisor|bitmap|keep|mtimes)$/.test(file)) continue;
    const packHash = /^pack-([0-9a-f]{40,64})\./.exec(file)?.[1];
    if (file.endsWith(".pack") && packHash) {
      if (!packFiles.includes(`pack-${packHash}.idx`)) {
        throw new Error(`REPO_OBJECT_TAMPERED: staged pack missing bound idx (${file})`);
      }
      const idxName = `pack-${packHash}.idx`;
      const packBytes = readStageFileOnce(path.join(stagePackDir, file), file);
      const idxBytes = readStageFileOnce(path.join(stagePackDir, idxName), idxName);
      const parsed = readPackIdxObjectNames(idxBytes);
      if (!parsed) {
        throw new Error(`REPO_OBJECT_TAMPERED: staged pack idx unparseable (${file})`);
      }
      for (const name of parsed.names) {
        if (!authorizedNames.has(name)) {
          throw new Error(`REPO_OBJECT_UNAUTHORIZED: staged pack object not in authorized closure (${name} in ${file})`);
        }
      }
      const packTrailer = Buffer.from(packBytes.subarray(packBytes.byteLength - parsed.hashLen)).toString("hex");
      if (parsed.packChecksum !== packTrailer) {
        throw new Error(`REPO_OBJECT_TAMPERED: staged pack/idx trailer pairing mismatch (${file})`);
      }
      verifyStagedPackFileBytes(file, packBytes);
      verifyStagedPackFileBytes(idxName, idxBytes);
      verifyPackBufferMatchesIdx(file, packBytes, idxName, idxBytes, parsed);
    }
  }
  for (const target of looseTargets) {
    const bytes = readStageFileOnce(path.join(stageObjectsDir, target.shard, target.file), target.name);
    verifyLooseObjectContentHash(target.name, bytes);
    if (publishBytesAtDirFd(pins.objectsFd, `${target.shard}/${target.file}`, bytes, 0o444, pins.objectsDir)) {
      published += 1;
    }
  }
  const publishedPairs = new Set<string>();
  for (const file of packFiles) {
    if (!file.endsWith(".pack")) continue;
    const packHash = /^pack-([0-9a-f]{40,64})\.pack$/.exec(file)?.[1];
    if (!packHash) continue;
    const idxName = `pack-${packHash}.idx`;
    const packBytes = readStageFileOnce(path.join(stagePackDir, file), file);
    const idxBytes = readStageFileOnce(path.join(stagePackDir, idxName), idxName);
    if (publishPackPairAtDirFd(pins.packFd, file, packBytes, idxName, idxBytes, path.join(pins.objectsDir, "pack"))) {
      published += 2;
    }
    publishedPairs.add(file);
    publishedPairs.add(idxName);
  }
  for (const file of packFiles) {
    if (!/^pack-[0-9a-f]{40,64}\.(pack|idx|rev|promisor|bitmap|keep|mtimes)$/.test(file)) continue;
    if (publishedPairs.has(file)) continue;
    const bytes = readStageFileOnce(path.join(stagePackDir, file), file);
    verifyStagedPackFileBytes(file, bytes);
    if (publishBytesAtDirFd(pins.packFd, file, bytes, 0o444, path.join(pins.objectsDir, "pack"))) {
      published += 1;
    }
  }
  return published;
}

/** Publish staged refs as loose refs inside the pinned `<repo>.git` (never through a re-openable path). */
function publishStagedRefs(pins: PinnedGitTarget, stage: HostGitStage): string[] {
  const raw = runGitAtDirFd(stage.stageFd, ["for-each-ref", "--format=%(refname)%00%(objectname)"]);
  const published: string[] = [];
  for (const line of raw.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const sepIdx = trimmed.indexOf("\0");
    if (sepIdx <= 0) continue;
    const refName = trimmed.slice(0, sepIdx);
    const objectName = trimmed.slice(sepIdx + 1).trim();
    if (
      !SAFE_GIT_REF_NAME_RE.test(refName) ||
      refName.includes("..") ||
      refName.includes("//") ||
      !/^[0-9a-f]{40}$/.test(objectName)
    ) {
      throw new Error(`REPO_REF_INVALID: refusing to publish staged ref (${refName})`);
    }
    const relUnderRefs = refName.startsWith("refs/") ? refName.slice("refs/".length) : refName;
    publishBytesAtDirFd(pins.refsFd, relUnderRefs, Buffer.from(`${objectName}\n`, "utf8"), 0o644, path.join(pins.gitDir, "refs"));
    published.push(refName);
  }
  return published;
}

function integrationRepoHasVerifiedCommit(gitDir: string, baseCommit?: string): boolean {
  const target = baseCommit && /^[0-9a-f]{40}$/.test(baseCommit) ? baseCommit : "HEAD";
  try {
    return runGitText([`--git-dir=${gitDir}`, "cat-file", "-t", target]).trim() === "commit";
  } catch {
    return false;
  }
}

function ensureBareRepoSkeleton(gitDir: string): void {
  const encoder = new TextEncoder();
  for (const rel of BARE_REPO_SUBDIRS) {
    const dir = path.join(gitDir, rel);
    try {
      const st = fs.lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`ESCAPE_OR_SYMLINK: refusing symlink or non-directory (${dir})`);
      }
    } catch (err) {
      if ((err as { code?: string }).code === "ENOENT") {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      } else if (err instanceof Error && err.message.startsWith("ESCAPE_OR_SYMLINK:")) {
        throw err;
      } else {
        throw err;
      }
    }
  }
  const head = path.join(gitDir, "HEAD");
  try {
    const st = fs.lstatSync(head);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`ESCAPE_OR_SYMLINK: refusing non-file HEAD (${head})`);
    }
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") {
      writeExclusivePinnedFileWithin(gitDir, head, encoder.encode("ref: refs/heads/master\n"), 0o644);
    } else {
      throw err;
    }
  }
  const config = path.join(gitDir, "config");
  try {
    const st = fs.lstatSync(config);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`ESCAPE_OR_SYMLINK: refusing non-file config (${config})`);
    }
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") {
      writeExclusivePinnedFileWithin(
        gitDir,
        config,
        encoder.encode("[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = true\n"),
        0o644,
      );
    } else {
      throw err;
    }
  }
}

function createPinnedBareRepoSkeleton(gitDir: string): void {
  const encoder = new TextEncoder();
  for (const rel of BARE_REPO_SUBDIRS) {
    fs.mkdirSync(path.join(gitDir, rel), { recursive: true, mode: 0o700 });
  }
  writeExclusivePinnedFileWithin(
    gitDir,
    path.join(gitDir, "HEAD"),
    encoder.encode("ref: refs/heads/master\n"),
    0o644,
  );
  writeExclusivePinnedFileWithin(
    gitDir,
    path.join(gitDir, "config"),
    encoder.encode("[core]\n\trepositoryformatversion = 0\n\tfilemode = true\n\tbare = true\n"),
    0o644,
  );
}

function resolveGitDir(repoDir: string): string {
  const absRepo = path.resolve(repoDir);
  captureStatDevIno(absRepo, "dir");
  const dotGit = path.join(absRepo, ".git");
  try {
    const st = fs.lstatSync(dotGit);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`ESCAPE_OR_SYMLINK: refusing symlink or non-directory .git (${dotGit})`);
    }
    return dotGit;
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") {
      return absRepo;
    }
    throw err;
  }
}

function gitBlobSha1Hex(bytes: Uint8Array): string {
  const header = Buffer.from(`blob ${bytes.byteLength}\0`, "utf8");
  const hash = sha1Hasher();
  hash.update(header);
  hash.update(bytes);
  return hash.digest("hex");
}

function isBinaryContent(bytes: Uint8Array): boolean {
  const limit = Math.min(bytes.byteLength, 8192);
  for (let i = 0; i < limit; i += 1) {
    if (bytes[i] === 0) return true;
  }
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return false;
  } catch {
    return true;
  }
}

interface TreeHashItem {
  readonly mode: string;
  readonly name: string;
  readonly isDir: boolean;
  readonly sha1Raw: Uint8Array;
}

function compareGitTreeEntries(a: TreeHashItem, b: TreeHashItem): number {
  const aKey = Buffer.from(a.isDir ? `${a.name}/` : a.name, "utf8");
  const bKey = Buffer.from(b.isDir ? `${b.name}/` : b.name, "utf8");
  const minLen = Math.min(aKey.length, bKey.length);
  for (let i = 0; i < minLen; i += 1) {
    const av = aKey[i] ?? 0;
    const bv = bKey[i] ?? 0;
    if (av !== bv) return av - bv;
  }
  return aKey.length - bKey.length;
}

const STREAM_CHUNK_BYTES = 64 * 1024;
const MAX_PROGRESS_HASH_FILE_BYTES = 8 * 1024 * 1024;
const MAX_PROGRESS_HASH_TOTAL_BYTES = MAX_SNAPSHOT_TOTAL_BYTES;

export interface TreeHashBudgetOptions {
  readonly maxFileBytes?: number;
  readonly maxTotalBytes?: number;
}

interface TreeHashBudgetState {
  readonly maxFileBytes: number;
  readonly maxTotalBytes: number;
  bytesRead: number;
}

function resolveTreeHashBudget(opts?: TreeHashBudgetOptions): TreeHashBudgetState {
  return {
    maxFileBytes: Math.max(1, opts?.maxFileBytes ?? MAX_PROGRESS_HASH_FILE_BYTES),
    maxTotalBytes: Math.max(1, opts?.maxTotalBytes ?? MAX_PROGRESS_HASH_TOTAL_BYTES),
    bytesRead: 0,
  };
}

function digestGitTreeItems(items: TreeHashItem[], isRoot: boolean): Uint8Array | null {
  if (items.length === 0) {
    return isRoot ? Buffer.from("4b825dc642cb6eb9a060e54bf8d69288fbee4904", "hex") : null;
  }
  items.sort(compareGitTreeEntries);
  const chunks: Uint8Array[] = [];
  let bodyLen = 0;
  for (const item of items) {
    const prefix = Buffer.from(`${item.mode} ${item.name}\0`, "utf8");
    chunks.push(prefix, item.sha1Raw);
    bodyLen += prefix.length + item.sha1Raw.length;
  }
  const header = Buffer.from(`tree ${bodyLen}\0`, "utf8");
  const hash = sha1Hasher();
  hash.update(header);
  for (const c of chunks) hash.update(c);
  return Buffer.from(hash.digest("hex"), "hex");
}

function computeDirGitTreeRaw(
  dirPath: string,
  isRoot: boolean,
  budget: TreeHashBudgetState,
): Uint8Array | null {
  const names = fs.readdirSync(dirPath);
  const items: TreeHashItem[] = [];
  for (const name of names) {
    if (isRoot && name === ".git") continue;
    const full = path.join(dirPath, name);
    const st = fs.lstatSync(full);
    if (st.isSymbolicLink()) {
      const targetBytes = Buffer.from(fs.readlinkSync(full, "utf8"), "utf8");
      const shaHex = gitBlobSha1Hex(targetBytes);
      items.push({ mode: "120000", name, isDir: false, sha1Raw: Buffer.from(shaHex, "hex") });
    } else if (st.isDirectory()) {
      const subSha = computeDirGitTreeRaw(full, false, budget);
      if (subSha) {
        items.push({ mode: "40000", name, isDir: true, sha1Raw: subSha });
      }
    } else if (st.isFile()) {
      const fileSize = Number((st as { size?: number }).size ?? 0);
      if (fileSize > budget.maxFileBytes || budget.bytesRead + fileSize > budget.maxTotalBytes) {
        throw new Error(
          `Tree hash byte budget exceeded for ${full} (fileSize=${fileSize}, bytesRead=${budget.bytesRead})`,
        );
      }
      const allowedBytes = Math.min(budget.maxFileBytes, budget.maxTotalBytes - budget.bytesRead);
      const streamed = streamGitBlobSha1(full, allowedBytes);
      if (!streamed) {
        throw new Error(`Tree hash streaming failed or exceeded byte budget for ${full}`);
      }
      budget.bytesRead += streamed.sizeBytes;
      const mode = (st.mode & 0o111) !== 0 ? "100755" : "100644";
      items.push({ mode, name, isDir: false, sha1Raw: Buffer.from(streamed.hash, "hex") });
    }
  }
  return digestGitTreeItems(items, isRoot);
}

interface FsPromisesReadHandleLike {
  stat(): Promise<{ isFile(): boolean; size?: number }>;
  read(
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number | null,
  ): Promise<{ bytesRead: number }>;
  close(): Promise<void>;
}

interface FsPromisesStatLike {
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
  isFile(): boolean;
  mode: number;
  size?: number;
}

interface FsPromisesVcsLike {
  readdir(dirPath: string): Promise<string[]>;
  lstat(targetPath: string): Promise<FsPromisesStatLike>;
  readlink(targetPath: string, encoding: "utf8"): Promise<string>;
  open(filePath: string, flags: number): Promise<FsPromisesReadHandleLike>;
}

function getFsPromises(): FsPromisesVcsLike {
  const promises = (fs as unknown as { promises?: FsPromisesVcsLike }).promises;
  if (!promises) {
    throw new Error("node:fs promises API unavailable");
  }
  return promises;
}

async function streamGitBlobSha1Async(
  absPath: string,
  maxBytes: number,
): Promise<{ hash: string; sizeBytes: number }> {
  const flags =
    (fs.constants.O_RDONLY ?? 0) |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);
  const fsp = getFsPromises();
  const fh = await fsp.open(absPath, flags);
  try {
    const st = await fh.stat();
    if (!st.isFile()) {
      throw new Error(`Refusing to hash non-regular file ${absPath}`);
    }
    const size = Number(st.size ?? 0);
    if (size > maxBytes) {
      throw new Error(`Tree hash byte budget exceeded for ${absPath} (size=${size}, maxBytes=${maxBytes})`);
    }
    const hash = sha1Hasher();
    hash.update(Buffer.from(`blob ${size}\0`, "utf8"));
    const chunk = new Uint8Array(STREAM_CHUNK_BYTES);
    let totalRead = 0;
    while (true) {
      const { bytesRead } = await fh.read(chunk, 0, chunk.length, null);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
      if (totalRead > maxBytes) {
        throw new Error(`Tree hash byte budget exceeded while streaming ${absPath} (${totalRead} > ${maxBytes})`);
      }
      hash.update(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
    }
    return { hash: hash.digest("hex"), sizeBytes: totalRead };
  } finally {
    await fh.close().catch(() => {
      // ignore close error
    });
  }
}

async function computeDirGitTreeRawAsync(
  dirPath: string,
  isRoot: boolean,
  budget: TreeHashBudgetState,
): Promise<Uint8Array | null> {
  const fsp = getFsPromises();
  const names = await fsp.readdir(dirPath);
  const items: TreeHashItem[] = [];
  for (const name of names) {
    if (isRoot && name === ".git") continue;
    const full = path.join(dirPath, name);
    const st = await fsp.lstat(full);
    if (st.isSymbolicLink()) {
      const targetBytes = Buffer.from(await fsp.readlink(full, "utf8"), "utf8");
      const shaHex = gitBlobSha1Hex(targetBytes);
      items.push({ mode: "120000", name, isDir: false, sha1Raw: Buffer.from(shaHex, "hex") });
    } else if (st.isDirectory()) {
      const subSha = await computeDirGitTreeRawAsync(full, false, budget);
      if (subSha) {
        items.push({ mode: "40000", name, isDir: true, sha1Raw: subSha });
      }
    } else if (st.isFile()) {
      const fileSize = Number(st.size ?? 0);
      if (fileSize > budget.maxFileBytes || budget.bytesRead + fileSize > budget.maxTotalBytes) {
        throw new Error(
          `Tree hash byte budget exceeded for ${full} (fileSize=${fileSize}, bytesRead=${budget.bytesRead})`,
        );
      }
      const allowedBytes = Math.min(budget.maxFileBytes, budget.maxTotalBytes - budget.bytesRead);
      const streamed = await streamGitBlobSha1Async(full, allowedBytes);
      budget.bytesRead += streamed.sizeBytes;
      const mode = (st.mode & 0o111) !== 0 ? "100755" : "100644";
      items.push({ mode, name, isDir: false, sha1Raw: Buffer.from(streamed.hash, "hex") });
    }
  }
  return digestGitTreeItems(items, isRoot);
}

export function computeDirectoryTreeHashSync(
  dirPath: string,
  opts?: TreeHashBudgetOptions,
): string {
  const raw = computeDirGitTreeRaw(dirPath, true, resolveTreeHashBudget(opts));
  if (!raw) return "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
  return Buffer.from(raw).toString("hex");
}

export async function computeDirectoryTreeHashAsync(
  dirPath: string,
  opts?: TreeHashBudgetOptions,
): Promise<string> {
  const raw = await computeDirGitTreeRawAsync(dirPath, true, resolveTreeHashBudget(opts));
  if (!raw) return "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
  return Buffer.from(raw).toString("hex");
}

function parseLsTreeOutput(raw: string): TreeEntry[] {
  const entries: TreeEntry[] = [];
  for (const record of raw.split("\0")) {
    if (!record) continue;
    const tabIdx = record.indexOf("\t");
    if (tabIdx === -1) continue;
    const meta = record.slice(0, tabIdx).split(" ");
    const filePath = record.slice(tabIdx + 1);
    const mode = meta[0] ?? "100644";
    const type = meta[1] ?? "blob";
    const hash = meta[2] ?? "";
    if (type === "blob") {
      entries.push({ path: filePath, hash, mode });
    }
  }
  entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  return entries;
}

interface MkTreeNode {
  readonly files: Map<string, { mode: string; hash: string }>;
  readonly dirs: Map<string, MkTreeNode>;
}

function createMkTreeNode(): MkTreeNode {
  return { files: new Map(), dirs: new Map() };
}

function insertEntryIntoMkTree(root: MkTreeNode, entryPath: string, mode: string, hash: string): void {
  const parts = entryPath.split("/");
  let cursor = root;
  for (let i = 0; i < parts.length - 1; i += 1) {
    const seg = parts[i] ?? "";
    let next = cursor.dirs.get(seg);
    if (!next) {
      next = createMkTreeNode();
      cursor.dirs.set(seg, next);
    }
    cursor = next;
  }
  const leaf = parts[parts.length - 1] ?? "";
  cursor.files.set(leaf, { mode, hash });
}

function buildGitTreeRecursive(stage: HostGitStage, node: MkTreeNode): string {
  const lines: string[] = [];
  for (const [name, info] of node.files.entries()) {
    lines.push(`${info.mode} blob ${info.hash}\t${name}`);
  }
  for (const [name, child] of node.dirs.entries()) {
    const childTreeHash = buildGitTreeRecursive(stage, child);
    lines.push(`040000 tree ${childTreeHash}\t${name}`);
  }
  lines.sort();
  const input = lines.length > 0 ? `${lines.join("\n")}\n` : "";
  return runGitAtDirFd(stage.stageFd, ["mktree"], { input }).trim();
}

function parseNumstat(raw: string): FileDiffStat[] {
  const out: FileDiffStat[] = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const added = parts[0] === "-" ? 0 : Number(parts[0]) || 0;
    const removed = parts[1] === "-" ? 0 : Number(parts[1]) || 0;
    const filePath = parts.slice(2).join("\t");
    out.push({ path: filePath, added, removed });
  }
  return out;
}

function sameTreeListings(a: readonly TreeEntry[], b: readonly TreeEntry[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const x = a[i];
    const y = b[i];
    if (!x || !y || x.path !== y.path || x.hash !== y.hash || x.mode !== y.mode) {
      return false;
    }
  }
  return true;
}

function validateExportEntryPath(entryPath: string): string[] {
  if (!entryPath || entryPath.includes("\0") || entryPath.includes("\\")) {
    throw new Error(`INV-TR-4 violation: refusing to export unsafe path (${entryPath})`);
  }
  if (entryPath.startsWith("/") || /^[a-zA-Z]:/.test(entryPath)) {
    throw new Error(`INV-TR-4 violation: refusing to export absolute path (${entryPath})`);
  }
  const segments = entryPath.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg === ".git") {
      throw new Error(`INV-TR-4 violation: refusing to export unsafe or .git segment (${entryPath})`);
    }
  }
  return segments;
}

function ensureSafeDestDir(destDir: string): string {
  try {
    const st = fs.lstatSync(destDir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`Refusing to export into symlink or non-directory (${destDir})`);
    }
  } catch (err) {
    if ((err as { code?: string }).code === "ENOENT") {
      fs.mkdirSync(destDir, { recursive: true, mode: 0o700 });
    } else {
      throw err;
    }
  }
  return fs.realpathSync(destDir);
}

export function createGitVcs(opts?: GitVcsOptions): Vcs {
  // Zero IO during construction (C1-ARCH-02 / C6-FAC-02).
  // Pin bare repository `(dev, ino)` + `objects/` `(dev, ino)` across init/fetch/commit/read operations (R18-04 / A2 #4).
  const pinnedRepoByPath = new Map<string, PinnedBareRepoIdentity>();

  function resolveBoundBareTarget(
    repoDir: string,
    createReposDir: boolean,
  ): { readonly targetGitDir: string; readonly anchorRoot: string; readonly pinKey: string } {
    if (opts?.dataDir) {
      const reposDirPath = path.join(path.resolve(opts.dataDir), "repos");
      const safeReposDir = createReposDir
        ? ensureSafeDirWithin(opts.dataDir, reposDirPath, 0o700)
        : assertNoSymlinkAncestorsWithin(opts.dataDir, reposDirPath, true);
      if (!createReposDir) {
        captureStatDevIno(safeReposDir, "dir");
      }
      const isAbs = (p: string): boolean => p.startsWith("/") || p.startsWith("\\") || /^[a-zA-Z]:/.test(p);
      const absTarget = path.resolve(repoDir);
      let rel = path.relative(path.resolve(reposDirPath), absTarget);
      if (rel.startsWith("..") || isAbs(rel)) {
        rel = path.relative(safeReposDir, absTarget);
      }
      if (!rel || rel.startsWith("..") || isAbs(rel) || rel.includes(path.sep)) {
        throw new Error(`REPO_ESCAPE: git repository path escapes <dataDir>/repos (${repoDir})`);
      }
      assertSafeSingleSegmentId(rel, "integrationRepoName");
      const safeTarget = assertNoSymlinkAncestorsWithin(opts.dataDir, path.join(safeReposDir, rel), true);
      return {
        targetGitDir: safeTarget,
        anchorRoot: safeReposDir,
        pinKey: safeTarget,
      };
    }

    const absTarget = path.resolve(repoDir);
    const parentDir = path.dirname(absTarget);
    if (createReposDir) {
      fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    }
    captureStatDevIno(parentDir, "dir");
    if (path.basename(parentDir) === "repos") {
      captureStatDevIno(path.dirname(parentDir), "dir");
    }
    const realParent = fs.realpathSync(parentDir);
    const leaf = path.basename(absTarget);
    assertSafeSingleSegmentId(leaf, "integrationRepoName");
    const safeTarget = path.join(realParent, leaf);
    try {
      const st = fs.lstatSync(safeTarget);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        throw new Error(`ESCAPE_OR_SYMLINK: refusing symlink or non-directory git repository (${safeTarget})`);
      }
    } catch (err) {
      if ((err as { code?: string }).code !== "ENOENT") {
        throw err;
      }
    }
    return {
      targetGitDir: safeTarget,
      anchorRoot: realParent,
      pinKey: safeTarget,
    };
  }

  function verifyAndPinExistingBareRepo(repoDir: string): PinnedBareRepoIdentity {
    const { targetGitDir, anchorRoot, pinKey } = resolveBoundBareTarget(repoDir, false);
    const identity = verifyBareRepoLayoutAndConfig(targetGitDir, anchorRoot, true);
    const prev = pinnedRepoByPath.get(pinKey);
    if (prev) {
      if (
        prev.dev !== identity.dev ||
        prev.ino !== identity.ino ||
        prev.objectsDev !== identity.objectsDev ||
        prev.objectsIno !== identity.objectsIno
      ) {
        throw new Error(
          `REPO_IDENTITY_MISMATCH: pinned bare repository (dev, ino) swapped (${targetGitDir})`,
        );
      }
    } else {
      pinnedRepoByPath.set(pinKey, identity);
    }
    return identity;
  }

  function resolveVerifiedReadGitDir(repoDir: string): {
    readonly gitDir: string;
    readonly pinned: PinnedBareRepoIdentity | null;
  } {
    if (opts?.dataDir) {
      const pinned = verifyAndPinExistingBareRepo(repoDir);
      return { gitDir: pinned.realGitDir, pinned };
    }
    const gitDir = resolveGitDir(repoDir);
    const isNonBare = path.basename(gitDir) === ".git";
    if (isNonBare) {
      const realRepoParent = fs.realpathSync(path.dirname(gitDir));
      verifyBareRepoLayoutAndConfig(gitDir, realRepoParent, false);
      return { gitDir, pinned: null };
    }
    const pinned = verifyAndPinExistingBareRepo(repoDir);
    return { gitDir: pinned.realGitDir, pinned };
  }

  const vcs: Vcs = {
    async initIntegrationRepo(integrationRepoDir: string, sourceRepoDir: string, baseCommit: string): Promise<void> {
      const { targetGitDir, anchorRoot, pinKey } = resolveBoundBareTarget(integrationRepoDir, true);
      const stageRootDir = resolveHostGitStageRoot(targetGitDir, opts?.dataDir);
      const hostLock = acquireHostGitLock(path.dirname(stageRootDir));
      try {
        let exists = true;
        try {
          const st = fs.lstatSync(targetGitDir);
          if (st.isSymbolicLink() || !st.isDirectory()) {
            throw new Error(`ESCAPE_OR_SYMLINK: refusing symlink or non-directory integration repo (${targetGitDir})`);
          }
        } catch (err) {
          if ((err as { code?: string }).code === "ENOENT") {
            exists = false;
          } else {
            throw err;
          }
        }
        if (!exists) {
          // R19-01: `mkdir` NEVER follows a pre-existing symlink, so the initial bare repository can
          // never be redirected into an external target by a racing swap. The layout itself is written
          // through descriptor-pinned exclusive writes, so ZERO subprocess writes through this path.
          try {
            fs.mkdirSync(targetGitDir, { mode: 0o700 });
          } catch (err) {
            if ((err as { code?: string }).code === "EEXIST") {
              const raced = fs.lstatSync(targetGitDir);
              if (raced.isSymbolicLink() || !raced.isDirectory()) {
                throw new Error(`ESCAPE_OR_SYMLINK: refusing symlink or non-directory integration repo (${targetGitDir})`);
              }
              exists = true;
            } else {
              throw err;
            }
          }
          if (!exists) {
            createPinnedBareRepoSkeleton(targetGitDir);
          }
        }
        if (exists && !integrationRepoHasVerifiedCommit(targetGitDir)) {
          ensureBareRepoSkeleton(targetGitDir);
        }
        const pins = pinVerifiedGitTarget(targetGitDir);
        try {
          const beforePin = verifyBareRepoLayoutAndConfig(targetGitDir, anchorRoot, true);
          const existingPin = pinnedRepoByPath.get(pinKey);
          if (existingPin) {
            if (
              existingPin.dev !== beforePin.dev ||
              existingPin.ino !== beforePin.ino ||
              existingPin.objectsDev !== beforePin.objectsDev ||
              existingPin.objectsIno !== beforePin.objectsIno
            ) {
              throw new Error(
                `REPO_IDENTITY_MISMATCH: pinned bare repository (dev, ino) swapped before fetch (${targetGitDir})`,
              );
            }
          } else {
            pinnedRepoByPath.set(pinKey, beforePin);
          }
          // R19-01: fetch into a private staging repository, then publish objects + refs through
          // pinned writes only after re-verifying every pinned descriptor and pinned path.
          const stage = createHostGitStage(stageRootDir, beforePin.realGitDir);
          try {
            runGitInVerifiedStage(stage, [
              "fetch",
              "--no-tags",
              "--quiet",
              sourceRepoDir,
              "refs/heads/*:refs/cimedic-src/heads/*",
              "HEAD:refs/cimedic-src/HEAD",
            ]);
            verifyPinnedGitTargetIntact(pins);
            const refTips = runGitAtDirFd(stage.stageFd, ["for-each-ref", "--format=%(objectname)", "refs/cimedic-src"]);
            const authorized = collectAuthorizedStagedObjectNames(
              stage,
              refTips.split("\n").map((l) => l.trim()).filter((h) => /^[0-9a-f]{40}$/.test(h)),
            );
            publishStagedObjects(pins, stage, authorized);
            publishStagedRefs(pins, stage);
          } finally {
            stage.remove();
          }
          verifyPinnedGitTargetIntact(pins);
          assertPinnedBareRepoUnchanged(beforePin.realGitDir, beforePin);
          const objType = runGitText([`--git-dir=${beforePin.realGitDir}`, "cat-file", "-t", baseCommit]).trim();
          if (objType !== "commit") {
            throw new Error(`baseCommit ${baseCommit} is not a commit in integration repo`);
          }
          verifyPinnedGitTargetIntact(pins);
        } finally {
          closePinnedGitTarget(pins);
        }
      } finally {
        hostLock.release();
      }
    },

    async listTree(repoDir: string, commit: string): Promise<TreeEntry[]> {
      const { gitDir, pinned } = resolveVerifiedReadGitDir(repoDir);
      const raw = runGitText([`--git-dir=${gitDir}`, "ls-tree", "-r", "-z", commit]);
      if (pinned) assertPinnedBareRepoUnchanged(gitDir, pinned);
      return parseLsTreeOutput(raw);
    },

    async exportTree(repoDir: string, commit: string, destDir: string): Promise<void> {
      const { gitDir, pinned } = resolveVerifiedReadGitDir(repoDir);
      const entries = await vcs.listTree(gitDir, commit);
      const validated: Array<{ readonly entry: TreeEntry; readonly segments: string[] }> = [];
      for (const entry of entries) {
        const segments = validateExportEntryPath(entry.path);
        validated.push({ entry, segments });
      }
      const realDest = ensureSafeDestDir(destDir);
      const realDestPrefix = realDest.endsWith(path.sep) ? realDest : `${realDest}${path.sep}`;
      for (const { entry, segments } of validated) {
        const targetPath = path.join(realDest, ...segments);
        if (!targetPath.startsWith(realDestPrefix)) {
          throw new Error(`INV-TR-4 violation: resolved export path escaped destination (${entry.path})`);
        }
        if (pinned) assertPinnedBareRepoUnchanged(gitDir, pinned);
        // R14-07 (A2 #7): Fetch git blob BEFORE pinning the parent directory chain so ZERO synchronous
        // git invocations sit between directory verification and file creation / fchmodSync!
        const bytes = runGitBytes([`--git-dir=${gitDir}`, "cat-file", "blob", entry.hash]);
        const fileMode = entry.mode === "100755" ? 0o755 : 0o644;
        writeExclusivePinnedFileWithin(realDest, targetPath, bytes, fileMode);
      }
    },

    async computeTreeHash(dir: string): Promise<string> {
      return computeDirectoryTreeHashAsync(dir);
    },

    async hashFileNoWrite(filePath: string): Promise<string> {
      return runGitText(["hash-object", filePath]).trim();
    },

    async commitSnapshot(
      repoDir: string,
      baseCommit: string,
      entries: readonly SnapshotEntry[],
    ): Promise<CommitSnapshotResult> {
      const pinned = verifyAndPinExistingBareRepo(repoDir);
      const gitDir = pinned.realGitDir;
      const stageRootDir = resolveHostGitStageRoot(gitDir, opts?.dataDir);
      const hostLock = acquireHostGitLock(path.dirname(stageRootDir));
      const pins = pinVerifiedGitTarget(gitDir);
      try {
        const baseEntries = await vcs.listTree(gitDir, baseCommit);
        const snapshotListing: TreeEntry[] = entries
          .filter((e) => !e.isSymlink)
          .map((e) => ({ path: e.path, hash: e.hash, mode: e.mode }))
          .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

        if (sameTreeListings(baseEntries, snapshotListing)) {
          verifyPinnedGitTargetIntact(pins);
          assertPinnedBareRepoUnchanged(gitDir, pinned);
          return {
            resultCommit: baseCommit,
            diffText: "",
            files: [],
          };
        }

        // R4-4 defense-in-depth: refuse secret-bearing paths BEFORE writing ANY git blob/tree/commit object
        for (const entry of entries) {
          const pathRed = redact(entry.path, []);
          if (pathRed.hits.length > 0) {
            throw new Error(`Refusing to commit secret-bearing path (${pathRed.text})`);
          }
        }

        const baseByPath = new Map(baseEntries.map((e) => [e.path, e]));
        const root = createMkTreeNode();
        // R19-01 (A1 #1 / A2 #1): construct EVERY blob/tree/commit inside a private staging repository
        // and publish into the pinned object store only after re-verifying all pinned descriptors, so a
        // same-UID swap can never redirect a single object into an external target.
        const stage = createHostGitStage(stageRootDir, gitDir);
        let resultCommit = "";
        const authorizedStaged = new Set<string>();
        try {
          for (const entry of entries) {
            if (entry.isSymlink) {
              throw new Error(`Refusing to commit symlink entry ${entry.path}`);
            }
            const base = baseByPath.get(entry.path);
            if (base && base.hash === entry.hash && entry.contentBytes.byteLength === 0) {
              insertEntryIntoMkTree(root, entry.path, entry.mode, base.hash);
              authorizedStaged.add(base.hash);
              continue;
            }
            const writtenHash = runGitInVerifiedStage(stage, ["hash-object", "-w", "--stdin"], {
              input: entry.contentBytes,
            }).trim();
            if (writtenHash !== entry.hash) {
              throw new Error(`Blob hash mismatch for ${entry.path}: expected ${entry.hash}, got ${writtenHash}`);
            }
            authorizedStaged.add(writtenHash);
            insertEntryIntoMkTree(root, entry.path, entry.mode, writtenHash);
          }

          const rootTreeHash = buildGitTreeRecursive(stage, root);
          authorizedStaged.add(rootTreeHash);
          const treeListing = runGitAtDirFd(stage.stageFd, ["ls-tree", "-r", rootTreeHash]);
          for (const line of treeListing.split("\n")) {
            const parts = line.trim().split(/\s+/);
            const objHash = parts.length >= 4 ? parts[2] : undefined;
            if (objHash && /^[0-9a-f]{40}$/.test(objHash)) authorizedStaged.add(objHash);
          }
          resultCommit = runGitInVerifiedStage(
            stage,
            ["commit-tree", rootTreeHash, "-p", baseCommit, "-m", "cimedic snapshot"],
            { env: COMMIT_GIT_ENV },
          ).trim();
          authorizedStaged.add(resultCommit);
          // R21-02: bind publish to the exact commit-tree closure (commit + reachable trees/blobs).
          try {
            const revList = runGitInVerifiedStage(stage, ["rev-list", "--objects", resultCommit], {}).trim();
            for (const line of revList.split("\n")) {
              const hash = line.trim().split(/\s+/)[0] ?? "";
              if (/^[0-9a-f]{40}$/.test(hash) || /^[0-9a-f]{64}$/.test(hash)) {
                authorizedStaged.add(hash);
              }
            }
          } catch {
            // Tamper/fault tests may build an invalid object graph; fall back to the manually tracked set.
          }
          verifyPinnedGitTargetIntact(pins);
          let stagedTree: TreeEntry[];
          try {
            stagedTree = parseLsTreeOutput(
              runGitAtDirFd(stage.stageFd, ["ls-tree", "-r", "-z", resultCommit]),
            );
          } catch (err) {
            throw new Error(
              `REPO_OBJECT_TAMPERED: staged commit tree unreadable before publication (${err instanceof Error ? err.message : String(err)})`,
            );
          }
          if (!sameTreeListings(stagedTree, snapshotListing)) {
            throw new Error("C6-INT-02 invariant violation: committed git ls-tree differs from snapshot");
          }
          publishStagedObjects(pins, stage, authorizedStaged);
        } finally {
          stage.remove();
        }
        verifyPinnedGitTargetIntact(pins);
        assertPinnedBareRepoUnchanged(gitDir, pinned);

        // C6-INT-02: assert committed tree equals the accepted snapshot byte-for-byte
        const verifiedTree = await vcs.listTree(gitDir, resultCommit);
        if (!sameTreeListings(verifiedTree, snapshotListing)) {
          throw new Error("C6-INT-02 invariant violation: committed git ls-tree differs from snapshot");
        }

        const diffText = await vcs.diffText(gitDir, baseCommit, resultCommit);
        const numstatRaw = runGitText([
          `--git-dir=${gitDir}`,
          "diff",
          "--numstat",
          baseCommit,
          resultCommit,
        ]);
        verifyPinnedGitTargetIntact(pins);
        assertPinnedBareRepoUnchanged(gitDir, pinned);
        const files = parseNumstat(numstatRaw);

        return { resultCommit, diffText, files };
      } finally {
        closePinnedGitTarget(pins);
        hostLock.release();
      }
    },

    async diffNames(repoDir: string, baseCommit: string, headCommit: string): Promise<string[]> {
      const { gitDir, pinned } = resolveVerifiedReadGitDir(repoDir);
      const raw = runGitText([
        `--git-dir=${gitDir}`,
        "diff",
        "--name-status",
        "-z",
        "--find-renames",
        baseCommit,
        headCommit,
      ]);
      if (pinned) assertPinnedBareRepoUnchanged(gitDir, pinned);
      const tokens = raw.split("\0");
      const out: string[] = [];
      const seen = new Set<string>();
      const pushUnique = (p: string): void => {
        if (p.length > 0 && !seen.has(p)) {
          seen.add(p);
          out.push(p);
        }
      };
      let i = 0;
      while (i < tokens.length) {
        const status = tokens[i] ?? "";
        i += 1;
        if (!status) continue;
        const firstPath = tokens[i] ?? "";
        i += 1;
        pushUnique(firstPath);
        if (status.startsWith("R") || status.startsWith("C")) {
          const secondPath = tokens[i] ?? "";
          i += 1;
          pushUnique(secondPath);
        }
      }
      return out;
    },

    async diffText(repoDir: string, baseCommit: string, headCommit: string): Promise<string> {
      const { gitDir, pinned } = resolveVerifiedReadGitDir(repoDir);
      const res = runGitText([
        `--git-dir=${gitDir}`,
        "diff",
        "--binary",
        "--find-renames",
        baseCommit,
        headCommit,
      ]);
      if (pinned) assertPinnedBareRepoUnchanged(gitDir, pinned);
      return res;
    },

    async countObjects(repoDir: string): Promise<number> {
      const { gitDir, pinned } = resolveVerifiedReadGitDir(repoDir);
      const raw = runGitText([`--git-dir=${gitDir}`, "count-objects", "-v"]);
      if (pinned) assertPinnedBareRepoUnchanged(gitDir, pinned);
      let total = 0;
      for (const line of raw.split("\n")) {
        const m = /^(count|in-pack):\s*(\d+)$/.exec(line.trim());
        if (m) total += Number(m[2]) || 0;
      }
      return total;
    },
  };

  return vcs;
}

export interface EvaluateWorkspaceSnapshotParams {
  readonly vcs: Vcs;
  readonly integrationRepoDir: string;
  readonly baseCommit: string;
  readonly treeDir: string;
  readonly taskScopeGlobs: readonly string[];
  readonly allowedScopeGlobs: readonly string[];
  readonly knownSecrets?: readonly string[];
}

export interface WorkspaceSnapshotEvaluation {
  readonly scopeOk: boolean;
  readonly outOfScope: string[];
  readonly entries: SnapshotEntry[];
}

const fsReadSync = (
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

interface WalkedWorkspaceFile {
  readonly path: string;
  readonly absPath: string;
  readonly isSymlink: boolean;
  readonly sizeBytes: number;
  readonly mode: string;
  readonly symlinkTarget?: string;
}

interface WalkWorkspaceResult {
  readonly files: WalkedWorkspaceFile[];
  readonly unreadablePaths: string[];
  readonly walkIncomplete: boolean;
}

function isConfirmedEnoent(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    (err as { code?: unknown }).code === "ENOENT"
  );
}

function walkWorkspaceMetadata(treeDir: string): WalkWorkspaceResult {
  const files: WalkedWorkspaceFile[] = [];
  const unreadablePaths: string[] = [];
  const unreadableSeen = new Set<string>();

  function recordUnreadable(relPath: string): void {
    const key = relPath || ".";
    if (!unreadableSeen.has(key)) {
      unreadableSeen.add(key);
      unreadablePaths.push(key);
    }
  }

  // Root treeDir must exist and be a real directory (not missing, unreadable, or symlink)
  let rootSt: ReturnType<typeof fs.lstatSync>;
  try {
    rootSt = fs.lstatSync(treeDir);
  } catch {
    recordUnreadable(".");
    return { files, unreadablePaths, walkIncomplete: true };
  }
  if (rootSt.isSymbolicLink() || !rootSt.isDirectory()) {
    recordUnreadable(".");
    return { files, unreadablePaths, walkIncomplete: true };
  }

  function walk(absDir: string, relPrefix: string): void {
    let names: string[];
    try {
      names = fs.readdirSync(absDir).sort();
    } catch (err) {
      // Only tolerate confirmed ENOENT on a non-root subdirectory; all EACCES/EPERM/EIO/etc. fail closed
      if (relPrefix === "" || !isConfirmedEnoent(err)) {
        recordUnreadable(relPrefix || ".");
      }
      return;
    }
    for (const name of names) {
      const absPath = path.join(absDir, name);
      const relPath = relPrefix ? `${relPrefix}/${name}` : name;
      let st: ReturnType<typeof fs.lstatSync>;
      try {
        st = fs.lstatSync(absPath);
      } catch (err) {
        if (!isConfirmedEnoent(err)) {
          recordUnreadable(relPath);
        }
        continue;
      }
      if (st.isSymbolicLink()) {
        let symlinkTarget: string | undefined;
        try {
          symlinkTarget = fs.readlinkSync(absPath, "utf8");
        } catch (err) {
          if (!isConfirmedEnoent(err)) {
            recordUnreadable(relPath);
          }
        }
        files.push({
          path: relPath,
          absPath,
          isSymlink: true,
          sizeBytes: 0,
          mode: "120000",
          ...(symlinkTarget !== undefined ? { symlinkTarget } : {}),
        });
      } else if (st.isDirectory()) {
        walk(absPath, relPath);
      } else if (st.isFile()) {
        const mode = (st.mode & 0o111) !== 0 ? "100755" : "100644";
        const fileSize = Number((st as { size?: number }).size ?? 0);
        files.push({
          path: relPath,
          absPath,
          isSymlink: false,
          sizeBytes: fileSize,
          mode,
        });
      } else {
        // Non-regular special files (FIFO/socket/device) cannot be snapshotted safely -> fail closed
        recordUnreadable(relPath);
      }
    }
  }
  walk(treeDir, "");
  return { files, unreadablePaths, walkIncomplete: unreadablePaths.length > 0 };
}

function openReadOnlyRegularNoFollow(absPath: string): { fd: number; size: number } | null {
  const flags =
    (fs.constants.O_RDONLY ?? 0) |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_NONBLOCK ?? 0);
  let fd: number;
  try {
    fd = fs.openSync(absPath, flags);
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      fs.closeSync(fd);
      return null;
    }
    return { fd, size: Number((st as { size?: number }).size ?? 0) };
  } catch {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
    return null;
  }
}

/**
 * Streams a file in fixed 64 KiB chunks to compute its exact Git blob SHA-1 using O(1) memory.
 * Never retains file contents in memory; when maxBytes is provided, aborts before reading oversized files.
 */
function streamGitBlobSha1(
  absPath: string,
  maxBytes?: number,
): { hash: string; sizeBytes: number } | null {
  const opened = openReadOnlyRegularNoFollow(absPath);
  if (!opened) return null;
  const { fd, size } = opened;
  try {
    if (maxBytes !== undefined && size > maxBytes) {
      return null;
    }
    const hash = sha1Hasher();
    hash.update(Buffer.from(`blob ${size}\0`, "utf8"));
    const chunk = new Uint8Array(STREAM_CHUNK_BYTES);
    let totalRead = 0;
    while (true) {
      const n = fsReadSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      totalRead += n;
      if (maxBytes !== undefined && totalRead > maxBytes) {
        return null;
      }
      hash.update(n === chunk.length ? chunk : chunk.subarray(0, n));
    }
    return { hash: hash.digest("hex"), sizeBytes: totalRead };
  } catch {
    return null;
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
  }
}

interface BoundedFileReadResult {
  readonly readable: boolean;
  readonly exceededFileSize: boolean;
  readonly sizeBytes: number;
  readonly hash: string;
  readonly isBinary: boolean;
  readonly contentBytes: Uint8Array;
}

/**
 * Reads a file in bounded 64 KiB chunks up to maxBytes (never allocates > maxBytes).
 * When retainBuffer is false or file exceeds maxBytes, returns an empty Uint8Array.
 */
function readAndHashFileBounded(
  absPath: string,
  maxBytes: number,
  retainBuffer: boolean,
): BoundedFileReadResult {
  const opened = openReadOnlyRegularNoFollow(absPath);
  if (!opened) {
    return {
      readable: false,
      exceededFileSize: false,
      sizeBytes: 0,
      hash: "",
      isBinary: false,
      contentBytes: new Uint8Array(0),
    };
  }
  const { fd, size } = opened;
  try {
    if (size > maxBytes) {
      return {
        readable: true,
        exceededFileSize: true,
        sizeBytes: size,
        hash: "",
        isBinary: false,
        contentBytes: new Uint8Array(0),
      };
    }
    const chunk = new Uint8Array(Math.min(STREAM_CHUNK_BYTES, Math.max(1, size + 1)));
    const chunks: Uint8Array[] = [];
    let totalRead = 0;
    while (true) {
      const n = fsReadSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      totalRead += n;
      if (totalRead > maxBytes) {
        return {
          readable: true,
          exceededFileSize: true,
          sizeBytes: totalRead,
          hash: "",
          isBinary: false,
          contentBytes: new Uint8Array(0),
        };
      }
      const copy = new Uint8Array(n);
      copy.set(chunk.subarray(0, n));
      chunks.push(copy);
    }
    const full = new Uint8Array(totalRead);
    let offset = 0;
    for (const part of chunks) {
      full.set(part, offset);
      offset += part.byteLength;
    }
    const hash = gitBlobSha1Hex(full);
    const binary = isBinaryContent(full);
    return {
      readable: true,
      exceededFileSize: false,
      sizeBytes: totalRead,
      hash,
      isBinary: binary,
      contentBytes: retainBuffer ? full : new Uint8Array(0),
    };
  } catch {
    return {
      readable: false,
      exceededFileSize: false,
      sizeBytes: size,
      hash: "",
      isBinary: false,
      contentBytes: new Uint8Array(0),
    };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore
    }
  }
}

function sanitizeSecretPathForMarker(rawPath: string, knownSecrets: readonly string[]): string {
  const redactedText = redact(rawPath, knownSecrets).text;
  const normalized = redactedText
    .replace(/\[REDACTED:[A-Za-z0-9_]+\]/g, "REDACTED")
    .replace(/[^A-Za-z0-9._/-]/g, "_")
    .slice(0, 200);
  return normalized.length > 0 ? normalized : "redacted_path";
}

function bytesHaveSecret(bytes: Uint8Array, isBinary: boolean, knownSecrets: readonly string[]): boolean {
  if (bytes.byteLength === 0) return false;
  const utf8Text = Buffer.from(bytes).toString("utf8");
  if (redact(utf8Text, knownSecrets).hits.length > 0) return true;
  if (isBinary) {
    const latin1Text = Buffer.from(bytes).toString("latin1");
    if (redact(latin1Text, knownSecrets).hits.length > 0) return true;
  }
  return false;
}

export async function evaluateWorkspaceSnapshot(
  params: EvaluateWorkspaceSnapshotParams,
): Promise<WorkspaceSnapshotEvaluation> {
  const baseEntries = await params.vcs.listTree(params.integrationRepoDir, params.baseCommit);
  const baseByPath = new Map(baseEntries.map((e) => [e.path, e]));
  const knownSecrets = params.knownSecrets ?? [];
  const walkResult = walkWorkspaceMetadata(params.treeDir);
  // R6-05 (A1-4 / A2-C6): Fail closed on ANY incomplete walk (EACCES/EIO/missing root/special file)
  // BEFORE computing deletions, so unreadable subtrees NEVER turn baseline files into accepted deletions.
  if (walkResult.walkIncomplete) {
    const markers: string[] = [];
    const seen = new Set<string>();
    for (const rawPath of walkResult.unreadablePaths) {
      let marker: string;
      if (redact(rawPath, knownSecrets).hits.length > 0) {
        marker = `<secret:${sanitizeSecretPathForMarker(rawPath, knownSecrets)}>`;
      } else {
        const safe = rawPath
          .replace(/[^A-Za-z0-9._/-]/g, "_")
          .replace(/^\.+$/, "")
          .slice(0, 200);
        marker = safe.length > 0 ? `<limits:unreadable/${safe}>` : "<limits:unreadable>";
      }
      if (!seen.has(marker)) {
        seen.add(marker);
        markers.push(marker);
      }
    }
    const outOfScope =
      markers.length === 0
        ? ["<limits:unreadable>"]
        : markers.length > MAX_OUT_OF_SCOPE_ENTRIES
          ? [...markers.slice(0, MAX_OUT_OF_SCOPE_ENTRIES - 1), "<limits:more_than_50_paths>"]
          : markers;
    return {
      scopeOk: false,
      outOfScope,
      entries: [],
    };
  }

  const walked = walkResult.files;
  const walkedPaths = new Set(walked.map((w) => w.path));

  const permits = (p: string): boolean => defaultScopePermits(p, params.taskScopeGlobs, params.allowedScopeGlobs);

  // R5-07 / R7-05 (A2 C6 / OOM 137): Pre-check quota from lstat metadata BEFORE reading any file contents into memory!
  let guaranteedAddedCount = 0;
  let guaranteedAddedBytes = 0;
  let preRejectedByMetadata = false;
  let preRejectedByQuota = false;
  for (const meta of walked) {
    const base = baseByPath.get(meta.path);
    if (!base) {
      guaranteedAddedCount += 1;
      guaranteedAddedBytes += meta.sizeBytes;
      if (guaranteedAddedCount > MAX_SNAPSHOT_FILES || guaranteedAddedBytes > MAX_SNAPSHOT_TOTAL_BYTES) {
        preRejectedByQuota = true;
        preRejectedByMetadata = true;
      } else if (meta.isSymlink || meta.sizeBytes > MAX_SNAPSHOT_FILE_BYTES || !permits(meta.path)) {
        preRejectedByMetadata = true;
      }
    } else if (meta.isSymlink) {
      preRejectedByMetadata = true;
    }
  }

  let snapshotWillReject = preRejectedByMetadata;
  let changedCount = 0;
  let cumulativeChangedBytes = 0;
  const changes: SnapshotChangeFact[] = [];
  const retainedEntries: SnapshotEntry[] = [];

  function dropRetainedBuffers(): void {
    snapshotWillReject = true;
    for (let i = 0; i < retainedEntries.length; i += 1) {
      const e = retainedEntries[i];
      if (e && e.contentBytes.byteLength > 0) {
        retainedEntries[i] = { ...e, contentBytes: new Uint8Array(0) };
      }
    }
  }

  for (const meta of walked) {
    const base = baseByPath.get(meta.path);
    const pathHasSecret = redact(meta.path, knownSecrets).hits.length > 0;

    if (meta.isSymlink) {
      dropRetainedBuffers();
      changedCount += 1;
      const targetHasSecret =
        meta.symlinkTarget !== undefined && redact(meta.symlinkTarget, knownSecrets).hits.length > 0;
      changes.push({
        path: meta.path,
        kind: base ? "modified" : "added",
        isSymlink: true,
        sizeBytes: 0,
        hasSecret: pathHasSecret || targetHasSecret,
        ...(pathHasSecret
          ? { pathHasSecret: true, safePath: sanitizeSecretPathForMarker(meta.path, knownSecrets) }
          : {}),
      });
      continue;
    }

    // Oversized file detected by lstat BEFORE reading any bytes into memory
    if (meta.sizeBytes > MAX_SNAPSHOT_FILE_BYTES) {
      if (!base) {
        // Added oversized file: guaranteed rejection without reading a single byte!
        dropRetainedBuffers();
        changedCount += 1;
        cumulativeChangedBytes += meta.sizeBytes;
        changes.push({
          path: meta.path,
          kind: "added",
          isSymlink: false,
          sizeBytes: meta.sizeBytes,
          hasSecret: pathHasSecret,
          ...(pathHasSecret
            ? { pathHasSecret: true, safePath: sanitizeSecretPathForMarker(meta.path, knownSecrets) }
            : {}),
        });
        continue;
      }
      // Base file > 1 MiB: verify via O(1)-memory streaming hash whether it actually changed
      const streamed = streamGitBlobSha1(meta.absPath);
      const isModified = !streamed || streamed.hash !== base.hash || meta.mode !== base.mode;
      if (!isModified) {
        retainedEntries.push({
          path: meta.path,
          hash: base.hash,
          mode: meta.mode,
          sizeBytes: meta.sizeBytes,
          isSymlink: false,
          isBinary: true,
          contentBytes: new Uint8Array(0),
        });
        continue;
      }
      dropRetainedBuffers();
      changedCount += 1;
      cumulativeChangedBytes += meta.sizeBytes;
      changes.push({
        path: meta.path,
        kind: "modified",
        isSymlink: false,
        sizeBytes: meta.sizeBytes,
        hasSecret: pathHasSecret,
        ...(pathHasSecret
          ? { pathHasSecret: true, safePath: sanitizeSecretPathForMarker(meta.path, knownSecrets) }
          : {}),
      });
      continue;
    }

    // Already known to reject (quota/symlink/scope): NEVER retain buffers; skip body reads when global quota already exceeded
    if (snapshotWillReject) {
      if (!base) {
        changedCount += 1;
        cumulativeChangedBytes += meta.sizeBytes;
        let hasSecret = pathHasSecret;
        // Scan small added file content only when global quota was not already exceeded and path isn't already flagged
        if (
          !preRejectedByQuota &&
          !hasSecret &&
          changedCount <= MAX_SNAPSHOT_FILES &&
          cumulativeChangedBytes <= MAX_SNAPSHOT_TOTAL_BYTES
        ) {
          const readRes = readAndHashFileBounded(meta.absPath, MAX_SNAPSHOT_FILE_BYTES, true);
          if (readRes.readable && !readRes.exceededFileSize) {
            hasSecret = bytesHaveSecret(readRes.contentBytes, readRes.isBinary, knownSecrets);
          }
        }
        changes.push({
          path: meta.path,
          kind: "added",
          isSymlink: false,
          sizeBytes: meta.sizeBytes,
          hasSecret,
          ...(pathHasSecret
            ? { pathHasSecret: true, safePath: sanitizeSecretPathForMarker(meta.path, knownSecrets) }
            : {}),
        });
        continue;
      }
      if (preRejectedByQuota) {
        continue;
      }
      const streamed = streamGitBlobSha1(meta.absPath);
      const isModified = !streamed || streamed.hash !== base.hash || meta.mode !== base.mode;
      if (!isModified) continue;
      changedCount += 1;
      cumulativeChangedBytes += streamed ? streamed.sizeBytes : meta.sizeBytes;
      let hasSecret = pathHasSecret;
      if (!hasSecret && changedCount <= MAX_SNAPSHOT_FILES && cumulativeChangedBytes <= MAX_SNAPSHOT_TOTAL_BYTES) {
        const readRes = readAndHashFileBounded(meta.absPath, MAX_SNAPSHOT_FILE_BYTES, true);
        if (readRes.readable && !readRes.exceededFileSize) {
          hasSecret = bytesHaveSecret(readRes.contentBytes, readRes.isBinary, knownSecrets);
        }
      }
      changes.push({
        path: meta.path,
        kind: "modified",
        isSymlink: false,
        sizeBytes: streamed ? streamed.sizeBytes : meta.sizeBytes,
        hasSecret,
        ...(pathHasSecret
          ? { pathHasSecret: true, safePath: sanitizeSecretPathForMarker(meta.path, knownSecrets) }
          : {}),
      });
      continue;
    }

    // Normal within-quota bounded read (<= MAX_SNAPSHOT_FILE_BYTES)
    const readRes = readAndHashFileBounded(meta.absPath, MAX_SNAPSHOT_FILE_BYTES, true);
    if (!readRes.readable || readRes.exceededFileSize) {
      dropRetainedBuffers();
      changedCount += 1;
      const reportedSize = readRes.exceededFileSize
        ? Math.max(readRes.sizeBytes, MAX_SNAPSHOT_FILE_BYTES + 1)
        : Math.max(meta.sizeBytes, MAX_SNAPSHOT_FILE_BYTES + 1);
      cumulativeChangedBytes += reportedSize;
      changes.push({
        path: meta.path,
        kind: base ? "modified" : "added",
        isSymlink: false,
        sizeBytes: reportedSize,
        hasSecret: pathHasSecret,
        ...(pathHasSecret
          ? { pathHasSecret: true, safePath: sanitizeSecretPathForMarker(meta.path, knownSecrets) }
          : {}),
      });
      continue;
    }

    const isAdded = !base;
    const isModified = !isAdded && (base.hash !== readRes.hash || base.mode !== meta.mode);
    if (!isAdded && !isModified) {
      // Unchanged base file: discard content buffer immediately; commitSnapshot reuses base.hash directly!
      retainedEntries.push({
        path: meta.path,
        hash: readRes.hash,
        mode: meta.mode,
        sizeBytes: readRes.sizeBytes,
        isSymlink: false,
        isBinary: readRes.isBinary,
        contentBytes: new Uint8Array(0),
      });
      continue;
    }

    changedCount += 1;
    cumulativeChangedBytes += readRes.sizeBytes;
    const contentSecret = bytesHaveSecret(readRes.contentBytes, readRes.isBinary, knownSecrets);
    const hasSecret = pathHasSecret || contentSecret;
    const willFailThisEntry =
      hasSecret ||
      !permits(meta.path) ||
      changedCount > MAX_SNAPSHOT_FILES ||
      cumulativeChangedBytes > MAX_SNAPSHOT_TOTAL_BYTES;

    if (willFailThisEntry) {
      dropRetainedBuffers();
    } else {
      retainedEntries.push({
        path: meta.path,
        hash: readRes.hash,
        mode: meta.mode,
        sizeBytes: readRes.sizeBytes,
        isSymlink: false,
        isBinary: readRes.isBinary,
        contentBytes: readRes.contentBytes,
      });
    }

    changes.push({
      path: meta.path,
      kind: isAdded ? "added" : "modified",
      isSymlink: false,
      sizeBytes: readRes.sizeBytes,
      hasSecret,
      ...(pathHasSecret
        ? { pathHasSecret: true, safePath: sanitizeSecretPathForMarker(meta.path, knownSecrets) }
        : {}),
    });
  }

  for (const base of baseEntries) {
    if (!walkedPaths.has(base.path)) {
      const pathHasSecret = redact(base.path, knownSecrets).hits.length > 0;
      changes.push({
        path: base.path,
        kind: "deleted",
        isSymlink: false,
        sizeBytes: 0,
        hasSecret: pathHasSecret,
        ...(pathHasSecret
          ? { pathHasSecret: true, safePath: sanitizeSecretPathForMarker(base.path, knownSecrets) }
          : {}),
      });
    }
  }

  const judged = judgeSnapshot({
    changes,
    permits,
  });

  return {
    scopeOk: judged.scopeOk,
    outOfScope: judged.outOfScope,
    entries: judged.scopeOk ? retainedEntries : [],
  };
}

export async function countWorkspaceChangedFiles(params: {
  readonly vcs: Vcs;
  readonly integrationRepoDir: string;
  readonly baseCommit: string;
  readonly treeDir: string;
}): Promise<number> {
  const baseEntries = await params.vcs.listTree(params.integrationRepoDir, params.baseCommit);
  const baseByPath = new Map(baseEntries.map((e) => [e.path, e]));
  const walkResult = walkWorkspaceMetadata(params.treeDir);
  if (walkResult.walkIncomplete) {
    throw new Error(
      `Workspace walk incomplete while counting changed files: ${walkResult.unreadablePaths.slice(0, 5).join(", ")}`,
    );
  }
  const walked = walkResult.files;
  const walkedPaths = new Set(walked.map((w) => w.path));

  let count = 0;
  for (const meta of walked) {
    const base = baseByPath.get(meta.path);
    if (!base || meta.isSymlink || base.mode !== meta.mode) {
      count += 1;
      continue;
    }
    const streamed = streamGitBlobSha1(meta.absPath, MAX_PROGRESS_HASH_FILE_BYTES);
    if (!streamed || streamed.hash !== base.hash) {
      count += 1;
    }
  }
  for (const base of baseEntries) {
    if (!walkedPaths.has(base.path)) {
      count += 1;
    }
  }
  return count;
}
