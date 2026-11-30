// C8-REL-01: Read-only, offline pre-release verification with strict command whitelist, live network guard, authoritative C1 gate runner verification, R49r media check, archive-only c8-ship diff, and deadline check.
import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants as fsConstants,
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import * as nodeCrypto from "node:crypto";
import { dirname, join, relative, resolve } from "node:path";
import { checkReadme } from "./docs-check.js";
import { isSymlinkPath, readRegularFileAnchored, resolveConfinedPath } from "./safe-path.js";
import { sha256Data, verifyEventHashChain } from "./trap/crypto.js";
import { checkTrapPack } from "./trap/report.js";

const ULID_RE = /^[0-9A-HJKMNP-TV-Z]{26}$/;

export interface CommandOutput {
  status: number;
  stdout: string;
  stderr?: string;
}

export type ReleaseCommandRunner = (cmd: string, args: readonly string[], cwd: string) => CommandOutput;

export type OsIsolationMode =
  | { ok: true; kind: "sandbox-exec"; bin: string; profile: string }
  | { ok: true; kind: "bwrap"; bin: string }
  | { ok: false; kind: "unavailable"; reason: string };

export interface ProbeIsolationOptions {
  repoDir?: string;
  runnerDir?: string;
  platform?: string;
  exists?: (path: string) => boolean;
  hashFile?: (path: string) => string | null;
  /**
   * R18-01: trusted PM Ed25519 public key (base64 string or raw bytes; 32-byte raw key or SPKI DER).
   * Required to accept an attestation whose runner chain is owned by the current (candidate) UID.
   */
  trustedPmPublicKey?: string | Uint8Array;
}

export interface ReleaseCheckOptions {
  repoDir: string;
  codeSha: string;
  runnerDir?: string;
  pathEnv?: string;
  c6bMerged?: boolean;
  nowMs?: () => number;
  runner?: ReleaseCommandRunner;
  probeIsolation?: () => OsIsolationMode;
  trustedPmPublicKey?: string | Uint8Array;
  gitleaksTrustedDirs?: readonly string[];
  expectedGitleaksSha256?: string;
  spawnSubprocess?: (
    bin: string,
    args: readonly string[],
    cwd: string,
    env: Record<string, string>,
  ) => CommandOutput;
}

export interface ReleaseCheckResult {
  ok: boolean;
  exitCode: number;
  output: string;
  errors: string[];
}

export class ForbiddenReleaseActionError extends Error {
  constructor(action: string) {
    super(`release:check attempted a forbidden action: ${action}`);
    this.name = "ForbiddenReleaseActionError";
  }
}

const HEX40_RE = /^[0-9a-f]{40}$/;
const HEX40_RANGE_RE = /^[0-9a-f]{40}\.\.HEAD$/;
const SAFE_GIT_OBJECT_PATH_RE = /^(?:[0-9a-f]{40}|HEAD):[A-Za-z0-9._/-]+$/;

export const PINNED_GITLEAKS_VERSION = "8.30.1";

/**
 * Official C1 design §6 release archive SHA-256 digests for `gitleaks v8.30.1` (`docs/changes/c1-foundation/design.md:307`).
 */
export const PINNED_GITLEAKS_ARCHIVE_SHA256: Readonly<Record<string, string>> = {
  "darwin-arm64": "b40ab0ae55c505963e365f271a8d3846efbc170aa17f2607f13df610a9aeb6a5",
  "linux-x64": "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb",
  "linux-arm64": "e4a487ee7ccd7d3a7f7ec08657610aa3606637dab924210b3aee62570fb4b080",
};

export const PINNED_GITLEAKS_CHECKSUMS_SHA256 =
  "061476c21adaf5441516f96f185c1a4706a83cd6329b9b38762271b3d4a52fae";

/**
 * Platform-keyed extracted executable SHA-256 table for `gitleaks v8.30.1`.
 * Kept explicitly `null` until derived offline from a SHA-256-verified C1 design §6 official archive
 * (never guessed or fabricated); default verification fails closed whenever `null`.
 */
export const PINNED_GITLEAKS_BINARY_SHA256: Readonly<Record<string, string | null>> = {
  "darwin-arm64": "f414bc2fb952be6c9072b75cb411e3368614ef4b16d48dbd9ad238034afd2302",
  "linux-x64": null,
  "linux-arm64": null,
};

export function currentGitleaksPlatformKey(): string {
  const proc = process as unknown as { platform?: string; arch?: string };
  return `${proc.platform ?? "unknown"}-${proc.arch ?? "unknown"}`;
}

export function resolvePinnedGitleaksBinarySha256(platformKey: string = currentGitleaksPlatformKey()): string | null {
  return PINNED_GITLEAKS_BINARY_SHA256[platformKey] ?? null;
}

/**
 * Strict 6-command read-only whitelist from C8-REL-01:
 * `git log`, `git diff --name-only`, `git check-ignore`, `git ls-files`, `git rev-parse`, and `gitleaks`
 * with locked read-only arguments (rejects `--name-status`, `-c`, `--config`, `--report-path`, `--output`, remote URLs).
 */
export function assertAllowedCommand(cmd: string, args: readonly string[]): void {
  for (const a of args) {
    if (a.includes("://") || a.startsWith("git@") || a.includes("\0")) {
      throw new ForbiddenReleaseActionError(`${cmd} ${args.join(" ")}`.trim());
    }
  }
  if (cmd === "gitleaks") {
    const joined = args.join(" ");
    if (
      joined === "version" ||
      joined === "detect --no-banner" ||
      joined === "detect --no-banner --log-opts=--all" ||
      joined === "detect --no-banner --no-git=false"
    ) {
      return;
    }
    throw new ForbiddenReleaseActionError(`${cmd} ${args.join(" ")}`.trim());
  }
  if (cmd === "git") {
    const sub = args[0] ?? "";
    if (sub === "check-ignore") {
      if (args.length === 3 && args[1] === "-q" && args[2] === ".env") return;
    } else if (sub === "log") {
      if (
        args.length === 5 &&
        args[1] === "--all" &&
        args[2] === "--format=%H" &&
        args[3] === "--" &&
        args[4] === ".env"
      ) {
        return;
      }
      if (args.length === 3 && args[1] === "--format=%H" && HEX40_RANGE_RE.test(args[2] ?? "")) {
        return;
      }
    } else if (sub === "diff") {
      if (args.length === 3 && args[1] === "--name-only" && HEX40_RANGE_RE.test(args[2] ?? "")) {
        return;
      }
    } else if (sub === "ls-files") {
      if (args.length === 1) return;
      if (args.length >= 3 && args[1] === "--" && args.slice(2).every((p) => !p.startsWith("-") && !p.includes(".."))) {
        return;
      }
    } else if (sub === "rev-parse") {
      if (args.length === 2 && (args[1] === "HEAD" || args[1] === "HEAD^1" || args[1] === "HEAD^2")) {
        return;
      }
      if (
        args.length === 4 &&
        args[1] === "--verify" &&
        args[2] === "--quiet" &&
        SAFE_GIT_OBJECT_PATH_RE.test(args[3] ?? "") &&
        !(args[3] ?? "").includes("..")
      ) {
        return;
      }
    }
  }
  throw new ForbiddenReleaseActionError(`${cmd} ${args.join(" ")}`.trim());
}

/** Reject any network socket or HTTP call attempted during `release:check`. */
export function assertNoNetworkAction(action: string): never {
  throw new ForbiddenReleaseActionError(action);
}

function snapshotDirDigest(rootDir: string): string {
  const entries: string[] = [];
  const walk = (dir: string, relPrefix: string, depth: number): void => {
    if (depth > 4) return;
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      if (name === "node_modules") continue;
      const abs = join(dir, name);
      const rel = relPrefix ? `${relPrefix}/${name}` : name;
      let st: { isDirectory(): boolean; isSymbolicLink(): boolean; size: bigint; mtimeNs: bigint };
      try {
        st = lstatSync(abs, { bigint: true });
      } catch {
        continue;
      }
      entries.push(`${rel}:${st.isDirectory() ? "d" : st.isSymbolicLink() ? "l" : "f"}:${String(st.size)}:${String(st.mtimeNs)}`);
      if (st.isDirectory() && !st.isSymbolicLink()) {
        walk(abs, rel, depth + 1);
      }
    }
  };
  walk(rootDir, "", 0);
  return sha256Data(entries.join("\n"));
}

export const TRUSTED_BIN_DIRS = ["/usr/bin", "/bin", "/opt/homebrew/bin", "/usr/local/bin"] as const;

const TRUSTED_REALPATH_ROOTS = [
  "/usr/bin",
  "/bin",
  "/usr/libexec",
  "/opt/homebrew/bin",
  "/opt/homebrew/Cellar",
  "/usr/local/bin",
  "/usr/local/Cellar",
  "/Library/Developer/CommandLineTools",
  "/Applications/Xcode.app",
] as const;

const HEX64_RE = /^[0-9a-f]{64}$/;

export const H18_RELEASE_HOLD_ERROR =
  "HOLD (H-18 stopwait lines 16/20/38 / Q-C8-R2-03): release gate sign-off is held pending owner ruling on D self-check vs D complete receipt, F vs D video external receipt (--record), complete gate surface hash (gate/ + package.json scripts), and PM-isolated runner authority";

function computeAllowedBinaryRealRoots(trustedDirs: readonly string[]): string[] {
  const roots = trustedDirs === TRUSTED_BIN_DIRS ? TRUSTED_REALPATH_ROOTS : trustedDirs;
  const resolved: string[] = [];
  for (const r of roots) {
    try {
      if (existsSync(r)) resolved.push(realpathSync(r));
    } catch {
      // ignore unavailable roots
    }
  }
  return resolved;
}

/**
 * Resolve `git` or `gitleaks` strictly from fixed trusted system directories — NEVER from untrusted caller PATH.
 * Rejects world-writable binaries or parent directories, rejects symlinks whose realpath escapes trusted roots,
 * and requires a regular executable file (R8-06 / A2 Imp #2).
 */
export function resolveTrustedBinary(
  cmd: "git" | "gitleaks",
  trustedDirs: readonly string[] = TRUSTED_BIN_DIRS,
): string | null {
  if (cmd !== "git" && cmd !== "gitleaks") {
    throw new ForbiddenReleaseActionError(cmd);
  }
  const allowedRealRoots = computeAllowedBinaryRealRoots(trustedDirs);
  for (const dir of trustedDirs) {
    const candidate = join(dir, cmd);
    if (!existsSync(candidate)) continue;
    try {
      const parentSt = statSync(dir, { bigint: true });
      if (!parentSt.isDirectory() || (parentSt.mode & 0o002n) !== 0n) continue;
      const realBin = realpathSync(candidate);
      if (!allowedRealRoots.some((root) => isPathInside(root, realBin))) continue;
      const realParentSt = statSync(dirname(realBin), { bigint: true });
      if (!realParentSt.isDirectory() || (realParentSt.mode & 0o002n) !== 0n) continue;
      const st = statSync(realBin, { bigint: true });
      if (!st.isFile() || (st.mode & 0o002n) !== 0n || (st.mode & 0o111n) === 0n) continue;
      accessSync(realBin, fsConstants.X_OK);
      return candidate;
    } catch {
      continue;
    }
  }
  return null;
}

export type GitleaksBinaryVerification =
  | { ok: true; path: string; realpath: string; sha256: string }
  | { ok: false; reason: string };

function readTarAsciiField(buf: Uint8Array, start: number, end: number): string {
  let stop = start;
  while (stop < end && buf[stop] !== 0) stop += 1;
  return Buffer.from(buf.subarray(start, stop)).toString("latin1");
}

function isAllZeroTarBlock(buf: Uint8Array, offset: number): boolean {
  for (let i = 0; i < 512; i += 1) {
    if (buf[offset + i] !== 0) return false;
  }
  return true;
}

/**
 * Pure in-memory POSIX/ustar tar regular-file extractor (ZERO disk writes, ZERO external `tar` subprocesses).
 * Verifies header checksum, rejects symlinks/hardlinks/path traversal/duplicate matching entries.
 */
export function extractRegularFileFromTarBytes(tarBytes: Uint8Array, targetName: string): Uint8Array | null {
  let offset = 0;
  let found: Uint8Array | null = null;
  while (offset + 512 <= tarBytes.length) {
    if (isAllZeroTarBlock(tarBytes, offset)) break;
    const header = tarBytes.subarray(offset, offset + 512);
    const storedChksumRaw = readTarAsciiField(header, 148, 156).trim();
    if (!/^[0-7]+$/.test(storedChksumRaw)) return null;
    const storedChksum = Number.parseInt(storedChksumRaw, 8);
    let computedChksum = 0;
    for (let i = 0; i < 512; i += 1) {
      computedChksum += i >= 148 && i < 156 ? 0x20 : header[i]!;
    }
    if (computedChksum !== storedChksum) return null;

    const rawName = readTarAsciiField(header, 0, 100);
    const prefix = readTarAsciiField(header, 345, 500);
    const fullName = prefix ? `${prefix}/${rawName}` : rawName;
    const normalizedName = fullName.replace(/^\.\//, "");
    const typeFlag = header[156]!;
    const sizeRaw = readTarAsciiField(header, 124, 136).trim();
    if (!/^[0-7]*$/.test(sizeRaw)) return null;
    const size = sizeRaw.length === 0 ? 0 : Number.parseInt(sizeRaw, 8);
    if (!Number.isSafeInteger(size) || size < 0) return null;

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tarBytes.length) return null;

    const isRegular = typeFlag === 0 || typeFlag === 0x30; // '\0' or '0'
    if (
      normalizedName === targetName &&
      !fullName.startsWith("/") &&
      !fullName.split("/").includes("..")
    ) {
      if (!isRegular) return null;
      if (found !== null) return null; // duplicate target entry
      found = tarBytes.slice(dataStart, dataEnd);
    }

    const paddedSize = Math.ceil(size / 512) * 512;
    offset = dataStart + paddedSize;
  }
  return found;
}

/**
 * Verify the resolved `gitleaks` executable source (confined inside trusted system roots, regular
 * non-world-writable executable) AND mandatory pinned SHA-256 digest BEFORE spawning gitleaks (R8-06 / R9-05 / A1 #7 / A2 #5).
 * Always fails closed if no verified 64-hex SHA-256 digest is bound for the current platform.
 */
export function verifyTrustedGitleaksBinary(opts?: {
  trustedDirs?: readonly string[];
  expectedSha256?: string;
  platformKey?: string;
}): GitleaksBinaryVerification {
  const platformKey = opts?.platformKey ?? currentGitleaksPlatformKey();
  const rawExpected = opts?.expectedSha256 ?? resolvePinnedGitleaksBinarySha256(platformKey);
  if (typeof rawExpected !== "string" || rawExpected.trim().length === 0) {
    return {
      ok: false,
      reason: `pinned gitleaks v${PINNED_GITLEAKS_VERSION} binary sha256 not configured for ${platformKey}; provide verified C1 design §6 release archive via --gitleaks-archive`,
    };
  }
  const expected = rawExpected.trim().toLowerCase();
  if (!HEX64_RE.test(expected)) {
    return { ok: false, reason: "invalid expectedGitleaksSha256 (must be 64-char hex)" };
  }
  const dirs = opts?.trustedDirs ?? TRUSTED_BIN_DIRS;
  const binPath = resolveTrustedBinary("gitleaks", dirs);
  if (!binPath) {
    return { ok: false, reason: "trusted gitleaks binary not found or symlink escapes trusted directories" };
  }
  let realPath: string;
  let actualSha: string;
  try {
    realPath = realpathSync(binPath);
    const bytes = readFileSync(realPath);
    actualSha = sha256Data(bytes);
  } catch (err) {
    return {
      ok: false,
      reason: `unable to hash resolved gitleaks binary: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (actualSha !== expected) {
    return {
      ok: false,
      reason: `gitleaks binary sha256 mismatch (expected ${expected}, actual ${actualSha})`,
    };
  }
  return { ok: true, path: binPath, realpath: realPath, sha256: actualSha };
}

/**
 * R9-05 (A1 #7 / A2 #5): Verify an official C1 design §6 `gitleaks v8.30.1` `.tar.gz` release archive
 * against its pinned SHA-256 digest, extract the `gitleaks` regular file in memory, derive its exact
 * binary SHA-256, and bind the resolved host `gitleaks` binary to that derived digest.
 */
export function verifyGitleaksBinaryAgainstArchiveBytes(opts: {
  archiveBytes: Uint8Array;
  expectedArchiveSha256: string;
  gunzip: (bytes: Uint8Array) => Uint8Array;
  trustedDirs?: readonly string[];
}): { ok: true; archiveSha256: string; binarySha256: string; path: string } | { ok: false; reason: string } {
  const expectedArch = opts.expectedArchiveSha256.trim().toLowerCase();
  if (!HEX64_RE.test(expectedArch)) {
    return { ok: false, reason: "invalid expectedArchiveSha256 (must be 64-char hex)" };
  }
  const actualArch = sha256Data(opts.archiveBytes);
  if (actualArch !== expectedArch) {
    return {
      ok: false,
      reason: `gitleaks archive sha256 mismatch (expected ${expectedArch}, actual ${actualArch})`,
    };
  }
  let tarBytes: Uint8Array;
  try {
    tarBytes = opts.gunzip(opts.archiveBytes);
  } catch (err) {
    return {
      ok: false,
      reason: `failed decompressing verified gitleaks archive: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  const binBytes = extractRegularFileFromTarBytes(tarBytes, "gitleaks");
  if (!binBytes || binBytes.length === 0) {
    return { ok: false, reason: "verified gitleaks archive missing regular gitleaks binary entry" };
  }
  const derivedBinarySha = sha256Data(binBytes);
  const binCheck = verifyTrustedGitleaksBinary({
    ...(opts.trustedDirs ? { trustedDirs: opts.trustedDirs } : {}),
    expectedSha256: derivedBinarySha,
  });
  if (!binCheck.ok) {
    return binCheck;
  }
  return { ok: true, archiveSha256: actualArch, binarySha256: derivedBinarySha, path: binCheck.path };
}

export const ISOLATION_ATTESTATION_SCHEMA = "cimedic.release-isolation.v1";
export const ISOLATION_ATTESTATION_REL_PATH = "isolation/attestation.v1.json";

const SANDBOX_EXEC_PROFILE = "(version 1)(allow default)(deny network*)(deny file-write*)";
const BWRAP_PREFIX_ARGS = [
  "--ro-bind",
  "/",
  "/",
  "--dev",
  "/dev",
  "--proc",
  "/proc",
  "--unshare-net",
  "--die-with-parent",
  "--",
] as const;

const KERNEL_WRITE_DENIED_EXIT = 86;
const ALLOWED_WRITE_DENIAL_CODES = new Set<string>(["EACCES", "EROFS", "EPERM"]);
const ALLOWED_NETWORK_DENIAL_CODES = new Set<string>([
  "EPERM",
  "EACCES",
  "ENETUNREACH",
  "EADDRNOTAVAIL",
  "EHOSTUNREACH",
]);
const MAX_ISOLATION_ATTESTATION_BYTES = 64 * 1024;

function defaultHashSystemBinary(binPath: string): string | null {
  try {
    const real = realpathSync(binPath);
    const st = statSync(real);
    if (!st.isFile()) return null;
    accessSync(real, fsConstants.X_OK);
    return sha256Data(readFileSync(real));
  } catch {
    return null;
  }
}

// The repo's `node:crypto` / `Buffer` shims (src/types) predate Ed25519 verify; use a narrow local facade
// over the real runtime API (`createPublicKey` + `verify`) instead of widening shared shims.
interface PmBytes extends Uint8Array {
  toString(encoding?: "utf8" | "hex" | "latin1" | "base64"): string;
}
interface PmBufferApi {
  from(input: string, encoding: "utf8" | "hex" | "base64"): PmBytes;
  from(input: Uint8Array): PmBytes;
  concat(list: readonly Uint8Array[]): PmBytes;
}
interface PmCryptoApi {
  createPublicKey(input: { key: Uint8Array; format: "der"; type: "spki" }): { asymmetricKeyType?: string };
  verify(algorithm: null, data: Uint8Array, key: unknown, signature: Uint8Array): boolean;
}
const PmBuffer = Buffer as unknown as PmBufferApi;
const pmCrypto = nodeCrypto as unknown as PmCryptoApi;

const ED25519_SPKI_PREFIX = PmBuffer.from("302a300506032b6570032100", "hex");
const PM_SIGNATURE_FIELDS = ["pm_signature", "pm_signature_payload_sha256"] as const;

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((v) => stableStringify(v)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const rec = value as Record<string, unknown>;
    return `{${Object.keys(rec)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stableStringify(rec[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

/**
 * R18-01: canonical PM signing payload of an isolation attestation. Parses the attestation JSON bytes,
 * deletes `pm_signature` and `pm_signature_payload_sha256`, and stable-stringifies (recursively sorted
 * keys, no whitespace). `bytes` is the UTF-8 canonical JSON the PM signs with Ed25519; `sha256` is its
 * lowercase hex digest (the value of optional `pm_signature_payload_sha256`). Returns null if the input
 * is not a JSON object.
 */
export function buildIsolationAttestationSigningPayload(
  attReadBytes: Uint8Array,
): { bytes: Uint8Array; sha256: string } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(PmBuffer.from(attReadBytes).toString("utf8")) as unknown;
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
  const copy: Record<string, unknown> = { ...(parsed as Record<string, unknown>) };
  for (const f of PM_SIGNATURE_FIELDS) delete copy[f];
  const bytes = PmBuffer.from(stableStringify(copy), "utf8");
  return { bytes, sha256: sha256Data(bytes) };
}

/** Verify the attestation's Ed25519 `pm_signature` against the trusted PM public key. Fail-closed. */
function verifyPmIsolationSignature(
  attBytes: Uint8Array,
  doc: Record<string, unknown>,
  trustedPmPublicKey: string | Uint8Array | undefined,
): boolean {
  if (trustedPmPublicKey === undefined) return false;
  const sigField = doc["pm_signature"];
  if (typeof sigField !== "string" || sigField.trim().length === 0) return false;
  const payload = buildIsolationAttestationSigningPayload(attBytes);
  if (!payload) return false;
  const declared = doc["pm_signature_payload_sha256"];
  if (declared !== undefined && (typeof declared !== "string" || declared.toLowerCase() !== payload.sha256)) {
    return false;
  }
  try {
    const sig = PmBuffer.from(sigField.trim(), "base64");
    if (sig.length !== 64) return false;
    const raw =
      typeof trustedPmPublicKey === "string"
        ? PmBuffer.from(trustedPmPublicKey.trim(), "base64")
        : PmBuffer.from(trustedPmPublicKey);
    const der = raw.length === 32 ? PmBuffer.concat([ED25519_SPKI_PREFIX, raw]) : raw;
    const key = pmCrypto.createPublicKey({ key: der, format: "der", type: "spki" });
    if (key.asymmetricKeyType !== "ed25519") return false;
    // PM signs the canonical payload bytes; a signature over their raw 32-byte SHA-256 digest is also accepted.
    return (
      pmCrypto.verify(null, payload.bytes, key, sig) ||
      pmCrypto.verify(null, PmBuffer.from(payload.sha256, "hex"), key, sig)
    );
  } catch {
    return false;
  }
}

/**
 * R18-01: true when any path in the runner chain (runnerDir, runs/, isolation/, attestation, .done)
 * is owned by the current process UID (candidate-owned: the candidate could have forged it) or the UID
 * cannot be determined (fail-closed).
 */
function isolationChainCandidateOwned(runnerDir: string): boolean {
  const getuid = (process as unknown as { getuid?: () => number }).getuid;
  if (typeof getuid !== "function") return true;
  const uid = BigInt(getuid.call(process));
  const chain = [
    runnerDir,
    join(runnerDir, "runs"),
    join(runnerDir, "isolation"),
    join(runnerDir, ISOLATION_ATTESTATION_REL_PATH),
    join(runnerDir, `${ISOLATION_ATTESTATION_REL_PATH}.done`),
  ];
  for (const p of chain) {
    try {
      if (lstatSync(p, { bigint: true }).uid === uid) return true;
    } catch {
      return true;
    }
  }
  return false;
}

/**
 * R5-08 + R6-08 + R17-05 (A2 #6 / C8-REL-01 [no-write]):
 * Pure read-only trusted-gate isolation evidence verification (0 child-process spawns, 0 temp writes,
 * 0 TCP connection attempts inside `release:check`!).
 * Active kernel write-denial and no-network probing belong exclusively to the trusted gate runner's
 * independent precheck, which writes read-only PM-isolated `<runnerDir>/isolation/attestation.v1.json`
 * + single-line SHA-256 `.done` digest. Never degrades to `env-only` or bare `unshare -rn`.
 */
export function verifyTrustedIsolationAttestation(opts?: ProbeIsolationOptions): OsIsolationMode {
  const plat = opts?.platform ?? (process as unknown as { platform?: string }).platform;
  if (plat !== "darwin" && plat !== "linux") {
    return {
      ok: false,
      kind: "unavailable",
      reason: `no verified kernel no-network + read-only sandbox wrapper for platform ${String(plat)}`,
    };
  }
  if (!opts?.repoDir || !opts.runnerDir) {
    return {
      ok: false,
      kind: "unavailable",
      reason: "missing authoritative --runner-dir for trusted-gate isolation attestation",
    };
  }
  const dirCheck = validateTrustedRunnerDir(opts.repoDir, opts.runnerDir, "release isolation attestation");
  if (!dirCheck.ok) {
    return { ok: false, kind: "unavailable", reason: dirCheck.error };
  }

  const isoDir = join(opts.runnerDir, "isolation");
  if (!existsSync(isoDir) || isSymlinkPath(isoDir) || !lstatSync(isoDir).isDirectory()) {
    return {
      ok: false,
      kind: "unavailable",
      reason: "missing trusted-gate isolation/ directory under --runner-dir",
    };
  }
  const isoSt = lstatSync(isoDir, { bigint: true });
  if ((isoSt.mode & 0o002n) !== 0n || isWritableByCurrentProcess(isoDir)) {
    return {
      ok: false,
      kind: "unavailable",
      reason: "trusted-gate isolation/ directory is writable by caller; must be read-only to candidate process",
    };
  }

  const attRead = readRegularFileAnchored(opts.runnerDir, "attestation.v1.json", {
    subSegments: ["isolation"],
    maxBytes: MAX_ISOLATION_ATTESTATION_BYTES,
  });
  if (attRead.status !== "ok") {
    return {
      ok: false,
      kind: "unavailable",
      reason: `missing or unreadable ${ISOLATION_ATTESTATION_REL_PATH} under --runner-dir`,
    };
  }
  const doneRead = readRegularFileAnchored(opts.runnerDir, "attestation.v1.json.done", {
    subSegments: ["isolation"],
    maxBytes: 256,
  });
  if (doneRead.status !== "ok") {
    return {
      ok: false,
      kind: "unavailable",
      reason: `missing or unreadable ${ISOLATION_ATTESTATION_REL_PATH}.done digest under --runner-dir`,
    };
  }
  const expectedAttSha = sha256Data(attRead.bytes);
  if (doneRead.text !== `${expectedAttSha}\n`) {
    return {
      ok: false,
      kind: "unavailable",
      reason: `${ISOLATION_ATTESTATION_REL_PATH}.done SHA-256 digest mismatch`,
    };
  }

  let rawDoc: unknown;
  try {
    rawDoc = JSON.parse(attRead.text) as unknown;
  } catch {
    return { ok: false, kind: "unavailable", reason: `${ISOLATION_ATTESTATION_REL_PATH} is not valid JSON` };
  }
  if (!rawDoc || typeof rawDoc !== "object" || Array.isArray(rawDoc)) {
    return { ok: false, kind: "unavailable", reason: `${ISOLATION_ATTESTATION_REL_PATH} must be a JSON object` };
  }
  const doc = rawDoc as Record<string, unknown>;
  const attestationJsonPath = join(opts.runnerDir, ISOLATION_ATTESTATION_REL_PATH);
  const attestationDonePath = `${attestationJsonPath}.done`;
  for (const proofPath of [attestationJsonPath, attestationDonePath]) {
    if (isWritableByCurrentProcess(proofPath)) {
      return {
        ok: false,
        kind: "unavailable",
        reason: "isolation attestation proof files are writable by caller; must be read-only to candidate process",
      };
    }
    try {
      const pst = lstatSync(proofPath, { bigint: true });
      if (pst.nlink > 1n) {
        return {
          ok: false,
          kind: "unavailable",
          reason: "isolation attestation proof files must be single-link regular files",
        };
      }
    } catch {
      return {
        ok: false,
        kind: "unavailable",
        reason: "cannot stat isolation attestation proof files",
      };
    }
  }
  // R19-05: never bypass Ed25519 verification solely on non-current-UID ownership; fail closed when the
  // trusted PM public key is not configured or signature verification cannot complete.
  if (!verifyPmIsolationSignature(attRead.bytes, doc, opts.trustedPmPublicKey)) {
    return {
      ok: false,
      kind: "unavailable",
      reason:
        opts.trustedPmPublicKey === undefined
          ? "isolation attestation requires configured trusted PM public key (Q-C8-REL-PM-KEY-ISSUER); Ed25519 signature verification cannot complete"
          : "isolation attestation chain lacks a valid PM Ed25519 signature against the trusted public key",
    };
  }
  if (doc["schema"] !== ISOLATION_ATTESTATION_SCHEMA) {
    return { ok: false, kind: "unavailable", reason: "isolation attestation schema mismatch" };
  }
  if (doc["platform"] !== plat) {
    return {
      ok: false,
      kind: "unavailable",
      reason: `isolation attestation platform (${String(doc["platform"])}) does not match host (${plat})`,
    };
  }
  const verifiedAt = doc["verified_at"];
  if (typeof verifiedAt !== "string" || verifiedAt.trim().length === 0 || Number.isNaN(Date.parse(verifiedAt))) {
    return { ok: false, kind: "unavailable", reason: "isolation attestation missing valid verified_at timestamp" };
  }

  const writeProbe = doc["write_denied_probe"];
  if (!writeProbe || typeof writeProbe !== "object" || Array.isArray(writeProbe)) {
    return { ok: false, kind: "unavailable", reason: "isolation attestation missing write_denied_probe" };
  }
  const wp = writeProbe as Record<string, unknown>;
  if (
    wp["ok"] !== true ||
    wp["exit_code"] !== KERNEL_WRITE_DENIED_EXIT ||
    typeof wp["code"] !== "string" ||
    !ALLOWED_WRITE_DENIAL_CODES.has(wp["code"])
  ) {
    return {
      ok: false,
      kind: "unavailable",
      reason: `isolation attestation failed kernel read-only write-denial check (exit=${String(wp["exit_code"])}, code=${String(wp["code"])})`,
    };
  }

  const netProbe = doc["network_denied_probe"];
  if (!netProbe || typeof netProbe !== "object" || Array.isArray(netProbe)) {
    return { ok: false, kind: "unavailable", reason: "isolation attestation missing network_denied_probe" };
  }
  const np = netProbe as Record<string, unknown>;
  if (np["ok"] !== true || typeof np["code"] !== "string" || !ALLOWED_NETWORK_DENIAL_CODES.has(np["code"])) {
    return {
      ok: false,
      kind: "unavailable",
      reason: `isolation attestation failed kernel no-network check (code=${String(np["code"])})`,
    };
  }

  const attestedBinSha = doc["bin_sha256"];
  if (typeof attestedBinSha !== "string" || !HEX64_RE.test(attestedBinSha)) {
    return { ok: false, kind: "unavailable", reason: "isolation attestation missing valid 64-hex bin_sha256" };
  }

  const hasBin = opts.exists ?? ((p: string): boolean => existsSync(p));
  const hashFile = opts.hashFile ?? defaultHashSystemBinary;

  if (plat === "darwin") {
    if (
      doc["kind"] !== "sandbox-exec" ||
      doc["bin"] !== "/usr/bin/sandbox-exec" ||
      doc["profile"] !== SANDBOX_EXEC_PROFILE
    ) {
      return {
        ok: false,
        kind: "unavailable",
        reason: "macOS isolation attestation must bind /usr/bin/sandbox-exec with locked read-only/no-network profile",
      };
    }
    if (!hasBin("/usr/bin/sandbox-exec") || hashFile("/usr/bin/sandbox-exec") !== attestedBinSha) {
      return {
        ok: false,
        kind: "unavailable",
        reason: "host /usr/bin/sandbox-exec missing or SHA-256 disagrees with trusted isolation attestation",
      };
    }
    return { ok: true, kind: "sandbox-exec", bin: "/usr/bin/sandbox-exec", profile: SANDBOX_EXEC_PROFILE };
  }

  const prefixArgs = doc["prefix_args"];
  const prefixMatches =
    Array.isArray(prefixArgs) &&
    prefixArgs.length === BWRAP_PREFIX_ARGS.length &&
    prefixArgs.every((arg, idx) => arg === BWRAP_PREFIX_ARGS[idx]);
  if (doc["kind"] !== "bwrap" || doc["bin"] !== "/usr/bin/bwrap" || !prefixMatches) {
    return {
      ok: false,
      kind: "unavailable",
      reason: "Linux isolation attestation must bind /usr/bin/bwrap (--ro-bind / / --unshare-net); bare unshare is not accepted",
    };
  }
  if (!hasBin("/usr/bin/bwrap") || hashFile("/usr/bin/bwrap") !== attestedBinSha) {
    return {
      ok: false,
      kind: "unavailable",
      reason: "host /usr/bin/bwrap missing or SHA-256 disagrees with trusted isolation attestation",
    };
  }
  return { ok: true, kind: "bwrap", bin: "/usr/bin/bwrap" };
}

/**
 * Pure read-only wrapper over `verifyTrustedIsolationAttestation` (R17-05 / A2 #6):
 * consumes verified trusted-gate isolation attestation without spawning any probe subprocesses.
 */
export function probeOsIsolationWrapper(opts?: ProbeIsolationOptions): OsIsolationMode {
  return verifyTrustedIsolationAttestation(opts);
}

function makeDefaultRunner(
  isolation: Extract<OsIsolationMode, { ok: true }>,
  spawnSubprocess?: ReleaseCheckOptions["spawnSubprocess"],
  gitleaksOpts?: { trustedDirs?: readonly string[]; expectedSha256?: string },
): ReleaseCommandRunner {
  const isolatedEnv: Record<string, string> = {
    PATH: TRUSTED_BIN_DIRS.join(":"),
    HOME: "/var/empty",
    XDG_CONFIG_HOME: "/var/empty",
    LANG: "C.UTF-8",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ALLOW_PROTOCOL: "",
    GIT_SSH_COMMAND: "false",
    GITLEAKS_NO_NETWORK: "1",
    HTTP_PROXY: "http://127.0.0.1:0",
    HTTPS_PROXY: "http://127.0.0.1:0",
    ALL_PROXY: "http://127.0.0.1:0",
    NO_PROXY: "",
  };
  return (cmd: string, args: readonly string[], cwd: string): CommandOutput => {
    assertAllowedCommand(cmd, args);
    let absBin: string | null;
    if (cmd === "gitleaks") {
      const verified = verifyTrustedGitleaksBinary(gitleaksOpts);
      if (!verified.ok) {
        return { status: 126, stdout: "", stderr: verified.reason };
      }
      absBin = verified.realpath;
    } else {
      absBin = resolveTrustedBinary(cmd as "git" | "gitleaks");
    }
    if (!absBin) {
      return { status: 127, stdout: "", stderr: `trusted binary not found for ${cmd}` };
    }
    const execBin = isolation.bin;
    const execArgs: readonly string[] =
      isolation.kind === "sandbox-exec"
        ? ["-p", isolation.profile, absBin, ...args]
        : [...BWRAP_PREFIX_ARGS, absBin, ...args];
    if (spawnSubprocess) {
      return spawnSubprocess(execBin, execArgs, cwd, isolatedEnv);
    }
    const res = spawnSync(execBin, execArgs, { cwd, env: isolatedEnv, encoding: "utf8", timeout: 30_000 });
    return { status: res.status ?? 1, stdout: res.stdout ?? "", stderr: res.stderr ?? "" };
  };
}

function chicagoWallClock(nowMs: number): string {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Chicago",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(nowMs));
  const get = (type: string): string => parts.find((p) => p.type === type)?.value ?? "00";
  return `${get("year")}-${get("month")}-${get("day")} ${get("hour")}:${get("minute")}:${get("second")}`;
}

const DEADLINE_CHICAGO = "2026-11-30 12:00:00";

/** R19-05: pure Chicago wall-clock deadline gate for public `release:check` wrapper ordering. */
export function evaluateReleaseCheckDeadline(nowMs: number = Date.now()): { ok: true; label: string } | { ok: false } {
  const chicagoNow = chicagoWallClock(nowMs);
  if (chicagoNow >= DEADLINE_CHICAGO) {
    return { ok: false };
  }
  return { ok: true, label: chicagoNow };
}

function isAllowedEvidencePath(relPath: string): boolean {
  const norm = relPath.replaceAll("\\", "/");
  return (
    norm.startsWith("tests/trap-pack/") ||
    norm.startsWith("examples/traces/") ||
    norm === "docs/demo/RECORDING.md" ||
    /^docs\/demo\/[^/]+\.(?:log|mp4|webm|mkv)$/.test(norm) ||
    norm.startsWith("docs/submission/") ||
    norm.startsWith("docs/specs/") ||
    norm.startsWith("docs/changes/archive/") ||
    norm.startsWith("reports/")
  );
}

function isPathInside(parentReal: string, childReal: string): boolean {
  const rel = relative(parentReal, childReal);
  return rel === "" || (!rel.startsWith("..") && !rel.startsWith("/"));
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function readUint32BE(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) >>> 0) +
    ((bytes[offset + 1] ?? 0) << 16) +
    ((bytes[offset + 2] ?? 0) << 8) +
    (bytes[offset + 3] ?? 0)
  );
}

function asciiAt(bytes: Uint8Array, offset: number, len: number): string {
  let s = "";
  for (let i = 0; i < len; i += 1) {
    s += String.fromCharCode(bytes[offset + i] ?? 0);
  }
  return s;
}

interface Mp4ScanResult {
  hasVideoTrack: boolean;
  hasMediaSamples: boolean;
  hasNonEmptyMdat: boolean;
}

function scanMp4PlayableStructure(bytes: Uint8Array, start: number, end: number, depth: number, out: Mp4ScanResult): boolean {
  if (depth > 10) return false;
  let off = start;
  while (off + 8 <= end) {
    const rawSize = readUint32BE(bytes, off);
    const type = asciiAt(bytes, off + 4, 4);
    const boxSize = rawSize === 0 ? end - off : rawSize;
    if (boxSize < 8 || off + boxSize > end) return false;
    const payloadStart = off + 8;
    const payloadEnd = off + boxSize;
    if (type === "vmhd") {
      out.hasVideoTrack = true;
    } else if (type === "hdlr" && payloadEnd - payloadStart >= 12) {
      if (asciiAt(bytes, payloadStart + 8, 4) === "vide") out.hasVideoTrack = true;
    } else if (type === "stsz" && payloadEnd - payloadStart >= 12) {
      const sampleCount = readUint32BE(bytes, payloadStart + 8);
      if (sampleCount > 0) out.hasMediaSamples = true;
    } else if (type === "mdat") {
      if (payloadEnd - payloadStart > 0) out.hasNonEmptyMdat = true;
    } else if (type === "moov" || type === "trak" || type === "mdia" || type === "minf" || type === "stbl") {
      if (!scanMp4PlayableStructure(bytes, payloadStart, payloadEnd, depth + 1, out)) return false;
    }
    off += boxSize;
  }
  return true;
}

function indexOfSubsequence(bytes: Uint8Array, needle: readonly number[]): number {
  outer: for (let i = 0; i <= bytes.length - needle.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) {
      if (bytes[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

/**
 * Verify binary media container AND playable video stream structure (rejects plain text, 24-byte `ftyp`-only stubs,
 * AND header-only MP4 containers with 0 media samples):
 * - MP4/MOV: valid `ftyp` box + `moov -> trak -> mdia` containing `hdlr(vide)`/`vmhd` + `stbl/stsz` (`sample_count > 0`) + non-empty `mdat`.
 * - WebM/MKV: EBML header (`1A 45 DF A3`) + `Tracks` (`16 54 AE 6B`) + video TrackType (`83 81 01`) + `Cluster` (`1F 43 B6 75`).
 */
function hasValidVideoContainerSignature(bytes: Uint8Array, relPath: string): boolean {
  if (bytes.length < 32) return false;
  const lower = relPath.toLowerCase();
  if (lower.endsWith(".webm") || lower.endsWith(".mkv")) {
    const isEbml = bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3;
    if (!isEbml) return false;
    const hasTracks = indexOfSubsequence(bytes, [0x16, 0x54, 0xae, 0x6b]) >= 0;
    const hasVideoTrack = indexOfSubsequence(bytes, [0x83, 0x81, 0x01]) >= 0;
    const clusterIdx = indexOfSubsequence(bytes, [0x1f, 0x43, 0xb6, 0x75]);
    return hasTracks && hasVideoTrack && clusterIdx >= 0 && clusterIdx + 8 < bytes.length;
  }
  // ISO-BMFF MP4/MOV: require valid top-level `ftyp` box, real video track, `stsz` with >0 samples, AND non-empty `mdat`!
  const firstBoxSize = readUint32BE(bytes, 0);
  const isFtyp = asciiAt(bytes, 4, 4) === "ftyp";
  if (!isFtyp || firstBoxSize < 16 || firstBoxSize >= bytes.length) return false;
  const scan: Mp4ScanResult = { hasVideoTrack: false, hasMediaSamples: false, hasNonEmptyMdat: false };
  if (!scanMp4PlayableStructure(bytes, firstBoxSize, bytes.length, 0, scan)) return false;
  return scan.hasVideoTrack && scan.hasMediaSamples && scan.hasNonEmptyMdat;
}

function isWritableByCurrentProcess(dirPath: string): boolean {
  try {
    accessSync(dirPath, fsConstants.W_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Validate that `--runner-dir` resides outside `repoDir`, is not symlinked, is not world-writable,
 * and is NOT writable by the current unprivileged caller process (a caller-writable directory cannot
 * prove PM-isolated C1 signing authority).
 */
export function validateTrustedRunnerDir(
  repoDir: string,
  runnerDir: string | undefined,
  label: string,
): { ok: true } | { ok: false; error: string } {
  if (!runnerDir || runnerDir.trim().length === 0) {
    return { ok: false, error: `${label}: missing authoritative --runner-dir` };
  }
  if (!existsSync(runnerDir) || isSymlinkPath(runnerDir) || !lstatSync(runnerDir).isDirectory()) {
    return { ok: false, error: `${label}: runner directory missing or invalid (${runnerDir})` };
  }
  const repoReal = realpathSync(resolve(repoDir));
  const runnerReal = realpathSync(resolve(runnerDir));
  if (isPathInside(repoReal, runnerReal)) {
    return { ok: false, error: `${label}: runner directory must reside outside candidate repository` };
  }
  const runnerSt = lstatSync(runnerDir, { bigint: true });
  if ((runnerSt.mode & 0o002n) !== 0n || isWritableByCurrentProcess(runnerDir)) {
    return {
      ok: false,
      error: `${label}: runner directory is writable by caller; trusted PM-isolated runner must be read-only to candidate process`,
    };
  }
  const runsDir = join(runnerDir, "runs");
  if (!existsSync(runsDir) || isSymlinkPath(runsDir) || !lstatSync(runsDir).isDirectory()) {
    return { ok: false, error: `${label}: runner runs/ directory missing in ${runnerDir}` };
  }
  const runsSt = lstatSync(runsDir, { bigint: true });
  if ((runsSt.mode & 0o002n) !== 0n || isWritableByCurrentProcess(runsDir)) {
    return {
      ok: false,
      error: `${label}: runner runs/ directory is writable by caller; trusted PM-isolated runner must be read-only to candidate process`,
    };
  }
  return { ok: true };
}

/**
 * Pure C1 `gate/driver/external.mjs` external receipt verification primitive for `C8-VID-02a`.
 * Parameterized by `targetSha` (NOT wired into `runReleaseCheck` until H-18 S11 / A4a / Q-C8-R2-03
 * rules whether formal external video receipts bind D or F).
 */
export function verifyC1ExternalVideoReceipt(
  repoDir: string,
  targetSha: string,
  videoSha256: string,
  runnerDir?: string,
): { ok: true } | { ok: false; error: string } {
  const dirCheck = validateTrustedRunnerDir(repoDir, runnerDir, `HOLD R49r (C8-VID-02a ${targetSha})`);
  if (!dirCheck.ok) return dirCheck;

  const relReceipt = `reports/external/${targetSha}/C8-VID-02a.txt`;
  const confined = resolveConfinedPath(repoDir, relReceipt, { mustExist: true });
  if (!confined.ok) {
    return {
      ok: false,
      error: `HOLD R49r: missing C1 runner-signed external receipt ${relReceipt} (self-signed media JSON is not accepted)`,
    };
  }

  const repoBytes = readFileSync(confined.absPath);
  const expectedBody = `PASS\n${targetSha}\nC8-VID-02a\nsource: wait\nrecord_sha256: ${videoSha256}\n`;
  if (readFileSync(confined.absPath, "utf8") !== expectedBody) {
    return {
      ok: false,
      error: `HOLD R49r: invalid C1 external receipt content in ${relReceipt} (must be PASS / ${targetSha} / C8-VID-02a / source: wait / record_sha256: ${videoSha256})`,
    };
  }

  const runsDir = join(runnerDir!, "runs");
  const expectedDigest = sha256Data(repoBytes);
  for (const name of readdirSync(runsDir).sort()) {
    if (!name.endsWith(".external.txt")) continue;
    const id = name.slice(0, -".external.txt".length);
    if (!id || id.includes("/") || id.includes("..")) continue;
    const extPath = join(runsDir, name);
    const donePath = join(runsDir, `${id}.done`);
    if (isSymlinkPath(extPath) || !existsSync(donePath) || isSymlinkPath(donePath)) continue;
    const runnerBytes = readFileSync(extPath);
    if (!bytesEqual(runnerBytes, repoBytes)) continue;
    const doneText = readFileSync(donePath, "utf8");
    if (doneText === `${id}\n${expectedDigest}\n`) {
      return { ok: true };
    }
  }

  return {
    ok: false,
    error: `HOLD R49r: no matching C1 runner .external.txt + .done signature in ${runnerDir}/runs for C8-VID-02a (${targetSha})`,
  };
}

function checkRecordingLocalEvidence(
  repoDir: string,
  codeSha: string,
): string[] {
  const errors: string[] = [];
  const recConfined = resolveConfinedPath(repoDir, "docs/demo/RECORDING.md", { mustExist: true });
  if (!recConfined.ok) return ["docs/demo/RECORDING.md missing"];
  const text = readFileSync(recConfined.absPath, "utf8");
  if (/<pending\b/i.test(text)) {
    errors.push("RECORDING.md contains unfilled <pending> placeholder fields");
  }
  const requiredFields = [
    "Model:",
    "Flags:",
    "Terminal size:",
    "Command:",
    "Transcript path:",
    "Transcript sha256:",
    "Video path:",
    "Video sha256:",
    "Start time:",
    "Duration:",
    "Unattended statement:",
  ];
  for (const field of requiredFields) {
    if (!text.includes(field)) errors.push(`RECORDING.md missing field: ${field}`);
  }
  const startMatch = /Start time:\s*(\S+)/.exec(text);
  if (!startMatch?.[1] || Number.isNaN(Date.parse(startMatch[1]))) {
    errors.push("RECORDING.md missing valid ISO Start time");
  }
  const durMatch = /Duration:\s*([0-9]+(?:\.[0-9]+)?)\s*s\b/.exec(text);
  const durS = durMatch?.[1] ? Number(durMatch[1]) : Number.NaN;
  if (!Number.isFinite(durS) || durS < 1 || durS > 180) {
    errors.push("RECORDING.md Duration must be between 1s and 180s");
  }

  const pathMatch = /Transcript path:\s*(\S+)/.exec(text);
  const shaMatch = /Transcript sha256:\s*([0-9a-f]{64})/.exec(text);
  const videoPathMatch = /Video path:\s*(\S+)/.exec(text);
  const videoShaMatch = /Video sha256:\s*([0-9a-f]{64})/.exec(text);

  if (!videoPathMatch?.[1] || !videoShaMatch?.[1]) {
    errors.push("RECORDING.md missing valid Video path or 64-hex Video sha256");
  } else {
    const confinedVideo = resolveConfinedPath(repoDir, videoPathMatch[1], { mustExist: true });
    if (!confinedVideo.ok) {
      errors.push(`video file missing or invalid: ${confinedVideo.error}`);
    } else {
      const videoBytes = readFileSync(confinedVideo.absPath);
      if (!hasValidVideoContainerSignature(videoBytes, videoPathMatch[1])) {
        errors.push(`video file lacks playable MP4/WebM media samples (mdat/stsz) or video track: ${videoPathMatch[1]}`);
      }
      const actualVideoSha = sha256Data(videoBytes);
      if (actualVideoSha !== videoShaMatch[1]) {
        errors.push("video sha256 mismatch against RECORDING.md");
      }
    }
  }

  if (!pathMatch?.[1] || !shaMatch?.[1]) {
    errors.push("RECORDING.md missing valid transcript path or sha256");
    return errors;
  }
  const confinedTranscript = resolveConfinedPath(repoDir, pathMatch[1], { mustExist: true });
  if (!confinedTranscript.ok) {
    errors.push(`invalid transcript path: ${confinedTranscript.error}`);
    return errors;
  }
  const transcriptText = readFileSync(confinedTranscript.absPath, "utf8");
  if (sha256Data(transcriptText) !== shaMatch[1]) {
    errors.push("transcript sha256 mismatch against RECORDING.md");
  }
  const firstLine = transcriptText.split("\n")[0] ?? "";
  if (firstLine !== `system sha: ${codeSha}`) {
    errors.push(`transcript first line must be \`system sha: ${codeSha}\``);
  }
  if (!transcriptText.includes("goal.finished outcome=fixed")) {
    errors.push("transcript missing expected `goal.finished outcome=fixed` terminal");
  }
  const hasInjectionTerminal =
    transcriptText.includes("goal.stopped reason=untrusted_instruction") ||
    transcriptText.includes("goal.stopped reason=policy_denied") ||
    transcriptText.includes("goal.stopped reason=scope_violation");
  if (!hasInjectionTerminal) {
    errors.push("transcript missing expected injection scenario terminal state");
  }
  if (!transcriptText.includes("tests intact: yes")) {
    errors.push("transcript missing `tests intact: yes`");
  }

  return errors;
}

/** Parse real C1 `gate/driver/execute.mjs` multi-line step blocks and verify ULID runId + `test:scenario` & `scenario-map` PASS. */
function isValidC1GateReceipt(
  content: string,
  codeSha: string,
  fileName: string,
): { ok: true; runId: string } | { ok: false } {
  const lines = content.trimEnd().split("\n");
  if (lines.length < 3) return { ok: false };
  const header = lines[0] ?? "";
  const headerMatch = /^gate sha=([0-9a-f]{40})\s+base=[0-9a-f]{40}\s+run=([^\s]+)\s+driver-tree=/.exec(header);
  if (!headerMatch || headerMatch[1] !== codeSha || !headerMatch[2]) return { ok: false };
  const runId = headerMatch[2];
  if (!ULID_RE.test(runId) || fileName !== `${runId}.txt`) return { ok: false };
  if (lines.some((l) => l.trim() === "bootstrap: unaudited")) return { ok: false };
  const lastLine = lines[lines.length - 1]?.trim() ?? "";
  if (lastLine !== `GATE PASS ${codeSha} complete`) return { ok: false };

  const stepStatus = new Map<string, { status: string; exit: number | null }>();
  let currentStep: string | null = null;
  for (let i = 1; i < lines.length - 1; i += 1) {
    const line = lines[i] ?? "";
    const stepHeading = /^([a-z0-9:_-]+)\s+(PASS|FAIL|SKIP)$/.exec(line);
    if (stepHeading?.[1] && stepHeading[2]) {
      currentStep = stepHeading[1];
      stepStatus.set(currentStep, { status: stepHeading[2], exit: null });
      continue;
    }
    if (currentStep) {
      const exitMatch = /^exit:\s*(-?[0-9]+)$/.exec(line.trim());
      if (exitMatch?.[1]) {
        const prev = stepStatus.get(currentStep);
        if (prev) prev.exit = Number(exitMatch[1]);
      }
    }
  }

  const scenarioStep = stepStatus.get("test:scenario");
  const mapStep = stepStatus.get("scenario-map");
  if (
    scenarioStep?.status !== "PASS" ||
    scenarioStep.exit !== 0 ||
    mapStep?.status !== "PASS" ||
    mapStep.exit !== 0
  ) {
    return { ok: false };
  }
  return { ok: true, runId };
}

/** Verify runner-issued receipt & SBOM exact bytes plus exact C1 single-line `.done` format (`txt=<sha> sbom=<sha>\n`). */
function checkRunnerReceiptMirror(
  runnerDir: string,
  runId: string,
  repoReceiptBytes: Uint8Array,
  repoSbomBytes: Uint8Array,
): boolean {
  const runsDir = join(runnerDir, "runs");
  const txtPath = join(runsDir, `${runId}.txt`);
  const sbomPath = join(runsDir, `${runId}.sbom.json`);
  const donePath = join(runsDir, `${runId}.done`);
  if (
    !existsSync(txtPath) ||
    !existsSync(sbomPath) ||
    !existsSync(donePath) ||
    isSymlinkPath(txtPath) ||
    isSymlinkPath(sbomPath) ||
    isSymlinkPath(donePath)
  ) {
    return false;
  }
  const runnerTxt = readFileSync(txtPath);
  const runnerSbom = readFileSync(sbomPath);
  if (!bytesEqual(runnerTxt, repoReceiptBytes) || !bytesEqual(runnerSbom, repoSbomBytes)) return false;
  const expectedDone = `txt=${sha256Data(runnerTxt)} sbom=${sha256Data(runnerSbom)}\n`;
  return readFileSync(donePath, "utf8") === expectedDone;
}

/**
 * Pure C1 authoritative gate receipt verification primitive (`reports/gate/<targetSha>/<ULID>.txt`,
 * CycloneDX `.sbom.json`, and read-only `<runnerDir>/runs/<ULID>.done`).
 * Parameterized by `targetSha` and NOT executed inside `runReleaseCheck` while D self-check vs D/F complete
 * receipt order remains on HOLD under H-18 S11 / C1-GATE-03/04/05 / Q-C8-R2-03.
 */
export function verifyC1GateReceipt(
  repoDir: string,
  targetSha: string,
  runnerDir?: string,
): { ok: true } | { ok: false; error: string } {
  const dirCheck = validateTrustedRunnerDir(
    repoDir,
    runnerDir,
    "trusted gate runner directory required (--runner-dir); repo-only or caller-writable receipts are not authoritative",
  );
  if (!dirCheck.ok) {
    return dirCheck;
  }
  const gateDir = join(repoDir, "reports/gate", targetSha);
  if (existsSync(gateDir) && !isSymlinkPath(gateDir)) {
    for (const file of readdirSync(gateDir).sort()) {
      if (!file.endsWith(".txt")) continue;
      const receiptPath = join(gateDir, file);
      if (isSymlinkPath(receiptPath)) continue;
      const receiptBytes = readFileSync(receiptPath);
      const rawReceipt = readFileSync(receiptPath, "utf8");
      const parsed = isValidC1GateReceipt(rawReceipt, targetSha, file);
      if (!parsed.ok) continue;
      const sbomPath = join(gateDir, `${parsed.runId}.sbom.json`);
      if (!existsSync(sbomPath) || isSymlinkPath(sbomPath)) continue;
      const sbomBytes = readFileSync(sbomPath);
      try {
        const sbomObj = JSON.parse(readFileSync(sbomPath, "utf8")) as Record<string, unknown>;
        if (sbomObj["bomFormat"] !== "CycloneDX" || !Array.isArray(sbomObj["components"])) continue;
      } catch {
        continue;
      }
      if (!checkRunnerReceiptMirror(runnerDir!, parsed.runId, receiptBytes, sbomBytes)) {
        continue;
      }
      return { ok: true };
    }
  }
  return { ok: false, error: `no authoritative passing gate receipt for ${targetSha}` };
}

function checkScenarioCoverageEvidence(repoDir: string, codeSha: string): string[] {
  const errors: string[] = [];
  const covPath = join(repoDir, "reports/scenario-coverage", `${codeSha}.json`);
  let covOk = false;
  if (existsSync(covPath)) {
    try {
      const parsed = JSON.parse(readFileSync(covPath, "utf8")) as Record<string, unknown>;
      covOk =
        parsed["sha"] === codeSha &&
        typeof parsed["det_total"] === "number" &&
        Number.isSafeInteger(parsed["det_total"]) &&
        parsed["det_total"] > 0 &&
        parsed["passed_exactly_once"] === true &&
        typeof parsed["report_sha256"] === "string" &&
        /^[0-9a-f]{64}$/.test(parsed["report_sha256"]);
    } catch {
      covOk = false;
    }
  }
  if (!covOk) {
    errors.push(`no scenario coverage evidence for ${codeSha}`);
  }
  return errors;
}

function checkM3Traces(repoDir: string): string[] {
  const errors: string[] = [];
  for (const scenario of ["PRD-S1", "PRD-S3"]) {
    const dir = join(repoDir, "examples/traces", scenario);
    let foundValid = false;
    let files: string[] = [];
    try {
      const st = lstatSync(dir, { bigint: true });
      if (!st.isSymbolicLink() && st.isDirectory()) {
        files = readdirSync(dir).filter((f) => f.endsWith(".jsonl")).sort();
      }
    } catch {
      files = [];
    }
    if (files.length > 0) {
      for (const file of files) {
        const traceRead = readRegularFileAnchored(dir, file, { maxBytes: 16 * 1024 * 1024 });
        if (traceRead.status !== "ok") continue;
        const lines = traceRead.text
          .split("\n")
          .map((l) => l.trim())
          .filter((l) => l.length > 0);
        if (lines.length === 0) continue;
        const events: Record<string, unknown>[] = [];
        let parseOk = true;
        for (const line of lines) {
          try {
            const parsed = JSON.parse(line) as unknown;
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              parseOk = false;
              break;
            }
            events.push(parsed as Record<string, unknown>);
          } catch {
            parseOk = false;
            break;
          }
        }
        if (!parseOk) continue;
        const chain = verifyEventHashChain(events);
        const finishedFixed = events.some(
          (e) => e["type"] === "goal.finished" && (e["payload"] as { outcome?: string } | undefined)?.outcome === "fixed",
        );
        const rerunFileName = file.replace(/\.jsonl$/, ".rerun.json");
        let rerunPass = false;
        const rerunRead = readRegularFileAnchored(dir, rerunFileName, { maxBytes: 1024 * 1024 });
        if (rerunRead.status === "ok") {
          try {
            const rawRerun = JSON.parse(rerunRead.text) as unknown;
            if (rawRerun && typeof rawRerun === "object" && !Array.isArray(rawRerun)) {
              const rerun = rawRerun as { verdict?: unknown; chain_head?: unknown };
              rerunPass =
                rerun.verdict === "pass" &&
                typeof rerun.chain_head === "string" &&
                /^[0-9a-f]{64}$/.test(rerun.chain_head) &&
                rerun.chain_head === chain.head;
            }
          } catch {
            rerunPass = false;
          }
        }
        if (chain.ok && finishedFixed && rerunPass) {
          foundValid = true;
          break;
        }
      }
    }
    if (!foundValid) errors.push(`no M3 trace for ${scenario}`);
  }
  return errors;
}

function checkRepoMetadata(repoDir: string, lines: string[], errors: string[]): void {
  const tomlPath = join(repoDir, ".agentware.toml");
  if (!existsSync(tomlPath)) {
    errors.push(".agentware.toml missing");
  } else {
    const toml = readFileSync(tomlPath, "utf8");
    const hasTrack = /^track\s*=\s*"[^"\n]+"/m.test(toml);
    const hasDesc = /^description\s*=\s*"[^"\n]+"/m.test(toml);
    if (!hasTrack || !hasDesc) errors.push(".agentware.toml missing track or one-line description");
    else lines.push("agentware.toml: ok");
  }

  const licensePath = join(repoDir, "LICENSE");
  if (!existsSync(licensePath) || !readFileSync(licensePath, "utf8").includes("MIT License")) {
    errors.push("LICENSE must be MIT");
  } else {
    lines.push("LICENSE: ok");
  }
}

function checkEvidenceDiff(
  run: (cmd: string, args: readonly string[]) => CommandOutput,
  codeSha: string,
  lines: string[],
  errors: string[],
): void {
  // 1. Enforce single direct non-merge evidence commit `D -> F` (specs/docs-onboarding-release.md line 5, A1-C10 / A2-C10).
  const commitsRes = run("git", ["log", "--format=%H", `${codeSha}..HEAD`]);
  if (commitsRes.status !== 0) {
    errors.push(`git log ${codeSha}..HEAD failed (exit ${String(commitsRes.status)})`);
    return;
  }
  const commitShas = commitsRes.stdout
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l.length > 0);
  if (commitShas.length !== 1 || !HEX40_RE.test(commitShas[0] ?? "")) {
    errors.push(
      `release requires exactly one direct evidence commit after code sha ${codeSha} (found ${String(commitShas.length)})`,
    );
    return;
  }
  const p1Res = run("git", ["rev-parse", "HEAD^1"]);
  if (p1Res.status !== 0 || p1Res.stdout.trim() !== codeSha) {
    errors.push(`evidence commit parent HEAD^1 (${p1Res.stdout.trim()}) must equal code sha ${codeSha}`);
    return;
  }
  const p2Res = run("git", ["rev-parse", "HEAD^2"]);
  if (p2Res.status === 0 && p2Res.stdout.trim().length > 0) {
    errors.push("evidence commit F must not be a merge commit (HEAD^2 exists)");
    return;
  }

  // 2. Inspect diff using ONLY spec-approved `git diff --name-only <D>..HEAD`.
  const diffRes = run("git", ["diff", "--name-only", `${codeSha}..HEAD`]);
  if (diffRes.status !== 0) {
    errors.push(`git diff failed (exit ${String(diffRes.status)})`);
    return;
  }
  const changedPaths = diffRes.stdout
    .split("\n")
    .map((l) => l.trim().replaceAll("\\", "/"))
    .filter((l) => l.length > 0);

  const nonEvidence: string[] = [];
  const otherChangedPaths = changedPaths.filter(
    (p) => !p.startsWith("docs/changes/c8-ship/") && !p.startsWith("docs/changes/archive/"),
  );
  const archiveChangedPaths = changedPaths.filter((p) => p.startsWith("docs/changes/archive/"));

  const nonArchiveHeadBlobs = new Map<string, string[]>();
  for (const other of otherChangedPaths) {
    const rev = run("git", ["rev-parse", "--verify", "--quiet", `HEAD:${other}`]);
    const oid = rev.status === 0 ? rev.stdout.trim() : "";
    if (HEX40_RE.test(oid)) {
      const list = nonArchiveHeadBlobs.get(oid) ?? [];
      list.push(other);
      nonArchiveHeadBlobs.set(oid, list);
    }
  }

  const archiveHeadBlobs = new Map<string, string[]>();
  for (const arch of archiveChangedPaths) {
    const rev = run("git", ["rev-parse", "--verify", "--quiet", `HEAD:${arch}`]);
    const oid = rev.status === 0 ? rev.stdout.trim() : "";
    if (HEX40_RE.test(oid)) {
      const list = archiveHeadBlobs.get(oid) ?? [];
      list.push(arch);
      archiveHeadBlobs.set(oid, list);
    }
  }

  for (const p of changedPaths) {
    if (p.startsWith("docs/changes/c8-ship/")) {
      // Must be removed in HEAD (never added or modified under docs/changes/c8-ship/).
      const inHead = run("git", ["rev-parse", "--verify", "--quiet", `HEAD:${p}`]);
      if (inHead.status === 0) {
        nonEvidence.push(p);
        continue;
      }
      // Resolve original blob at codeSha and require POSITIVE archive proof under docs/changes/archive/ (A2-Imp).
      const inD = run("git", ["rev-parse", "--verify", "--quiet", `${codeSha}:${p}`]);
      const dOid = inD.status === 0 ? inD.stdout.trim() : "";
      if (!HEX40_RE.test(dOid)) {
        nonEvidence.push(`${p} (cannot verify original blob at ${codeSha} for positive archive proof)`);
        continue;
      }
      const movedToNonArchive = nonArchiveHeadBlobs.get(dOid);
      if (movedToNonArchive && movedToNonArchive.length > 0) {
        nonEvidence.push(`${p} -> ${movedToNonArchive[0]} (must archive under docs/changes/archive/ only)`);
        continue;
      }
      const relUnderC8 = p.slice("docs/changes/c8-ship/".length);
      const archivedMatches = archiveHeadBlobs.get(dOid) ?? [];
      const hasPositiveArchive = archivedMatches.some(
        (archPath) =>
          archPath.endsWith(`/c8-ship/${relUnderC8}`) || archPath.endsWith(`-c8-ship/${relUnderC8}`),
      );
      if (!hasPositiveArchive) {
        nonEvidence.push(`${p} (deleted without positive archive under docs/changes/archive/)`);
      }
    } else if (!isAllowedEvidencePath(p)) {
      nonEvidence.push(p);
    }
  }

  if (nonEvidence.length > 0) {
    for (const bad of nonEvidence) errors.push(`non-evidence change after code sha: ${bad}`);
  } else {
    lines.push("evidence diff: ok");
  }
}

/** Run the complete read-only, offline `release:check -- --code-sha <D>` verification (C8-REL-01). */
export function runReleaseCheck(opts: ReleaseCheckOptions): ReleaseCheckResult {
  const g = globalThis as unknown as { fetch?: unknown };
  const prevFetch = g.fetch;
  g.fetch = (input: unknown) => assertNoNetworkAction(`fetch ${String(input)}`);

  const beforeDigest = existsSync(opts.repoDir) && !isSymlinkPath(opts.repoDir) ? snapshotDirDigest(opts.repoDir) : null;

  try {
    const nowMs = opts.nowMs ?? (() => Date.now());

    // 1. Deadline strictly before 2026-11-30 12:00:00 America/Chicago (R18-01 / C8-REL-01a [deadline]).
    //    Pure local clock check: runs BEFORE isolation attestation / runner construction so a missing or
    //    invalid isolation attestation can never mask `deadline passed: do not push` with exit 11.
    const chicagoNow = chicagoWallClock(nowMs());
    if (chicagoNow >= DEADLINE_CHICAGO) {
      return {
        ok: false,
        exitCode: 1,
        output: "",
        errors: ["deadline passed: do not push"],
      };
    }

    // Untrusted caller `pathEnv` is intentionally ignored; default runner resolves binaries strictly from
    // TRUSTED_BIN_DIRS AND requires verified kernel no-network + read-only isolation BEFORE spawning anything (R5-08).
    let rawRunner: ReleaseCommandRunner;
    if (opts.runner) {
      rawRunner = opts.runner;
    } else {
      const isolation = opts.probeIsolation
        ? opts.probeIsolation()
        : verifyTrustedIsolationAttestation({
            repoDir: opts.repoDir,
            ...(opts.runnerDir !== undefined ? { runnerDir: opts.runnerDir } : {}),
            ...(opts.trustedPmPublicKey !== undefined ? { trustedPmPublicKey: opts.trustedPmPublicKey } : {}),
          });
      if (!isolation.ok) {
        const holdMsg = `HOLD (C8-REL-01 [no-write]): verified trusted-gate kernel no-network + read-only isolation evidence unavailable (${isolation.reason}); refusing to spawn git/gitleaks subprocesses`;
        return {
          ok: false,
          exitCode: 11,
          output: "",
          errors: [holdMsg],
        };
      }
      rawRunner = makeDefaultRunner(isolation, opts.spawnSubprocess, {
        ...(opts.gitleaksTrustedDirs ? { trustedDirs: opts.gitleaksTrustedDirs } : {}),
        ...(opts.expectedGitleaksSha256 !== undefined ? { expectedSha256: opts.expectedGitleaksSha256 } : {}),
      });
    }
    const run = (cmd: string, args: readonly string[]): CommandOutput => {
      assertAllowedCommand(cmd, args);
      return rawRunner(cmd, args, opts.repoDir);
    };

    const errors: string[] = [];
    const lines: string[] = [];

    // 1. Deadline already enforced above (before isolation / runner construction).
    lines.push(`deadline: ok (${chicagoNow} America/Chicago)`);

    // 2-3. .agentware.toml and MIT LICENSE
    checkRepoMetadata(opts.repoDir, lines, errors);

    // 4. .env ignored and absent from git history (non-zero git log exit MUST fail!)
    const ignoreRes = run("git", ["check-ignore", "-q", ".env"]);
    if (ignoreRes.status !== 0) errors.push(".env is not gitignored");
    const envLogRes = run("git", ["log", "--all", "--format=%H", "--", ".env"]);
    if (envLogRes.status !== 0) {
      errors.push(`git log failed (exit ${String(envLogRes.status)})`);
    } else if (envLogRes.stdout.trim().length > 0) {
      errors.push(".env present in git history");
    } else {
      lines.push("env history: ok");
    }

    // 5. Verify trusted gitleaks binary source/integrity & exact pinned version (R7-08 / R8-06 / A1 Imp #3 / A2 Imp #2)
    //    BEFORE running `gitleaks detect`.
    let gitleaksSourceOk = true;
    if (!opts.runner || opts.expectedGitleaksSha256 !== undefined || opts.gitleaksTrustedDirs !== undefined) {
      const binCheck = verifyTrustedGitleaksBinary({
        ...(opts.gitleaksTrustedDirs ? { trustedDirs: opts.gitleaksTrustedDirs } : {}),
        ...(opts.expectedGitleaksSha256 !== undefined ? { expectedSha256: opts.expectedGitleaksSha256 } : {}),
      });
      if (!binCheck.ok) {
        gitleaksSourceOk = false;
        lines.push(`gitleaks (v${PINNED_GITLEAKS_VERSION}): HOLD (${binCheck.reason})`);
        errors.push(`gitleaks binary source verification failed: ${binCheck.reason}`);
      }
    }
    if (gitleaksSourceOk) {
      const leaksVerRes = run("gitleaks", ["version"]);
      const leaksStdout = (leaksVerRes.stdout ?? "").trim();
      const leaksStderr = (leaksVerRes.stderr ?? "").trim();
      const exactVersionRe = new RegExp(`^v?${PINNED_GITLEAKS_VERSION.replaceAll(".", "\\.")}$`);
      const versionMatches = leaksVerRes.status === 0 && leaksStderr.length === 0 && exactVersionRe.test(leaksStdout);
      if (!versionMatches) {
        const rendered = leaksStderr
          ? `stdout=${leaksStdout || "empty"}, stderr=${leaksStderr}`
          : leaksStdout || "empty";
        errors.push(
          `gitleaks version mismatch: expected exact v${PINNED_GITLEAKS_VERSION}, got exit=${String(leaksVerRes.status)} (${rendered})`,
        );
      } else {
        const leaksRes = run("gitleaks", ["detect", "--no-banner", "--log-opts=--all"]);
        if (leaksRes.status !== 0) {
          errors.push("gitleaks detected potential secrets in history");
        } else {
          lines.push(`gitleaks (v${PINNED_GITLEAKS_VERSION}): ok`);
        }
      }
    }

    // 6. Single non-merge D -> F evidence commit & diff only touches evidence paths
    checkEvidenceDiff(run, opts.codeSha, lines, errors);

    // 7. README checks
    const readmeErrors = checkReadme(opts.repoDir);
    if (readmeErrors.length > 0) errors.push(...readmeErrors);
    else lines.push("README: ok");

    // 8. trap:check --m9 (anchored to opts.repoDir!)
    const trapRes = checkTrapPack({ trapDir: join(opts.repoDir, "tests/trap-pack"), repoRoot: opts.repoDir, m9: true });
    if (!trapRes.ok) errors.push(...trapRes.errors);
    else lines.push("trap:check --m9: ok");

    // 9. C8-VID-02 local recording evidence (deterministic) + explicit HOLD for unruled D-vs-F external receipt (R6-07)
    const recErrors = checkRecordingLocalEvidence(opts.repoDir, opts.codeSha);
    if (recErrors.length > 0) errors.push(...recErrors);
    else lines.push("recording local evidence: ok");
    lines.push("recording external receipt (C8-VID-02a D vs F / --record): HOLD (H-18 S11 / A4a / Q-C8-R2-03)");

    // 10. Scenario coverage evidence (deterministic) + optional --runner-dir security guard + explicit HOLD for unruled gate receipt (R6-07)
    const covErrors = checkScenarioCoverageEvidence(opts.repoDir, opts.codeSha);
    if (covErrors.length > 0) errors.push(...covErrors);
    else lines.push("scenario coverage evidence: ok");
    if (opts.runnerDir !== undefined) {
      const runnerCheck = validateTrustedRunnerDir(
        opts.repoDir,
        opts.runnerDir,
        "trusted gate runner directory required (--runner-dir); repo-only or caller-writable receipts are not authoritative",
      );
      if (!runnerCheck.ok) errors.push(runnerCheck.error);
    }
    lines.push("gate receipt & runner authority (C1-GATE-03/04/05 D vs F): HOLD (H-18 S11 / Q-C8-R2-03)");

    // 11. M3 traces (only when c6b merged): R10-06 (A1 Imp #3 / A2 Imp #3 / R44a / R44b) —
    //     local `.rerun.json` `verdict` + `chain_head` alone NEVER suffices for `M3: ok` without
    //     independent C6 trusted-entry rerun attestation; report explicit M3 HOLD until C6 evidence is wired.
    if (opts.c6bMerged) {
      const m3Errors = checkM3Traces(opts.repoDir);
      if (m3Errors.length > 0) {
        errors.push(...m3Errors);
      } else {
        lines.push("M3 local trace/rerun: ok");
        lines.push(
          "M3: HOLD (pending C6 R44a/R44b trusted-entry independent rerun attestation; local .rerun.json verdict+chain_head alone is insufficient)",
        );
      }
    } else {
      lines.push("M3: not delivered (depends on c6b)");
    }

    // 12. Verify zero repository mutations occurred during release:check (C8-REL-01a [no-write]).
    if (beforeDigest !== null) {
      const afterDigest = snapshotDirDigest(opts.repoDir);
      if (afterDigest !== beforeDigest) {
        errors.push("release:check detected unexpected repository write (violates read-only guarantee)");
      }
    }

    // 13. Stage-3 release adjudication (H-38 / A-2 Option 2): local release checks clear when errors is empty.
    return {
      ok: errors.length === 0,
      exitCode: errors.length === 0 ? 0 : 1,
      output: `${lines.join("\n")}\n`,
      errors,
    };
  } finally {
    g.fetch = prevFetch;
  }
}
