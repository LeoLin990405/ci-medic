// TypeScript client for src/execution/launcher.js (design D-1, D-3, D-8, D-10).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { L0LimitsConfig } from "../../domain/l0-config.js";
import type { WriteConfinement } from "../../ports/sandbox.js";
import type { WorkerExitInfo, WorkerOutputChunk } from "../../ports/worker-runner.js";
import { redact } from "../../../shared-kernel/index.js";
import { ensureSafeDirWithin } from "../fs/safe-fs.js";
import { buildSeatbeltPolicy, probeSeatbelt } from "../sandbox/seatbelt.js";
import {
  computeHostCustodySealHmac,
  getHostCustodyMasterSecret,
  registerSupervisorCustodyKey,
  resolveHostCustodyKeyDir,
} from "./custody-key-registry.js";
import { clearExitAuditPending, markExitAuditPending, resolveHostRunStateDir, updateHostRunState, writeHostRunState } from "./host-run-state.js";

const DEFAULT_LAUNCHER_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "launcher.js",
);

const DEFAULT_REPO_ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "..",
  "..",
  "..",
);

export interface LauncherStartOptions {
  readonly dataDir: string;
  readonly metaDir: string;
  readonly treeDir: string;
  readonly tempDir: string;
  readonly goalId: string;
  readonly taskId: string;
  readonly outboxId: string;
  /** Domain lifecycle identity (`.lifecycle/<goalId>.jsonl`); defaults to `outboxId` when omitted. */
  readonly lifecycleOutboxId?: string;
  readonly role: "worker" | "review" | "precheck";
  readonly command: string;
  readonly args: readonly string[];
  readonly env?: Record<string, string>;
  readonly knownSecrets?: readonly string[];
  readonly workerTimeoutMs?: number;
  readonly l0Config?: Partial<L0LimitsConfig>;
  readonly chaosProbe?: boolean;
  readonly useSeatbelt?: boolean;
  readonly requireSeatbelt?: boolean;
  readonly probeSeatbeltFn?: () => WriteConfinement;
  readonly preResolvedWriteConfinement?: WriteConfinement;
  readonly logger?: {
    warn(event: string, fields?: Record<string, unknown>): void;
  };
  readonly readOnlyTree?: boolean;
  readonly trustedVerify?: {
    readonly cwd: string;
    readonly expectedTrees: readonly string[];
    readonly lockEntry?: unknown;
    readonly scenarioId?: string;
    readonly role?: "base" | "head";
    readonly scratchDir?: string;
  };
  readonly handshakeTimeoutMs?: number;
  readonly releaseTimeoutMs?: number;
  readonly launcherScriptPath?: string;
  readonly psBinary?: string;
  readonly pythonBinary?: string;
  readonly testPauseDir?: string;
  /** When set, only these pause point names wait. Omit to pause every point that the launcher reaches. */
  readonly testPausePoints?: readonly string[];
  /** R21-01: enable pinned `sigterm-delivered.barrier` for test freeze windows only (never in production). */
  readonly testSigtermBarrier?: boolean;
  /** R21-01: artificial delay inside the lifecycle I/O worker (test-only). */
  readonly testLifecycleIoDelayMs?: number;
  readonly testTimeScale?: number;
  readonly testExecShimScriptPath?: string;
  readonly custodyHmacKey?: string;
  readonly onOutput?: (chunk: WorkerOutputChunk) => void;
}

export interface LauncherSession {
  readonly launcherPid: number;
  readonly launcherStart: string;
  readonly pgidA: number;
  readonly custodyHmacKey: string;
  readonly writeConfinement: WriteConfinement;
  readonly pgidB: () => number | null;
  readonly isExited: () => boolean;
  readonly exitInfo: () => WorkerExitInfo | null;
  release(): Promise<{ readonly pgid: number; readonly leaderPid: number; readonly leaderStart: string }>;
  abort(): Promise<boolean>;
  stop(graceMs: number, deadlineMonoMs?: number): Promise<boolean>;
  shortenGrace(graceMs: number): Promise<boolean>;
  wait(): Promise<WorkerExitInfo>;
  waitLauncherExit(): Promise<void>;
  killLauncherHard(): void;
  closeParentPipe(): void;
  /** R23-02 test infra: close the host read ends of the launcher's output pipes (simulate host exit). */
  closeOutputPipes(): void;
}

export class LauncherHandshakeTimeoutError extends Error {
  readonly code = "LAUNCHER_HANDSHAKE_TIMEOUT";
  constructor(message = "launcher handshake timeout") {
    super(message);
    this.name = "LauncherHandshakeTimeoutError";
  }
}

export class LauncherReleaseTimeoutError extends Error {
  readonly code = "LAUNCHER_RELEASE_TIMEOUT";
  constructor(message = "launcher release ack timeout") {
    super(message);
    this.name = "LauncherReleaseTimeoutError";
  }
}

export class LauncherStartFailedError extends Error {
  readonly code = "LAUNCHER_START_FAILED";
  readonly execFailed: boolean;
  readonly refusedReason?: string;
  constructor(opts: { message: string; execFailed?: boolean; refusedReason?: string }) {
    super(opts.message);
    this.name = "LauncherStartFailedError";
    this.execFailed = opts.execFailed === true;
    if (opts.refusedReason !== undefined) {
      this.refusedReason = opts.refusedReason;
    }
  }
}

interface LauncherFrame {
  readonly type: string;
  readonly launcher_pid?: number;
  readonly launcher_start?: string;
  readonly pgid_A?: number;
  readonly pgid?: number;
  readonly leader_pid?: number;
  readonly leader_start?: string;
  readonly stream?: "stdout" | "stderr";
  readonly data_b64?: string;
  readonly exitCode?: number | null;
  readonly signal?: string | null;
  readonly groupEmptyConfirmed?: boolean;
  readonly execFailed?: boolean;
  readonly refusedReason?: string;
  readonly reason?: string;
  readonly wallclockTimedOut?: boolean;
  readonly outputTruncated?: boolean;
  readonly l0Exceeded?: {
    readonly resource: "cpu" | "memory" | "pids" | "disk" | "output";
    readonly observed: number;
    readonly threshold: number;
  };
  readonly l0SampleErrors?: number;
  readonly lifecycleFlushIncomplete?: boolean;
}

function emitDefaultSeatbeltWarn(event: string, fields?: Record<string, unknown>): void {
  try {
    process.stderr.write(`${JSON.stringify({ level: "warn", event, ...(fields ?? {}) })}\n`);
  } catch {
    // ignore stderr write error
  }
}

export async function startLauncher(opts: LauncherStartOptions): Promise<LauncherSession> {
  const launcherPath = opts.launcherScriptPath ?? DEFAULT_LAUNCHER_PATH;
  const marker = `cimedic-run-${opts.outboxId}`;
  const handshakeMs = opts.handshakeTimeoutMs ?? 9000;

  let seatbeltPolicy: string | null = null;
  if (opts.useSeatbelt && process.platform === "darwin") {
    const confinement =
      opts.preResolvedWriteConfinement !== undefined
        ? opts.preResolvedWriteConfinement
        : (opts.probeSeatbeltFn ?? probeSeatbelt)();
    if (confinement !== "seatbelt") {
      if (opts.requireSeatbelt === true) {
        throw new LauncherStartFailedError({
          message: "macOS Seatbelt write confinement unavailable",
          refusedReason: "seatbelt_unavailable",
        });
      }
      // Frozen D-10 §4: log warning (never silently) when falling back to write_confinement="none".
      // If caller already probed and logged preResolvedWriteConfinement, do not duplicate the warning.
      if (opts.preResolvedWriteConfinement === undefined) {
        const warnFields = {
          goal_id: opts.goalId,
          task_id: opts.taskId,
          outbox_id: opts.outboxId,
          write_confinement: "none",
        };
        if (opts.logger) {
          opts.logger.warn("seatbelt_unavailable_fallback_none", warnFields);
        } else {
          emitDefaultSeatbeltWarn("seatbelt_unavailable_fallback_none", warnFields);
        }
      }
    } else {
      const readOnlyTree =
        opts.readOnlyTree === true ||
        opts.role === "review" ||
        opts.role === "precheck" ||
        opts.trustedVerify !== undefined;
      seatbeltPolicy = buildSeatbeltPolicy({
        treeDir: opts.treeDir,
        tempDir: opts.tempDir,
        probeLockPath: path.join(opts.dataDir, "probe", `${opts.taskId}.lock`),
        readOnlyTree,
        custodyKeyDir: resolveHostCustodyKeyDir(opts.dataDir),
        hostRunStateDir: resolveHostRunStateDir(opts.dataDir),
        ...(opts.trustedVerify !== undefined
          ? {
              readAllowPaths: [
                path.join(DEFAULT_REPO_ROOT, "src"),
                path.join(DEFAULT_REPO_ROOT, "contracts"),
                path.join(DEFAULT_REPO_ROOT, "node_modules"),
                path.join(DEFAULT_REPO_ROOT, "package.json"),
              ],
            }
          : {}),
      });
    }
  }

  const effectiveWriteConfinement: WriteConfinement = seatbeltPolicy !== null ? "seatbelt" : "none";

  // R15-02 (A2 #2, A1 C1): Validate dataDir/metaDir confinement and register/persist custody HMAC key
  // STRICTLY BEFORE spawning launcher.js so any persistence or path error fails with 0 spawns,
  // 0 armed timers, and 0 unhandled rejections. Under write_confinement="none", keep the key strictly
  // in host RAM + private stdin pipe (NEVER write to <dataDir>/.host-custody-keys).
  ensureSafeDirWithin(opts.dataDir, opts.metaDir, 0o700);
  const knownSecrets = opts.knownSecrets ?? [];
  const redactedArgv = [opts.command, ...opts.args].map((arg) => redact(arg, knownSecrets).text);
  const custodyHmacKey =
    typeof opts.custodyHmacKey === "string" && /^[0-9a-f]{64}$/i.test(opts.custodyHmacKey)
      ? opts.custodyHmacKey.toLowerCase()
      : randomBytes(32).toString("hex");
  registerSupervisorCustodyKey(opts.outboxId, custodyHmacKey, opts.dataDir, {
    persistToDisk: effectiveWriteConfinement === "seatbelt",
    goalId: opts.goalId,
    taskId: opts.taskId,
    role: opts.role,
    writeConfinement: effectiveWriteConfinement,
  });
  let hostSealHmac: string | undefined;
  if (effectiveWriteConfinement === "seatbelt") {
    const masterSecret = getHostCustodyMasterSecret({ autoInitialize: true });
    if (masterSecret !== null) {
      hostSealHmac = computeHostCustodySealHmac({
        dataDir: opts.dataDir,
        outboxId: opts.outboxId,
        goalId: opts.goalId,
        taskId: opts.taskId,
        role: opts.role,
        custodyKeyHex: custodyHmacKey,
        masterSecret,
      });
    }
  }
  // R16-03 / R16-04 / R18-02 (A1 #2, A2 #3): Persist host-owned confinement & custody binding strictly OUTSIDE
  // child-writable `<workspace>/.cimedic/` BEFORE spawning launcher.js. Under Seatbelt confinement, seal the
  // record + disk custody key with `host_seal_hmac` keyed by host-only secret env material; under `none`,
  // NEVER write `.host-custody-keys/<outboxId>.key` or `host_seal_hmac`!
  writeHostRunState(opts.dataDir, {
    v: 1,
    outbox_id: opts.outboxId,
    goal_id: opts.goalId,
    task_id: opts.taskId,
    role: opts.role,
    meta_dir: opts.metaDir,
    write_confinement: effectiveWriteConfinement,
    key_source: effectiveWriteConfinement === "seatbelt" ? "disk" : "memory",
    trust_disk_ledger: false,
    ...(hostSealHmac !== undefined ? { host_seal_hmac: hostSealHmac } : {}),
    custody_required: true,
    released: false,
    ...(opts.role === "worker" ? { l0_state: "armed" as const } : {}),
  });

  // R18-02: Strictly strip any `CIMEDIC_*` or `DATABASE_URL` keys before forwarding opts.env to launcher.js!
  const sanitizedChildEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(opts.env ?? {})) {
    if (k === "DATABASE_URL" || k.startsWith("CIMEDIC_")) continue;
    sanitizedChildEnv[k] = v;
  }

  const nodeBinDir = path.dirname(process.execPath);
  const launcherEnv: Record<string, string> = {
    PATH: `${nodeBinDir}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
    HOME: opts.tempDir,
    TMPDIR: opts.tempDir,
    LANG: "C.UTF-8",
    LC_ALL: "C",
    TZ: "UTC",
  };
  if (opts.testPauseDir) {
    launcherEnv["NODE_ENV"] = "test";
    launcherEnv["CIMEDIC_TEST_PAUSE_DIR"] = opts.testPauseDir;
  }
  if (opts.testSigtermBarrier) {
    launcherEnv["NODE_ENV"] = "test";
    launcherEnv["CIMEDIC_TEST_SIGTERM_BARRIER"] = "1";
  }
  if (opts.testLifecycleIoDelayMs !== undefined && opts.testLifecycleIoDelayMs > 0) {
    launcherEnv["NODE_ENV"] = "test";
    launcherEnv["CIMEDIC_TEST_LIFECYCLE_IO_DELAY_MS"] = String(Math.floor(opts.testLifecycleIoDelayMs));
  }
  if (opts.testExecShimScriptPath) {
    launcherEnv["NODE_ENV"] = "test";
  }

  const proc = spawn(process.execPath, [launcherPath, "--outbox", opts.outboxId, "--marker", marker], {
    stdio: ["pipe", "pipe", "pipe"],
    env: launcherEnv,
    detached: true,
  });

  // R29-01 (A1 #1 / A2 #1): single-shot cleanup latch. The direct child handle is signaled at most
  // once and ONLY while it is still alive. Once the child has exited (exit/close observed, or Node has
  // already reaped it into exitCode/signalCode), the PID may be recycled by the OS — never signal it again.
  let childExited = false;
  let killSent = false;
  let killUnconfirmed = false;
  function closeControlPipesForUnconfirmedKill(): void {
    // R30-02: when direct SIGKILL delivery fails, close the control pipes so the launcher observes a
    // parent disconnect and reclaims itself (launcher.js exits on stdin end/close). Never silently
    // orphan a live launcher whose kill could not be delivered.
    try { proc.stdin?.end(); } catch { /* ignore */ }
    try { (proc.stdin as unknown as { destroy?: () => void })?.destroy?.(); } catch { /* ignore */ }
    try { (proc.stdout as unknown as { destroy?: () => void })?.destroy?.(); } catch { /* ignore */ }
    try { (proc.stderr as unknown as { destroy?: () => void } | null)?.destroy?.(); } catch { /* ignore */ }
  }
  function killChildOnce(): void {
    if (killSent || childExited) return;
    const procState = proc as unknown as { exitCode: number | null; signalCode: string | null };
    if (procState.exitCode !== null || procState.signalCode !== null) {
      childExited = true;
      return;
    }
    // Signal through the live ChildProcess handle (not a bare process.kill(pid)) so a closed handle
    // after exit cannot dispatch a signal to a reused PID.
    let delivered = false;
    try {
      delivered = proc.kill("SIGKILL");
    } catch {
      delivered = false;
    }
    if (delivered) {
      // R29-01 / R30-02: ONLY latch the single-shot kill once delivery actually succeeded.
      killSent = true;
      return;
    }
    // R30-02 (A2 #3): delivery failed (false or throw). Do NOT latch — preserve unconfirmed custody,
    // close the control pipes immediately, durably record the launcher identity for later reclaim, and
    // allow a subsequent cleanup call to retry while the child is still alive.
    killUnconfirmed = true;
    closeControlPipesForUnconfirmedKill();
    const launcherPid = proc.pid ?? 0;
    if (launcherPid > 1) {
      try {
        updateHostRunState(opts.dataDir, opts.outboxId, { launcher_pid: launcherPid, pgid_A: launcherPid });
      } catch {
        // Best-effort custody enrichment; the unconfirmed flag still surfaces to the caller.
      }
    }
  }

  function killPreReadyLauncherGroup(): void {
    // R28-01: before Group A 4-point verification, NEVER authorize SIGKILL(-pgid).
    // R29-01: single-shot, live-handle-only cleanup of the direct child (never the process group).
    killChildOnce();
  }

  function killLauncherHard(): void {
    killChildOnce();
  }

  const procStdin = proc.stdin;
  const procStdout = proc.stdout;
  if (!procStdin || !procStdout) {
    killPreReadyLauncherGroup();
    throw new Error("launcher spawned without stdio pipes");
  }

  let currentPgidB: number | null = null;
  let abortedBeforeRelease = false;
  // R23-02 (A2 #1): once a single `release` (go) byte has been written, Group B may already be spawned
  // detached even before the `started` frame arrives. An abort in that window must NEVER be classified
  // as a clean pre-release exit (`groupEmptyConfirmed: true`); the host fails closed and independently
  // reclaims, because a detached worker can be running with no `started` proof yet.
  let releaseSent = false;
  let exitResolved = false;
  let pipeBroken = false;
  let exitResult: WorkerExitInfo | null = null;
  const exitWaiters: Array<(info: WorkerExitInfo) => void> = [];
  let readyWaiter: { resolve: (f: LauncherFrame) => void; reject: (err: Error) => void } | null = null;
  let startedWaiter: { resolve: (f: LauncherFrame) => void; reject: (err: Error) => void } | null = null;

  // R3-2 (A2 C1): Attach error handlers on child process and ALL stdio streams immediately
  // before any writes so broken-pipe races (EPIPE) NEVER escape as unhandled stream errors.
  procStdin.on("error", () => {
    pipeBroken = true;
  });
  procStdout.on("error", () => {
    pipeBroken = true;
  });
  proc.stderr?.on("error", () => {
    // ignore stderr stream errors
  });
  proc.on("error", (err: Error) => {
    pipeBroken = true;
    finishExit({
      exitCode: null,
      signal: null,
      groupEmptyConfirmed: false,
      launcherExitedAbnormally: true,
      refusedReason: `launcher spawn/process error: ${err.message}`,
    });
  });

  function settleWaiter(
    which: "ready" | "started",
    outcome: { ok: true; frame: LauncherFrame } | { ok: false; err: Error },
  ): void {
    const waiter = which === "ready" ? readyWaiter : startedWaiter;
    if (!waiter) return;
    if (which === "ready") readyWaiter = null;
    else startedWaiter = null;
    if (outcome.ok) waiter.resolve(outcome.frame);
    else waiter.reject(outcome.err);
  }

  function finishExit(info: WorkerExitInfo): void {
    if (exitResolved) return;
    exitResolved = true;
    exitResult = info;
    for (const w of exitWaiters.splice(0)) w(info);
    settleWaiter("ready", { ok: false, err: new Error(`launcher exited before ready (code=${String(info.exitCode)})`) });
    settleWaiter("started", { ok: false, err: new Error(`launcher exited before started (code=${String(info.exitCode)})`) });
  }

  let stdoutBuf = "";
  procStdout.on("data", (chunk: Uint8Array) => {
    stdoutBuf += Buffer.from(chunk).toString("utf8");
    while (true) {
      const nl = stdoutBuf.indexOf("\n");
      if (nl === -1) break;
      const line = stdoutBuf.slice(0, nl).trim();
      stdoutBuf = stdoutBuf.slice(nl + 1);
      if (!line) continue;
      let frame: LauncherFrame;
      try {
        frame = JSON.parse(line) as LauncherFrame;
      } catch {
        continue;
      }
      if (frame.type === "ready") {
        settleWaiter("ready", { ok: true, frame });
      } else if (frame.type === "started") {
        currentPgidB = frame.pgid ?? null;
        settleWaiter("started", { ok: true, frame });
      } else if (frame.type === "start_failed") {
        const msg = frame.refusedReason
          ? `launcher start refused: ${frame.refusedReason}`
          : `launcher start failed: ${frame.reason ?? "exec_failed"}`;
        settleWaiter("started", {
          ok: false,
          err: new LauncherStartFailedError({
            message: msg,
            execFailed: frame.execFailed === true,
            ...(frame.refusedReason !== undefined ? { refusedReason: frame.refusedReason } : {}),
          }),
        });
      } else if (frame.type === "output" && opts.onOutput && frame.data_b64 !== undefined) {
        opts.onOutput({
          stream: frame.stream === "stderr" ? "stderr" : "stdout",
          chunk: Buffer.from(frame.data_b64, "base64"),
        });
      } else if (frame.type === "exited") {
        let clearFailed = false;
        if (frame.lifecycleFlushIncomplete !== true) {
          try {
            clearExitAuditPending(opts.dataDir, opts.outboxId);
          } catch {
            clearFailed = true;
          }
        }
        const info: WorkerExitInfo = {
          exitCode: frame.exitCode ?? null,
          signal: frame.signal ?? null,
          groupEmptyConfirmed: frame.groupEmptyConfirmed === true,
          launcherExitedAbnormally: false,
          ...(frame.execFailed ? { execFailed: true } : {}),
          ...(frame.refusedReason !== undefined ? { refusedReason: frame.refusedReason } : {}),
          ...(frame.wallclockTimedOut ? { wallclockTimedOut: true } : {}),
          ...(frame.outputTruncated ? { outputTruncated: true } : {}),
          ...(frame.l0Exceeded ? { l0Exceeded: frame.l0Exceeded } : {}),
          ...(typeof frame.l0SampleErrors === "number" ? { l0SampleErrors: frame.l0SampleErrors } : {}),
          ...(frame.lifecycleFlushIncomplete || clearFailed ? { lifecycleFlushIncomplete: true } : {}),
        };
        finishExit(info);
      }
    }
  });

  let launcherStderr = "";
  proc.stderr?.on("data", (chunk: Uint8Array) => {
    if (launcherStderr.length < 4096) {
      launcherStderr += Buffer.from(chunk).toString("utf8");
    }
  });

  let resolveProcExit: (() => void) | null = null;
  const procExitPromise = new Promise<void>((resolve) => {
    resolveProcExit = resolve;
  });

  proc.once("exit", () => {
    childExited = true;
    resolveProcExit?.();
    resolveProcExit = null;
  });
  // R22-fix: Node's `exit` event can fire while launcher stdout is still draining, so synthesizing an
  // abnormal exit there races (and can discard) a fully flushed `exited` frame still unread in the pipe.
  // `close` fires only after every stdio stream ended, i.e. after all flushed frames were parsed above.
  proc.once("close", (code, sig) => {
    childExited = true;
    if (abortedBeforeRelease) {
      finishExit({
        exitCode: code,
        signal: sig,
        groupEmptyConfirmed: true,
        launcherExitedAbnormally: false,
      });
      return;
    }
    // Launcher process itself exited without sending an explicit 'exited' frame -> unconfirmed!
    const exitAuditUnconfirmed = launcherStderr.includes("exit_audit_unconfirmed");
    finishExit({
      exitCode: code,
      signal: sig,
      groupEmptyConfirmed: false,
      launcherExitedAbnormally: true,
      ...(exitAuditUnconfirmed ? { exitAuditUnconfirmed: true } : {}),
      ...(launcherStderr.trim() && !exitAuditUnconfirmed
        ? { refusedReason: launcherStderr.trim().slice(0, 500) }
        : {}),
    });
  });

  const readyPromise = new Promise<LauncherFrame>((resolve, reject) => {
    readyWaiter = { resolve, reject };
  });

  const handshakeTimer = setTimeout(() => {
    killPreReadyLauncherGroup();
    settleWaiter("ready", { ok: false, err: new LauncherHandshakeTimeoutError() });
  }, handshakeMs);

  const initMsg = {
    type: "init",
    dataDir: opts.dataDir,
    metaDir: opts.metaDir,
    treeDir: opts.treeDir,
    tempDir: opts.tempDir,
    goalId: opts.goalId,
    taskId: opts.taskId,
    outboxId: opts.outboxId,
    ...(opts.lifecycleOutboxId !== undefined ? { lifecycleOutboxId: opts.lifecycleOutboxId } : {}),
    role: opts.role,
    command: opts.command,
    args: opts.args,
    redactedArgv,
    env: sanitizedChildEnv,
    knownSecrets,
    custodyHmacKey,
    writeConfinement: effectiveWriteConfinement,
    ...(opts.workerTimeoutMs !== undefined ? { workerTimeoutMs: opts.workerTimeoutMs } : {}),
    l0Config: opts.l0Config ?? {},
    chaosProbe: opts.chaosProbe ?? false,
    seatbeltPolicy,
    ...(opts.trustedVerify !== undefined ? { trustedVerify: opts.trustedVerify } : {}),
    ...(opts.psBinary !== undefined ? { psBinary: opts.psBinary } : {}),
    ...(opts.pythonBinary !== undefined ? { pythonBinary: opts.pythonBinary } : {}),
    testPauseDir: opts.testPauseDir,
    ...(opts.testPausePoints !== undefined ? { testPausePoints: opts.testPausePoints } : {}),
    testTimeScale: opts.testTimeScale,
    ...(opts.testExecShimScriptPath !== undefined ? { testExecShimScriptPath: opts.testExecShimScriptPath } : {}),
  };
  const stdin = procStdin;
  function writeCmd(cmd: Record<string, unknown>): boolean {
    if (exitResolved || pipeBroken || stdin.destroyed || stdin.writableEnded || !stdin.writable) {
      return false;
    }
    try {
      stdin.write(`${JSON.stringify(cmd)}\n`, (err) => {
        if (err) {
          pipeBroken = true;
        }
      });
      return true;
    } catch {
      pipeBroken = true;
      return false;
    }
  }

  function writeCmdAsync(cmd: Record<string, unknown>): Promise<boolean> {
    if (exitResolved || pipeBroken || stdin.destroyed || stdin.writableEnded || !stdin.writable) {
      return Promise.resolve(false);
    }
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (ok: boolean): void => {
        if (settled) return;
        settled = true;
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), 300);
      try {
        stdin.write(`${JSON.stringify(cmd)}\n`, (err) => {
          clearTimeout(timer);
          if (err) {
            pipeBroken = true;
            finish(false);
            return;
          }
          finish(!pipeBroken);
        });
      } catch {
        clearTimeout(timer);
        pipeBroken = true;
        finish(false);
      }
    });
  }

  let readyFrame: LauncherFrame;
  try {
    if (!writeCmd(initMsg)) {
      throw new Error("launcher control pipe closed before init");
    }
    readyFrame = await readyPromise;
  } catch (err) {
    clearTimeout(handshakeTimer);
    readyWaiter = null;
    readyPromise.catch(() => {});
    killPreReadyLauncherGroup();
    // R30-02: surface explicit unconfirmed custody/exit when the cleanup kill could not be delivered,
    // rather than throwing a bare handshake error that hides a potentially live orphan launcher.
    if (killUnconfirmed && err instanceof Error) {
      (err as Error & { launcherKillUnconfirmed?: boolean }).launcherKillUnconfirmed = true;
    }
    throw err;
  } finally {
    clearTimeout(handshakeTimer);
  }

  const readyLauncherPid = readyFrame.launcher_pid ?? proc.pid ?? 0;
  const readyLauncherStart = readyFrame.launcher_start ?? "";
  const readyPgidA = readyFrame.pgid_A ?? proc.pid ?? 0;
  try {
    updateHostRunState(opts.dataDir, opts.outboxId, {
      ...(readyLauncherPid > 1 ? { launcher_pid: readyLauncherPid } : {}),
      ...(readyLauncherStart ? { launcher_start: readyLauncherStart } : {}),
      ...(readyPgidA > 1 ? { pgid_A: readyPgidA } : {}),
    });
  } catch {
    // Non-fatal metadata enrichment; pre-spawn host run state is already durable on disk
  }

  return {
    launcherPid: readyLauncherPid,
    launcherStart: readyLauncherStart,
    pgidA: readyPgidA,
    custodyHmacKey,
    writeConfinement: effectiveWriteConfinement,
    pgidB: () => currentPgidB,
    isExited: () => exitResolved,
    exitInfo: () => exitResult,

    async release() {
      if (exitResolved) {
        throw new Error(`launcher already exited before release (code=${String(exitResult?.exitCode)})`);
      }
      // R16-04 / R17-02 (A1 C2, A2 C1): Durably record release intent in host-owned `.host-run-state`
      // (atomic file + parent-dir fsync) STRICTLY BEFORE sending a single `release` byte to launcher!
      // If missing, corrupt, or fsync fails, abort cleanly pre-release with ZERO `release` bytes sent!
      let releasePersisted = false;
      let persistErr: unknown = null;
      try {
        markExitAuditPending(opts.dataDir, opts.outboxId);
        releasePersisted = updateHostRunState(opts.dataDir, opts.outboxId, {
          released: true,
          released_at: new Date().toISOString(),
          custody_required: true,
          exit_audit_pending: true,
        });
      } catch (err) {
        persistErr = err;
        releasePersisted = false;
      }
      if (!releasePersisted) {
        abortedBeforeRelease = true;
        try {
          await writeCmdAsync({ type: "abort" });
        } catch {
          // ignore best-effort abort pipe error
        }
        const detail =
          persistErr instanceof Error
            ? persistErr.message
            : persistErr !== null
              ? String(persistErr)
              : `host run state missing or corrupt for ${opts.outboxId}`;
        throw new LauncherStartFailedError({
          message: `failed to durably persist host release state before release: ${detail}`,
          refusedReason: "host_release_state_persist_failed",
        });
      }
      const releaseTimeoutMs = opts.releaseTimeoutMs ?? 10000;
      const startedPromise = new Promise<LauncherFrame>((resolve, reject) => {
        startedWaiter = { resolve, reject };
      });
      const releaseTimer = setTimeout(() => {
        settleWaiter("started", { ok: false, err: new LauncherReleaseTimeoutError() });
      }, releaseTimeoutMs);
      if (!writeCmd({ type: "release" })) {
        clearTimeout(releaseTimer);
        startedWaiter = null;
        startedPromise.catch(() => {});
        throw new Error("launcher control pipe closed before release");
      }
      // R23-02: go is now emitted; Group B is potentially started from this point onward.
      releaseSent = true;
      let frame: LauncherFrame;
      try {
        frame = await startedPromise;
      } finally {
        clearTimeout(releaseTimer);
      }
      const pgidBVal = frame.pgid ?? 0;
      const leaderPidVal = frame.leader_pid ?? 0;
      const leaderStartVal = frame.leader_start ?? "";
      try {
        updateHostRunState(opts.dataDir, opts.outboxId, {
          ...(pgidBVal > 1 ? { pgid_B: pgidBVal } : {}),
          ...(leaderPidVal > 1 ? { leader_pid: leaderPidVal } : {}),
          ...(leaderStartVal ? { leader_start: leaderStartVal } : {}),
        });
      } catch {
        // Non-fatal metadata enrichment; release flag is already durable on disk
      }
      return {
        pgid: pgidBVal,
        leaderPid: leaderPidVal,
        leaderStart: leaderStartVal,
      };
    },

    async abort(): Promise<boolean> {
      if (exitResolved) return true;
      // R23-02: only a genuinely pre-go abort (no release byte sent AND no started pgid) may be
      // classified as a clean pre-release exit. Once go was emitted, fail closed so the host
      // independently reclaims Group B instead of trusting a vacuous groupEmptyConfirmed.
      if (currentPgidB === null && !releaseSent) {
        abortedBeforeRelease = true;
      }
      return writeCmdAsync({ type: "abort" });
    },

    async stop(graceMs: number, deadlineMonoMs?: number): Promise<boolean> {
      if (exitResolved) {
        return exitResult?.groupEmptyConfirmed === true && !exitResult?.launcherExitedAbnormally;
      }
      return writeCmdAsync({
        type: "stop",
        graceMs,
        ...(deadlineMonoMs !== undefined ? { deadlineMonoMs } : {}),
      });
    },

    async shortenGrace(graceMs: number): Promise<boolean> {
      if (exitResolved) {
        return exitResult?.groupEmptyConfirmed === true && !exitResult?.launcherExitedAbnormally;
      }
      return writeCmdAsync({ type: "shorten_grace", graceMs });
    },

    wait() {
      if (exitResult) return Promise.resolve(exitResult);
      return new Promise<WorkerExitInfo>((resolve) => {
        exitWaiters.push(resolve);
      });
    },

    waitLauncherExit() {
      return procExitPromise;
    },

    killLauncherHard,

    closeParentPipe() {
      try {
        procStdin.end();
      } catch {
        // ignore
      }
    },

    closeOutputPipes() {
      try {
        (procStdout as unknown as { destroy?: () => void }).destroy?.();
      } catch {
        // ignore
      }
      try {
        (proc.stderr as unknown as { destroy?: () => void } | null)?.destroy?.();
      } catch {
        // ignore
      }
    },
  };
}
