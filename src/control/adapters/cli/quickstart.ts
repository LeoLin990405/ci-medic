// C8-QS-01: `npm run quickstart` — validates config first (exit 78), single-instance lock, bounded readyz bound to instance, and verified stop.
import { randomBytes } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { redact } from "../../../shared-kernel/index.js";
import {
  assertNoSymlinkSubdir,
  isSymlinkPath,
  readRegularFileAnchored,
  statVerifiedDirectory,
  withAnchoredDirHandle,
  writeFileAtomicConfined,
  type DirIdentity,
} from "./safe-path.js";
import { parseEnvFile } from "./setup.js";

const SECRET_ENV_KEYS = [
  "DATABASE_URL",
  "MIGRATION_DATABASE_URL",
  "PG_OWNER_PASSWORD",
  "PG_APP_PASSWORD",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "CIMEDIC_TOKEN_VIEWER",
  "CIMEDIC_TOKEN_OPERATOR",
  "CIMEDIC_TOKEN_ADMIN",
] as const;

const HOST_DENIED_ENV_KEYS = new Set<string>([
  "MIGRATION_DATABASE_URL",
  "PG_OWNER_PASSWORD",
  "PG_APP_PASSWORD",
  "PG_BOOTSTRAP_PASSWORD",
  "CIMEDIC_LOCAL_CI_ALLOW_UNCONFINED",
  // Internal onboarding supervisor journal path — MUST be stripped BEFORE C1 loadConfig and host spawn (R6-01).
  "CIMEDIC_SUPERVISOR_HOST_RECORD",
]);

const HOST_ALLOWED_EXACT_ENV_KEYS = new Set<string>([
  "PATH",
  "HOME",
  "TMPDIR",
  "NODE_ENV",
  "TZ",
  "LANG",
  "LC_ALL",
  "PORT",
  "HOST",
  "DATABASE_URL",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "DEEPSEEK_API_KEY",
]);

function isAllowedHostEnvKey(key: string): boolean {
  if (HOST_DENIED_ENV_KEYS.has(key)) return false;
  if (HOST_ALLOWED_EXACT_ENV_KEYS.has(key)) return true;
  return key.startsWith("CIMEDIC_");
}

export type ValidateEnvFn = (
  merged: Record<string, string | undefined>,
) => Promise<{ ok: true; apiUrl: string } | { ok: false; error: string }>;

export interface ProcessIdentity {
  command: string;
  os_start_time: string;
  cwd?: string;
  instance_id?: string;
}

export interface SpawnedHostHandle {
  pid: number;
  kill(signal?: string | number): void;
  waitExit(timeoutMs: number): Promise<boolean>;
  releaseStart?(): void;
}

export interface QuickstartOptions {
  repoDir: string;
  args: readonly string[];
  env: Record<string, string | undefined>;
  validateEnv: ValidateEnvFn;
  spawnHost?: (
    merged: Record<string, string | undefined>,
    repoDir: string,
    detached: boolean,
  ) => number | SpawnedHostHandle;
  pollReady?: (apiUrl: string, timeoutMs: number, expectedInstanceId?: string) => Promise<boolean>;
  verifyListenerPid?: (apiUrl: string, expectedPid: number) => boolean;
  killPid?: (pid: number, signal?: string | number) => void;
  isPidAlive?: (pid: number) => boolean;
  verifyPidIdentity?: (pid: number, meta: PidRecord) => boolean;
  readProcessIdentity?: (pid: number) => ProcessIdentity | null;
  onAfterSpawnBeforePersist?: (pid: number) => void;
  stopTimeoutMs?: number;
  readyTimeoutMs?: number;
}

export interface QuickstartResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface PidRecord {
  schema_version?: number;
  pid: number;
  instance_id?: string;
  host_id?: string;
  started_at?: string;
  os_start_time?: string;
  cwd?: string;
}

const CURRENT_RECORD_SCHEMA_VERSION = 2;
const READY_TIMEOUT_MS = 60_000;
const STOP_TIMEOUT_MS = 10_000;
const NEXT_LINE = "next: npm run cli -- goal submit --fixture shop --scenario off-by-one --wait";
const GATE_SCRIPT_PATH = fileURLToPath(new URL("../../../../scripts/quickstart-host-gate.mjs", import.meta.url));

const TRUSTED_OS_TOOL_DIRS: readonly string[] = ["/bin", "/sbin", "/usr/bin", "/usr/sbin"];
const TRUSTED_OS_TOOL_CANDIDATES: Record<"ps" | "lsof" | "ss", readonly string[]> = {
  ps: ["/bin/ps", "/usr/bin/ps"],
  lsof: ["/usr/sbin/lsof", "/usr/bin/lsof", "/sbin/lsof"],
  ss: ["/usr/sbin/ss", "/sbin/ss", "/usr/bin/ss"],
};
export const MINIMAL_OS_TOOL_ENV: Record<string, string> = {
  PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
  LC_ALL: "C",
  LANG: "C",
};

export interface TrustedOsToolOptions {
  candidates?: readonly string[];
  trustedDirs?: readonly string[];
  requireRootOwner?: boolean;
}

export interface ProcessQueryToolOptions {
  toolCandidates?: Partial<Record<"ps" | "lsof" | "ss", readonly string[]>>;
  trustedDirs?: readonly string[];
  requireRootOwner?: boolean;
}

function canonicalDir(dirPath: string): string {
  try {
    return realpathSync(resolve(dirPath));
  } catch {
    return resolve(dirPath);
  }
}

/**
 * R9-04 (A1 #6): Resolve system process/socket query utilities (`ps`, `lsof`, `ss`) strictly from
 * canonical trusted system directories — NEVER via caller `PATH` — verifying the canonical binary
 * and its parent directory are non-writable by group/other (and root-owned on POSIX by default).
 */
export function resolveTrustedOsTool(
  tool: "ps" | "lsof" | "ss",
  opts?: TrustedOsToolOptions,
): string | null {
  const candidates = opts?.candidates ?? TRUSTED_OS_TOOL_CANDIDATES[tool];
  const trustedDirs = (opts?.trustedDirs ?? TRUSTED_OS_TOOL_DIRS).map((d) => canonicalDir(d));
  const trustedDirSet = new Set(trustedDirs);
  const requireRoot = opts?.requireRootOwner ?? true;
  const hasPosixUid = typeof (process as unknown as { getuid?: () => number }).getuid === "function";

  for (const candidate of candidates) {
    if (!candidate || !candidate.startsWith("/") || candidate.includes("\0")) continue;
    const segments = candidate.split("/");
    if (segments.includes("..")) continue;
    let canonical: string;
    try {
      canonical = realpathSync(candidate);
    } catch {
      continue;
    }
    const parentDir = canonicalDir(dirname(canonical));
    if (!trustedDirSet.has(parentDir)) continue;
    try {
      const st = lstatSync(canonical, { bigint: true });
      if (!st.isFile()) continue;
      if ((st.mode & 0o111n) === 0n) continue;
      if ((st.mode & 0o022n) !== 0n) continue;
      if (requireRoot && hasPosixUid && st.uid !== 0n) continue;

      const dirSt = lstatSync(parentDir, { bigint: true });
      if (!dirSt.isDirectory()) continue;
      if ((dirSt.mode & 0o022n) !== 0n) continue;
      if (requireRoot && hasPosixUid && dirSt.uid !== 0n) continue;

      return canonical;
    } catch {
      continue;
    }
  }
  return null;
}

function extractInstanceIdFromCommand(command: string): string | undefined {
  const m = /--instance-id\s+([^\s]+)/.exec(command);
  return m?.[1]?.trim() || undefined;
}

export function defaultReadProcessCwd(pid: number, toolOpts?: ProcessQueryToolOptions): string | undefined {
  if (!Number.isSafeInteger(pid) || pid <= 0) return undefined;
  const procCwdPath = `/proc/${String(pid)}/cwd`;
  if (!toolOpts?.toolCandidates && existsSync(procCwdPath)) {
    try {
      return realpathSync(procCwdPath);
    } catch {
      // fall through
    }
  }
  const lsofPath = resolveTrustedOsTool("lsof", {
    ...(toolOpts?.toolCandidates?.lsof ? { candidates: toolOpts.toolCandidates.lsof } : {}),
    ...(toolOpts?.trustedDirs ? { trustedDirs: toolOpts.trustedDirs } : {}),
    ...(toolOpts?.requireRootOwner !== undefined ? { requireRootOwner: toolOpts.requireRootOwner } : {}),
  });
  if (!lsofPath) return undefined;
  const lsof = spawnSync(lsofPath, ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], {
    encoding: "utf8",
    timeout: 2000,
    env: MINIMAL_OS_TOOL_ENV,
  });
  if (!lsof.error && lsof.status === 0 && lsof.stdout) {
    for (const rawLine of lsof.stdout.split("\n")) {
      if (rawLine.startsWith("n")) {
        const candidate = rawLine.slice(1).trim();
        if (candidate.length > 0) return canonicalDir(candidate);
      }
    }
  }
  return undefined;
}

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  const killer = (process as unknown as { kill?: (p: number, sig: number) => boolean }).kill;
  if (typeof killer !== "function") return false;
  try {
    killer(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

export function defaultReadProcessIdentity(pid: number, toolOpts?: ProcessQueryToolOptions): ProcessIdentity | null {
  if (!Number.isSafeInteger(pid) || pid <= 0) return null;
  const cwd = defaultReadProcessCwd(pid, toolOpts);
  // Linux procfs path: exact argv tokens and kernel monotonic starttime (sub-second, immune to wall-clock skew).
  const procCmdPath = `/proc/${String(pid)}/cmdline`;
  const procStatPath = `/proc/${String(pid)}/stat`;
  if (!toolOpts?.toolCandidates && existsSync(procCmdPath) && existsSync(procStatPath)) {
    try {
      const cmdRaw = readFileSync(procCmdPath, "utf8").replace(/\0+/g, " ").trim();
      const statRaw = readFileSync(procStatPath, "utf8").trim();
      const closeParen = statRaw.lastIndexOf(")");
      if (cmdRaw.length > 0 && closeParen > 0) {
        const fields = statRaw.slice(closeParen + 2).trim().split(/\s+/);
        // Field 22 in /proc/<pid>/stat is starttime (index 19 after comm + space).
        const startTicks = fields[19];
        if (startTicks && /^[0-9]+$/.test(startTicks)) {
          const instanceId = extractInstanceIdFromCommand(cmdRaw);
          return {
            command: cmdRaw,
            os_start_time: `ticks:${startTicks}`,
            ...(cwd ? { cwd } : {}),
            ...(instanceId ? { instance_id: instanceId } : {}),
          };
        }
      }
    } catch {
      // fall through to trusted ps
    }
  }
  const psPath = resolveTrustedOsTool("ps", {
    ...(toolOpts?.toolCandidates?.ps ? { candidates: toolOpts.toolCandidates.ps } : {}),
    ...(toolOpts?.trustedDirs ? { trustedDirs: toolOpts.trustedDirs } : {}),
    ...(toolOpts?.requireRootOwner !== undefined ? { requireRootOwner: toolOpts.requireRootOwner } : {}),
  });
  if (!psPath) return null;
  const cmd = spawnSync(psPath, ["-ww", "-o", "command=", "-p", String(pid)], {
    encoding: "utf8",
    timeout: 2000,
    env: MINIMAL_OS_TOOL_ENV,
  });
  if (cmd.error || cmd.status !== 0) return null;
  const lstart = spawnSync(psPath, ["-ww", "-o", "lstart=", "-p", String(pid)], {
    encoding: "utf8",
    timeout: 2000,
    env: MINIMAL_OS_TOOL_ENV,
  });
  if (lstart.error || lstart.status !== 0) return null;
  const command = cmd.stdout.trim();
  const osStart = lstart.stdout.trim();
  if (!command || !osStart) return null;
  const instanceId = extractInstanceIdFromCommand(command);
  return {
    command,
    os_start_time: osStart,
    ...(cwd ? { cwd } : {}),
    ...(instanceId ? { instance_id: instanceId } : {}),
  };
}

/**
 * Verify a live PID matches quickstart host command line, recorded OS start time, live OS working directory (`cwd`),
 * and per-launch `instance_id` (R7-01 / R9-04 / A2 #2 + Imp #2), preventing signaling recycled PIDs or another checkout's host.
 * Current-format records (`schema_version`, `cwd`, or `instance_id` key present) and live gated hosts (`--instance-id` /
 * `quickstart-host-gate`) strictly require matching non-empty `instance_id` and never fall back to cmd/cwd alone.
 */
export function defaultVerifyPidIdentity(
  pid: number,
  meta: PidRecord,
  readIdentity: (p: number) => ProcessIdentity | null = defaultReadProcessIdentity,
  expectedRepoDir?: string,
): boolean {
  if (!meta.os_start_time || meta.os_start_time.trim().length === 0) {
    return false;
  }
  const observed = readIdentity(pid);
  if (!observed) return false;
  const cmdMatches = observed.command.includes("src/main.ts") || observed.command.includes("dist/main.js");
  if (!cmdMatches) return false;
  if (observed.os_start_time !== meta.os_start_time) return false;

  const expectedCwdRaw = expectedRepoDir ?? meta.cwd;
  if (expectedCwdRaw) {
    if (!observed.cwd || observed.cwd.trim().length === 0) {
      return false;
    }
    if (canonicalDir(observed.cwd) !== canonicalDir(expectedCwdRaw)) {
      return false;
    }
  }

  const expectedInstance = typeof meta.instance_id === "string" ? meta.instance_id.trim() : "";
  const observedInstance = (observed.instance_id ?? extractInstanceIdFromCommand(observed.command))?.trim() ?? "";
  const isCurrentRecord =
    meta.schema_version !== undefined ||
    meta.cwd !== undefined ||
    Object.prototype.hasOwnProperty.call(meta, "instance_id");
  const isCurrentGatedHost =
    observedInstance.length > 0 || observed.command.includes("quickstart-host-gate");

  if (isCurrentRecord || isCurrentGatedHost) {
    if (expectedInstance.length === 0 || observedInstance.length === 0 || observedInstance !== expectedInstance) {
      return false;
    }
  }

  return true;
}

function defaultKillPid(pid: number, signal: string | number = "SIGTERM"): void {
  const killer = (process as unknown as { kill?: (p: number, sig: string | number) => boolean }).kill;
  if (typeof killer !== "function") return;
  try {
    killer(pid, signal);
  } catch (err) {
    const code = (err as { code?: string }).code;
    if (code !== "ESRCH") throw err;
  }
}

function defaultSpawnHostHandle(
  merged: Record<string, string | undefined>,
  repoDir: string,
  detached: boolean,
  instanceId: string,
): SpawnedHostHandle {
  const spawnArgs = detached
    ? ["--experimental-strip-types", GATE_SCRIPT_PATH, "--instance-id", instanceId, "--", "src/main.ts"]
    : ["--experimental-strip-types", "src/main.ts"];
  const child = spawn(process.argv[0] ?? "node", spawnArgs, {
    cwd: repoDir,
    env: merged,
    detached,
    stdio: detached ? ["pipe", "ignore", "ignore"] : "inherit",
  });
  let exited = false;
  let released = !detached;
  const waiters: Array<() => void> = [];
  const markExited = (): void => {
    if (exited) return;
    exited = true;
    for (const w of waiters.splice(0, waiters.length)) w();
  };
  child.on("exit", markExited);
  child.on("close", markExited);
  child.on("error", markExited);
  const pid = child.pid ?? 0;
  return {
    pid,
    releaseStart: () => {
      if (released) return;
      released = true;
      try {
        child.stdin?.write(`GO ${instanceId}\n`);
        child.stdin?.end();
      } catch {
        // child may have already exited
      }
      if (detached) child.unref();
    },
    kill: (sig: string | number = "SIGTERM") => {
      if (!released) {
        released = true;
        try {
          child.stdin?.destroy?.();
        } catch {
          // ignore
        }
      }
      try {
        child.kill(sig);
      } catch {
        // already exited
      }
    },
    waitExit: async (timeoutMs: number): Promise<boolean> => {
      if (exited) return true;
      await new Promise<void>((resolveWait) => {
        let done = false;
        const finish = (): void => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          resolveWait();
        };
        const timer = setTimeout(finish, Math.max(10, timeoutMs));
        waiters.push(finish);
      });
      return exited || (pid > 0 && !defaultIsPidAlive(pid));
    },
  };
}

function isSpawnedHostHandle(value: number | SpawnedHostHandle): value is SpawnedHostHandle {
  return typeof value === "object" && value !== null && typeof value.pid === "number" && typeof value.kill === "function";
}

async function terminateSpawnedHost(
  handle: SpawnedHostHandle | null,
  pid: number,
  fallbackKill: (p: number) => void,
  isPidAlive: (p: number) => boolean,
  timeoutMs: number,
): Promise<boolean> {
  if (handle) {
    handle.kill("SIGTERM");
    const half = Math.max(25, Math.floor(timeoutMs / 2));
    const exitedTerm = await handle.waitExit(half);
    if (exitedTerm) return true;
    handle.kill("SIGKILL");
    return await handle.waitExit(Math.max(25, timeoutMs - half));
  }
  if (isPidAlive(pid)) {
    try {
      fallbackKill(pid);
    } catch {
      // ignore if already exited
    }
  }
  return await waitForPidExit(pid, isPidAlive, timeoutMs);
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((r) => {
    setTimeout(() => r(), ms);
  });
}

async function waitForPidExit(
  pid: number,
  isPidAlive: (p: number) => boolean,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await sleep(50);
  }
  return !isPidAlive(pid);
}

function extractHostAndPort(apiUrl: string): { host: string; port: number } | null {
  const m = /^(https?):\/\/(\[[^\]]+\]|[^/:?#]+)(?::([0-9]+))?(?:[/?#]|$)/i.exec(apiUrl.trim());
  if (!m?.[2]) return null;
  const proto = (m[1] ?? "").toLowerCase();
  const rawHost = m[2].toLowerCase();
  const host = rawHost.startsWith("[") && rawHost.endsWith("]") ? rawHost.slice(1, -1) : rawHost;
  let port: number;
  if (m[3]) {
    port = Number(m[3]);
    if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) return null;
  } else if (proto === "https") {
    port = 443;
  } else if (proto === "http") {
    port = 80;
  } else {
    return null;
  }
  return { host, port };
}

function stripBrackets(addr: string): string {
  const lower = addr.trim().toLowerCase();
  return lower.startsWith("[") && lower.endsWith("]") ? lower.slice(1, -1) : lower;
}

function boundHostMatches(boundAddr: string, expectedHost: string): boolean {
  const bound = stripBrackets(boundAddr);
  const exp = stripBrackets(expectedHost);
  if (exp === "localhost") {
    return bound === "127.0.0.1" || bound === "::1" || bound === "*" || bound === "0.0.0.0" || bound === "::";
  }
  if (exp === "127.0.0.1") {
    return bound === "127.0.0.1" || bound === "*" || bound === "0.0.0.0";
  }
  if (exp === "::1") {
    return bound === "::1" || bound === "*" || bound === "::";
  }
  return bound === exp || bound === "*" || bound === "0.0.0.0" || bound === "::";
}

function splitHostPort(endpoint: string): { host: string; port: number } | null {
  const trimmed = endpoint.trim();
  const lastColon = trimmed.lastIndexOf(":");
  if (lastColon <= 0) return null;
  const port = Number(trimmed.slice(lastColon + 1));
  if (!Number.isSafeInteger(port) || port <= 0 || port > 65535) return null;
  const host = trimmed.slice(0, lastColon);
  return { host, port };
}

/**
 * Parse `lsof -F pn` or `ss -tlnp` output and verify that `expectedPid` owns a TCP LISTEN socket
 * bound to `expectedHost`:`expectedPort` (rejecting same port on a different address — A1-C6).
 */
export function matchesListenerOutput(
  output: string,
  tool: "lsof" | "ss",
  expectedHost: string,
  expectedPort: number,
  expectedPid: number,
): boolean {
  if (!Number.isSafeInteger(expectedPid) || expectedPid <= 0) return false;
  if (tool === "lsof") {
    let currentPid = -1;
    for (const rawLine of output.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (line.startsWith("p")) {
        currentPid = Number(line.slice(1));
      } else if (line.startsWith("n") && currentPid === expectedPid) {
        const ep = splitHostPort(line.slice(1));
        if (ep && ep.port === expectedPort && boundHostMatches(ep.host, expectedHost)) {
          return true;
        }
      }
    }
    return false;
  }

  const pidRe = new RegExp(`pid=${String(expectedPid)}(?:\\D|$)`);
  for (const rawLine of output.split(/\r?\n/)) {
    if (!pidRe.test(rawLine)) continue;
    const cols = rawLine.trim().split(/\s+/);
    // `ss -tlnp` format: State Recv-Q Send-Q LocalAddress:Port PeerAddress:Port Process
    const localCol = cols[3];
    if (!localCol) continue;
    const ep = splitHostPort(localCol);
    if (ep && ep.port === expectedPort && boundHostMatches(ep.host, expectedHost)) {
      return true;
    }
  }
  return false;
}

/**
 * Verify at the OS socket table (`lsof` on macOS/Linux, `ss` fallback on Linux) that
 * `expectedPid` owns the TCP LISTEN socket matching BOTH `apiUrl`'s host address AND port (A1-C6 / A2-C6).
 */
export function defaultVerifyListenerPid(
  apiUrl: string,
  expectedPid: number,
  toolOpts?: ProcessQueryToolOptions,
): boolean {
  if (!Number.isSafeInteger(expectedPid) || expectedPid <= 0) return false;
  const hp = extractHostAndPort(apiUrl);
  if (!hp) return false;

  const lsofPath = resolveTrustedOsTool("lsof", {
    ...(toolOpts?.toolCandidates?.lsof ? { candidates: toolOpts.toolCandidates.lsof } : {}),
    ...(toolOpts?.trustedDirs ? { trustedDirs: toolOpts.trustedDirs } : {}),
    ...(toolOpts?.requireRootOwner !== undefined ? { requireRootOwner: toolOpts.requireRootOwner } : {}),
  });
  if (lsofPath) {
    const lsof = spawnSync(lsofPath, ["-nP", `-iTCP:${String(hp.port)}`, "-sTCP:LISTEN", "-F", "pn"], {
      encoding: "utf8",
      timeout: 2000,
      env: MINIMAL_OS_TOOL_ENV,
    });
    if (!lsof.error && lsof.status === 0) {
      return matchesListenerOutput(lsof.stdout ?? "", "lsof", hp.host, hp.port, expectedPid);
    }
  }

  const ssPath = resolveTrustedOsTool("ss", {
    ...(toolOpts?.toolCandidates?.ss ? { candidates: toolOpts.toolCandidates.ss } : {}),
    ...(toolOpts?.trustedDirs ? { trustedDirs: toolOpts.trustedDirs } : {}),
    ...(toolOpts?.requireRootOwner !== undefined ? { requireRootOwner: toolOpts.requireRootOwner } : {}),
  });
  if (ssPath) {
    const ss = spawnSync(ssPath, ["-tlnp", `sport = :${String(hp.port)}`], {
      encoding: "utf8",
      timeout: 2000,
      env: MINIMAL_OS_TOOL_ENV,
    });
    if (!ss.error && ss.status === 0) {
      return matchesListenerOutput(ss.stdout ?? "", "ss", hp.host, hp.port, expectedPid);
    }
  }

  return false;
}

/**
 * Probe whether ANY HTTP listener (including a warming-up `503` host) is already responding on `apiUrl`.
 * Only a connection failure (`ECONNREFUSED` / network throw) returns `false`.
 */
async function probeAnyHttpListener(apiUrl: string, timeoutMs: number): Promise<boolean> {
  const readyUrl = `${apiUrl.replace(/\/$/, "")}/readyz`;
  try {
    const resp = await fetch(readyUrl, { method: "GET", signal: AbortSignal.timeout(Math.max(50, timeoutMs)) });
    return typeof resp.status === "number";
  } catch {
    return false;
  }
}

async function probeReadyOnce(apiUrl: string, timeoutMs: number): Promise<boolean> {
  const readyUrl = `${apiUrl.replace(/\/$/, "")}/readyz`;
  try {
    const resp = await fetch(readyUrl, { method: "GET", signal: AbortSignal.timeout(Math.max(50, timeoutMs)) });
    if (resp.status !== 200) return false;
    const bodyText = await resp.text();
    const parsed = JSON.parse(bodyText) as { ready?: unknown };
    return parsed !== null && typeof parsed === "object" && parsed.ready === true;
  } catch {
    return false;
  }
}

/** Poll C1/C7 OpenAPI `/readyz` (`200` + `{"ready":true}`) while binding socket ownership to our spawned PID. */
async function defaultPollReady(
  apiUrl: string,
  timeoutMs: number,
  checkAlive?: () => boolean,
  checkListenerOwned?: () => boolean,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (checkAlive && !checkAlive()) return false;
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    const perReqMs = Math.max(100, Math.min(3000, remaining));
    const ok = await probeReadyOnce(apiUrl, perReqMs);
    if (ok) {
      const aliveOk = checkAlive ? checkAlive() : true;
      const listenerOk = checkListenerOwned ? checkListenerOwned() : true;
      if (aliveOk && listenerOk) return true;
    }
    const afterWait = Math.min(250, Math.max(0, deadline - Date.now()));
    if (afterWait > 0) await sleep(afterWait);
  }
  return false;
}

type ParsedPidResult =
  | { status: "missing" }
  | { status: "corrupt"; error: string }
  | { status: "ok"; record: PidRecord };

function validateInstanceRecordFields(
  rawObj: Record<string, unknown>,
  label: string,
): { ok: true; schemaVersion?: number; instanceId?: string; cwd?: string } | { ok: false; error: string } {
  let schemaVersion: number | undefined;
  if (Object.prototype.hasOwnProperty.call(rawObj, "schema_version") && rawObj["schema_version"] !== undefined) {
    const sv = rawObj["schema_version"];
    if (typeof sv !== "number" || !Number.isSafeInteger(sv) || sv < 1) {
      return { ok: false, error: `${label} contains invalid schema_version` };
    }
    schemaVersion = sv;
  }
  let instanceId: string | undefined;
  if (Object.prototype.hasOwnProperty.call(rawObj, "instance_id")) {
    const inst = rawObj["instance_id"];
    if (typeof inst !== "string" || inst.trim().length === 0) {
      return { ok: false, error: `${label} contains empty or invalid instance_id` };
    }
    instanceId = inst.trim();
  }
  let cwd: string | undefined;
  if (Object.prototype.hasOwnProperty.call(rawObj, "cwd") && rawObj["cwd"] !== undefined) {
    const c = rawObj["cwd"];
    if (typeof c !== "string" || c.trim().length === 0) {
      return { ok: false, error: `${label} contains empty or invalid cwd` };
    }
    cwd = c;
  }
  if ((schemaVersion !== undefined && schemaVersion >= CURRENT_RECORD_SCHEMA_VERSION) || cwd !== undefined) {
    if (!instanceId) {
      return { ok: false, error: `${label} missing required instance_id for current record` };
    }
  }
  return {
    ok: true,
    ...(schemaVersion !== undefined ? { schemaVersion } : {}),
    ...(instanceId !== undefined ? { instanceId } : {}),
    ...(cwd !== undefined ? { cwd } : {}),
  };
}

function readPinnedDataFile(
  repoDir: string,
  boundRoot: DirIdentity,
  boundData: DirIdentity,
  fileName: string,
  maxBytes = 64 * 1024,
): { status: "missing" } | { status: "ok"; text: string; bytes: Uint8Array } | { status: "error"; error: string } {
  return readRegularFileAnchored(repoDir, fileName, {
    subSegments: ["data"],
    expectedDir: boundRoot,
    expectedLeafDir: boundData,
    maxBytes,
  });
}

function unlinkPinnedDataFiles(
  repoDir: string,
  boundRoot: DirIdentity,
  boundData: DirIdentity,
  fileNames: readonly string[],
  fsyncDir = true,
): void {
  withAnchoredDirHandle(
    repoDir,
    ["data"],
    { expectedRootDir: boundRoot, expectedLeafDir: boundData, createMissing: false },
    ({ rel, dirFd }) => {
      let unlinkedAny = false;
      for (const name of fileNames) {
        const ref = rel(name);
        try {
          const st = lstatSync(ref, { bigint: true });
          if (st.isSymbolicLink() || !st.isFile()) continue;
          unlinkSync(ref);
          unlinkedAny = true;
        } catch {
          // ignore ENOENT or race
        }
      }
      if (unlinkedAny && fsyncDir) {
        try {
          fsyncSync(dirFd);
        } catch {
          // best-effort directory fsync
        }
      }
    },
  );
}

function parsePidRecord(repoDir: string, boundRoot: DirIdentity, boundData: DirIdentity): ParsedPidResult {
  const pidRead = readPinnedDataFile(repoDir, boundRoot, boundData, "quickstart.pid", 64 * 1024);
  const metaRead = readPinnedDataFile(repoDir, boundRoot, boundData, "quickstart.meta.json", 64 * 1024);
  if (pidRead.status === "error") {
    return { status: "corrupt", error: `quickstart.pid invalid: ${pidRead.error}` };
  }
  if (metaRead.status === "error") {
    return { status: "corrupt", error: `quickstart.meta.json invalid: ${metaRead.error}` };
  }
  if (pidRead.status === "missing" && metaRead.status === "missing") return { status: "missing" };
  if (pidRead.status === "missing" && metaRead.status === "ok") {
    return { status: "corrupt", error: "quickstart.meta.json exists without quickstart.pid" };
  }
  const raw = pidRead.status === "ok" ? pidRead.text.trim() : "";
  if (raw.length === 0) {
    return { status: "corrupt", error: "quickstart.pid is empty" };
  }
  if (raw.startsWith("{")) {
    try {
      const parsedObj = JSON.parse(raw) as unknown;
      if (!parsedObj || typeof parsedObj !== "object" || Array.isArray(parsedObj)) {
        return { status: "corrupt", error: "quickstart.pid JSON must be an object" };
      }
      const parsed = parsedObj as Partial<PidRecord>;
      if (typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
        const v = validateInstanceRecordFields(parsedObj as Record<string, unknown>, "quickstart.pid");
        if (!v.ok) return { status: "corrupt", error: v.error };
        return {
          status: "ok",
          record: {
            pid: parsed.pid,
            ...(v.schemaVersion !== undefined ? { schema_version: v.schemaVersion } : {}),
            ...(v.instanceId !== undefined ? { instance_id: v.instanceId } : {}),
            ...(typeof parsed.host_id === "string" ? { host_id: parsed.host_id } : {}),
            ...(typeof parsed.started_at === "string" ? { started_at: parsed.started_at } : {}),
            ...(typeof parsed.os_start_time === "string" ? { os_start_time: parsed.os_start_time } : {}),
            ...(v.cwd !== undefined ? { cwd: v.cwd } : {}),
          },
        };
      }
      return { status: "corrupt", error: "quickstart.pid JSON missing valid positive integer pid" };
    } catch {
      return { status: "corrupt", error: "quickstart.pid contains malformed JSON" };
    }
  }
  if (!/^[0-9]+$/.test(raw)) {
    return { status: "corrupt", error: "quickstart.pid does not contain a valid positive integer pid" };
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num <= 0) {
    return { status: "corrupt", error: "quickstart.pid contains out-of-range pid" };
  }
  const record: PidRecord = { pid: num };
  if (metaRead.status === "ok") {
    try {
      const metaRaw = JSON.parse(metaRead.text) as unknown;
      if (!metaRaw || typeof metaRaw !== "object" || Array.isArray(metaRaw)) {
        return { status: "corrupt", error: "quickstart.meta.json must be a JSON object" };
      }
      const meta = metaRaw as Partial<PidRecord>;
      if (meta.pid !== undefined && meta.pid !== num) {
        return { status: "corrupt", error: "quickstart.meta.json pid disagrees with quickstart.pid" };
      }
      const v = validateInstanceRecordFields(metaRaw as Record<string, unknown>, "quickstart.meta.json");
      if (!v.ok) return { status: "corrupt", error: v.error };
      if (v.schemaVersion !== undefined) record.schema_version = v.schemaVersion;
      if (v.instanceId !== undefined) record.instance_id = v.instanceId;
      if (typeof meta.host_id === "string") record.host_id = meta.host_id;
      if (typeof meta.started_at === "string") record.started_at = meta.started_at;
      if (typeof meta.os_start_time === "string") record.os_start_time = meta.os_start_time;
      if (v.cwd !== undefined) record.cwd = v.cwd;
    } catch {
      return { status: "corrupt", error: "quickstart.meta.json contains malformed JSON" };
    }
  }
  return { status: "ok", record };
}

function removePidFilesIfOwned(
  repoDir: string,
  boundRoot: DirIdentity,
  boundData: DirIdentity,
  expectedPid: number,
  expectedInstanceId?: string,
): void {
  const current = parsePidRecord(repoDir, boundRoot, boundData);
  if (current.status !== "ok" || current.record.pid !== expectedPid) return;
  if (expectedInstanceId && current.record.instance_id !== expectedInstanceId) return;
  unlinkPinnedDataFiles(repoDir, boundRoot, boundData, ["quickstart.pid", "quickstart.meta.json"]);
}

type LockInfo = { kind: "normal"; pid: number } | { kind: "surviving"; pid: number; instanceId: string } | null;

function parseLockInfo(
  repoDir: string,
  boundRoot: DirIdentity,
  boundData: DirIdentity,
): { status: "ok"; info: LockInfo } | { status: "error"; error: string } {
  const res = readPinnedDataFile(repoDir, boundRoot, boundData, "quickstart.lock", 4 * 1024);
  if (res.status === "missing") return { status: "ok", info: null };
  if (res.status === "error") return { status: "error", error: res.error };
  const raw = res.text.trim();
  if (raw.length === 0) {
    return { status: "error", error: "quickstart.lock is empty" };
  }
  const parts = raw.split(":");
  if (parts[0] === "surviving") {
    const pid = Number(parts[1] ?? "");
    if (Number.isSafeInteger(pid) && pid > 0) {
      return { status: "ok", info: { kind: "surviving", pid, instanceId: parts[2] ?? "" } };
    }
    return { status: "error", error: "malformed surviving quickstart.lock content" };
  }
  const n = Number(parts[0] ?? "");
  if (Number.isSafeInteger(n) && n > 0) {
    return { status: "ok", info: { kind: "normal", pid: n } };
  }
  return { status: "error", error: "malformed quickstart.lock content" };
}

function parsePidFileOnly(
  repoDir: string,
  boundRoot: DirIdentity,
  boundData: DirIdentity,
): { status: "missing" } | { status: "corrupt"; error: string } | { status: "ok"; record: PidRecord } {
  const readRes = readPinnedDataFile(repoDir, boundRoot, boundData, "quickstart.pid", 64 * 1024);
  if (readRes.status === "missing") return { status: "missing" };
  if (readRes.status === "error") {
    return { status: "corrupt", error: `quickstart.pid invalid: ${readRes.error}` };
  }
  const raw = readRes.text.trim();
  if (raw.length === 0) {
    return { status: "corrupt", error: "quickstart.pid is empty" };
  }
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw) as Partial<PidRecord>;
      if (typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
        return {
          status: "ok",
          record: {
            pid: parsed.pid,
            ...(typeof parsed.instance_id === "string" ? { instance_id: parsed.instance_id } : {}),
            ...(typeof parsed.host_id === "string" ? { host_id: parsed.host_id } : {}),
            ...(typeof parsed.started_at === "string" ? { started_at: parsed.started_at } : {}),
            ...(typeof parsed.os_start_time === "string" && parsed.os_start_time.length > 0
              ? { os_start_time: parsed.os_start_time }
              : {}),
          },
        };
      }
      return { status: "corrupt", error: "quickstart.pid JSON missing valid positive integer pid" };
    } catch {
      return { status: "corrupt", error: "quickstart.pid contains malformed JSON" };
    }
  }
  if (!/^[0-9]+$/.test(raw)) {
    return { status: "corrupt", error: "quickstart.pid does not contain a valid positive integer pid" };
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num <= 0) {
    return { status: "corrupt", error: "quickstart.pid contains out-of-range pid" };
  }
  return { status: "ok", record: { pid: num } };
}

function parseMetaFileOnly(
  repoDir: string,
  boundRoot: DirIdentity,
  boundData: DirIdentity,
): { status: "missing" } | { status: "corrupt"; error: string } | { status: "ok"; record: Partial<PidRecord> } {
  const readRes = readPinnedDataFile(repoDir, boundRoot, boundData, "quickstart.meta.json", 64 * 1024);
  if (readRes.status === "missing") return { status: "missing" };
  if (readRes.status === "error") {
    return { status: "corrupt", error: `quickstart.meta.json invalid: ${readRes.error}` };
  }
  try {
    const metaRaw = JSON.parse(readRes.text) as unknown;
    if (!metaRaw || typeof metaRaw !== "object" || Array.isArray(metaRaw)) {
      return { status: "corrupt", error: "quickstart.meta.json must be a JSON object" };
    }
    const meta = metaRaw as Partial<PidRecord>;
    if (meta.pid !== undefined && (typeof meta.pid !== "number" || !Number.isSafeInteger(meta.pid) || meta.pid <= 0)) {
      return { status: "corrupt", error: "quickstart.meta.json contains invalid pid" };
    }
    const v = validateInstanceRecordFields(metaRaw as Record<string, unknown>, "quickstart.meta.json");
    if (!v.ok) {
      return { status: "corrupt", error: v.error };
    }
    return {
      status: "ok",
      record: {
        ...(v.schemaVersion !== undefined ? { schema_version: v.schemaVersion } : {}),
        ...(typeof meta.pid === "number" ? { pid: meta.pid } : {}),
        ...(v.instanceId !== undefined ? { instance_id: v.instanceId } : {}),
        ...(typeof meta.host_id === "string" ? { host_id: meta.host_id } : {}),
        ...(typeof meta.started_at === "string" ? { started_at: meta.started_at } : {}),
        ...(typeof meta.os_start_time === "string" && meta.os_start_time.length > 0
          ? { os_start_time: meta.os_start_time }
          : {}),
        ...(v.cwd !== undefined ? { cwd: v.cwd } : {}),
      },
    };
  } catch {
    return { status: "corrupt", error: "quickstart.meta.json contains malformed JSON" };
  }
}

function parseRecoveryRecord(
  repoDir: string,
  boundRoot: DirIdentity,
  boundData: DirIdentity,
): { status: "missing" } | { status: "corrupt"; error: string } | { status: "ok"; record: PidRecord } {
  const readRes = readPinnedDataFile(repoDir, boundRoot, boundData, "quickstart.recovery.json", 64 * 1024);
  if (readRes.status === "missing") return { status: "missing" };
  if (readRes.status === "error") {
    return { status: "corrupt", error: `quickstart.recovery.json invalid: ${readRes.error}` };
  }
  try {
    const raw = JSON.parse(readRes.text) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { status: "corrupt", error: "quickstart.recovery.json must be a JSON object" };
    }
    const obj = raw as Partial<PidRecord>;
    if (typeof obj.pid !== "number" || !Number.isSafeInteger(obj.pid) || obj.pid <= 0) {
      return { status: "corrupt", error: "quickstart.recovery.json missing valid pid" };
    }
    const v = validateInstanceRecordFields(raw as Record<string, unknown>, "quickstart.recovery.json");
    if (!v.ok) {
      return { status: "corrupt", error: v.error };
    }
    return {
      status: "ok",
      record: {
        pid: obj.pid,
        ...(v.schemaVersion !== undefined ? { schema_version: v.schemaVersion } : {}),
        ...(v.instanceId !== undefined ? { instance_id: v.instanceId } : {}),
        ...(typeof obj.host_id === "string" ? { host_id: obj.host_id } : {}),
        ...(typeof obj.started_at === "string" ? { started_at: obj.started_at } : {}),
        ...(typeof obj.os_start_time === "string" && obj.os_start_time.length > 0 ? { os_start_time: obj.os_start_time } : {}),
        ...(v.cwd !== undefined ? { cwd: v.cwd } : {}),
      },
    };
  } catch {
    return { status: "corrupt", error: "quickstart.recovery.json contains malformed JSON" };
  }
}

function removeRecoveryFileIfExists(repoDir: string, boundRoot: DirIdentity, boundData: DirIdentity): void {
  unlinkPinnedDataFiles(repoDir, boundRoot, boundData, ["quickstart.recovery.json"]);
}

function persistRecoveryRecord(
  repoDir: string,
  boundRoot: DirIdentity,
  boundData: DirIdentity,
  payload: {
    pid: number;
    instance_id: string;
    host_id: string;
    os_start_time: string | null;
    started_at: string;
    cwd?: string;
    reason: string;
  },
): void {
  try {
    writeFileAtomicConfined(
      repoDir,
      "data/quickstart.recovery.json",
      `${JSON.stringify({ schema_version: CURRENT_RECORD_SCHEMA_VERSION, ...payload, cwd: payload.cwd ?? canonicalDir(repoDir) }, null, 2)}\n`,
      { mode: 0o600, fsync: true, expectedRootDir: boundRoot, expectedParentDir: boundData },
    );
  } catch {
    // Best-effort recovery metadata persistence alongside durable surviving quickstart.lock
  }
}

function writeDurableSurvivingLock(
  repoDir: string,
  boundRoot: DirIdentity,
  boundData: DirIdentity,
  hostPid: number,
  instanceId: string,
): void {
  try {
    writeFileAtomicConfined(
      repoDir,
      "data/quickstart.lock",
      `surviving:${String(hostPid)}:${instanceId}\n`,
      { mode: 0o600, fsync: true, expectedRootDir: boundRoot, expectedParentDir: boundData },
    );
  } catch {
    // ignore if obstructed
  }
}

const ROOT_RECOVERY_FILENAME = ".quickstart-recovery.json";
const ROOT_OP_FLOCK_FILENAME = ".quickstart.op.flock";
const ROOT_OP_LOCK_FILENAME = ".quickstart.op.lock";

/**
 * R13-05 (A1 #4): Durable root-anchored host recovery identity (`<repoDir>/.quickstart-recovery.json`)
 * bound to `boundRoot` `(dev, ino)` outside `data/` so replacing `data/` with an empty directory
 * cannot orphan a live host or cause `quickstart --stop` to report `quickstart not running`.
 */
function parseRootRecoveryRecord(
  repoDir: string,
  boundRoot: DirIdentity,
): { status: "missing" } | { status: "corrupt"; error: string } | { status: "ok"; record: PidRecord } {
  const readRes = readRegularFileAnchored(repoDir, ROOT_RECOVERY_FILENAME, {
    expectedDir: boundRoot,
    maxBytes: 64 * 1024,
  });
  if (readRes.status === "missing") return { status: "missing" };
  if (readRes.status === "error") {
    return { status: "corrupt", error: `${ROOT_RECOVERY_FILENAME} invalid: ${readRes.error}` };
  }
  try {
    const raw = JSON.parse(readRes.text) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { status: "corrupt", error: `${ROOT_RECOVERY_FILENAME} must be a JSON object` };
    }
    const obj = raw as Partial<PidRecord>;
    if (typeof obj.pid !== "number" || !Number.isSafeInteger(obj.pid) || obj.pid <= 0) {
      return { status: "corrupt", error: `${ROOT_RECOVERY_FILENAME} missing valid pid` };
    }
    const v = validateInstanceRecordFields(raw as Record<string, unknown>, ROOT_RECOVERY_FILENAME);
    if (!v.ok) {
      return { status: "corrupt", error: v.error };
    }
    return {
      status: "ok",
      record: {
        pid: obj.pid,
        ...(v.schemaVersion !== undefined ? { schema_version: v.schemaVersion } : {}),
        ...(v.instanceId !== undefined ? { instance_id: v.instanceId } : {}),
        ...(typeof obj.host_id === "string" ? { host_id: obj.host_id } : {}),
        ...(typeof obj.started_at === "string" ? { started_at: obj.started_at } : {}),
        ...(typeof obj.os_start_time === "string" && obj.os_start_time.length > 0
          ? { os_start_time: obj.os_start_time }
          : {}),
        ...(v.cwd !== undefined ? { cwd: v.cwd } : {}),
      },
    };
  } catch {
    return { status: "corrupt", error: `${ROOT_RECOVERY_FILENAME} contains malformed JSON` };
  }
}

function persistRootRecoveryRecord(
  repoDir: string,
  boundRoot: DirIdentity,
  payload: {
    pid: number;
    instance_id: string;
    host_id: string;
    os_start_time: string | null;
    started_at: string;
    cwd?: string;
    reason?: string;
  },
): { ok: true } | { ok: false; error: string } {
  try {
    const res = writeFileAtomicConfined(
      repoDir,
      ROOT_RECOVERY_FILENAME,
      `${JSON.stringify(
        {
          schema_version: CURRENT_RECORD_SCHEMA_VERSION,
          ...payload,
          cwd: payload.cwd ?? canonicalDir(repoDir),
        },
        null,
        2,
      )}\n`,
      { mode: 0o600, fsync: true, expectedRootDir: boundRoot, expectedParentDir: boundRoot },
    );
    return res.ok ? { ok: true } : { ok: false, error: res.error };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : "root recovery write failed" };
  }
}

function unlinkPinnedRootRecoveryFile(repoDir: string, boundRoot: DirIdentity): void {
  withAnchoredDirHandle(
    repoDir,
    [],
    { expectedRootDir: boundRoot, createMissing: false },
    ({ rel, dirFd }) => {
      const ref = rel(ROOT_RECOVERY_FILENAME);
      try {
        const st = lstatSync(ref, { bigint: true });
        if (st.isSymbolicLink() || !st.isFile()) return;
        unlinkSync(ref);
        try {
          fsyncSync(dirFd);
        } catch {
          // best-effort directory fsync
        }
      } catch {
        // ignore ENOENT or race
      }
    },
  );
}

function removeRootRecoveryFileIfOwned(
  repoDir: string,
  boundRoot: DirIdentity,
  expectedPid: number,
  expectedInstanceId?: string,
): void {
  const current = parseRootRecoveryRecord(repoDir, boundRoot);
  if (current.status !== "ok" || current.record.pid !== expectedPid) return;
  if (expectedInstanceId && current.record.instance_id !== expectedInstanceId) return;
  unlinkPinnedRootRecoveryFile(repoDir, boundRoot);
}

/**
 * R13-05 (A1 #4): Re-verify after `/readyz` succeeds (and BEFORE returning exit 0) that `<repoDir>/data`
 * still resolves to the exact pinned `(dev, ino)` directory AND still contains our owned `quickstart.pid`,
 * `quickstart.meta.json`, and root-anchored `.quickstart-recovery.json`.
 */
function verifyPinnedDataAndStopRecordsAfterReady(
  repoDir: string,
  boundRoot: DirIdentity,
  boundData: DirIdentity,
  expectedPid: number,
  expectedInstanceId: string,
  expectedOsStart: string,
): { ok: true } | { ok: false; error: string } {
  const dataCheck = assertNoSymlinkSubdir(repoDir, ["data"]);
  if (!dataCheck.ok) {
    return { ok: false, error: dataCheck.error };
  }
  const dataStat = statVerifiedDirectory(dataCheck.absPath);
  if (!dataStat.ok) {
    return { ok: false, error: dataStat.error };
  }
  if (dataStat.dev !== boundData.dev || dataStat.ino !== boundData.ino) {
    return { ok: false, error: "data/ directory inode changed during readiness wait" };
  }
  const pidCheck = parsePidRecord(repoDir, boundRoot, boundData);
  if (pidCheck.status !== "ok") {
    return {
      ok: false,
      error: pidCheck.status === "missing" ? "quickstart.pid/meta missing after readiness wait" : pidCheck.error,
    };
  }
  if (
    pidCheck.record.pid !== expectedPid ||
    pidCheck.record.instance_id !== expectedInstanceId ||
    pidCheck.record.os_start_time !== expectedOsStart
  ) {
    return { ok: false, error: "quickstart.pid/meta identity changed during readiness wait" };
  }
  const rootRec = parseRootRecoveryRecord(repoDir, boundRoot);
  if (
    rootRec.status !== "ok" ||
    rootRec.record.pid !== expectedPid ||
    rootRec.record.instance_id !== expectedInstanceId ||
    rootRec.record.os_start_time !== expectedOsStart
  ) {
    return { ok: false, error: "root quickstart recovery record missing or mismatched after readiness wait" };
  }
  return { ok: true };
}

const IN_PROCESS_OP_MUTEX_INODES = new Set<string>();
// R23-01 (A1 #3): canonical-path key set so the same-process mutex can be resolved via `lstat`/`realpath`
// BEFORE any `openSync` on the lock inode (closing a second fd would release the first holder's POSIX locks).
const IN_PROCESS_OP_MUTEX_PATHS = new Set<string>();

export interface PinnedFlockStat {
  dev: bigint;
  ino: bigint;
  ctimeNs: bigint;
  birthtimeNs?: bigint;
}

function readBirthtimeNs(st: { birthtimeNs?: bigint }): bigint | undefined {
  return typeof st.birthtimeNs === "bigint" ? st.birthtimeNs : undefined;
}

/** R19-01 / R22-01: Pin the flock file inode, ctimeNs, and birthtimeNs via open `holdFd` before/after SQLite lock. */
export function assertPinnedFlockFileIdentity(
  holdFd: number,
  flockRef: string,
  stBefore: PinnedFlockStat,
  flockName: string,
): void {
  const stHeld = fstatSync(holdFd, { bigint: true });
  const stPath = lstatSync(flockRef, { bigint: true });
  const heldBirth = readBirthtimeNs(stHeld as { birthtimeNs?: bigint });
  const pathBirth = readBirthtimeNs(stPath as { birthtimeNs?: bigint });
  if (
    stPath.isSymbolicLink() ||
    !stPath.isFile() ||
    stPath.nlink !== 1n ||
    !stHeld.isFile() ||
    stHeld.nlink !== 1n ||
    stHeld.dev !== stPath.dev ||
    stHeld.ino !== stPath.ino ||
    stPath.dev !== stBefore.dev ||
    stPath.ino !== stBefore.ino ||
    stHeld.ctimeNs !== stBefore.ctimeNs ||
    stPath.ctimeNs !== stBefore.ctimeNs ||
    heldBirth !== pathBirth ||
    (stBefore.birthtimeNs !== undefined && (heldBirth !== stBefore.birthtimeNs || pathBirth !== stBefore.birthtimeNs))
  ) {
    throw new Error(`${flockName} inode changed before kernel lock acquisition`);
  }
}

export function sqliteKernelLockDatabasePath(
  holdFd: number,
  flockRef: string,
  platform: string | undefined = (globalThis as { process?: { platform?: string } }).process?.platform,
): string {
  if (platform === "linux") {
    return `/proc/self/fd/${String(holdFd)}`;
  }
  // R22-01 (A1 C1): On darwin, return the real APFS `flockRef` inside `repoDir` (never `/dev/fd/N`,
  // where `statfs` gets EPERM under macOS Seatbelt and SQLite silently falls back to `unix-none`).
  return flockRef;
}

function unlinkPinnedRootFiles(repoDir: string, boundRoot: DirIdentity, names: readonly string[]): void {
  withAnchoredDirHandle(
    repoDir,
    [],
    { expectedRootDir: boundRoot, createMissing: false },
    ({ rel }) => {
      for (const name of names) {
        const ref = rel(name);
        try {
          const st = lstatSync(ref, { bigint: true });
          if (st.isSymbolicLink() || !st.isFile()) continue;
          unlinkSync(ref);
        } catch {
          // ignore ENOENT or race
        }
      }
    },
  );
}

/**
 * Shared dirfd-anchored, `(dev, ino)`-pinned OS exclusive flock mutex helper used for both
 * the authoritative repo-root lifecycle lock (`.quickstart.op.flock`) and the secondary
 * `data/quickstart.op.flock` lock (R8-02 / R12-04 / R14-04).
 */
function acquireAnchoredFlockMutex(
  repoDir: string,
  subSegments: readonly string[],
  opts: {
    expectedRootDir: DirIdentity;
    expectedLeafDir?: DirIdentity;
    createMissing: boolean;
    flockName: string;
    markerName: string;
  },
):
  | { ok: true; boundDir: DirIdentity; release: () => void; markerAnomaly?: string }
  | { ok: false; error: string; busy?: boolean } {
  const anchored = withAnchoredDirHandle(
    repoDir,
    subSegments,
    {
      expectedRootDir: opts.expectedRootDir,
      ...(opts.expectedLeafDir ? { expectedLeafDir: opts.expectedLeafDir } : {}),
      createMissing: opts.createMissing,
      ...(opts.createMissing ? { dirMode: 0o700 } : {}),
    },
    ({
      rel,
      dev,
      ino,
    }):
      | {
          ok: true;
          boundDir: DirIdentity;
          db: DatabaseSync;
          holdFd: number;
          inodeKey: string;
          pathKey: string | null;
          markerWritten: boolean;
          markerAnomaly?: string;
        }
      | { ok: false; error: string; busy?: boolean } => {
      const flockRef = rel(opts.flockName);
      const markerRef = rel(opts.markerName);
      // R17-05 (A1 C4): Authoritative kernel `.flock` acquisition MUST NEVER be blocked by an abnormal
      // or symlinked observational `.op.lock` marker file! Inspect `flockRef` alone before locking.
      if (isSymlinkPath(flockRef)) {
        return { ok: false, error: `symlink not allowed on ${opts.flockName}` };
      }

      // R23-01 (A1 #3): Resolve the SAME-PROCESS mutex BEFORE opening ANY fd on the lock inode.
      // On POSIX/macOS, closing ANY fd on an inode releases ALL fcntl record locks this process holds on
      // that inode (including the first holder's SQLite lock), so a contender that opens a second fd and
      // closes it on the busy path would silently unlock the first holder. Key by canonical path AND
      // (when the file exists) `(dev, ino)` via `lstatSync` only — ZERO `openSync`/`closeSync` on `flockRef`.
      let pathKey: string | null = null;
      try {
        pathKey = `${realpathSync(dirname(flockRef))}/${basename(flockRef)}`;
      } catch {
        pathKey = null;
      }
      let preInodeKey: string | null = null;
      try {
        const preSt = lstatSync(flockRef, { bigint: true });
        if (preSt.isFile()) {
          preInodeKey = `${preSt.dev.toString()}:${preSt.ino.toString()}`;
        }
      } catch {
        // ENOENT (not created yet) or inspect failure: the canonical path key alone guards the mutex.
      }
      if (
        (pathKey !== null && IN_PROCESS_OP_MUTEX_PATHS.has(pathKey)) ||
        (preInodeKey !== null && IN_PROCESS_OP_MUTEX_INODES.has(preInodeKey))
      ) {
        return { ok: false, error: "quickstart lifecycle operation already in progress", busy: true };
      }

      const createFlags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW;
      try {
        const fd = openSync(flockRef, createFlags, 0o600);
        closeSync(fd);
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code !== "EEXIST") {
          return {
            ok: false,
            error: `failed creating ${opts.flockName}: ${err instanceof Error ? err.message : "unknown"}`,
          };
        }
      }

      const getUidFn = (process as unknown as { getuid?: () => number }).getuid;
      const currentUid = typeof getUidFn === "function" ? BigInt(getUidFn()) : null;
      // R18-04: Handle-verified dual flock. `holdFd` (O_RDWR|O_NOFOLLOW) stays open for the ENTIRE critical
      // section (closed only by `release()` or on a failure path below) so the inode we pinned cannot be
      // unlinked/recycled and silently re-created under the same path while SQLite holds its lock by path.
      let stBefore: PinnedFlockStat;
      let holdFd = -1;
      const closeHoldFd = (): void => {
        if (holdFd >= 0) {
          try {
            closeSync(holdFd);
          } catch {
            // ignore
          }
          holdFd = -1;
        }
      };
      try {
        // POSIX O_RDWR is 2 on every supported platform (the local `constants` typing omits it).
        const oRdwr = (fsConstants as unknown as { O_RDWR?: number }).O_RDWR ?? 2;
        holdFd = openSync(flockRef, oRdwr | fsConstants.O_NOFOLLOW | (fsConstants.O_NONBLOCK ?? 0));
        const st = fstatSync(holdFd, { bigint: true });
        if (!st.isFile() || st.nlink !== 1n) {
          closeHoldFd();
          return { ok: false, error: `${opts.flockName} must be a regular single-link file` };
        }
        if (currentUid !== null && st.uid !== currentUid) {
          closeHoldFd();
          return { ok: false, error: `${opts.flockName} is not owned by current user` };
        }
        if ((st.mode & 0o077n) !== 0n) {
          closeHoldFd();
          return { ok: false, error: `${opts.flockName} has group/other permissions` };
        }
        const birthBefore = readBirthtimeNs(st as { birthtimeNs?: bigint });
        stBefore = {
          dev: st.dev,
          ino: st.ino,
          ctimeNs: st.ctimeNs,
          ...(birthBefore !== undefined ? { birthtimeNs: birthBefore } : {}),
        };
      } catch (err) {
        closeHoldFd();
        const code = (err as { code?: string }).code;
        if (code === "ELOOP") {
          return { ok: false, error: `symlink not allowed on ${opts.flockName}` };
        }
        return { ok: false, error: `cannot stat ${opts.flockName}` };
      }

      const inodeKey = `${stBefore.dev.toString()}:${stBefore.ino.toString()}`;
      // R23-01: the pre-open check above already rejects any in-process holder without touching an fd;
      // this post-open re-check is a defensive invariant for the pinned `(dev, ino)` identity.
      if (IN_PROCESS_OP_MUTEX_INODES.has(inodeKey) || (pathKey !== null && IN_PROCESS_OP_MUTEX_PATHS.has(pathKey))) {
        closeHoldFd();
        return { ok: false, error: "quickstart lifecycle operation already in progress", busy: true };
      }
      IN_PROCESS_OP_MUTEX_INODES.add(inodeKey);
      if (pathKey !== null) IN_PROCESS_OP_MUTEX_PATHS.add(pathKey);

      let db: DatabaseSync | null = null;
      try {
        // R19-01: verify `(dev, ino)` via the held `holdFd` BEFORE SQLite touches any path-reopened file.
        assertPinnedFlockFileIdentity(holdFd, flockRef, stBefore, opts.flockName);
        const dbPath = sqliteKernelLockDatabasePath(holdFd, flockRef);
        db = new DatabaseSync(dbPath);
        // Brief busy_timeout ONLY for the page-1 header check in `journal_mode=MEMORY` to avoid
        // multi-process SHARED-lock upgrade livelock under CPU saturation; `BEGIN EXCLUSIVE` stays strictly non-blocking (`0`).
        db.exec("PRAGMA busy_timeout=50; PRAGMA journal_mode=MEMORY; PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;");

        // While holding the SQLite EXCLUSIVE lock, the still-open `holdFd` must be the very same inode that
        // the path currently resolves to (and still a single-link regular file).
        assertPinnedFlockFileIdentity(holdFd, flockRef, stBefore, opts.flockName);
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
        // POSIX record locks are per-process/per-inode: close `holdFd` only AFTER SQLite has dropped its lock.
        closeHoldFd();
        IN_PROCESS_OP_MUTEX_INODES.delete(inodeKey);
        if (pathKey !== null) IN_PROCESS_OP_MUTEX_PATHS.delete(pathKey);
        const msg = err instanceof Error ? err.message : "";
        if (/locked|busy/i.test(msg)) {
          return { ok: false, error: "quickstart lifecycle operation already in progress", busy: true };
        }
        return { ok: false, error: `failed acquiring quickstart OS lock: ${msg || "unknown"}` };
      }

      // Observational marker written strictly inside the pinned handle + kernel-locked critical section.
      // Any symlink or non-regular anomaly on `markerRef` is preserved untouched and reported via `markerAnomaly`
      // without relinquishing the authoritative kernel lock.
      let markerAnomaly: string | undefined;
      let markerWritten = false;
      const token = `${String(process.pid)}:${randomBytes(8).toString("hex")}`;
      if (isSymlinkPath(markerRef)) {
        markerAnomaly = `symlink not allowed on ${opts.markerName}`;
      } else {
        let markerPreOk = true;
        try {
          const mst = lstatSync(markerRef, { bigint: true });
          if (mst.isSymbolicLink()) {
            markerAnomaly = `symlink not allowed on ${opts.markerName}`;
            markerPreOk = false;
          } else if (!mst.isFile() || mst.nlink !== 1n) {
            markerAnomaly = `${opts.markerName} must be a regular single-link file`;
            markerPreOk = false;
          } else {
            unlinkSync(markerRef);
          }
        } catch (err) {
          const code = (err as { code?: string }).code;
          if (code !== "ENOENT") {
            markerAnomaly = `cannot inspect ${opts.markerName}: ${err instanceof Error ? err.message : "unknown"}`;
            markerPreOk = false;
          }
        }
        if (markerPreOk) {
          try {
            const mfd = openSync(
              markerRef,
              fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_NOFOLLOW,
              0o600,
            );
            try {
              writeSync(mfd, `${token}\n`);
              markerWritten = true;
            } finally {
              closeSync(mfd);
            }
          } catch (err) {
            markerAnomaly = `failed writing ${opts.markerName}: ${err instanceof Error ? err.message : "unknown"}`;
          }
        }
      }

      return {
        ok: true,
        boundDir: { dev, ino },
        db,
        holdFd,
        inodeKey,
        pathKey,
        markerWritten,
        ...(markerAnomaly ? { markerAnomaly } : {}),
      };
    },
  );

  if (!anchored.ok) {
    return { ok: false, error: anchored.error };
  }
  if (!anchored.value.ok) {
    return anchored.value;
  }

  const { boundDir, db, holdFd, inodeKey, pathKey, markerWritten, markerAnomaly } = anchored.value;
  let released = false;
  return {
    ok: true,
    boundDir,
    ...(markerAnomaly ? { markerAnomaly } : {}),
    release: () => {
      if (released) return;
      released = true;
      if (markerWritten) {
        if (subSegments.length === 0) {
          unlinkPinnedRootFiles(repoDir, opts.expectedRootDir, [opts.markerName]);
        } else {
          unlinkPinnedDataFiles(repoDir, opts.expectedRootDir, boundDir, [opts.markerName], false);
        }
      }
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
      // R18-04: `holdFd` is closed ONLY here, after SQLite has released its lock.
      try {
        closeSync(holdFd);
      } catch {
        // ignore
      }
      IN_PROCESS_OP_MUTEX_INODES.delete(inodeKey);
      if (pathKey !== null) IN_PROCESS_OP_MUTEX_PATHS.delete(pathKey);
    },
  };
}

/**
 * R14-04 (A1 #4 / A2 #2): Authoritative repo-root lifecycle mutex (`<repoDir>/.quickstart.op.flock`)
 * anchored to `boundRepoRoot` alongside `.quickstart-recovery.json`, completely independent of `data/` health.
 */
function acquireRootOperationMutex(
  repoDir: string,
  expectedRootDir: DirIdentity,
):
  | { ok: true; release: () => void; markerAnomaly?: string }
  | { ok: false; error: string; busy?: boolean } {
  const res = acquireAnchoredFlockMutex(repoDir, [], {
    expectedRootDir,
    createMissing: false,
    flockName: ROOT_OP_FLOCK_FILENAME,
    markerName: ROOT_OP_LOCK_FILENAME,
  });
  return res.ok
    ? { ok: true, release: res.release, ...(res.markerAnomaly ? { markerAnomaly: res.markerAnomaly } : {}) }
    : res;
}

function acquireDataOperationMutex(
  repoDir: string,
  expectedRootDir: DirIdentity,
  expectedDataDir?: DirIdentity,
  createMissing = true,
):
  | { ok: true; boundDataDir: DirIdentity; release: () => void; markerAnomaly?: string }
  | { ok: false; error: string; busy?: boolean } {
  const res = acquireAnchoredFlockMutex(repoDir, ["data"], {
    expectedRootDir,
    ...(expectedDataDir ? { expectedLeafDir: expectedDataDir } : {}),
    createMissing,
    flockName: "quickstart.op.flock",
    markerName: "quickstart.op.lock",
  });
  return res.ok
    ? {
        ok: true,
        boundDataDir: res.boundDir,
        release: res.release,
        ...(res.markerAnomaly ? { markerAnomaly: res.markerAnomaly } : {}),
      }
    : res;
}

/**
 * Authoritative repo-root lifecycle mutex for `--stop` and recovery paths that MUST NOT depend on `data/` health.
 */
function acquireRootOnlyOperationMutex(
  repoDir: string,
  expectedRootDir: DirIdentity,
  allowMarkerAnomaly = false,
):
  | { ok: true; release: () => void; markerAnomalies: string[] }
  | { ok: false; error: string; busy?: boolean } {
  const rootMutex = acquireRootOperationMutex(repoDir, expectedRootDir);
  if (!rootMutex.ok) return rootMutex;
  if (!allowMarkerAnomaly && rootMutex.markerAnomaly) {
    rootMutex.release();
    return { ok: false, error: rootMutex.markerAnomaly };
  }
  const markerAnomalies: string[] = [];
  if (rootMutex.markerAnomaly) markerAnomalies.push(rootMutex.markerAnomaly);
  return {
    ok: true,
    markerAnomalies,
    release: rootMutex.release,
  };
}

/**
 * Acquire BOTH the authoritative repo-root lifecycle mutex AND the pinned `data/quickstart.op.flock` mutex
 * in strict hierarchical order (root -> data on acquire, data -> root on release). Used by start and
 * foreground exit cleanup when `data/` is healthy (R8-02 / R12-04). `--stop` uses `acquireRootOnlyOperationMutex`.
 */
function acquireOperationMutex(
  repoDir: string,
  expectedRootDir: DirIdentity,
  expectedDataDir?: DirIdentity,
  allowMarkerAnomaly = false,
):
  | { ok: true; boundDataDir: DirIdentity; release: () => void; markerAnomalies: string[] }
  | { ok: false; error: string; busy?: boolean } {
  const rootMutex = acquireRootOperationMutex(repoDir, expectedRootDir);
  if (!rootMutex.ok) return rootMutex;
  if (!allowMarkerAnomaly && rootMutex.markerAnomaly) {
    rootMutex.release();
    return { ok: false, error: rootMutex.markerAnomaly };
  }
  const dataMutex = acquireDataOperationMutex(repoDir, expectedRootDir, expectedDataDir, true);
  if (!dataMutex.ok) {
    rootMutex.release();
    return dataMutex;
  }
  if (!allowMarkerAnomaly && dataMutex.markerAnomaly) {
    dataMutex.release();
    rootMutex.release();
    return { ok: false, error: dataMutex.markerAnomaly };
  }
  const markerAnomalies: string[] = [];
  if (rootMutex.markerAnomaly) markerAnomalies.push(rootMutex.markerAnomaly);
  if (dataMutex.markerAnomaly) markerAnomalies.push(dataMutex.markerAnomaly);
  let released = false;
  return {
    ok: true,
    boundDataDir: dataMutex.boundDataDir,
    markerAnomalies,
    release: () => {
      if (released) return;
      released = true;
      dataMutex.release();
      rootMutex.release();
    },
  };
}

/** Merge `.env` (lower precedence) with caller `env` (higher precedence) via strict allowlist so host never receives unrelated credentials (A1-Imp). */
function loadMergedEnv(
  repoDir: string,
  boundRoot: DirIdentity,
  callerEnv: Record<string, string | undefined>,
): Record<string, string | undefined> {
  const envRead = readRegularFileAnchored(repoDir, ".env", { expectedDir: boundRoot, maxBytes: 256 * 1024 });
  const fromFile = envRead.status === "ok" ? parseEnvFile(envRead.text) : {};
  const merged: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(fromFile)) {
    if (isAllowedHostEnvKey(k)) merged[k] = v;
  }
  for (const [k, v] of Object.entries(callerEnv)) {
    if (!isAllowedHostEnvKey(k)) continue;
    if (v !== undefined && v.length > 0) merged[k] = v;
  }
  return merged;
}

const ONBOARDING_WORKROOT_RE = /^cimedic-onb-[A-Za-z0-9._-]+$/;

interface SupervisorJournalHandle {
  writeEntry(pid: number, osStartTime: string, instanceId?: string): void;
  close(): void;
}

/**
 * R7-02 (A1 #4 / A2 #6): Open/create `<canonicalWorkRoot>/supervisor-hosts.jsonl` EXCLUSIVELY and
 * non-blocking (`O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_NONBLOCK`, 0600) BEFORE spawning any
 * detached host, verifying `fstatSync(fd)` is a regular file with `uid === getuid()`, `(mode & 0o077) === 0`,
 * and `nlink === 1` (rejecting pre-existing files, hardlinks, symlinks, and FIFOs before starting the child).
 */
function openConfinedSupervisorJournal(
  callerEnv: Record<string, string | undefined>,
  repoDir: string,
): { ok: true; handle: SupervisorJournalHandle | null } | { ok: false; error: string } {
  const recordPath = callerEnv["CIMEDIC_SUPERVISOR_HOST_RECORD"];
  if (!recordPath || recordPath.trim().length === 0) {
    return { ok: true, handle: null };
  }
  const resolvedRecordPath = resolve(recordPath);
  if (isSymlinkPath(resolvedRecordPath) || isSymlinkPath(dirname(resolvedRecordPath))) {
    return { ok: false, error: "supervisor host journal path or parent is a symlink" };
  }

  let canonicalRepo: string;
  try {
    canonicalRepo = realpathSync(resolve(repoDir));
  } catch {
    return { ok: false, error: "cannot resolve canonical repository path for supervisor host journal" };
  }
  const canonicalWorkRoot = dirname(canonicalRepo);
  if (!ONBOARDING_WORKROOT_RE.test(basename(canonicalWorkRoot))) {
    return { ok: false, error: "supervisor host journal workRoot does not match private cimedic-onb-* directory" };
  }

  const getUidFn = (process as unknown as { getuid?: () => number }).getuid;
  const currentUid = typeof getUidFn === "function" ? BigInt(getUidFn()) : null;
  try {
    const workRootStat = lstatSync(canonicalWorkRoot, { bigint: true });
    if (workRootStat.isSymbolicLink() || !workRootStat.isDirectory()) {
      return { ok: false, error: "supervisor host journal workRoot is not a regular directory" };
    }
    if ((workRootStat.mode & 0o777n) !== 0o700n) {
      return { ok: false, error: "supervisor host journal workRoot must have mode 0700" };
    }
    if (currentUid !== null && workRootStat.uid !== currentUid) {
      return { ok: false, error: "supervisor host journal workRoot is not owned by current user" };
    }
  } catch {
    return { ok: false, error: "cannot stat supervisor host journal workRoot" };
  }

  let recordParentReal: string;
  try {
    recordParentReal = realpathSync(dirname(resolvedRecordPath));
  } catch {
    return { ok: false, error: "cannot resolve supervisor host journal parent directory" };
  }
  if (recordParentReal !== canonicalWorkRoot || basename(resolvedRecordPath) !== "supervisor-hosts.jsonl") {
    return { ok: false, error: "supervisor host journal path escapes confined workRoot/supervisor-hosts.jsonl" };
  }

  const confinedTarget = join(canonicalWorkRoot, "supervisor-hosts.jsonl");
  if (isSymlinkPath(confinedTarget)) {
    return { ok: false, error: "supervisor host journal target is a symlink" };
  }

  const openFlags =
    fsConstants.O_WRONLY |
    fsConstants.O_CREAT |
    fsConstants.O_EXCL |
    fsConstants.O_NOFOLLOW |
    (fsConstants.O_NONBLOCK ?? 0);

  let fd: number;
  try {
    fd = openSync(confinedTarget, openFlags, 0o600);
  } catch (err) {
    return {
      ok: false,
      error: `refusing supervisor host journal (${confinedTarget}): ${err instanceof Error ? err.message : "exclusive open failed"}`,
    };
  }

  try {
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile()) {
      throw new Error("supervisor host journal is not a regular file");
    }
    if (st.nlink !== 1n) {
      throw new Error(`supervisor host journal has unexpected link count nlink=${st.nlink.toString()}`);
    }
    if (currentUid !== null && st.uid !== currentUid) {
      throw new Error("supervisor host journal is not owned by current user");
    }
    if ((st.mode & 0o077n) !== 0n) {
      throw new Error("supervisor host journal has group/other permissions");
    }
  } catch (err) {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
    try {
      unlinkSync(confinedTarget);
    } catch {
      // ignore
    }
    return {
      ok: false,
      error: err instanceof Error ? err.message : "supervisor host journal verification failed",
    };
  }

  let closed = false;
  return {
    ok: true,
    handle: {
      writeEntry: (pid: number, osStartTime: string, instanceId?: string) => {
        if (closed) return;
        writeSync(
          fd,
          `${JSON.stringify({
            pid,
            os_start_time: osStartTime,
            cwd: canonicalRepo,
            ...(instanceId ? { instance_id: instanceId } : {}),
          })}\n`,
        );
        fsyncSync(fd);
      },
      close: () => {
        if (closed) return;
        closed = true;
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      },
    },
  };
}

/** Run `quickstart`, `quickstart --detach`, or `quickstart --stop` (C8-QS-01). */
export async function runQuickstart(opts: QuickstartOptions): Promise<QuickstartResult> {
  const rootCheck = statVerifiedDirectory(opts.repoDir);
  if (!rootCheck.ok) {
    return { exitCode: 1, stdout: "", stderr: `${rootCheck.error}\n` };
  }
  const boundRepoRoot: DirIdentity = { dev: rootCheck.dev, ino: rootCheck.ino };
  const killPid = opts.killPid ?? defaultKillPid;
  const isPidAlive = opts.isPidAlive ?? defaultIsPidAlive;
  const readIdentity = opts.readProcessIdentity ?? defaultReadProcessIdentity;
  const verifyPidIdentity =
    opts.verifyPidIdentity ?? ((p: number, meta: PidRecord) => defaultVerifyPidIdentity(p, meta, readIdentity, opts.repoDir));
  const verifyListenerPid = opts.verifyListenerPid ?? defaultVerifyListenerPid;
  const stopTimeoutMs = opts.stopTimeoutMs ?? STOP_TIMEOUT_MS;
  const readyTimeoutMs = opts.readyTimeoutMs ?? READY_TIMEOUT_MS;

  if (opts.args.includes("--stop")) {
    // R14-04 + R15-02 (A1 C2 / A2 #2): Acquire the shared repo-root lifecycle mutex FIRST.
    // - If a REAL concurrent quickstart operation holds the mutex (`busy: true`), fail closed immediately.
    // - If a root lock/recovery file (`.quickstart.op.lock`, `.quickstart.op.flock`, `.quickstart-recovery.json`)
    //   OR `data/` is a symlink/corrupted, NEVER exit early: record the corruption, preserve offending paths
    //   untouched, still serialize via healthy `data/quickstart.op.flock` when root mutex is corrupted, inspect
    //   all readable candidates, arbitrate conflicting per-PID records against live OS identity, stop uniquely
    //   verified live hosts, and return exitCode 1!
    //
    // R19-01: `--stop` holds ONLY the authoritative repo-root `.quickstart.op.flock` mutex (independent of
    // `data/` health) so root recovery + verified OS identity can still stop a live host when `data/` is corrupt.
    const opMutex = acquireRootOnlyOperationMutex(opts.repoDir, boundRepoRoot, true);
    if (!opMutex.ok) {
      if (opMutex.busy) {
        return { exitCode: 1, stdout: "", stderr: `${opMutex.error}\n` };
      }
      return {
        exitCode: 1,
        stdout: "",
        stderr: `${[
          `${opMutex.error} (corrupted path preserved)`,
          "cannot acquire authoritative repo-root quickstart kernel flock mutex; refusing unguarded stop signals (files preserved)",
        ].join("\n")}\n`,
      };
    }
    const corruptErrors: string[] = [];
    for (const anomaly of opMutex.markerAnomalies) {
      corruptErrors.push(`${anomaly} (corrupted path preserved)`);
    }
    try {
      let boundDataDir: DirIdentity | null = null;
      const symlinkedDataFiles = new Set<string>();

      const dataStatInRoot = withAnchoredDirHandle(
        opts.repoDir,
        [],
        { expectedRootDir: boundRepoRoot, createMissing: false },
        ({ rel }):
          | { kind: "missing" }
          | { kind: "symlink" }
          | { kind: "not_dir" }
          | { kind: "dir" }
          | { kind: "error"; error: string } => {
          try {
            const st = lstatSync(rel("data"), { bigint: true });
            if (st.isSymbolicLink()) return { kind: "symlink" };
            if (!st.isDirectory()) return { kind: "not_dir" };
            return { kind: "dir" };
          } catch (err) {
            const code = (err as { code?: string }).code;
            if (code === "ENOENT") return { kind: "missing" };
            return { kind: "error", error: err instanceof Error ? err.message : "cannot stat data/" };
          }
        },
      );

      if (!dataStatInRoot.ok) {
        corruptErrors.push(`cannot inspect data/: ${dataStatInRoot.error} (corrupted path preserved)`);
      } else if (dataStatInRoot.value.kind === "symlink") {
        corruptErrors.push("symlink not allowed: data (corrupted path preserved)");
      } else if (dataStatInRoot.value.kind === "not_dir") {
        corruptErrors.push("data/ is not a directory (corrupted path preserved)");
      } else if (dataStatInRoot.value.kind === "error") {
        corruptErrors.push(`cannot inspect data/: ${dataStatInRoot.value.error} (corrupted path preserved)`);
      } else if (dataStatInRoot.value.kind === "dir") {
        // R16-03 (A2 #4): Anchor `data/` directory identity FIRST and check each quickstart file
        // individually so a single symlinked sibling file NEVER discards healthy `quickstart.pid` +
        // `quickstart.meta.json` or `quickstart.recovery.json`.
        const preCheck = withAnchoredDirHandle(
          opts.repoDir,
          ["data"],
          { expectedRootDir: boundRepoRoot, createMissing: false },
          ({ rel, dev, ino }) => {
            const names = [
              "quickstart.pid",
              "quickstart.meta.json",
              "quickstart.recovery.json",
              "quickstart.lock",
              "quickstart.op.lock",
              "quickstart.op.flock",
            ];
            const symlinked: string[] = [];
            for (const name of names) {
              if (isSymlinkPath(rel(name))) {
                symlinked.push(name);
              }
            }
            return { identity: { dev, ino }, symlinked };
          },
        );
        if (!preCheck.ok) {
          corruptErrors.push(`data/ unreadable or invalid: ${preCheck.error} (corrupted path preserved)`);
        } else {
          boundDataDir = preCheck.value.identity;
          for (const name of preCheck.value.symlinked) {
            symlinkedDataFiles.add(name);
            corruptErrors.push(`symlink not allowed in data/${name} (corrupted path preserved)`);
          }
        }
      }

      // R19-01: unreadable/corrupt `data/` is reported but MUST NOT block root-recovery host stop.
      if (boundDataDir === null) {
        corruptErrors.push("cannot read data/ metadata (corrupted path preserved)");
      }

      // R7-01 (A1 #1 / A2 #1): NEVER move or remove durable `data/quickstart.lock` (surviving host record)
      // while taking over! Keep it intact on disk until ALL recorded hosts are confirmed exited.
      let lockInfo: LockInfo | null = null;
      let surviving: { pid: number; instanceId: string } | null = null;
      let preserveLegacyLockFile = false;
      let pidOnly: ReturnType<typeof parsePidFileOnly> = { status: "missing" };
      let metaOnly: ReturnType<typeof parseMetaFileOnly> = { status: "missing" };
      let recovery: ReturnType<typeof parseRecoveryRecord> = { status: "missing" };

      if (boundDataDir !== null) {
        if (symlinkedDataFiles.has("quickstart.lock")) {
          preserveLegacyLockFile = true;
        } else {
          const lockInfoRes = parseLockInfo(opts.repoDir, boundRepoRoot, boundDataDir);
          if (lockInfoRes.status === "error") {
            preserveLegacyLockFile = true;
            corruptErrors.push(`quickstart.lock invalid: ${lockInfoRes.error} (files preserved)`);
          } else {
            lockInfo = lockInfoRes.info;
            if (lockInfo?.kind === "normal" && isPidAlive(lockInfo.pid)) {
              // R16-03 + R17-05 (A1 C3, C4 / A2 Imp #1): `--stop` holds an authoritative kernel flock
              // lifecycle mutex (`.quickstart.op.flock` or fallback `data/quickstart.op.flock`), so an
              // unverified live PID in legacy `data/quickstart.lock` lacks OS process-identity proof
              // (may be a reused PID). Record it as an anomaly, preserve `quickstart.lock` byte-for-byte
              // untouched (even if another host later fails to stop!), and continue stopping verified hosts.
              preserveLegacyLockFile = true;
              corruptErrors.push(
                `legacy quickstart.lock (pid ${String(lockInfo.pid)}) lacks verifiable process identity (preserved; authoritative lifecycle mutex held)`,
              );
            }
            surviving = lockInfo?.kind === "surviving" ? { pid: lockInfo.pid, instanceId: lockInfo.instanceId } : null;
          }
        }
        if (!symlinkedDataFiles.has("quickstart.pid")) {
          pidOnly = parsePidFileOnly(opts.repoDir, boundRepoRoot, boundDataDir);
        }
        if (!symlinkedDataFiles.has("quickstart.meta.json")) {
          metaOnly = parseMetaFileOnly(opts.repoDir, boundRepoRoot, boundDataDir);
        }
        if (!symlinkedDataFiles.has("quickstart.recovery.json")) {
          recovery = parseRecoveryRecord(opts.repoDir, boundRepoRoot, boundDataDir);
        }
      }

      let rootRecovery: ReturnType<typeof parseRootRecoveryRecord> = { status: "missing" };
      const rootRecSymCheck = withAnchoredDirHandle(
        opts.repoDir,
        [],
        { expectedRootDir: boundRepoRoot, createMissing: false },
        ({ rel }) => isSymlinkPath(rel(ROOT_RECOVERY_FILENAME)),
      );
      if (!rootRecSymCheck.ok) {
        corruptErrors.push(`cannot inspect ${ROOT_RECOVERY_FILENAME}: ${rootRecSymCheck.error} (corrupted path preserved)`);
      } else if (rootRecSymCheck.value) {
        corruptErrors.push(`symlink not allowed on ${ROOT_RECOVERY_FILENAME} (corrupted path preserved)`);
      } else {
        rootRecovery = parseRootRecoveryRecord(opts.repoDir, boundRepoRoot);
      }

      if (pidOnly.status === "corrupt") {
        corruptErrors.push(`corrupted quickstart pid metadata: ${pidOnly.error} (files preserved)`);
      }
      if (metaOnly.status === "corrupt") {
        corruptErrors.push(`corrupted quickstart meta metadata: ${metaOnly.error} (files preserved)`);
      }
      if (recovery.status === "corrupt") {
        corruptErrors.push(`corrupted quickstart recovery metadata: ${recovery.error} (files preserved)`);
      }
      if (rootRecovery.status === "corrupt") {
        corruptErrors.push(`corrupted root quickstart recovery metadata: ${rootRecovery.error} (files preserved)`);
      }

      const candidates = new Map<number, PidRecord>();
      const rawCandidatesByPid = new Map<number, PidRecord[]>();
      const conflictingPids = new Set<number>();
      const addRawCandidate = (rec: PidRecord): void => {
        const list = rawCandidatesByPid.get(rec.pid);
        if (list) {
          list.push({ ...rec });
        } else {
          rawCandidatesByPid.set(rec.pid, [{ ...rec }]);
        }
      };
      const mergeCandidate = (rec: PidRecord): void => {
        const existing = candidates.get(rec.pid);
        if (!existing) {
          candidates.set(rec.pid, { ...rec });
          return;
        }
        if (existing.os_start_time && rec.os_start_time && existing.os_start_time !== rec.os_start_time) {
          conflictingPids.add(rec.pid);
          corruptErrors.push(
            `conflicting os_start_time records for pid ${String(rec.pid)} (files preserved)`,
          );
          return;
        }
        if (existing.instance_id && rec.instance_id && existing.instance_id !== rec.instance_id) {
          conflictingPids.add(rec.pid);
          corruptErrors.push(
            `conflicting instance_id records for pid ${String(rec.pid)} (files preserved)`,
          );
          return;
        }
        candidates.set(rec.pid, {
          pid: rec.pid,
          ...(existing.schema_version ?? rec.schema_version !== undefined
            ? { schema_version: existing.schema_version ?? rec.schema_version }
            : {}),
          ...(existing.instance_id ?? rec.instance_id ? { instance_id: existing.instance_id ?? rec.instance_id } : {}),
          ...(existing.host_id ?? rec.host_id ? { host_id: existing.host_id ?? rec.host_id } : {}),
          ...(existing.started_at ?? rec.started_at ? { started_at: existing.started_at ?? rec.started_at } : {}),
          ...(existing.os_start_time ?? rec.os_start_time
            ? { os_start_time: existing.os_start_time ?? rec.os_start_time }
            : {}),
          ...(existing.cwd ?? rec.cwd ? { cwd: existing.cwd ?? rec.cwd } : {}),
        });
      };

      if (pidOnly.status === "ok") {
        addRawCandidate(pidOnly.record);
        mergeCandidate(pidOnly.record);
      }
      if (metaOnly.status === "ok") {
        const metaPid = metaOnly.record.pid ?? (pidOnly.status === "ok" ? pidOnly.record.pid : undefined);
        if (metaPid !== undefined) {
          const metaRec: PidRecord = { ...metaOnly.record, pid: metaPid };
          addRawCandidate(metaRec);
          if (
            pidOnly.status === "ok" &&
            pidOnly.record.pid === metaPid &&
            (!pidOnly.record.os_start_time ||
              !metaRec.os_start_time ||
              pidOnly.record.os_start_time === metaRec.os_start_time) &&
            (!pidOnly.record.instance_id ||
              !metaRec.instance_id ||
              pidOnly.record.instance_id === metaRec.instance_id)
          ) {
            addRawCandidate({
              pid: metaPid,
              ...(pidOnly.record.schema_version ?? metaRec.schema_version !== undefined
                ? { schema_version: pidOnly.record.schema_version ?? metaRec.schema_version }
                : {}),
              ...(pidOnly.record.instance_id ?? metaRec.instance_id
                ? { instance_id: pidOnly.record.instance_id ?? metaRec.instance_id }
                : {}),
              ...(pidOnly.record.host_id ?? metaRec.host_id
                ? { host_id: pidOnly.record.host_id ?? metaRec.host_id }
                : {}),
              ...(pidOnly.record.started_at ?? metaRec.started_at
                ? { started_at: pidOnly.record.started_at ?? metaRec.started_at }
                : {}),
              ...(pidOnly.record.os_start_time ?? metaRec.os_start_time
                ? { os_start_time: pidOnly.record.os_start_time ?? metaRec.os_start_time }
                : {}),
              ...(pidOnly.record.cwd ?? metaRec.cwd ? { cwd: pidOnly.record.cwd ?? metaRec.cwd } : {}),
            });
          }
          mergeCandidate(metaRec);
        } else {
          corruptErrors.push("quickstart.meta.json exists without pid and without quickstart.pid (files preserved)");
        }
      }
      if (recovery.status === "ok") {
        addRawCandidate(recovery.record);
        mergeCandidate(recovery.record);
      }
      if (rootRecovery.status === "ok") {
        addRawCandidate(rootRecovery.record);
        mergeCandidate(rootRecovery.record);
      }

      const verifiableSurviving =
        surviving !== null
          ? Boolean(
              candidates.get(surviving.pid)?.os_start_time ||
                (rawCandidatesByPid.get(surviving.pid)?.some((c) => Boolean(c.os_start_time)) ?? false),
            )
          : true;
      if (surviving !== null) {
        mergeCandidate({
          pid: surviving.pid,
          ...(surviving.instanceId ? { instance_id: surviving.instanceId } : {}),
        });
      }

      if (candidates.size === 0 && corruptErrors.length === 0 && surviving === null) {
        if (boundDataDir !== null && lockInfo?.kind === "normal") {
          unlinkPinnedDataFiles(opts.repoDir, boundRepoRoot, boundDataDir, ["quickstart.lock"]);
        }
        return { exitCode: 0, stdout: "quickstart not running\n", stderr: "" };
      }

      const stopErrors: string[] = [];
      const stoppedPids: number[] = [];
      const alreadyDeadPids: number[] = [];
      let unresolvedHost: PidRecord | null = null;

      for (const rec of candidates.values()) {
        if (!isPidAlive(rec.pid)) {
          // NEVER send a signal to an already-dead PID (prevents signaling a concurrently recycled PID).
          alreadyDeadPids.push(rec.pid);
          continue;
        }
        let targetRec: PidRecord = rec;
        if (conflictingPids.has(rec.pid)) {
          // R15-02 (A2 #2): When multiple metadata files for the same PID conflict, test each concrete
          // candidate individually against live OS identity (`os_start_time`, `cwd`, `instance_id`).
          // Signal ONLY when all verified candidates agree on a UNIQUE consistent OS identity;
          // keep all conflicting files preserved and exitCode 1 regardless!
          const perPidCands = (rawCandidatesByPid.get(rec.pid) ?? []).filter(
            (c) => typeof c.os_start_time === "string" && c.os_start_time.trim().length > 0,
          );
          const matched: PidRecord[] = [];
          for (const cand of perPidCands) {
            if (verifyPidIdentity(rec.pid, cand)) {
              matched.push(cand);
            }
          }
          if (matched.length === 0) {
            unresolvedHost ??= rec;
            stopErrors.push(
              `refusing to stop conflicting pid ${String(rec.pid)}: no candidate matches live process identity (files preserved)`,
            );
            continue;
          }
          const distinctStarts = new Set(matched.map((m) => m.os_start_time ?? ""));
          const distinctInstances = new Set(
            matched.map((m) => m.instance_id).filter((id): id is string => typeof id === "string" && id.trim().length > 0),
          );
          const distinctCwds = new Set(
            matched.map((m) => m.cwd).filter((c): c is string => typeof c === "string" && c.trim().length > 0),
          );
          if (distinctStarts.size !== 1 || distinctInstances.size > 1 || distinctCwds.size > 1) {
            unresolvedHost ??= rec;
            stopErrors.push(
              `refusing to stop conflicting pid ${String(rec.pid)}: ambiguous verified process identities (files preserved)`,
            );
            continue;
          }
          const resolved: PidRecord = { pid: rec.pid };
          for (const m of matched) {
            if (resolved.schema_version === undefined && m.schema_version !== undefined) {
              resolved.schema_version = m.schema_version;
            }
            if (!resolved.instance_id && m.instance_id) resolved.instance_id = m.instance_id;
            if (!resolved.host_id && m.host_id) resolved.host_id = m.host_id;
            if (!resolved.started_at && m.started_at) resolved.started_at = m.started_at;
            if (!resolved.os_start_time && m.os_start_time) resolved.os_start_time = m.os_start_time;
            if (!resolved.cwd && m.cwd) resolved.cwd = m.cwd;
          }
          targetRec = resolved;
        } else if (!verifyPidIdentity(targetRec.pid, targetRec)) {
          unresolvedHost ??= targetRec;
          stopErrors.push(
            `refusing to stop pid ${String(targetRec.pid)}: process identity (os_start_time/cwd/instance) does not match quickstart host (pidfile preserved)`,
          );
          continue;
        }
        if (!isPidAlive(targetRec.pid)) {
          alreadyDeadPids.push(targetRec.pid);
          continue;
        }
        if (!verifyPidIdentity(targetRec.pid, targetRec)) {
          unresolvedHost ??= targetRec;
          stopErrors.push(
            `refusing to stop pid ${String(targetRec.pid)}: process identity changed before signaling (pidfile preserved)`,
          );
          continue;
        }
        try {
          killPid(targetRec.pid, "SIGTERM");
        } catch (err) {
          const msg = err instanceof Error ? err.message : "signal failed";
          unresolvedHost ??= targetRec;
          stopErrors.push(`failed to signal quickstart host pid ${String(targetRec.pid)}: ${msg} (pidfile preserved)`);
          continue;
        }
        const termWaitMs = Math.max(1, Math.floor(stopTimeoutMs / 2));
        const killWaitMs = Math.max(1, stopTimeoutMs - termWaitMs);
        let exited = await waitForPidExit(targetRec.pid, isPidAlive, termWaitMs);
        if (!exited) {
          if (!isPidAlive(targetRec.pid)) {
            exited = true;
          } else if (!verifyPidIdentity(targetRec.pid, targetRec)) {
            unresolvedHost ??= targetRec;
            stopErrors.push(
              `refusing to force-kill pid ${String(targetRec.pid)} (SIGKILL): process identity changed before escalation (pidfile preserved)`,
            );
            continue;
          } else {
            try {
              killPid(targetRec.pid, "SIGKILL");
            } catch (err) {
              const msg = err instanceof Error ? err.message : "SIGKILL failed";
              unresolvedHost ??= targetRec;
              stopErrors.push(
                `failed to force-kill quickstart host pid ${String(targetRec.pid)} (SIGKILL): ${msg} (pidfile preserved)`,
              );
              continue;
            }
            exited = await waitForPidExit(targetRec.pid, isPidAlive, killWaitMs);
          }
        }
        if (!exited) {
          unresolvedHost ??= targetRec;
          stopErrors.push(`quickstart host pid ${String(targetRec.pid)} did not exit within timeout (pidfile preserved)`);
        } else {
          stoppedPids.push(targetRec.pid);
        }
      }

      if (surviving !== null && !verifiableSurviving) {
        stopErrors.push(
          `surviving quickstart lock (pid ${String(surviving.pid)}) lacks verifiable pid/meta/recovery metadata (lock retained)`,
        );
      }

      if (corruptErrors.length > 0 || stopErrors.length > 0 || unresolvedHost !== null) {
        if (boundDataDir !== null && !preserveLegacyLockFile) {
          if (unresolvedHost !== null) {
            writeDurableSurvivingLock(
              opts.repoDir,
              boundRepoRoot,
              boundDataDir,
              unresolvedHost.pid,
              unresolvedHost.instance_id ?? surviving?.instanceId ?? "unknown",
            );
          } else if (surviving !== null) {
            writeDurableSurvivingLock(opts.repoDir, boundRepoRoot, boundDataDir, surviving.pid, surviving.instanceId);
          }
        }
        if (
          stopErrors.length === 0 &&
          unresolvedHost === null &&
          rootRecovery.status === "ok" &&
          !conflictingPids.has(rootRecovery.record.pid) &&
          (stoppedPids.includes(rootRecovery.record.pid) || alreadyDeadPids.includes(rootRecovery.record.pid))
        ) {
          removeRootRecoveryFileIfOwned(
            opts.repoDir,
            boundRepoRoot,
            rootRecovery.record.pid,
            rootRecovery.record.instance_id,
          );
        }
        return {
          exitCode: 1,
          stdout:
            stoppedPids.length > 0
              ? `stopped quickstart host (pid ${stoppedPids.map(String).join(", ")})\n`
              : "",
          stderr: `${[...corruptErrors, ...stopErrors].join("\n")}\n`,
        };
      }

      // All recorded instances confirmed exited & zero corrupt/unverified errors -> safe to remove state & durable surviving lock.
      if (boundDataDir !== null) {
        unlinkPinnedDataFiles(opts.repoDir, boundRepoRoot, boundDataDir, [
          "quickstart.pid",
          "quickstart.meta.json",
          "quickstart.recovery.json",
          "quickstart.lock",
        ]);
      }
      unlinkPinnedRootRecoveryFile(opts.repoDir, boundRepoRoot);
      if (stoppedPids.length > 0) {
        return {
          exitCode: 0,
          stdout: `stopped quickstart host (pid ${stoppedPids.map(String).join(", ")})\n`,
          stderr: "",
        };
      }
      return {
        exitCode: 0,
        stdout: `quickstart host already stopped (cleaned stale pid ${alreadyDeadPids.map(String).join(", ")})\n`,
        stderr: "",
      };
    } finally {
      opMutex.release();
    }
  }

  // Non-`--stop` start path: fail closed BEFORE loading env or spawning if `.quickstart-recovery.json`
  // or `data/` or its quickstart files are symlinks/invalid.
  const startRootRecSymCheck = withAnchoredDirHandle(
    opts.repoDir,
    [],
    { expectedRootDir: boundRepoRoot, createMissing: false },
    ({ rel }) => isSymlinkPath(rel(ROOT_RECOVERY_FILENAME)),
  );
  if (!startRootRecSymCheck.ok) {
    return { exitCode: 1, stdout: "", stderr: `${startRootRecSymCheck.error}\n` };
  }
  if (startRootRecSymCheck.value) {
    return { exitCode: 1, stdout: "", stderr: `symlink not allowed on ${ROOT_RECOVERY_FILENAME}\n` };
  }
  const dataCheck = assertNoSymlinkSubdir(opts.repoDir, ["data"]);
  if (!dataCheck.ok) {
    return { exitCode: 1, stdout: "", stderr: `${dataCheck.error}\n` };
  }
  let initialDataDir: DirIdentity | undefined;
  if (existsSync(dataCheck.absPath)) {
    const preCheck = withAnchoredDirHandle(
      opts.repoDir,
      ["data"],
      { expectedRootDir: boundRepoRoot, createMissing: false },
      ({ rel, dev, ino }) => {
        const names = [
          "quickstart.pid",
          "quickstart.meta.json",
          "quickstart.recovery.json",
          "quickstart.lock",
          "quickstart.op.lock",
          "quickstart.op.flock",
        ];
        for (const name of names) {
          if (isSymlinkPath(rel(name))) {
            return { ok: false as const, error: "symlink not allowed in data/ quickstart files" };
          }
        }
        return { ok: true as const, identity: { dev, ino } };
      },
    );
    if (!preCheck.ok) {
      return { exitCode: 1, stdout: "", stderr: `${preCheck.error}\n` };
    }
    if (!preCheck.value.ok) {
      return { exitCode: 1, stdout: "", stderr: `${preCheck.value.error}\n` };
    }
    initialDataDir = preCheck.value.identity;
  }

  const merged = loadMergedEnv(opts.repoDir, boundRepoRoot, opts.env);
  const validated = await opts.validateEnv(merged);
  if (!validated.ok) {
    const knownSecrets = SECRET_ENV_KEYS.flatMap((key) => {
      const value = merged[key];
      return typeof value === "string" && value.length > 0 ? [value] : [];
    });
    const safeError = redact(validated.error, knownSecrets).text;
    return {
      exitCode: 78,
      stdout: "",
      stderr: `${safeError}; configure .env (see .env.example)\n`,
    };
  }

  const opMutex = acquireOperationMutex(opts.repoDir, boundRepoRoot, initialDataDir);
  if (!opMutex.ok) {
    return { exitCode: 1, stdout: "", stderr: `${opMutex.error}\n` };
  }
  const boundDataDir = opMutex.boundDataDir;
  let lockReleased = false;
  const releaseLockOnce = (): void => {
    if (!lockReleased) {
      lockReleased = true;
      opMutex.release();
    }
  };

  try {
    const existingLockRes = parseLockInfo(opts.repoDir, boundRepoRoot, boundDataDir);
    if (existingLockRes.status === "error") {
      return { exitCode: 1, stdout: "", stderr: `quickstart.lock invalid: ${existingLockRes.error}\n` };
    }
    const existingLock = existingLockRes.info;
    if (existingLock?.kind === "surviving" && isPidAlive(existingLock.pid)) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `unresolved surviving quickstart host (pid ${String(existingLock.pid)}) from previous failed start; run quickstart --stop first\n`,
      };
    }
    if (existingLock?.kind === "normal" && isPidAlive(existingLock.pid)) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: "quickstart lifecycle operation already in progress\n",
      };
    }
    if (existingLock !== null && !isPidAlive(existingLock.pid)) {
      unlinkPinnedDataFiles(opts.repoDir, boundRepoRoot, boundDataDir, ["quickstart.lock"]);
    }
    const existingRecovery = parseRecoveryRecord(opts.repoDir, boundRepoRoot, boundDataDir);
    if (existingRecovery.status === "corrupt") {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `corrupted quickstart recovery metadata: ${existingRecovery.error} (refusing to start)\n`,
      };
    }
    if (existingRecovery.status === "ok") {
      if (isPidAlive(existingRecovery.record.pid)) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `unresolved surviving quickstart host (pid ${String(existingRecovery.record.pid)}); run quickstart --stop first\n`,
        };
      }
      removeRecoveryFileIfExists(opts.repoDir, boundRepoRoot, boundDataDir);
    }

    const existingRootRecovery = parseRootRecoveryRecord(opts.repoDir, boundRepoRoot);
    if (existingRootRecovery.status === "corrupt") {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `corrupted root quickstart recovery metadata: ${existingRootRecovery.error} (refusing to start)\n`,
      };
    }
    if (existingRootRecovery.status === "ok") {
      if (isPidAlive(existingRootRecovery.record.pid)) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `unresolved surviving quickstart host (pid ${String(existingRootRecovery.record.pid)}); run quickstart --stop first\n`,
        };
      }
      unlinkPinnedRootRecoveryFile(opts.repoDir, boundRepoRoot);
    }

    const existing = parsePidRecord(opts.repoDir, boundRepoRoot, boundDataDir);
    if (existing.status === "corrupt") {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `corrupted quickstart pid metadata: ${existing.error} (refusing to start)\n`,
      };
    }
    if (existing.status === "ok" && isPidAlive(existing.record.pid)) {
      return {
        exitCode: 1,
        stdout: "",
        stderr: `quickstart host already running (pid ${String(existing.record.pid)}); run \`npm run quickstart -- --stop\` first\n`,
      };
    }

    const detach = opts.args.includes("--detach");
    // Probe whether ANY listener (including HTTP 503 pre-ready listener) is already serving on apiUrl BEFORE spawning.
    if (detach && !opts.pollReady) {
      const alreadyListening = await probeAnyHttpListener(validated.apiUrl, Math.min(500, readyTimeoutMs));
      if (alreadyListening) {
        return {
          exitCode: 1,
          stdout: "",
          stderr: `apiUrl ${validated.apiUrl} already has an active listener before quickstart spawn; refusing to start duplicate host\n`,
        };
      }
    }

    // Always mint a fresh per-launch instance_id independent of caller's CIMEDIC_HOST_ID.
    const instanceId = `qs-${randomBytes(8).toString("hex")}`;
    const hostId = merged["CIMEDIC_HOST_ID"] && merged["CIMEDIC_HOST_ID"].length > 0
      ? merged["CIMEDIC_HOST_ID"]
      : instanceId;
    const childEnv: Record<string, string | undefined> = { ...merged, CIMEDIC_HOST_ID: hostId };

    // R7-02 (A1 #4 / A2 #6): Open/create exclusive non-blocking supervisor journal FD (nlink===1) BEFORE spawning host!
    const journalOpen = openConfinedSupervisorJournal(opts.env, opts.repoDir);
    if (!journalOpen.ok) {
      return { exitCode: 1, stdout: "", stderr: `${journalOpen.error}\n` };
    }
    const journalHandle = journalOpen.handle;

    try {
      if (!detach && !opts.spawnHost) {
      // R8-01 (A1 #7): Foreground mode ALSO uses the two-phase `GO <instanceId>` gate, durably fsyncing
      // host identity metadata BEFORE releasing GO, while preserving terminal SIGTERM/SIGINT forwarding!
      const fgCode = await new Promise<number>((resolveExit) => {
        const child = spawn(
          process.argv[0] ?? "node",
          ["--experimental-strip-types", GATE_SCRIPT_PATH, "--instance-id", instanceId, "--", "src/main.ts"],
          {
            cwd: opts.repoDir,
            env: childEnv,
            detached: false,
            stdio: ["pipe", "inherit", "inherit"],
          },
        );
        let exited = false;
        let released = false;
        const waiters: Array<() => void> = [];
        const markExited = (): void => {
          if (exited) return;
          exited = true;
          for (const w of waiters.splice(0, waiters.length)) w();
        };
        child.on("exit", markExited);
        const fgHandle: SpawnedHostHandle = {
          pid: child.pid ?? 0,
          releaseStart: () => {
            if (released) return;
            released = true;
            try {
              child.stdin?.write(`GO ${instanceId}\n`);
              child.stdin?.end();
            } catch {
              // child may have already exited
            }
          },
          kill: (sig = "SIGTERM") => {
            if (!released) {
              released = true;
              try {
                child.stdin?.destroy?.();
              } catch {
                // ignore
              }
            }
            try {
              child.kill(sig);
            } catch {
              // ignore
            }
          },
          waitExit: async (ms: number): Promise<boolean> => {
            if (exited) return true;
            await new Promise<void>((r) => {
              let done = false;
              const finish = (): void => {
                if (done) return;
                done = true;
                clearTimeout(t);
                r();
              };
              const t = setTimeout(finish, Math.max(10, ms));
              waiters.push(finish);
            });
            return exited;
          },
        };
        const fgPid = fgHandle.pid;
        const failAndAbortFg = (osStartKnown: string | null, reason: string): void => {
          void terminateSpawnedHost(fgHandle, fgPid, killPid, isPidAlive, stopTimeoutMs).then((stopped) => {
            if (stopped) {
              if (fgPid > 0) {
                removePidFilesIfOwned(opts.repoDir, boundRepoRoot, boundDataDir, fgPid, instanceId);
                removeRootRecoveryFileIfOwned(opts.repoDir, boundRepoRoot, fgPid, instanceId);
              }
              releaseLockOnce();
            } else {
              // R7-01 + R13-05: Write durable surviving lock + data & root recovery records when host exit is unconfirmed, then release op mutex.
              const fgNow = new Date().toISOString();
              const fgCwd = canonicalDir(opts.repoDir);
              writeDurableSurvivingLock(opts.repoDir, boundRepoRoot, boundDataDir, fgPid, instanceId);
              persistRecoveryRecord(opts.repoDir, boundRepoRoot, boundDataDir, {
                pid: fgPid,
                instance_id: instanceId,
                host_id: hostId,
                os_start_time: osStartKnown,
                started_at: fgNow,
                cwd: fgCwd,
                reason,
              });
              persistRootRecoveryRecord(opts.repoDir, boundRepoRoot, {
                pid: fgPid,
                instance_id: instanceId,
                host_id: hostId,
                os_start_time: osStartKnown,
                started_at: fgNow,
                cwd: fgCwd,
                reason,
              });
              releaseLockOnce();
            }
            resolveExit(1);
          });
        };

        if (fgPid <= 0) {
          releaseLockOnce();
          resolveExit(1);
          return;
        }
        opts.onAfterSpawnBeforePersist?.(fgPid);
        const osStart = readIdentity(fgPid)?.os_start_time?.trim() ?? "";
        if (!osStart) {
          failAndAbortFg(null, "missing os_start_time in foreground mode");
          return;
        }
        try {
          journalHandle?.writeEntry(fgPid, osStart, instanceId);
        } catch {
          failAndAbortFg(osStart, "failed writing supervisor host journal");
          return;
        }
        journalHandle?.close();
        const fgStartedIso = new Date().toISOString();
        const fgCanonicalCwd = canonicalDir(opts.repoDir);
        const wRoot = persistRootRecoveryRecord(opts.repoDir, boundRepoRoot, {
          pid: fgPid,
          instance_id: instanceId,
          host_id: hostId,
          os_start_time: osStart,
          started_at: fgStartedIso,
          cwd: fgCanonicalCwd,
        });
        const wPid = writeFileAtomicConfined(opts.repoDir, "data/quickstart.pid", `${String(fgPid)}\n`, {
          mode: 0o600,
          fsync: true,
          expectedRootDir: boundRepoRoot,
          expectedParentDir: boundDataDir,
        });
        const wMeta = writeFileAtomicConfined(
          opts.repoDir,
          "data/quickstart.meta.json",
          `${JSON.stringify(
            {
              schema_version: CURRENT_RECORD_SCHEMA_VERSION,
              pid: fgPid,
              instance_id: instanceId,
              host_id: hostId,
              started_at: fgStartedIso,
              os_start_time: osStart,
              cwd: fgCanonicalCwd,
            },
            null,
            2,
          )}\n`,
          { mode: 0o600, fsync: true, expectedRootDir: boundRepoRoot, expectedParentDir: boundDataDir },
        );
        if (!wRoot.ok || !wPid.ok || !wMeta.ok) {
          failAndAbortFg(
            osStart,
            !wRoot.ok ? wRoot.error : !wPid.ok ? wPid.error : !wMeta.ok ? wMeta.error : "pid write failed",
          );
          return;
        }
        const onSigTerm = (): void => fgHandle.kill("SIGTERM");
        const onSigInt = (): void => fgHandle.kill("SIGINT");
        process.once("SIGTERM", onSigTerm);
        process.once("SIGINT", onSigInt);
        const detachSignals = (): void => {
          const proc = process as unknown as { off?: (ev: string, fn: () => void) => void };
          proc.off?.("SIGTERM", onSigTerm);
          proc.off?.("SIGINT", onSigInt);
        };
        // Release gated foreground host ONLY AFTER pid & meta are durably fsynced, then release lifecycle lock!
        fgHandle.releaseStart?.();
        releaseLockOnce();

        // R9-04 (A2 #1): Acquire the SAME quickstart OS operation mutex (`data/quickstart.op.flock`)
        // BEFORE checking instance identity and unlinking PID/meta files on exit so an exiting old
        // foreground host can NEVER race with and delete a newly starting host's PID/meta records!
        const cleanupForegroundPidFiles = async (): Promise<void> => {
          const deadline = Date.now() + Math.min(stopTimeoutMs, 5000);
          let exitMutex = acquireOperationMutex(opts.repoDir, boundRepoRoot, boundDataDir, true);
          while (!exitMutex.ok && Date.now() < deadline) {
            await sleep(25);
            exitMutex = acquireOperationMutex(opts.repoDir, boundRepoRoot, boundDataDir, true);
          }
          if (!exitMutex.ok) return;
          try {
            removePidFilesIfOwned(opts.repoDir, boundRepoRoot, exitMutex.boundDataDir, fgPid, instanceId);
            removeRootRecoveryFileIfOwned(opts.repoDir, boundRepoRoot, fgPid, instanceId);
          } finally {
            exitMutex.release();
          }
        };

        child.on("close", (code) => {
          markExited();
          detachSignals();
          void cleanupForegroundPidFiles().finally(() => {
            resolveExit(code ?? 0);
          });
        });
        child.on("error", () => {
          markExited();
          detachSignals();
          void cleanupForegroundPidFiles().finally(() => {
            resolveExit(1);
          });
        });
      });
      return { exitCode: fgCode, stdout: "", stderr: "" };
    }

    const spawned = opts.spawnHost
      ? opts.spawnHost(childEnv, opts.repoDir, detach)
      : defaultSpawnHostHandle(childEnv, opts.repoDir, detach, instanceId);
    const childHandle: SpawnedHostHandle | null = isSpawnedHostHandle(spawned) ? spawned : null;
    const pid: number = isSpawnedHostHandle(spawned) ? spawned.pid : spawned;
    if (!Number.isSafeInteger(pid) || pid <= 0) {
      return { exitCode: 1, stdout: "", stderr: "failed to start quickstart host\n" };
    }
    opts.onAfterSpawnBeforePersist?.(pid);

    // Require verifiable OS start identity BEFORE publishing quickstart.pid or releasing detached gate (A2 #1 / A1-C6).
    const startedIso = new Date().toISOString();
    const canonicalRepoDir = canonicalDir(opts.repoDir);
    const osStart = readIdentity(pid)?.os_start_time?.trim() ?? "";
    if (!osStart) {
      const stopped = await terminateSpawnedHost(childHandle, pid, killPid, isPidAlive, stopTimeoutMs);
      if (!stopped) {
        writeDurableSurvivingLock(opts.repoDir, boundRepoRoot, boundDataDir, pid, instanceId);
        persistRecoveryRecord(opts.repoDir, boundRepoRoot, boundDataDir, {
          pid,
          instance_id: instanceId,
          host_id: hostId,
          os_start_time: null,
          started_at: startedIso,
          cwd: canonicalRepoDir,
          reason: "missing os_start_time and host failed to exit",
        });
        persistRootRecoveryRecord(opts.repoDir, boundRepoRoot, {
          pid,
          instance_id: instanceId,
          host_id: hostId,
          os_start_time: null,
          started_at: startedIso,
          cwd: canonicalRepoDir,
          reason: "missing os_start_time and host failed to exit",
        });
      }
      return {
        exitCode: 1,
        stdout: "",
        stderr: "failed to capture verifiable OS start identity for quickstart host (refusing to publish pidfile)\n",
      };
    }
    try {
      journalHandle?.writeEntry(pid, osStart, instanceId);
    } catch (err) {
      const writeErr = `supervisor host journal write failed: ${err instanceof Error ? err.message : "unknown"}`;
      const stopped = await terminateSpawnedHost(childHandle, pid, killPid, isPidAlive, stopTimeoutMs);
      if (!stopped) {
        writeDurableSurvivingLock(opts.repoDir, boundRepoRoot, boundDataDir, pid, instanceId);
        persistRecoveryRecord(opts.repoDir, boundRepoRoot, boundDataDir, {
          pid,
          instance_id: instanceId,
          host_id: hostId,
          os_start_time: osStart,
          started_at: startedIso,
          cwd: canonicalRepoDir,
          reason: `${writeErr} and host failed to exit`,
        });
        persistRootRecoveryRecord(opts.repoDir, boundRepoRoot, {
          pid,
          instance_id: instanceId,
          host_id: hostId,
          os_start_time: osStart,
          started_at: startedIso,
          cwd: canonicalRepoDir,
          reason: `${writeErr} and host failed to exit`,
        });
      }
      return { exitCode: 1, stdout: "", stderr: `${writeErr}\n` };
    }

    const wRoot = persistRootRecoveryRecord(opts.repoDir, boundRepoRoot, {
      pid,
      instance_id: instanceId,
      host_id: hostId,
      os_start_time: osStart,
      started_at: startedIso,
      cwd: canonicalRepoDir,
    });
    const wPid = writeFileAtomicConfined(opts.repoDir, "data/quickstart.pid", `${String(pid)}\n`, {
      mode: 0o600,
      fsync: true,
      expectedRootDir: boundRepoRoot,
      expectedParentDir: boundDataDir,
    });
    const wMeta = writeFileAtomicConfined(
      opts.repoDir,
      "data/quickstart.meta.json",
      `${JSON.stringify(
        {
          schema_version: CURRENT_RECORD_SCHEMA_VERSION,
          pid,
          instance_id: instanceId,
          host_id: hostId,
          started_at: startedIso,
          os_start_time: osStart,
          cwd: canonicalRepoDir,
        },
        null,
        2,
      )}\n`,
      { mode: 0o600, fsync: true, expectedRootDir: boundRepoRoot, expectedParentDir: boundDataDir },
    );
    if (!wRoot.ok || !wPid.ok || !wMeta.ok) {
      // Terminate via held child handle and write durable surviving lock + data/root recovery record if exit is unconfirmed!
      const writeErr = !wRoot.ok ? wRoot.error : !wPid.ok ? wPid.error : !wMeta.ok ? wMeta.error : "pid write failed";
      const stopped = await terminateSpawnedHost(childHandle, pid, killPid, isPidAlive, stopTimeoutMs);
      if (stopped) {
        removePidFilesIfOwned(opts.repoDir, boundRepoRoot, boundDataDir, pid, instanceId);
        removeRootRecoveryFileIfOwned(opts.repoDir, boundRepoRoot, pid, instanceId);
      } else {
        writeDurableSurvivingLock(opts.repoDir, boundRepoRoot, boundDataDir, pid, instanceId);
        persistRecoveryRecord(opts.repoDir, boundRepoRoot, boundDataDir, {
          pid,
          instance_id: instanceId,
          host_id: hostId,
          os_start_time: osStart,
          started_at: startedIso,
          cwd: canonicalRepoDir,
          reason: `pid/meta write failed (${writeErr}) and host failed to exit`,
        });
        persistRootRecoveryRecord(opts.repoDir, boundRepoRoot, {
          pid,
          instance_id: instanceId,
          host_id: hostId,
          os_start_time: osStart,
          started_at: startedIso,
          cwd: canonicalRepoDir,
          reason: `pid/meta write failed (${writeErr}) and host failed to exit`,
        });
      }
      return { exitCode: 1, stdout: "", stderr: `${writeErr}\n` };
    }

    // Two-phase spawn handoff (R7-01 / A2 #1): ONLY release the gated detached host AFTER pid, meta & root recovery are durably fsynced!
    childHandle?.releaseStart?.();

    if (detach) {
      const ready = opts.pollReady
        ? await opts.pollReady(validated.apiUrl, readyTimeoutMs, instanceId)
        : await defaultPollReady(
            validated.apiUrl,
            readyTimeoutMs,
            () => isPidAlive(pid),
            () => verifyListenerPid(validated.apiUrl, pid),
          );
      if (!ready) {
        const stopped = await terminateSpawnedHost(childHandle, pid, killPid, isPidAlive, stopTimeoutMs);
        if (stopped) {
          removePidFilesIfOwned(opts.repoDir, boundRepoRoot, boundDataDir, pid, instanceId);
          removeRootRecoveryFileIfOwned(opts.repoDir, boundRepoRoot, pid, instanceId);
        } else {
          // Retain durable surviving lock, pid/meta, AND data/root recovery records when surviving host fails to exit!
          writeDurableSurvivingLock(opts.repoDir, boundRepoRoot, boundDataDir, pid, instanceId);
          persistRecoveryRecord(opts.repoDir, boundRepoRoot, boundDataDir, {
            pid,
            instance_id: instanceId,
            host_id: hostId,
            os_start_time: osStart,
            started_at: startedIso,
            cwd: canonicalRepoDir,
            reason: "host not ready within timeout and failed to exit",
          });
          persistRootRecoveryRecord(opts.repoDir, boundRepoRoot, {
            pid,
            instance_id: instanceId,
            host_id: hostId,
            os_start_time: osStart,
            started_at: startedIso,
            cwd: canonicalRepoDir,
            reason: "host not ready within timeout and failed to exit",
          });
        }
        return {
          exitCode: 1,
          stdout: "",
          stderr: "quickstart host did not become ready within 60s\n",
        };
      }

      // R13-05 (A1 #4): Re-verify pinned `data/` inode and owned stop records BEFORE exiting 0.
      // If `data/` was swapped or stop records vanished during `/readyz`, terminate immediately via held handle!
      const postReadyCheck = verifyPinnedDataAndStopRecordsAfterReady(
        opts.repoDir,
        boundRepoRoot,
        boundDataDir,
        pid,
        instanceId,
        osStart,
      );
      if (!postReadyCheck.ok) {
        const stopped = await terminateSpawnedHost(childHandle, pid, killPid, isPidAlive, stopTimeoutMs);
        if (stopped) {
          removePidFilesIfOwned(opts.repoDir, boundRepoRoot, boundDataDir, pid, instanceId);
          removeRootRecoveryFileIfOwned(opts.repoDir, boundRepoRoot, pid, instanceId);
        } else {
          const reason = `post-ready stop-record verification failed (${postReadyCheck.error}) and host failed to exit`;
          writeDurableSurvivingLock(opts.repoDir, boundRepoRoot, boundDataDir, pid, instanceId);
          persistRecoveryRecord(opts.repoDir, boundRepoRoot, boundDataDir, {
            pid,
            instance_id: instanceId,
            host_id: hostId,
            os_start_time: osStart,
            started_at: startedIso,
            cwd: canonicalRepoDir,
            reason,
          });
          persistRootRecoveryRecord(opts.repoDir, boundRepoRoot, {
            pid,
            instance_id: instanceId,
            host_id: hostId,
            os_start_time: osStart,
            started_at: startedIso,
            cwd: canonicalRepoDir,
            reason,
          });
        }
        return {
          exitCode: 1,
          stdout: "",
          stderr: `quickstart stop-record verification failed after readiness (${postReadyCheck.error}); ${stopped ? "host terminated" : "host failed to exit; recovery identity preserved"}\n`,
        };
      }
      return { exitCode: 0, stdout: `${NEXT_LINE}\n`, stderr: "" };
    }

    return { exitCode: 0, stdout: `quickstart host started (pid ${String(pid)})\n`, stderr: "" };
    } finally {
      journalHandle?.close();
    }
  } finally {
    releaseLockOnce();
  }
}
