// C8-ONB-01: Clean-clone onboarding timer with strict command grammar, C1 redaction, trusted minimal-env cleanup, and group+host exit confirmation.
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { redact } from "../../../shared-kernel/index.js";
import { extractOnboardingBlocks, type OnboardingBlock } from "./docs-check.js";
import {
  defaultReadProcessIdentity,
  defaultVerifyPidIdentity,
  MINIMAL_OS_TOOL_ENV,
  resolveTrustedOsTool,
  runQuickstart,
  type PidRecord,
  type ProcessIdentity,
} from "./quickstart.js";
import {
  isSymlinkPath,
  readRegularFileAnchored,
  readRegularFileNonBlocking,
  withAnchoredDirHandle,
} from "./safe-path.js";
import { parseEnvFile } from "./setup.js";

export const ALLOWED_KEY_ENV_NAMES = new Set<string>(["ANTHROPIC_API_KEY", "OPENAI_API_KEY", "DEEPSEEK_API_KEY"]);

const ALLOWED_ONBOARDING_COMMANDS = new Set<string>([
  "npm ci",
  "npm run setup",
  "npm run migrate",
  "docker compose up -d postgres",
  "docker compose up -d postgres migrate",
  "docker compose up -d",
  "npm run quickstart -- --detach",
  "npm run quickstart -- --stop",
  "npm run cli -- demo --scenario off-by-one",
  "npm run cli -- demo --scenario log-injection",
]);

const CLONE_SECRET_KEYS = [
  "DATABASE_URL",
  "MIGRATION_DATABASE_URL",
  "PG_OWNER_PASSWORD",
  "PG_APP_PASSWORD",
  "ANTHROPIC_API_KEY",
  "OPENAI_API_KEY",
  "DEEPSEEK_API_KEY",
  "CIMEDIC_TOKEN_VIEWER",
  "CIMEDIC_TOKEN_OPERATOR",
  "CIMEDIC_TOKEN_ADMIN",
] as const;

export interface OnboardingValidation {
  ok: boolean;
  error?: string;
  script?: string;
  commands?: string[];
  blocks?: OnboardingBlock[];
}

export interface OnboardingExecResult {
  exitCode: number;
  timedOut: boolean;
  sigint: boolean;
  stdout: string;
  stderr: string;
  groupExited?: boolean;
}

export interface CleanupOutcome {
  status: number;
  stderr?: string;
}

export interface OrphanHostRecord {
  pid: number;
  os_start_time?: string;
  instance_id?: string;
  fromSupervisor?: boolean;
}

export interface OrphanScanCmdResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error;
  signal?: string | null;
}

export interface OnboardingCheckOptions {
  repoDir: string;
  readmeText?: string;
  offline?: boolean;
  keyEnvName?: string;
  keyEnvValue?: string;
  npmCacheDir?: string;
  limitS?: number;
  pathEnv?: string;
  langEnv?: string;
  cloneRepo?: (srcDir: string, destDir: string, timeoutMs: number) => void;
  execScript?: (args: {
    script: string;
    cwd: string;
    env: Record<string, string | undefined>;
    timeoutMs: number;
  }) => Promise<OnboardingExecResult>;
  cleanupCompose?: (
    cwd: string,
    composeProject: string,
    env: Record<string, string | undefined>,
  ) => Promise<CleanupOutcome | void> | CleanupOutcome | void;
  stopHostPid?: (
    pid: number,
    cloneDir: string,
    env: Record<string, string | undefined>,
  ) => Promise<boolean> | boolean | void;
  findOrphanHosts?: (cloneDir: string) => number[];
  runOrphanScanCmd?: (cloneDir: string) => OrphanScanCmdResult;
  readProcessIdentity?: (pid: number) => ProcessIdentity | null;
  nowMs?: () => number;
}

export interface OnboardingCheckResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  elapsedSeconds: number;
}

const DEFAULT_LIMIT_S = 900;

const TRUSTED_ONBOARDING_TOOL_CANDIDATES: Record<"git" | "bash" | "docker", readonly string[]> = {
  git: ["/usr/bin/git", "/bin/git", "/usr/local/bin/git"],
  bash: ["/bin/bash", "/usr/bin/bash"],
  docker: ["/usr/bin/docker", "/bin/docker", "/usr/local/bin/docker", "/opt/homebrew/bin/docker"],
};

const TRUSTED_ONBOARDING_TOOL_DIRS: Record<"git" | "bash" | "docker", readonly string[]> = {
  git: ["/usr/bin", "/bin", "/usr/local/bin"],
  bash: ["/bin", "/usr/bin"],
  docker: ["/usr/bin", "/bin", "/usr/local/bin", "/opt/homebrew/bin", "/Applications/Docker.app/Contents/Resources/bin"],
};

const TRUSTED_CLEANUP_PATH = "/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";

/**
 * R11-04 (A2 #3 / A1 Imp #1): Resolve `git`, `bash`, or `docker` strictly from trusted system directories
 * (NEVER via caller `PATH`), verifying the canonical binary and its parent directory are regular/executable
 * and non-group/world-writable (`mode & 0o022 === 0`; plus root-owned on POSIX for `git`/`bash`).
 */
export function resolveTrustedOnboardingTool(tool: "git" | "bash" | "docker"): string | null {
  const candidates = TRUSTED_ONBOARDING_TOOL_CANDIDATES[tool];
  const trustedDirs = new Set(TRUSTED_ONBOARDING_TOOL_DIRS[tool].map((d) => canonicalDir(d)));
  const requireRoot = tool === "git" || tool === "bash";
  const hasPosixUid = typeof (process as unknown as { getuid?: () => number }).getuid === "function";

  for (const candidate of candidates) {
    if (!candidate.startsWith("/") || candidate.includes("\0")) continue;
    const candidateParent = canonicalDir(dirname(candidate));
    if (!trustedDirs.has(candidateParent)) continue;
    let canonical: string;
    try {
      canonical = realpathSync(candidate);
    } catch {
      continue;
    }
    const realParent = canonicalDir(dirname(canonical));
    if (!trustedDirs.has(realParent)) continue;
    try {
      const st = lstatSync(canonical, { bigint: true });
      if (!st.isFile() || (st.mode & 0o111n) === 0n || (st.mode & 0o022n) !== 0n) continue;
      if (requireRoot && hasPosixUid && st.uid !== 0n) continue;

      const dirSt = lstatSync(realParent, { bigint: true });
      if (!dirSt.isDirectory() || (dirSt.mode & 0o022n) !== 0n) continue;
      if (requireRoot && hasPosixUid && dirSt.uid !== 0n) continue;

      return canonical;
    } catch {
      continue;
    }
  }
  return null;
}

interface IndexedCommandLine {
  blockIndex: number;
  lineIndex: number;
  text: string;
}

function extractIndexedNonCommentLines(blocks: readonly OnboardingBlock[]): IndexedCommandLine[] {
  const out: IndexedCommandLine[] = [];
  for (let bIdx = 0; bIdx < blocks.length; bIdx += 1) {
    const block = blocks[bIdx]!;
    const rawLines = block.code.split("\n");
    for (let lIdx = 0; lIdx < rawLines.length; lIdx += 1) {
      const trimmed = rawLines[lIdx]!.trim();
      if (trimmed.length > 0 && !trimmed.startsWith("#")) {
        out.push({ blockIndex: bIdx + 1, lineIndex: lIdx + 1, text: trimmed });
      }
    }
  }
  return out;
}

function hasPathOutsideClone(nonCommentLines: readonly IndexedCommandLine[]): boolean {
  for (const { text: line } of nonCommentLines) {
    // Strip inline comments only outside quotes (simple heuristic: `#` preceded by space)
    const code = line.replace(/\s+#.*$/, "");
    // Remove URLs before scanning for absolute paths
    const withoutUrls = code.replace(/https?:\/\/\S+/g, "");
    if (/(?:^|[\s"'=<>])~(?:\/|[\s"']|$)/.test(withoutUrls)) return true;
    if (/\$HOME\b|\$\{HOME\}/.test(withoutUrls)) return true;
    // Detect quoted, unquoted, or redirected absolute paths (`/etc/passwd`, `"/etc/passwd"`, `>/tmp/x`)
    if (/(?:^|[\s"'=<>])\/[A-Za-z0-9_.-]/.test(withoutUrls)) return true;
    // Detect parent-directory traversal (`../`, `cd ..`, `"../foo"`)
    if (/(?:^|[\s"'=<>\/])\.\.(?:\/|[\s"']|$)/.test(withoutUrls)) return true;
  }
  return false;
}

function parseRestrictedCommands(
  nonCommentLines: readonly IndexedCommandLine[],
): { ok: true; commands: string[] } | { ok: false; error: string } {
  const commands: string[] = [];
  for (const { blockIndex, lineIndex, text: rawLine } of nonCommentLines) {
    const loc = `block ${String(blockIndex)} line ${String(lineIndex)}`;
    // Reject all shell metacharacters, subshells, redirections, variables, quotes, and pipes.
    // R11-04 (A2 #3): Report error category & block/line index only — NEVER echo raw rejected commands/secrets!
    if (/[;|`$<>(){}'"\\\r]/.test(rawLine)) {
      return { ok: false, error: `disallowed shell syntax in onboarding ${loc}` };
    }
    // Reject standalone `&` (backgrounding) while permitting `&&` chaining of allowlisted commands.
    const withoutAndAnd = rawLine.replaceAll("&&", " ");
    if (withoutAndAnd.includes("&")) {
      return { ok: false, error: `disallowed background operator in onboarding ${loc}` };
    }
    const parts = rawLine.split("&&");
    for (const part of parts) {
      const normalized = part.trim().replace(/\s+/g, " ");
      if (normalized.length === 0) {
        return { ok: false, error: `empty command segment in onboarding ${loc}` };
      }
      if (!ALLOWED_ONBOARDING_COMMANDS.has(normalized)) {
        return { ok: false, error: `disallowed command in onboarding ${loc}` };
      }
      commands.push(normalized);
    }
  }
  return { ok: true, commands };
}

/** Statically validate README `bash onboarding` blocks against a strict command grammar before cloning (C8-ONB-01). */
export function validateOnboardingReadme(markdown: string): OnboardingValidation {
  const blocks = extractOnboardingBlocks(markdown);
  if (blocks.length === 0) {
    return { ok: false, error: "no `bash onboarding` blocks found in README.md" };
  }
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    if (block.section !== "Quickstart") {
      return { ok: false, error: `onboarding block ${String(i + 1)} outside Quickstart` };
    }
  }
  const nonCommentLines = extractIndexedNonCommentLines(blocks);
  if (nonCommentLines.length === 0) {
    return { ok: false, error: "onboarding blocks contain no executable commands" };
  }
  if (hasPathOutsideClone(nonCommentLines)) {
    return {
      ok: false,
      error: "path outside clone: onboarding blocks must not reference absolute paths, .., ~, or $HOME",
    };
  }

  const parsed = parseRestrictedCommands(nonCommentLines);
  if (!parsed.ok) {
    return { ok: false, error: parsed.error };
  }
  const commands = parsed.commands;

  const lastCmd = commands[commands.length - 1] ?? "";
  if (lastCmd !== "npm run cli -- demo --scenario off-by-one") {
    return { ok: false, error: "onboarding must end with demo (`npm run cli -- demo --scenario off-by-one`)" };
  }
  if (!commands.includes("npm run setup")) {
    return { ok: false, error: "onboarding must run `npm run setup`" };
  }
  if (!commands.includes("docker compose up -d postgres migrate")) {
    return { ok: false, error: "onboarding must start Postgres with `docker compose up -d postgres migrate`" };
  }
  if (!commands.includes("npm run quickstart -- --detach")) {
    return { ok: false, error: "onboarding must start host with `npm run quickstart -- --detach`" };
  }

  const script = `set -euo pipefail\n${commands.join("\n")}\n`;
  return { ok: true, script, commands, blocks };
}

/** Construct the strict minimal environment allowed by C8-ONB-01. */
export function buildMinimalOnboardingEnv(opts: {
  pathEnv: string;
  langEnv: string;
  tmpDir: string;
  homeDir: string;
  npmCacheDir: string;
  composeProject: string;
  offline: boolean;
  keyEnvName?: string;
  keyEnvValue?: string;
}): Record<string, string> {
  const env: Record<string, string> = {
    PATH: opts.pathEnv,
    LANG: opts.langEnv,
    TMPDIR: opts.tmpDir,
    HOME: opts.homeDir,
    npm_config_cache: opts.npmCacheDir,
    COMPOSE_PROJECT_NAME: opts.composeProject,
  };
  if (opts.offline) {
    // U4-18/U4-19: CIMEDIC_SCRIPT_PATH intentionally unset so each Goal uses its fixture scenario's script.
    env["CIMEDIC_LLM_PROVIDER"] = "scripted";
  } else if (opts.keyEnvName && opts.keyEnvValue) {
    if (!ALLOWED_KEY_ENV_NAMES.has(opts.keyEnvName)) {
      throw new Error(`disallowed --key-env ${opts.keyEnvName}`);
    }
    env[opts.keyEnvName] = opts.keyEnvValue;
  }
  return env;
}

function defaultCloneRepo(
  srcDir: string,
  destDir: string,
  timeoutMs: number,
  isolationDirs?: { gitHomeDir: string; tmpDir: string },
): void {
  // R11-04 (A2 #3 / A1 Imp #1): Resolve git strictly from trusted system directories, isolate in a
  // credential-free minimal env with empty HOME, disable system/global gitconfig, disable hooks & templates.
  const gitPath = resolveTrustedOnboardingTool("git");
  if (!gitPath) {
    throw new Error("trusted git binary not found in system directories");
  }
  let ephemeralHome: string | null = null;
  const gitHomeDir = isolationDirs?.gitHomeDir ?? (ephemeralHome = mkdtempSync(join(tmpdir(), "cimedic-githome-")));
  if (ephemeralHome) {
    chmodSync(ephemeralHome, 0o700);
  }
  const cloneEnv: Record<string, string> = {
    PATH: "/usr/bin:/bin",
    LC_ALL: "C",
    LANG: "C",
    HOME: gitHomeDir,
    TMPDIR: isolationDirs?.tmpDir ?? tmpdir(),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_ASKPASS: "",
    SSH_ASKPASS: "",
    GIT_ALLOW_PROTOCOL: "file",
  };
  try {
    const res = spawnSync(
      gitPath,
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "core.symlinks=false",
        "-c",
        "core.fsmonitor=false",
        "-c",
        "protocol.file.allow=always",
        "clone",
        "--no-hardlinks",
        "--template=",
        "--",
        srcDir,
        destDir,
      ],
      {
        encoding: "utf8",
        timeout: Math.max(1000, timeoutMs),
        env: cloneEnv,
      },
    );
    if (res.error || res.status !== 0) {
      throw new Error(`git clone failed: ${res.error?.message ?? res.stderr}`);
    }
  } finally {
    if (ephemeralHome) {
      rmSync(ephemeralHome, { recursive: true, force: true });
    }
  }
}

function isPidAlive(pid: number): boolean {
  const killer = (process as unknown as { kill?: (p: number, sig: number) => boolean }).kill;
  if (typeof killer !== "function") return false;
  try {
    killer(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

function isProcessGroupAlive(pgid: number): boolean {
  if (!Number.isSafeInteger(pgid) || pgid <= 0) return false;
  const killer = (process as unknown as { kill?: (p: number, sig: number) => boolean }).kill;
  if (typeof killer !== "function") return false;
  try {
    killer(-pgid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise<void>((r) => {
    setTimeout(() => r(), ms);
  });
}

async function terminateProcessGroupBounded(pgid: number, maxWaitMs = 4000): Promise<boolean> {
  if (!Number.isSafeInteger(pgid) || pgid <= 0) return true;
  if (!isProcessGroupAlive(pgid)) return true;
  const killer = (process as unknown as { kill?: (p: number, sig: string | number) => boolean }).kill;
  try {
    killer?.(-pgid, "SIGTERM");
  } catch {
    // may already have exited
  }
  const softDeadline = Date.now() + Math.max(100, Math.floor(maxWaitMs / 2));
  while (Date.now() < softDeadline) {
    if (!isProcessGroupAlive(pgid)) return true;
    await sleep(50);
  }
  if (!isProcessGroupAlive(pgid)) return true;
  try {
    killer?.(-pgid, "SIGKILL");
  } catch {
    // may already have exited
  }
  const hardDeadline = Date.now() + Math.max(100, Math.floor(maxWaitMs / 2));
  while (Date.now() < hardDeadline) {
    if (!isProcessGroupAlive(pgid)) return true;
    await sleep(50);
  }
  return !isProcessGroupAlive(pgid);
}

function canonicalDir(dirPath: string): string {
  try {
    return realpathSync(resolve(dirPath));
  } catch {
    return resolve(dirPath);
  }
}

function readCloneBoundIdentity(cloneDir: string, pid: number): { os_start_time?: string; instance_id?: string } {
  let osStart: string | undefined;
  let instanceId: string | undefined;
  const candidatePaths = [
    join(cloneDir, "data", "quickstart.meta.json"),
    join(cloneDir, "data", "quickstart.recovery.json"),
    join(cloneDir, ".quickstart-recovery.json"),
  ];
  for (const filePath of candidatePaths) {
    const readRes = readRegularFileNonBlocking(filePath, { maxBytes: 64 * 1024 });
    if (readRes.status !== "ok") continue;
    try {
      const parsed = JSON.parse(readRes.text) as { pid?: unknown; os_start_time?: unknown; instance_id?: unknown };
      if (parsed.pid === pid) {
        if (!osStart && typeof parsed.os_start_time === "string" && parsed.os_start_time.trim().length > 0) {
          osStart = parsed.os_start_time.trim();
        }
        if (!instanceId && typeof parsed.instance_id === "string" && parsed.instance_id.trim().length > 0) {
          instanceId = parsed.instance_id.trim();
        }
      }
    } catch {
      // ignore malformed file; fail closed if no valid identity is found
    }
  }
  return {
    ...(osStart ? { os_start_time: osStart } : {}),
    ...(instanceId ? { instance_id: instanceId } : {}),
  };
}

/**
 * Terminate a verified clone-bound orphan host PID ONLY when backed by an explicit clone-bound
 * `os_start_time` (ZERO cmdline substring fallback!) and matching `instance_id` whenever recorded.
 * Re-verifies OS identity immediately before BOTH `SIGTERM` and `SIGKILL` so a recycled PID or
 * wrong instance is NEVER signaled (R5-04 / R8-01 / A2 #2).
 */
export async function terminateVerifiedOrphanPid(
  pid: number,
  record: OrphanHostRecord | undefined,
  readIdentity: (p: number) => ProcessIdentity | null,
  maxWaitMs = 4000,
  hooks?: {
    killFn?: (p: number, sig: string | number) => boolean;
    isAliveFn?: (p: number) => boolean;
    expectedCwd?: string;
  },
): Promise<boolean> {
  const aliveCheck = hooks?.isAliveFn ?? isPidAlive;
  const killer =
    hooks?.killFn ??
    ((process as unknown as { kill?: (p: number, sig: string | number) => boolean }).kill ?? undefined);

  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  if (!aliveCheck(pid)) return true;

  const expectedStart = record?.os_start_time?.trim() ?? "";
  if (!expectedStart) {
    // R5-04: NEVER fall back to cmdline substring matching without clone-bound OS start identity!
    return false;
  }

  const expectedInstance = record?.instance_id?.trim() ?? "";
  const expectedIdentity: PidRecord = {
    pid,
    os_start_time: expectedStart,
    ...(expectedInstance.length > 0 ? { instance_id: expectedInstance } : {}),
  };
  if (!defaultVerifyPidIdentity(pid, expectedIdentity, readIdentity, hooks?.expectedCwd)) {
    return false;
  }

  try {
    killer?.(pid, "SIGTERM");
  } catch (err) {
    if ((err as { code?: string }).code !== "ESRCH") return false;
  }
  const softDeadline = Date.now() + Math.max(40, Math.floor(maxWaitMs / 2));
  while (Date.now() < softDeadline) {
    if (!aliveCheck(pid)) return true;
    await sleep(25);
  }
  if (!aliveCheck(pid)) return true;

  // R5-04 + R7-01 + R8-01: Re-verify OS start identity, live OS cwd, AND instance_id IMMEDIATELY BEFORE SIGKILL!
  if (!defaultVerifyPidIdentity(pid, expectedIdentity, readIdentity, hooks?.expectedCwd)) {
    return false;
  }

  try {
    killer?.(pid, "SIGKILL");
  } catch (err) {
    if ((err as { code?: string }).code !== "ESRCH") return false;
  }
  const hardDeadline = Date.now() + Math.max(40, Math.floor(maxWaitMs / 2));
  while (Date.now() < hardDeadline) {
    if (!aliveCheck(pid)) return true;
    await sleep(25);
  }
  return !aliveCheck(pid);
}

/**
 * Trusted in-process quickstart stop using `minimalEnv` — NEVER executes cloned `scripts/quickstart.mjs`
 * and NEVER inherits caller `process.env` (A2-C9).
 * When quickstart --stop rejects due to PID identity mismatch (recycled PID) without a trusted external
 * supervisor record, stops immediately without signaling so cloneDir is preserved. When pidfile is absent
 * or corrupt (or a supervisor journal record is present), verifies clone-bound OS start identity, cwd,
 * and instance_id before signaling (R5-04 / R8-01).
 */
async function defaultStopHostPid(
  pid: number,
  cloneDir: string,
  env: Record<string, string | undefined>,
  record?: OrphanHostRecord,
  readIdentity: (p: number) => ProcessIdentity | null = defaultReadProcessIdentity,
): Promise<boolean> {
  const pidPath = join(cloneDir, "data", "quickstart.pid");
  if (existsSync(pidPath) && !isSymlinkPath(pidPath)) {
    const stopRes = await runQuickstart({
      repoDir: cloneDir,
      args: ["--stop"],
      env,
      readProcessIdentity: readIdentity,
      validateEnv: async () => ({ ok: true, apiUrl: "http://127.0.0.1:8787" }),
    });
    if (stopRes.exitCode === 0 && !isPidAlive(pid)) return true;
    if (!record?.fromSupervisor && /process identity (?:does not match|changed)/i.test(stopRes.stderr)) {
      // R5-04: PID identity mismatch from quickstart --stop without external supervisor authority -> ZERO signals!
      return false;
    }
  }
  if (!isPidAlive(pid)) return true;
  const cloneMeta = readCloneBoundIdentity(cloneDir, pid);
  const boundStart = record?.os_start_time?.trim() || cloneMeta.os_start_time;
  const boundInstance = record?.instance_id?.trim() || cloneMeta.instance_id;
  const boundRecord: OrphanHostRecord = {
    pid,
    ...(boundStart ? { os_start_time: boundStart } : {}),
    ...(boundInstance ? { instance_id: boundInstance } : {}),
    ...(record?.fromSupervisor ? { fromSupervisor: true } : {}),
  };
  return await terminateVerifiedOrphanPid(pid, boundRecord, readIdentity, 4000, { expectedCwd: cloneDir });
}

function buildSanitizedCleanupEnv(env: Record<string, string | undefined>, composeProject: string): Record<string, string> {
  const out: Record<string, string> = {
    PATH: TRUSTED_CLEANUP_PATH,
    LANG: typeof env["LANG"] === "string" && env["LANG"].length > 0 ? env["LANG"] : "C.UTF-8",
    LC_ALL: "C.UTF-8",
    COMPOSE_PROJECT_NAME: composeProject,
  };
  if (typeof env["TMPDIR"] === "string" && env["TMPDIR"].length > 0) out["TMPDIR"] = env["TMPDIR"];
  if (typeof env["HOME"] === "string" && env["HOME"].length > 0) out["HOME"] = env["HOME"];
  return out;
}

const MAX_COMPOSE_STDERR_BYTES = 64 * 1024;

/**
 * R12-04 (A2 #5): Run `docker compose -p <project> down -v` in a detached process group (`pgid = child.pid`)
 * with bounded timeout and `SIGTERM -> SIGKILL (-pgid)` teardown so a wedged compose invocation or background
 * descendant can NEVER hang cleanup or leak alive processes.
 */
export function runBoundedComposeDown(
  cmdPath: string,
  args: readonly string[],
  cwd: string,
  env: Record<string, string>,
  timeoutMs = 120_000,
  killGraceMs = 4000,
): Promise<CleanupOutcome> {
  return new Promise<CleanupOutcome>((resolveOutcome) => {
    const child = spawn(cmdPath, [...args], {
      cwd,
      env,
      detached: true,
      stdio: ["ignore", "ignore", "pipe"],
    });
    const pgid = child.pid ?? 0;
    let stderrBuf = "";
    let stderrBytes = 0;
    let timedOut = false;
    let shuttingDown = false;
    let pipeDrainTimer: number | undefined;

    const finish = (exitCodeHint: number, errMsg?: string): void => {
      if (shuttingDown) return;
      shuttingDown = true;
      clearTimeout(timer);
      if (pipeDrainTimer !== undefined) {
        clearTimeout(pipeDrainTimer);
        pipeDrainTimer = undefined;
      }
      void terminateProcessGroupBounded(pgid, killGraceMs).then((groupExited) => {
        try {
          child.stderr?.destroy?.();
        } catch {
          // ignore
        }
        const parts: string[] = [];
        const trimmed = stderrBuf.trim();
        if (trimmed.length > 0) parts.push(trimmed);
        if (errMsg && errMsg.length > 0) parts.push(errMsg);
        if (timedOut) {
          if (!groupExited) parts.push("process group did not exit cleanly after SIGKILL");
          resolveOutcome({
            status: 124,
            stderr: parts.join("; ") || "compose down -v timed out",
          });
          return;
        }
        if (!groupExited) {
          parts.push("compose down -v process group did not exit cleanly");
          resolveOutcome({ status: 1, stderr: parts.join("; ") });
          return;
        }
        resolveOutcome({ status: exitCodeHint, stderr: parts.join("; ") });
      });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      finish(124, `compose down -v timed out after ${String(timeoutMs)}ms`);
    }, Math.max(50, timeoutMs));

    child.stderr?.on("data", (chunk: unknown) => {
      if (stderrBytes >= MAX_COMPOSE_STDERR_BYTES) return;
      const text = String(chunk);
      const remaining = MAX_COMPOSE_STDERR_BYTES - stderrBytes;
      if (text.length <= remaining) {
        stderrBuf += text;
        stderrBytes += text.length;
      } else {
        stderrBuf += text.slice(0, remaining);
        stderrBytes = MAX_COMPOSE_STDERR_BYTES;
      }
    });

    child.on("error", (err) => {
      finish(1, err instanceof Error ? err.message : "compose spawn failed");
    });

    child.on("exit", (code, signal) => {
      if (shuttingDown) return;
      const codeHint = code ?? (signal ? 1 : 1);
      pipeDrainTimer = setTimeout(() => {
        finish(codeHint, signal ? `terminated by signal ${String(signal)}` : undefined);
      }, 50) as unknown as number;
      child.on("close", () => {
        finish(codeHint, signal ? `terminated by signal ${String(signal)}` : undefined);
      });
    });
  });
}

async function defaultCleanupCompose(
  cwd: string,
  composeProject: string,
  env: Record<string, string | undefined>,
): Promise<CleanupOutcome> {
  // R11-04 (A1 Imp #1) + R12-04 (A2 #5): Resolve docker strictly from trusted system directories,
  // strip all model/caller keys, and run compose down -v in a detached process group with bounded teardown.
  const dockerPath = resolveTrustedOnboardingTool("docker");
  if (!dockerPath) {
    return { status: 1, stderr: "trusted docker binary not found in system directories" };
  }
  return await runBoundedComposeDown(
    dockerPath,
    ["compose", "-p", composeProject, "down", "-v"],
    cwd,
    buildSanitizedCleanupEnv(env, composeProject),
    120_000,
  );
}

/**
 * R12-04 (A2 #5): Scrub setup-created `.env` / `.env.*` secret files inside a preserved `cloneDir` on
 * onboarding cleanup failure (excluding `.env.example` and never following symlinks) via a dirfd-anchored
 * directory handle, while leaving `cloneDir` and host recovery identity files intact for operator recovery.
 */
function scrubCloneSecretsOnPreservedFailure(cloneDir: string): string[] {
  if (!existsSync(cloneDir) || isSymlinkPath(cloneDir)) return [];
  const anchored = withAnchoredDirHandle(cloneDir, [], { createMissing: false }, ({ dirRef, dirFd, rel }) => {
    const errs: string[] = [];
    let entries: string[];
    try {
      entries = readdirSync(dirRef);
    } catch (err) {
      return [`failed listing preserved clone for .env scrub: ${err instanceof Error ? err.message : "unknown"}`];
    }
    let unlinkedAny = false;
    for (const name of entries) {
      const isEnvSecretOrTemp =
        name === ".env" ||
        (name.startsWith(".env.") && name !== ".env.example") ||
        name.startsWith(".env-lock-");
      if (!isEnvSecretOrTemp) continue;
      const entryRef = rel(name);
      try {
        const st = lstatSync(entryRef, { bigint: true });
        if (st.isSymbolicLink() || !st.isFile()) {
          continue;
        }
        unlinkSync(entryRef);
        unlinkedAny = true;
      } catch (err) {
        if ((err as { code?: string }).code !== "ENOENT") {
          errs.push(`failed scrubbing ${name}: ${err instanceof Error ? err.message : "unknown"}`);
        }
      }
    }
    if (unlinkedAny) {
      try {
        fsyncSync(dirFd);
      } catch {
        // best-effort directory fsync
      }
    }
    return errs;
  });
  if (!anchored.ok) {
    return [`failed anchoring preserved clone for .env scrub: ${anchored.error}`];
  }
  return anchored.value;
}

function defaultRunOrphanScanCmd(cloneDir: string): OrphanScanCmdResult {
  // R10-04 (A1 #5 / A2 #3): Resolve `lsof` strictly from trusted system directories with minimal env
  // so a PATH-shadowed binary is NEVER invoked and caller environment secrets NEVER leak.
  const lsofPath = resolveTrustedOsTool("lsof");
  if (!lsofPath) {
    return {
      status: null,
      stdout: "",
      stderr: "",
      error: new Error("trusted lsof binary not found in system directories"),
    };
  }
  const res = spawnSync(lsofPath, ["-nP", "+d", cloneDir, "-F", "p"], {
    encoding: "utf8",
    timeout: 2000,
    env: MINIMAL_OS_TOOL_ENV,
  });
  return {
    status: res.status,
    stdout: res.stdout ?? "",
    stderr: res.stderr ?? "",
    ...(res.error ? { error: res.error } : {}),
    ...(res.signal !== undefined ? { signal: res.signal } : {}),
  };
}

/**
 * Fail-closed orphan host discovery combining:
 * 1. Supervisor-owned host ownership journal (`supervisor-hosts.jsonl` outside cloneDir),
 * 2. `data/quickstart.lock` live holder PID, and
 * 3. Trusted `lsof -nP +d <cloneDir> -F p` scan.
 * R10-04 (A2 #3): Returns ALL already-discovered host records alongside any scan errors so known live
 * hosts are ALWAYS verified & stopped even when a supplementary scan (e.g. `lsof`) fails/times out,
 * while preserving `ok: false` so unconfirmed cleanup keeps exit non-zero and preserves cloneDir.
 */
function defaultFindOrphanHosts(
  cloneDir: string,
  supervisorRecordPath: string,
  runScanCmd: (dir: string) => OrphanScanCmdResult = defaultRunOrphanScanCmd,
): { ok: boolean; records: OrphanHostRecord[]; errors: string[] } {
  const byPid = new Map<number, OrphanHostRecord>();
  const errors: string[] = [];
  const canonicalClone = canonicalDir(cloneDir);

  // 1. Supervisor-owned host journal (outside cloneDir, written immediately on spawn before quickstart.pid).
  const supervisorRead = readRegularFileNonBlocking(supervisorRecordPath, {
    maxBytes: 256 * 1024,
    requireSingleLink: true,
    requireCurrentUser: true,
  });
  if (supervisorRead.status === "error") {
    errors.push(`supervisor host record invalid: ${supervisorRead.error}`);
  } else if (supervisorRead.status === "ok") {
    for (const line of supervisorRead.text.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed) as unknown;
      } catch {
        errors.push("corrupt JSON in supervisor host record");
        continue;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        errors.push("malformed entry in supervisor host record");
        continue;
      }
      const row = parsed as { pid?: unknown; os_start_time?: unknown; cwd?: unknown; instance_id?: unknown };
      if (typeof row.pid !== "number" || !Number.isSafeInteger(row.pid) || row.pid <= 0) {
        errors.push("invalid pid in supervisor host record");
        continue;
      }
      if (typeof row.cwd !== "string" || row.cwd.trim().length === 0) {
        errors.push("missing cwd in supervisor host record");
        continue;
      }
      // R5-04: Filter strictly for records bound to THIS canonical clone directory!
      if (canonicalDir(row.cwd) !== canonicalClone) {
        continue;
      }
      if (row.pid !== process.pid && isPidAlive(row.pid)) {
        byPid.set(row.pid, {
          pid: row.pid,
          ...(typeof row.os_start_time === "string" && row.os_start_time.length > 0
            ? { os_start_time: row.os_start_time }
            : {}),
          ...(typeof row.instance_id === "string" && row.instance_id.trim().length > 0
            ? { instance_id: row.instance_id.trim() }
            : {}),
          fromSupervisor: true,
        });
      }
    }
  }

  // 2. Check data/quickstart.lock for a live holder PID (normal `<pid>:<token>` or `surviving:<pid>:<instanceId>`).
  const lockPath = join(cloneDir, "data", "quickstart.lock");
  const lockRead = readRegularFileNonBlocking(lockPath, { maxBytes: 4 * 1024 });
  if (lockRead.status === "error") {
    errors.push(`quickstart.lock invalid during orphan scan: ${lockRead.error}`);
  } else if (lockRead.status === "ok") {
    const parts = lockRead.text.trim().split(":");
    const isSurviving = parts[0] === "surviving";
    const rawPid = isSurviving ? (parts[1] ?? "") : (parts[0] ?? "");
    const lockInstance = isSurviving && typeof parts[2] === "string" && parts[2].trim().length > 0 ? parts[2].trim() : undefined;
    const p = Number(rawPid);
    if (Number.isSafeInteger(p) && p > 0 && p !== process.pid && isPidAlive(p) && !byPid.has(p)) {
      const bound = readCloneBoundIdentity(cloneDir, p);
      byPid.set(p, {
        pid: p,
        ...(bound.os_start_time ? { os_start_time: bound.os_start_time } : {}),
        ...(lockInstance ?? bound.instance_id ? { instance_id: lockInstance ?? bound.instance_id } : {}),
      });
    }
  }

  // 3. Scan live processes with open handles/cwd inside cloneDir via trusted lsof (fail closed on error/timeout!).
  if (existsSync(cloneDir)) {
    const res = runScanCmd(cloneDir);
    if (res.error || res.signal) {
      errors.push(`orphan scan command failed: ${res.error?.message ?? `signal ${String(res.signal)}`}`);
    } else if (res.status === null || res.status > 1 || (res.status === 1 && res.stderr.trim().length > 0)) {
      errors.push(`orphan scan command exited ${String(res.status)}: ${res.stderr.trim() || "error"}`);
    } else if (res.status === 0) {
      for (const rawLine of res.stdout.split(/\r?\n/)) {
        const line = rawLine.trim();
        if (line.startsWith("p")) {
          const p = Number(line.slice(1));
          if (Number.isSafeInteger(p) && p > 0 && p !== process.pid && isPidAlive(p) && !byPid.has(p)) {
            byPid.set(p, { pid: p });
          }
        }
      }
    }
  }

  return { ok: errors.length === 0, records: [...byPid.values()], errors };
}

/**
 * Execute an onboarding bash script in its own process group with a bounded shutdown state machine
 * decoupled from `child.on("close")`, so lingering descendants holding stdout/stderr open can never hang cleanup (A1-C7 / A2-C7).
 */
export function runBoundedOnboardingScript(args: {
  script: string;
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs: number;
  cleanupWaitMs?: number;
  pipeDrainMs?: number;
  onCancelRegister?: (cancelFn: () => void) => void;
  externalSigintHandled?: boolean;
}): Promise<OnboardingExecResult> {
  const cleanupWaitMs = args.cleanupWaitMs ?? 4000;
  const pipeDrainMs = args.pipeDrainMs ?? 250;
  return new Promise((resolve) => {
    const bashPath = resolveTrustedOnboardingTool("bash");
    if (!bashPath) {
      resolve({
        exitCode: 1,
        timedOut: false,
        sigint: false,
        stdout: "",
        stderr: "trusted bash binary not found in system directories\n",
        groupExited: true,
      });
      return;
    }
    const child = spawn(bashPath, ["-euo", "pipefail", "-c", args.script], {
      cwd: args.cwd,
      env: args.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let sigint = false;
    let shuttingDown = false;
    let settled = false;
    let pipeDrainTimer: number | undefined;

    const detachSigint = (): void => {
      if (args.externalSigintHandled) return;
      const proc = process as unknown as { off?: (ev: string, fn: () => void) => void };
      proc.off?.("SIGINT", onSigint);
    };

    const enterShutdown = (exitCodeHint: number | null, errMsg?: string): void => {
      if (shuttingDown) return;
      shuttingDown = true;
      clearTimeout(timer);
      if (pipeDrainTimer !== undefined) {
        clearTimeout(pipeDrainTimer);
        pipeDrainTimer = undefined;
      }
      detachSigint();
      const pgid = child.pid ?? 0;
      void terminateProcessGroupBounded(pgid, cleanupWaitMs).then((groupExited) => {
        if (settled) return;
        settled = true;
        try {
          child.stdout?.destroy?.();
          child.stderr?.destroy?.();
        } catch {
          // ignore
        }
        resolve({
          exitCode: sigint ? 130 : timedOut ? 1 : (exitCodeHint ?? 1),
          timedOut,
          sigint,
          stdout,
          stderr: errMsg ? `${stderr}${stderr.endsWith("\n") || stderr.length === 0 ? "" : "\n"}${errMsg}` : stderr,
          groupExited,
        });
      });
    };

    const onSigint = (): void => {
      sigint = true;
      enterShutdown(130);
    };
    if (args.onCancelRegister) {
      args.onCancelRegister(onSigint);
    }
    if (!args.externalSigintHandled) {
      process.once("SIGINT", onSigint);
    }

    const timer = setTimeout(() => {
      timedOut = true;
      enterShutdown(1);
    }, Math.max(50, args.timeoutMs));

    child.stdout?.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr?.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("exit", (code) => {
      if (shuttingDown) return;
      // Allow a short drain window for stdio close; if a lingering descendant holds pipe fds open, force bounded shutdown!
      pipeDrainTimer = setTimeout(() => {
        enterShutdown(code ?? 1);
      }, pipeDrainMs) as unknown as number;
    });
    child.on("close", (code) => {
      enterShutdown(code ?? 1);
    });
    child.on("error", (err) => {
      enterShutdown(1, err.message);
    });
  });
}

function defaultExecScript(args: {
  script: string;
  cwd: string;
  env: Record<string, string | undefined>;
  timeoutMs: number;
}): Promise<OnboardingExecResult> {
  return runBoundedOnboardingScript(args);
}

function collectKnownSecrets(cloneDir: string, keyEnvValue?: string): string[] {
  const secrets = new Set<string>();
  if (typeof keyEnvValue === "string" && keyEnvValue.length > 0) {
    secrets.add(keyEnvValue);
  }
  // R9-02 (A1 #2): Read clone `.env` via dirfd-anchored non-blocking bounded regular-file reader
  // so a malicious FIFO/symlink/oversized file NEVER blocks failure redaction, host stop, or Compose teardown!
  const envRead = readRegularFileAnchored(cloneDir, ".env", { maxBytes: 256 * 1024 });
  if (envRead.status === "ok") {
    try {
      const parsed = parseEnvFile(envRead.text);
      for (const k of CLONE_SECRET_KEYS) {
        const val = parsed[k];
        if (typeof val === "string" && val.length > 0) secrets.add(val);
      }
    } catch {
      // ignore unparseable .env
    }
  }
  return [...secrets];
}

function parseQuickstartPidFile(pidFile: string): { ok: true; pid: number } | { ok: false; error: string } {
  const readRes = readRegularFileNonBlocking(pidFile, { maxBytes: 64 * 1024 });
  if (readRes.status === "missing") {
    return { ok: false, error: "quickstart.pid missing" };
  }
  if (readRes.status === "error") {
    return { ok: false, error: `quickstart.pid invalid: ${readRes.error}` };
  }
  const raw = readRes.text.trim();
  if (raw.length === 0) {
    return { ok: false, error: "quickstart.pid is empty or corrupted" };
  }
  if (raw.startsWith("{")) {
    try {
      const parsed = JSON.parse(raw) as { pid?: unknown };
      if (typeof parsed.pid === "number" && Number.isSafeInteger(parsed.pid) && parsed.pid > 0) {
        return { ok: true, pid: parsed.pid };
      }
    } catch {
      return { ok: false, error: "quickstart.pid JSON is corrupted" };
    }
    return { ok: false, error: "quickstart.pid JSON missing positive integer pid" };
  }
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num <= 0) {
    return { ok: false, error: "quickstart.pid is corrupted or unparseable" };
  }
  return { ok: true, pid: num };
}

/** Run the complete C8-ONB-01 onboarding timer with unified deadline and verified cleanup on every exit path. */
export async function runOnboardingCheck(opts: OnboardingCheckOptions): Promise<OnboardingCheckResult> {
  if (!opts.offline && opts.keyEnvName && !ALLOWED_KEY_ENV_NAMES.has(opts.keyEnvName)) {
    return {
      exitCode: 2,
      stdout: "",
      stderr: `invalid --key-env ${opts.keyEnvName}: only ${[...ALLOWED_KEY_ENV_NAMES].join(", ")} are allowed\n`,
      elapsedSeconds: 0,
    };
  }

  const readmeText = opts.readmeText ?? readFileSync(join(opts.repoDir, "README.md"), "utf8");
  const validation = validateOnboardingReadme(readmeText);
  if (!validation.ok || !validation.script) {
    const safeValErr = redact(
      validation.error ?? "invalid onboarding",
      opts.keyEnvValue ? [opts.keyEnvValue] : [],
    ).text;
    return { exitCode: 1, stdout: "", stderr: `${safeValErr}\n`, elapsedSeconds: 0 };
  }

  const nowMs = opts.nowMs ?? (() => Date.now());
  const startMs = nowMs();
  const limitS = opts.limitS ?? DEFAULT_LIMIT_S;
  const deadlineMs = startMs + limitS * 1000;

  const workRoot = mkdtempSync(join(tmpdir(), "cimedic-onb-"));
  chmodSync(workRoot, 0o700);
  const cloneDir = join(workRoot, "repo");
  const homeDir = join(workRoot, "home");
  const gitHomeDir = join(workRoot, "git-home");
  const tmpSub = join(workRoot, "tmp");
  const cacheDir = opts.npmCacheDir ?? join(workRoot, "npm-cache");
  const supervisorRecordPath = join(workRoot, "supervisor-hosts.jsonl");
  mkdirSync(homeDir, { recursive: true });
  mkdirSync(gitHomeDir, { recursive: true });
  chmodSync(gitHomeDir, 0o700);
  mkdirSync(tmpSub, { recursive: true });
  mkdirSync(cacheDir, { recursive: true });

  const composeProject = `cimedic-onb-${String(process.pid)}-${String(startMs)}`;
  const minimalEnv: Record<string, string> = {
    ...buildMinimalOnboardingEnv({
      pathEnv: opts.pathEnv ?? "/usr/local/bin:/usr/bin:/bin",
      langEnv: opts.langEnv ?? "C.UTF-8",
      tmpDir: tmpSub,
      homeDir,
      npmCacheDir: cacheDir,
      composeProject,
      offline: opts.offline === true,
      ...(opts.keyEnvName ? { keyEnvName: opts.keyEnvName } : {}),
      ...(opts.keyEnvValue ? { keyEnvValue: opts.keyEnvValue } : {}),
    }),
    CIMEDIC_SUPERVISOR_HOST_RECORD: supervisorRecordPath,
  };
  // R11-04 (A1 Imp #1): Cleanup subprocesses (quickstart --stop, orphan stop, docker compose down -v)
  // NEVER receive online model API keys, supervisor journal path, or caller-injected writable PATH entries.
  const cleanupEnv: Record<string, string> = {
    PATH: TRUSTED_CLEANUP_PATH,
    LANG: opts.langEnv ?? "C.UTF-8",
    LC_ALL: "C.UTF-8",
    TMPDIR: tmpSub,
    HOME: homeDir,
    COMPOSE_PROJECT_NAME: composeProject,
  };

  const cloneRepo =
    opts.cloneRepo ??
    ((srcDir: string, destDir: string, timeoutMs: number) =>
      defaultCloneRepo(srcDir, destDir, timeoutMs, { gitHomeDir, tmpDir: tmpSub }));
  const cleanupCompose = opts.cleanupCompose ?? defaultCleanupCompose;
  const readIdentity = opts.readProcessIdentity ?? defaultReadProcessIdentity;
  const runScanCmd = opts.runOrphanScanCmd ?? defaultRunOrphanScanCmd;

  // Full-lifecycle SIGINT handler: covers clone -> script -> host stop -> orphan sweep -> compose down -v -> workRoot rm,
  // and is ONLY unregistered in the outermost finally AFTER all cleanup completes (A1-C7 / A2-C4).
  let sigintReceived = false;
  let cancelActiveScript: (() => void) | null = null;
  const onLifecycleSigint = (): void => {
    sigintReceived = true;
    cancelActiveScript?.();
  };
  const procSignals = process as unknown as {
    on?: (ev: "SIGINT", fn: () => void) => void;
    off?: (ev: "SIGINT", fn: () => void) => void;
  };
  procSignals.on?.("SIGINT", onLifecycleSigint);

  const execScript =
    opts.execScript ??
    ((execArgs: { script: string; cwd: string; env: Record<string, string | undefined>; timeoutMs: number }) =>
      runBoundedOnboardingScript({
        ...execArgs,
        externalSigintHandled: true,
        onCancelRegister: (fn) => {
          cancelActiveScript = fn;
          if (sigintReceived) fn();
        },
      }));

  let outcome: OnboardingCheckResult = { exitCode: 1, stdout: "", stderr: "ONBOARDING FAIL\n", elapsedSeconds: 0 };
  let execGroupExited = true;

  try {
    try {
      const remainingForClone = deadlineMs - nowMs();
      if (sigintReceived) {
        const elapsed = Math.max(0, Math.round((nowMs() - startMs) / 1000));
        outcome = { exitCode: 130, stdout: "", stderr: "ONBOARDING FAIL sigint\n", elapsedSeconds: elapsed };
      } else if (remainingForClone <= 0) {
        outcome = { exitCode: 1, stdout: "", stderr: "ONBOARDING FAIL timeout\n", elapsedSeconds: limitS };
      } else {
        cloneRepo(opts.repoDir, cloneDir, remainingForClone);
        const remainingForScript = deadlineMs - nowMs();
        if (sigintReceived) {
          const elapsed = Math.max(0, Math.round((nowMs() - startMs) / 1000));
          outcome = { exitCode: 130, stdout: "", stderr: "ONBOARDING FAIL sigint\n", elapsedSeconds: elapsed };
        } else if (remainingForScript <= 0) {
          const elapsed = Math.max(0, Math.round((nowMs() - startMs) / 1000));
          outcome = { exitCode: 1, stdout: "", stderr: "ONBOARDING FAIL timeout\n", elapsedSeconds: elapsed };
        } else {
          const execRes = await execScript({
            script: validation.script,
            cwd: cloneDir,
            env: minimalEnv,
            timeoutMs: remainingForScript,
          });
          cancelActiveScript = null;
          if (execRes.groupExited === false) {
            execGroupExited = false;
          }
          const elapsedSeconds = Math.max(0, Math.round((nowMs() - startMs) / 1000));
          if (execRes.sigint || sigintReceived) {
            outcome = { exitCode: 130, stdout: "", stderr: "ONBOARDING FAIL sigint\n", elapsedSeconds };
          } else if (execRes.timedOut || nowMs() > deadlineMs) {
            outcome = { exitCode: 1, stdout: "", stderr: "ONBOARDING FAIL timeout\n", elapsedSeconds };
          } else if (execRes.exitCode !== 0) {
            const safeStderr = redact(execRes.stderr, collectKnownSecrets(cloneDir, opts.keyEnvValue)).text;
            outcome = {
              exitCode: 1,
              stdout: "",
              stderr: `ONBOARDING FAIL (exit ${String(execRes.exitCode)})\n${safeStderr}`,
              elapsedSeconds,
            };
          } else {
            outcome = {
              exitCode: 0,
              stdout: `ONBOARDING PASS ${String(elapsedSeconds)}s\n`,
              stderr: "",
              elapsedSeconds,
            };
          }
        }
      }
    } catch (err) {
      cancelActiveScript = null;
      const elapsedSeconds = Math.max(0, Math.round((nowMs() - startMs) / 1000));
      const msg = err instanceof Error ? err.message : "onboarding failed";
      const safeMsg = redact(msg, collectKnownSecrets(cloneDir, opts.keyEnvValue)).text;
      outcome = {
        exitCode: sigintReceived ? 130 : 1,
        stdout: "",
        stderr: sigintReceived ? "ONBOARDING FAIL sigint\n" : `ONBOARDING FAIL: ${safeMsg}\n`,
        elapsedSeconds,
      };
    }

    // Verified cleanup: isolate host stop, orphan host sweep, and compose teardown in separate try/catch blocks
    // so failure in one NEVER skips the others; preserve clone on ANY unconfirmed cleanup or discovery failure (A1-C7 / A2-C4).
    const cleanupErrors: string[] = [];
    if (!execGroupExited) {
      cleanupErrors.push("script process group did not exit cleanly");
    }
    const handledHostPids = new Set<number>();
    const pendingPidStopErrors = new Map<number, string>();
    const pidFile = join(cloneDir, "data", "quickstart.pid");
    const metaFile = join(cloneDir, "data", "quickstart.meta.json");
    if (isSymlinkPath(pidFile) || existsSync(pidFile)) {
      const parsedPid = parseQuickstartPidFile(pidFile);
      if (!parsedPid.ok) {
        cleanupErrors.push(parsedPid.error);
      } else {
        try {
          const stopped = opts.stopHostPid
            ? await opts.stopHostPid(parsedPid.pid, cloneDir, cleanupEnv)
            : await defaultStopHostPid(parsedPid.pid, cloneDir, cleanupEnv, undefined, readIdentity);
          // R8-01 (A1 #5): Record in `handledHostPids` ONLY after confirmed exit (`ESRCH`), so valid
          // supervisor logs can still take over and stop the host if corrupt metadata broke pidfile stop!
          if (stopped !== false && !isPidAlive(parsedPid.pid)) {
            handledHostPids.add(parsedPid.pid);
          } else {
            pendingPidStopErrors.set(parsedPid.pid, `host pid ${String(parsedPid.pid)} did not stop cleanly`);
          }
        } catch (err) {
          pendingPidStopErrors.set(
            parsedPid.pid,
            `host pid ${String(parsedPid.pid)} stop threw: ${err instanceof Error ? err.message : "unknown"}`,
          );
        }
      }
    } else if (isSymlinkPath(metaFile) || existsSync(metaFile)) {
      cleanupErrors.push("quickstart.meta.json present without quickstart.pid");
    }

    // Sweep any detached orphan host spawned before quickstart.pid was published (fail-closed on discovery error,
    // while ALWAYS stopping every verified host already discovered in supervisor journal / lockfile, R10-04!).
    try {
      const discovered: { ok: boolean; records: OrphanHostRecord[]; errors: string[] } = opts.findOrphanHosts
        ? { ok: true, records: opts.findOrphanHosts(cloneDir).map((pid) => ({ pid })), errors: [] }
        : defaultFindOrphanHosts(cloneDir, supervisorRecordPath, runScanCmd);
      for (const rec of discovered.records) {
        if (handledHostPids.has(rec.pid)) continue;
        try {
          const stopped = opts.stopHostPid
            ? await opts.stopHostPid(rec.pid, cloneDir, cleanupEnv)
            : await defaultStopHostPid(rec.pid, cloneDir, cleanupEnv, rec, readIdentity);
          if (stopped !== false && !isPidAlive(rec.pid)) {
            handledHostPids.add(rec.pid);
            pendingPidStopErrors.delete(rec.pid);
          } else {
            cleanupErrors.push(`orphan host pid ${String(rec.pid)} did not stop cleanly`);
          }
        } catch (err) {
          cleanupErrors.push(
            `orphan host pid ${String(rec.pid)} stop threw: ${err instanceof Error ? err.message : "unknown"}`,
          );
        }
      }
      if (!discovered.ok || discovered.errors.length > 0) {
        for (const errMsg of discovered.errors) {
          cleanupErrors.push(`orphan host discovery failed: ${errMsg}`);
        }
      }
    } catch (err) {
      cleanupErrors.push(`orphan host discovery threw: ${err instanceof Error ? err.message : "unknown"}`);
    }

    for (const errMsg of pendingPidStopErrors.values()) {
      cleanupErrors.push(errMsg);
    }

    try {
      const composeRes = await cleanupCompose(cloneDir, composeProject, cleanupEnv);
      if (composeRes && composeRes.status !== 0) {
        cleanupErrors.push(`compose down -v failed (exit ${String(composeRes.status)}): ${composeRes.stderr ?? ""}`.trim());
      }
    } catch (err) {
      cleanupErrors.push(`compose down -v threw: ${err instanceof Error ? err.message : "unknown"}`);
    }

    if (sigintReceived && outcome.exitCode !== 130) {
      outcome = {
        exitCode: 130,
        stdout: "",
        stderr: `${outcome.stderr}ONBOARDING FAIL sigint\n`,
        elapsedSeconds: Math.max(0, Math.round((nowMs() - startMs) / 1000)),
      };
    }

    if (cleanupErrors.length > 0) {
      const knownSecrets = collectKnownSecrets(cloneDir, opts.keyEnvValue);
      const scrubErrs = scrubCloneSecretsOnPreservedFailure(cloneDir);
      if (scrubErrs.length > 0) {
        cleanupErrors.push(...scrubErrs);
      }
      const safeCleanupErr = redact(cleanupErrors.join("; "), knownSecrets).text;
      return {
        exitCode: outcome.exitCode === 130 ? 130 : 1,
        stdout: "",
        stderr: `${outcome.stderr}ONBOARDING FAIL cleanup failed (${safeCleanupErr}); clone preserved at ${cloneDir}\n`,
        elapsedSeconds: outcome.elapsedSeconds,
      };
    }

    rmSync(workRoot, { recursive: true, force: true });
    return outcome;
  } finally {
    procSignals.off?.("SIGINT", onLifecycleSigint);
  }
}
