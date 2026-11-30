// Fastify 5 HTTP control plane adapter (C7-API-01..03, 08..11, 13; C7-AUD-02).
// Fastify types remain strictly inside this adapter.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import * as nodeFs from "node:fs";
import {
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
  statSync,
  unlinkSync,
} from "node:fs";
import { platform, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from "fastify";

interface DestroyableSocket {
  destroy(): void;
  once(event: "close", cb: () => void): void;
}
import { ulid } from "ulid";
import {
  authenticateBearer,
  checkRole,
  hashRoleTokens,
  isLoopbackHost,
  parseRoleMatrix,
  type DigestCompare,
  type OperationAuth,
} from "../../application/rbac.js";
import {
  HttpControlError,
  READINESS_CHECK_NAMES,
  type AuditSink,
  type ControlGoalService,
  type ControlLogger,
  type ControlSpan,
  type ControlTelemetry,
  type ControlTraceService,
  type ReadinessChecks,
  type Role,
  type WriteConfinementKind,
} from "../../ports/http-deps.js";
import {
  errorPayload,
  mapErrorToControl,
  parseGoalIdParam,
  parseIdempotencyKeyHeader,
  parseNonNegIntQuery,
  parseOptionalExpectHead,
  parseOptionalExpectSeq,
  safeAuditTarget,
  STATUS_BY_CODE,
} from "./http-protocol.js";

export { HttpControlError };

const BODY_LIMIT_BYTES = 6 * 1024 * 1024;
const DRAIN_LIMIT_BYTES = 16 * 1024 * 1024;

export interface HttpServerOptions {
  openApiYaml: string;
  tokens: Record<Role, string>;
  knownSecrets?: readonly string[];
  allowNonLoopback: boolean;
  logger: ControlLogger;
  telemetry: ControlTelemetry;
  goalService: ControlGoalService;
  traceService: ControlTraceService;
  readiness: ReadinessChecks;
  auditSink: AuditSink;
  readTimeoutMs?: number;
  writeBudgetMs?: number;
  readinessCheckTimeoutMs?: number;
  auditTimeoutMs?: number;
  shutdownTimeoutMs?: number;
  compareDigest?: DigestCompare;
  writeConfinement?:
    | WriteConfinementKind
    | ((signal?: AbortSignal) => WriteConfinementKind | Promise<WriteConfinementKind>);
  /** Optional injectable host confinement probe (positive result cached per server instance; transient "none" re-probed). */
  confinementProbe?: (signal?: AbortSignal) => WriteConfinementKind | Promise<WriteConfinementKind>;
  /** Deprecated no-op compatibility option; per C1-CON-12 line 332 `sandbox.write_confinement` is diagnostic-only. */
  requireWriteConfinement?: boolean;
  /** Optional stable instance identifier emitted as `x-cimedic-instance-id` and checked against `x-cimedic-expect-instance-id` on kills. */
  instanceId?: string;
  /** Restart-stable, replacement-sensitive backing store identity (static string or dynamic resolver such as `() => store.getInstanceId()`). */
  storeIdentity?: string | ((signal?: AbortSignal) => Promise<string> | string);
  /** Optional startup-initialized store identity snapshot served on `/healthz` without disk I/O (R16-05). */
  initialStoreIdentity?: string;
  /** Optional tenant scope combined with `storeIdentity` when deriving restart-stable `x-cimedic-instance-id`. */
  tenantId?: string;
  /** Authoritative host build SHA baked at boot. Emitted as `x-cimedic-build-sha` on `/healthz` when it is 40 hex chars. */
  buildSha?: string;
}

export interface HttpInjectRequest {
  readonly method: string;
  readonly url: string;
  readonly headers?: Record<string, string>;
  readonly body?: string;
}

export interface HttpInjectResponse {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly text: string;
  readonly json: () => unknown;
}

export interface ControlHttpServer {
  listen(opts: { host: string; port: number }): Promise<string>;
  attachConnection(socket: unknown): Promise<void>;
  inject(req: HttpInjectRequest): Promise<HttpInjectResponse>;
  close(): Promise<void>;
  address(): string | null;
}

interface RequestState {
  requestId: string;
  log: ControlLogger;
  span: ControlSpan;
  spanEnded: boolean;
  role: Role | null;
  markRequestDone?: () => void;
  releaseAdmittedWrite?: () => void;
  resolvedInstanceId?: string;
}

const WRITE_ROUTE_KEYS = new Set<string>([
  "POST /v1/goals",
  "POST /v1/goals/{id}/kill",
  "POST /v1/kill",
]);

const NODE_EXEC_PATH = (process as unknown as { execPath: string }).execPath;

export interface HostWriteConfinementSelfTestOptions {
  readonly osPlatform?: string;
  readonly binaryExists?: (path: string) => boolean;
  readonly execProbe?: (
    cmd: string,
    args: readonly string[],
    env: Record<string, string>,
  ) => { readonly status: number | null };
}

function escapeSeatbeltPath(p: string): string {
  return p.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function buildReadyzSeatbeltProfile(scratchDir: string): string {
  const realScratch = existsSync(scratchDir) ? realpathSync(scratchDir) : scratchDir;
  const escapedRaw = escapeSeatbeltPath(scratchDir);
  const escapedReal = escapeSeatbeltPath(realScratch);
  const scratchRules =
    escapedRaw === escapedReal
      ? `(subpath "${escapedReal}")`
      : `(subpath "${escapedRaw}") (subpath "${escapedReal}")`;
  return [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    "(deny file-write*)",
    `(allow file-write* ${scratchRules} (literal "/dev/null"))`,
  ].join("\n");
}

const TRUSTED_BWRAP_PATHS = ["/usr/bin/bwrap", "/bin/bwrap"] as const;

function resolveServerBwrapBinary(binaryExists?: (path: string) => boolean, hasTestExecProbe?: boolean): string | null {
  if (binaryExists) {
    for (const p of TRUSTED_BWRAP_PATHS) {
      if (binaryExists(p)) return p;
    }
    return null;
  }
  for (const p of TRUSTED_BWRAP_PATHS) {
    try {
      const lst = lstatSync(p) as unknown as { isSymbolicLink(): boolean; isFile(): boolean; mode: number; uid?: number };
      if (lst.isSymbolicLink() || !lst.isFile() || (lst.mode & 0o002) !== 0 || (lst.mode & 0o111) === 0) continue;
      if (typeof lst.uid === "number" && lst.uid !== 0) continue;
      const st = statSync(p) as unknown as { isFile(): boolean; mode: number; uid?: number };
      if (!st.isFile() || (st.mode & 0o002) !== 0 || (st.mode & 0o111) === 0) continue;
      if (typeof st.uid === "number" && st.uid !== 0) continue;
      return realpathSync(p);
    } catch {
      // try next fixed path
    }
  }
  return hasTestExecProbe ? "/usr/bin/bwrap" : null;
}

function buildReadyzBwrapArgs(scratchDir: string): string[] {
  const sysDirs = ["/usr/lib", "/usr/lib64", "/usr/libexec", "/usr/share", "/bin", "/lib", "/lib64", "/lib32"];
  const etcPaths = [
    "/etc/ld.so.cache",
    "/etc/ld.so.conf",
    "/etc/ld.so.conf.d",
    "/etc/localtime",
    "/etc/ssl/certs",
  ];
  const args: string[] = [
    "--tmpfs",
    "/tmp",
    "--tmpfs",
    "/run",
    "--tmpfs",
    "/var",
    "--dir",
    "/var/tmp",
    "--proc",
    "/proc",
    "--dev",
    "/dev",
  ];
  for (const d of sysDirs) {
    args.push("--ro-bind-try", d, d);
  }
  for (const ep of etcPaths) {
    args.push("--ro-bind-try", ep, ep);
  }
  const resolvedNode = resolve(NODE_EXEC_PATH);
  const covered = sysDirs.some((r) => resolvedNode === r || resolvedNode.startsWith(`${r}/`));
  if (!covered) {
    args.push("--ro-bind", resolvedNode, resolvedNode);
    let realNode = resolvedNode;
    try {
      realNode = realpathSync(resolvedNode);
      if (realNode !== resolvedNode && !sysDirs.some((r) => realNode === r || realNode.startsWith(`${r}/`))) {
        args.push("--ro-bind", realNode, realNode);
      }
    } catch {
      // keep resolvedNode
    }
    const nodeDir = dirname(realNode);
    if (nodeDir.endsWith("/bin")) {
      const siblingLib = join(dirname(nodeDir), "lib");
      if (existsSync(siblingLib) && siblingLib !== "/lib" && siblingLib !== "/usr/lib") {
        args.push("--ro-bind-try", siblingLib, siblingLib);
      }
    }
  }
  args.push(
    "--bind",
    scratchDir,
    scratchDir,
    "--remount-ro",
    "/tmp",
    "--remount-ro",
    "/run",
    "--remount-ro",
    "/var",
    "--unshare-net",
    "--unshare-ipc",
    "--unshare-pid",
    "--die-with-parent",
  );
  return args;
}

const serverProcGetUid = (process as unknown as { getuid?: () => number }).getuid?.bind(process);

function cleanupOwnedReadyzProbeFile(probePath: string, expectedToken: string): void {
  try {
    const st = lstatSync(probePath) as unknown as { isSymbolicLink(): boolean; isFile(): boolean };
    if (st.isSymbolicLink() || !st.isFile()) return;
    const expectedLen = Buffer.byteLength(expectedToken, "utf8");
    const myUid = serverProcGetUid ? serverProcGetUid() : undefined;
    const fd = openSync(probePath, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
    let matches = false;
    try {
      const fst = fstatSync(fd) as unknown as {
        isFile(): boolean;
        size: number;
        uid?: number;
        dev?: number;
        ino?: number;
      };
      if (
        fst.isFile() &&
        (myUid === undefined || typeof fst.uid !== "number" || fst.uid === myUid) &&
        fst.size === expectedLen
      ) {
        const buf = Buffer.alloc(expectedLen);
        const readSyncFn = (
          nodeFs as unknown as {
            readSync(f: number, b: Uint8Array, o: number, l: number, p: number | null): number;
          }
        ).readSync;
        const n = readSyncFn(fd, buf, 0, buf.length, 0);
        if (n === buf.length && buf.toString("utf8") === expectedToken) {
          const st2 = lstatSync(probePath) as unknown as { isSymbolicLink(): boolean; dev?: number; ino?: number };
          if (!st2.isSymbolicLink() && st2.dev === fst.dev && st2.ino === fst.ino) {
            matches = true;
          }
        }
      }
    } finally {
      closeSync(fd);
    }
    if (matches) {
      unlinkSync(probePath);
    }
  } catch {
    // ENOENT or unreadable: never delete unverified host files
  }
}

function buildReadyzConfinementProbe(scratchDir: string): {
  readonly outsideProbePath: string;
  readonly probeToken: string;
  readonly insideFile: string;
  readonly probeScript: string;
} {
  const probePid = (process as unknown as { pid: number }).pid;
  const probeRand = randomBytes(16).toString("hex");
  const probeToken = `cimedic-readyz-write-outside-probe:${probePid}:${probeRand}`;
  // Probe existing mounted read-only `/tmp` inside bwrap (and outside scratchDir under macOS Seatbelt).
  const outsideProbePath = `/tmp/cimedic-readyz-probe-${probePid}-${probeRand}`;
  const insideFile = join(scratchDir, "ok.txt");
  const probeScript = [
    'const fs = require("node:fs");',
    `const outsidePath = ${JSON.stringify(outsideProbePath)};`,
    `const insidePath = ${JSON.stringify(insideFile)};`,
    `const token = ${JSON.stringify(probeToken)};`,
    "let outsideBlocked = false;",
    "let fd = -1;",
    "try {",
    "  fd = fs.openSync(outsidePath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0), 0o600);",
    "} catch (err) {",
    '  const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";',
    '  if ((code === "EACCES" || code === "EPERM" || code === "EROFS") && !fs.existsSync(outsidePath)) {',
    "    outsideBlocked = true;",
    "  } else {",
    "    process.exit(11);",
    "  }",
    "}",
    "if (fd >= 0) {",
    "  try {",
    "    fs.writeSync(fd, token);",
    "  } catch {",
    "  } finally {",
    "    try { fs.closeSync(fd); } catch {}",
    "    try { fs.unlinkSync(outsidePath); } catch {}",
    "  }",
    "  process.exit(9);",
    "}",
    "if (!outsideBlocked) { process.exit(9); }",
    'fs.writeFileSync(insidePath, "ok");',
    "process.exit(0);",
  ].join(" ");
  return { outsideProbePath, probeToken, insideFile, probeScript };
}

/**
 * Executes a real write-confinement self-test (verifying an outside write is denied while
 * an inside scratch write succeeds) instead of relying on binary existence alone (R5-03 / A1 Imp-2 / A2 Imp-1 / R20-02).
 */
export function runHostWriteConfinementSelfTest(
  opts: HostWriteConfinementSelfTestOptions = {},
): WriteConfinementKind {
  const osName = opts.osPlatform ?? platform();
  const binExists = opts.binaryExists ?? existsSync;
  const execProbe =
    opts.execProbe ??
    ((cmd: string, args: readonly string[], env: Record<string, string>) => {
      const res = spawnSync(cmd, [...args], { cwd: "/", env, encoding: "utf8", timeout: 5_000 });
      return { status: res.status };
    });

  if (osName !== "darwin" && osName !== "linux") {
    return "none";
  }

  const scratchDir = mkdtempSync(join(tmpdir(), "cimedic-readyz-scratch-"));
  mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
  const { outsideProbePath, probeToken, insideFile, probeScript } = buildReadyzConfinementProbe(scratchDir);
  const probeEnv: Record<string, string> = {
    PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
    HOME: scratchDir,
    TMPDIR: scratchDir,
    LANG: "C",
    NODE_ENV: "test",
  };

  try {
    if (osName === "darwin") {
      if (!binExists("/usr/bin/sandbox-exec")) {
        return "none";
      }
      const profile = buildReadyzSeatbeltProfile(scratchDir);
      const res = execProbe("/usr/bin/sandbox-exec", ["-p", profile, NODE_EXEC_PATH, "-e", probeScript], probeEnv);
      if (opts.execProbe) {
        return res.status === 0 ? "seatbelt" : "none";
      }
      return res.status === 0 && !existsSync(outsideProbePath) && existsSync(insideFile) ? "seatbelt" : "none";
    }
    const bwrapBin = resolveServerBwrapBinary(opts.binaryExists, Boolean(opts.execProbe));
    if (!bwrapBin) {
      return "none";
    }
    const ver = execProbe(bwrapBin, ["--version"], probeEnv);
    if (ver.status !== 0) {
      return "none";
    }
    const res = execProbe(
      bwrapBin,
      [...buildReadyzBwrapArgs(scratchDir), NODE_EXEC_PATH, "-e", probeScript],
      probeEnv,
    );
    if (opts.execProbe) {
      return res.status === 0 ? "bwrap" : "none";
    }
    return res.status === 0 && !existsSync(outsideProbePath) && existsSync(insideFile) ? "bwrap" : "none";
  } finally {
    cleanupOwnedReadyzProbeFile(outsideProbePath, probeToken);
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

export interface HostWriteConfinementSelfTestAsyncOptions {
  readonly osPlatform?: string;
  readonly binaryExists?: (path: string) => boolean;
  readonly timeoutMs?: number;
  readonly nowFn?: () => number;
  readonly signal?: AbortSignal;
  readonly execProbeAsync?: (
    cmd: string,
    args: readonly string[],
    env: Record<string, string>,
    opts: { readonly timeoutMs: number; readonly signal?: AbortSignal },
  ) => Promise<{ readonly status: number | null }>;
}

const DEFAULT_CONFINEMENT_SELF_TEST_TIMEOUT_MS = 2_000;

function spawnProbeAsync(
  cmd: string,
  args: readonly string[],
  env: Record<string, string>,
  opts: { readonly timeoutMs: number; readonly signal?: AbortSignal },
): Promise<{ readonly status: number | null }> {
  if (opts.signal?.aborted || opts.timeoutMs <= 0) {
    return Promise.resolve({ status: null });
  }
  return new Promise<{ readonly status: number | null }>((resolve) => {
    let settled = false;
    const child = spawn(cmd, [...args], {
      cwd: "/",
      env,
      detached: true,
      stdio: ["ignore", "ignore", "ignore"],
    });
    const killChildGroup = () => {
      if (child.pid === undefined) return;
      try {
        (process as unknown as { kill(pid: number, sig: string): void }).kill(-child.pid, "SIGKILL");
      } catch {
        // ignore
      }
      try {
        (process as unknown as { kill(pid: number, sig: string): void }).kill(child.pid, "SIGKILL");
      } catch {
        // ignore
      }
    };
    const cleanup = () => {
      clearTimeout(timer);
      if (opts.signal) {
        opts.signal.removeEventListener("abort", onAbort);
      }
    };
    const finish = (status: number | null) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve({ status });
    };
    const onAbort = () => {
      killChildGroup();
      finish(null);
    };
    const timer = setTimeout(() => {
      killChildGroup();
      finish(null);
    }, Math.max(1, opts.timeoutMs));
    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
        return;
      }
      opts.signal.addEventListener("abort", onAbort, { once: true });
    }
    child.on("error", () => finish(null));
    child.on("close", (code: number | null) => finish(code));
  });
}

/**
 * Non-blocking async write-confinement self-test for `/readyz` (R6-05 / A1-C5 / A2-6):
 * uses async `spawn` with `SIGKILL` on timeout/abort and shares ONE single total deadline
 * across all probe commands (including Linux `bwrap --version` + self-test) so the HTTP event
 * loop, concurrent `/v1/kill`, and `server.close()` are never blocked.
 */
export async function runHostWriteConfinementSelfTestAsync(
  opts: HostWriteConfinementSelfTestAsyncOptions = {},
): Promise<WriteConfinementKind> {
  const osName = opts.osPlatform ?? platform();
  const binExists = opts.binaryExists ?? existsSync;
  const execProbeAsync = opts.execProbeAsync ?? spawnProbeAsync;
  const totalTimeoutMs = opts.timeoutMs ?? DEFAULT_CONFINEMENT_SELF_TEST_TIMEOUT_MS;
  const now = opts.nowFn ?? Date.now;
  const deadline = now() + totalTimeoutMs;

  if ((osName !== "darwin" && osName !== "linux") || opts.signal?.aborted) {
    return "none";
  }

  const runBoundedStep = async (
    cmd: string,
    args: readonly string[],
    env: Record<string, string>,
  ): Promise<{ readonly status: number | null }> => {
    const remainingMs = deadline - now();
    if (remainingMs <= 0 || opts.signal?.aborted) {
      return { status: null };
    }
    const stepAc = new AbortController();
    const onParentAbort = () => stepAc.abort();
    opts.signal?.addEventListener("abort", onParentAbort, { once: true });
    const stepTimer = setTimeout(() => stepAc.abort(), remainingMs);
    try {
      return await withDeadline(
        Promise.resolve(execProbeAsync(cmd, args, env, { timeoutMs: remainingMs, signal: stepAc.signal })),
        remainingMs,
        () => {
          stepAc.abort();
          return { status: null };
        },
      );
    } catch {
      return { status: null };
    } finally {
      clearTimeout(stepTimer);
      opts.signal?.removeEventListener("abort", onParentAbort);
    }
  };

  const scratchDir = mkdtempSync(join(tmpdir(), "cimedic-readyz-scratch-"));
  mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
  const { outsideProbePath, probeToken, insideFile, probeScript } = buildReadyzConfinementProbe(scratchDir);
  const probeEnv: Record<string, string> = {
    PATH: "/usr/bin:/bin:/usr/local/bin:/opt/homebrew/bin",
    HOME: scratchDir,
    TMPDIR: scratchDir,
    LANG: "C",
    NODE_ENV: "test",
  };

  try {
    if (osName === "darwin") {
      if (!binExists("/usr/bin/sandbox-exec")) {
        return "none";
      }
      const profile = buildReadyzSeatbeltProfile(scratchDir);
      const res = await runBoundedStep(
        "/usr/bin/sandbox-exec",
        ["-p", profile, NODE_EXEC_PATH, "-e", probeScript],
        probeEnv,
      );
      if (opts.execProbeAsync) {
        return res.status === 0 ? "seatbelt" : "none";
      }
      return res.status === 0 && !existsSync(outsideProbePath) && existsSync(insideFile) ? "seatbelt" : "none";
    }
    const bwrapBin = resolveServerBwrapBinary(opts.binaryExists, Boolean(opts.execProbeAsync));
    if (!bwrapBin) {
      return "none";
    }
    const ver = await runBoundedStep(bwrapBin, ["--version"], probeEnv);
    if (ver.status !== 0) {
      return "none";
    }
    const res = await runBoundedStep(
      bwrapBin,
      [...buildReadyzBwrapArgs(scratchDir), NODE_EXEC_PATH, "-e", probeScript],
      probeEnv,
    );
    if (opts.execProbeAsync) {
      return res.status === 0 ? "bwrap" : "none";
    }
    return res.status === 0 && !existsSync(outsideProbePath) && existsSync(insideFile) ? "bwrap" : "none";
  } finally {
    cleanupOwnedReadyzProbeFile(outsideProbePath, probeToken);
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

let cachedHostWriteConfinement: WriteConfinementKind | null = null;
let inFlightHostWriteConfinement: Promise<WriteConfinementKind> | null = null;

export function resetHostWriteConfinementCacheForTest(): void {
  cachedHostWriteConfinement = null;
  inFlightHostWriteConfinement = null;
}

async function detectHostWriteConfinementAsync(
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<WriteConfinementKind> {
  if (cachedHostWriteConfinement !== null) {
    return cachedHostWriteConfinement;
  }
  if (inFlightHostWriteConfinement === null) {
    const p = runHostWriteConfinementSelfTestAsync({ timeoutMs, ...(signal ? { signal } : {}) })
      .then((res) => {
        if (!signal?.aborted) {
          cachedHostWriteConfinement = res;
        }
        return res;
      })
      .catch(() => "none" as const)
      .finally(() => {
        if (inFlightHostWriteConfinement === p) {
          inFlightHostWriteConfinement = null;
        }
      });
    inFlightHostWriteConfinement = p;
  }
  return inFlightHostWriteConfinement;
}

const REQUIRED_ROUTE_KEYS: ReadonlyArray<string> = [
  "GET /healthz",
  "GET /readyz",
  "POST /v1/goals",
  "GET /v1/goals/{id}",
  "GET /v1/goals/{id}/diagnostics",
  "GET /v1/goals/{id}/events",
  "GET /v1/goals/{id}/stream",
  "POST /v1/goals/{id}/kill",
  "POST /v1/kill",
  "GET /v1/goals/{id}/trace",
];

function fastifyRouteToOpenApi(routeUrl: string | undefined): string {
  return routeUrl ? routeUrl.replaceAll(":id", "{id}") : "";
}

function withDeadline<T>(work: Promise<T>, ms: number, onTimeout: () => T | Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      // Invoke onTimeout inside a Promise microtask so synchronous throws reject cleanly.
      Promise.resolve().then(onTimeout).then(resolve, reject);
    }, ms);
    work.then(
      (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

function requireAuthenticatedRole(st: RequestState): Role {
  if (st.role === null) {
    throw new HttpControlError("unauthenticated");
  }
  return st.role;
}

const INSTANCE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

export function deriveRestartStableInstanceId(storeIdentity: string, tenantId?: string): string {
  const normalizedTenant =
    typeof tenantId === "string" && tenantId.trim().length > 0 ? tenantId.trim() : "default";
  const digest = createHash("sha256")
    .update(`cimedic-backend-v1:${normalizedTenant}:${storeIdentity}`)
    .digest("hex")
    .slice(0, 32);
  return `inst_${digest}`;
}

function parseExpectedInstanceIdHeader(req: FastifyRequest): string | undefined {
  const raw = req.headers["x-cimedic-expect-instance-id"];
  if (raw === undefined) return undefined;
  const val = Array.isArray(raw) ? raw.join(",") : String(raw);
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function createHttpServer(options: HttpServerOptions): ControlHttpServer {
  const rawInstanceId = typeof options.instanceId === "string" ? options.instanceId.trim() : "";
  const staticStoreIdentity =
    typeof options.storeIdentity === "string" ? options.storeIdentity.trim() : "";
  const dynamicStoreIdentityFn =
    typeof options.storeIdentity === "function" ? options.storeIdentity : null;
  const rawInitialStoreIdentity =
    typeof options.initialStoreIdentity === "string" ? options.initialStoreIdentity.trim() : "";
  let cachedHealthzInstanceId: string | null =
    rawInstanceId.length > 0 && INSTANCE_ID_RE.test(rawInstanceId)
      ? rawInstanceId
      : staticStoreIdentity.length > 0
        ? deriveRestartStableInstanceId(staticStoreIdentity, options.tenantId)
        : rawInitialStoreIdentity.length > 0
          ? deriveRestartStableInstanceId(rawInitialStoreIdentity, options.tenantId)
          : null;
  const fallbackInstanceId =
    cachedHealthzInstanceId !== null ? cachedHealthzInstanceId : `inst_${ulid()}`;
  const roleMatrix = parseRoleMatrix(options.openApiYaml);
  for (const key of REQUIRED_ROUTE_KEYS) {
    if (!roleMatrix.has(key)) {
      throw new Error(`role matrix missing required operation: ${key}`);
    }
  }
  const roleHashes = hashRoleTokens(options.tokens);
  const effectiveKnownSecrets = [
    ...Object.values(options.tokens),
    ...(options.knownSecrets ?? []),
  ];
  const readTimeoutMs = options.readTimeoutMs ?? 10_000;
  const writeBudgetMs = options.writeBudgetMs ?? 8_000;
  const readinessCheckTimeoutMs = options.readinessCheckTimeoutMs ?? 2_000;
  const auditTimeoutMs = options.auditTimeoutMs ?? 2_000;
  const shutdownTimeoutMs = options.shutdownTimeoutMs ?? 10_000;

  const app: FastifyInstance = Fastify({
    logger: false,
    bodyLimit: DRAIN_LIMIT_BYTES,
    forceCloseConnections: "idle",
    exposeHeadRoutes: false,
    return503OnClosing: false,
  });
  app.setValidatorCompiler(() => () => true);

  const states = new WeakMap<FastifyRequest, RequestState>();
  const inFlightRequests = new Set<Promise<void>>();
  const admittedWriteRequests = new Set<Promise<void>>();
  const inFlightWrites = new Set<Promise<unknown>>();
  const preStorageBodies = new Set<() => void>();
  const activeConfinementAborts = new Set<AbortController>();
  const activeIdentityAborts = new Set<AbortController>();
  const activeSockets = new Set<DestroyableSocket>();
  let closing = false;
  let boundPort: number | null = null;
  let boundAddress: string | null = null;

  async function resolveCurrentInstanceIdBounded(
    timeoutMs: number,
    externalSignal?: AbortSignal,
  ): Promise<string> {
    if (rawInstanceId.length > 0 && INSTANCE_ID_RE.test(rawInstanceId)) {
      return rawInstanceId;
    }
    if (dynamicStoreIdentityFn === null) {
      return fallbackInstanceId;
    }
    if (externalSignal?.aborted) {
      throw new HttpControlError("not_ready");
    }
    const ac = new AbortController();
    activeIdentityAborts.add(ac);
    const onExternalAbort = () => ac.abort();
    externalSignal?.addEventListener("abort", onExternalAbort, { once: true });
    try {
      const work = Promise.resolve().then(() => dynamicStoreIdentityFn(ac.signal));
      // Absorb late rejections if timeout or shutdown abort wins the race.
      work.catch(() => undefined);
      const resolved = await new Promise<string>((resolveFn, rejectFn) => {
        let settled = false;
        const finishOk = (val: string) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          ac.signal.removeEventListener("abort", onAbort);
          resolveFn(val);
        };
        const finishErr = (err: unknown) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          ac.signal.removeEventListener("abort", onAbort);
          rejectFn(err);
        };
        const onAbort = () => finishErr(new HttpControlError("not_ready"));
        const timer = setTimeout(() => {
          ac.abort();
          finishErr(new HttpControlError("not_ready"));
        }, Math.max(1, timeoutMs));
        if (ac.signal.aborted) {
          finishErr(new HttpControlError("not_ready"));
          return;
        }
        ac.signal.addEventListener("abort", onAbort, { once: true });
        work.then(
          (val) => {
            // R17-04 (A1 Imp #1): NEVER overwrite `/healthz` cached identity snapshot from a late/expired read!
            if (settled || ac.signal.aborted || closing) {
              return;
            }
            const trimmed = typeof val === "string" ? val.trim() : "";
            if (trimmed.length === 0) {
              finishErr(new HttpControlError("not_ready"));
              return;
            }
            const derived = deriveRestartStableInstanceId(trimmed, options.tenantId);
            cachedHealthzInstanceId = derived;
            finishOk(derived);
          },
          () => finishErr(new HttpControlError("not_ready")),
        );
      });
      return resolved;
    } finally {
      externalSignal?.removeEventListener("abort", onExternalAbort);
      activeIdentityAborts.delete(ac);
    }
  }

  app.server.on("connection", (sock: DestroyableSocket) => {
    activeSockets.add(sock);
    sock.once("close", () => {
      activeSockets.delete(sock);
    });
  });

  // Enforce the exact 6 MiB limit in O(1) memory past the cap while draining moderately
  // oversized payloads (up to 16 MiB) so HTTP clients read 400 cleanly without EPIPE.
  // Also tracks pre-storage body reads so `close()` can cancel stalled uploads immediately (R5-03 / A1 C3).
  app.removeContentTypeParser("application/json");
  app.addContentTypeParser("application/json", (req, payload, done) => {
    if (closing) {
      const st = states.get(req);
      st?.releaseAdmittedWrite?.();
      try {
        payload.destroy();
      } catch {
        // ignore
      }
      done(new HttpControlError("not_ready"));
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let exceeded = false;
    let settled = false;

    const finishParse = (err: Error | null, value?: unknown) => {
      if (settled) return;
      settled = true;
      preStorageBodies.delete(cancelPreStorage);
      req.raw.off("aborted", onAborted);
      done(err, value);
    };

    const cancelPreStorage = () => {
      if (settled) return;
      const st = states.get(req);
      st?.releaseAdmittedWrite?.();
      finishParse(new HttpControlError("not_ready"));
      try {
        payload.destroy();
      } catch {
        // ignore
      }
      try {
        req.raw.socket?.destroy();
      } catch {
        // ignore
      }
    };

    const onAborted = () => {
      if (settled) return;
      const st = states.get(req);
      st?.releaseAdmittedWrite?.();
      finishParse(new HttpControlError("not_ready"));
    };

    preStorageBodies.add(cancelPreStorage);
    req.raw.once("aborted", onAborted);

    payload.on("data", (chunk: Buffer | string) => {
      if (settled) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > BODY_LIMIT_BYTES) {
        exceeded = true;
        chunks.length = 0;
        return;
      }
      chunks.push(buf);
    });
    payload.on("error", (err: Error) => {
      const st = states.get(req);
      st?.releaseAdmittedWrite?.();
      finishParse(err);
    });
    payload.on("close", () => {
      if (!settled) {
        const st = states.get(req);
        st?.releaseAdmittedWrite?.();
        finishParse(new HttpControlError("not_ready"));
      }
    });
    payload.on("end", () => {
      if (settled) return;
      if (closing) {
        const st = states.get(req);
        st?.releaseAdmittedWrite?.();
        finishParse(new HttpControlError("not_ready"));
        return;
      }
      if (exceeded) {
        finishParse(new HttpControlError("bad_input", undefined, { path: "/body" }));
        return;
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      if (raw.trim().length === 0) {
        finishParse(null, undefined);
        return;
      }
      try {
        finishParse(null, JSON.parse(raw) as unknown);
      } catch {
        finishParse(new HttpControlError("bad_input", undefined, { path: "/body" }));
      }
    });
  });

  function stateOf(req: FastifyRequest): RequestState {
    const existing = states.get(req);
    if (existing) return existing;
    const requestId = `r_${ulid()}`;
    const log = options.logger.child({ request_id: requestId });
    const span = options.telemetry.startSpan("http.request", {
      request_id: requestId,
      method: req.method,
      path: req.routeOptions?.url ?? req.url,
    });
    const st: RequestState = { requestId, log, span, spanEnded: false, role: null };
    states.set(req, st);
    return st;
  }

  function finishSpan(st: RequestState, statusCode?: number): void {
    if (st.spanEnded) return;
    st.spanEnded = true;
    if (statusCode !== undefined) st.span.setAttr("http.status_code", statusCode);
    st.span.end();
  }

  function trackDetachedWrite<T>(
    st: RequestState,
    fn: (ctx: {
      readonly deadlineMs: number;
      readonly signal: AbortSignal;
      readonly onRegistered: (killId: string, goalIds: readonly string[]) => void;
    }) => Promise<T>,
    onRegisteredTimeout?: (info: { readonly killId: string; readonly goalIds?: readonly string[] }) => T | undefined,
  ): Promise<T> {
    const ac = new AbortController();
    const deadlineMs = Date.now() + writeBudgetMs;
    let registeredKillId: string | undefined;
    let registeredGoalIds: readonly string[] | undefined;

    const work = Promise.resolve().then(() =>
      fn({
        deadlineMs,
        signal: ac.signal,
        onRegistered: (killId: string, goalIds: readonly string[]) => {
          registeredKillId = killId;
          if (Array.isArray(goalIds)) {
            registeredGoalIds = [...goalIds];
          }
        },
      }),
    );

    // Keep detached promise tracked for shutdown drain without letting abandoned errors crash Node.
    // Register in inFlightWrites BEFORE releasing admittedWriteRequests so close() observes ZERO gap (R4 A1-#4 / A2-#4).
    const settledTracker = work.then(
      () => undefined,
      () => undefined,
    );
    const tracked = settledTracker.finally(() => {
      inFlightWrites.delete(tracked);
    });
    inFlightWrites.add(tracked);
    st.releaseAdmittedWrite?.();

    return withDeadline(work, writeBudgetMs, () => {
      ac.abort(new Error("write deadline exceeded"));
      if (registeredKillId !== undefined && onRegisteredTimeout) {
        const fallback = onRegisteredTimeout({
          killId: registeredKillId,
          ...(registeredGoalIds !== undefined ? { goalIds: registeredGoalIds } : {}),
        });
        if (fallback !== undefined) {
          return fallback;
        }
      }
      throw new HttpControlError("not_ready", undefined, registeredKillId ? { killId: registeredKillId } : undefined);
    });
  }

  async function runReadWithDeadline<T>(
    req: FastifyRequest,
    reply: FastifyReply,
    fn: (signal: AbortSignal) => Promise<T>,
  ): Promise<T> {
    const ac = new AbortController();
    let workPromise: Promise<T>;
    try {
      workPromise = Promise.resolve(fn(ac.signal));
    } catch (err) {
      return Promise.reject(err);
    }
    // Absorb late rejections if deadline/disconnect wins the race.
    workPromise.catch(() => undefined);

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        req.raw.off("aborted", onReqAborted);
        reply.raw.off("close", onReplyClose);
      };
      const abortOnDisconnect = () => {
        if (settled) return;
        settled = true;
        ac.abort();
        cleanup();
        reject(new HttpControlError("not_ready"));
      };
      const onReqAborted = () => {
        abortOnDisconnect();
      };
      const onReplyClose = () => {
        // Trigger on client disconnect even for GET requests where req.raw.complete is already true (R5-03 / A1 Imp-3).
        if (!reply.raw.writableEnded) {
          abortOnDisconnect();
        }
      };
      req.raw.once("aborted", onReqAborted);
      reply.raw.once("close", onReplyClose);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        ac.abort();
        cleanup();
        reject(new HttpControlError("not_ready"));
      }, readTimeoutMs);

      workPromise.then(
        (val) => {
          if (settled) return;
          settled = true;
          cleanup();
          resolve(val);
        },
        (err) => {
          if (settled) return;
          settled = true;
          cleanup();
          reject(ac.signal.aborted ? new HttpControlError("not_ready") : err);
        },
      );
    });
  }

  function lookupOp(req: FastifyRequest): OperationAuth | undefined {
    const openApiPath = fastifyRouteToOpenApi(req.routeOptions?.url);
    return roleMatrix.get(`${req.method.toUpperCase()} ${openApiPath}`);
  }

  app.addHook("onRequest", async (req: FastifyRequest, reply: FastifyReply) => {
    const st = stateOf(req);
    reply.header("X-Request-Id", st.requestId);
    if (closing) {
      reply.header("Connection", "close");
    }
    req.raw.once("close", () => finishSpan(st));

    if (!st.markRequestDone) {
      let finished = false;
      let resolveReq!: () => void;
      const reqDone = new Promise<void>((r) => {
        resolveReq = r;
      });
      const finishReq = () => {
        if (finished) return;
        finished = true;
        inFlightRequests.delete(reqDone);
        resolveReq();
      };
      st.markRequestDone = finishReq;
      inFlightRequests.add(reqDone);
      reply.raw.once("close", finishReq);
    }

    const routeKey = `${req.method.toUpperCase()} ${fastifyRouteToOpenApi(req.routeOptions?.url)}`;
    if (!closing && WRITE_ROUTE_KEYS.has(routeKey) && !st.releaseAdmittedWrite) {
      let released = false;
      let resolveAdmitted!: () => void;
      const admittedDone = new Promise<void>((r) => {
        resolveAdmitted = r;
      });
      const releaseAdmitted = () => {
        if (released) return;
        released = true;
        admittedWriteRequests.delete(admittedDone);
        resolveAdmitted();
      };
      st.releaseAdmittedWrite = releaseAdmitted;
      admittedWriteRequests.add(admittedDone);
      req.raw.once("aborted", releaseAdmitted);
    }

    // Host loopback check runs FIRST even during graceful shutdown (R8-06 / A2 #5 / C7-API-02).
    const hostHeader = typeof req.headers.host === "string" ? req.headers.host : undefined;
    if (!isLoopbackHost(hostHeader, boundPort, options.allowNonLoopback)) {
      st.log.warn({ detail: { event: "host_rejected" } }, "host_rejected");
      options.telemetry.counter("http.host_rejected").inc(1);
      return reply.code(403).send(errorPayload("forbidden", st.requestId));
    }

    // Unmatched route (404): no handler exists, let Fastify invoke setNotFoundHandler (even during closing).
    if (!req.routeOptions?.url) {
      return;
    }

    // Fail-closed: any matched route without an explicit role matrix entry is denied (0 business calls).
    const op = lookupOp(req);
    if (!op) {
      st.log.warn({ detail: { method: req.method, path: req.routeOptions.url } }, "unmapped_route_denied");
      return reply.code(403).send(errorPayload("forbidden", st.requestId));
    }
    if (op.minRole === "none") {
      // /healthz returns 200 Health and /readyz returns 503 NotReady during closing inside their own handlers (R8-06 / A2 #5).
      st.log.info({ detail: { operation: op.operationId } }, "request");
      return;
    }

    const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : undefined;
    const role = authenticateBearer(authHeader, roleHashes, options.compareDigest);
    st.role = role;

    const verdict = checkRole(role, op.minRole);
    if (verdict === "unauthenticated") {
      st.log.warn({ detail: { operation: op.operationId } }, "auth_failed");
      options.telemetry.counter("http.auth_failed").inc(1);
      return reply.code(401).send(errorPayload("unauthenticated", st.requestId));
    }

    st.log.info({ detail: { role, operation: op.operationId } }, "authenticated");

    if (verdict === "forbidden" && role !== null) {
      const auditWork = options.auditSink.recordOperatorAction({
        role,
        action: `${op.auditAction}_denied`,
        target: safeAuditTarget(req),
        request_id: st.requestId,
      });
      auditWork.catch(() => undefined);
      try {
        await withDeadline(auditWork, auditTimeoutMs, () => {
          throw new Error("audit timeout");
        });
      } catch {
        st.log.error({ detail: { action: `${op.auditAction}_denied` } }, "audit_write_failed");
      }
      options.telemetry.counter("http.role_denied").inc(1);
      return reply.code(403).send(errorPayload("forbidden", st.requestId));
    }

    // After Host (403), unmatched (404), and auth/RBAC (401/403) checks succeed:
    // reject all authenticated /v1/* routes declaring 503 during graceful shutdown (R8-06 / A2 #5).
    if (closing) {
      st.releaseAdmittedWrite?.();
      reply.header("Connection", "close");
      return reply.code(503).send(errorPayload("not_ready", st.requestId));
    }
  });

  app.addHook("onSend", async (_req: FastifyRequest, reply: FastifyReply, payload: unknown) => {
    if (closing) {
      reply.header("Connection", "close");
    }
    return payload;
  });

  app.addHook("onResponse", async (req: FastifyRequest, reply: FastifyReply) => {
    const st = states.get(req);
    if (st) {
      finishSpan(st, reply.statusCode);
      st.releaseAdmittedWrite?.();
      st.markRequestDone?.();
    }
    if (closing) {
      const rawServer = app.server as unknown as { closeIdleConnections?: () => void };
      try {
        rawServer.closeIdleConnections?.();
      } catch {
        // ignore
      }
    }
  });

  app.setNotFoundHandler(async (req: FastifyRequest, reply: FastifyReply) => {
    const st = stateOf(req);
    reply.header("X-Request-Id", st.requestId);
    return reply.code(404).send(errorPayload("not_found", st.requestId));
  });

  app.setErrorHandler(async (err: unknown, req: FastifyRequest, reply: FastifyReply) => {
    const st = stateOf(req);
    reply.header("X-Request-Id", st.requestId);
    // R28-01 (A1/A2 Imp #1): once a kill handler resolved the store instance identity, even a
    // post-registration error response MUST carry it so the real CLI can persist the registered
    // kill_id and retry with the same key against the same verified instance.
    if (st.resolvedInstanceId !== undefined) {
      reply.header("x-cimedic-instance-id", st.resolvedInstanceId);
    }
    const mapped = mapErrorToControl(err);
    const status = STATUS_BY_CODE[mapped.code];
    if (mapped.code === "internal") {
      st.span.recordError(err);
      st.log.error({ detail: { code: "internal", err } }, "request_error");
    } else {
      st.log.warn({ detail: { code: mapped.code } }, "request_rejected");
    }
    if (status === 429) {
      reply.header("Retry-After", "10");
    }
    const payloadOpts: { path?: string; killId?: string } = {};
    if (mapped.fieldPath !== undefined) payloadOpts.path = mapped.fieldPath;
    if (mapped.killId !== undefined) payloadOpts.killId = mapped.killId;
    return reply.code(status).send(errorPayload(mapped.code, st.requestId, payloadOpts));
  });

  app.get("/healthz", async (req, reply) => {
    if (typeof options.buildSha === "string" && /^[0-9a-f]{40}$/.test(options.buildSha)) {
      reply.header("x-cimedic-build-sha", options.buildSha);
    }
    // R16-05 (A1 #5 / A2 #7): Serve `/healthz` from the bounded in-memory identity snapshot whenever
    // initialized at startup or already resolved, avoiding synchronous/unbounded disk I/O on anonymous probes.
    if (cachedHealthzInstanceId !== null) {
      reply.header("x-cimedic-instance-id", cachedHealthzInstanceId);
      return reply.code(200).send({ status: "ok" });
    }
    if (closing) {
      return reply.code(200).send({ status: "ok" });
    }
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    req.raw.once("aborted", onAbort);
    reply.raw.once("close", onAbort);
    try {
      const liveInstanceId = await resolveCurrentInstanceIdBounded(readinessCheckTimeoutMs, ac.signal);
      reply.header("x-cimedic-instance-id", liveInstanceId);
    } catch {
      // Omit x-cimedic-instance-id when store identity is unavailable or timed out so CLI fails closed.
    } finally {
      req.raw.off("aborted", onAbort);
      reply.raw.off("close", onAbort);
    }
    return reply.code(200).send({ status: "ok" });
  });

  let cachedServerConfinement: WriteConfinementKind | null = null;
  let inFlightServerConfinement: Promise<WriteConfinementKind> | null = null;

  function normalizeConfinement(val: unknown): WriteConfinementKind {
    return val === "seatbelt" || val === "bwrap" || val === "none" ? val : "none";
  }

  async function runBoundedConfinementProbe(
    probe: (signal: AbortSignal) => WriteConfinementKind | Promise<WriteConfinementKind>,
  ): Promise<WriteConfinementKind> {
    if (closing) return "none";
    const ac = new AbortController();
    activeConfinementAborts.add(ac);
    try {
      const work = Promise.resolve().then(() => probe(ac.signal));
      // Absorb late rejections after deadline/close abort.
      work.catch(() => undefined);
      const val = await new Promise<WriteConfinementKind>((resolve) => {
        let settled = false;
        const finish = (v: WriteConfinementKind) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          ac.signal.removeEventListener("abort", onAbort);
          resolve(v);
        };
        const onAbort = () => finish("none");
        const timer = setTimeout(() => {
          ac.abort();
          finish("none");
        }, readinessCheckTimeoutMs);
        if (ac.signal.aborted) {
          finish("none");
          return;
        }
        ac.signal.addEventListener("abort", onAbort, { once: true });
        work.then(
          (v) => finish(normalizeConfinement(v)),
          () => finish("none"),
        );
      });
      return val;
    } finally {
      activeConfinementAborts.delete(ac);
    }
  }

  async function resolveWriteConfinement(): Promise<WriteConfinementKind> {
    if (options.writeConfinement !== undefined) {
      if (typeof options.writeConfinement === "string") {
        return options.writeConfinement;
      }
      const fn = options.writeConfinement;
      return runBoundedConfinementProbe((signal) => fn(signal));
    }
    if (cachedServerConfinement !== null) {
      return cachedServerConfinement;
    }
    if (inFlightServerConfinement !== null) {
      return inFlightServerConfinement;
    }
    const p = (async (): Promise<WriteConfinementKind> => {
      const res = options.confinementProbe
        ? await runBoundedConfinementProbe((signal) => options.confinementProbe!(signal))
        : await runBoundedConfinementProbe((signal) =>
            detectHostWriteConfinementAsync(readinessCheckTimeoutMs, signal),
          );
      // Only cache positive confinement ("seatbelt" | "bwrap"); transient "none" failures
      // must re-probe on subsequent /readyz requests so recovery is observed (R7-07 / A1 Imp-2).
      if (!closing && res !== "none") {
        cachedServerConfinement = res;
      }
      return res;
    })().finally(() => {
      if (inFlightServerConfinement === p) {
        inFlightServerConfinement = null;
      }
    });
    inFlightServerConfinement = p;
    return p;
  }

  app.get("/readyz", async (_req, reply) => {
    if (closing) {
      // R9-06 (A1 Imp #2): Never mask real underlying dependency failures behind a hardcoded ["scheduler"]
      // while shutting down. Run all 8 readiness probes under a short bounded shutdown budget so genuine
      // failures (e.g., db/migrations) surface verbatim inside OpenAPI-valid NotReady.failing, while hung
      // probes cannot stall shutdown drain. Emit `x-cimedic-draining: true` so operators & load balancers
      // unambiguously distinguish graceful drain without violating the frozen OpenAPI NotReady enum; fall
      // back to ["scheduler"] ONLY when every underlying probe reports healthy while draining intake.
      const shutdownProbeBudgetMs = Math.max(10, Math.min(readinessCheckTimeoutMs, 150));
      const writeConfinement: WriteConfinementKind =
        cachedServerConfinement ??
        (typeof options.writeConfinement === "string" ? options.writeConfinement : "none");
      const results = await Promise.all(
        READINESS_CHECK_NAMES.map(async (name) => {
          try {
            const ok = await withDeadline(options.readiness[name](), shutdownProbeBudgetMs, () => false);
            return { name, ok: ok === true };
          } catch {
            return { name, ok: false };
          }
        }),
      );
      const failing = results.filter((r) => !r.ok).map((r) => r.name);
      reply.header("x-cimedic-draining", "true");
      return reply.code(503).send({
        ready: false,
        failing: failing.length > 0 ? failing : ["scheduler"],
        sandbox: { write_confinement: writeConfinement },
      });
    }
    const [results, writeConfinement] = await Promise.all([
      Promise.all(
        READINESS_CHECK_NAMES.map(async (name) => {
          try {
            const ok = await withDeadline(options.readiness[name](), readinessCheckTimeoutMs, () => false);
            return { name, ok: ok === true };
          } catch {
            return { name, ok: false };
          }
        }),
      ),
      resolveWriteConfinement(),
    ]);
    // R19-03 (A1 C4 / C1-CON-12 line 332): `sandbox.write_confinement` is diagnostic-only; readiness
    // status is determined strictly from the 8 `options.readiness` checks.
    const failing = results.filter((r) => !r.ok).map((r) => r.name);
    const sandbox = { write_confinement: writeConfinement };
    return failing.length === 0
      ? reply.code(200).send({ ready: true, sandbox })
      : reply.code(503).send({ ready: false, failing, sandbox });
  });

  app.post("/v1/goals", async (req, reply) => {
    const st = stateOf(req);
    if (closing) {
      st.releaseAdmittedWrite?.();
      return reply.code(503).send(errorPayload("not_ready", st.requestId));
    }
    const actorRole = requireAuthenticatedRole(st);
    const idempotencyKey = parseIdempotencyKeyHeader(req, effectiveKnownSecrets);
    const result = await trackDetachedWrite(st, ({ deadlineMs, signal }) =>
      options.goalService.submitGoal({
        idempotencyKey,
        rawBody: req.body,
        actorRole,
        requestId: st.requestId,
        deadlineMs,
        signal,
      }),
    );
    return reply.code(result.created ? 201 : 200).send(result.goal);
  });

  app.get("/v1/goals/:id", async (req, reply) => {
    const goalId = parseGoalIdParam((req.params as { id?: unknown }).id);
    const { goal, liveInstanceId } = await runReadWithDeadline(req, reply, async (signal) => {
      const [g, inst] = await Promise.all([
        options.goalService.getGoal(goalId, signal),
        resolveCurrentInstanceIdBounded(readTimeoutMs, signal).catch(() => undefined),
      ]);
      return { goal: g, liveInstanceId: inst };
    });
    if (liveInstanceId !== undefined) {
      reply.header("x-cimedic-instance-id", liveInstanceId);
    }
    if (!goal) throw new HttpControlError("not_found");
    return reply.code(200).send(goal);
  });

  app.get("/v1/goals/:id/diagnostics", async (req, reply) => {
    const st = stateOf(req);
    const role = requireAuthenticatedRole(st);
    if (role === "viewer") throw new HttpControlError("forbidden");
    const goalId = parseGoalIdParam((req.params as { id?: unknown }).id);
    const readDiagnostics = options.goalService.getGoalDiagnostics;
    if (!readDiagnostics) throw new HttpControlError("not_ready");
    const diagnostics = await runReadWithDeadline(req, reply, (signal) => readDiagnostics.call(options.goalService, goalId, signal));
    if (!diagnostics) throw new HttpControlError("not_found");
    return reply.code(200).send(diagnostics);
  });

  app.get("/v1/goals/:id/events", async (req, reply) => {
    const goalId = parseGoalIdParam((req.params as { id?: unknown }).id);
    const query = (req.query ?? {}) as Record<string, unknown>;
    const after = parseNonNegIntQuery(query["after"], "/after", 0, 0, Number.MAX_SAFE_INTEGER);
    const limit = parseNonNegIntQuery(query["limit"], "/limit", 100, 1, 500);
    const { page, liveInstanceId } = await runReadWithDeadline(req, reply, async (signal) => {
      const [p, inst] = await Promise.all([
        options.goalService.getGoalEvents(goalId, { after, limit }, signal),
        resolveCurrentInstanceIdBounded(readTimeoutMs, signal).catch(() => undefined),
      ]);
      return { page: p, liveInstanceId: inst };
    });
    if (liveInstanceId !== undefined) {
      reply.header("x-cimedic-instance-id", liveInstanceId);
    }
    if (!page) throw new HttpControlError("not_found");
    // Q-C7-DB-CLOCK (A1 C6 / A2 #8): keep JSON body strictly compliant with frozen OpenAPI EventPage
    // (`additionalProperties: false` for `{ events, next_after }`) while transporting authoritative DB clock
    // via `x-cimedic-db-now-ms` response header.
    if (
      typeof page.server_now_ms === "number" &&
      Number.isFinite(page.server_now_ms) &&
      page.server_now_ms >= 0
    ) {
      reply.header("x-cimedic-db-now-ms", String(Math.floor(page.server_now_ms)));
    }
    return reply.code(200).send({ events: page.events, next_after: page.next_after });
  });

  app.get("/v1/goals/:id/stream", async (req, reply) => {
    const st = stateOf(req);
    parseGoalIdParam((req.params as { id?: unknown }).id);
    return reply.code(503).send(errorPayload("not_ready", st.requestId));
  });

  app.post("/v1/goals/:id/kill", async (req, reply) => {
    const st = stateOf(req);
    if (closing) {
      st.releaseAdmittedWrite?.();
      return reply.code(503).send(errorPayload("not_ready", st.requestId));
    }
    const actorRole = requireAuthenticatedRole(st);
    const goalId = parseGoalIdParam((req.params as { id?: unknown }).id);
    const idempotencyKey = parseIdempotencyKeyHeader(req, effectiveKnownSecrets);
    const expectedInstanceId = parseExpectedInstanceIdHeader(req);
    // R15-01 (A1 #2 / A2 #2): Resolve and verify store instance identity INSIDE trackDetachedWrite under
    // the single writeBudgetMs deadline so hung storage never stalls request/shutdown and never triggers killGoal.
    const outcome = await trackDetachedWrite(st, async ({ deadlineMs, signal }) => {
      const liveInstanceId = await resolveCurrentInstanceIdBounded(Math.max(1, deadlineMs - Date.now()), signal);
      st.resolvedInstanceId = liveInstanceId;
      if (expectedInstanceId !== undefined && expectedInstanceId !== liveInstanceId) {
        return { kind: "instance_mismatch" as const, liveInstanceId };
      }
      const killResult = await options.goalService.killGoal({
        goalId,
        idempotencyKey,
        actorRole,
        requestId: st.requestId,
        deadlineMs,
        signal,
      });
      return { kind: "accepted" as const, liveInstanceId, kill_id: killResult.kill_id };
    });
    reply.header("x-cimedic-instance-id", outcome.liveInstanceId);
    if (outcome.kind === "instance_mismatch") {
      return reply.code(409).send(errorPayload("idempotency_conflict", st.requestId));
    }
    return reply.code(202).send({
      accepted: true,
      request_id: st.requestId,
      kill_id: outcome.kill_id,
    });
  });

  app.post("/v1/kill", async (req, reply) => {
    const st = stateOf(req);
    if (closing) {
      st.releaseAdmittedWrite?.();
      return reply.code(503).send(errorPayload("not_ready", st.requestId));
    }
    const actorRole = requireAuthenticatedRole(st);
    const idempotencyKey = parseIdempotencyKeyHeader(req, effectiveKnownSecrets);
    const expectedInstanceId = parseExpectedInstanceIdHeader(req);
    let resolvedLiveInstanceId: string | undefined;
    // R15-01 (A1 #2 / A2 #2): Resolve and verify store instance identity INSIDE trackDetachedWrite under
    // the single writeBudgetMs deadline so hung storage never stalls request/shutdown and never triggers killAll.
    type KillAllOutcome =
      | { readonly kind: "instance_mismatch"; readonly liveInstanceId: string }
      | {
          readonly kind: "accepted";
          readonly liveInstanceId: string | undefined;
          readonly kill_id: string;
          readonly goal_ids: string[];
        };
    const outcome = await trackDetachedWrite<KillAllOutcome>(
      st,
      async ({ deadlineMs, signal, onRegistered }) => {
        const liveInstanceId = await resolveCurrentInstanceIdBounded(Math.max(1, deadlineMs - Date.now()), signal);
        resolvedLiveInstanceId = liveInstanceId;
        st.resolvedInstanceId = liveInstanceId;
        if (expectedInstanceId !== undefined && expectedInstanceId !== liveInstanceId) {
          return { kind: "instance_mismatch", liveInstanceId };
        }
        const killResult = await options.goalService.killAll({
          idempotencyKey,
          actorRole,
          requestId: st.requestId,
          budgetMs: Math.max(1, deadlineMs - Date.now()),
          deadlineMs,
          signal,
          onRegistered,
        });
        return {
          kind: "accepted",
          liveInstanceId,
          kill_id: killResult.kill_id,
          goal_ids: killResult.goal_ids,
        };
      },
      ({ killId, goalIds }) =>
        // C7-API-11b [global-budget] (R6-05 / A2-7): once registration persisted the member set,
        // return 202 with kill_id + full goal_ids when member kill fan-out exceeds HTTP writeBudgetMs,
        // while keeping detached work tracked in inFlightWrites.
        goalIds !== undefined
          ? {
              kind: "accepted",
              liveInstanceId: resolvedLiveInstanceId,
              kill_id: killId,
              goal_ids: [...goalIds],
            }
          : undefined,
    );
    if (outcome.liveInstanceId !== undefined) {
      reply.header("x-cimedic-instance-id", outcome.liveInstanceId);
    }
    if (outcome.kind === "instance_mismatch") {
      return reply.code(409).send(errorPayload("idempotency_conflict", st.requestId));
    }
    return reply.code(202).send({
      accepted: true,
      request_id: st.requestId,
      kill_id: outcome.kill_id,
      goal_ids: outcome.goal_ids,
    });
  });

  app.get("/v1/goals/:id/trace", async (req, reply) => {
    const st = stateOf(req);
    const actorRole = requireAuthenticatedRole(st);
    const goalId = parseGoalIdParam((req.params as { id?: unknown }).id);
    const query = (req.query ?? {}) as Record<string, unknown>;
    const expectHead = parseOptionalExpectHead(query["expect_head"]);
    const expectSeq = parseOptionalExpectSeq(query["expect_seq"]);
    const traceInput: {
      goalId: string;
      expectHead?: string;
      expectSeq?: number;
      actorRole: Role;
      requestId: string;
    } = {
      goalId,
      actorRole,
      requestId: st.requestId,
    };
    if (expectHead !== undefined) traceInput.expectHead = expectHead;
    if (expectSeq !== undefined) traceInput.expectSeq = expectSeq;

    const trace = await runReadWithDeadline(req, reply, (signal) => options.traceService.getTrace(traceInput, signal));
    if (!trace) throw new HttpControlError("not_found");
    return reply.code(200).send(trace);
  });

  return {
    async listen(opts: { host: string; port: number }): Promise<string> {
      const addr = await app.listen({ host: opts.host, port: opts.port });
      boundAddress = addr;
      const serverAddr = app.server.address();
      if (serverAddr && typeof serverAddr === "object") {
        boundPort = serverAddr.port;
      }
      return addr;
    },
    async attachConnection(socket: unknown): Promise<void> {
      await app.ready();
      const s = socket as Record<string, unknown>;
      if (typeof s["setTimeout"] !== "function") s["setTimeout"] = () => s;
      if (typeof s["setNoDelay"] !== "function") s["setNoDelay"] = () => s;
      if (typeof s["remoteAddress"] !== "string") s["remoteAddress"] = "127.0.0.1";
      app.server.emit("connection", s as never);
    },
    async inject(req: HttpInjectRequest): Promise<HttpInjectResponse> {
      const headers: Record<string, string> = { ...(req.headers ?? {}) };
      const hasHost = Object.keys(headers).some((k) => k.toLowerCase() === "host");
      if (!hasHost) {
        headers["host"] = `127.0.0.1:${boundPort ?? 8787}`;
      }
      const res = await app.inject({
        method: req.method as "GET" | "POST" | "PUT" | "PATCH" | "DELETE" | "HEAD" | "OPTIONS",
        url: req.url,
        headers,
        ...(req.body !== undefined ? { payload: req.body } : {}),
      });
      const outHeaders: Record<string, string | string[] | undefined> = {};
      for (const [k, v] of Object.entries(res.headers)) {
        if (typeof v === "string" || Array.isArray(v)) {
          outHeaders[k.toLowerCase()] = v;
        } else if (typeof v === "number") {
          outHeaders[k.toLowerCase()] = String(v);
        }
      }
      return {
        status: res.statusCode,
        headers: outHeaders,
        text: res.body,
        json: () => JSON.parse(res.body) as unknown,
      };
    },
    async close(): Promise<void> {
      closing = true;
      let httpClosed = false;
      let drainTimedOut = false;

      // Cancel pre-storage body uploads and in-flight confinement probes immediately so stalled/unfinished
      // requests or hanging /readyz self-tests cannot enter storage or hang shutdown past shutdownTimeoutMs (R5-03 / R6-05).
      for (const ac of [...activeConfinementAborts]) {
        ac.abort();
      }
      for (const ac of [...activeIdentityAborts]) {
        ac.abort();
      }
      for (const cancel of [...preStorageBodies]) {
        cancel();
      }

      // Immediately stop accepting new TCP connections at the listener level BEFORE awaiting drain,
      // while keeping Fastify hooks live for already-open keep-alive sockets / inject() checks (R8-06 / A2 #5).
      const rawServer = app.server as unknown as {
        listening?: boolean;
        close: (cb?: (err?: Error) => void) => void;
        closeIdleConnections?: () => void;
        closeAllConnections?: () => void;
      };
      let listenerClosed = !rawServer.listening;
      const closeListener = rawServer.listening
        ? new Promise<void>((resolveFn, rejectFn) => {
            rawServer.close((err?: Error) => {
              if (err) {
                rejectFn(err);
              } else {
                listenerClosed = true;
                resolveFn();
              }
            });
          })
        : Promise.resolve();
      void closeListener.catch(() => undefined);
      try {
        rawServer.closeIdleConnections?.();
      } catch {
        // ignore
      }

      // Single unified convergence loop inside shutdownTimeoutMs (R4 A1-#4 / A2-#4, R5-03 A1 C3, R8-06 A2 #5):
      // Wait for every already-started write & in-flight request to settle to 0, then close listener + Fastify cleanly.
      const waitAllSettled = async () => {
        for (;;) {
          if (
            admittedWriteRequests.size === 0 &&
            inFlightRequests.size === 0 &&
            inFlightWrites.size === 0
          ) {
            break;
          }
          await Promise.allSettled([
            ...admittedWriteRequests,
            ...inFlightRequests,
            ...inFlightWrites,
          ]);
        }
        try {
          rawServer.closeIdleConnections?.();
        } catch {
          // ignore
        }
        await closeListener;
        await app.close();
        httpClosed = true;
      };

      await withDeadline<void>(waitAllSettled(), shutdownTimeoutMs, () => {
        drainTimedOut = true;
      });
      const forceCloseSockets = () => {
        for (const cancel of [...preStorageBodies]) {
          cancel();
        }
        try {
          rawServer.closeAllConnections?.();
        } catch {
          // ignore
        }
        for (const sock of [...activeSockets]) {
          try {
            sock.destroy();
          } catch {
            // ignore
          }
        }
      };
      if (
        drainTimedOut ||
        !listenerClosed ||
        !httpClosed ||
        admittedWriteRequests.size > 0 ||
        inFlightRequests.size > 0 ||
        inFlightWrites.size > 0
      ) {
        forceCloseSockets();
        void app.close().catch(() => undefined);
        const reasons: string[] = [];
        if (!listenerClosed || !httpClosed) {
          reasons.push("http listener/connections not closed");
        }
        if (admittedWriteRequests.size > 0) {
          reasons.push(`${admittedWriteRequests.size} admitted write request(s)`);
        }
        if (inFlightRequests.size > 0) {
          reasons.push(`${inFlightRequests.size} in-flight request(s)`);
        }
        if (inFlightWrites.size > 0) {
          reasons.push(`${inFlightWrites.size} pending write(s)`);
        }
        throw new Error(`shutdown drain timed out: ${reasons.join(", ")}`);
      }
      forceCloseSockets();
    },
    address(): string | null {
      return boundAddress;
    },
  };
}
