// CommandRunnerFactory ("host", "fake") via C1 createFactory (C1-ARCH-02, C7-INT-02, C7-CLI-05).
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import * as nodeFs from "node:fs";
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
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { homedir, platform, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ulid } from "ulid";
import { createFactory, createStreamRedactor, type FieldError } from "../../../shared-kernel/index.js";
import {
  assertNoUntrustedSymlinkInAncestors,
  buildTrustedTargetPathEnv,
  readRegularFileNoFollow,
  removeReadOnlyTree,
  resolveTrustedSystemGitDir,
} from "../../application/git-safety.js";
import type {
  CommandRunner,
  CommandRunRequest,
  CommandRunResult,
  ConfinementProbeResult,
} from "../../ports/command-runner.js";

export type DescendantScanResult =
  | { readonly status: "confirmed_empty" }
  | {
      readonly status: "alive_found";
      readonly pids: readonly number[];
      readonly pidStartTimes?: Readonly<Record<number, string>>;
    }
  | {
      readonly status: "unverified";
      readonly reason: string;
      readonly matchedPids?: readonly number[];
      readonly matchedPidStartTimes?: Readonly<Record<number, string>>;
    };

export type DescendantIdentityStatus = "match" | "mismatch" | "gone" | "unverified";

export interface ScannerExecOptions {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string>>;
}

export interface DescendantScanOptions {
  readonly osPlatform?: string;
  readonly procRoot?: string;
  /** Optional kernel kinfo_proc start-time lower bound (`tv_sec.tv_usec`, e.g. launcherStartTime) for Seatbelt custody scans. */
  readonly minStartTime?: string;
  /** Test-only override for the pinned `/usr/bin/python3` path on darwin. */
  readonly darwinPythonPath?: string;
  readonly execCommand?: (
    cmd: string,
    args: readonly string[],
    spawnOpts?: ScannerExecOptions,
  ) => { readonly status: number | null; readonly stdout: string; readonly error?: Error };
}

export interface ProcessGroupMember {
  readonly pid: number;
  readonly startTime: string | null;
  readonly pgid: number;
  readonly tagged: boolean;
}

export type ProcessGroupInspectResult =
  | { readonly status: "empty" }
  | { readonly status: "members"; readonly members: readonly ProcessGroupMember[] }
  | { readonly status: "unverified"; readonly reason: string };

export interface ProcessGroupOps {
  readonly signalGroup: (pgid: number, signal: "SIGKILL" | 0) => void;
  readonly signalLeader?: (pid: number, signal: "SIGKILL" | 0) => void;
  readonly signalDescendant?: (pid: number, signal: "SIGKILL" | 0) => void;
  readonly scanRunIdDescendants?: (runId: string) => DescendantScanResult | number[];
  readonly verifyDescendantIdentity?: (
    pid: number,
    runId: string,
    expectedStartTime?: string | null,
  ) => DescendantIdentityStatus | boolean;
  readonly scanSeatbeltCustodyDescendants?: (runId: string, opts?: DescendantScanOptions) => DescendantScanResult;
  readonly verifySeatbeltCustody?: (
    pid: number,
    runId: string,
    expectedStartTime?: string | null,
  ) => DescendantIdentityStatus;
  readonly inspectProcessGroup?: (pgid: number, runId: string) => ProcessGroupInspectResult;
  readonly getProcessStartTime?: (pid: number) => string | null;
  readonly getProcessPgid?: (pid: number) => number | null;
  /** Optional record unlink hook for deterministic retirement-order & retry testing (R9-03 / A2 #4). */
  readonly unlinkRecord?: (recordPath: string) => void;
  /** Optional directory fsync hook for strict pre-exec durability testing (R13-04 / A1 #3 / A2 #3). */
  readonly fsyncDir?: (dirPath: string) => void;
  readonly maxWaitMs?: number;
  readonly pollMs?: number;
}

export interface ReconcilePrecheckCleanupOps extends Partial<ProcessGroupOps> {
  readonly removeSnapshotParent?: (snapshotParent: string) => void;
  readonly allowedSnapshotRoots?: readonly string[];
  /** Out-of-boundary custody trust root directory (outside `dataDir`) required to verify `linux-subreaper` receipts. */
  readonly custodyStateDir?: string;
}

export interface BlockedCleanupEntry {
  readonly runId: string | null;
  readonly recordPaths: readonly string[];
  readonly snapshotParent: string | null;
  readonly reason: string;
}

export interface ReconcilePrecheckCleanupResult {
  readonly ok: boolean;
  readonly recovered: readonly string[];
  readonly blocked: readonly BlockedCleanupEntry[];
  readonly activeSkipped?: readonly string[];
}

export type CleanupConfirmation =
  | { readonly confirmed: true }
  | { readonly confirmed: false; readonly reason: string };

export interface CustodyBoundaryProbeResult {
  readonly available: boolean;
  readonly kind: "seatbelt" | "bwrap" | "linux-subreaper" | "custom" | "none";
  readonly binaryPath?: string;
}

export interface SeatbeltProbeChildHandle {
  readonly pid: number;
  readonly startTime: string | null;
  readonly pgid: number | null;
  readonly hasExited: () => boolean;
  readonly waitForReap: (timeoutMs: number) => boolean;
}

export interface SeatbeltProbeSupervisorOps {
  readonly spawnProbe: (runId: string) => SeatbeltProbeChildHandle | null;
  readonly verifyAttribution: (opts: { readonly runId: string; readonly confinedPid: number }) => boolean;
  readonly getProcessStartTime?: (pid: number) => string | null;
  readonly getProcessPgid?: (pid: number) => number | null;
  readonly signalGroup?: (pgid: number, sig: "SIGKILL") => void;
  readonly signalPid?: (pid: number, sig: "SIGKILL") => void;
}

export interface SeatbeltProbeSupervisorResult {
  readonly ok: boolean;
  readonly signaled: boolean;
  readonly reaped: boolean;
  readonly reason?: string;
}

export interface HostCommandRunnerConfig {
  readonly timeoutMs?: number;
  readonly allowUnconfined?: boolean;
  readonly confinementProbe?: (scratchDir: string, pathEnv: string) => ConfinementProbeResult;
  readonly custodyBoundaryProbe?: (scratchDir: string, pathEnv: string) => CustodyBoundaryProbeResult;
  readonly confinementWrapper?: (
    scratchDir: string,
    innerArgv: readonly string[],
  ) => { readonly command: string; readonly args: readonly string[] };
  readonly processGroupOps?: ProcessGroupOps;
  /** Optional test-only absolute executable path replacing Python subreaper wrapper in `linux-subreaper` mode. */
  readonly linuxSubreaperCommand?: string;
  /** Out-of-boundary custody trust directory (disjoint from `dataDir`/scratch/snapshot) required for `linux-subreaper`. */
  readonly custodyStateDir?: string;
  /** Optional probe override verifying OS-enforced write denial against the target process on `custodyStateDir`. */
  readonly custodyWriteIsolationProbe?: (
    trustDir: string,
  ) => { readonly isolated: boolean; readonly reason?: string };
  /** Optional Linux `bwrap` mount/scan overrides (for testing strict fail-closed socket scanning). */
  readonly bwrapOptions?: Pick<
    LinuxBwrapArgsOptions,
    "systemRoDirs" | "etcRoPaths" | "scanMaxDepth" | "scanMaxEntries"
  >;
  /**
   * Optional test-only environment seam (ignored when `NODE_ENV === "production"`) allowing non-Linux test hosts
   * to exercise the real `defaultConfinementProbe` / `defaultCustodyBoundaryProbe` Linux `bwrap` self-check path.
   */
  readonly linuxBwrapSelfCheckTestEnv?: {
    readonly platform?: "linux";
    readonly bwrapBinaryPath?: string;
  };
}

/**
 * Production Linux PR_SET_CHILD_SUBREAPER custody wrapper (R11-04 / R12-04 / A1 C3 / A2 #2):
 * - Isolates itself in its own PGID (`os.setpgid(0, 0)`) and spawns the worker in a separate
 *   worker PGID (`preexec_fn=os.setpgrp`) so worker PGID SIGKILL never kills the subreaper.
 * - Reports `WORKER_PGID:<pid>` and `SUBREAPER_META:<subPid>:<subStart>:<workerPgid>:<workerStart>` on FD 6.
 * - NEVER discards verified `(pid, starttime)` descendants when another `/proc/<pid>` entry fails to read:
 *   always signals & reaps all verified descendants while recording `REAP_UNCONFIRMED` on incomplete scans.
 * - Re-verifies `(ppid, starttime)` before signaling any PID and NEVER blindly signals `-child.pid` after
 *   `child` has been reaped (`child_reaped = True`).
 * - Writes durable `REAP_CONFIRMED\n` + `fsync` to pre-opened FD 7 (`<runId>.reaped`) upon verified ECHILD +
 *   error-free empty `/proc` across two consecutive sweeps so supervisor crash recovery can verify completion.
 */
export const LINUX_SUBREAPER_PY = [
  "import ctypes, errno, fcntl, os, select, signal, socket, sys, time",
  "PROC_ROOT = os.environ.get('CIMEDIC_PROC_ROOT', '/proc')",
  "def note_exec(initial, current, already):",
  "    if already:",
  "        return True",
  "    return bool(current) and current != initial",
  "def classify_exit(polled, exec_confirmed, stop_requested, stop_signum):",
  "    worker_signal = None",
  "    if polled is not None:",
  "        if polled >= 0:",
  "            rc = polled",
  "        else:",
  "            worker_signal = -polled",
  "            rc = 128 + worker_signal",
  "    elif stop_requested:",
  "        rc = 128 + (stop_signum if stop_signum > 0 else signal.SIGTERM)",
  "    else:",
  "        rc = 1",
  "    return (rc, worker_signal, exec_confirmed)",
  "if os.environ.get('CIMEDIC_SUBREAPER_SELFTEST') == '1':",
  "    assert note_exec(b'a', b'b', False) is True",
  "    assert note_exec(b'a', b'a', False) is False",
  "    rc, sig, ex = classify_exit(-15, True, True, signal.SIGTERM)",
  "    assert sig == 15 and rc == 143 and ex is True",
  "    rc, sig, ex = classify_exit(None, False, True, signal.SIGTERM)",
  "    assert sig is None and rc == 128 + signal.SIGTERM",
  "    assert note_exec(b'old', b'new', False) is True",
  "    rc, sig, ex = classify_exit(-9, True, True, signal.SIGTERM)",
  "    assert sig == 9 and ex is True and rc == 137",
  "    sys.exit(0)",
  "PROOF_FD = 9",
  "def close_leaked_fds(keep_proof):",
  "    try:",
  "        limit = int(os.sysconf('SC_OPEN_MAX'))",
  "    except (OSError, ValueError, AttributeError):",
  "        limit = 256",
  "    if limit < 64:",
  "        limit = 64",
  "    if limit > 1024:",
  "        limit = 1024",
  "    os.closerange(6, PROOF_FD)",
  "    if keep_proof:",
  "        os.closerange(PROOF_FD + 1, limit)",
  "    else:",
  "        os.closerange(PROOF_FD, limit)",
  "def spawn_with_exec_proof(argv):",
  "    # A socket end can be reopened O_RDONLY|O_CLOEXEC through /dev/fd on macOS,",
  "    # unlike a pipe write end. The kernel still drops it on the target execve.",
  "    r, w = socket.socketpair()",
  "    pid = os.fork()",
  "    if pid == 0:",
  "        try:",
  "            r.close()",
  "            os.setpgrp()  # preexec_fn=os.setpgrp",
  "            if w.fileno() != PROOF_FD:",
  "                os.dup2(w.fileno(), PROOF_FD)",
  "                w.close()",
  "            else:",
  "                w.detach()",
  "            for keep in (3, 4, 5, PROOF_FD):",
  "                try:",
  "                    fl = fcntl.fcntl(keep, fcntl.F_GETFD)",
  "                    fcntl.fcntl(keep, fcntl.F_SETFD, fl & ~fcntl.FD_CLOEXEC)",
  "                except OSError:",
  "                    pass",
  "            close_leaked_fds(True)",
  "            os.environ['CIMEDIC_TARGET_PROOF_FD'] = str(PROOF_FD)",
  "            os.execv(argv[0], argv)",
  "        except OSError as e:",
  "            try:",
  "                os.write(PROOF_FD, str(int(e.errno)).encode('ascii'))",
  "            except OSError:",
  "                pass",
  "            os._exit(127)",
  "    w.close()",
  "    return (pid, r.detach())",
  "def drain_proof(fd):",
  "    err = b''",
  "    while True:",
  "        chunk = os.read(fd, 64)",
  "        if not chunk:",
  "            return err",
  "        err += chunk",
  "def proof_means_target_exec(err, polled):",
  "    if err != b'':",
  "        return False",
  "    if polled is not None and polled < 0:",
  "        return False",
  "    return True",
  "class ProofProc(object):",
  "    def __init__(self, argv):",
  "        self.pid, self._proof_r = spawn_with_exec_proof(argv)",
  "        self.exec_err = None",
  "        self._proof_buf = b''",
  "        self._proof_done = False",
  "        self.returncode = None",
  "        try:",
  "            fl = fcntl.fcntl(self._proof_r, fcntl.F_GETFL)",
  "            fcntl.fcntl(self._proof_r, fcntl.F_SETFL, fl | os.O_NONBLOCK)",
  "        except OSError:",
  "            pass",
  "    def poll_proof(self):",
  "        if self._proof_done:",
  "            return self.exec_err",
  "        while True:",
  "            try:",
  "                chunk = os.read(self._proof_r, 64)",
  "            except OSError as e:",
  "                if e.errno in (errno.EAGAIN, errno.EWOULDBLOCK):",
  "                    return None",
  "                self.exec_err = self._proof_buf or b'?'",
  "                self._proof_done = True",
  "                return self.exec_err",
  "            if chunk == b'':",
  "                self.exec_err = self._proof_buf",
  "                self._proof_done = True",
  "                return self.exec_err",
  "            self._proof_buf += chunk",
  "    def poll(self):",
  "        if self.returncode is not None:",
  "            return self.returncode",
  "        try:",
  "            p, status = os.waitpid(self.pid, os.WNOHANG)",
  "        except OSError:",
  "            return None",
  "        if p == 0:",
  "            return None",
  "        if os.WIFEXITED(status):",
  "            self.returncode = os.WEXITSTATUS(status)",
  "        elif os.WIFSIGNALED(status):",
  "            self.returncode = -os.WTERMSIG(status)",
  "        else:",
  "            self.returncode = 1",
  "        return self.returncode",
  "    def kill(self):",
  "        try:",
  "            os.kill(self.pid, signal.SIGKILL)",
  "        except OSError:",
  "            pass",
  "if os.environ.get('CIMEDIC_SUBREAPER_EXEC_PIPE_SELFTEST') == '1':",
  "    ok_pid, ok_r = spawn_with_exec_proof([sys.executable, '-c', 'import sys; sys.exit(200)'])",
  "    try:",
  "        _p, ok_status = os.waitpid(ok_pid, 0)",
  "    except OSError:",
  "        ok_status = 0",
  "    ok_rc = os.WEXITSTATUS(ok_status) if os.WIFEXITED(ok_status) else 1",
  "    ok_err = drain_proof(ok_r)",
  "    if ok_err != b'' or ok_rc != 200:",
  "        sys.stdout.write('EXEC_PIPE_BAD\\n')",
  "        sys.exit(1)",
  "    sys.stdout.write('EXEC_PIPE_OK:200\\n')",
  "    bad_pid, bad_r = spawn_with_exec_proof(['/no/such/cimedic-binary-r30'])",
  "    try:",
  "        os.waitpid(bad_pid, 0)",
  "    except OSError:",
  "        pass",
  "    bad_err = drain_proof(bad_r)",
  "    if bad_err == b'':",
  "        sys.exit(1)",
  "    sys.stdout.write('EXEC_PIPE_ERR\\n')",
  "    sys.exit(0)",
  "if os.environ.get('CIMEDIC_SUBREAPER_FD_WHITELIST_SELFTEST') == '1':",
  "    def _pipe_onto(target, park):",
  "        r, w = os.pipe()",
  "        if r == target:",
  "            r = os.dup(r)",
  "            os.close(target)",
  "        if w != target:",
  "            os.dup2(w, target)",
  "            os.close(w)",
  "        if r != park:",
  "            os.dup2(r, park)",
  "            os.close(r)",
  "        return park",
  "    status_r = _pipe_onto(6, 20)",
  "    receipt_r = _pipe_onto(7, 21)",
  "    report_r = _pipe_onto(4, 22)",
  "    pid = os.fork()",
  "    if pid == 0:",
  "        try:",
  "            os.close(status_r)",
  "            os.close(report_r)",
  "            os.close(receipt_r)",
  "            os.setpgrp()  # preexec_fn=os.setpgrp",
  "            close_leaked_fds(False)",
  "            def _st(n):",
  "                try:",
  "                    os.fstat(n)",
  "                    return b'OPEN'",
  "                except OSError:",
  "                    return b'CLOSED'",
  "            os.write(4, b'FD6_' + _st(6) + b'\\nFD7_' + _st(7) + b'\\n')",
  "            os.execv(sys.executable, [sys.executable, '-c', 'import time; time.sleep(30)'])",
  "        except OSError:",
  "            os._exit(127)",
  "    try:",
  "        os.close(4)",
  "    except OSError:",
  "        pass",
  "    report = b''",
  "    while b'FD7_' not in report:",
  "        chunk = os.read(report_r, 64)",
  "        if not chunk:",
  "            break",
  "        report += chunk",
  "    sys.stdout.write(report.decode('utf-8', 'replace'))",
  "    os.close(6)",
  "    ready, _, _ = select.select([status_r], [], [], 1.0)",
  "    if ready and os.read(status_r, 16) == b'':",
  "        sys.stdout.write('STATUS_EOF\\n')",
  "    else:",
  "        sys.stdout.write('STATUS_HELD\\n')",
  "    try:",
  "        os.kill(pid, signal.SIGKILL)",
  "    except OSError:",
  "        pass",
  "    try:",
  "        os.waitpid(pid, 0)",
  "    except OSError:",
  "        pass",
  "    sys.exit(0)",
  "if os.environ.get('CIMEDIC_SUBREAPER_TWO_STAGE_SELFTEST') == '1':",
  "    mode = os.environ.get('CIMEDIC_TWO_STAGE_MODE', 'exit200')",
  "    node = os.environ.get('CIMEDIC_NODE', '')",
  "    helper = os.environ.get('CIMEDIC_EXEC_HELPER', '')",
  "    os.environ['CIMEDIC_EXEC_PROOF_SELFTEST'] = mode",
  "    status_r_sock, status_w_sock = socket.socketpair()",
  "    status_r = status_r_sock.detach()",
  "    status_w = status_w_sock.detach()",
  "    if status_r == 4:",
  "        status_r = os.dup(status_r)",
  "        os.close(4)",
  "    if status_w != 4:",
  "        os.dup2(status_w, 4)",
  "        os.close(status_w)",
  "    pid, proof_r = spawn_with_exec_proof([node, helper])",
  "    if proof_r != 4:",
  "        try:",
  "            os.close(4)",
  "        except OSError:",
  "            pass",
  "    if mode == 'killgap':",
  "        deadline = time.monotonic() + 8",
  "        seen = b''",
  "        fl = fcntl.fcntl(status_r, fcntl.F_GETFL)",
  "        fcntl.fcntl(status_r, fcntl.F_SETFL, fl | os.O_NONBLOCK)",
  "        while time.monotonic() < deadline and b'X' not in seen:",
  "            ready, _, _ = select.select([status_r], [], [], 0.05)",
  "            if not ready:",
  "                continue",
  "            try:",
  "                chunk = os.read(status_r, 64)",
  "            except OSError:",
  "                break",
  "            if not chunk:",
  "                break",
  "            seen += chunk",
  "        try:",
  "            os.kill(pid, signal.SIGKILL)",
  "        except OSError:",
  "            pass",
  "    try:",
  "        _p, status = os.waitpid(pid, 0)",
  "    except OSError:",
  "        status = 0",
  "    if os.WIFEXITED(status):",
  "        polled = os.WEXITSTATUS(status)",
  "    elif os.WIFSIGNALED(status):",
  "        polled = -os.WTERMSIG(status)",
  "    else:",
  "        polled = 1",
  "    err = drain_proof(proof_r)",
  "    label = 'exec_started' if proof_means_target_exec(err, polled) else 'spawn_failed'",
  "    sys.stdout.write('TWO_STAGE ' + mode + ' ' + label + '\\n')",
  "    sys.exit(0)",
  "if os.environ.get('CIMEDIC_SUBREAPER_CLOEXEC_SELFTEST') == '1':",
  "    node = os.environ.get('CIMEDIC_NODE', '')",
  "    helper = os.environ.get('CIMEDIC_EXEC_HELPER', '')",
  "    os.environ['CIMEDIC_EXEC_PROOF_SELFTEST'] = 'sleep'",
  "    status_r_sock, status_w_sock = socket.socketpair()",
  "    status_r = status_r_sock.detach()",
  "    status_w = status_w_sock.detach()",
  "    if status_r == 4:",
  "        status_r = os.dup(status_r)",
  "        os.close(4)",
  "    if status_w != 4:",
  "        os.dup2(status_w, 4)",
  "        os.close(status_w)",
  "    pid, proof_r = spawn_with_exec_proof([node, helper])",
  "    try:",
  "        os.close(4)",
  "    except OSError:",
  "        pass",
  "    err = drain_proof(proof_r)",
  "    alive = False",
  "    try:",
  "        os.kill(pid, 0)",
  "        alive = True",
  "    except OSError:",
  "        pass",
  "    sys.stdout.write('CLOEXEC_EOF ' + ('alive' if alive else 'dead') + ' err=' + repr(err) + '\\n')",
  "    try: os.kill(pid, signal.SIGKILL)",
  "    except OSError: pass",
  "    try: os.waitpid(pid, 0)",
  "    except OSError: pass",
  "    sys.exit(0 if err == b'' and alive else 1)",
  "REAP_TIMEOUT_S = 2.5",
  "child = None",
  "child_reaped = False",
  "worker_pgid = None",
  "worker_start = None",
  "stop_requested = False",
  "stop_signum = 0",
  "reap_token = ''",
  "receipt_probe_r = -1",
  "receipt_probe_path = ''",
  "def emit_status(line):",
  "    try:",
  "        os.write(6, (line + '\\n').encode('utf-8'))",
  "    except OSError:",
  "        pass",
  "def write_durable_reap_receipt():",
  "    msg = ('REAP_CONFIRMED:' + reap_token + '\\n') if reap_token else 'REAP_CONFIRMED\\n'",
  "    data = msg.encode('utf-8')",
  "    try:",
  "        off = 0",
  "        while off < len(data):",
  "            written = os.write(7, data[off:])",
  "            if written is None or written <= 0:",
  "                return (False, 'reap_receipt_short_write')",
  "            off += written",
  "        if off != len(data):",
  "            return (False, 'reap_receipt_short_write')",
  "        os.fsync(7)",
  "        return (True, None)",
  "    except OSError as e:",
  "        return (False, 'reap_receipt_failed:' + str(e.errno if e.errno is not None else 'EIO'))",
  "def read_proc_stat(pid_str):",
  "    try:",
  "        with open(PROC_ROOT + '/' + pid_str + '/stat', 'r') as f:",
  "            raw = f.read()",
  "    except OSError as e:",
  "        if e.errno in (errno.ENOENT, errno.ESRCH):",
  "            return ('gone', None)",
  "        return ('err', 'proc_stat_failed:' + pid_str + ':' + str(e.errno))",
  "    rp = raw.rfind(')')",
  "    if rp < 0:",
  "        return ('err', 'proc_stat_malformed:' + pid_str)",
  "    fields = raw[rp + 2:].split()",
  "    if len(fields) < 20:",
  "        return ('err', 'proc_stat_short:' + pid_str)",
  "    return ('ok', (fields[0], fields[1], fields[2], fields[19]))",
  "def read_cmdline(pid):",
  "    try:",
  "        with open(PROC_ROOT + '/' + str(pid) + '/cmdline', 'rb') as f:",
  "            return f.read()",
  "    except OSError:",
  "        return b''",
  "def find_children():",
  "    me = str(os.getpid())",
  "    out = []",
  "    first_err = None",
  "    try:",
  "        entries = sorted(os.listdir(PROC_ROOT))",
  "    except OSError as e:",
  "        return ([], 'proc_list_failed:' + str(e.errno))",
  "    for name in entries:",
  "        if not name.isdigit():",
  "            continue",
  "        st_kind, st_val = read_proc_stat(name)",
  "        if st_kind == 'ok':",
  "            state, ppid_s, _pgrp_s, start_s = st_val",
  "            if state != 'Z' and ppid_s == me:",
  "                out.append((int(name), start_s))",
  "            continue",
  "        if st_kind == 'err':",
  "            if first_err is None:",
  "                first_err = st_val",
  "            continue",
  "        try:",
  "            with open(PROC_ROOT + '/' + name + '/status', 'r') as f:",
  "                for line in f:",
  "                    if line.startswith('PPid:'):",
  "                        if line.split(':', 1)[1].strip() == me:",
  "                            out.append((int(name), None))",
  "                        break",
  "        except OSError as e:",
  "            if e.errno in (errno.ENOENT, errno.ESRCH):",
  "                continue",
  "            if first_err is None:",
  "                first_err = 'proc_status_failed:' + name + ':' + str(e.errno)",
  "    return (out, first_err)",
  "def kill_verified_children(kids):",
  "    me = str(os.getpid())",
  "    for k_pid, exp_start in kids:",
  "        if k_pid <= 1 or k_pid == os.getpid():",
  "            continue",
  "        if exp_start is not None:",
  "            st_kind, st_val = read_proc_stat(str(k_pid))",
  "            if st_kind != 'ok':",
  "                continue",
  "            _state, ppid_s, _pgrp_s, cur_start = st_val",
  "            if ppid_s != me or cur_start != exp_start:",
  "                continue",
  "        else:",
  "            try:",
  "                matched = False",
  "                with open(PROC_ROOT + '/' + str(k_pid) + '/status', 'r') as f:",
  "                    for line in f:",
  "                        if line.startswith('PPid:'):",
  "                            matched = (line.split(':', 1)[1].strip() == me)",
  "                            break",
  "                if not matched:",
  "                    continue",
  "            except OSError:",
  "                continue",
  "        try: os.kill(k_pid, signal.SIGKILL)",
  "        except OSError: pass",
  "def drain_waitpid():",
  "    global child_reaped",
  "    got_echild = False",
  "    while True:",
  "        try:",
  "            p, _ = os.waitpid(-1, os.WNOHANG)",
  "            if p <= 0:",
  "                break",
  "            if worker_pgid is not None and p == worker_pgid:",
  "                child_reaped = True",
  "        except ChildProcessError:",
  "            got_echild = True",
  "            break",
  "        except OSError as e:",
  "            if e.errno == errno.ECHILD:",
  "                got_echild = True",
  "            break",
  "    return got_echild",
  "def reap_all():",
  "    global child_reaped",
  "    try:",
  "        signal.signal(signal.SIGTERM, signal.SIG_IGN)",
  "        signal.signal(signal.SIGINT, signal.SIG_IGN)",
  "    except Exception:",
  "        pass",
  "    deadline = time.monotonic() + REAP_TIMEOUT_S",
  "    last_err = None",
  "    while time.monotonic() < deadline:",
  "        terminate_worker_tree()",
  "        got_echild = drain_waitpid()",
  "        kids, scan_err = find_children()",
  "        if len(kids) > 0:",
  "            kill_verified_children(kids)",
  "        if scan_err is not None:",
  "            last_err = scan_err",
  "            time.sleep(0.02)",
  "            continue",
  "        if len(kids) == 0 and got_echild and (child is None or child_reaped or child.poll() is not None):",
  "            got_echild2 = drain_waitpid()",
  "            kids2, scan_err2 = find_children()",
  "            if len(kids2) > 0:",
  "                kill_verified_children(kids2)",
  "            if scan_err2 is None and len(kids2) == 0 and got_echild2:",
  "                return ('confirmed_empty', None)",
  "            if scan_err2 is not None:",
  "                last_err = scan_err2",
  "        time.sleep(0.02)",
  "    return ('unconfirmed', last_err or 'reap_timeout')",
  "def finish_with_reap(rc):",
  "    global child_reaped",
  "    reap_st, reap_err = reap_all()",
  "    if reap_st == 'confirmed_empty':",
  "        receipt_ok, receipt_err = write_durable_reap_receipt()",
  "        if not receipt_ok:",
  "            emit_status('REAP_UNCONFIRMED:' + str(receipt_err))",
  "            try: os.close(6)",
  "            except OSError: pass",
  "            try: os.close(7)",
  "            except OSError: pass",
  "            sys.exit(1)",
  "        # R33-02: the durable receipt is on FD 7 BEFORE FD 6 closes.",
  "        if os.environ.get('CIMEDIC_SUBREAPER_R33_SELFTEST') == 'receipt':",
  "            try:",
  "                with open(receipt_probe_path, 'rb') as _rf:",
  "                    _rd = _rf.read(256)",
  "            except Exception:",
  "                _rd = b''",
  "            sys.stdout.write('R33 receipt ' + ('RECEIPT_BEFORE_STATUS' if b'REAP_CONFIRMED' in _rd else 'MISSING') + '\\n')",
  "            sys.stdout.flush()",
  "        emit_status(('REAP_CONFIRMED:' + reap_token) if reap_token else 'REAP_CONFIRMED')",
  "        if os.environ.get('CIMEDIC_SUBREAPER_PROD_WATCH_SELFTEST') == '1':",
  "            sys.stdout.write('REAP_RECEIPT\\n')",
  "            sys.stdout.write('CHILD_DEAD\\n')",
  "            sys.stdout.write('PROD_WATCH sigterm confirmed\\n')",
  "            sys.stdout.flush()",
  "        for _cfd in (6, 7):",
  "            try: os.close(_cfd)",
  "            except OSError: pass",
  "        sys.exit(rc)",
  "    emit_status('REAP_UNCONFIRMED:' + str(reap_err or 'reap_timeout'))",
  "    try: os.close(6)",
  "    except OSError: pass",
  "    while True:",
  "        terminate_worker_tree()",
  "        got_echild = drain_waitpid()",
  "        kids, scan_err = find_children()",
  "        if len(kids) > 0:",
  "            kill_verified_children(kids)",
  "        if got_echild and (child is None or child_reaped or child.poll() is not None):",
  "            if scan_err is None and len(kids) == 0:",
  "                got_echild2 = drain_waitpid()",
  "                kids2, scan_err2 = find_children()",
  "                if len(kids2) > 0:",
  "                    kill_verified_children(kids2)",
  "                if scan_err2 is None and len(kids2) == 0 and got_echild2:",
  "                    write_durable_reap_receipt()",
  "                    try: os.close(7)",
  "                    except OSError: pass",
  "                    sys.exit(rc)",
  "            elif scan_err is not None:",
  "                _any_alive = False",
  "                for _kp, _ in kids:",
  "                    try:",
  "                        os.kill(_kp, 0)",
  "                        _any_alive = True",
  "                        break",
  "                    except OSError as _ke:",
  "                        if _ke.errno != errno.ESRCH:",
  "                            _any_alive = True",
  "                            break",
  "                if not _any_alive:",
  "                    try: os.close(7)",
  "                    except OSError: pass",
  "                    sys.exit(rc)",
  "        time.sleep(0.05)",
  "def on_sig(signum, _frame):",
  "    # R33-02: notification only. The reaper loop verifies (pid, starttime) and signals",
  "    # AFTER the handler returns, so a cached PID reused after waitpid is never signalled.",
  "    global stop_requested, stop_signum",
  "    stop_requested = True",
  "    stop_signum = signum",
  "",
  "def worker_identity_matches(pid):",
  "    if not worker_start:",
  "        return True",
  "    st_kind, st_val = read_proc_stat(str(pid))",
  "    if st_kind != 'ok':",
  "        return False",
  "    return st_val[3] == worker_start",
  "def terminate_worker_tree():",
  "    global child_reaped",
  "    if child_reaped or child is None:",
  "        return",
  "    polled = child.poll()",
  "    if polled is not None:",
  "        child_reaped = True",
  "        return",
  "    if not worker_identity_matches(child.pid):",
  "        return",
  "    try: os.killpg(child.pid, signal.SIGKILL)",
  "    except OSError: pass",
  "    try: child.kill()",
  "    except OSError: pass",
  "",
  "if os.environ.get('CIMEDIC_SUBREAPER_R33_SELFTEST') == 'handler':",
  "    _dummy = os.fork()",
  "    if _dummy == 0:",
  "        time.sleep(5)",
  "        os._exit(0)",
  "    class _FakeChild(object):",
  "        pid = _dummy",
  "        def poll(self):",
  "            return None",
  "        def kill(self):",
  "            os.kill(self.pid, signal.SIGKILL)",
  "    child = _FakeChild()",
  "    signal.signal(signal.SIGTERM, on_sig)",
  "    os.kill(os.getpid(), signal.SIGTERM)",
  "    time.sleep(0.3)",
  "    _alive = True",
  "    try:",
  "        _p, _st = os.waitpid(_dummy, os.WNOHANG)",
  "        _alive = _p == 0",
  "    except ChildProcessError:",
  "        _alive = False",
  "    sys.stdout.write('R33 handler ' + ('NOTIFICATION_ONLY' if _alive else 'SIGNALED') + '\\n')",
  "    try: os.kill(_dummy, signal.SIGKILL)",
  "    except OSError: pass",
  "    try: os.waitpid(_dummy, 0)",
  "    except OSError: pass",
  "    sys.exit(0)",
  "if os.environ.get('CIMEDIC_SUBREAPER_R33_SELFTEST') == 'identity':",
  "    _victim = os.fork()",
  "    if _victim == 0:",
  "        time.sleep(5)",
  "        os._exit(0)",
  "    class _FakeVictim(object):",
  "        pid = _victim",
  "        def poll(self):",
  "            return None",
  "        def kill(self):",
  "            os.kill(self.pid, signal.SIGKILL)",
  "    child = _FakeVictim()",
  "    worker_start = '1'",
  "    child_reaped = False",
  "    terminate_worker_tree()",
  "    time.sleep(0.2)",
  "    _alive = True",
  "    try:",
  "        _p, _st = os.waitpid(_victim, os.WNOHANG)",
  "        _alive = _p == 0",
  "    except ChildProcessError:",
  "        _alive = False",
  "    sys.stdout.write('R33 identity ' + ('PRESERVED' if _alive else 'SIGNALED') + '\\n')",
  "    try: os.kill(_victim, signal.SIGKILL)",
  "    except OSError: pass",
  "    try: os.waitpid(_victim, 0)",
  "    except OSError: pass",
  "    sys.exit(0)",
  "if os.environ.get('CIMEDIC_SUBREAPER_R33_SELFTEST') == 'afterreap':",
  "    _done = os.fork()",
  "    if _done == 0:",
  "        os._exit(0)",
  "    try: os.waitpid(_done, 0)",
  "    except OSError: pass",
  "    _victim = os.fork()",
  "    if _victim == 0:",
  "        time.sleep(5)",
  "        os._exit(0)",
  "    class _FakeReused(object):",
  "        pid = _victim",
  "        def poll(self):",
  "            return 0",
  "        def kill(self):",
  "            os.kill(self.pid, signal.SIGKILL)",
  "    child = _FakeReused()",
  "    child_reaped = True",
  "    terminate_worker_tree()",
  "    time.sleep(0.2)",
  "    _alive = True",
  "    try:",
  "        _p, _st = os.waitpid(_victim, os.WNOHANG)",
  "        _alive = _p == 0",
  "    except ChildProcessError:",
  "        _alive = False",
  "    sys.stdout.write('R33 afterreap ' + ('PRESERVED' if _alive else 'SIGNALED') + '\\n')",
  "    try: os.kill(_victim, signal.SIGKILL)",
  "    except OSError: pass",
  "    try: os.waitpid(_victim, 0)",
  "    except OSError: pass",
  "    sys.exit(0)",
  "if os.environ.get('CIMEDIC_SUBREAPER_R33_SELFTEST') in ('receipt', 'receiptfail'):",
  "    import tempfile",
  "    PROC_ROOT = tempfile.mkdtemp(prefix='cimedic-r33-receipt-')",
  "    if os.environ.get('CIMEDIC_SUBREAPER_R33_SELFTEST') == 'receipt':",
  "        receipt_probe_path = tempfile.mktemp(prefix='cimedic-r33-receipt-probe-')",
  "        _rf = os.open(receipt_probe_path, os.O_RDWR | os.O_CREAT | os.O_TRUNC, 0o600)",
  "        if _rf != 7:",
  "            os.dup2(_rf, 7)",
  "            os.close(_rf)",
  "        receipt_probe_r = 7",
  "    else:",
  "        try: os.close(7)",
  "        except OSError: pass",
  "    child = ProofProc([sys.executable, '-c', 'import sys; sys.exit(0)'])",
  "    worker_pgid = child.pid",
  "    reap_token = 'r33'",
  "    finish_with_reap(0)",
  "    sys.exit(1)",
  "",
  "def shim_cmdline(cmdline):",
  "    # The node exec-helper image, including the killgap selftest's planted 'node\\0helper'.",
  "    # A Python->Node transition is this image, not the target the shim has not execve'd.",
  "    if not cmdline:",
  "        return False",
  "    if cmdline == b'node\\x00helper' or b'exec-helper.mjs' in cmdline or b'exec-helper.js' in cmdline:",
  "        return True",
  "    parts = [p for p in cmdline.split(b'\\x00') if p]",
  "    if not parts:",
  "        return False",
  "    base = parts[0].rsplit(b'/', 1)[-1]",
  "    if base in (b'node', b'nodejs'):",
  "        for part in parts[1:]:",
  "            if part == b'helper' or part.endswith(b'exec-helper.mjs') or part.endswith(b'exec-helper.js'):",
  "                return True",
  "    return False",
  "def proof_is_target_exec(proof, polled, cmdline, initial_cmdline):",
  "    # Empty proof is the kernel CLOEXEC close. None means the pipe is still open.",
  "    # Non-empty is an exec errno or a proof-handle failure. A signal death is the kill gap.",
  "    # While the process image is still the shim, an early fd close is not the target execve.",
  "    if proof is None or proof != b'':",
  "        return False",
  "    if polled is not None and polled < 0:",
  "        return False",
  "    if cmdline and (cmdline == initial_cmdline or shim_cmdline(cmdline)):",
  "        return False",
  "    if polled is None and not cmdline:",
  "        return False",
  "    return True",
  "def watch_worker(child, initial_cmdline):",
  "    global exec_confirmed, child_reaped",
  "    if os.environ.get('CIMEDIC_SUBREAPER_PROD_WATCH_SELFTEST') == '1':",
  "        sys.stdout.write('PROD_LOOP\\n')",
  "        sys.stdout.flush()",
  "    exec_confirmed = False",
  "    polled = None",
  "    while True:",
  "        if stop_requested:",
  "            polled = child.poll()",
  "            if polled is not None:",
  "                child_reaped = True",
  "            break",
  "        proof = child.poll_proof()",
  "        polled = child.poll()",
  "        cmdline = read_cmdline(child.pid) if proof == b'' else b''",
  "        if proof == b'' and polled is None and not stop_requested:",
  "            time.sleep(0.01)",
  "            if stop_requested:",
  "                polled = child.poll()",
  "                if polled is not None:",
  "                    child_reaped = True",
  "                break",
  "            polled = child.poll()",
  "            cmdline = read_cmdline(child.pid)",
  "        if (not exec_confirmed) and proof_is_target_exec(proof, polled, cmdline, initial_cmdline):",
  "            exec_confirmed = True",
  "            emit_status('WORKER_EXEC_CONFIRMED')",
  "        if polled is not None:",
  "            if not exec_confirmed:",
  "                proof = child.poll_proof()",
  "                cmdline = read_cmdline(child.pid) if proof == b'' else b''",
  "                if proof_is_target_exec(proof, polled, cmdline, initial_cmdline):",
  "                    exec_confirmed = True",
  "                    emit_status('WORKER_EXEC_CONFIRMED')",
  "            child_reaped = True",
  "            break",
  "        time.sleep(0.005 if not exec_confirmed else 0.02)",
  "    return (polled, exec_confirmed)",
  "if os.environ.get('CIMEDIC_SUBREAPER_PROD_WATCH_SELFTEST') == '1':",
  "    mode = os.environ.get('CIMEDIC_PROD_WATCH_MODE', 'exit200')",
  "    try:",
  "        os.dup2(1, 6)",
  "    except OSError:",
  "        pass",
  "    try:",
  "        os.dup2(1, 7)",
  "    except OSError:",
  "        pass",
  "    if mode == 'prooffail':",
  "        class _FakeProof(object):",
  "            def __init__(self):",
  "                self.pid = os.getpid()",
  "                self._n = 0",
  "            def poll_proof(self):",
  "                return b'?'",
  "            def poll(self):",
  "                self._n += 1",
  "                return 1 if self._n > 1 else None",
  "            def kill(self):",
  "                pass",
  "        child = _FakeProof()",
  "        watch_worker(child, b'python')",
  "        label = 'exec_started' if exec_confirmed else 'spawn_failed'",
  "        sys.stdout.write('PROD_WATCH prooffail ' + label + '\\n')",
  "        sys.exit(0)",
  "    if mode == 'sigterm':",
  "        import tempfile",
  "        PROC_ROOT = tempfile.mkdtemp(prefix='cimedic-fake-proc-')",
  "        _rf = os.open(tempfile.mktemp(prefix='cimedic-r32-receipt-'), os.O_RDWR | os.O_CREAT | os.O_TRUNC, 0o600)",
  "        if _rf != 7:",
  "            os.dup2(_rf, 7)",
  "            os.close(_rf)",
  "        child = ProofProc([sys.executable, '-c', 'import time; time.sleep(30)'])",
  "        worker_pgid = child.pid",
  "        on_sig(signal.SIGTERM, None)",
  "        watch_worker(child, b'')",
  "        finish_with_reap(0)",
  "        sys.exit(1)",
  "    node = os.environ.get('CIMEDIC_NODE', '')",
  "    helper = os.environ.get('CIMEDIC_EXEC_HELPER', '')",
  "    os.environ['CIMEDIC_EXEC_PROOF_SELFTEST'] = mode",
  "    status_r_sock, status_w_sock = socket.socketpair()",
  "    status_r = status_r_sock.detach()",
  "    status_w = status_w_sock.detach()",
  "    if status_r == 4:",
  "        status_r = os.dup(status_r)",
  "        os.close(4)",
  "    if status_w != 4:",
  "        os.dup2(status_w, 4)",
  "        os.close(status_w)",
  "    child = ProofProc([node, helper])",
  "    worker_pgid = child.pid",
  "    initial_cmdline = b'python'",
  "    if mode == 'killgap':",
  "        import tempfile, threading",
  "        PROC_ROOT = tempfile.mkdtemp(prefix='cimedic-fake-proc-')",
  "        os.makedirs(PROC_ROOT + '/' + str(child.pid), exist_ok=True)",
  "        with open(PROC_ROOT + '/' + str(child.pid) + '/cmdline', 'wb') as _cf:",
  "            _cf.write(b'python')",
  "        def _mutate_then_kill(pid):",
  "            time.sleep(0.05)",
  "            try:",
  "                with open(PROC_ROOT + '/' + str(pid) + '/cmdline', 'wb') as _wf:",
  "                    _wf.write(b'node\\x00helper')",
  "            except OSError:",
  "                pass",
  "            time.sleep(0.25)",
  "            try:",
  "                os.kill(pid, signal.SIGKILL)",
  "            except OSError:",
  "                pass",
  "        threading.Thread(target=_mutate_then_kill, args=(child.pid,), daemon=True).start()",
  "        initial_cmdline = b'python'",
  "    watch_worker(child, initial_cmdline)",
  "    label = 'exec_started' if exec_confirmed else 'spawn_failed'",
  "    sys.stdout.write('PROD_WATCH ' + mode + ' ' + label + '\\n')",
  "    sys.exit(0)",
  "try:",
  "    os.setpgid(0, 0)",
  "except OSError:",
  "    pass",
  "libc = ctypes.CDLL('libc.so.6', use_errno=True)",
  "if libc.prctl(36, 1, 0, 0, 0) != 0:",
  "    sys.exit(4)",
  "signal.signal(signal.SIGTERM, on_sig)",
  "signal.signal(signal.SIGINT, on_sig)",
  "rc = 1",
  "try:",
  "    _sk0, _sv0 = read_proc_stat(str(os.getpid()))",
  "    _sub_start = _sv0[3] if _sk0 == 'ok' else ''",
  "    emit_status('SUBREAPER_READY:' + str(os.getpid()) + ':' + str(_sub_start))",
  "    _has_gate = False",
  "    try:",
  "        os.fstat(8)",
  "        _has_gate = True",
  "    except OSError:",
  "        _has_gate = False",
  "    _gate_ok = not _has_gate",
  "    if _has_gate:",
  "        _gbuf = b''",
  "        while not stop_requested:",
  "            _r, _, _ = select.select([8], [], [], 0.05)",
  "            if not _r:",
  "                continue",
  "            _ch = os.read(8, 256)",
  "            if not _ch:",
  "                break",
  "            _gbuf += _ch",
  "            if b'\\n' in _gbuf:",
  "                _gline = _gbuf.decode('utf-8', 'replace').strip()",
  "                if _gline == 'GO':",
  "                    _gate_ok = True",
  "                elif _gline.startswith('GO:') and len(_gline) > 3:",
  "                    reap_token = _gline[3:]",
  "                    _gate_ok = True",
  "                break",
  "        try: os.close(8)",
  "        except OSError: pass",
  "    if _gate_ok and not stop_requested:",
  "        child = ProofProc(sys.argv[1:])",
  "        worker_pgid = child.pid",
  "        for _fd in (3, 4, 5):",
  "            try: os.close(_fd)",
  "            except OSError: pass",
  "        _wk, _wv = read_proc_stat(str(child.pid))",
  "        worker_start = _wv[3] if _wk == 'ok' else ''",
  "        # R29-03: capture the pre-exec cmdline BEFORE SUBREAPER_META so the worker cannot exec first.",
  "        initial_cmdline = read_cmdline(child.pid)",
  "        emit_status('WORKER_PGID:' + str(child.pid))",
  "        emit_status('SUBREAPER_META:' + str(os.getpid()) + ':' + str(_sub_start) + ':' + str(child.pid) + ':' + str(worker_start))",
  "        # R32-01: exec proof is only the target execve (empty CLOEXEC proof, process still",
  "        # running or a non-signal exit). A Python->Node cmdline change is not proof. Stop is",
  "        # checked before any confirm so SIGTERM enters terminate+reap without WORKER_EXEC_CONFIRMED.",
  "        polled, exec_confirmed = watch_worker(child, initial_cmdline)",
  "        rc, _worker_sig, exec_confirmed = classify_exit(polled, exec_confirmed, stop_requested, stop_signum)",
  "        if _worker_sig is not None:",
  "            emit_status('WORKER_SIGNAL:' + str(_worker_sig))",
  "    else:",
  "        for _fd in (3, 4, 5):",
  "            try: os.close(_fd)",
  "            except OSError: pass",
  "        rc = 128 + (stop_signum if stop_signum > 0 else signal.SIGTERM)",
  "finally:",
  "    finish_with_reap(rc)",
].join("\n");

export interface FakeCommandRunnerConfig {
  readonly run?: (request: CommandRunRequest) => Promise<CommandRunResult>;
}

const DEFAULT_TIMEOUT_MS = 300_000;
const DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
const PGROUP_WAIT_MAX_MS = 3_000;

/**
 * Streaming C1 redactor paired with a bounded tail buffer (O(maxBytes) memory) matching C7-INT-04 (A1 Imp #3).
 * Redacts secrets incrementally across chunk boundaries before dropping head bytes past `maxBytes`.
 */
function createBoundedRedactedTailBuffer(knownSecrets: readonly string[], maxBytes: number) {
  const redactor = createStreamRedactor(knownSecrets);
  const cap = Math.max(64, maxBytes);
  const chunks: Buffer[] = [];
  let retainedBytes = 0;
  let droppedBytes = 0;

  const appendText = (text: string) => {
    if (text.length === 0) return;
    const buf = Buffer.from(text, "utf8");
    if (buf.length >= cap) {
      droppedBytes += retainedBytes + (buf.length - cap);
      chunks.length = 0;
      chunks.push(buf.subarray(buf.length - cap));
      retainedBytes = cap;
      return;
    }
    chunks.push(buf);
    retainedBytes += buf.length;
    while (retainedBytes > cap && chunks.length > 0) {
      const excess = retainedBytes - cap;
      const head = chunks[0]!;
      if (head.length <= excess) {
        chunks.shift();
        retainedBytes -= head.length;
        droppedBytes += head.length;
      } else {
        chunks[0] = head.subarray(excess);
        retainedBytes -= excess;
        droppedBytes += excess;
      }
    }
  };

  return {
    push(chunk: Buffer): void {
      appendText(redactor.push(chunk));
    },
    end(): string {
      appendText(redactor.end());
      const merged = chunks.length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks);
      if (droppedBytes === 0 && merged.length <= cap) {
        return merged.toString("utf8");
      }
      // Compute final tail leaving room for `…[truncated N bytes]\n` within `cap` bytes on a clean UTF-8 boundary.
      const totalBytes = droppedBytes + merged.length;
      let start = 0;
      let prefix = `…[truncated ${totalBytes} bytes]\n`;
      for (let i = 0; i < 6; i += 1) {
        const prefixLen = Buffer.byteLength(prefix, "utf8");
        const tailRoom = Math.max(0, cap - prefixLen);
        let candidateStart = Math.max(0, merged.length - tailRoom);
        // Advance past UTF-8 continuation bytes (10xxxxxx) so slicing never splits a multi-byte character.
        while (candidateStart < merged.length && (merged[candidateStart]! & 0xc0) === 0x80) {
          candidateStart += 1;
        }
        start = candidateStart;
        const actualDropped = droppedBytes + start;
        const nextPrefix = `…[truncated ${actualDropped} bytes]\n`;
        if (nextPrefix === prefix) break;
        prefix = nextPrefix;
      }
      return prefix + merged.subarray(start).toString("utf8");
    },
  };
}
const PGROUP_POLL_MS = 10;
const LAUNCHER_PATH = join(dirname(fileURLToPath(import.meta.url)), "launcher.mjs");
const EXEC_HELPER_PATH = join(dirname(fileURLToPath(import.meta.url)), "exec-helper.mjs");
const RUNTIME_REPO_ROOT = resolve(dirname(EXEC_HELPER_PATH), "../../../..");
const NODE_EXEC_PATH = (process as unknown as { execPath: string }).execPath;

const procKill = (process as unknown as { kill(pid: number, signal: string | number): void }).kill.bind(process);

const SEATBELT_CUSTODY_PREFIX = "com.cimedic.custody.";
type PrecheckConfinementKind = "seatbelt" | "bwrap" | "linux-subreaper" | "scope-flock" | "custom" | "none";

export interface LinuxBwrapArgsOptions {
  readonly scratchDir: string;
  readonly snapshotDir?: string;
  readonly nodeExecPath?: string;
  readonly execHelperPath?: string;
  readonly forbiddenRoots?: readonly string[];
  readonly mode?: "confined" | "custody";
  /** Optional override for read-only system runtime subtrees (defaults to narrowed `BWRAP_SYSTEM_RO_DIRS`). */
  readonly systemRoDirs?: readonly string[];
  /** Optional override for minimal `/etc` runtime files/dirs (defaults to `BWRAP_SYSTEM_ETC_RO_PATHS`). */
  readonly etcRoPaths?: readonly string[];
  /** Maximum directory recursion depth for strict Unix socket scanning (default: 12). */
  readonly scanMaxDepth?: number;
  /** Maximum directory entry budget for strict Unix socket scanning (default: 100_000). */
  readonly scanMaxEntries?: number;
  /** Runner-owned staging directory for read-only (0o500/0o400, 0-socket) copies of non-root runtime dirs (R16-06). */
  readonly runtimeStageDir?: string;
}

const BWRAP_SYSTEM_RO_DIRS = [
  "/usr/lib",
  "/usr/lib64",
  "/usr/libexec",
  "/usr/share",
  "/bin",
  "/lib",
  "/lib64",
  "/lib32",
] as const;

const BWRAP_SYSTEM_ETC_RO_PATHS = [
  "/etc/ld.so.cache",
  "/etc/ld.so.conf",
  "/etc/ld.so.conf.d",
  "/etc/localtime",
  "/etc/ssl/certs",
] as const;

const BWRAP_AJV_RUNTIME_PACKAGES = [
  "ajv",
  "fast-deep-equal",
  "fast-uri",
  "json-schema-traverse",
  "require-from-string",
] as const;

const BWRAP_FORBIDDEN_ANCESTOR_ROOTS = new Set([
  "/",
  "/tmp",
  "/var",
  "/var/tmp",
  "/var/run",
  "/run",
  "/home",
  "/root",
  "/etc",
  "/opt",
  "/usr",
  "/nix",
  "/nix/var",
  "/private/tmp",
  "/private/var",
]);

function extractNixStorePackageDir(filePath: string): string | null {
  const m = /^(\/nix\/store\/[^/]+)(?:\/|$)/.exec(resolve(filePath));
  return m ? m[1]! : null;
}

export type StrictSocketScanResult =
  | {
      readonly ok: true;
      readonly exists: boolean;
      readonly canonicalRoot: string | null;
      readonly isDirectory: boolean;
      readonly allDirsRootNonWritable: boolean;
      readonly sockets: readonly string[];
    }
  | { readonly ok: false; readonly reason: string };

interface FullStatLike {
  isSocket?: () => boolean;
  isSymbolicLink(): boolean;
  isDirectory(): boolean;
  isFile(): boolean;
  readonly mode: number;
  readonly uid?: number;
  readonly dev?: number;
  readonly ino?: number;
  readonly size?: number;
  readonly mtimeMs?: number;
  readonly ctimeMs?: number;
}

function isRootOwnedNonWritableDirStat(st: FullStatLike): boolean {
  return !st.isSymbolicLink() && st.isDirectory() && st.uid === 0 && (st.mode & 0o022) === 0;
}

function verifyRootOwnedNonWritableCanonicalChain(canonicalPath: string): boolean {
  const abs = resolve(canonicalPath);
  const dirs: string[] = [];
  let cur = abs;
  for (;;) {
    dirs.push(cur);
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  dirs.reverse();
  for (let i = 0; i < dirs.length; i += 1) {
    const p = dirs[i]!;
    let st: FullStatLike;
    try {
      st = lstatSync(p) as unknown as FullStatLike;
    } catch {
      return false;
    }
    if (i === dirs.length - 1 && !st.isDirectory()) {
      // Leaf is a regular file; its parent directory chain was verified above.
      return !st.isSymbolicLink() && st.isFile() && st.uid === 0 && (st.mode & 0o022) === 0;
    }
    if (!isRootOwnedNonWritableDirStat(st)) {
      return false;
    }
  }
  return true;
}

function dirSnapshotMatches(before: FullStatLike, after: FullStatLike): boolean {
  if (before.isSymbolicLink() || after.isSymbolicLink() || !before.isDirectory() || !after.isDirectory()) {
    return false;
  }
  if (typeof before.dev === "number" && typeof after.dev === "number" && before.dev !== after.dev) {
    return false;
  }
  if (typeof before.ino === "number" && typeof after.ino === "number" && before.ino !== after.ino) {
    return false;
  }
  if (typeof before.mtimeMs === "number" && typeof after.mtimeMs === "number" && before.mtimeMs !== after.mtimeMs) {
    return false;
  }
  if (typeof before.ctimeMs === "number" && typeof after.ctimeMs === "number" && before.ctimeMs !== after.ctimeMs) {
    return false;
  }
  return true;
}

/**
 * Strictly scans a host path for Unix domain sockets (`S_ISSOCK`) before mounting it into Linux `bwrap`
 * (R14-04 / R15-04 / R16-06 / A1 #6 / A2 #5, #6). Canonicalizes symlinked roots via `realpathSync`, verifies
 * root-owned non-writable directory permissions across the canonical ancestor chain & all subdirs, and checks
 * directory `(dev, ino, mtimeMs, ctimeMs)` stability across scan (`mount_scan_unstable` on mid-scan mutation).
 */
export function scanDirectoryForUnixSocketsStrict(
  rootDir: string,
  opts: {
    readonly maxDepth?: number;
    readonly maxEntries?: number;
    readonly optionalRoot?: boolean;
    readonly onAfterDirRead?: (dir: string) => void;
  } = {},
): StrictSocketScanResult {
  const maxDepth = opts.maxDepth ?? 12;
  const maxEntries = opts.maxEntries ?? 100_000;
  const optionalRoot = opts.optionalRoot ?? false;

  try {
    lstatSync(rootDir);
  } catch (err) {
    const code = errorCodeOf(err);
    if (optionalRoot && code === "ENOENT") {
      return { ok: true, exists: false, canonicalRoot: null, isDirectory: false, allDirsRootNonWritable: false, sockets: [] };
    }
    return { ok: false, reason: `mount_scan_incomplete:root_lstat_failed:${code}:${rootDir}` };
  }

  let canonicalRoot: string;
  try {
    canonicalRoot = realpathSync(rootDir);
  } catch (err) {
    const code = errorCodeOf(err);
    if (optionalRoot && code === "ENOENT") {
      return { ok: true, exists: false, canonicalRoot: null, isDirectory: false, allDirsRootNonWritable: false, sockets: [] };
    }
    return { ok: false, reason: `mount_scan_incomplete:root_realpath_failed:${code}:${rootDir}` };
  }

  let rootSt: FullStatLike;
  try {
    rootSt = lstatSync(canonicalRoot) as unknown as FullStatLike;
  } catch (err) {
    const code = errorCodeOf(err);
    if (optionalRoot && code === "ENOENT") {
      return { ok: true, exists: false, canonicalRoot: null, isDirectory: false, allDirsRootNonWritable: false, sockets: [] };
    }
    return { ok: false, reason: `mount_scan_incomplete:canonical_lstat_failed:${code}:${canonicalRoot}` };
  }

  const rootChainSafe = verifyRootOwnedNonWritableCanonicalChain(canonicalRoot);
  if (typeof rootSt.isSocket === "function" && rootSt.isSocket()) {
    return { ok: true, exists: true, canonicalRoot, isDirectory: false, allDirsRootNonWritable: false, sockets: [canonicalRoot] };
  }
  if (!rootSt.isDirectory()) {
    return { ok: true, exists: true, canonicalRoot, isDirectory: false, allDirsRootNonWritable: rootChainSafe, sockets: [] };
  }

  const sockets: string[] = [];
  let visited = 0;
  let failureReason: string | null = null;
  let allDirsRootNonWritable = rootChainSafe;

  const walk = (dir: string, depth: number): void => {
    if (failureReason !== null) return;
    if (depth > maxDepth) {
      failureReason = `mount_scan_incomplete:max_depth_exceeded:${dir}`;
      return;
    }
    let beforeSt: FullStatLike;
    try {
      beforeSt = lstatSync(dir) as unknown as FullStatLike;
    } catch (err) {
      failureReason = `mount_scan_incomplete:dir_lstat_failed:${errorCodeOf(err)}:${dir}`;
      return;
    }
    if (!isRootOwnedNonWritableDirStat(beforeSt)) {
      allDirsRootNonWritable = false;
    }
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (err) {
      failureReason = `mount_scan_incomplete:readdir_failed:${errorCodeOf(err)}:${dir}`;
      return;
    }
    opts.onAfterDirRead?.(dir);
    for (const name of names) {
      if (failureReason !== null) return;
      visited += 1;
      if (visited > maxEntries) {
        failureReason = `mount_scan_incomplete:max_entries_exceeded:${canonicalRoot}`;
        return;
      }
      const abs = join(dir, name);
      let st: FullStatLike;
      try {
        st = lstatSync(abs) as unknown as FullStatLike;
      } catch (err) {
        failureReason = `mount_scan_incomplete:lstat_failed:${errorCodeOf(err)}:${abs}`;
        return;
      }
      if (typeof st.isSocket === "function" && st.isSocket()) {
        sockets.push(abs);
      } else if (!st.isSymbolicLink() && st.isDirectory()) {
        if (depth + 1 > maxDepth) {
          failureReason = `mount_scan_incomplete:max_depth_exceeded:${abs}`;
          return;
        }
        walk(abs, depth + 1);
      }
    }
    if (failureReason !== null) return;
    let afterSt: FullStatLike;
    try {
      afterSt = lstatSync(dir) as unknown as FullStatLike;
    } catch (err) {
      failureReason = `mount_scan_incomplete:post_lstat_failed:${errorCodeOf(err)}:${dir}`;
      return;
    }
    if (!dirSnapshotMatches(beforeSt, afterSt)) {
      failureReason = `mount_scan_unstable:${dir}`;
    }
  };

  walk(canonicalRoot, 0);
  if (failureReason !== null) {
    return { ok: false, reason: failureReason };
  }
  return { ok: true, exists: true, canonicalRoot, isDirectory: true, allDirsRootNonWritable, sockets };
}

const nodeFsReadSyncHolder = nodeFs as unknown as {
  readSync(fd: number, buffer: Uint8Array, offset: number, length: number, position: number | null): number;
};

const MAX_RUNTIME_STAGE_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_RUNTIME_STAGE_FILE_BYTES = 128 * 1024 * 1024;
const STAGE_COPY_CHUNK_BYTES = 64 * 1024;

/**
 * Copies regular files from a non-root runtime directory into a runner-owned read-only staging snapshot
 * (`0o400` files, `0o500` directories, skipping sockets/FIFOs/devices/escaping symlinks) and verifies
 * 0 sockets post-staging so post-scan writes to the live host directory can never leak into `bwrap` (R16-06).
 */
function stageRuntimeDirectoryReadOnly(
  canonicalSrc: string,
  stageBaseDir: string,
  slotIdx: number,
  opts: { readonly maxDepth: number; readonly maxEntries: number; readonly copyBuf?: Buffer },
): string {
  const canonicalBase = realpathSync(resolve(stageBaseDir));
  const baseSt = lstatSync(canonicalBase) as unknown as FullStatLike;
  if (baseSt.isSymbolicLink() || !baseSt.isDirectory() || (baseSt.mode & 0o022) !== 0) {
    throw new Error(`unsafe_writable_mount_dir:invalid_stage_dir:${canonicalBase}`);
  }
  const stagedRoot = join(canonicalBase, `ro-${slotIdx}-${ulid()}`);
  mkdirSync(stagedRoot, { mode: 0o700 });
  const stagedDirs: string[] = [stagedRoot];
  let visited = 0;
  let totalBytes = 0;
  const copyBuf = opts.copyBuf ?? Buffer.alloc(STAGE_COPY_CHUNK_BYTES);
  const readSyncFn = nodeFsReadSyncHolder.readSync;

  const copyRegularFileStrict = (srcFile: string, dstFile: string): void => {
    const srcFd = openSync(
      srcFile,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
    let dstFd: number | null = null;
    try {
      const fst = fstatSync(srcFd);
      if (!fst.isFile()) {
        return;
      }
      if (fst.size > MAX_RUNTIME_STAGE_FILE_BYTES) {
        throw new Error(`mount_stage_failed:too_large:${srcFile}`);
      }
      dstFd = openSync(
        dstFile,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
        0o400,
      );
      if (fst.size > 0) {
        let fileBytes = 0;
        for (;;) {
          const n = readSyncFn(srcFd, copyBuf, 0, copyBuf.length, null);
          if (n <= 0) break;
          fileBytes += n;
          totalBytes += n;
          if (fileBytes > MAX_RUNTIME_STAGE_FILE_BYTES || totalBytes > MAX_RUNTIME_STAGE_TOTAL_BYTES) {
            throw new Error(`mount_stage_failed:max_bytes_exceeded:${srcFile}`);
          }
          let off = 0;
          while (off < n) {
            const w = writeSync(dstFd, copyBuf.subarray(off, n));
            if (w <= 0) throw new Error(`mount_stage_failed:short_write:${dstFile}`);
            off += w;
          }
        }
      }
    } finally {
      try {
        closeSync(srcFd);
      } catch {
        // ignore
      }
      if (dstFd !== null) {
        try {
          closeSync(dstFd);
        } catch {
          // ignore
        }
      }
    }
  };

  const stageWalk = (srcDir: string, dstDir: string, depth: number): void => {
    if (depth > opts.maxDepth) {
      throw new Error(`mount_scan_incomplete:max_depth_exceeded:${srcDir}`);
    }
    let beforeSt: FullStatLike;
    try {
      beforeSt = lstatSync(srcDir) as unknown as FullStatLike;
    } catch (err) {
      throw new Error(`mount_scan_incomplete:dir_lstat_failed:${errorCodeOf(err)}:${srcDir}`);
    }
    let names: string[];
    try {
      names = readdirSync(srcDir);
    } catch (err) {
      throw new Error(`mount_scan_incomplete:readdir_failed:${errorCodeOf(err)}:${srcDir}`);
    }
    for (const name of names) {
      visited += 1;
      if (visited > opts.maxEntries) {
        throw new Error(`mount_scan_incomplete:max_entries_exceeded:${canonicalSrc}`);
      }
      const srcAbs = join(srcDir, name);
      const dstAbs = join(dstDir, name);
      let st: FullStatLike;
      try {
        st = lstatSync(srcAbs) as unknown as FullStatLike;
      } catch (err) {
        throw new Error(`mount_scan_incomplete:lstat_failed:${errorCodeOf(err)}:${srcAbs}`);
      }
      if (typeof st.isSocket === "function" && st.isSocket()) {
        // Never copy Unix sockets into staged snapshot.
        continue;
      }
      if (st.isSymbolicLink()) {
        try {
          const targetReal = realpathSync(srcAbs);
          if (targetReal.startsWith(`${canonicalSrc}/`)) {
            const targetSt = lstatSync(targetReal) as unknown as FullStatLike;
            if (!targetSt.isSymbolicLink() && targetSt.isFile()) {
              copyRegularFileStrict(targetReal, dstAbs);
            }
          }
        } catch {
          // Ignore dangling or unreadable symlinks.
        }
        continue;
      }
      if (st.isDirectory()) {
        if (depth + 1 > opts.maxDepth) {
          throw new Error(`mount_scan_incomplete:max_depth_exceeded:${srcAbs}`);
        }
        mkdirSync(dstAbs, { mode: 0o700 });
        stagedDirs.push(dstAbs);
        stageWalk(srcAbs, dstAbs, depth + 1);
      } else if (st.isFile()) {
        copyRegularFileStrict(srcAbs, dstAbs);
      }
    }
    let afterSt: FullStatLike;
    try {
      afterSt = lstatSync(srcDir) as unknown as FullStatLike;
    } catch (err) {
      throw new Error(`mount_scan_incomplete:post_lstat_failed:${errorCodeOf(err)}:${srcDir}`);
    }
    if (!dirSnapshotMatches(beforeSt, afterSt)) {
      throw new Error(`mount_scan_unstable:${srcDir}`);
    }
  };

  stageWalk(canonicalSrc, stagedRoot, 0);
  for (let i = stagedDirs.length - 1; i >= 0; i -= 1) {
    chmodSync(stagedDirs[i]!, 0o500);
  }
  const postScan = scanDirectoryForUnixSocketsStrict(stagedRoot, {
    maxDepth: opts.maxDepth,
    maxEntries: opts.maxEntries,
  });
  if (!postScan.ok || postScan.sockets.length > 0) {
    throw new Error(`mount_stage_failed:post_stage_socket_check:${stagedRoot}`);
  }
  return stagedRoot;
}

/**
 * Pins a single non-root-owned/writable host file into an immutable runner-owned staging file inside
 * `stageBaseDir` (`0o400` for non-executable files, `0o500` for executables so Linux `execve` works,
 * inside a `0o500` directory) using `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` + `fstat` verification (R17-02 / A1 #4).
 */
export interface StageRuntimeFileReadOnlyOptions {
  readonly openSyncFn?: (
    path: string,
    flags: number,
    mode?: number,
  ) => number;
}

export function stageRuntimeFileReadOnly(
  canonicalSrc: string,
  stageBaseDir: string,
  slotIdx: number,
  copyBuf: Buffer,
  opts?: StageRuntimeFileReadOnlyOptions,
): string {
  const canonicalBase = realpathSync(resolve(stageBaseDir));
  const baseSt = lstatSync(canonicalBase) as unknown as FullStatLike;
  if (baseSt.isSymbolicLink() || !baseSt.isDirectory() || (baseSt.mode & 0o022) !== 0) {
    throw new Error(`unsafe_writable_mount_dir:invalid_stage_dir:${canonicalBase}`);
  }
  const slotDir = join(canonicalBase, `rf-${slotIdx}-${ulid()}`);
  mkdirSync(slotDir, { mode: 0o700 });
  const rawLeaf = basename(canonicalSrc).replace(/[^A-Za-z0-9._-]/g, "_");
  const safeLeaf = rawLeaf.length > 0 && rawLeaf !== "." && rawLeaf !== ".." ? rawLeaf : "file";
  const dstFile = join(slotDir, safeLeaf);
  const readSyncFn = nodeFsReadSyncHolder.readSync;
  const openFn = opts?.openSyncFn ?? openSync;

  let pathStat: FullStatLike;
  try {
    pathStat = lstatSync(canonicalSrc) as unknown as FullStatLike;
  } catch (err) {
    throw new Error(`unsafe_unpinned_mount_file:lstat_failed:${errorCodeOf(err)}:${canonicalSrc}`);
  }
  if (pathStat.isSymbolicLink() || !pathStat.isFile()) {
    throw new Error(`unsafe_unpinned_mount_file:not_regular_file:${canonicalSrc}`);
  }
  const expectedDev = typeof pathStat.dev === "number" ? pathStat.dev : null;
  const expectedIno = typeof pathStat.ino === "number" ? pathStat.ino : null;
  if (expectedDev === null || expectedIno === null) {
    throw new Error(`unsafe_unpinned_mount_file:missing_inode:${canonicalSrc}`);
  }

  let srcFd: number;
  try {
    srcFd = openFn(
      canonicalSrc,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
  } catch (err) {
    throw new Error(`unsafe_unpinned_mount_file:open_failed:${errorCodeOf(err)}:${canonicalSrc}`);
  }
  let dstFd: number | null = null;
  try {
    const fst = fstatSync(srcFd) as unknown as FullStatLike;
    if (!fst.isFile()) {
      throw new Error(`unsafe_unpinned_mount_file:not_regular_file:${canonicalSrc}`);
    }
    if (
      typeof fst.dev !== "number" ||
      typeof fst.ino !== "number" ||
      fst.dev !== expectedDev ||
      fst.ino !== expectedIno
    ) {
      throw new Error(`unsafe_unpinned_mount_file:identity_mismatch_pre_read:${canonicalSrc}`);
    }
    const fSize = (fst as unknown as { size?: number }).size ?? 0;
    if (fSize > MAX_RUNTIME_STAGE_FILE_BYTES) {
      throw new Error(`unsafe_unpinned_mount_file:too_large:${canonicalSrc}`);
    }
    const stagedMode = (fst.mode & 0o111) !== 0 ? 0o500 : 0o400;
    dstFd = openSync(
      dstFile,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      stagedMode,
    );
    if (fSize > 0) {
      let copied = 0;
      for (;;) {
        const n = readSyncFn(srcFd, copyBuf, 0, copyBuf.length, null);
        if (n <= 0) break;
        copied += n;
        if (copied > MAX_RUNTIME_STAGE_FILE_BYTES) {
          throw new Error(`unsafe_unpinned_mount_file:max_bytes_exceeded:${canonicalSrc}`);
        }
        let off = 0;
        while (off < n) {
          const w = writeSync(dstFd, copyBuf.subarray(off, n));
          if (w <= 0) throw new Error(`unsafe_unpinned_mount_file:short_write:${dstFile}`);
          off += w;
        }
      }
    }
    const fstAfter = fstatSync(srcFd) as unknown as FullStatLike;
    if (
      typeof fstAfter.dev !== "number" ||
      typeof fstAfter.ino !== "number" ||
      fstAfter.dev !== expectedDev ||
      fstAfter.ino !== expectedIno
    ) {
      throw new Error(`unsafe_unpinned_mount_file:identity_mismatch_post_read:${canonicalSrc}`);
    }
  } finally {
    try {
      closeSync(srcFd);
    } catch {
      // ignore
    }
    if (dstFd !== null) {
      try {
        closeSync(dstFd);
      } catch {
        // ignore
      }
    }
  }
  chmodSync(slotDir, 0o500);
  const dstSt = lstatSync(dstFile) as unknown as FullStatLike;
  if (dstSt.isSymbolicLink() || !dstSt.isFile() || (dstSt.mode & 0o222) !== 0) {
    throw new Error(`unsafe_unpinned_mount_file:staged_verify_failed:${dstFile}`);
  }
  return dstFile;
}

interface PreparedLinuxBwrapMounts {
  readonly bwrapArgs: readonly string[];
  readonly runtimeStageDir: string;
  readonly cleanup: () => void;
}

/**
 * Shared Linux `bwrap` mount-preparation pipeline used identically by default confinement self-check,
 * default custody boundary probe, and formal `bwrap` execution (R17-02 / A2 #1):
 * provisions a private `0o700` `runtimeStageDir`, builds pinned/staged `bwrapArgs`, cleans up immediately
 * on error, and returns an idempotent `cleanup()` callback for the caller's `finally` block.
 */
function prepareLinuxBwrapMounts(
  opts: Omit<LinuxBwrapArgsOptions, "runtimeStageDir">,
): PreparedLinuxBwrapMounts {
  const runtimeStageDir = mkdtempSync(join(tmpdir(), "cimedic-bwrap-ro-"));
  mkdirSync(runtimeStageDir, { recursive: true, mode: 0o700 });
  let cleaned = false;
  const cleanup = (): void => {
    if (cleaned) return;
    cleaned = true;
    try {
      removeReadOnlyTree(runtimeStageDir);
    } catch {
      // ignore best-effort staging cleanup failure
    }
  };
  try {
    const bwrapArgs = buildLinuxBwrapArgs({ ...opts, runtimeStageDir });
    return { bwrapArgs, runtimeStageDir, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

/**
 * Builds minimal explicit Linux `bwrap` mount arguments that isolate host Unix domain sockets
 * (`--tmpfs /tmp`, `--tmpfs /run`, `--tmpfs /var`, narrowed runtime subtrees with strict socket scanning,
 * exact read-only helper script + minimal shared-kernel/node deps, targeted `/nix/store/<pkg>` when needed,
 * read-only snapshot dir, writable scratchDir only) — NEVER mounting `/`, whole `/usr`, whole `/nix`,
 * whole `/etc`, whole `/opt`, `/etc/passwd`, `/etc/group`, `helperRepoRoot`, `cwd`, or `dataDir`, and failing
 * closed (`mount_scan_incomplete`) if ANY mounted directory cannot be completely scanned for `S_ISSOCK`
 * (R12-04 / R13-04 / R14-04 / A1 #4 / A2 #6).
 */
export function buildLinuxBwrapArgs(opts: LinuxBwrapArgsOptions): string[] {
  const mode = opts.mode ?? "confined";
  const nodeBin = resolve(opts.nodeExecPath ?? NODE_EXEC_PATH);
  const helperPath = resolve(opts.execHelperPath ?? EXEC_HELPER_PATH);
  const effectiveSysDirs = opts.systemRoDirs ?? BWRAP_SYSTEM_RO_DIRS;
  const effectiveEtcPaths = opts.etcRoPaths ?? BWRAP_SYSTEM_ETC_RO_PATHS;
  const scanMaxDepth = opts.scanMaxDepth ?? 12;
  const scanMaxEntries = opts.scanMaxEntries ?? 100_000;

  const isCoveredByMountedSysDir = (p: string): boolean =>
    effectiveSysDirs.some((root) => p === root || p.startsWith(`${root}/`));

  // R19-05 (A2 C2): Create writable private tmpfs mounts, `/var/tmp`, `/proc`, `/dev`, and ALL
  // `--ro-bind`/`--bind` mounts FIRST, then seal parent `/tmp`, `/run`, `/var` with `--remount-ro`
  // strictly AFTER all child mountpoints exist!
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

  const boundPaths = new Set<string>();
  const stagedByCanonical = new Map<string, string>();
  const sharedStageCopyBuf = Buffer.alloc(STAGE_COPY_CHUNK_BYTES);
  let stageSlotCounter = 0;
  const mountRoPathWithStrictSocketMask = (targetPath: string, optionalRoot: boolean, allowSystemRoot: boolean): void => {
    const norm = resolve(targetPath);
    if (!norm.startsWith("/") || boundPaths.has(norm)) return;
    if (!allowSystemRoot && BWRAP_FORBIDDEN_ANCESTOR_ROOTS.has(norm)) return;

    // Fast-path for non-root runtime directories (`allowSystemRoot === false`):
    // Check root canonicalization and root-owned non-writable chain in O(path depth). If the
    // canonical path is a directory whose ancestor chain is already non-root/writable, we know
    // it MUST be staged into `opts.runtimeStageDir` (or refused if absent), avoiding a redundant
    // full pre-walk before `stageRuntimeDirectoryReadOnly` (which enforces maxDepth/maxEntries/
    // EACCES/stability/0-socket invariants directly).
    if (!allowSystemRoot) {
      let canonicalFast: string | null = null;
      let fastIsDir = false;
      let fastRootChainSafe = false;
      try {
        lstatSync(norm);
        canonicalFast = realpathSync(norm);
        const fastSt = lstatSync(canonicalFast) as unknown as FullStatLike;
        fastIsDir = fastSt.isDirectory();
        if (fastIsDir) {
          fastRootChainSafe = verifyRootOwnedNonWritableCanonicalChain(canonicalFast);
        }
      } catch (err) {
        const code = errorCodeOf(err);
        if (optionalRoot && code === "ENOENT") {
          return;
        }
        throw new Error(`mount_scan_incomplete:root_check_failed:${code}:${norm}`);
      }
      if (canonicalFast !== null && fastIsDir && !fastRootChainSafe) {
        if (BWRAP_FORBIDDEN_ANCESTOR_ROOTS.has(canonicalFast)) return;
        if (!opts.runtimeStageDir) {
          throw new Error(`unsafe_writable_mount_dir:${canonicalFast}`);
        }
        let stagedDir = stagedByCanonical.get(canonicalFast);
        if (!stagedDir) {
          stageSlotCounter += 1;
          stagedDir = stageRuntimeDirectoryReadOnly(canonicalFast, opts.runtimeStageDir, stageSlotCounter, {
            maxDepth: scanMaxDepth,
            maxEntries: scanMaxEntries,
            copyBuf: sharedStageCopyBuf,
          });
          stagedByCanonical.set(canonicalFast, stagedDir);
        }
        if (!boundPaths.has(canonicalFast)) {
          boundPaths.add(canonicalFast);
          args.push("--ro-bind", stagedDir, canonicalFast);
        }
        if (norm !== canonicalFast && !boundPaths.has(norm)) {
          boundPaths.add(norm);
          args.push("--ro-bind", stagedDir, norm);
        }
        return;
      }
    }

    const scan = scanDirectoryForUnixSocketsStrict(norm, {
      maxDepth: scanMaxDepth,
      maxEntries: scanMaxEntries,
      optionalRoot,
    });
    if (!scan.ok) {
      throw new Error(scan.reason);
    }
    // R15-04 (A1 #6 / A2 #6): Never emit blind `--ro-bind-try` for missing or unscanned paths.
    if (!scan.exists || scan.canonicalRoot === null) {
      return;
    }
    const canonical = scan.canonicalRoot;
    if (!allowSystemRoot && BWRAP_FORBIDDEN_ANCESTOR_ROOTS.has(canonical)) return;

    // R16-06 (A2 #5 / A1 Imp #3): Refuse live `--ro-bind` of any host directory where non-root/same-UID
    // processes hold write permissions (which would permit post-scan Unix socket creation TOCTOU):
    // - Host system/config dirs (`allowSystemRoot === true`): MUST be root-owned non-writable across the
    //   canonical directory chain and all subdirs (`allDirsRootNonWritable`), else fail closed!
    // - Non-root runtime dirs (`allowSystemRoot === false`, e.g. `shared-kernel`, `node_modules/<ajv>`,
    //   custom user node `lib`): NEVER live `--ro-bind`; stage regular files into a `0o500`/`0o400`
    //   runner-owned 0-socket staging directory (`opts.runtimeStageDir`), else fail closed!
    let mountSource = canonical;
    let needsSocketMasks = true;
    if (scan.isDirectory && !scan.allDirsRootNonWritable) {
      if (allowSystemRoot || !opts.runtimeStageDir) {
        throw new Error(`unsafe_writable_mount_dir:${canonical}`);
      }
      let stagedDir = stagedByCanonical.get(canonical);
      if (!stagedDir) {
        stageSlotCounter += 1;
        stagedDir = stageRuntimeDirectoryReadOnly(canonical, opts.runtimeStageDir, stageSlotCounter, {
          maxDepth: scanMaxDepth,
          maxEntries: scanMaxEntries,
          copyBuf: sharedStageCopyBuf,
        });
        stagedByCanonical.set(canonical, stagedDir);
      }
      mountSource = stagedDir;
      needsSocketMasks = false;
    }

    if (!boundPaths.has(canonical)) {
      boundPaths.add(canonical);
      args.push("--ro-bind", mountSource, canonical);
      if (needsSocketMasks) {
        for (const sockPath of scan.sockets) {
          args.push("--ro-bind", "/dev/null", sockPath);
        }
      }
    }
    if (norm !== canonical && !boundPaths.has(norm)) {
      boundPaths.add(norm);
      // Bind from the verified canonical/staged source (never unresolved symlink source),
      // and mask every discovered socket at its alias destination path too.
      args.push("--ro-bind", mountSource, norm);
      if (needsSocketMasks) {
        for (const sockPath of scan.sockets) {
          const rel = sockPath === canonical ? "" : sockPath.slice(canonical.length);
          args.push("--ro-bind", "/dev/null", `${norm}${rel}`);
        }
      }
    }
  };

  for (const sysDir of effectiveSysDirs) {
    mountRoPathWithStrictSocketMask(sysDir, true, true);
  }
  for (const etcPath of effectiveEtcPaths) {
    mountRoPathWithStrictSocketMask(etcPath, true, true);
  }

  const forbiddenSet = new Set<string>();
  for (const r of opts.forbiddenRoots ?? []) {
    if (typeof r !== "string" || r.trim().length === 0) continue;
    const norm = resolve(r);
    forbiddenSet.add(norm);
    try {
      forbiddenSet.add(realpathSync(norm));
    } catch {
      // ignore non-existent test roots
    }
  }
  const overlapsForbiddenRoot = (candidate: string): boolean => {
    const vars = [resolve(candidate)];
    try {
      vars.push(realpathSync(candidate));
    } catch {
      // ignore
    }
    for (const v of vars) {
      if (BWRAP_FORBIDDEN_ANCESTOR_ROOTS.has(v)) return true;
      for (const f of forbiddenSet) {
        if (v === f || v.startsWith(`${f}/`) || f.startsWith(`${v}/`)) return true;
      }
    }
    return false;
  };

  const stagedFilesByCanonical = new Map<string, string>();
  let fileStageSlotCounter = 0;
  const pushRoFileBind = (filePath: string, strict: boolean): void => {
    const norm = resolve(filePath);
    if (!norm.startsWith("/") || isCoveredByMountedSysDir(norm) || boundPaths.has(norm)) return;
    let real: string;
    let st: FullStatLike;
    try {
      lstatSync(norm);
      real = realpathSync(norm);
      st = lstatSync(real) as unknown as FullStatLike;
    } catch (err) {
      if (!strict && errorCodeOf(err) === "ENOENT") {
        // R15-04: Never emit blind `--ro-bind-try` for missing optional files.
        return;
      }
      throw new Error(`unsafe_unpinned_mount_file:${errorCodeOf(err)}:${norm}`);
    }
    if (
      st.isSymbolicLink() ||
      st.isDirectory() ||
      (typeof st.isSocket === "function" && st.isSocket()) ||
      !st.isFile()
    ) {
      if (!strict) {
        return;
      }
      throw new Error(`unsafe_unpinned_mount_file:not_regular_file:${real}`);
    }

    // R17-02 (A1 #4): NEVER pass re-resolvable non-root-writable host file paths directly to `--ro-bind`!
    // If the canonical file and every ancestor directory are root-owned and non-writable, verify identity via
    // `O_NOFOLLOW` + `fstat` and bind from `real`; otherwise copy/pin into `opts.runtimeStageDir` (failing closed
    // if `runtimeStageDir` is absent or identity cannot be pinned).
    let mountSource: string;
    if (verifyRootOwnedNonWritableCanonicalChain(real)) {
      let verifyFd: number;
      try {
        verifyFd = openSync(
          real,
          constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
        );
      } catch (err) {
        throw new Error(`unsafe_unpinned_mount_file:open_failed:${errorCodeOf(err)}:${real}`);
      }
      try {
        const fst = fstatSync(verifyFd) as unknown as FullStatLike;
        if (!fst.isFile() || fst.uid !== 0 || (fst.mode & 0o022) !== 0) {
          throw new Error(`unsafe_unpinned_mount_file:root_fstat_mismatch:${real}`);
        }
      } finally {
        try {
          closeSync(verifyFd);
        } catch {
          // ignore
        }
      }
      mountSource = real;
    } else {
      if (!opts.runtimeStageDir) {
        throw new Error(`unsafe_writable_mount_dir:unpinned_file:${real}`);
      }
      let stagedFile = stagedFilesByCanonical.get(real);
      if (!stagedFile) {
        fileStageSlotCounter += 1;
        stagedFile = stageRuntimeFileReadOnly(real, opts.runtimeStageDir, fileStageSlotCounter, sharedStageCopyBuf);
        stagedFilesByCanonical.set(real, stagedFile);
      }
      mountSource = stagedFile;
    }

    if (real.startsWith("/") && !isCoveredByMountedSysDir(real) && !boundPaths.has(real)) {
      boundPaths.add(real);
      args.push("--ro-bind", mountSource, real);
    }
    if (norm !== real && !boundPaths.has(norm)) {
      boundPaths.add(norm);
      args.push("--ro-bind", mountSource, norm);
    }
  };

  const pushRoDirWithSocketMask = (dirPath: string): void => {
    const norm = resolve(dirPath);
    if (!norm.startsWith("/") || isCoveredByMountedSysDir(norm) || boundPaths.has(norm)) return;
    if (BWRAP_FORBIDDEN_ANCESTOR_ROOTS.has(norm)) return;
    mountRoPathWithStrictSocketMask(norm, true, false);
  };

  // Minimal trusted standard utilities needed by fixture scripts (exact files, NEVER whole /usr or /usr/bin).
  pushRoFileBind("/usr/bin/git", false);
  pushRoFileBind("/usr/bin/env", false);

  // 1. Minimal Node toolchain mount: exact node binary file + optional sibling `lib` dir or targeted
  //    `/nix/store/<pkg>` package directory (NEVER whole `/nix`, `/usr`, prefix, home, or repo).
  if (!isCoveredByMountedSysDir(nodeBin)) {
    pushRoFileBind(nodeBin, true);
    const candidateNodePaths: string[] = [nodeBin];
    const candidateNodeDirs: string[] = [dirname(nodeBin)];
    try {
      const realNode = realpathSync(nodeBin);
      if (!candidateNodePaths.includes(realNode)) {
        candidateNodePaths.push(realNode);
      }
      const realNodeDir = dirname(realNode);
      if (!candidateNodeDirs.includes(realNodeDir)) {
        candidateNodeDirs.push(realNodeDir);
      }
    } catch {
      // keep resolved path
    }
    for (const candidateNode of candidateNodePaths) {
      const nixPkgDir = extractNixStorePackageDir(candidateNode);
      if (nixPkgDir !== null && !overlapsForbiddenRoot(nixPkgDir)) {
        pushRoDirWithSocketMask(nixPkgDir);
      }
    }
    for (const nodeDir of candidateNodeDirs) {
      if (basename(nodeDir) === "bin") {
        const siblingLib = join(dirname(nodeDir), "lib");
        if (existsSync(siblingLib) && !overlapsForbiddenRoot(siblingLib)) {
          pushRoDirWithSocketMask(siblingLib);
        }
      }
    }
  }

  // 2. Exact read-only helper script file (pinned/staged when non-root) — NEVER mount `helperRepoRoot`!
  pushRoFileBind(helperPath, true);
  // If the helper sits in the repo layout (resolving symlinks via realpathSync), bind ONLY its minimal trusted
  // TS loader + shared-kernel + ajv runtime files (NEVER `.env`, `.git`, `data/`, `runs/`, or checkout root!).
  const canonicalHelperPath = realpathSync(helperPath);
  const candidateSrcDir = resolve(dirname(canonicalHelperPath), "../../..");
  const candidateRepoRoot = dirname(candidateSrcDir);
  const registerTsPath = join(candidateSrcDir, "register-ts.mjs");
  if (existsSync(registerTsPath)) {
    pushRoFileBind(registerTsPath, false);
  }
  const sharedKernelDir = join(candidateSrcDir, "shared-kernel");
  if (existsSync(sharedKernelDir)) {
    pushRoDirWithSocketMask(sharedKernelDir);
  }
  const nodeModulesDir = join(candidateRepoRoot, "node_modules");
  if (existsSync(nodeModulesDir)) {
    for (const pkg of BWRAP_AJV_RUNTIME_PACKAGES) {
      const pkgDir = join(nodeModulesDir, pkg);
      if (existsSync(pkgDir)) {
        pushRoDirWithSocketMask(pkgDir);
      }
    }
  }

  if (opts.snapshotDir) {
    args.push("--ro-bind", opts.snapshotDir, opts.snapshotDir);
  }
  args.push("--bind", opts.scratchDir, opts.scratchDir);
  // R19-05 (A2 C2): Seal parent tmpfs mounts read-only strictly AFTER `/var/tmp` and all `--ro-bind`/`--bind`
  // mountpoints (including `opts.scratchDir` under `/tmp`) are established. Linux non-recursive `--remount-ro`
  // leaves the child `opts.scratchDir` bind mount read-write while denying writes directly into `/tmp`, `/run`, `/var`.
  args.push("--remount-ro", "/tmp", "--remount-ro", "/run", "--remount-ro", "/var");
  if (mode === "confined") {
    args.push("--unshare-net", "--unshare-ipc", "--unshare-pid", "--die-with-parent");
  } else {
    args.push("--unshare-ipc", "--unshare-pid", "--die-with-parent");
  }
  return args;
}

function escapeSeatbeltString(p: string): string {
  return p.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

export function buildSeatbeltCustodyTag(runId: string): string {
  if (!isSafePrecheckRunId(runId)) {
    throw new Error(`invalid precheck run_id for Seatbelt custody tag: ${String(runId)}`);
  }
  return `${SEATBELT_CUSTODY_PREFIX}${runId}`;
}

const SEATBELT_PUBLIC_READ_ROOTS = [
  "/System",
  "/usr/lib",
  "/usr/libexec",
  "/usr/share",
  "/usr/bin",
  "/bin",
  "/sbin",
  "/Library/Apple",
  "/Library/Frameworks",
  "/Library/Preferences",
  "/Library/Developer/CommandLineTools",
  "/opt/homebrew",
  "/private/etc",
  "/private/var/db",
  "/var/select",
  "/dev",
] as const;

export interface BuildSeatbeltProfileOptions {
  readonly snapshotDir?: string;
  /** Optional per-run working directory (must pass narrow-path checks; never `$HOME` or temp roots). */
  readonly cwd?: string;
  readonly runtimeStageDir?: string;
  readonly snapshotParent?: string;
  /** Absolute target command/script path for supplemental `(literal ...)` read rules when narrow-safe. */
  readonly command?: string;
  /** Override the Node binary whose exact realpath may be read. Defaults to this process. */
  readonly nodeExecPath?: string;
}

function cellarRuntimeLib(execPath: string): string | null {
  const home = resolve(homedir());
  const prefix = dirname(dirname(execPath));
  if (home.length > 1 && (prefix === home || prefix.startsWith(`${home}/`))) return null;
  if (!prefix.includes("/Cellar/")) return null;
  const libDir = join(prefix, "lib");
  if (!existsSync(libDir)) return null;
  return libDir;
}

function isNarrowSeatbeltSupplementalReadPath(candidate: string): boolean {
  if (typeof candidate !== "string" || candidate.trim().length === 0) {
    return false;
  }
  if (!candidate.startsWith("/") || candidate.includes("\0") || /(^|\/)\.\.(\/|$)/.test(candidate)) {
    return false;
  }
  let canon: string;
  try {
    canon = existsSync(candidate) ? realpathSync(candidate) : resolve(candidate);
  } catch {
    return false;
  }
  if (canon === "/" || !canon.startsWith("/")) {
    return false;
  }
  if (canon.startsWith("/Users/")) {
    return false;
  }
  const home = homedir();
  if (home.length > 0 && (canon === home || canon.startsWith(`${home}/`))) {
    return false;
  }
  if (canon === "/tmp" || canon === "/private/tmp" || canon === "/var/folders") {
    return false;
  }
  try {
    const tmpRoot = realpathSync(tmpdir());
    if (canon === tmpRoot) {
      return false;
    }
  } catch {
    return false;
  }
  return true;
}

function seatbeltSubpathRulesForPaths(paths: readonly string[]): string[] {
  const rules: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    if (typeof raw !== "string" || raw.trim().length === 0) continue;
    for (const candidate of [raw, existsSync(raw) ? realpathSync(raw) : null]) {
      if (candidate === null) continue;
      const norm = resolve(candidate);
      if (!norm.startsWith("/") || seen.has(norm)) continue;
      seen.add(norm);
      rules.push(`(subpath "${escapeSeatbeltString(norm)}")`);
    }
  }
  return rules;
}

function seatbeltLiteralRulesForPaths(paths: readonly string[]): string[] {
  const rules: string[] = [];
  const seen = new Set<string>();
  for (const raw of paths) {
    if (typeof raw !== "string" || raw.trim().length === 0) continue;
    for (const candidate of [raw, existsSync(raw) ? realpathSync(raw) : null]) {
      if (candidate === null) continue;
      const norm = resolve(candidate);
      if (!norm.startsWith("/") || seen.has(norm)) continue;
      seen.add(norm);
      rules.push(`(literal "${escapeSeatbeltString(norm)}")`);
    }
  }
  return rules;
}

function collectSeatbeltFileReadAllowLiterals(opts?: BuildSeatbeltProfileOptions): string[] {
  const paths: string[] = ["/", EXEC_HELPER_PATH, LAUNCHER_PATH, join(RUNTIME_REPO_ROOT, "package.json")];
  try {
    paths.push(join(tmpdir(), "xcrun_db"));
    paths.push(join(realpathSync(tmpdir()), "xcrun_db"));
  } catch {
    paths.push(join(tmpdir(), "xcrun_db"));
  }
  const cmd = opts?.command;
  if (typeof cmd === "string" && cmd.startsWith("/")) {
    const parent = dirname(cmd);
    if (isNarrowSeatbeltSupplementalReadPath(cmd) || isNarrowSeatbeltSupplementalReadPath(parent)) {
      paths.push(cmd);
    }
  }
  return seatbeltLiteralRulesForPaths(paths);
}

function collectSeatbeltFileReadAllowSubpaths(
  scratchDir: string,
  opts?: BuildSeatbeltProfileOptions,
): string[] {
  const paths: string[] = [scratchDir];
  if (opts?.snapshotDir !== undefined && opts.snapshotDir.trim().length > 0) {
    paths.push(opts.snapshotDir);
  }
  for (const extra of [opts?.cwd, opts?.runtimeStageDir, opts?.snapshotParent]) {
    if (extra !== undefined && extra.trim().length > 0 && isNarrowSeatbeltSupplementalReadPath(extra)) {
      paths.push(extra);
    }
  }
  try {
    const nodeBin = opts?.nodeExecPath ?? NODE_EXEC_PATH;
    const execPath = realpathSync(nodeBin);
    paths.push(execPath);
    const cellarLib = cellarRuntimeLib(execPath);
    if (cellarLib !== null) paths.push(cellarLib);
  } catch {
    paths.push(opts?.nodeExecPath ?? NODE_EXEC_PATH);
  }
  if (existsSync("/Applications/Xcode.app")) {
    paths.push("/Applications/Xcode.app");
  }
  for (const root of SEATBELT_PUBLIC_READ_ROOTS) {
    if (root === "/opt/homebrew" && !existsSync(root)) continue;
    paths.push(root);
  }
  const forbiddenRepoSubRealpaths = new Set<string>(["/", "/Users", "/tmp", "/private/tmp", "/var/folders"]);
  const homeDir = homedir();
  if (homeDir.length > 0) forbiddenRepoSubRealpaths.add(resolve(homeDir));
  try {
    forbiddenRepoSubRealpaths.add(realpathSync(tmpdir()));
  } catch {
    // ignore
  }
  forbiddenRepoSubRealpaths.add(resolve(RUNTIME_REPO_ROOT));
  try {
    forbiddenRepoSubRealpaths.add(realpathSync(RUNTIME_REPO_ROOT));
  } catch {
    // ignore
  }
  for (const repoSub of ["src", "contracts", "node_modules"] as const) {
    const subPath = join(RUNTIME_REPO_ROOT, repoSub);
    if (existsSync(subPath)) {
      try {
        const subCanon = realpathSync(subPath);
        if (forbiddenRepoSubRealpaths.has(subCanon)) {
          continue;
        }
      } catch {
        continue;
      }
    }
    paths.push(subPath);
  }
  return seatbeltSubpathRulesForPaths(paths);
}

/**
 * Builds the macOS Seatbelt confinement profile for `local-ci` precheck execution (C7-INT-02 / D-7 / R18-02).
 *
 * Security boundary enforced on macOS:
 * - **Read confinement**: Starts from `(allow default)` for process machinery, then global `(deny file-read-data)` with
 *   `(allow file-read-metadata)` for dyld parent traversal; explicit `(allow file-read-data ...)` ONLY for verified snapshot,
 *   scratch, optional narrow `cwd` / `runtimeStageDir`, Node/toolchain prefixes, and standard public OS paths (never `/Users` or temp roots).
 * - **Write confinement**: `(deny file-write*)` except `scratchDir` (raw + canonical subpath) and `/dev/null`.
 * - **Network isolation**: `(deny network*)` blocks all outbound/inbound sockets.
 * - **Kernel process custody**: `(deny mach-lookup (global-name "<custodyTag>"))` attaches an unforgeable per-run
 *   MAC policy tag surviving `setsid()`, `chdir("/")`, `close(all fds)`, and empty-env `execve()`.
 */
export function buildSeatbeltProfile(
  scratchDir: string,
  precheckRunId?: string,
  opts?: BuildSeatbeltProfileOptions,
): string {
  const realScratch = existsSync(scratchDir) ? realpathSync(scratchDir) : scratchDir;
  const escapedRaw = escapeSeatbeltString(scratchDir);
  const escapedReal = escapeSeatbeltString(realScratch);
  const scratchRules =
    escapedRaw === escapedReal
      ? `(subpath "${escapedReal}")`
      : `(subpath "${escapedRaw}") (subpath "${escapedReal}")`;
  const readLiterals = collectSeatbeltFileReadAllowLiterals(opts);
  const readSubpaths = collectSeatbeltFileReadAllowSubpaths(scratchDir, opts);
  const readAllowRules = [...readLiterals, ...readSubpaths];
  const rules = [
    "(version 1)",
    "(allow default)",
    "(deny file-read-data)",
    "(allow file-read-metadata)",
    readAllowRules.length > 0
      ? `(allow file-read-data ${readAllowRules.join(" ")})`
      : "(deny file-read*)",
    "(deny network*)",
    "(deny file-write*)",
    `(allow file-write* ${scratchRules} (literal "/dev/null"))`,
  ];
  if (precheckRunId !== undefined) {
    const custodyTag = buildSeatbeltCustodyTag(precheckRunId);
    rules.push(`(deny mach-lookup (global-name "${custodyTag}"))`);
  }
  return rules.join("\n");
}

/**
 * Builds a custody-only macOS Seatbelt profile for explicit `allowUnconfined` runs (R10-05 / A1 C5 / A2 #3):
 * skips write and network confinement (`(allow default)`) while attaching the unforgeable kernel MAC custody
 * tag that survives `setsid()`, `chdir("/")`, `close(all fds)`, and empty-env `execve()`.
 */
export function buildSeatbeltCustodyOnlyProfile(precheckRunId: string): string {
  const custodyTag = buildSeatbeltCustodyTag(precheckRunId);
  return ["(version 1)", "(allow default)", `(deny mach-lookup (global-name "${custodyTag}"))`].join("\n");
}

export const TRUSTED_BWRAP_SYSTEM_PATHS = ["/usr/bin/bwrap", "/bin/bwrap"] as const;

export interface ResolveTrustedBwrapOptions {
  readonly candidates?: readonly string[];
  readonly explicitTestPath?: string;
  readonly nodeEnv?: string;
  readonly lstatFn?: (p: string) => {
    isSymbolicLink(): boolean;
    isFile(): boolean;
    mode: number;
    uid?: number;
  };
  readonly statFn?: (p: string) => {
    isFile(): boolean;
    mode: number;
    uid?: number;
  };
  readonly realpathFn?: (p: string) => string;
}

function readRuntimeNodeEnv(): string {
  const proc = process as unknown as { [k: string]: unknown };
  const envObj = proc["env"];
  if (envObj && typeof envObj === "object") {
    const v = (envObj as Record<string, unknown>)["NODE_ENV"];
    if (typeof v === "string" && v.length > 0) return v;
  }
  return "production";
}

/**
 * Resolves `bwrap` to a verified absolute executable path BEFORE entering snapshot cwd (R7-02 / A1 C3 / A2 #2).
 * Never searches caller `PATH`. Checks ONLY fixed system paths `["/usr/bin/bwrap", "/bin/bwrap"]`, or an
 * explicitly injected absolute test path when `nodeEnv !== "production"`, enforcing regular file, non-symlink,
 * non-world-writable, executable bits, and `uid === 0` in production/system paths.
 */
export function resolveTrustedBwrapBinary(opts: ResolveTrustedBwrapOptions = {}): string | null {
  const effectiveNodeEnv = opts.nodeEnv ?? readRuntimeNodeEnv();
  const isProd = effectiveNodeEnv === "production";
  const lstat =
    opts.lstatFn ??
    ((p: string) =>
      lstatSync(p) as unknown as {
        isSymbolicLink(): boolean;
        isFile(): boolean;
        mode: number;
        uid?: number;
      });
  const stat =
    opts.statFn ??
    ((p: string) =>
      statSync(p) as unknown as {
        isFile(): boolean;
        mode: number;
        uid?: number;
      });
  const realpath = opts.realpathFn ?? realpathSync;
  const usingCustomFs = Boolean(opts.lstatFn || opts.statFn || opts.realpathFn);

  const verifyCandidate = (candidate: string, requireRootOwner: boolean): string | null => {
    if (
      typeof candidate !== "string" ||
      !candidate.startsWith("/") ||
      candidate.includes("\0") ||
      /(^|\/)\.\.(\/|$)/.test(candidate)
    ) {
      return null;
    }
    if (!usingCustomFs) {
      try {
        assertNoUntrustedSymlinkInAncestors(candidate);
      } catch {
        return null;
      }
    }
    try {
      const lst = lstat(candidate);
      if (lst.isSymbolicLink() || !lst.isFile()) return null;
      if ((lst.mode & 0o002) !== 0) return null;
      if ((lst.mode & 0o111) === 0) return null;
      if (requireRootOwner && typeof lst.uid === "number" && lst.uid !== 0) return null;

      const st = stat(candidate);
      if (!st.isFile() || (st.mode & 0o002) !== 0 || (st.mode & 0o111) === 0) return null;
      if (requireRootOwner && typeof st.uid === "number" && st.uid !== 0) return null;

      const canonical = realpath(candidate);
      if (!canonical.startsWith("/")) return null;
      return canonical;
    } catch {
      return null;
    }
  };

  if (opts.explicitTestPath !== undefined) {
    // Explicit test binary injection is strictly ignored/rejected in production!
    if (isProd) return null;
    return verifyCandidate(opts.explicitTestPath, false);
  }

  const candidates = opts.candidates ?? TRUSTED_BWRAP_SYSTEM_PATHS;
  for (const cand of candidates) {
    const verified = verifyCandidate(cand, true);
    if (verified) return verified;
  }
  return null;
}

/**
 * Positive Seatbelt attribution control check (R9-03 / A1 C2 / A2 #3):
 * Proves that a live confined child PID is positively discovered by the Seatbelt custody scanner,
 * positively verified (`"match"`) by single-PID custody verification, and that our own unconfined
 * supervisor PID is rejected (`"mismatch"`). Fails closed (`false`) on any discrepancy.
 */
export function verifySeatbeltPositiveAttributionControl(opts: {
  readonly runId: string;
  readonly confinedPid: number;
  readonly minStartTime?: string | null;
  readonly scanFn?: (runId: string) => DescendantScanResult;
  readonly verifyFn?: (pid: number, runId: string) => DescendantIdentityStatus;
}): boolean {
  if (!isSafePrecheckRunId(opts.runId) || !Number.isInteger(opts.confinedPid) || opts.confinedPid <= 1) {
    return false;
  }
  const scanFn =
    opts.scanFn ??
    ((rid: string) =>
      defaultScanSeatbeltCustodyDescendants(
        rid,
        opts.minStartTime ? { minStartTime: opts.minStartTime } : {},
      ));
  const verifyFn = opts.verifyFn ?? ((pid: number, rid: string) => defaultVerifySeatbeltCustody(pid, rid));
  const scan = scanFn(opts.runId);
  if (scan.status !== "alive_found" || !scan.pids.includes(opts.confinedPid)) {
    return false;
  }
  if (verifyFn(opts.confinedPid, opts.runId) !== "match") {
    return false;
  }
  const selfPid = (process as unknown as { pid: number }).pid;
  if (selfPid !== opts.confinedPid && verifyFn(selfPid, opts.runId) !== "mismatch") {
    return false;
  }
  return true;
}

/**
 * Direct-handle Seatbelt positive-attribution self-check supervisor (R10-05 / A1 C4):
 * - Holds the direct probe child handle so the OS cannot recycle its PID before waitpid reap.
 * - Verifies `hasExited()` plus live `startTime` AND `pgid === pid` immediately before sending SIGKILL.
 * - Sends ZERO signals when the probe already exited or its PID/PGID identity mismatched (PID reuse).
 * - Always waits for `waitForReap` before returning.
 */
export function runSupervisedSeatbeltPositiveAttributionProbe(
  runId: string,
  ops: SeatbeltProbeSupervisorOps,
): SeatbeltProbeSupervisorResult {
  if (!isSafePrecheckRunId(runId)) {
    return { ok: false, signaled: false, reaped: true, reason: "invalid_run_id" };
  }
  const handle = ops.spawnProbe(runId);
  if (!handle || !Number.isInteger(handle.pid) || handle.pid <= 1) {
    return { ok: false, signaled: false, reaped: true, reason: "probe_spawn_failed" };
  }
  const getStartTime = ops.getProcessStartTime ?? defaultGetProcessStartTime;
  const getPgid = ops.getProcessPgid ?? defaultGetProcessPgid;
  const sigGroup = ops.signalGroup ?? ((pgid: number, sig: "SIGKILL") => procKill(-pgid, sig));
  const sigPid = ops.signalPid ?? ((pid: number, sig: "SIGKILL") => procKill(pid, sig));

  let attributed = false;
  let signaled = false;
  let reaped = false;
  let failureReason: string | undefined;

  try {
    if (handle.hasExited()) {
      failureReason = "probe_exited_early";
    } else {
      attributed = ops.verifyAttribution({ runId, confinedPid: handle.pid }) === true;
      if (!attributed) {
        failureReason = "attribution_control_failed";
      }
    }
  } catch (err) {
    attributed = false;
    failureReason = `attribution_error:${err instanceof Error ? err.message : String(err)}`;
  } finally {
    if (!handle.hasExited()) {
      const curStart = getStartTime(handle.pid);
      const curPgid = getPgid(handle.pid);
      const identityVerified =
        handle.startTime !== null &&
        curStart !== null &&
        curStart === handle.startTime &&
        handle.pgid !== null &&
        handle.pgid === handle.pid &&
        curPgid === handle.pid;
      if (identityVerified && !handle.hasExited()) {
        signaled = true;
        try {
          sigGroup(handle.pid, "SIGKILL");
        } catch {
          // ignore ESRCH if probe exited concurrently
        }
        try {
          sigPid(handle.pid, "SIGKILL");
        } catch {
          // ignore ESRCH
        }
      } else if (!handle.hasExited()) {
        failureReason = failureReason ?? "probe_identity_mismatch_no_signal";
      }
    }
    try {
      reaped = handle.waitForReap(2_000) === true;
    } catch {
      reaped = false;
    }
    if (!reaped) {
      failureReason = failureReason ?? "probe_reap_failed";
    }
  }

  return {
    ok: attributed && reaped,
    signaled,
    reaped,
    ...(failureReason !== undefined && !(attributed && reaped) ? { reason: failureReason } : {}),
  };
}

export interface LiveSeatbeltProbeOptions {
  readonly sandboxExecBin?: string;
  readonly holdJs?: string;
  readonly readyTimeoutMs?: number;
  readonly outerTimeoutMs?: number;
}

export function runLiveSeatbeltPositiveAttributionProbe(
  scratchDir: string,
  probeEnv: Record<string, string>,
  profileBuilder: (scratch: string, runId: string) => string = buildSeatbeltProfile,
  opts?: LiveSeatbeltProbeOptions,
): boolean {
  const sandboxExecBin = opts?.sandboxExecBin ?? "/usr/bin/sandbox-exec";
  if (!existsSync(TRUSTED_DARWIN_PYTHON) || !existsSync(sandboxExecBin)) {
    return false;
  }
  const probeRunId = `pre_sbctrl_${ulid().toLowerCase()}`;
  const profile = profileBuilder(scratchDir, probeRunId);
  const custodyTag = buildSeatbeltCustodyTag(probeRunId);
  const holdJs = opts?.holdJs ?? 'process.stdout.write("R"); setTimeout(() => process.exit(0), 10000);';
  const readyTimeoutS = Math.max(0.05, (opts?.readyTimeoutMs ?? 2_000) / 1000);
  const outerTimeoutMs = opts?.outerTimeoutMs ?? 6_000;
  const res = spawnSync(
    TRUSTED_DARWIN_PYTHON,
    [
      "-I",
      "-S",
      "-c",
      DARWIN_SUPERVISED_SEATBELT_PROBE_PY,
      profile,
      NODE_EXEC_PATH,
      custodyTag,
      JSON.stringify(probeEnv),
      sandboxExecBin,
      holdJs,
      String(readyTimeoutS),
    ],
    { cwd: "/", env: MINIMAL_SCANNER_ENV, encoding: "utf8", timeout: outerTimeoutMs },
  );
  return res.status === 0 && (res.stdout ?? "").trim() === "OK";
}

interface DefaultBwrapProbeOptions {
  readonly bwrapOptions?: HostCommandRunnerConfig["bwrapOptions"];
  readonly linuxBwrapSelfCheckTestEnv?: HostCommandRunnerConfig["linuxBwrapSelfCheckTestEnv"];
}

function resolveDefaultProbeOsAndBwrap(
  probeOpts?: DefaultBwrapProbeOptions,
): { readonly osName: string; readonly bwrapBin: string | null } {
  const allowTestEnv = readRuntimeNodeEnv() !== "production" && probeOpts?.linuxBwrapSelfCheckTestEnv !== undefined;
  const osName = allowTestEnv ? (probeOpts.linuxBwrapSelfCheckTestEnv?.platform ?? platform()) : platform();
  if (osName !== "linux") {
    return { osName, bwrapBin: null };
  }
  const explicitTestPath = allowTestEnv ? probeOpts.linuxBwrapSelfCheckTestEnv?.bwrapBinaryPath : undefined;
  const bwrapBin = explicitTestPath
    ? resolveTrustedBwrapBinary({ explicitTestPath })
    : resolveTrustedBwrapBinary();
  return { osName, bwrapBin };
}

function defaultCustodyBoundaryProbe(
  scratchDir: string,
  pathEnv: string,
  probeOpts?: DefaultBwrapProbeOptions,
): CustodyBoundaryProbeResult {
  const { osName, bwrapBin } = resolveDefaultProbeOsAndBwrap(probeOpts);
  const probeEnv = {
    PATH: pathEnv,
    HOME: scratchDir,
    TMPDIR: scratchDir,
    LANG: "C",
    NODE_ENV: "test",
  };
  if (osName === "darwin") {
    const ok = runLiveSeatbeltPositiveAttributionProbe(scratchDir, probeEnv, (_s, rid) =>
      buildSeatbeltCustodyOnlyProfile(rid),
    );
    return ok
      ? { available: true, kind: "seatbelt", binaryPath: "/usr/bin/sandbox-exec" }
      : { available: false, kind: "none" };
  }
  if (osName === "linux") {
    if (bwrapBin) {
      let prepared: PreparedLinuxBwrapMounts | null = null;
      try {
        prepared = prepareLinuxBwrapMounts({
          scratchDir,
          mode: "custody",
          ...(probeOpts?.bwrapOptions ?? {}),
        });
        const check = spawnSync(
          bwrapBin,
          [...prepared.bwrapArgs, NODE_EXEC_PATH, "-e", "process.exit(0)"],
          { cwd: "/", env: probeEnv, encoding: "utf8", timeout: 5_000 },
        );
        if (check.status === 0) {
          return { available: true, kind: "bwrap", binaryPath: bwrapBin };
        }
      } catch {
        // Strict socket scan / mount staging failed closed: fall through to subreaper probe or unavailable.
      } finally {
        prepared?.cleanup();
      }
    }
    if (existsSync("/usr/bin/python3")) {
      const checkSub = spawnSync(
        "/usr/bin/python3",
        [
          "-I",
          "-S",
          "-c",
          "import ctypes; libc = ctypes.CDLL('libc.so.6'); raise SystemExit(0 if libc.prctl(36, 1, 0, 0, 0) == 0 else 1)",
        ],
        { cwd: "/", env: MINIMAL_SCANNER_ENV, encoding: "utf8", timeout: 3_000 },
      );
      if (checkSub.status === 0) {
        return { available: true, kind: "linux-subreaper" };
      }
    }
    return { available: false, kind: "none" };
  }
  return { available: false, kind: "none" };
}

function cleanupOwnedUniqueProbeFile(probePath: string, expectedToken: string): boolean {
  try {
    const st = lstatSync(probePath) as unknown as {
      isSymbolicLink(): boolean;
      isFile(): boolean;
      size: number;
      uid?: number;
    };
    if (st.isSymbolicLink() || !st.isFile()) return false;
    const myUid = procGetUid ? procGetUid() : undefined;
    if (myUid !== undefined && typeof st.uid === "number" && st.uid !== myUid) {
      return false;
    }
    const expectedLen = Buffer.byteLength(expectedToken, "utf8");
    if (st.size !== expectedLen) {
      return false;
    }
    const fd = openSync(
      probePath,
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
    );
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
          const st2 = lstatSync(probePath) as unknown as {
            isSymbolicLink(): boolean;
            dev?: number;
            ino?: number;
          };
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
      return true;
    }
  } catch {
    // ENOENT or unreadable: never delete unverified host files
  }
  return false;
}

export function defaultConfinementProbe(
  scratchDir: string,
  pathEnv: string,
  probeOpts?: DefaultBwrapProbeOptions,
): ConfinementProbeResult {
  const { osName, bwrapBin } = resolveDefaultProbeOsAndBwrap(probeOpts);
  // R19-04 (A2 C1): Unique per-run probe path + token inside existing `/tmp`; accept ONLY
  // `EACCES`/`EPERM`/`EROFS` (never `ENOENT` or `EEXIST`), and host `finally` unlinks ONLY
  // our own token+UID+inode-verified probe file (never pre-existing host `/tmp` files!).
  const probePid = (process as unknown as { pid: number }).pid;
  const probeRand = randomBytes(16).toString("hex");
  const probeToken = `cimedic-write-outside-probe:${probePid}:${probeRand}`;
  const outsideProbePath = `/tmp/cimedic-probe-${probePid}-${probeRand}`;
  const insideFile = join(scratchDir, "selftest-ok.txt");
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
  const probeEnv = {
    PATH: pathEnv,
    HOME: scratchDir,
    TMPDIR: scratchDir,
    LANG: "C",
    NODE_ENV: "test",
  };

  try {
    if (osName === "darwin") {
      if (!existsSync("/usr/bin/sandbox-exec")) {
        return { available: false, selfTestPassed: false, kind: "none" };
      }
      const profile = buildSeatbeltProfile(scratchDir, "pre_selftest");
      const res = spawnSync("/usr/bin/sandbox-exec", ["-p", profile, NODE_EXEC_PATH, "-e", probeScript], {
        cwd: "/",
        env: probeEnv,
        encoding: "utf8",
        timeout: 10_000,
      });
      const writeConfined = res.status === 0 && existsSync(insideFile);
      const positiveCustodyOk = writeConfined && runLiveSeatbeltPositiveAttributionProbe(scratchDir, probeEnv);
      return {
        available: true,
        selfTestPassed: writeConfined && positiveCustodyOk,
        kind: "seatbelt",
        binaryPath: "/usr/bin/sandbox-exec",
      };
    }
    if (osName === "linux") {
      if (!bwrapBin) {
        return { available: false, selfTestPassed: false, kind: "none" };
      }
      const check = spawnSync(bwrapBin, ["--version"], {
        cwd: "/",
        env: probeEnv,
        encoding: "utf8",
        timeout: 5_000,
      });
      if (check.status !== 0) {
        return { available: false, selfTestPassed: false, kind: "none" };
      }
      let prepared: PreparedLinuxBwrapMounts;
      try {
        prepared = prepareLinuxBwrapMounts({
          scratchDir,
          mode: "confined",
          ...(probeOpts?.bwrapOptions ?? {}),
        });
      } catch {
        return { available: true, selfTestPassed: false, kind: "bwrap", binaryPath: bwrapBin };
      }
      try {
        const res = spawnSync(bwrapBin, [...prepared.bwrapArgs, NODE_EXEC_PATH, "-e", probeScript], {
          cwd: "/",
          env: probeEnv,
          encoding: "utf8",
          timeout: 10_000,
        });
        const passed = res.status === 0 && existsSync(insideFile);
        return { available: true, selfTestPassed: passed, kind: "bwrap", binaryPath: bwrapBin };
      } finally {
        prepared.cleanup();
      }
    }
    return { available: false, selfTestPassed: false, kind: "none" };
  } finally {
    rmSync(insideFile, { force: true });
    cleanupOwnedUniqueProbeFile(outsideProbePath, probeToken);
  }
}

const procGetUid = (process as unknown as { getuid?: () => number }).getuid?.bind(process);

const DARWIN_KINFO_AND_ENVP_HELPERS_PY = [
  "import ctypes, errno, os, struct, sys, time",
  "libc = ctypes.CDLL('/usr/lib/libSystem.B.dylib', use_errno=True)",
  "P_WEXIT = 0x2000",
  "def query_kinfo(pid):",
  "    mib = (ctypes.c_int * 4)(1, 14, 1, pid)",
  "    kb = ctypes.create_string_buffer(648)",
  "    ks = ctypes.c_size_t(648)",
  "    rc = libc.sysctl(mib, 4, kb, ctypes.byref(ks), None, 0)",
  "    if rc != 0 or ks.value < 44:",
  "        err = ctypes.get_errno()",
  "        try:",
  "            os.kill(pid, 0)",
  "        except OSError as e:",
  "            if e.errno == errno.ESRCH:",
  "                return ('gone', None)",
  "        return ('err', 'kinfo_proc_failed:' + str(pid) + ':' + str(err))",
  "    p_flag = struct.unpack_from('<i', kb.raw, 32)[0]",
  "    p_stat = kb.raw[36]",
  "    tv_sec, tv_usec = struct.unpack_from('<qi', kb.raw, 0)",
  "    start_tok = str(tv_sec) + '.' + str(tv_usec)",
  "    if p_stat == 5 or (p_flag & P_WEXIT) != 0:",
  "        return ('zombie', start_tok)",
  "    return ('alive', start_tok)",
  "def query_procargs2_env(pid):",
  "    mib = (ctypes.c_int * 3)(1, 49, pid)",
  "    for _transient in range(4):",
  "        sz = ctypes.c_size_t(0)",
  "        rc = libc.sysctl(mib, 3, None, ctypes.byref(sz), None, 0)",
  "        if rc != 0 or sz.value < 8:",
  "            err = ctypes.get_errno()",
  "            st, _ = query_kinfo(pid)",
  "            if st in ('gone', 'zombie'):",
  "                return ('gone', None)",
  "            if err in (errno.EINVAL, errno.EIO) and _transient < 3:",
  "                time.sleep(0.015)",
  "                continue",
  "            return ('err', 'sysctl_failed:' + str(pid) + ':' + str(err))",
  "        alloc = max(sz.value, 4096)",
  "        buf = None",
  "        filled = False",
  "        last_err = 0",
  "        for _attempt in range(2):",
  "            buf = ctypes.create_string_buffer(alloc)",
  "            got_sz = ctypes.c_size_t(alloc)",
  "            rc = libc.sysctl(mib, 3, buf, ctypes.byref(got_sz), None, 0)",
  "            if rc == 0:",
  "                sz = got_sz",
  "                filled = True",
  "                break",
  "            last_err = ctypes.get_errno()",
  "            if last_err == errno.ENOMEM:",
  "                alloc = max(alloc * 2, 65536)",
  "                continue",
  "            break",
  "        if not filled:",
  "            st, _ = query_kinfo(pid)",
  "            if st in ('gone', 'zombie'):",
  "                return ('gone', None)",
  "            if last_err in (errno.EINVAL, errno.EIO) and _transient < 3:",
  "                time.sleep(0.015)",
  "                continue",
  "            return ('err', 'sysctl_failed:' + str(pid) + ':' + str(last_err))",
  "        raw = buf.raw[:sz.value]",
  "        if len(raw) < 8:",
  "            st, _ = query_kinfo(pid)",
  "            if st in ('gone', 'zombie'):",
  "                return ('gone', None)",
  "            if _transient < 3:",
  "                time.sleep(0.015)",
  "                continue",
  "            return ('err', 'procargs2_malformed:' + str(pid))",
  "        argc = struct.unpack_from('<i', raw, 0)[0]",
  "        if argc < 0:",
  "            return ('err', 'procargs2_malformed:' + str(pid))",
  "        nul = raw.find(b'\\x00', 4)",
  "        if nul < 0:",
  "            st, _ = query_kinfo(pid)",
  "            if st in ('gone', 'zombie'):",
  "                return ('gone', None)",
  "            if _transient < 3:",
  "                time.sleep(0.015)",
  "                continue",
  "            return ('err', 'procargs2_malformed:' + str(pid))",
  "        pos = nul",
  "        while pos < len(raw) and raw[pos] == 0:",
  "            pos += 1",
  "        malformed = False",
  "        for _ in range(argc):",
  "            nul = raw.find(b'\\x00', pos)",
  "            if nul < 0:",
  "                malformed = True",
  "                break",
  "            pos = nul + 1",
  "        if malformed:",
  "            st, _ = query_kinfo(pid)",
  "            if st in ('gone', 'zombie'):",
  "                return ('gone', None)",
  "            if _transient < 3:",
  "                time.sleep(0.015)",
  "                continue",
  "            return ('err', 'procargs2_malformed:' + str(pid))",
  "        envs = []",
  "        while pos < len(raw):",
  "            nul = raw.find(b'\\x00', pos)",
  "            if nul < 0 or nul == pos:",
  "                break",
  "            envs.append(raw[pos:nul])",
  "            pos = nul + 1",
  "        return ('ok', envs)",
  "    return ('err', 'sysctl_failed:' + str(pid) + ':RETRY_EXHAUSTED')",
  "def parse_start_tok(tok):",
  "    if not tok or '.' not in tok:",
  "        return None",
  "    parts = tok.split('.', 1)",
  "    try:",
  "        return (int(parts[0]), int(parts[1]))",
  "    except ValueError:",
  "        return None",
].join("\n");

const DARWIN_LIST_UID_PIDS_PY = [
  "def list_uid_pids():",
  "    uid = os.getuid()",
  "    PROC_UID_ONLY = 4",
  "    nbytes = libc.proc_listpids(PROC_UID_ONLY, uid, None, 0)",
  "    if nbytes <= 0:",
  "        return ('err', 'proc_listpids_size:' + str(nbytes))",
  "    count = max((nbytes // 4) + 64, 128)",
  "    for _attempt in range(6):",
  "        bufp = (ctypes.c_int * count)()",
  "        got = libc.proc_listpids(PROC_UID_ONLY, uid, bufp, count * 4)",
  "        if got < 0:",
  "            return ('err', 'proc_listpids_fill:' + str(ctypes.get_errno()))",
  "        if got == 0:",
  "            return ('err', 'proc_listpids_zero')",
  "        n_pids = got // 4",
  "        if n_pids < count - 8:",
  "            return ('ok', [bufp[i] for i in range(n_pids)])",
  "        count = max(count * 2, n_pids + 256)",
  "    return ('err', 'proc_listpids_truncated:' + str(count))",
].join("\n");

/**
 * Primary macOS envp-only descendant scanner (R5-01 / R9-03 / A1 C1 / A1 C2 / A2 #3):
 * - Dynamically re-grows `proc_listpids(PROC_UID_ONLY=4, uid)` until well below buffer capacity
 *   (failing closed on 0-byte or persistently truncated buffers).
 * - Verifies process state & start time via `sysctl(CTL_KERN, KERN_PROC, KERN_PROC_PID, pid)`.
 * - Reads ONLY `envp[]` from `sysctl(CTL_KERN, KERN_PROCARGS2, pid)`.
 * - Performs incremental post-scan PID-set stability checks to catch in-scan handoff races.
 * - Fails closed (`UNVERIFIED:...`, exit 2) on ANY kernel error or persistent handoff churn.
 */
export const DARWIN_PROCARGS2_SCANNER_PY = [
  DARWIN_KINFO_AND_ENVP_HELPERS_PY,
  DARWIN_LIST_UID_PIDS_PY,
  "run_id = sys.argv[1]",
  "self_pid = int(sys.argv[2])",
  "needle = ('CIMEDIC_PRECHECK_RUN_ID=' + run_id).encode('utf-8')",
  "checked = set()",
  "lst, cur_pids = list_uid_pids()",
  "if lst != 'ok':",
  "    print('UNVERIFIED:' + str(cur_pids))",
  "    sys.exit(2)",
  "first_err = None",
  "all_found = []",
  "all_found_pids = set()",
  "for _pass in range(64):",
  "    found = []",
  "    for pid in cur_pids:",
  "        if pid <= 1 or pid == self_pid or pid == os.getpid():",
  "            continue",
  "        kst, start_tok = query_kinfo(pid)",
  "        if kst == 'gone':",
  "            continue",
  "        if kst == 'zombie':",
  "            checked.add(pid)",
  "            continue",
  "        if kst == 'err':",
  "            if first_err is None:",
  "                first_err = str(start_tok)",
  "            checked.add(pid)",
  "            continue",
  "        est, envs = query_procargs2_env(pid)",
  "        if est == 'gone':",
  "            continue",
  "        if est == 'err':",
  "            if first_err is None:",
  "                first_err = str(envs)",
  "            checked.add(pid)",
  "            continue",
  "        if needle in envs:",
  "            tok = str(pid) + '@' + str(start_tok)",
  "            found.append(tok)",
  "            if pid not in all_found_pids:",
  "                all_found_pids.add(pid)",
  "                all_found.append(tok)",
  "        else:",
  "            checked.add(pid)",
  "    if first_err is not None:",
  "        if all_found:",
  "            print('UNVERIFIED:' + first_err + '|MATCHED:' + ','.join(all_found))",
  "        else:",
  "            print('UNVERIFIED:' + first_err)",
  "        sys.exit(2)",
  "    if found:",
  "        print('OK:' + ','.join(found))",
  "        sys.exit(0)",
  "    nlst, next_pids = list_uid_pids()",
  "    if nlst != 'ok':",
  "        print('UNVERIFIED:' + str(next_pids))",
  "        sys.exit(2)",
  "    delta = [p for p in next_pids if p > 1 and p != self_pid and p != os.getpid() and p not in checked]",
  "    if not delta:",
  "        print('OK:')",
  "        sys.exit(0)",
  "    cur_pids = delta",
  "print('UNVERIFIED:pid_handoff_unstable')",
  "sys.exit(2)",
].join("\n");

const DARWIN_SINGLE_PID_VERIFY_PY = [
  DARWIN_KINFO_AND_ENVP_HELPERS_PY,
  "pid = int(sys.argv[1])",
  "run_id = sys.argv[2]",
  "expected_start = sys.argv[3] if len(sys.argv) > 3 else ''",
  "needle = ('CIMEDIC_PRECHECK_RUN_ID=' + run_id).encode('utf-8')",
  "kst, start_tok = query_kinfo(pid)",
  "if kst in ('gone', 'zombie'):",
  "    print('GONE')",
  "    sys.exit(0)",
  "if kst == 'err':",
  "    print('UNVERIFIED:' + str(start_tok))",
  "    sys.exit(2)",
  "if expected_start and start_tok != expected_start:",
  "    print('MISMATCH:' + str(start_tok))",
  "    sys.exit(0)",
  "est, envs = query_procargs2_env(pid)",
  "if est == 'gone':",
  "    print('GONE')",
  "    sys.exit(0)",
  "if est == 'err':",
  "    print('UNVERIFIED:' + str(envs))",
  "    sys.exit(2)",
  "if needle in envs:",
  "    print('MATCH:' + str(start_tok))",
  "else:",
  "    print('MISMATCH:' + str(start_tok))",
].join("\n");

const DARWIN_START_TIME_PY = [
  DARWIN_KINFO_AND_ENVP_HELPERS_PY,
  "pid = int(sys.argv[1])",
  "kst, start_tok = query_kinfo(pid)",
  "if kst == 'alive':",
  "    print('ALIVE:' + str(start_tok))",
  "elif kst in ('gone', 'zombie'):",
  "    print('GONE')",
  "else:",
  "    print('ERR:' + str(start_tok))",
  "    sys.exit(2)",
].join("\n");

export const DARWIN_SEATBELT_CUSTODY_HELPERS_PY = [
  DARWIN_KINFO_AND_ENVP_HELPERS_PY,
  "_sb_fn = libc.sandbox_check",
  "_sb_is_arm64 = (os.uname().machine == 'arm64')",
  "if _sb_is_arm64:",
  "    _sb_fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_uint64, ctypes.c_uint64, ctypes.c_uint64, ctypes.c_uint64, ctypes.c_uint64, ctypes.c_char_p]",
  "else:",
  "    _sb_fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p]",
  "_sb_fn.restype = ctypes.c_int",
  "_SB_OP = b'mach-lookup'",
  "_SB_FLAGS = 2 | 0x40000000",
  "_SB_CTRL = b'com.cimedic.custody.__control__'",
  "_pidpath_fn = getattr(libc, 'proc_pidpath', None)",
  "if _pidpath_fn is not None:",
  "    _pidpath_fn.argtypes = [ctypes.c_int, ctypes.c_char_p, ctypes.c_uint32]",
  "    _pidpath_fn.restype = ctypes.c_int",
  "_OS_SANDBOX_PREFIXES = ('/System/', '/usr/libexec/', '/usr/sbin/', '/Library/Apple/', '/Applications/')",
  "def _sb_call(pid, tag_bytes):",
  "    if _sb_is_arm64:",
  "        return _sb_fn(pid, _SB_OP, _SB_FLAGS, 0, 0, 0, 0, 0, tag_bytes)",
  "    return _sb_fn(pid, _SB_OP, _SB_FLAGS, tag_bytes)",
  "def query_seatbelt_custody(pid, tag_bytes):",
  "    rc = _sb_call(pid, tag_bytes)",
  "    if rc < 0:",
  "        err = ctypes.get_errno()",
  "        kst, _ = query_kinfo(pid)",
  "        if kst in ('gone', 'zombie'):",
  "            return ('gone', None)",
  "        return ('err', 'sandbox_check_failed:' + str(pid) + ':' + str(err))",
  "    if rc == 0:",
  "        return ('no', None)",
  "    rc_ctrl = _sb_call(pid, _SB_CTRL)",
  "    if rc_ctrl < 0:",
  "        err = ctypes.get_errno()",
  "        kst, _ = query_kinfo(pid)",
  "        if kst in ('gone', 'zombie'):",
  "            return ('gone', None)",
  "        return ('err', 'sandbox_check_failed:' + str(pid) + ':' + str(err))",
  "    if rc_ctrl == 0:",
  "        return ('match', None)",
  "    if _pidpath_fn is not None:",
  "        _pbuf = ctypes.create_string_buffer(4096)",
  "        _plen = _pidpath_fn(pid, _pbuf, 4096)",
  "        if _plen > 0:",
  "            _ppath = _pbuf.raw[:_plen].decode('utf-8', 'replace')",
  "            if _ppath.startswith(_OS_SANDBOX_PREFIXES):",
  "                return ('no', None)",
  "    return ('ambiguous', 'unattributable_seatbelt_pid:' + str(pid))",
].join("\n");

/**
 * Production macOS Seatbelt positive-attribution self-check probe (R11-03 / R12-04 / A1 C4 / A2 #1):
 * - Reuses `DARWIN_SEATBELT_CUSTODY_HELPERS_PY` (exact 9-arg ARM64 variadic `sandbox_check` ABI,
 *   `_SB_FLAGS = 2 | 0x40000000`, control tag `com.cimedic.custody.__control__`) + `DARWIN_LIST_UID_PIDS_PY`.
 * - Places `subprocess.Popen` AND initial `query_kinfo(child.pid)` INSIDE `try: ... finally:`.
 * - Uses a non-raising `stop_requested = True` flag in SIGTERM/SIGINT handler (no async SystemExit mid-handoff)
 *   and masks SIGTERM/SIGINT (`SIG_IGN`) inside `finally:` so `killpg + child.wait()` always completes.
 */
export const DARWIN_SUPERVISED_SEATBELT_PROBE_PY = [
  "import json, select, signal, subprocess",
  DARWIN_SEATBELT_CUSTODY_HELPERS_PY,
  DARWIN_LIST_UID_PIDS_PY,
  "profile = sys.argv[1]",
  "node_bin = sys.argv[2]",
  "custody_tag = sys.argv[3].encode('utf-8')",
  "probe_env = json.loads(sys.argv[4])",
  "sandbox_exec_bin = sys.argv[5] if len(sys.argv) > 5 and sys.argv[5] else '/usr/bin/sandbox-exec'",
  "hold_js = sys.argv[6] if len(sys.argv) > 6 and sys.argv[6] else 'process.stdout.write(\"R\"); setTimeout(() => process.exit(0), 10000);'",
  "ready_timeout_s = float(sys.argv[7]) if len(sys.argv) > 7 and sys.argv[7] else 2.0",
  "child = None",
  "attributed = False",
  "reaped = False",
  "expected_start = None",
  "stop_requested = False",
  "def _on_term(_sig, _frame):",
  "    global stop_requested",
  "    stop_requested = True",
  "signal.signal(signal.SIGTERM, _on_term)",
  "signal.signal(signal.SIGINT, _on_term)",
  "try:",
  "    if not stop_requested:",
  "        child = subprocess.Popen([sandbox_exec_bin, '-p', profile, node_bin, '-e', hold_js], cwd='/', env=probe_env, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)",
  "    if child is not None and not stop_requested:",
  "        _kst_init, _st_init = query_kinfo(child.pid)",
  "        if _kst_init == 'alive':",
  "            expected_start = _st_init",
  "    if child is not None and not stop_requested:",
  "        ready = False",
  "        deadline = time.monotonic() + ready_timeout_s",
  "        while time.monotonic() < deadline and not stop_requested:",
  "            if child.poll() is not None:",
  "                break",
  "            rem = max(0.01, min(0.05, deadline - time.monotonic()))",
  "            try:",
  "                rlist, _, _ = select.select([child.stdout], [], [], rem)",
  "            except InterruptedError:",
  "                continue",
  "            if rlist:",
  "                b = os.read(child.stdout.fileno(), 1)",
  "                if b:",
  "                    ready = True",
  "                    break",
  "        if ready and (not stop_requested) and child.poll() is None:",
  "            if expected_start is None:",
  "                _kst2, _st2 = query_kinfo(child.pid)",
  "                if _kst2 == 'alive':",
  "                    expected_start = _st2",
  "            try:",
  "                pg = os.getpgid(child.pid)",
  "            except OSError:",
  "                pg = None",
  "            ulst, uids = list_uid_pids()",
  "            if expected_start is not None and pg == child.pid and ulst == 'ok' and child.pid in uids:",
  "                cst, _cerr = query_seatbelt_custody(child.pid, custody_tag)",
  "                self_tag = _sb_call(os.getpid(), custody_tag)",
  "                self_ctrl = _sb_call(os.getpid(), _SB_CTRL)",
  "                if cst == 'match' and self_tag == 0 and self_ctrl == 0:",
  "                    attributed = True",
  "finally:",
  "    try:",
  "        signal.signal(signal.SIGTERM, signal.SIG_IGN)",
  "        signal.signal(signal.SIGINT, signal.SIG_IGN)",
  "    except Exception:",
  "        pass",
  "    if child is None:",
  "        reaped = True",
  "    else:",
  "        if child.poll() is None:",
  "            try: os.killpg(child.pid, signal.SIGKILL)",
  "            except OSError: pass",
  "            try: child.kill()",
  "            except OSError: pass",
  "        try:",
  "            child.wait(timeout=3.0)",
  "            reaped = (child.poll() is not None)",
  "        except Exception:",
  "            try: os.killpg(child.pid, signal.SIGKILL)",
  "            except OSError: pass",
  "            try: child.kill()",
  "            except OSError: pass",
  "            try:",
  "                child.wait(timeout=2.0)",
  "                reaped = (child.poll() is not None)",
  "            except Exception:",
  "                reaped = False",
  "        try:",
  "            if child.stdout: child.stdout.close()",
  "        except Exception:",
  "            pass",
  "    try:",
  "        if _sb_call(os.getpid(), _SB_CTRL) == 0:",
  "            ulst2, uids2 = list_uid_pids()",
  "            if ulst2 == 'ok':",
  "                for _p in uids2:",
  "                    if _p <= 1 or _p == os.getpid():",
  "                        continue",
  "                    _cst2, _ = query_seatbelt_custody(_p, custody_tag)",
  "                    if _cst2 == 'match':",
  "                        try: os.kill(_p, signal.SIGKILL)",
  "                        except OSError: pass",
  "    except Exception:",
  "        pass",
  "_ok = attributed and reaped and (not stop_requested)",
  "print('OK' if _ok else 'FAIL')",
  "sys.exit(0 if _ok else 1)",
].join("\n");

/**
 * Kernel-enforced macOS Seatbelt MAC custody scanner (R8-02 / R9-03 / A1 C2 / A2 #3):
 * - Dynamically re-grows `proc_listpids(PROC_UID_ONLY=4, uid)` until well below buffer capacity
 *   (failing closed on 0-byte or persistently truncated buffers).
 * - Queries `libc.sandbox_check` (ARM64 5-uint64 variadic ABI vs x86_64 direct arg) for
 *   `(deny mach-lookup (global-name "com.cimedic.custody.<runId>"))` AND control tag
 *   `com.cimedic.custody.__control__`.
 * - NEVER folds unattributable PIDs (rc==1 && rc_ctrl==1 started at/after launcher, or when
 *   min_start_tok is absent) to empty: fails closed (`UNVERIFIED:unattributable_seatbelt_pid:<pid>`).
 * - Performs incremental post-scan PID-set stability checks to catch in-scan handoff races.
 * - Fails closed (`UNVERIFIED:...`, exit 2) on ANY kernel/probe error or persistent handoff churn.
 */
export const DARWIN_SEATBELT_CUSTODY_SCANNER_PY = [
  DARWIN_SEATBELT_CUSTODY_HELPERS_PY,
  DARWIN_LIST_UID_PIDS_PY,
  "run_id = sys.argv[1]",
  "self_pid = int(sys.argv[2])",
  "min_start_tok = sys.argv[3] if len(sys.argv) > 3 else ''",
  "min_start_pair = parse_start_tok(min_start_tok)",
  "tag_bytes = ('com.cimedic.custody.' + run_id).encode('utf-8')",
  "_ctrl_self = _sb_call(os.getpid(), _SB_CTRL)",
  "if _ctrl_self < 0:",
  "    print('UNVERIFIED:sandbox_check_unavailable:' + str(ctypes.get_errno()))",
  "    sys.exit(2)",
  "if _ctrl_self != 0:",
  "    print('UNVERIFIED:seatbelt_control_denied')",
  "    sys.exit(2)",
  "checked = set()",
  "lst, cur_pids = list_uid_pids()",
  "if lst != 'ok':",
  "    print('UNVERIFIED:' + str(cur_pids))",
  "    sys.exit(2)",
  "all_found = []",
  "all_found_pids = set()",
  "ambiguous = []",
  "for _pass in range(64):",
  "    for pid in cur_pids:",
  "        if pid <= 1 or pid == self_pid or pid == os.getpid():",
  "            continue",
  "        kst, start_tok = query_kinfo(pid)",
  "        if kst == 'gone':",
  "            continue",
  "        if kst == 'zombie':",
  "            checked.add(pid)",
  "            continue",
  "        if kst == 'err':",
  "            ambiguous.append(str(start_tok))",
  "            continue",
  "        if min_start_pair is not None:",
  "            sp = parse_start_tok(start_tok)",
  "            if sp is not None and sp < min_start_pair:",
  "                checked.add(pid)",
  "                continue",
  "        cst, cerr = query_seatbelt_custody(pid, tag_bytes)",
  "        if cst == 'gone':",
  "            continue",
  "        if cst == 'no':",
  "            checked.add(pid)",
  "            continue",
  "        if cst == 'err' or cst == 'ambiguous':",
  "            ambiguous.append(str(cerr))",
  "            continue",
  "        if cst == 'match':",
  "            if pid not in all_found_pids:",
  "                all_found_pids.add(pid)",
  "                all_found.append(str(pid) + '@' + str(start_tok))",
  "    if ambiguous:",
  "        if all_found:",
  "            print('UNVERIFIED:' + ambiguous[0] + '|MATCHED:' + ','.join(all_found))",
  "        else:",
  "            print('UNVERIFIED:' + ambiguous[0])",
  "        sys.exit(2)",
  "    if all_found:",
  "        print('OK:' + ','.join(all_found))",
  "        sys.exit(0)",
  "    nlst, next_pids = list_uid_pids()",
  "    if nlst != 'ok':",
  "        print('UNVERIFIED:' + str(next_pids))",
  "        sys.exit(2)",
  "    delta = [p for p in next_pids if p > 1 and p != self_pid and p != os.getpid() and p not in checked]",
  "    if not delta:",
  "        print('OK:')",
  "        sys.exit(0)",
  "    cur_pids = delta",
  "print('UNVERIFIED:pid_handoff_unstable')",
  "sys.exit(2)",
].join("\n");

const DARWIN_SINGLE_PID_CUSTODY_VERIFY_PY = [
  DARWIN_SEATBELT_CUSTODY_HELPERS_PY,
  "pid = int(sys.argv[1])",
  "run_id = sys.argv[2]",
  "expected_start = sys.argv[3] if len(sys.argv) > 3 else ''",
  "tag_bytes = ('com.cimedic.custody.' + run_id).encode('utf-8')",
  "kst, start_tok = query_kinfo(pid)",
  "if kst in ('gone', 'zombie'):",
  "    print('GONE')",
  "    sys.exit(0)",
  "if kst == 'err':",
  "    print('UNVERIFIED:' + str(start_tok))",
  "    sys.exit(2)",
  "if expected_start and start_tok != expected_start:",
  "    print('MISMATCH:' + str(start_tok))",
  "    sys.exit(0)",
  "cst, cerr = query_seatbelt_custody(pid, tag_bytes)",
  "if cst == 'gone':",
  "    print('GONE')",
  "    sys.exit(0)",
  "if cst == 'err' or cst == 'ambiguous':",
  "    print('UNVERIFIED:' + str(cerr))",
  "    sys.exit(2)",
  "if cst == 'match':",
  "    print('MATCH:' + str(start_tok))",
  "else:",
  "    print('MISMATCH:' + str(start_tok))",
].join("\n");

const DARWIN_PGID_OF_PID_PY = [
  DARWIN_KINFO_AND_ENVP_HELPERS_PY,
  "pid = int(sys.argv[1])",
  "mib = (ctypes.c_int * 4)(1, 14, 1, pid)",
  "kb = ctypes.create_string_buffer(648)",
  "ks = ctypes.c_size_t(648)",
  "rc = libc.sysctl(mib, 4, kb, ctypes.byref(ks), None, 0)",
  "if rc != 0 or ks.value < 568:",
  "    print('GONE')",
  "    sys.exit(0)",
  "p_flag = struct.unpack_from('<i', kb.raw, 32)[0]",
  "p_stat = kb.raw[36]",
  "if p_stat == 5 or (p_flag & P_WEXIT) != 0:",
  "    print('GONE')",
  "    sys.exit(0)",
  "e_pgid = struct.unpack_from('<i', kb.raw, 564)[0]",
  "print('PGID:' + str(e_pgid))",
].join("\n");

const DARWIN_PGID_MEMBERS_PY = [
  DARWIN_KINFO_AND_ENVP_HELPERS_PY,
  "pgid = int(sys.argv[1])",
  "run_id = sys.argv[2]",
  "needle = ('CIMEDIC_PRECHECK_RUN_ID=' + run_id).encode('utf-8')",
  "PROC_PGRP_ONLY = 2",
  "nbytes = libc.proc_listpids(PROC_PGRP_ONLY, pgid, None, 0)",
  "if nbytes < 0:",
  "    print('UNVERIFIED:pgrp_listpids_size')",
  "    sys.exit(2)",
  "if nbytes == 0:",
  "    print('EMPTY')",
  "    sys.exit(0)",
  "count = (nbytes // 4) + 32",
  "bufp = (ctypes.c_int * count)()",
  "got = libc.proc_listpids(PROC_PGRP_ONLY, pgid, bufp, count * 4)",
  "if got < 0:",
  "    print('UNVERIFIED:pgrp_listpids_fill')",
  "    sys.exit(2)",
  "members = []",
  "for i in range(got // 4):",
  "    pid = bufp[i]",
  "    if pid <= 1:",
  "        continue",
  "    kst, start_tok = query_kinfo(pid)",
  "    if kst == 'gone':",
  "        continue",
  "    if kst == 'err':",
  "        print('UNVERIFIED:' + str(start_tok))",
  "        sys.exit(2)",
  "    mib_k = (ctypes.c_int * 4)(1, 14, 1, pid)",
  "    kb = ctypes.create_string_buffer(648)",
  "    ks = ctypes.c_size_t(648)",
  "    if libc.sysctl(mib_k, 4, kb, ctypes.byref(ks), None, 0) != 0 or ks.value < 568:",
  "        continue",
  "    e_pgid = struct.unpack_from('<i', kb.raw, 564)[0]",
  "    if e_pgid != pgid:",
  "        continue",
  "    est, envs = query_procargs2_env(pid)",
  "    if est == 'gone':",
  "        continue",
  "    if est == 'err':",
  "        print('UNVERIFIED:' + str(envs))",
  "        sys.exit(2)",
  "    tagged = '1' if (needle in envs) else '0'",
  "    members.append(str(pid) + '@' + str(start_tok) + '@' + str(e_pgid) + '@' + tagged)",
  "if len(members) == 0:",
  "    print('EMPTY')",
  "else:",
  "    print('MEMBERS:' + ','.join(members))",
].join("\n");

export const TRUSTED_DARWIN_PYTHON = "/usr/bin/python3";
export const MINIMAL_SCANNER_ENV: Readonly<Record<string, string>> = Object.freeze({
  PATH: "/usr/bin:/bin",
  LANG: "C",
  LC_ALL: "C",
});

function isTrustedExecutableFile(absPath: string): boolean {
  if (!absPath.startsWith("/")) return false;
  try {
    const st = statSync(absPath);
    return st.isFile() && (st.mode & 0o111) !== 0;
  } catch {
    return false;
  }
}

function defaultExecCommand(
  cmd: string,
  args: readonly string[],
  spawnOpts?: ScannerExecOptions,
): { readonly status: number | null; readonly stdout: string; readonly error?: Error } {
  const res = spawnSync(cmd, [...args], {
    cwd: spawnOpts?.cwd ?? "/",
    env: spawnOpts?.env ?? MINIMAL_SCANNER_ENV,
    encoding: "utf8",
    timeout: 8_000,
  });
  return {
    status: res.status,
    stdout: typeof res.stdout === "string" ? res.stdout : "",
    ...(res.error ? { error: res.error } : {}),
  };
}

function execPinnedDarwinPython(
  script: string,
  scriptArgs: readonly string[],
  opts: DescendantScanOptions,
):
  | { readonly available: false }
  | { readonly available: true; readonly result: { readonly status: number | null; readonly stdout: string; readonly error?: Error } } {
  const pyBin = opts.darwinPythonPath ?? TRUSTED_DARWIN_PYTHON;
  if (!opts.execCommand && !isTrustedExecutableFile(pyBin)) {
    return { available: false };
  }
  const execCmd = opts.execCommand ?? defaultExecCommand;
  const result = execCmd(pyBin, ["-I", "-S", "-c", script, ...scriptArgs], {
    cwd: "/",
    env: MINIMAL_SCANNER_ENV,
  });
  return { available: true, result };
}

function parseLinuxProcStat(
  raw: string,
): { readonly state: string; readonly pgrp: number; readonly startTime: string } | null {
  const closeParen = raw.lastIndexOf(")");
  if (closeParen < 0) return null;
  const fields = raw.slice(closeParen + 1).trim().split(/\s+/);
  // fields[0] is field 3 (state); fields[2] is field 5 (pgrp); fields[19] is field 22 (starttime in clock ticks).
  const state = fields[0];
  const pgrp = Number(fields[2]);
  const startTime = fields[19];
  if (!state || !startTime || !Number.isInteger(pgrp)) return null;
  return { state, pgrp, startTime };
}

function compareStartTimeTokens(a: string, b: string): number {
  const partsA = a.split(".").map((n) => Number(n));
  const partsB = b.split(".").map((n) => Number(n));
  const secA = partsA[0] ?? NaN;
  const secB = partsB[0] ?? NaN;
  if (!Number.isFinite(secA) || !Number.isFinite(secB)) return 0;
  if (secA !== secB) return secA < secB ? -1 : 1;
  const subA = partsA[1] ?? 0;
  const subB = partsB[1] ?? 0;
  if (subA !== subB) return subA < subB ? -1 : 1;
  return 0;
}

function isRealOsPidMissingEsrch(pid: number, osName: string, opts: DescendantScanOptions): boolean {
  if (opts.execCommand || opts.procRoot || opts.darwinPythonPath || osName !== platform()) {
    return false;
  }
  try {
    procKill(pid, 0);
    return false;
  } catch (err) {
    return errorCodeOf(err) === "ESRCH";
  }
}

export function defaultGetProcessPgid(pid: number, opts: DescendantScanOptions = {}): number | null {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  const osName = opts.osPlatform ?? platform();
  if (isRealOsPidMissingEsrch(pid, osName, opts)) return null;
  if (osName === "linux") {
    const procRoot = opts.procRoot ?? "/proc";
    try {
      const statRaw = readFileSync(join(procRoot, String(pid), "stat"), "utf8");
      const parsed = parseLinuxProcStat(statRaw);
      if (!parsed || parsed.state === "Z") return null;
      return parsed.pgrp;
    } catch {
      return null;
    }
  }
  if (osName === "darwin") {
    const pyCall = execPinnedDarwinPython(DARWIN_PGID_OF_PID_PY, [String(pid)], opts);
    if (!pyCall.available) return null;
    const line = pyCall.result.stdout.trim();
    if (pyCall.result.status === 0 && line.startsWith("PGID:")) {
      const pg = Number(line.slice("PGID:".length));
      return Number.isInteger(pg) && pg > 0 ? pg : null;
    }
    return null;
  }
  return null;
}

/**
 * Enumerates current live non-zombie members of kernel process group `pgid` and inspects each
 * member's `envp[]` for `CIMEDIC_PRECHECK_RUN_ID=<runId>` (R6-01 / A1-C3 / A2-2).
 */
export function defaultInspectProcessGroup(
  pgid: number,
  runId: string,
  opts: DescendantScanOptions = {},
): ProcessGroupInspectResult {
  if (!Number.isInteger(pgid) || pgid <= 1) {
    return { status: "empty" };
  }
  const osName = opts.osPlatform ?? platform();
  const envNeedle = `CIMEDIC_PRECHECK_RUN_ID=${runId}`;

  if (osName === "linux") {
    const procRoot = opts.procRoot ?? "/proc";
    let entries: string[];
    try {
      entries = readdirSync(procRoot);
    } catch (err) {
      return { status: "unverified", reason: `pgrp_proc_readdir_failed:${errorCodeOf(err)}` };
    }
    const members: ProcessGroupMember[] = [];
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      if (!Number.isInteger(pid) || pid <= 1) continue;
      let parsed: { readonly state: string; readonly pgrp: number; readonly startTime: string } | null = null;
      try {
        parsed = parseLinuxProcStat(readFileSync(join(procRoot, name, "stat"), "utf8"));
      } catch (err) {
        const code = errorCodeOf(err);
        if (code === "ENOENT" || code === "ESRCH") continue;
        return { status: "unverified", reason: `pgrp_stat_failed:${pid}:${code}` };
      }
      if (!parsed || parsed.state === "Z" || parsed.pgrp !== pgid) continue;
      try {
        const envBytes = readFileSync(join(procRoot, name, "environ"), "utf8");
        members.push({
          pid,
          startTime: parsed.startTime,
          pgid: parsed.pgrp,
          tagged: envBytes.split("\0").includes(envNeedle),
        });
      } catch (err) {
        const code = errorCodeOf(err);
        if (code === "ENOENT" || code === "ESRCH") continue;
        return { status: "unverified", reason: `pgrp_environ_unreadable:${pid}:${code}` };
      }
    }
    return members.length === 0 ? { status: "empty" } : { status: "members", members };
  }

  if (osName === "darwin") {
    const pyCall = execPinnedDarwinPython(DARWIN_PGID_MEMBERS_PY, [String(pgid), runId], opts);
    if (!pyCall.available) {
      return { status: "unverified", reason: "darwin_scanner_unavailable" };
    }
    const out = pyCall.result.stdout.trim();
    if (pyCall.result.status === 0) {
      if (out === "EMPTY") return { status: "empty" };
      if (out.startsWith("MEMBERS:")) {
        const raw = out.slice("MEMBERS:".length);
        const members: ProcessGroupMember[] = [];
        for (const item of raw.split(",")) {
          const parts = item.trim().split("@");
          if (parts.length !== 4) continue;
          const pid = Number(parts[0]);
          const startTime = parts[1] || null;
          const memberPgid = Number(parts[2]);
          const tagged = parts[3] === "1";
          if (Number.isInteger(pid) && pid > 1 && Number.isInteger(memberPgid)) {
            members.push({ pid, startTime, pgid: memberPgid, tagged });
          }
        }
        return members.length === 0 ? { status: "empty" } : { status: "members", members };
      }
    }
    if (out.startsWith("UNVERIFIED:")) {
      return { status: "unverified", reason: out };
    }
    return {
      status: "unverified",
      reason: `darwin_pgrp_inspect_failed:${pyCall.result.error ? errorCodeOf(pyCall.result.error) : String(pyCall.result.status)}`,
    };
  }

  return { status: "unverified", reason: `unsupported_platform_pgrp_inspect:${osName}` };
}

/**
 * Reads an OS-level process creation token (`tv_sec.tv_usec` on darwin, `/proc/<pid>/stat` field 22 on linux)
 * for PID-reuse detection across restarts and pre-signal verification (R5-01 / R5-02).
 */
export function defaultGetProcessStartTime(pid: number, opts: DescendantScanOptions = {}): string | null {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  const osName = opts.osPlatform ?? platform();
  if (isRealOsPidMissingEsrch(pid, osName, opts)) return null;
  if (osName === "linux") {
    const procRoot = opts.procRoot ?? "/proc";
    try {
      const statRaw = readFileSync(join(procRoot, String(pid), "stat"), "utf8");
      const parsed = parseLinuxProcStat(statRaw);
      if (!parsed || parsed.state === "Z") return null;
      return parsed.startTime;
    } catch {
      return null;
    }
  }
  if (osName === "darwin") {
    const pyCall = execPinnedDarwinPython(DARWIN_START_TIME_PY, [String(pid)], opts);
    if (!pyCall.available) return null;
    const res = pyCall.result;
    const line = res.stdout.trim();
    if (res.status === 0 && line.startsWith("ALIVE:")) {
      return line.slice("ALIVE:".length) || null;
    }
    return null;
  }
  return null;
}

/**
 * Verifies a single candidate PID's ownership (`envp[]` exact match for `CIMEDIC_PRECHECK_RUN_ID=<runId>`
 * plus optional OS start-time token match) immediately before sending `SIGKILL` (R5-01 / A1 C1 / A2 #1).
 */
export function defaultVerifyDescendantIdentity(
  pid: number,
  runId: string,
  expectedStartTime?: string | null,
  opts: DescendantScanOptions = {},
): DescendantIdentityStatus {
  if (!Number.isInteger(pid) || pid <= 1) return "gone";
  const osName = opts.osPlatform ?? platform();
  if (isRealOsPidMissingEsrch(pid, osName, opts)) return "gone";
  const envNeedle = `CIMEDIC_PRECHECK_RUN_ID=${runId}`;

  if (osName === "linux") {
    const procRoot = opts.procRoot ?? "/proc";
    const pidDir = join(procRoot, String(pid));
    try {
      const statRaw = readFileSync(join(pidDir, "stat"), "utf8");
      const parsed = parseLinuxProcStat(statRaw);
      if (parsed) {
        if (parsed.state === "Z") return "gone";
        if (expectedStartTime && parsed.startTime !== expectedStartTime) {
          return "mismatch";
        }
      }
    } catch (err) {
      const code = errorCodeOf(err);
      if (code === "ENOENT" || code === "ESRCH") return "gone";
      // If /proc/<pid>/stat doesn't exist in a synthetic test procRoot, fall through to environ check unless EACCES/EPERM.
      if (code === "EACCES" || code === "EPERM") return "unverified";
    }
    try {
      const envBytes = readFileSync(join(pidDir, "environ"), "utf8");
      return envBytes.split("\0").includes(envNeedle) ? "match" : "mismatch";
    } catch (err) {
      const code = errorCodeOf(err);
      if (code === "ENOENT" || code === "ESRCH") return "gone";
      return "unverified";
    }
  }

  if (osName === "darwin") {
    const pyArgs = [String(pid), runId];
    if (expectedStartTime) {
      pyArgs.push(expectedStartTime);
    }
    const pyCall = execPinnedDarwinPython(DARWIN_SINGLE_PID_VERIFY_PY, pyArgs, opts);
    if (!pyCall.available) return "unverified";
    const res = pyCall.result;
    const out = res.stdout.trim();
    if (res.status === 0) {
      if (out === "GONE") return "gone";
      if (out.startsWith("MATCH:")) return "match";
      if (out.startsWith("MISMATCH:")) return "mismatch";
    }
    return "unverified";
  }

  return "unverified";
}

function normalizeScanResult(raw: DescendantScanResult | number[]): DescendantScanResult {
  if (Array.isArray(raw)) {
    return raw.length === 0 ? { status: "confirmed_empty" } : { status: "alive_found", pids: raw };
  }
  return raw;
}

function normalizeIdentityResult(raw: DescendantIdentityStatus | boolean): DescendantIdentityStatus {
  if (typeof raw === "boolean") {
    return raw ? "match" : "mismatch";
  }
  return raw;
}

/**
 * Tri-state scanner for same-UID processes carrying `CIMEDIC_PRECHECK_RUN_ID=<runId>` in their
 * kernel environment block (R4 A1-#2 / A2-#2; hardened in R5-01 / A1 C1 / A2 #1).
 * - NEVER uses ambiguous `ps -o command=` (which merges argv and envp).
 * - NEVER folds per-PID permission/sysctl errors or unavailable probes into an empty list (returns "unverified").
 * - NEVER signals processes based on argv/command-line string matches alone (envp-verified only).
 */
export function defaultScanRunIdDescendants(
  runId: string,
  opts: DescendantScanOptions = {},
): DescendantScanResult {
  const selfPid = (process as unknown as { pid: number }).pid;
  const uid = procGetUid ? procGetUid() : undefined;
  const envNeedle = `CIMEDIC_PRECHECK_RUN_ID=${runId}`;
  const osName = opts.osPlatform ?? platform();
  const found = new Set<number>();
  const pidStartTimes: Record<number, string> = {};

  if (osName === "linux") {
    const procRoot = opts.procRoot ?? "/proc";
    let entries: string[];
    try {
      entries = readdirSync(procRoot);
    } catch (err) {
      return { status: "unverified", reason: `proc_readdir_failed:${errorCodeOf(err)}` };
    }
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      if (pid === selfPid || !Number.isInteger(pid) || pid <= 1) continue;
      let st: { uid?: number };
      try {
        st = statSync(join(procRoot, name)) as unknown as { uid?: number };
      } catch (err) {
        const code = errorCodeOf(err);
        if (code === "ENOENT" || code === "ESRCH") continue;
        return { status: "unverified", reason: `proc_stat_failed:${pid}:${code}` };
      }
      if (uid !== undefined && typeof st.uid === "number" && st.uid !== uid) {
        continue;
      }
      let startToken: string | undefined;
      try {
        const statRaw = readFileSync(join(procRoot, name, "stat"), "utf8");
        const parsed = parseLinuxProcStat(statRaw);
        if (parsed?.state === "Z") continue;
        if (parsed?.startTime) startToken = parsed.startTime;
      } catch (err) {
        const code = errorCodeOf(err);
        if (code === "EACCES" || code === "EPERM") {
          return { status: "unverified", reason: `proc_stat_unreadable:${pid}:${code}` };
        }
        // Synthetic /proc fixtures in unit tests may omit `stat`; proceed to `environ`.
      }
      try {
        const envBytes = readFileSync(join(procRoot, name, "environ"), "utf8");
        if (envBytes.split("\0").includes(envNeedle)) {
          found.add(pid);
          if (startToken) pidStartTimes[pid] = startToken;
        }
      } catch (err) {
        const code = errorCodeOf(err);
        if (code === "ENOENT" || code === "ESRCH") continue;
        // Same-UID process environ unreadable (e.g. EACCES/EPERM): NEVER collapse to empty!
        return { status: "unverified", reason: `proc_environ_unreadable:${pid}:${code}` };
      }
    }
    return found.size > 0
      ? { status: "alive_found", pids: [...found], ...(Object.keys(pidStartTimes).length > 0 ? { pidStartTimes } : {}) }
      : { status: "confirmed_empty" };
  }

  if (osName === "darwin") {
    // Primary XNU envp-only scanner (R5-01, pinned in R6-02): invokes `/usr/bin/python3 -I -S`
    // directly with `cwd: "/"` and minimal env (NEVER inherits caller PATH/PYTHONPATH/secrets).
    const pyCall = execPinnedDarwinPython(DARWIN_PROCARGS2_SCANNER_PY, [runId, String(selfPid)], opts);
    if (!pyCall.available) {
      return { status: "unverified", reason: "darwin_scanner_unavailable" };
    }
    const pyRes = pyCall.result;
    const trimmed = pyRes.stdout.trim();
    if (pyRes.status === 0 && trimmed.startsWith("OK:")) {
      const rawList = trimmed.slice(3);
      if (rawList.length > 0) {
        for (const token of rawList.split(",")) {
          const entry = token.trim();
          if (entry.length === 0) continue;
          const atIdx = entry.indexOf("@");
          const pidStr = atIdx >= 0 ? entry.slice(0, atIdx) : entry;
          const startStr = atIdx >= 0 ? entry.slice(atIdx + 1) : "";
          const pid = Number(pidStr);
          if (Number.isInteger(pid) && pid > 1 && pid !== selfPid) {
            found.add(pid);
            if (startStr.length > 0) {
              pidStartTimes[pid] = startStr;
            }
          }
        }
      }
      return found.size > 0
        ? { status: "alive_found", pids: [...found], ...(Object.keys(pidStartTimes).length > 0 ? { pidStartTimes } : {}) }
        : { status: "confirmed_empty" };
    }
    if (pyRes.error && errorCodeOf(pyRes.error) === "ENOENT") {
      return { status: "unverified", reason: "darwin_scanner_unavailable" };
    }
    if (trimmed.startsWith("UNVERIFIED:")) {
      const matchedMarker = "|MATCHED:";
      const markerIdx = trimmed.indexOf(matchedMarker);
      const reason = markerIdx >= 0 ? trimmed.slice(0, markerIdx) : trimmed;
      if (markerIdx >= 0) {
        const rawList = trimmed.slice(markerIdx + matchedMarker.length);
        for (const token of rawList.split(",")) {
          const entry = token.trim();
          if (entry.length === 0) continue;
          const atIdx = entry.indexOf("@");
          const pidStr = atIdx >= 0 ? entry.slice(0, atIdx) : entry;
          const startStr = atIdx >= 0 ? entry.slice(atIdx + 1) : "";
          const pid = Number(pidStr);
          if (Number.isInteger(pid) && pid > 1 && pid !== selfPid) {
            found.add(pid);
            if (startStr.length > 0) {
              pidStartTimes[pid] = startStr;
            }
          }
        }
      }
      return {
        status: "unverified",
        reason,
        ...(found.size > 0 ? { matchedPids: [...found] } : {}),
        ...(Object.keys(pidStartTimes).length > 0 ? { matchedPidStartTimes: pidStartTimes } : {}),
      };
    }
    const reason = `darwin_scan_failed:sysctl=${pyRes.error ? errorCodeOf(pyRes.error) : String(pyRes.status)}`;
    return { status: "unverified", reason };
  }

  // Unsupported OS without envp-only kernel inspection: fail closed (NEVER match ambiguous ps command=).
  return {
    status: "unverified",
    reason: `unsupported_platform_env_scan:${osName}`,
  };
}

/**
 * Kernel-enforced macOS Seatbelt MAC custody scan (R8-02 / A1 C2 / A2 #1):
 * Queries `libc.sandbox_check` across all live same-UID non-zombie PIDs for
 * `(deny mach-lookup (global-name "com.cimedic.custody.<runId>"))` AND control allow check.
 * Fails closed (`unverified`) on any probe failure or unsupported platform.
 */
export function defaultScanSeatbeltCustodyDescendants(
  runId: string,
  opts: DescendantScanOptions = {},
): DescendantScanResult {
  if (!isSafePrecheckRunId(runId)) {
    return { status: "unverified", reason: `invalid_custody_run_id:${String(runId)}` };
  }
  const osName = opts.osPlatform ?? platform();
  if (osName !== "darwin") {
    return { status: "unverified", reason: `seatbelt_custody_unsupported_platform:${osName}` };
  }
  const selfPid = (process as unknown as { pid: number }).pid;
  const pyArgs =
    typeof opts.minStartTime === "string" && opts.minStartTime.length > 0
      ? [runId, String(selfPid), opts.minStartTime]
      : [runId, String(selfPid)];
  const pyCall = execPinnedDarwinPython(DARWIN_SEATBELT_CUSTODY_SCANNER_PY, pyArgs, opts);
  if (!pyCall.available) {
    return { status: "unverified", reason: "darwin_custody_scanner_unavailable" };
  }
  const pyRes = pyCall.result;
  const trimmed = pyRes.stdout.trim();
  if (pyRes.status === 0 && trimmed.startsWith("OK:")) {
    const found = new Set<number>();
    const pidStartTimes: Record<number, string> = {};
    const rawList = trimmed.slice(3);
    if (rawList.length > 0) {
      for (const token of rawList.split(",")) {
        const entry = token.trim();
        if (entry.length === 0) continue;
        const atIdx = entry.indexOf("@");
        const pidStr = atIdx >= 0 ? entry.slice(0, atIdx) : entry;
        const startStr = atIdx >= 0 ? entry.slice(atIdx + 1) : "";
        const pid = Number(pidStr);
        if (Number.isInteger(pid) && pid > 1 && pid !== selfPid) {
          found.add(pid);
          if (startStr.length > 0) {
            pidStartTimes[pid] = startStr;
          }
        }
      }
    }
    return found.size > 0
      ? { status: "alive_found", pids: [...found], ...(Object.keys(pidStartTimes).length > 0 ? { pidStartTimes } : {}) }
      : { status: "confirmed_empty" };
  }
  if (pyRes.error && errorCodeOf(pyRes.error) === "ENOENT") {
    return { status: "unverified", reason: "darwin_custody_scanner_unavailable" };
  }
  if (trimmed.startsWith("UNVERIFIED:")) {
    const markerIdx = trimmed.indexOf("|MATCHED:");
    if (markerIdx >= 0) {
      const reason = trimmed.slice(0, markerIdx);
      const rawMatched = trimmed.slice(markerIdx + "|MATCHED:".length);
      const matchedFound = new Set<number>();
      const matchedPidStartTimes: Record<number, string> = {};
      if (rawMatched.length > 0) {
        for (const token of rawMatched.split(",")) {
          const entry = token.trim();
          if (entry.length === 0) continue;
          const atIdx = entry.indexOf("@");
          const pidStr = atIdx >= 0 ? entry.slice(0, atIdx) : entry;
          const startStr = atIdx >= 0 ? entry.slice(atIdx + 1) : "";
          const pid = Number(pidStr);
          if (Number.isInteger(pid) && pid > 1 && pid !== selfPid) {
            matchedFound.add(pid);
            if (startStr.length > 0) {
              matchedPidStartTimes[pid] = startStr;
            }
          }
        }
      }
      return {
        status: "unverified",
        reason,
        ...(matchedFound.size > 0 ? { matchedPids: [...matchedFound] } : {}),
        ...(Object.keys(matchedPidStartTimes).length > 0 ? { matchedPidStartTimes } : {}),
      };
    }
    return { status: "unverified", reason: trimmed };
  }
  const reason = `darwin_custody_scan_failed:${pyRes.error ? errorCodeOf(pyRes.error) : String(pyRes.status)}`;
  return { status: "unverified", reason };
}

/**
 * Re-verifies a single PID's start_time + macOS Seatbelt MAC custody label immediately before SIGKILL (R8-02 / A1 C2).
 * Prevents signaling a reused unrelated PID while guaranteeing fail-closed `"unverified"` on probe errors.
 */
export function defaultVerifySeatbeltCustody(
  pid: number,
  runId: string,
  expectedStartTime: string | null = null,
  opts: DescendantScanOptions = {},
): DescendantIdentityStatus {
  if (!Number.isInteger(pid) || pid <= 1) return "gone";
  if (!isSafePrecheckRunId(runId)) return "unverified";
  const osName = opts.osPlatform ?? platform();
  if (osName !== "darwin") return "unverified";
  const pyCall = execPinnedDarwinPython(
    DARWIN_SINGLE_PID_CUSTODY_VERIFY_PY,
    [String(pid), runId, expectedStartTime ?? ""],
    opts,
  );
  if (!pyCall.available) return "unverified";
  const res = pyCall.result;
  const line = res.stdout.trim();
  if (res.status === 0) {
    if (line === "GONE") return "gone";
    if (line.startsWith("MATCH:")) return "match";
    if (line.startsWith("MISMATCH:")) return "mismatch";
  }
  return "unverified";
}

/**
 * Anchors state writes to `dataDir` and verifies EVERY ancestor directory component from `/` down
 * to `dataDir` (via `assertNoUntrustedSymlinkInAncestors`) plus `cli/`, `active-precheck/`,
 * `pending-cleanup/`, and `precheck-snapshots/` via `lstatSync` (non-symlink, directory,
 * non-world-writable, same-UID when available) + canonical realpath prefix check (R4 A2-#5, R6-01 A1-C2/A2-3).
 */
export function ensureAnchoredSafeStateDir(dataDir: string, segments: readonly string[]): string {
  const absRoot = resolve(dataDir);
  assertNoUntrustedSymlinkInAncestors(absRoot);
  const currentUid = procGetUid ? procGetUid() : undefined;

  const verifyDirNode = (dirPath: string): void => {
    const st = lstatSync(dirPath) as unknown as {
      isSymbolicLink(): boolean;
      isDirectory(): boolean;
      mode: number;
      uid?: number;
    };
    if (st.isSymbolicLink()) {
      throw new Error(`state directory ancestor is a symlink: ${dirPath}`);
    }
    if (!st.isDirectory()) {
      throw new Error(`state directory ancestor is not a directory: ${dirPath}`);
    }
    if ((st.mode & 0o002) !== 0) {
      throw new Error(`state directory ancestor is world-writable: ${dirPath}`);
    }
    if (currentUid !== undefined && typeof st.uid === "number" && st.uid !== currentUid) {
      throw new Error(`state directory ancestor uid mismatch: ${dirPath}`);
    }
  };

  try {
    verifyDirNode(absRoot);
  } catch (err) {
    if (errorCodeOf(err) !== "ENOENT") {
      throw err;
    }
    mkdirSync(absRoot, { recursive: true, mode: 0o700 });
    verifyDirNode(absRoot);
  }

  const canonicalRoot = realpathSync(absRoot);
  let cur = absRoot;
  for (let i = 0; i < segments.length; i += 1) {
    cur = join(cur, segments[i]!);
    try {
      verifyDirNode(cur);
    } catch (err) {
      if (errorCodeOf(err) !== "ENOENT") {
        throw err;
      }
      mkdirSync(cur, { mode: 0o700 });
      verifyDirNode(cur);
    }
    const expectedCanonical = join(canonicalRoot, ...segments.slice(0, i + 1));
    if (realpathSync(cur) !== expectedCanonical) {
      throw new Error(`state directory resolved outside anchored dataDir: ${cur}`);
    }
  }
  return cur;
}

const SAFE_PRECHECK_RUN_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export function isSafePrecheckRunId(runId: unknown): runId is string {
  return typeof runId === "string" && SAFE_PRECHECK_RUN_ID_RE.test(runId);
}

const FLOCK_EX_NB_PY = [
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

const FLOCK_SH_NB_PY = [
  "import errno, fcntl, sys",
  "try:",
  "    fcntl.flock(3, fcntl.LOCK_SH | fcntl.LOCK_NB)",
  "    print('LOCKED')",
  "    sys.exit(0)",
  "except OSError as e:",
  "    if e.errno in (errno.EAGAIN, errno.EWOULDBLOCK):",
  "        print('BUSY')",
  "        sys.exit(11)",
  "    print('ERR:' + str(e.errno))",
  "    sys.exit(2)",
].join("\n");

function tryFlockNonBlocking(
  fd: number,
  mode: "exclusive" | "shared",
): "locked" | "busy" | { readonly error: string } {
  const osName = platform();
  if (osName === "darwin" || isTrustedExecutableFile(TRUSTED_DARWIN_PYTHON)) {
    if (!isTrustedExecutableFile(TRUSTED_DARWIN_PYTHON)) {
      return { error: "flock_helper_unavailable" };
    }
    const script = mode === "shared" ? FLOCK_SH_NB_PY : FLOCK_EX_NB_PY;
    const res = spawnSync(TRUSTED_DARWIN_PYTHON, ["-I", "-S", "-c", script], {
      cwd: "/",
      env: MINIMAL_SCANNER_ENV,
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
  if (osName === "linux" && isTrustedExecutableFile("/usr/bin/flock")) {
    const args = mode === "shared" ? ["-n", "-s", "3"] : ["-n", "3"];
    const res = spawnSync("/usr/bin/flock", args, {
      cwd: "/",
      env: MINIMAL_SCANNER_ENV,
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

function tryFlockExclusiveNonBlocking(fd: number): "locked" | "busy" | { readonly error: string } {
  return tryFlockNonBlocking(fd, "exclusive");
}

function statDevInoOf(st: unknown): { readonly dev: number; readonly ino: number } | null {
  if (!st || typeof st !== "object") return null;
  const rec = st as { dev?: unknown; ino?: unknown };
  if (typeof rec.dev === "number" && typeof rec.ino === "number") {
    return { dev: rec.dev, ino: rec.ino };
  }
  return null;
}

function unlinkVerifiedDevIno(filePath: string, expected: { readonly dev: number; readonly ino: number } | null): void {
  if (!expected) return;
  try {
    const curSt = lstatSync(filePath) as unknown as {
      isSymbolicLink(): boolean;
      isFile(): boolean;
      dev?: unknown;
      ino?: unknown;
    };
    if (curSt.isSymbolicLink() || !curSt.isFile()) return;
    if (curSt.dev !== expected.dev || curSt.ino !== expected.ino) return;
    unlinkSync(filePath);
  } catch {
    // Already removed or replaced; never unlink mismatched target.
  }
}

interface SupervisorLeaseHandle {
  readonly fd: number;
  readonly lockPath: string;
  release(unlinkLock: boolean): void;
}

function acquireSupervisorLease(dataDir: string, runId: string): SupervisorLeaseHandle {
  if (!isSafePrecheckRunId(runId)) {
    throw new Error(`invalid precheck run_id: ${String(runId)}`);
  }
  const dir = ensureAnchoredSafeStateDir(dataDir, ["cli", "active-precheck"]);
  const lockPath = join(dir, `${runId}.lock`);
  if (dirname(lockPath) !== dir) {
    throw new Error(`lease lock path escaped anchored directory: ${lockPath}`);
  }
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(lockPath, flags, 0o600);
  const fstat = fstatSync(fd) as unknown as { isFile(): boolean; dev?: number; ino?: number };
  const devIno = statDevInoOf(fstat);
  const lockRes = tryFlockExclusiveNonBlocking(fd);
  if (!fstat.isFile() || lockRes !== "locked") {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
    unlinkVerifiedDevIno(lockPath, devIno);
    throw new Error(
      `failed to acquire supervisor flock lease for ${runId}: ${typeof lockRes === "string" ? lockRes : lockRes.error}`,
    );
  }
  let closed = false;
  return {
    fd,
    lockPath,
    release(unlinkLock: boolean): void {
      if (closed) return;
      closed = true;
      if (unlinkLock) {
        // Unlink ONLY while still holding verified (dev, ino) flock(LOCK_EX) (R7-01 / A1 C1 / A2 #1).
        unlinkVerifiedDevIno(lockPath, devIno);
      }
      try {
        closeSync(fd);
      } catch {
        // Already closed.
      }
    },
  };
}

interface RunScopeCreation {
  readonly scopeDir: string;
  readonly scopeFilename: string;
  readonly scopePath: string;
  readonly childFd: number;
}

/**
 * Creates a private 0-byte `<runId>.scope` file and acquires shared `flock(LOCK_SH | LOCK_NB)` on a
 * read-only descriptor intended to be inherited as FD 0 by the precheck child tree (R7-01 / A1 C2).
 */
function createRunScopeLockFile(scopeDir: string, runId: string): RunScopeCreation {
  if (!isSafePrecheckRunId(runId)) {
    throw new Error(`invalid precheck run_id for scope lock: ${String(runId)}`);
  }
  const canonicalDir = realpathSync(scopeDir);
  const scopeFilename = `${runId}.scope`;
  const scopePath = join(canonicalDir, scopeFilename);
  if (dirname(scopePath) !== canonicalDir) {
    throw new Error(`scope lock path escaped anchored directory: ${scopePath}`);
  }
  const createFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const createFd = openSync(scopePath, createFlags, 0o600);
  const createdDevIno = statDevInoOf(fstatSync(createFd));
  closeSync(createFd);

  let childFd: number;
  try {
    const rdFlags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    childFd = openSync(scopePath, rdFlags);
  } catch (err) {
    unlinkVerifiedDevIno(scopePath, createdDevIno);
    throw err;
  }
  const st = fstatSync(childFd) as unknown as { isFile(): boolean; uid?: number; dev?: number; ino?: number };
  const currentUid = procGetUid ? procGetUid() : undefined;
  const rdDevIno = statDevInoOf(st);
  if (
    !st.isFile() ||
    (currentUid !== undefined && typeof st.uid === "number" && st.uid !== currentUid) ||
    !createdDevIno ||
    !rdDevIno ||
    rdDevIno.dev !== createdDevIno.dev ||
    rdDevIno.ino !== createdDevIno.ino
  ) {
    try {
      closeSync(childFd);
    } catch {
      // ignore
    }
    unlinkVerifiedDevIno(scopePath, createdDevIno);
    throw new Error(`scope file verification failed for ${runId}`);
  }
  const shRes = tryFlockNonBlocking(childFd, "shared");
  if (shRes !== "locked") {
    try {
      closeSync(childFd);
    } catch {
      // ignore
    }
    unlinkVerifiedDevIno(scopePath, createdDevIno);
    throw new Error(
      `failed to acquire LOCK_SH on run scope ${runId}: ${typeof shRes === "string" ? shRes : shRes.error}`,
    );
  }
  return { scopeDir: canonicalDir, scopeFilename, scopePath, childFd };
}

type VerifiedFlockAcquireResult =
  | { readonly status: "held_by_active" }
  | { readonly status: "missing" }
  | { readonly status: "acquired"; readonly release: (unlinkVerified: boolean) => void }
  | { readonly status: "error"; readonly reason: string };

/**
 * Confined, non-blocking, FIFO-safe exclusive flock acquisition (R7-01 / A1 C1 / A2 #1):
 * - Rejects any filename with path separators or traversal.
 * - Anchors `anchoredDir` via ancestor symlink check + realpath equality.
 * - Opens ONLY with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK` (never blocking O_WRONLY).
 * - Verifies `fstatSync(fd)` `isFile()` + owner `uid` + captures `(dev, ino)`.
 * - Unlinks ONLY while still holding verified `(dev, ino)` `flock(LOCK_EX)`.
 */
function tryAcquireVerifiedFlockExOnFile(anchoredDir: string, filename: string): VerifiedFlockAcquireResult {
  if (!filename || filename.includes("/") || filename.includes("\\") || filename.includes("..") || filename.includes("\0")) {
    return { status: "error", reason: `invalid_lock_filename:${filename}` };
  }
  let canonicalDir: string;
  try {
    assertNoUntrustedSymlinkInAncestors(anchoredDir);
    const dirSt = lstatSync(anchoredDir) as unknown as { isSymbolicLink(): boolean; isDirectory(): boolean };
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
      return { status: "error", reason: `unsafe_lock_dir:${anchoredDir}` };
    }
    canonicalDir = realpathSync(anchoredDir);
  } catch (err) {
    if (errorCodeOf(err) === "ENOENT") return { status: "missing" };
    return { status: "error", reason: `unsafe_lock_dir:${errorCodeOf(err)}` };
  }

  const targetPath = join(canonicalDir, filename);
  if (dirname(targetPath) !== canonicalDir) {
    return { status: "error", reason: `escaped_lock_path:${filename}` };
  }

  let fd: number;
  try {
    const flags = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);
    fd = openSync(targetPath, flags);
  } catch (err) {
    const code = errorCodeOf(err);
    if (code === "ENOENT") return { status: "missing" };
    if (code === "ELOOP" || code === "EMLINK") return { status: "error", reason: `symlink_lease_lock:${filename}` };
    return { status: "error", reason: `lease_open_failed:${code}` };
  }

  const currentUid = procGetUid ? procGetUid() : undefined;
  let devIno: { readonly dev: number; readonly ino: number } | null = null;
  try {
    const st = fstatSync(fd) as unknown as {
      isFile(): boolean;
      uid?: unknown;
      dev?: unknown;
      ino?: unknown;
    };
    if (!st.isFile()) {
      closeSync(fd);
      return { status: "error", reason: `non_regular_lock_file:${filename}` };
    }
    if (currentUid !== undefined && typeof st.uid === "number" && st.uid !== currentUid) {
      closeSync(fd);
      return { status: "error", reason: `uid_mismatch_lock_file:${filename}` };
    }
    devIno = statDevInoOf(st);
  } catch (err) {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
    return { status: "error", reason: `lock_fstat_failed:${errorCodeOf(err)}` };
  }

  const lockRes = tryFlockExclusiveNonBlocking(fd);
  if (lockRes === "busy") {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
    return { status: "held_by_active" };
  }
  if (lockRes !== "locked") {
    try {
      closeSync(fd);
    } catch {
      // ignore
    }
    return { status: "error", reason: lockRes.error };
  }
  let released = false;
  return {
    status: "acquired",
    release(unlinkVerified: boolean): void {
      if (released) return;
      released = true;
      if (unlinkVerified) {
        unlinkVerifiedDevIno(targetPath, devIno);
      }
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    },
  };
}

function tryAcquireRecoveryLeaseOnLockFile(canonicalActiveDir: string, runId: string): VerifiedFlockAcquireResult {
  if (!isSafePrecheckRunId(runId)) {
    return { status: "error", reason: `invalid_run_id:${runId}` };
  }
  return tryAcquireVerifiedFlockExOnFile(canonicalActiveDir, `${runId}.lock`);
}

function tryAcquireRunScopeExclusive(scopeDir: string, scopeFilename: string): VerifiedFlockAcquireResult {
  return tryAcquireVerifiedFlockExOnFile(scopeDir, scopeFilename);
}

function updateBoundSnapshotMarkerPgid(snapshotParent: string | null, runId: string, pgid: number): void {
  if (!snapshotParent) return;
  const markerPath = join(snapshotParent, ".cimedic-snapshot.json");
  const readRes = readRegularFileNoFollow(markerPath, 16 * 1024, snapshotParent);
  if (!readRes.ok) return;
  try {
    const parsed = JSON.parse(readRes.bytes.toString("utf8")) as Record<string, unknown>;
    if (parsed["run_id"] !== runId) return;
    const tmpPath = join(snapshotParent, `.cimedic-snapshot-${runId}-${Date.now()}.tmp`);
    const body = `${JSON.stringify(
      {
        run_id: runId,
        pgid,
        env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}`,
      },
      null,
      2,
    )}\n`;
    const fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0), 0o600);
    try {
      writeSync(fd, body);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, markerPath);
  } catch {
    // Non-fatal: initial marker with run_id and env_tag remains valid.
  }
}

const REAP_TOKEN_HEX_RE = /^[0-9a-f]{64}$/;

function verifyReapTokenPreimage(token: string, expectedSha256: string | null): boolean {
  if (!expectedSha256 || !REAP_TOKEN_HEX_RE.test(expectedSha256) || !REAP_TOKEN_HEX_RE.test(token)) {
    return false;
  }
  const actual = Buffer.from(createHash("sha256").update(token).digest("hex"), "hex");
  const expected = Buffer.from(expectedSha256, "hex");
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function verifyAuthenticatedReapReceipt(receiptText: string, expectedSha256: string | null): boolean {
  if (!expectedSha256 || !REAP_TOKEN_HEX_RE.test(expectedSha256)) {
    return false;
  }
  for (const rawLine of receiptText.split("\n")) {
    const t = rawLine.trim();
    if (!t.startsWith("REAP_CONFIRMED:")) continue;
    const candidate = t.slice("REAP_CONFIRMED:".length).trim();
    if (verifyReapTokenPreimage(candidate, expectedSha256)) {
      return true;
    }
  }
  return false;
}

function fsyncStateDirStrict(dirPath: string, fsyncDirFn?: (dirPath: string) => void): void {
  if (fsyncDirFn) {
    fsyncDirFn(dirPath);
    return;
  }
  const oDirectory = (constants as unknown as Record<string, number | undefined>)["O_DIRECTORY"] ?? 0;
  let fd: number | null = null;
  try {
    fd = openSync(dirPath, constants.O_RDONLY | oDirectory | (constants.O_NOFOLLOW ?? 0));
    fsyncSync(fd);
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

function writeExclusive0600InAnchoredDir(
  dataDir: string,
  segments: readonly string[],
  filename: string,
  payload: Record<string, unknown>,
  fsyncDirFn?: (dirPath: string) => void,
): string {
  const dir = ensureAnchoredSafeStateDir(dataDir, segments);
  const recordPath = join(dir, filename);
  const body = `${JSON.stringify(payload, null, 2)}\n`;
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const fd = openSync(recordPath, flags, 0o600);
  try {
    writeSync(fd, body);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  fsyncStateDirStrict(dir, fsyncDirFn);
  return recordPath;
}

type SubreaperGatePhase = "ready" | "gate1_subreaper" | "gate2_worker";

function parsePrecheckConfinementKind(raw: unknown): PrecheckConfinementKind | null {
  if (
    raw === "seatbelt" ||
    raw === "bwrap" ||
    raw === "linux-subreaper" ||
    raw === "scope-flock" ||
    raw === "custom" ||
    raw === "none"
  ) {
    return raw;
  }
  return null;
}

function parseSubreaperGatePhase(raw: unknown): SubreaperGatePhase | null {
  if (raw === "ready" || raw === "gate1_subreaper" || raw === "gate2_worker") {
    return raw;
  }
  return null;
}

function persistActivePrecheckRecord(
  dataDir: string,
  runId: string,
  pgid: number,
  launcherStartTime: string | null,
  supervisorPid: number,
  supervisorStartTime: string | null,
  leaseLockPath: string,
  snapshotParent: string | null,
  confinementKind: PrecheckConfinementKind,
  custodyTag: string | null,
  fsyncDirFn?: (dirPath: string) => void,
  reapTokenSha256?: string | null,
  gateMeta?: { readonly gatePhase: SubreaperGatePhase; readonly generation: number },
): string {
  return writeExclusive0600InAnchoredDir(
    dataDir,
    ["cli", "active-precheck"],
    `${runId}.json`,
    {
      run_id: runId,
      pgid,
      launcher_pid: pgid,
      launcher_start_time: launcherStartTime,
      supervisor_pid: supervisorPid,
      supervisor_start_time: supervisorStartTime,
      lease_lock_path: leaseLockPath,
      start_time: new Date().toISOString(),
      env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}`,
      snapshot_parent: snapshotParent,
      confinement_kind: confinementKind,
      custody_tag: custodyTag,
      ...(typeof reapTokenSha256 === "string" && reapTokenSha256.length > 0
        ? { reap_token_sha256: reapTokenSha256 }
        : {}),
      ...(gateMeta ? { gate_phase: gateMeta.gatePhase, generation: gateMeta.generation } : {}),
      scope_required: true,
    },
    fsyncDirFn,
  );
}

function createSubreaperReapReceiptFile(scopeDir: string, runId: string): {
  readonly receiptPath: string;
  readonly childFd: number;
} {
  if (!isSafePrecheckRunId(runId)) {
    throw new Error(`invalid precheck run_id for reap receipt: ${String(runId)}`);
  }
  const canonicalDir = realpathSync(scopeDir);
  const receiptPath = join(canonicalDir, `${runId}.reaped`);
  if (dirname(receiptPath) !== canonicalDir) {
    throw new Error(`reap receipt path escaped anchored directory: ${receiptPath}`);
  }
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  const childFd = openSync(receiptPath, flags, 0o600);
  return { receiptPath, childFd };
}

function isSameOrNestedPath(candidate: string, other: string): boolean {
  const normA = candidate.endsWith("/") && candidate.length > 1 ? candidate.slice(0, -1) : candidate;
  const normB = other.endsWith("/") && other.length > 1 ? other.slice(0, -1) : other;
  return (
    normA === normB ||
    normA.startsWith(`${normB}/`) ||
    normB.startsWith(`${normA}/`)
  );
}

/**
 * Validates and resolves an out-of-boundary custody trust directory (`<custodyStateDir>/reap-trust`) strictly
 * disjoint from target-writable directories (`dataDir`, `scratchDir`, `snapshotDir`, `snapshotParent`) so a
 * same-UID unconfined target process cannot rewrite both `<runId>.json` and `<runId>.reaped` (R15-03 / A1 #5 / A2 #5).
 */
function resolveDistinctCustodyTrustDir(
  custodyStateDir: string | undefined,
  forbiddenDirs: ReadonlyArray<string | undefined | null>,
  createIfMissing: boolean,
): string | null {
  if (typeof custodyStateDir !== "string" || custodyStateDir.trim().length === 0) {
    return null;
  }
  const absCustody = resolve(custodyStateDir);
  try {
    assertNoUntrustedSymlinkInAncestors(absCustody);
  } catch {
    return null;
  }
  let canonicalCustody: string;
  if (createIfMissing) {
    try {
      canonicalCustody = ensureAnchoredSafeStateDir(absCustody, []);
    } catch {
      return null;
    }
  } else {
    try {
      const st = lstatSync(absCustody) as unknown as {
        isSymbolicLink(): boolean;
        isDirectory(): boolean;
        mode: number;
        uid?: number;
      };
      if (st.isSymbolicLink() || !st.isDirectory() || (st.mode & 0o002) !== 0) return null;
      const uid = procGetUid ? procGetUid() : undefined;
      if (uid !== undefined && typeof st.uid === "number" && st.uid !== uid) return null;
      canonicalCustody = realpathSync(absCustody);
    } catch {
      return null;
    }
  }

  for (const rawForbidden of forbiddenDirs) {
    if (typeof rawForbidden !== "string" || rawForbidden.trim().length === 0) continue;
    const absForbidden = resolve(rawForbidden);
    let canonicalForbidden = absForbidden;
    try {
      canonicalForbidden = realpathSync(absForbidden);
    } catch {
      // Directory may not exist yet; compare resolved absolute paths too.
    }
    if (
      isSameOrNestedPath(canonicalCustody, canonicalForbidden) ||
      isSameOrNestedPath(absCustody, absForbidden)
    ) {
      return null;
    }
  }

  if (createIfMissing) {
    try {
      return ensureAnchoredSafeStateDir(canonicalCustody, ["reap-trust"]);
    } catch {
      return null;
    }
  }
  const trustDir = join(canonicalCustody, "reap-trust");
  try {
    const st = lstatSync(trustDir) as unknown as {
      isSymbolicLink(): boolean;
      isDirectory(): boolean;
      mode: number;
      uid?: number;
    };
    if (st.isSymbolicLink() || !st.isDirectory() || (st.mode & 0o002) !== 0) return null;
    const uid = procGetUid ? procGetUid() : undefined;
    if (uid !== undefined && typeof st.uid === "number" && st.uid !== uid) return null;
    const canonicalTrust = realpathSync(trustDir);
    if (canonicalTrust !== trustDir) return null;
    return canonicalTrust;
  } catch {
    return null;
  }
}

const CUSTODY_WRITE_DENIAL_PROBE_JS = [
  'const fs = require("node:fs");',
  "const [trustDir, existingPath, createPath, nonce] = process.argv.slice(1);",
  'const deniedCodes = new Set(["EPERM", "EACCES", "EROFS"]);',
  "const tryDeny = (op, fn) => {",
  "  try {",
  "    fn();",
  '    process.stdout.write("CUSTODY_WRITE_ALLOWED:" + op + "\\n");',
  "    process.exit(1);",
  "  } catch (err) {",
  '    const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";',
  "    if (!deniedCodes.has(code)) {",
  '      process.stdout.write("CUSTODY_WRITE_UNEXPECTED:" + op + ":" + code + "\\n");',
  "      process.exit(2);",
  "    }",
  "  }",
  "};",
  'tryDeny("write", () => fs.writeFileSync(existingPath, "TAMPERED\\n"));',
  'tryDeny("chmod_file", () => fs.chmodSync(existingPath, 0o666));',
  'tryDeny("chmod_dir", () => fs.chmodSync(trustDir, 0o777));',
  'tryDeny("create", () => fs.writeFileSync(createPath, "CREATED\\n"));',
  'tryDeny("rename", () => fs.renameSync(existingPath, createPath));',
  'tryDeny("unlink", () => fs.unlinkSync(existingPath));',
  'process.stdout.write("CUSTODY_WRITE_DENIED_BY_OS:" + nonce + "\\n");',
  "process.exit(0);",
].join("\n");

/**
 * Empirically proves pre-exec that the target execution context CANNOT mutate `trustDir` or files inside it
 * (write, chmod file, chmod dir, create, rename, unlink) due to real OS write isolation (R16-02 / A1 #2 / A2 #3).
 * Plain same-UID `linux-subreaper` without OS write confinement fails this probe and is refused pre-exec (0 execs).
 */
function verifySubreaperCustodyWriteDenial(
  trustDir: string,
  linuxSubreaperCommand?: string,
): { readonly isolated: boolean; readonly reason?: string } {
  const nonce = randomBytes(16).toString("hex");
  const existingProbePath = join(trustDir, `.custody-iso-probe-${nonce}`);
  const createProbePath = join(trustDir, `.custody-iso-create-${nonce}`);
  const expectedBody = `ORIGINAL:${nonce}\n`;
  let gateTmpDir: string | null = null;
  let devNullR: number | null = null;
  let devNullW: number | null = null;
  let gateFd: number | null = null;
  let origTrustDirMode: number | null = null;
  try {
    origTrustDirMode = lstatSync(trustDir).mode & 0o777;
    const probeFd = openSync(
      existingProbePath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    try {
      writeSync(probeFd, expectedBody);
    } finally {
      closeSync(probeFd);
    }
    gateTmpDir = mkdtempSync(join(tmpdir(), "cimedic-custody-iso-gate-"));
    const gatePath = join(gateTmpDir, "go");
    writeFileSync(gatePath, "GO:custody-write-denial-probe\n", { mode: 0o600 });
    devNullR = openSync("/dev/null", constants.O_RDONLY);
    devNullW = openSync("/dev/null", constants.O_WRONLY);
    gateFd = openSync(gatePath, constants.O_RDONLY);

    const probeTargetArgs = [
      NODE_EXEC_PATH,
      "-e",
      CUSTODY_WRITE_DENIAL_PROBE_JS,
      trustDir,
      existingProbePath,
      createProbePath,
      nonce,
    ];
    const cmd =
      typeof linuxSubreaperCommand === "string" && linuxSubreaperCommand.startsWith("/")
        ? linuxSubreaperCommand
        : "/usr/bin/python3";
    const cmdArgs =
      typeof linuxSubreaperCommand === "string" && linuxSubreaperCommand.startsWith("/")
        ? probeTargetArgs
        : ["-I", "-S", "-c", LINUX_SUBREAPER_PY, ...probeTargetArgs];

    const spawnSyncWithStdio = spawnSync as unknown as (
      command: string,
      args: readonly string[],
      options: {
        readonly cwd: string;
        readonly env: Record<string, string | undefined>;
        readonly encoding: "utf8";
        readonly timeout: number;
        readonly stdio: ReadonlyArray<"ignore" | "pipe" | number>;
      },
    ) => { readonly status: number | null; readonly stdout?: string; readonly stderr?: string };
    const res = spawnSyncWithStdio(cmd, cmdArgs, {
      cwd: "/",
      env: MINIMAL_SCANNER_ENV,
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "pipe", devNullR, devNullR, devNullR, devNullW, devNullW, gateFd],
    });
    const out = typeof res.stdout === "string" ? res.stdout : "";
    const hasProof =
      out.includes(`CUSTODY_WRITE_DENIED_BY_OS:${nonce}`) && !out.includes("CUSTODY_WRITE_ALLOWED:");
    if (!hasProof) {
      return { isolated: false, reason: "target_can_write_or_probe_failed" };
    }
    const afterBody = readFileSync(existingProbePath, "utf8");
    const afterFileMode = lstatSync(existingProbePath).mode & 0o777;
    const afterDirMode = lstatSync(trustDir).mode & 0o777;
    if (
      afterBody !== expectedBody ||
      afterFileMode !== 0o600 ||
      afterDirMode !== origTrustDirMode ||
      existsSync(createProbePath)
    ) {
      return { isolated: false, reason: "custody_dir_mutated_during_probe" };
    }
    return { isolated: true };
  } catch (err) {
    return { isolated: false, reason: `custody_write_probe_error:${errorCodeOf(err)}` };
  } finally {
    for (const fd of [devNullR, devNullW, gateFd]) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore
        }
      }
    }
    if (origTrustDirMode !== null) {
      try {
        chmodSync(trustDir, origTrustDirMode);
      } catch {
        // ignore
      }
    }
    for (const p of [existingProbePath, createProbePath]) {
      try {
        chmodSync(p, 0o600);
      } catch {
        // ignore
      }
      try {
        unlinkSync(p);
      } catch {
        // ignore
      }
    }
    if (gateTmpDir) {
      try {
        rmSync(gateTmpDir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    }
  }
}

interface SubreaperCustodyTrustRecord {
  readonly runId: string;
  readonly confinementKind: PrecheckConfinementKind;
  readonly reapTokenSha256: string;
  readonly gatePhase: SubreaperGatePhase | null;
  readonly generation: number | null;
  readonly previousGeneration: number | null;
  readonly launcherPid: number | null;
  readonly pgid: number | null;
  readonly launcherStartTime: string | null;
  readonly supervisorPid: number | null;
  readonly supervisorStartTime: string | null;
  readonly subreaperPid: number | null;
  readonly subreaperStartTime: string | null;
  readonly workerPgid: number | null;
  readonly workerStartTime: string | null;
  readonly snapshotParent: string | null;
}

type CustodyTrustRecordLookup =
  | { readonly status: "missing" }
  | { readonly status: "invalid"; readonly reason: string }
  | { readonly status: "ok"; readonly record: SubreaperCustodyTrustRecord };

const TOKEN_DISPATCHED_SEAL_SUFFIX = ".token_dispatched.seal";

interface TokenDispatchedSealRecord {
  readonly runId: string;
  readonly reapTokenSha256: string;
  readonly subreaperPid: number;
  readonly subreaperStartTime: string;
}

type TokenDispatchedSealLookup =
  | { readonly status: "missing" }
  | { readonly status: "invalid"; readonly reason: string }
  | { readonly status: "ok"; readonly record: TokenDispatchedSealRecord };

function persistCustodyTrustRecord(
  trustDir: string,
  runId: string,
  meta: {
    readonly confinementKind: PrecheckConfinementKind;
    readonly reapTokenSha256: string;
    readonly gatePhase: SubreaperGatePhase;
    readonly generation: number;
    readonly previousGeneration: number;
    readonly launcherPid?: number | null;
    readonly pgid?: number | null;
    readonly launcherStartTime?: string | null;
    readonly supervisorPid?: number | null;
    readonly supervisorStartTime?: string | null;
    readonly subreaperPid: number | null;
    readonly subreaperStartTime: string | null;
    readonly workerPgid: number | null;
    readonly workerStartTime: string | null;
    readonly snapshotParent?: string | null;
  },
  fsyncDirFn?: (dirPath: string) => void,
): string {
  if (!isSafePrecheckRunId(runId)) {
    throw new Error(`invalid precheck run_id for custody trust record: ${String(runId)}`);
  }
  const targetPath = join(trustDir, `${runId}.json`);
  if (dirname(targetPath) !== trustDir) {
    throw new Error(`custody trust record path escaped directory: ${targetPath}`);
  }
  const body = `${JSON.stringify(
    {
      run_id: runId,
      confinement_kind: meta.confinementKind,
      reap_token_sha256: meta.reapTokenSha256,
      gate_phase: meta.gatePhase,
      generation: meta.generation,
      previous_generation: meta.previousGeneration,
      ...(meta.launcherPid !== undefined && meta.launcherPid !== null ? { launcher_pid: meta.launcherPid } : {}),
      ...(meta.pgid !== undefined && meta.pgid !== null ? { pgid: meta.pgid } : {}),
      ...(meta.launcherStartTime !== undefined && meta.launcherStartTime !== null
        ? { launcher_start_time: meta.launcherStartTime }
        : {}),
      ...(meta.supervisorPid !== undefined && meta.supervisorPid !== null
        ? { supervisor_pid: meta.supervisorPid }
        : {}),
      ...(meta.supervisorStartTime !== undefined && meta.supervisorStartTime !== null
        ? { supervisor_start_time: meta.supervisorStartTime }
        : {}),
      ...(meta.subreaperPid !== null ? { subreaper_pid: meta.subreaperPid } : {}),
      ...(meta.subreaperStartTime !== null ? { subreaper_start_time: meta.subreaperStartTime } : {}),
      ...(meta.workerPgid !== null ? { worker_pgid: meta.workerPgid } : {}),
      ...(meta.workerStartTime !== null ? { worker_start_time: meta.workerStartTime } : {}),
      ...(typeof meta.snapshotParent === "string" && meta.snapshotParent.length > 0
        ? { snapshot_parent: meta.snapshotParent }
        : {}),
    },
    null,
    2,
  )}\n`;
  const tmpPath = join(trustDir, `.${runId}.trust.tmp-${process.pid}-${ulid()}`);
  const fd = openSync(
    tmpPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    writeSync(fd, body);
    fsyncSync(fd);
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
    renameSync(tmpPath, targetPath);
    fsyncStateDirStrict(trustDir, fsyncDirFn);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
  return targetPath;
}

/**
 * Persists an explicit, fsynced transition seal inside the OS-protected custody directory immediately
 * BEFORE dispatching `subreaper_persisted:<reapTokenSecret>` to the subreaper pipe (R18-01 / A1 C1 / A2 C3).
 * - Absence of this seal with Gen 1 `ready` or Gen 2 `gate1_subreaper` proves `0` release tokens were dispatched
 *   and `0` target processes executed, allowing clean pre-release crash recovery.
 * - Presence of this seal strictly demands a valid signed subreaper `.reaped` drain receipt on recovery.
 */
function persistTokenDispatchedSeal(
  trustDir: string,
  runId: string,
  meta: {
    readonly reapTokenSha256: string;
    readonly subreaperPid: number;
    readonly subreaperStartTime: string;
  },
  fsyncDirFn?: (dirPath: string) => void,
): string {
  if (!isSafePrecheckRunId(runId)) {
    throw new Error(`invalid precheck run_id for token dispatch seal: ${String(runId)}`);
  }
  const targetPath = join(trustDir, `${runId}${TOKEN_DISPATCHED_SEAL_SUFFIX}`);
  if (dirname(targetPath) !== trustDir) {
    throw new Error(`token dispatch seal path escaped directory: ${targetPath}`);
  }
  const body = `${JSON.stringify(
    {
      run_id: runId,
      confinement_kind: "linux-subreaper",
      reap_token_sha256: meta.reapTokenSha256,
      subreaper_pid: meta.subreaperPid,
      subreaper_start_time: meta.subreaperStartTime,
      generation: 2,
    },
    null,
    2,
  )}\n`;
  const tmpPath = join(trustDir, `.${runId}.dispatch.tmp-${process.pid}-${ulid()}`);
  const fd = openSync(
    tmpPath,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    writeSync(fd, body);
    fsyncSync(fd);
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
    renameSync(tmpPath, targetPath);
    fsyncStateDirStrict(trustDir, fsyncDirFn);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
  return targetPath;
}

function readTokenDispatchedSeal(trustDir: string, runId: string): TokenDispatchedSealLookup {
  if (!isSafePrecheckRunId(runId)) return { status: "invalid", reason: "invalid_run_id" };
  const targetPath = join(trustDir, `${runId}${TOKEN_DISPATCHED_SEAL_SUFFIX}`);
  if (dirname(targetPath) !== trustDir) return { status: "invalid", reason: "path_escape" };
  const readRes = readRegularFileNoFollow(targetPath, MAX_CLEANUP_RECORD_BYTES, trustDir);
  if (!readRes.ok) {
    if (readRes.code === "enoent") {
      return { status: "missing" };
    }
    return { status: "invalid", reason: `unreadable:${readRes.code}` };
  }
  try {
    const raw = JSON.parse(readRes.bytes.toString("utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { status: "invalid", reason: "not_an_object" };
    }
    const obj = raw as Record<string, unknown>;
    if (obj["run_id"] !== runId) {
      return { status: "invalid", reason: "run_id_mismatch" };
    }
    if (obj["confinement_kind"] !== "linux-subreaper") {
      return { status: "invalid", reason: "invalid_confinement_kind" };
    }
    if (typeof obj["reap_token_sha256"] !== "string" || !REAP_TOKEN_HEX_RE.test(obj["reap_token_sha256"])) {
      return { status: "invalid", reason: "invalid_reap_token_sha256" };
    }
    const subreaperPid =
      typeof obj["subreaper_pid"] === "number" && Number.isInteger(obj["subreaper_pid"]) && obj["subreaper_pid"] > 1
        ? obj["subreaper_pid"]
        : null;
    const subreaperStartTime =
      typeof obj["subreaper_start_time"] === "string" && obj["subreaper_start_time"].length > 0
        ? obj["subreaper_start_time"]
        : null;
    if (subreaperPid === null || subreaperStartTime === null) {
      return { status: "invalid", reason: "invalid_subreaper_identity" };
    }
    return {
      status: "ok",
      record: {
        runId,
        reapTokenSha256: obj["reap_token_sha256"],
        subreaperPid,
        subreaperStartTime,
      },
    };
  } catch {
    return { status: "invalid", reason: "corrupt_json" };
  }
}

function readCustodyTrustRecord(trustDir: string, runId: string): CustodyTrustRecordLookup {
  if (!isSafePrecheckRunId(runId)) return { status: "invalid", reason: "invalid_run_id" };
  const targetPath = join(trustDir, `${runId}.json`);
  if (dirname(targetPath) !== trustDir) return { status: "invalid", reason: "path_escape" };
  const readRes = readRegularFileNoFollow(targetPath, MAX_CLEANUP_RECORD_BYTES, trustDir);
  if (!readRes.ok) {
    if (readRes.code === "enoent") {
      return { status: "missing" };
    }
    return { status: "invalid", reason: `unreadable:${readRes.code}` };
  }
  try {
    const raw = JSON.parse(readRes.bytes.toString("utf8")) as unknown;
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
      return { status: "invalid", reason: "not_an_object" };
    }
    const obj = raw as Record<string, unknown>;
    if (obj["run_id"] !== runId) {
      return { status: "invalid", reason: "run_id_mismatch" };
    }
    const confinementKind = parsePrecheckConfinementKind(obj["confinement_kind"]);
    if (confinementKind === null) {
      return { status: "invalid", reason: "missing_or_invalid_confinement_kind" };
    }
    if (typeof obj["reap_token_sha256"] !== "string" || !REAP_TOKEN_HEX_RE.test(obj["reap_token_sha256"])) {
      return { status: "invalid", reason: "invalid_reap_token_sha256" };
    }
    const rawGatePhase = obj["gate_phase"];
    let gatePhase: SubreaperGatePhase | null = null;
    if (rawGatePhase !== undefined && rawGatePhase !== null) {
      gatePhase = parseSubreaperGatePhase(rawGatePhase);
      if (gatePhase === null) {
        return { status: "invalid", reason: "invalid_gate_phase" };
      }
    }
    const rawGen = obj["generation"];
    let generation: number | null = null;
    if (rawGen !== undefined && rawGen !== null) {
      if (typeof rawGen !== "number" || !Number.isInteger(rawGen) || rawGen < 1) {
        return { status: "invalid", reason: "invalid_generation" };
      }
      generation = rawGen;
    }
    const rawPrevGen = obj["previous_generation"];
    let previousGeneration: number | null = null;
    if (rawPrevGen !== undefined && rawPrevGen !== null) {
      if (typeof rawPrevGen !== "number" || !Number.isInteger(rawPrevGen) || rawPrevGen < 0) {
        return { status: "invalid", reason: "invalid_previous_generation" };
      }
      previousGeneration = rawPrevGen;
    }
    const parseOptPid = (val: unknown): number | null =>
      typeof val === "number" && Number.isInteger(val) && val > 1 ? val : null;
    const parseOptStr = (val: unknown): string | null =>
      typeof val === "string" && val.length > 0 ? val : null;
    const launcherPid = parseOptPid(obj["launcher_pid"]);
    const pgid = parseOptPid(obj["pgid"]);
    const launcherStartTime = parseOptStr(obj["launcher_start_time"]);
    const supervisorPid = parseOptPid(obj["supervisor_pid"]);
    const supervisorStartTime = parseOptStr(obj["supervisor_start_time"]);
    const subreaperPid = parseOptPid(obj["subreaper_pid"]);
    const subreaperStartTime = parseOptStr(obj["subreaper_start_time"]);
    const workerPgid = parseOptPid(obj["worker_pgid"]);
    const workerStartTime = parseOptStr(obj["worker_start_time"]);
    const snapshotParent = parseOptStr(obj["snapshot_parent"]);
    return {
      status: "ok",
      record: {
        runId,
        confinementKind,
        reapTokenSha256: obj["reap_token_sha256"],
        gatePhase,
        generation,
        previousGeneration,
        launcherPid,
        pgid,
        launcherStartTime,
        supervisorPid,
        supervisorStartTime,
        subreaperPid,
        subreaperStartTime,
        workerPgid,
        workerStartTime,
        snapshotParent,
      },
    };
  } catch {
    return { status: "invalid", reason: "corrupt_json" };
  }
}

/**
 * Retires protected custody trust record FIRST (`fsync(trustDir)`), and ONLY AFTER THAT unlinks
 * `<runId>.token_dispatched.seal` (`fsync(trustDir)`), so an interrupted retirement can NEVER expose a
 * post-dispatch Gen 2 trust record without its dispatch seal (R18-01).
 */
function removeCustodyTrustAndDispatchSeal(
  trustDir: string | null,
  runId: string,
  fsyncDirFn?: (dirPath: string) => void,
  unlinkFn: (p: string) => void = unlinkSync,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (!trustDir || !isSafePrecheckRunId(runId)) return { ok: true };
  const trustPath = join(trustDir, `${runId}.json`);
  let trustRemoved = false;
  try {
    unlinkFn(trustPath);
    trustRemoved = true;
  } catch (err) {
    if (errorCodeOf(err) !== "ENOENT") {
      return { ok: false, reason: `trust_record_unlink_failed:${errorCodeOf(err)}` };
    }
  }
  if (trustRemoved) {
    try {
      fsyncStateDirStrict(trustDir, fsyncDirFn);
    } catch (err) {
      return { ok: false, reason: `trust_dir_fsync_failed:${errorCodeOf(err)}` };
    }
  }
  const sealPath = join(trustDir, `${runId}${TOKEN_DISPATCHED_SEAL_SUFFIX}`);
  let sealRemoved = false;
  try {
    unlinkFn(sealPath);
    sealRemoved = true;
  } catch (err) {
    if (errorCodeOf(err) !== "ENOENT") {
      return { ok: false, reason: `dispatch_seal_unlink_failed:${errorCodeOf(err)}` };
    }
  }
  if (sealRemoved) {
    try {
      fsyncStateDirStrict(trustDir, fsyncDirFn);
    } catch (err) {
      return { ok: false, reason: `trust_dir_fsync_failed:${errorCodeOf(err)}` };
    }
  }
  return { ok: true };
}

type CustodyTrustDiscoveryResult =
  | { readonly status: "unconfigured" }
  | { readonly status: "missing" }
  | { readonly status: "error"; readonly reason: string }
  | { readonly status: "ok"; readonly trustDir: string };

function resolveCustodyTrustDirForDiscovery(
  custodyStateDir: string | undefined,
  absDataDir: string,
): CustodyTrustDiscoveryResult {
  if (typeof custodyStateDir !== "string" || custodyStateDir.trim().length === 0) {
    return { status: "unconfigured" };
  }
  const absCustody = resolve(custodyStateDir);
  try {
    assertNoUntrustedSymlinkInAncestors(absCustody);
  } catch (err) {
    return { status: "error", reason: `symlink_custody_dir_ancestor:${err instanceof Error ? err.message : String(err)}` };
  }
  let canonicalDataDir = absDataDir;
  try {
    canonicalDataDir = realpathSync(absDataDir);
  } catch {
    // dataDir may not exist yet; still check resolved path disjointness.
  }
  let custodySt: { isSymbolicLink(): boolean; isDirectory(): boolean; mode: number; uid?: number };
  try {
    custodySt = lstatSync(absCustody) as unknown as {
      isSymbolicLink(): boolean;
      isDirectory(): boolean;
      mode: number;
      uid?: number;
    };
  } catch (err) {
    if (errorCodeOf(err) === "ENOENT") {
      if (isSameOrNestedPath(absCustody, absDataDir) || isSameOrNestedPath(absCustody, canonicalDataDir)) {
        return { status: "error", reason: `overlapping_custody_dir:${absCustody}` };
      }
      return { status: "missing" };
    }
    return { status: "error", reason: `custody_dir_stat_failed:${errorCodeOf(err)}` };
  }
  if (custodySt.isSymbolicLink()) return { status: "error", reason: `symlink_custody_dir:${absCustody}` };
  if (!custodySt.isDirectory()) return { status: "error", reason: `not_directory_custody_dir:${absCustody}` };
  if ((custodySt.mode & 0o002) !== 0) return { status: "error", reason: `world_writable_custody_dir:${absCustody}` };
  const uid = procGetUid ? procGetUid() : undefined;
  if (uid !== undefined && typeof custodySt.uid === "number" && custodySt.uid !== uid) {
    return { status: "error", reason: `uid_mismatch_custody_dir:${absCustody}` };
  }
  const canonicalCustody = realpathSync(absCustody);
  if (
    isSameOrNestedPath(canonicalCustody, canonicalDataDir) ||
    isSameOrNestedPath(absCustody, absDataDir)
  ) {
    return { status: "error", reason: `overlapping_custody_dir:${absCustody}` };
  }
  const trustDir = join(canonicalCustody, "reap-trust");
  let trustSt: { isSymbolicLink(): boolean; isDirectory(): boolean; mode: number; uid?: number };
  try {
    trustSt = lstatSync(trustDir) as unknown as {
      isSymbolicLink(): boolean;
      isDirectory(): boolean;
      mode: number;
      uid?: number;
    };
  } catch (err) {
    if (errorCodeOf(err) === "ENOENT") {
      return { status: "missing" };
    }
    return { status: "error", reason: `custody_trust_dir_stat_failed:${errorCodeOf(err)}` };
  }
  if (trustSt.isSymbolicLink()) return { status: "error", reason: `symlink_custody_trust_dir:${trustDir}` };
  if (!trustSt.isDirectory()) return { status: "error", reason: `not_directory_custody_trust_dir:${trustDir}` };
  if ((trustSt.mode & 0o002) !== 0) return { status: "error", reason: `world_writable_custody_trust_dir:${trustDir}` };
  if (uid !== undefined && typeof trustSt.uid === "number" && trustSt.uid !== uid) {
    return { status: "error", reason: `uid_mismatch_custody_trust_dir:${trustDir}` };
  }
  const canonicalTrust = realpathSync(trustDir);
  if (canonicalTrust !== trustDir) {
    return { status: "error", reason: `unanchored_custody_trust_dir:${trustDir}` };
  }
  return { status: "ok", trustDir: canonicalTrust };
}

function updateActivePrecheckSubreaperIdentity(
  activeRecordPath: string | null,
  runId: string,
  meta: {
    readonly subreaperPid: number | null;
    readonly subreaperStartTime: string | null;
    readonly workerPgid: number | null;
    readonly workerStartTime: string | null;
    readonly reapTokenSha256?: string | null;
    readonly gatePhase?: SubreaperGatePhase;
    readonly generation?: number;
  },
  fsyncDirFn?: (dirPath: string) => void,
): void {
  if (!activeRecordPath) {
    throw new Error(`missing active-precheck record path for subreaper identity persistence (${runId})`);
  }
  const dir = dirname(activeRecordPath);
  const readRes = readRegularFileNoFollow(activeRecordPath, MAX_CLEANUP_RECORD_BYTES, dir);
  if (!readRes.ok) {
    throw new Error(`unreadable active-precheck record (${readRes.code}): ${activeRecordPath}`);
  }
  const parsed = JSON.parse(readRes.bytes.toString("utf8")) as Record<string, unknown>;
  if (parsed["run_id"] !== runId) {
    throw new Error(`active-precheck run_id mismatch during subreaper identity persistence: ${activeRecordPath}`);
  }
  const updated: Record<string, unknown> = {
    ...parsed,
    ...(meta.subreaperPid !== null ? { subreaper_pid: meta.subreaperPid } : {}),
    ...(meta.subreaperStartTime !== null ? { subreaper_start_time: meta.subreaperStartTime } : {}),
    ...(meta.workerPgid !== null ? { worker_pgid: meta.workerPgid } : {}),
    ...(meta.workerStartTime !== null ? { worker_start_time: meta.workerStartTime } : {}),
    ...(typeof meta.reapTokenSha256 === "string" && meta.reapTokenSha256.length > 0
      ? { reap_token_sha256: meta.reapTokenSha256 }
      : {}),
    ...(meta.gatePhase !== undefined ? { gate_phase: meta.gatePhase } : {}),
    ...(meta.generation !== undefined ? { generation: meta.generation } : {}),
  };
  const tmpPath = join(dir, `.${runId}.submeta-${ulid()}.tmp`);
  const body = `${JSON.stringify(updated, null, 2)}\n`;
  let fd: number | null = null;
  try {
    fd = openSync(
      tmpPath,
      constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
      0o600,
    );
    writeSync(fd, body);
    fsyncSync(fd);
    closeSync(fd);
    fd = null;
    renameSync(tmpPath, activeRecordPath);
    fsyncStateDirStrict(dir, fsyncDirFn);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore
    }
    throw err;
  }
}

function persistPendingCleanupRecord(
  dataDir: string,
  runId: string,
  pgid: number | undefined,
  launcherStartTime: string | null,
  snapshotParent: string | null,
  reason: string,
  confinementKind: PrecheckConfinementKind,
  custodyTag: string | null,
  subreaperMeta?: {
    readonly subreaperPid: number | null;
    readonly subreaperStartTime: string | null;
    readonly workerPgid: number | null;
    readonly workerStartTime: string | null;
    readonly reapTokenSha256?: string | null;
  },
): { ok: true; path: string } | { ok: false; error: string } {
  try {
    const path = writeExclusive0600InAnchoredDir(
      dataDir,
      ["cli", "pending-cleanup"],
      `pg-${pgid ?? "unknown"}-${runId}.json`,
      {
        run_id: runId,
        pgid: pgid ?? null,
        launcher_pid: pgid ?? null,
        launcher_start_time: launcherStartTime,
        ...(subreaperMeta?.subreaperPid !== null && subreaperMeta?.subreaperPid !== undefined
          ? { subreaper_pid: subreaperMeta.subreaperPid }
          : {}),
        ...(subreaperMeta?.subreaperStartTime !== null && subreaperMeta?.subreaperStartTime !== undefined
          ? { subreaper_start_time: subreaperMeta.subreaperStartTime }
          : {}),
        ...(subreaperMeta?.workerPgid !== null && subreaperMeta?.workerPgid !== undefined
          ? { worker_pgid: subreaperMeta.workerPgid }
          : {}),
        ...(subreaperMeta?.workerStartTime !== null && subreaperMeta?.workerStartTime !== undefined
          ? { worker_start_time: subreaperMeta.workerStartTime }
          : {}),
        ...(typeof subreaperMeta?.reapTokenSha256 === "string" && subreaperMeta.reapTokenSha256.length > 0
          ? { reap_token_sha256: subreaperMeta.reapTokenSha256 }
          : {}),
        env_tag: `CIMEDIC_PRECHECK_RUN_ID=${runId}`,
        snapshot_parent: snapshotParent,
        confinement_kind: confinementKind,
        custody_tag: custodyTag,
        scope_required: true,
        reason,
        recorded_at: new Date().toISOString(),
      },
    );
    return { ok: true, path };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
}

function removeActivePrecheckRecord(
  recordPath: string | null,
  unlinkFn: (p: string) => void = unlinkSync,
): { readonly ok: true } | { readonly ok: false; readonly reason: string } {
  if (!recordPath) return { ok: true };
  try {
    unlinkFn(recordPath);
    return { ok: true };
  } catch (err) {
    if (errorCodeOf(err) === "ENOENT") {
      return { ok: true };
    }
    return { ok: false, reason: `active_record_unlink_failed:${errorCodeOf(err)}` };
  }
}

const MAX_CLEANUP_RECORD_BYTES = 64 * 1024;
const SNAPSHOT_MARKER_FILENAME = ".cimedic-snapshot.json";

function verifyBoundSnapshotForDeletion(
  snapshotParent: string,
  expectedRunId: string,
  canonicalSnapshotsRoot: string | null,
): { readonly ok: true; readonly canonicalPath: string } | { readonly ok: false; readonly reason: string } {
  if (!snapshotParent || !canonicalSnapshotsRoot) {
    return { ok: false, reason: `unsafe_snapshot_parent:${snapshotParent}` };
  }
  try {
    assertNoUntrustedSymlinkInAncestors(snapshotParent);
  } catch (err) {
    return { ok: false, reason: `unsafe_snapshot_parent_symlink:${err instanceof Error ? err.message : String(err)}` };
  }
  let st: { isSymbolicLink(): boolean; isDirectory(): boolean };
  try {
    st = lstatSync(snapshotParent) as unknown as { isSymbolicLink(): boolean; isDirectory(): boolean };
  } catch (err) {
    if (errorCodeOf(err) === "ENOENT") {
      return { ok: true, canonicalPath: snapshotParent };
    }
    return { ok: false, reason: `snapshot_stat_failed:${errorCodeOf(err)}` };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    return { ok: false, reason: `unsafe_snapshot_parent_type:${snapshotParent}` };
  }
  const canonicalSnap = realpathSync(snapshotParent);
  if (dirname(canonicalSnap) !== canonicalSnapshotsRoot) {
    return { ok: false, reason: `unsafe_snapshot_parent_outside_root:${snapshotParent}` };
  }
  const markerPath = join(canonicalSnap, SNAPSHOT_MARKER_FILENAME);
  const markerRead = readRegularFileNoFollow(markerPath, 16 * 1024, canonicalSnap);
  if (!markerRead.ok) {
    return { ok: false, reason: `snapshot_marker_invalid:${markerRead.code}` };
  }
  try {
    const marker = JSON.parse(markerRead.bytes.toString("utf8")) as Record<string, unknown>;
    if (
      marker["run_id"] !== expectedRunId ||
      marker["env_tag"] !== `CIMEDIC_PRECHECK_RUN_ID=${expectedRunId}`
    ) {
      return { ok: false, reason: `snapshot_identity_mismatch:${expectedRunId}` };
    }
  } catch {
    return { ok: false, reason: `snapshot_marker_corrupt:${expectedRunId}` };
  }
  return { ok: true, canonicalPath: canonicalSnap };
}

function isProvablyUnrelatedPgidReuse(
  pgid: number,
  members: readonly ProcessGroupMember[],
  launcherStartTime: string | null,
): boolean {
  if (!launcherStartTime || members.length === 0) return false;
  if (members.some((m) => m.tagged)) return false;
  const leaderMember = members.find((m) => m.pid === pgid);
  if (!leaderMember || !leaderMember.startTime) return false;
  if (compareStartTimeTokens(leaderMember.startTime, launcherStartTime) <= 0) return false;
  return members.every(
    (m) => m.startTime !== null && compareStartTimeTokens(m.startTime, launcherStartTime) > 0,
  );
}

/**
 * Reconciles persisted `cli/pending-cleanup/*.json` and orphaned `cli/active-precheck/*.json` records at
 * startup before any new precheck work copy reset, command execution, or Goal submission (R5-02, hardened R6-01).
 * - Validates the FULL `dataDir` ancestor symlink chain BEFORE reading any record, signaling, or deleting (A1-C2/A2-3).
 * - Respects OS `flock(LOCK_EX)` supervisor leases on `active-precheck/<runId>.lock` so active concurrent CLIs
 *   are skipped untouched while crashed supervisors' orphans are reaped (A1-C1/A2-1).
 * - Enforces all 3 independent `confirmed_empty` conditions: launcher exited, kernel PGID empty (or provable
 *   unrelated PGID reuse with 0 signals), and UID `envp` scan empty — never blind-signaling `-pgid` (A1-C3/A2-2).
 * - Removes bound snapshots ONLY under `<dataDir>/cli/precheck-snapshots/` after verifying `.cimedic-snapshot.json`
 *   matches `run_id` and no conflicting active/pending record references the same snapshot (A1-C2).
 */
export async function reconcilePendingPrecheckCleanups(
  dataDir: string,
  ops: ReconcilePrecheckCleanupOps = {},
): Promise<ReconcilePrecheckCleanupResult> {
  const absRoot = resolve(dataDir);
  // 1. Validate FULL dataDir ancestor symlink chain BEFORE any read, signal, or deletion (R6-01 / A1-C2 / A2-3)!
  try {
    assertNoUntrustedSymlinkInAncestors(absRoot);
  } catch (err) {
    return {
      ok: false,
      recovered: [],
      blocked: [
        {
          runId: null,
          recordPaths: [absRoot],
          snapshotParent: null,
          reason: `symlink_data_dir_ancestor:${err instanceof Error ? err.message : String(err)}`,
        },
      ],
      activeSkipped: [],
    };
  }

  const currentUid = procGetUid ? procGetUid() : undefined;
  const blocked: BlockedCleanupEntry[] = [];
  const recovered: string[] = [];
  const activeSkipped: string[] = [];

  // R18-01 (A2 C2): Enumerate protected custody directory BEFORE any early-return on missing `dataDir`/`cli`!
  const custodyDiscovery = resolveCustodyTrustDirForDiscovery(ops.custodyStateDir, absRoot);
  if (custodyDiscovery.status === "error") {
    return {
      ok: false,
      recovered: [],
      blocked: [
        {
          runId: null,
          recordPaths: [resolve(ops.custodyStateDir!)],
          snapshotParent: null,
          reason: custodyDiscovery.reason,
        },
      ],
      activeSkipped: [],
    };
  }
  const discoveredTrustDir: string | null = custodyDiscovery.status === "ok" ? custodyDiscovery.trustDir : null;
  const protectedTrustRecords = new Map<string, SubreaperCustodyTrustRecord>();
  const invalidProtectedRunIds = new Set<string>();
  const protectedSealRunIds = new Set<string>();
  if (discoveredTrustDir !== null) {
    let trustEntries: string[];
    try {
      trustEntries = readdirSync(discoveredTrustDir).sort();
    } catch (err) {
      blocked.push({
        runId: null,
        recordPaths: [discoveredTrustDir],
        snapshotParent: null,
        reason: `custody_trust_readdir_failed:${errorCodeOf(err)}`,
      });
      trustEntries = [];
    }
    for (const file of trustEntries) {
      if (file.startsWith(".")) continue;
      if (file.endsWith(".json")) {
        const fileRunId = file.slice(0, -".json".length);
        if (!isSafePrecheckRunId(fileRunId)) {
          blocked.push({
            runId: null,
            recordPaths: [join(discoveredTrustDir, file)],
            snapshotParent: null,
            reason: `invalid_custody_trust_filename:${file}`,
          });
          continue;
        }
        const lookup = readCustodyTrustRecord(discoveredTrustDir, fileRunId);
        if (lookup.status === "invalid") {
          invalidProtectedRunIds.add(fileRunId);
          blocked.push({
            runId: fileRunId,
            recordPaths: [join(discoveredTrustDir, file)],
            snapshotParent: null,
            reason: `subreaper_custody_trust_record_invalid:${lookup.reason}:${fileRunId}`,
          });
        } else if (lookup.status === "ok") {
          protectedTrustRecords.set(fileRunId, lookup.record);
        }
      } else if (file.endsWith(TOKEN_DISPATCHED_SEAL_SUFFIX)) {
        const sealRunId = file.slice(0, -TOKEN_DISPATCHED_SEAL_SUFFIX.length);
        if (!isSafePrecheckRunId(sealRunId)) {
          blocked.push({
            runId: null,
            recordPaths: [join(discoveredTrustDir, file)],
            snapshotParent: null,
            reason: `invalid_token_dispatch_seal_filename:${file}`,
          });
          continue;
        }
        protectedSealRunIds.add(sealRunId);
      }
    }
  }

  const hasProtectedDiscoveryEntries =
    protectedTrustRecords.size > 0 || protectedSealRunIds.size > 0 || blocked.length > 0;

  const checkExistingDirSafety = (
    dirPath: string,
    expectedCanonical?: string,
  ): "missing" | "ok" | "not_dir" | { readonly error: string } => {
    let st: { isSymbolicLink(): boolean; isDirectory(): boolean; mode: number; uid?: number };
    try {
      st = lstatSync(dirPath) as unknown as {
        isSymbolicLink(): boolean;
        isDirectory(): boolean;
        mode: number;
        uid?: number;
      };
    } catch (err) {
      if (errorCodeOf(err) === "ENOENT") return "missing";
      return { error: `stat_failed:${errorCodeOf(err)}` };
    }
    if (st.isSymbolicLink()) return { error: `symlink_state_dir:${dirPath}` };
    if (!st.isDirectory()) return "not_dir";
    if ((st.mode & 0o002) !== 0) return { error: `world_writable_state_dir:${dirPath}` };
    if (currentUid !== undefined && typeof st.uid === "number" && st.uid !== currentUid) {
      return { error: `uid_mismatch_state_dir:${dirPath}` };
    }
    if (expectedCanonical !== undefined && realpathSync(dirPath) !== expectedCanonical) {
      return { error: `unanchored_state_dir:${dirPath}` };
    }
    return "ok";
  };

  let canonicalRoot: string | null = null;
  let cliDir: string | null = null;
  let cliReady = false;
  let canonicalSnapshotsRoot: string | null = null;

  if (existsSync(absRoot)) {
    const rootCheck = checkExistingDirSafety(absRoot);
    if (typeof rootCheck === "object") {
      return {
        ok: false,
        recovered: [],
        blocked: [...blocked, { runId: null, recordPaths: [absRoot], snapshotParent: null, reason: rootCheck.error }],
        activeSkipped: [],
      };
    }
    if (rootCheck === "ok") {
      canonicalRoot = realpathSync(absRoot);
      cliDir = join(absRoot, "cli");
      const cliCheck = checkExistingDirSafety(cliDir, join(canonicalRoot, "cli"));
      if (typeof cliCheck === "object") {
        return {
          ok: false,
          recovered: [],
          blocked: [...blocked, { runId: null, recordPaths: [cliDir], snapshotParent: null, reason: cliCheck.error }],
          activeSkipped: [],
        };
      }
      if (cliCheck === "ok") {
        cliReady = true;
        // Validate precheck-snapshots root if it already exists
        const snapRootDir = join(cliDir, "precheck-snapshots");
        const expectedSnapRootCanonical = join(canonicalRoot, "cli", "precheck-snapshots");
        const snapRootCheck = checkExistingDirSafety(snapRootDir, expectedSnapRootCanonical);
        if (typeof snapRootCheck === "object") {
          return {
            ok: false,
            recovered: [],
            blocked: [
              ...blocked,
              { runId: null, recordPaths: [snapRootDir], snapshotParent: null, reason: snapRootCheck.error },
            ],
            activeSkipped: [],
          };
        }
        canonicalSnapshotsRoot = snapRootCheck === "ok" ? expectedSnapRootCanonical : null;
      }
    }
  }

  if (!cliReady && !hasProtectedDiscoveryEntries) {
    return { ok: true, recovered: [], blocked: [], activeSkipped: [] };
  }

  interface GroupedPendingRecord {
    readonly runId: string;
    pgid: number | null;
    launcherPid: number | null;
    launcherStartTime: string | null;
    supervisorPid: number | null;
    supervisorStartTime: string | null;
    subreaperPid: number | null;
    subreaperStartTime: string | null;
    workerPgid: number | null;
    workerStartTime: string | null;
    reapTokenSha256: string | null;
    gatePhase: SubreaperGatePhase | null;
    generation: number | null;
    leaseLockPath: string | null;
    snapshotParent: string | null;
    confinementKind: PrecheckConfinementKind | null;
    custodyTag: string | null;
    custodyError: string | null;
    fromPendingCleanup: boolean;
    fromProtectedOnly: boolean;
    readonly recordPaths: string[];
  }

  const grouped = new Map<string, GroupedPendingRecord>();
  const subdirs = ["pending-cleanup", "active-precheck"] as const;

  if (cliReady && cliDir !== null && canonicalRoot !== null) {
    for (const sub of subdirs) {
      const subDir = join(cliDir, sub);
      const subCanonical = join(canonicalRoot, "cli", sub);
    const subCheck = checkExistingDirSafety(subDir, subCanonical);
    if (typeof subCheck === "object") {
      blocked.push({ runId: null, recordPaths: [subDir], snapshotParent: null, reason: subCheck.error });
      continue;
    }
    if (subCheck !== "ok") {
      continue;
    }
    let entries: string[];
    try {
      entries = readdirSync(subDir).filter((f) => f.endsWith(".json")).sort();
    } catch (err) {
      blocked.push({
        runId: null,
        recordPaths: [subDir],
        snapshotParent: null,
        reason: `readdir_failed:${errorCodeOf(err)}`,
      });
      continue;
    }
    for (const file of entries) {
      const filePath = join(subCanonical, file);
      const readRes = readRegularFileNoFollow(filePath, MAX_CLEANUP_RECORD_BYTES, subCanonical);
      if (!readRes.ok) {
        blocked.push({
          runId: null,
          recordPaths: [filePath],
          snapshotParent: null,
          reason: `unreadable_cleanup_record:${readRes.code}`,
        });
        continue;
      }
      let parsed: Record<string, unknown>;
      try {
        const raw = JSON.parse(readRes.bytes.toString("utf8")) as unknown;
        if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
          throw new Error("not an object");
        }
        parsed = raw as Record<string, unknown>;
      } catch {
        blocked.push({
          runId: null,
          recordPaths: [filePath],
          snapshotParent: null,
          reason: "corrupt_cleanup_record_json",
        });
        continue;
      }
      const runId = typeof parsed["run_id"] === "string" && parsed["run_id"].length > 0 ? parsed["run_id"] : null;
      const envTag = typeof parsed["env_tag"] === "string" ? parsed["env_tag"] : null;
      if (!isSafePrecheckRunId(runId) || (envTag !== null && envTag !== `CIMEDIC_PRECHECK_RUN_ID=${runId}`)) {
        blocked.push({
          runId: null,
          recordPaths: [filePath],
          snapshotParent: typeof parsed["snapshot_parent"] === "string" ? parsed["snapshot_parent"] : null,
          reason: "invalid_cleanup_record_run_id",
        });
        continue;
      }
      const pgidVal =
        typeof parsed["pgid"] === "number" && Number.isInteger(parsed["pgid"]) && parsed["pgid"] > 1
          ? parsed["pgid"]
          : null;
      // Strictly bind recovery filename to validated run_id BEFORE any lock open, signal, or unlink (R7-01 / A1 C1 / A2 #1).
      const validActiveFilename = sub === "active-precheck" && file === `${runId}.json`;
      const validPendingFilename =
        sub === "pending-cleanup" &&
        (file === `${runId}.json` || file === `pg-${pgidVal ?? "unknown"}-${runId}.json`);
      if (!validActiveFilename && !validPendingFilename) {
        blocked.push({
          runId,
          recordPaths: [filePath],
          snapshotParent: typeof parsed["snapshot_parent"] === "string" ? parsed["snapshot_parent"] : null,
          reason: `filename_run_id_mismatch:${file}`,
        });
        continue;
      }
      const launcherPidVal =
        typeof parsed["launcher_pid"] === "number" && Number.isInteger(parsed["launcher_pid"]) && parsed["launcher_pid"] > 1
          ? parsed["launcher_pid"]
          : pgidVal;
      const startTimeVal =
        typeof parsed["launcher_start_time"] === "string" && parsed["launcher_start_time"].length > 0
          ? parsed["launcher_start_time"]
          : null;
      const supervisorPidVal =
        typeof parsed["supervisor_pid"] === "number" &&
        Number.isInteger(parsed["supervisor_pid"]) &&
        parsed["supervisor_pid"] > 1
          ? parsed["supervisor_pid"]
          : null;
      const supervisorStartVal =
        typeof parsed["supervisor_start_time"] === "string" && parsed["supervisor_start_time"].length > 0
          ? parsed["supervisor_start_time"]
          : null;
      const subreaperPidVal =
        typeof parsed["subreaper_pid"] === "number" &&
        Number.isInteger(parsed["subreaper_pid"]) &&
        parsed["subreaper_pid"] > 1
          ? parsed["subreaper_pid"]
          : null;
      const subreaperStartVal =
        typeof parsed["subreaper_start_time"] === "string" && parsed["subreaper_start_time"].length > 0
          ? parsed["subreaper_start_time"]
          : null;
      const workerPgidVal =
        typeof parsed["worker_pgid"] === "number" &&
        Number.isInteger(parsed["worker_pgid"]) &&
        parsed["worker_pgid"] > 1
          ? parsed["worker_pgid"]
          : null;
      const workerStartVal =
        typeof parsed["worker_start_time"] === "string" && parsed["worker_start_time"].length > 0
          ? parsed["worker_start_time"]
          : null;
      const reapTokenSha256Val =
        typeof parsed["reap_token_sha256"] === "string" && REAP_TOKEN_HEX_RE.test(parsed["reap_token_sha256"])
          ? parsed["reap_token_sha256"]
          : null;
      const gatePhaseVal = parseSubreaperGatePhase(parsed["gate_phase"]);
      const generationVal =
        typeof parsed["generation"] === "number" && Number.isInteger(parsed["generation"]) && parsed["generation"] >= 1
          ? parsed["generation"]
          : null;
      const snapVal =
        typeof parsed["snapshot_parent"] === "string" && parsed["snapshot_parent"].length > 0
          ? parsed["snapshot_parent"]
          : null;
      const rawConfinementKind = parsed["confinement_kind"];
      let confinementKindVal: PrecheckConfinementKind | null = null;
      if (rawConfinementKind !== undefined && rawConfinementKind !== null) {
        if (
          rawConfinementKind === "seatbelt" ||
          rawConfinementKind === "bwrap" ||
          rawConfinementKind === "linux-subreaper" ||
          rawConfinementKind === "scope-flock" ||
          rawConfinementKind === "custom" ||
          rawConfinementKind === "none"
        ) {
          confinementKindVal = rawConfinementKind;
        } else {
          blocked.push({
            runId,
            recordPaths: [filePath],
            snapshotParent: snapVal,
            reason: `invalid_confinement_kind:${String(rawConfinementKind)}`,
          });
          continue;
        }
      }
      const expectedCustodyTag = buildSeatbeltCustodyTag(runId);
      const rawCustodyTag = parsed["custody_tag"];
      let custodyTagVal: string | null = null;
      if (rawCustodyTag !== undefined && rawCustodyTag !== null) {
        if (typeof rawCustodyTag !== "string" || rawCustodyTag !== expectedCustodyTag) {
          blocked.push({
            runId,
            recordPaths: [filePath],
            snapshotParent: snapVal,
            reason: `invalid_custody_tag:${runId}`,
          });
          continue;
        }
        custodyTagVal = rawCustodyTag;
      }
      if (confinementKindVal === "seatbelt" && custodyTagVal !== expectedCustodyTag) {
        blocked.push({
          runId,
          recordPaths: [filePath],
          snapshotParent: snapVal,
          reason: `missing_seatbelt_custody_tag:${runId}`,
        });
        continue;
      }

      const existing = grouped.get(runId);
      if (existing) {
        existing.recordPaths.push(filePath);
        if (sub === "pending-cleanup") existing.fromPendingCleanup = true;
        const mergeField = <T extends string | number>(
          field: string,
          cur: T | null,
          next: T | null,
          assign: (v: T) => void,
        ): void => {
          if (next === null) return;
          if (cur === null) {
            assign(next);
          } else if (cur !== next && existing.custodyError === null) {
            existing.custodyError = `conflicting_identity_field:${field}:${runId}`;
          }
        };
        mergeField("pgid", existing.pgid, pgidVal, (v) => {
          existing.pgid = v;
        });
        mergeField("launcher_pid", existing.launcherPid, launcherPidVal, (v) => {
          existing.launcherPid = v;
        });
        mergeField("launcher_start_time", existing.launcherStartTime, startTimeVal, (v) => {
          existing.launcherStartTime = v;
        });
        mergeField("supervisor_pid", existing.supervisorPid, supervisorPidVal, (v) => {
          existing.supervisorPid = v;
        });
        mergeField("supervisor_start_time", existing.supervisorStartTime, supervisorStartVal, (v) => {
          existing.supervisorStartTime = v;
        });
        mergeField("subreaper_pid", existing.subreaperPid, subreaperPidVal, (v) => {
          existing.subreaperPid = v;
        });
        mergeField("subreaper_start_time", existing.subreaperStartTime, subreaperStartVal, (v) => {
          existing.subreaperStartTime = v;
        });
        mergeField("worker_pgid", existing.workerPgid, workerPgidVal, (v) => {
          existing.workerPgid = v;
        });
        mergeField("worker_start_time", existing.workerStartTime, workerStartVal, (v) => {
          existing.workerStartTime = v;
        });
        mergeField("reap_token_sha256", existing.reapTokenSha256, reapTokenSha256Val, (v) => {
          existing.reapTokenSha256 = v;
        });
        mergeField("gate_phase", existing.gatePhase, gatePhaseVal, (v) => {
          existing.gatePhase = v;
        });
        mergeField("generation", existing.generation, generationVal, (v) => {
          existing.generation = v;
        });
        if (existing.snapshotParent === null && snapVal !== null) existing.snapshotParent = snapVal;
        if (confinementKindVal !== null) {
          if (existing.confinementKind === null) {
            existing.confinementKind = confinementKindVal;
          } else if (existing.confinementKind !== confinementKindVal) {
            existing.custodyError = `conflicting_confinement_kind:${existing.confinementKind}:${confinementKindVal}`;
          }
        }
        if (custodyTagVal !== null) {
          if (existing.custodyTag === null) {
            existing.custodyTag = custodyTagVal;
          } else if (existing.custodyTag !== custodyTagVal) {
            existing.custodyError = `conflicting_custody_tag:${runId}`;
          }
        }
      } else {
        grouped.set(runId, {
          runId,
          pgid: pgidVal,
          launcherPid: launcherPidVal,
          launcherStartTime: startTimeVal,
          supervisorPid: supervisorPidVal,
          supervisorStartTime: supervisorStartVal,
          subreaperPid: subreaperPidVal,
          subreaperStartTime: subreaperStartVal,
          workerPgid: workerPgidVal,
          workerStartTime: workerStartVal,
          reapTokenSha256: reapTokenSha256Val,
          gatePhase: gatePhaseVal,
          generation: generationVal,
          leaseLockPath: null,
          snapshotParent: snapVal,
          confinementKind: confinementKindVal,
          custodyTag: custodyTagVal,
          custodyError: null,
          fromPendingCleanup: sub === "pending-cleanup",
          fromProtectedOnly: false,
          recordPaths: [filePath],
        });
      }
    }
  }
  }

  // R18-01 (A2 C2): Take the UNION of run IDs from writable `dataDir` AND protected `<custodyStateDir>/reap-trust`.
  // When a protected custody record exists without any writable record, synthesize the recovery entry directly from
  // the authoritative protected record so recovery runs full identity + drain verification and blocks if unconfirmed!
  for (const [runId, trustRec] of protectedTrustRecords.entries()) {
    if (!grouped.has(runId)) {
      grouped.set(runId, {
        runId,
        pgid: trustRec.pgid,
        launcherPid: trustRec.launcherPid,
        launcherStartTime: trustRec.launcherStartTime,
        supervisorPid: trustRec.supervisorPid,
        supervisorStartTime: trustRec.supervisorStartTime,
        subreaperPid: trustRec.subreaperPid,
        subreaperStartTime: trustRec.subreaperStartTime,
        workerPgid: trustRec.workerPgid,
        workerStartTime: trustRec.workerStartTime,
        reapTokenSha256: trustRec.reapTokenSha256,
        gatePhase: trustRec.gatePhase,
        generation: trustRec.generation,
        leaseLockPath: null,
        snapshotParent: trustRec.snapshotParent,
        confinementKind: trustRec.confinementKind,
        custodyTag: null,
        custodyError: null,
        fromPendingCleanup: false,
        fromProtectedOnly: true,
        recordPaths: [],
      });
    }
  }
  if (discoveredTrustDir !== null) {
    for (const sealRunId of protectedSealRunIds) {
      if (protectedTrustRecords.has(sealRunId) || invalidProtectedRunIds.has(sealRunId)) {
        continue;
      }
      const writableEntry = grouped.get(sealRunId);
      if (writableEntry) {
        writableEntry.custodyError =
          writableEntry.custodyError ?? `subreaper_custody_trust_record_missing_with_dispatch_seal:${sealRunId}`;
        continue;
      }
      const sealCheck = readTokenDispatchedSeal(discoveredTrustDir, sealRunId);
      if (sealCheck.status === "ok") {
        // Orphan seal left after `<runId>.json` was already unlinked & fsynced during final retirement: clean up idempotently.
        try {
          unlinkSync(join(discoveredTrustDir, `${sealRunId}${TOKEN_DISPATCHED_SEAL_SUFFIX}`));
          fsyncStateDirStrict(discoveredTrustDir);
        } catch (err) {
          if (errorCodeOf(err) !== "ENOENT") {
            blocked.push({
              runId: sealRunId,
              recordPaths: [join(discoveredTrustDir, `${sealRunId}${TOKEN_DISPATCHED_SEAL_SUFFIX}`)],
              snapshotParent: null,
              reason: `orphan_dispatch_seal_cleanup_failed:${errorCodeOf(err)}`,
            });
          }
        }
      } else if (sealCheck.status === "invalid") {
        blocked.push({
          runId: sealRunId,
          recordPaths: [join(discoveredTrustDir, `${sealRunId}${TOKEN_DISPATCHED_SEAL_SUFFIX}`)],
          snapshotParent: null,
          reason: `subreaper_token_dispatch_seal_invalid:${sealCheck.reason}:${sealRunId}`,
        });
      }
    }
  }

  // Detect cross-record snapshot_parent conflicts across ALL active & pending entries BEFORE any deletion (A1-C2).
  const snapshotOwners = new Map<string, Set<string>>();
  for (const entry of grouped.values()) {
    if (!entry.snapshotParent) continue;
    let key = resolve(entry.snapshotParent);
    try {
      key = realpathSync(entry.snapshotParent);
    } catch {
      // use resolved path
    }
    const owners = snapshotOwners.get(key) ?? new Set<string>();
    owners.add(entry.runId);
    snapshotOwners.set(key, owners);
  }

  const signalGroup = ops.signalGroup ?? DEFAULT_PROCESS_GROUP_OPS.signalGroup;
  const signalLeader = ops.signalLeader ?? DEFAULT_PROCESS_GROUP_OPS.signalLeader;
  const signalDesc = ops.signalDescendant ?? ((pid: number, sig: "SIGKILL" | 0) => procKill(pid, sig));
  const scanFn = ops.scanRunIdDescendants ?? defaultScanRunIdDescendants;
  const verifyFn = ops.verifyDescendantIdentity ?? defaultVerifyDescendantIdentity;
  const verifyCustodyFn = ops.verifySeatbeltCustody ?? defaultVerifySeatbeltCustody;
  const inspectGroupFn = ops.inspectProcessGroup ?? defaultInspectProcessGroup;
  const getStartTimeFn = ops.getProcessStartTime ?? defaultGetProcessStartTime;
  const getPgidFn = ops.getProcessPgid ?? defaultGetProcessPgid;
  const removeSnapFn = ops.removeSnapshotParent ?? removeReadOnlyTree;
  const maxWaitMs = ops.maxWaitMs ?? PGROUP_WAIT_MAX_MS;
  const pollMs = ops.pollMs ?? PGROUP_POLL_MS;

  const canonicalActiveDir = canonicalRoot !== null ? join(canonicalRoot, "cli", "active-precheck") : null;
  for (const entry of grouped.values()) {
    // Supervisor lease check (R6-01 / R7-01 / A1-C1 / A2-1):
    // - Derive lock path ONLY inside anchored `canonicalActiveDir` using validated `runId`.
    // - Non-blocking O_RDONLY | O_NOFOLLOW | O_NONBLOCK + fstat isFile/uid/(dev,ino) prevents FIFO hangs & escapes.
    let releaseRecoveryLease: ((unlinkLock: boolean) => void) | null = null;
    const scopeLeaseRef: { release: ((unlinkScope: boolean) => void) | null } = { release: null };
    const leaseRes =
      canonicalActiveDir !== null
        ? tryAcquireRecoveryLeaseOnLockFile(canonicalActiveDir, entry.runId)
        : ({ status: "missing" } as const);
    if (leaseRes.status === "held_by_active") {
      if (!entry.fromPendingCleanup) {
        activeSkipped.push(entry.runId);
      } else {
        blocked.push({
          runId: entry.runId,
          recordPaths: entry.recordPaths,
          snapshotParent: entry.snapshotParent,
          reason: `pending_cleanup_lease_still_held:${entry.runId}`,
        });
      }
      continue;
    }
    if (leaseRes.status === "error") {
      blocked.push({
        runId: entry.runId,
        recordPaths: entry.recordPaths,
        snapshotParent: entry.snapshotParent,
        reason: leaseRes.reason,
      });
      continue;
    }
    if (leaseRes.status === "acquired") {
      releaseRecoveryLease = leaseRes.release;
    } else if (!entry.fromPendingCleanup && leaseRes.status === "missing" && entry.supervisorPid !== null) {
      // Record declared a supervisor_pid without a lock file: verify supervisor is actually dead before touching!
      const liveStart = getStartTimeFn(entry.supervisorPid);
      if (
        liveStart !== null &&
        (entry.supervisorStartTime === null || liveStart === entry.supervisorStartTime)
      ) {
        blocked.push({
          runId: entry.runId,
          recordPaths: entry.recordPaths,
          snapshotParent: entry.snapshotParent,
          reason: `missing_lease_lock_for_live_supervisor:${entry.supervisorPid}`,
        });
        continue;
      }
    }

    if (entry.custodyError) {
      blocked.push({
        runId: entry.runId,
        recordPaths: entry.recordPaths,
        snapshotParent: entry.snapshotParent,
        reason: entry.custodyError,
      });
      releaseRecoveryLease?.(false);
      continue;
    }

    // R16-01 / R17-03 / R18-01 (A1 C1 / A2 C2, C3): ALWAYS probe the protected authoritative custody record FIRST
    // BEFORE branching on writable `dataDir`'s `confinement_kind` or sending ANY termination signal!
    // - Authoritative `confinement_kind` comes from `<custodyStateDir>/reap-trust/<runId>.json` FIRST.
    // - If the authoritative record is corrupt/missing `confinement_kind`, or writable `confinement_kind`
    //   disagrees with (or omits) the authoritative kind -> fail closed immediately (0 signals, preserve all!).
    // - Same-gen pre-release crash recovery uses `<runId>.token_dispatched.seal` inside `reap-trust`:
    //   * Gen 1 `ready` without dispatch seal -> verify supervisor exited (`0` target execs) & retire cleanly;
    //   * Gen 2 `gate1_subreaper` without dispatch seal (lagging or same-gen) -> verify supervisor & subreaper exited (`0` target execs) & retire cleanly;
    //   * Once `<runId>.token_dispatched.seal` exists (or Gen 3+ / legacy) -> STRICTLY require valid signed `.reaped` receipt!
    let verifiedSubreaperTrustRec: SubreaperCustodyTrustRecord | null = null;
    let effectiveConfinementKind: PrecheckConfinementKind | null = entry.confinementKind;
    let isPreDispatchReady = false;
    let isPreDispatchGate1 = false;
    const hasConfiguredCustodyDir =
      typeof ops.custodyStateDir === "string" && ops.custodyStateDir.trim().length > 0;
    const recoveryTrustDir = discoveredTrustDir;
    if (hasConfiguredCustodyDir && !recoveryTrustDir) {
      blocked.push({
        runId: entry.runId,
        recordPaths: entry.recordPaths,
        snapshotParent: entry.snapshotParent,
        reason: `subreaper_custody_trust_root_unavailable:${entry.runId}`,
      });
      releaseRecoveryLease?.(false);
      continue;
    }
    const trustLookup: CustodyTrustRecordLookup =
      recoveryTrustDir !== null
        ? protectedTrustRecords.has(entry.runId)
          ? { status: "ok", record: protectedTrustRecords.get(entry.runId)! }
          : readCustodyTrustRecord(recoveryTrustDir, entry.runId)
        : { status: "missing" };
    if (trustLookup.status === "invalid") {
      blocked.push({
        runId: entry.runId,
        recordPaths: entry.recordPaths,
        snapshotParent: entry.snapshotParent,
        reason: `subreaper_custody_trust_record_invalid:${trustLookup.reason}:${entry.runId}`,
      });
      releaseRecoveryLease?.(false);
      continue;
    }
    if (trustLookup.status === "ok") {
      const trustRec = trustLookup.record;
      if (!entry.fromProtectedOnly && (entry.confinementKind === null || entry.confinementKind !== trustRec.confinementKind)) {
        blocked.push({
          runId: entry.runId,
          recordPaths: entry.recordPaths,
          snapshotParent: entry.snapshotParent,
          reason: `custody_confinement_kind_tampered:${entry.runId}`,
        });
        releaseRecoveryLease?.(false);
        continue;
      }
      effectiveConfinementKind = trustRec.confinementKind;
      if (effectiveConfinementKind !== "linux-subreaper") {
        blocked.push({
          runId: entry.runId,
          recordPaths: entry.recordPaths,
          snapshotParent: entry.snapshotParent,
          reason: `unsupported_authoritative_confinement_kind:${effectiveConfinementKind}:${entry.runId}`,
        });
        releaseRecoveryLease?.(false);
        continue;
      }
      if (!entry.fromProtectedOnly) {
        const baseMismatch =
          entry.runId !== trustRec.runId ||
          entry.reapTokenSha256 !== trustRec.reapTokenSha256 ||
          (trustRec.launcherPid !== null && entry.launcherPid !== trustRec.launcherPid) ||
          (trustRec.pgid !== null && entry.pgid !== trustRec.pgid) ||
          (trustRec.launcherStartTime !== null && entry.launcherStartTime !== trustRec.launcherStartTime) ||
          (trustRec.supervisorPid !== null && entry.supervisorPid !== trustRec.supervisorPid) ||
          (trustRec.supervisorStartTime !== null && entry.supervisorStartTime !== trustRec.supervisorStartTime);
        const exactGateMatch =
          entry.subreaperPid === trustRec.subreaperPid &&
          entry.subreaperStartTime === trustRec.subreaperStartTime &&
          entry.workerPgid === trustRec.workerPgid &&
          entry.workerStartTime === trustRec.workerStartTime;
        const isInterruptedGate1Lag =
          trustRec.gatePhase === "gate1_subreaper" &&
          trustRec.generation === 2 &&
          trustRec.previousGeneration === 1 &&
          trustRec.subreaperPid !== null &&
          trustRec.subreaperStartTime !== null &&
          trustRec.workerPgid === null &&
          trustRec.workerStartTime === null &&
          (entry.gatePhase === null || entry.gatePhase === "ready") &&
          (entry.generation === null || entry.generation === 1) &&
          entry.subreaperPid === null &&
          entry.subreaperStartTime === null &&
          entry.workerPgid === null &&
          entry.workerStartTime === null;
        const isInterruptedGate2Lag =
          trustRec.gatePhase === "gate2_worker" &&
          trustRec.generation === 3 &&
          trustRec.previousGeneration === 2 &&
          trustRec.subreaperPid !== null &&
          trustRec.subreaperStartTime !== null &&
          trustRec.workerPgid !== null &&
          trustRec.workerStartTime !== null &&
          (entry.gatePhase === null || entry.gatePhase === "gate1_subreaper") &&
          (entry.generation === null || entry.generation === 2) &&
          entry.subreaperPid === trustRec.subreaperPid &&
          entry.subreaperStartTime === trustRec.subreaperStartTime &&
          entry.workerPgid === null &&
          entry.workerStartTime === null;
        if (baseMismatch || (!exactGateMatch && !isInterruptedGate1Lag && !isInterruptedGate2Lag)) {
          blocked.push({
            runId: entry.runId,
            recordPaths: entry.recordPaths,
            snapshotParent: entry.snapshotParent,
            reason: `subreaper_custody_record_tampered:${entry.runId}`,
          });
          releaseRecoveryLease?.(false);
          continue;
        }
      }
      const dispatchSealLookup: TokenDispatchedSealLookup =
        recoveryTrustDir !== null ? readTokenDispatchedSeal(recoveryTrustDir, entry.runId) : { status: "missing" };
      if (dispatchSealLookup.status === "invalid") {
        blocked.push({
          runId: entry.runId,
          recordPaths: entry.recordPaths,
          snapshotParent: entry.snapshotParent,
          reason: `subreaper_token_dispatch_seal_invalid:${dispatchSealLookup.reason}:${entry.runId}`,
        });
        releaseRecoveryLease?.(false);
        continue;
      }
      if (dispatchSealLookup.status === "ok") {
        const sealRec = dispatchSealLookup.record;
        if (
          sealRec.reapTokenSha256 !== trustRec.reapTokenSha256 ||
          (trustRec.subreaperPid !== null && sealRec.subreaperPid !== trustRec.subreaperPid) ||
          (trustRec.subreaperStartTime !== null && sealRec.subreaperStartTime !== trustRec.subreaperStartTime)
        ) {
          blocked.push({
            runId: entry.runId,
            recordPaths: entry.recordPaths,
            snapshotParent: entry.snapshotParent,
            reason: `subreaper_token_dispatch_seal_mismatch:${entry.runId}`,
          });
          releaseRecoveryLease?.(false);
          continue;
        }
      }
      const tokenDispatched = dispatchSealLookup.status === "ok";
      isPreDispatchReady =
        !tokenDispatched &&
        trustRec.gatePhase === "ready" &&
        trustRec.generation === 1 &&
        trustRec.subreaperPid === null &&
        trustRec.subreaperStartTime === null &&
        trustRec.workerPgid === null &&
        trustRec.workerStartTime === null;
      isPreDispatchGate1 =
        !tokenDispatched &&
        trustRec.gatePhase === "gate1_subreaper" &&
        trustRec.generation === 2 &&
        trustRec.subreaperPid !== null &&
        trustRec.subreaperStartTime !== null &&
        trustRec.workerPgid === null &&
        trustRec.workerStartTime === null;
      verifiedSubreaperTrustRec = trustRec;
    } else if (entry.confinementKind === "linux-subreaper") {
      blocked.push({
        runId: entry.runId,
        recordPaths: entry.recordPaths,
        snapshotParent: entry.snapshotParent,
        reason: `subreaper_custody_trust_root_unavailable:${entry.runId}`,
      });
      releaseRecoveryLease?.(false);
      continue;
    }

    try {
      const deadline = Date.now() + maxWaitMs;
      let confirmed = false;
      let failureReason = "pending_cleanup_unconfirmed";
      let lastSignalError: string | null = null;
      let stepKilledProcess = false;

      const killVerifiedDescendants = (pids: readonly number[], pidStartTimes?: Readonly<Record<number, string>>) => {
        for (const pid of pids) {
          const expectedStart = pidStartTimes?.[pid] ?? null;
          const idState = normalizeIdentityResult(verifyFn(pid, entry.runId, expectedStart));
          if (idState !== "match") continue;
          // Signal ONLY the individually re-verified PID — NEVER blind-signal -pid group (R6-01 / A1-C3).
          try {
            signalDesc(pid, "SIGKILL");
            stepKilledProcess = true;
          } catch (err) {
            const code = errorCodeOf(err);
            if (code !== "ESRCH") lastSignalError = lastSignalError ?? code;
          }
        }
      };

      const killVerifiedCustodyDescendants = (
        pids: readonly number[],
        pidStartTimes?: Readonly<Record<number, string>>,
      ) => {
        for (const pid of pids) {
          const expectedStart = pidStartTimes?.[pid] ?? null;
          const idState = verifyCustodyFn(pid, entry.runId, expectedStart);
          if (idState === "unverified") {
            failureReason = `custody_identity_unverified:${pid}`;
            continue;
          }
          if (idState !== "match") continue;
          try {
            signalDesc(pid, "SIGKILL");
            stepKilledProcess = true;
          } catch (err) {
            const code = errorCodeOf(err);
            if (code !== "ESRCH") lastSignalError = lastSignalError ?? code;
          }
        }
      };

      const probeGroupZero = (pgid: number): "gone" | "alive" | "error" => {
        try {
          signalGroup(pgid, 0);
          return "alive";
        } catch (err) {
          const code = errorCodeOf(err);
          if (code === "ESRCH") return "gone";
          lastSignalError = code;
          return "error";
        }
      };

      const runStep = (): "confirmed" | "retry" | "unverified" | "permanent_unverified" => {
        stepKilledProcess = false;
        // Condition (a): verify launcher status
        let launcherCleared = true;
        let launcherVerifiedInPgid = false;
        if (entry.launcherPid !== null) {
          const launcherId = normalizeIdentityResult(
            verifyFn(entry.launcherPid, entry.runId, entry.launcherStartTime),
          );
          if (launcherId === "match") {
            launcherCleared = false;
            const actualPgid = getPgidFn(entry.launcherPid);
            if (entry.pgid !== null && actualPgid === entry.pgid) {
              launcherVerifiedInPgid = true;
              try {
                signalGroup(entry.pgid, "SIGKILL");
                stepKilledProcess = true;
              } catch (err) {
                const code = errorCodeOf(err);
                if (code !== "ESRCH") lastSignalError = lastSignalError ?? code;
              }
            }
            if (signalLeader) {
              try {
                signalLeader(entry.launcherPid, "SIGKILL");
                stepKilledProcess = true;
              } catch (err) {
                const code = errorCodeOf(err);
                if (code !== "ESRCH") lastSignalError = lastSignalError ?? code;
              }
            }
          } else if (launcherId === "unverified") {
            launcherCleared = false;
            failureReason = `launcher_identity_unverified:${entry.launcherPid}`;
          }
        }

        // Condition (b): independent kernel PGID emptiness & group-membership check (R6-01 / A1-C3 / A2-2)
        let pgroupCleared = true;
        if (entry.pgid !== null) {
          const pgProbe = probeGroupZero(entry.pgid);
          if (pgProbe === "error") {
            pgroupCleared = false;
            failureReason = `pgroup_probe_error:${lastSignalError ?? "unknown"}`;
          } else if (pgProbe === "alive") {
            const grp = inspectGroupFn(entry.pgid, entry.runId);
            if (grp.status === "unverified") {
              pgroupCleared = false;
              failureReason = `pgroup_members_unverified:${grp.reason}`;
            } else if (grp.status === "empty") {
              // Kernel kill(-pgid, 0) returned alive while member scan returned empty -> retry (never assume empty)
              pgroupCleared = false;
              failureReason = "pgroup_still_alive";
            } else {
              const hasTaggedMember = grp.members.some((m) => m.tagged);
              if (hasTaggedMember || launcherVerifiedInPgid) {
                pgroupCleared = false;
                try {
                  signalGroup(entry.pgid, "SIGKILL");
                  stepKilledProcess = true;
                } catch (err) {
                  const code = errorCodeOf(err);
                  if (code !== "ESRCH") lastSignalError = lastSignalError ?? code;
                }
                failureReason = `pgroup_still_alive:${grp.members.map((m) => m.pid).join(",")}`;
              } else if (isProvablyUnrelatedPgidReuse(entry.pgid, grp.members, entry.launcherStartTime)) {
                // Provably unrelated newer process group reusing pgid: 0 signals sent!
                pgroupCleared = true;
              } else {
                // Untagged live member(s) still present in original pgid (e.g., child cleared env after launcher exit):
                // MUST NOT blind-signal -pgid AND MUST NOT confirm empty!
                pgroupCleared = false;
                failureReason = `pgroup_untagged_members_alive:${grp.members.map((m) => m.pid).join(",")}`;
              }
            }
          }
        }

        // Condition (c): UID envp scan confirms zero live tagged descendants.
        // R20-01 (A1 #1 + A2 #1): NEVER return early when env scan is unverified or finds live PIDs —
        // ALWAYS execute the independent OS process-custody scan in Condition (e) on every pass so
        // detached env-cleared descendants are still reaped while preserving unconfirmed fail-closed status!
        const scan = normalizeScanResult(scanFn(entry.runId));
        let envScanFailureReason: string | null = null;
        if (scan.status === "unverified") {
          if (Array.isArray(scan.matchedPids) && scan.matchedPids.length > 0) {
            killVerifiedDescendants(scan.matchedPids, scan.matchedPidStartTimes);
          }
          envScanFailureReason = `descendant_scan_unverified:${scan.reason}`;
        } else if (scan.status === "alive_found") {
          killVerifiedDescendants(scan.pids, scan.pidStartTimes);
          envScanFailureReason = `escaped_descendants_alive:${scan.pids.join(",")}`;
        }

        // Condition (d): inherited LOCK_SH run-scope proof (`<runId>.scope`, R7-01 / R8-02 / A1 C2 / A2 #1)
        // Missing `.scope` (ENOENT) MUST fail closed (NEVER treat missing `.scope` as cleared!).
        let scopeCleared = true;
        if (scan.status !== "confirmed_empty") {
          scopeCleared = false;
        } else if (!scopeLeaseRef.release) {
          const scopeRes =
            canonicalActiveDir !== null
              ? tryAcquireRunScopeExclusive(canonicalActiveDir, `${entry.runId}.scope`)
              : ({ status: "missing" } as const);
          if (scopeRes.status === "held_by_active") {
            scopeCleared = false;
            failureReason = `run_scope_descendants_alive:${entry.runId}`;
          } else if (scopeRes.status === "missing") {
            scopeCleared = false;
            if (failureReason === "pending_cleanup_unconfirmed") {
              failureReason = `run_scope_missing:${entry.runId}`;
            }
          } else if (scopeRes.status === "error") {
            scopeCleared = false;
            failureReason = `run_scope_error:${scopeRes.reason}`;
          } else if (scopeRes.status === "acquired") {
            scopeLeaseRef.release = scopeRes.release;
          }
        }

        // Condition (e): independent OS process-custody proof (R8-02 / R9-03 / R10-05 / A1 C5 / A2 #3).
        // Unrevocable across setsid(), close(all fds), chdir('/'), and empty-env execve().
        let custodyCleared = false;
        const shouldScanCustody =
          effectiveConfinementKind === "seatbelt" ||
          entry.custodyTag !== null ||
          ops?.scanSeatbeltCustodyDescendants !== undefined;
        if (shouldScanCustody) {
          const expectedTag = buildSeatbeltCustodyTag(entry.runId);
          if (effectiveConfinementKind === "seatbelt" && entry.custodyTag !== expectedTag) {
            custodyCleared = false;
            if (envScanFailureReason !== null) {
              failureReason = `${envScanFailureReason}:missing_seatbelt_custody_tag:${entry.runId}`;
            } else if (failureReason === "pending_cleanup_unconfirmed") {
              failureReason = `missing_seatbelt_custody_tag:${entry.runId}`;
            }
            if (scopeLeaseRef.release) {
              scopeLeaseRef.release(false);
              scopeLeaseRef.release = null;
            }
            return "unverified";
          }
          const custodyScanFn = ops?.scanSeatbeltCustodyDescendants ?? defaultScanSeatbeltCustodyDescendants;
          const custodyScan = custodyScanFn(
            entry.runId,
            entry.launcherStartTime ? { minStartTime: entry.launcherStartTime } : {},
          );
          if (custodyScan.status === "unverified") {
            custodyCleared = false;
            const hasAttributedMatches =
              Array.isArray(custodyScan.matchedPids) && custodyScan.matchedPids.length > 0;
            if (hasAttributedMatches) {
              // R19-02 (A1 C2 + A2 C3): Reap positively-attributed matchedPids (verified via verifySeatbeltCustody)
              // BEFORE preserving overall unverified fail-closed status alongside foreign ambiguous PIDs!
              killVerifiedCustodyDescendants(custodyScan.matchedPids!, custodyScan.matchedPidStartTimes);
            }
            const custodyReason = `custody_scan_unverified:${custodyScan.reason}`;
            failureReason = envScanFailureReason ? `${envScanFailureReason}:${custodyReason}` : custodyReason;
            if (scopeLeaseRef.release) {
              scopeLeaseRef.release(false);
              scopeLeaseRef.release = null;
            }
            return hasAttributedMatches || stepKilledProcess ? "retry" : "unverified";
          }
          if (custodyScan.status === "alive_found") {
            custodyCleared = false;
            killVerifiedCustodyDescendants(custodyScan.pids, custodyScan.pidStartTimes);
            const custodyReason = `custody_descendants_alive:${custodyScan.pids.join(",")}`;
            failureReason = envScanFailureReason ? `${envScanFailureReason}:${custodyReason}` : custodyReason;
            if (scopeLeaseRef.release) {
              scopeLeaseRef.release(false);
              scopeLeaseRef.release = null;
            }
            return "retry";
          }
          custodyCleared = true;
        } else if (effectiveConfinementKind === "bwrap" || effectiveConfinementKind === "custom") {
          custodyCleared = true;
        } else if (effectiveConfinementKind === "scope-flock") {
          // R13-04 (A1 #2 / A2 #4 / Q-C7-UNCONFINED-NO-KERNEL-CUSTODY):
          // `.scope` flock + PGID + envp scan alone cannot prove an escaped setsid() + FD-closing +
          // env-stripping descendant is gone on platforms without kernel process custody.
          // Visible descendants are still reaped above, then recovery fails closed!
          custodyCleared = false;
          if (envScanFailureReason !== null) {
            failureReason = envScanFailureReason;
          } else if (failureReason === "pending_cleanup_unconfirmed") {
            failureReason = `scope_flock_no_kernel_custody:${entry.runId}`;
          }
          if (scopeLeaseRef.release) {
            scopeLeaseRef.release(false);
            scopeLeaseRef.release = null;
          }
          return launcherCleared && pgroupCleared && scan.status === "confirmed_empty" && scopeCleared
            ? "permanent_unverified"
            : scan.status === "unverified" && !stepKilledProcess
              ? "unverified"
              : "retry";
        } else if (effectiveConfinementKind === "linux-subreaper") {
          // R16-01 (A1 #1 / A2 #2): Authoritative custody trust record was ALREADY validated & cross-checked
          // against ALL writable identity fields BEFORE any signal in Condition (a)-(e). Use ONLY verified
          // authoritative fields here and verify live OS process-group membership before any termination signal.
          if (!verifiedSubreaperTrustRec) {
            custodyCleared = false;
            if (failureReason === "pending_cleanup_unconfirmed") {
              failureReason = `subreaper_custody_trust_root_unavailable:${entry.runId}`;
            }
            if (scopeLeaseRef.release) {
              scopeLeaseRef.release(false);
              scopeLeaseRef.release = null;
            }
            return "permanent_unverified";
          }
          const authWorkerPgid = verifiedSubreaperTrustRec.workerPgid;
          const authWorkerStart = verifiedSubreaperTrustRec.workerStartTime;
          const authSubreaperPid = verifiedSubreaperTrustRec.subreaperPid;
          const authSubreaperStart = verifiedSubreaperTrustRec.subreaperStartTime;
          const authReapTokenSha256 = verifiedSubreaperTrustRec.reapTokenSha256;

          let workerPgroupCleared = true;
          if (authWorkerPgid !== null) {
            const curWorkerStart = authWorkerStart !== null ? getStartTimeFn(authWorkerPgid) : null;
            if (
              authWorkerStart !== null &&
              curWorkerStart !== null &&
              curWorkerStart === authWorkerStart &&
              getPgidFn(authWorkerPgid) === authWorkerPgid
            ) {
              const wGrpVerify = inspectGroupFn(authWorkerPgid, entry.runId);
              const leaderMismatchOrUnrelated =
                wGrpVerify.status === "unverified" ||
                (wGrpVerify.status === "members" &&
                  !wGrpVerify.members.some(
                    (m) => m.tagged || (m.pid === authWorkerPgid && (m.startTime === null || m.startTime === authWorkerStart)),
                  ) &&
                  isProvablyUnrelatedPgidReuse(authWorkerPgid, wGrpVerify.members, authWorkerStart));
              workerPgroupCleared = false;
              if (wGrpVerify.status === "unverified") {
                failureReason = `subreaper_worker_pgroup_unverified:${authWorkerPgid}`;
              } else if (leaderMismatchOrUnrelated) {
                workerPgroupCleared = true;
              } else {
                try {
                  signalGroup(authWorkerPgid, "SIGKILL");
                } catch (err) {
                  const code = errorCodeOf(err);
                  if (code !== "ESRCH") lastSignalError = lastSignalError ?? code;
                }
                failureReason = `subreaper_worker_alive:${authWorkerPgid}`;
              }
            } else {
              const wProbe = probeGroupZero(authWorkerPgid);
              if (wProbe === "alive") {
                const wGrp = inspectGroupFn(authWorkerPgid, entry.runId);
                if (wGrp.status === "members") {
                  const hasTagged = wGrp.members.some((m) => m.tagged);
                  if (hasTagged) {
                    workerPgroupCleared = false;
                    try {
                      signalGroup(authWorkerPgid, "SIGKILL");
                    } catch (err) {
                      const code = errorCodeOf(err);
                      if (code !== "ESRCH") lastSignalError = lastSignalError ?? code;
                    }
                    failureReason = `subreaper_worker_pgroup_alive:${authWorkerPgid}`;
                  } else if (!isProvablyUnrelatedPgidReuse(authWorkerPgid, wGrp.members, authWorkerStart ?? entry.launcherStartTime)) {
                    // Unrelated reused worker PGID receives 0 signals; ambiguous untagged member stays unconfirmed
                    if (curWorkerStart === null || curWorkerStart === authWorkerStart) {
                      workerPgroupCleared = false;
                      failureReason = `subreaper_worker_pgroup_unverified:${authWorkerPgid}`;
                    }
                  }
                }
              }
            }
          }

          if (isPreDispatchReady || isPreDispatchGate1) {
            const authSupervisorPid = verifiedSubreaperTrustRec.supervisorPid;
            const authSupervisorStart = verifiedSubreaperTrustRec.supervisorStartTime;
            if (authSupervisorPid === null) {
              custodyCleared = false;
              if (failureReason === "pending_cleanup_unconfirmed") {
                failureReason = `subreaper_supervisor_identity_missing:${entry.runId}`;
              }
              if (scopeLeaseRef.release) {
                scopeLeaseRef.release(false);
                scopeLeaseRef.release = null;
              }
              return "permanent_unverified";
            }
            const curSupStart = getStartTimeFn(authSupervisorPid);
            if (curSupStart !== null && (authSupervisorStart === null || curSupStart === authSupervisorStart)) {
              custodyCleared = false;
              failureReason = `subreaper_supervisor_still_alive:${authSupervisorPid}`;
              if (scopeLeaseRef.release) {
                scopeLeaseRef.release(false);
                scopeLeaseRef.release = null;
              }
              return "retry";
            }
          }

          if (isPreDispatchReady) {
            // R18-01 (A1 C1): Both protected & writable Gen 1 `ready` records (or protected-only Gen 1 `ready`)
            // were persisted before any subreaper was recorded and before any release token was dispatched (`0` target execs).
            // Once supervisor, launcher, PGID, envp, and `.scope` are all confirmed exited/empty, retire cleanly!
            custodyCleared = true;
          } else if (authSubreaperPid !== null && authSubreaperStart !== null) {
            const curSubStart = getStartTimeFn(authSubreaperPid);
            if (curSubStart !== null && curSubStart === authSubreaperStart) {
              // Verified live subreaper still running after supervisor crash -> ask it to reap via SIGTERM!
              try {
                procKill(authSubreaperPid, "SIGTERM");
              } catch (err) {
                const code = errorCodeOf(err);
                if (code !== "ESRCH") lastSignalError = lastSignalError ?? code;
              }
              custodyCleared = false;
              failureReason = `subreaper_still_reaping:${authSubreaperPid}`;
              if (scopeLeaseRef.release) {
                scopeLeaseRef.release(false);
                scopeLeaseRef.release = null;
              }
              return "retry";
            }
            // Subreaper exited (or PID was reused -> 0 signals sent!).
            // R18-01 (A1 C1 / A2 C3): If `isPreDispatchGate1` is true, `<runId>.token_dispatched.seal` was NEVER
            // persisted so `subreaper_persisted:<reapTokenSecret>` was NEVER sent to the subreaper pipe (`0` target
            // executions, `0` impossible post-token receipt demanded). Confirming supervisor + subreaper exit and
            // empty launcher/PGID/envp/.scope retires cleanly!
            if (isPreDispatchGate1 && workerPgroupCleared) {
              custodyCleared = true;
            } else {
              const reapedRead =
                canonicalActiveDir !== null
                  ? readRegularFileNoFollow(
                      join(canonicalActiveDir, `${entry.runId}.reaped`),
                      4096,
                      canonicalActiveDir,
                    )
                  : ({ ok: false, code: "enoent" } as const);
              const hasDurableReapReceipt =
                reapedRead.ok &&
                verifyAuthenticatedReapReceipt(reapedRead.bytes.toString("utf8"), authReapTokenSha256);
              if (hasDurableReapReceipt && workerPgroupCleared) {
                custodyCleared = true;
              } else if (!workerPgroupCleared) {
                custodyCleared = false;
                if (scopeLeaseRef.release) {
                  scopeLeaseRef.release(false);
                  scopeLeaseRef.release = null;
                }
                return "retry";
              } else {
                custodyCleared = false;
                if (failureReason === "pending_cleanup_unconfirmed") {
                  failureReason = reapedRead.ok
                    ? `subreaper_reap_token_invalid:${entry.runId}`
                    : `subreaper_custody_lost_on_crash:${entry.runId}`;
                }
                if (scopeLeaseRef.release) {
                  scopeLeaseRef.release(false);
                  scopeLeaseRef.release = null;
                }
                return "unverified";
              }
            }
          } else {
            custodyCleared = false;
            if (failureReason === "pending_cleanup_unconfirmed") {
              failureReason = `subreaper_custody_lost_on_crash:${entry.runId}`;
            }
            if (scopeLeaseRef.release) {
              scopeLeaseRef.release(false);
              scopeLeaseRef.release = null;
            }
            return "unverified";
          }
        } else {
          // R10-05 (A1 C5 / A2 #3): recovery record lacked an independent process-custody boundary ("none" or null).
          // A setsid() + env-strip + fd-close descendant is unobservable to PGID/envp/.scope scans -> fail closed!
          custodyCleared = false;
          if (envScanFailureReason !== null) {
            failureReason = envScanFailureReason;
          } else if (failureReason === "pending_cleanup_unconfirmed") {
            failureReason = `unsandboxed_custody_unverified:${entry.runId}`;
          }
          if (scopeLeaseRef.release) {
            scopeLeaseRef.release(false);
            scopeLeaseRef.release = null;
          }
          return launcherCleared && pgroupCleared && scan.status === "confirmed_empty" && scopeCleared
            ? "permanent_unverified"
            : scan.status === "unverified" && !stepKilledProcess
              ? "unverified"
              : "retry";
        }

        if (launcherCleared && pgroupCleared && scan.status === "confirmed_empty" && scopeCleared && custodyCleared) {
          return "confirmed";
        }
        if (scopeLeaseRef.release && (!launcherCleared || !pgroupCleared || scan.status !== "confirmed_empty" || !custodyCleared)) {
          scopeLeaseRef.release(false);
          scopeLeaseRef.release = null;
        }
        if (envScanFailureReason !== null) {
          failureReason =
            !launcherCleared &&
            failureReason !== "pending_cleanup_unconfirmed" &&
            !failureReason.includes(envScanFailureReason)
              ? `${failureReason}:${envScanFailureReason}`
              : envScanFailureReason;
        } else if (!launcherCleared && failureReason === "pending_cleanup_unconfirmed") {
          failureReason = lastSignalError ? `signal_error:${lastSignalError}` : `launcher_still_alive:${entry.launcherPid}`;
        }
        return scan.status === "unverified" && !stepKilledProcess ? "unverified" : "retry";
      };

      // Require 2 consecutive clean sweeps separated by a quiescence tick while holding `.scope` LOCK_EX
      // so PID handoff races across enumeration passes can never be mistaken for confirmed_empty (R9-03 / A2 #3).
      // R12-05: If a CPU-starved iteration succeeded in sending SIGKILL right as deadline elapsed, grant up to
      // 2 short post-kill verification sweeps (capped by deadline + 1500ms) so killed descendants are observed dead.
      let consecutiveClean = 0;
      let postKillGraceRemaining = 0;
      const postKillHardCap = deadline + 1_500;
      let step = runStep();
      if (step === "confirmed") {
        consecutiveClean = 1;
      } else if (step === "retry" && stepKilledProcess) {
        postKillGraceRemaining = 2;
      }
      while (
        !confirmed &&
        step !== "permanent_unverified" &&
        (Date.now() < deadline ||
          consecutiveClean === 1 ||
          (postKillGraceRemaining > 0 && Date.now() < postKillHardCap))
      ) {
        const usingPostKillGrace = Date.now() >= deadline && consecutiveClean !== 1 && postKillGraceRemaining > 0;
        if (usingPostKillGrace) {
          postKillGraceRemaining -= 1;
        }
        await new Promise<void>((r) => setTimeout(r, consecutiveClean === 1 ? Math.min(pollMs, 15) : pollMs));
        step = runStep();
        if (step === "confirmed") {
          consecutiveClean += 1;
          if (consecutiveClean >= 2) {
            confirmed = true;
            break;
          }
        } else if (step === "permanent_unverified") {
          break;
        } else {
          consecutiveClean = 0;
          if (step === "retry" && stepKilledProcess && !usingPostKillGrace) {
            postKillGraceRemaining = Math.max(postKillGraceRemaining, 2);
          }
          if (Date.now() >= deadline && (postKillGraceRemaining <= 0 || Date.now() >= postKillHardCap)) break;
        }
      }

      if (!confirmed) {
        blocked.push({
          runId: entry.runId,
          recordPaths: entry.recordPaths,
          snapshotParent: entry.snapshotParent,
          reason: failureReason,
        });
        scopeLeaseRef.release?.(false);
        scopeLeaseRef.release = null;
        releaseRecoveryLease?.(false);
        continue;
      }

      // Cleanup confirmed empty: verify bound snapshot ownership & conflict-freedom BEFORE any deletion (A1-C2).
      if (entry.snapshotParent !== null) {
        let snapKey = resolve(entry.snapshotParent);
        try {
          snapKey = realpathSync(entry.snapshotParent);
        } catch {
          // use resolved path
        }
        const owners = snapshotOwners.get(snapKey);
        if (owners && owners.size > 1) {
          blocked.push({
            runId: entry.runId,
            recordPaths: entry.recordPaths,
            snapshotParent: entry.snapshotParent,
            reason: `snapshot_parent_conflict:${[...owners].join(",")}`,
          });
          scopeLeaseRef.release?.(false);
          scopeLeaseRef.release = null;
          releaseRecoveryLease?.(false);
          continue;
        }
        const snapCheck = verifyBoundSnapshotForDeletion(
          entry.snapshotParent,
          entry.runId,
          canonicalSnapshotsRoot,
        );
        if (!snapCheck.ok) {
          blocked.push({
            runId: entry.runId,
            recordPaths: entry.recordPaths,
            snapshotParent: entry.snapshotParent,
            reason: snapCheck.reason,
          });
          scopeLeaseRef.release?.(false);
          scopeLeaseRef.release = null;
          releaseRecoveryLease?.(false);
          continue;
        }
        try {
          if (existsSync(snapCheck.canonicalPath)) {
            removeSnapFn(snapCheck.canonicalPath);
          }
        } catch (err) {
          blocked.push({
            runId: entry.runId,
            recordPaths: entry.recordPaths,
            snapshotParent: entry.snapshotParent,
            reason: `snapshot_cleanup_failed:${errorCodeOf(err)}`,
          });
          scopeLeaseRef.release?.(false);
          scopeLeaseRef.release = null;
          releaseRecoveryLease?.(false);
          continue;
        }
        if (existsSync(snapCheck.canonicalPath)) {
          blocked.push({
            runId: entry.runId,
            recordPaths: entry.recordPaths,
            snapshotParent: entry.snapshotParent,
            reason: `snapshot_cleanup_incomplete:${entry.snapshotParent}`,
          });
          scopeLeaseRef.release?.(false);
          scopeLeaseRef.release = null;
          releaseRecoveryLease?.(false);
          continue;
        }
      }

      // Confirmed empty AND bound snapshot removed: retire ALL recovery records BEFORE unlinking `.scope` / `.lock`.
      // If any record unlink fails (non-ENOENT), retain `.scope` and `.lock` intact so the next startup retry succeeds
      // cleanly instead of deadlocking on `run_scope_missing` (R9-03 / A2 #4).
      const unlinkRecordFn = ops?.unlinkRecord ?? unlinkSync;
      let recordUnlinkFailed = false;
      for (const rp of entry.recordPaths) {
        try {
          unlinkRecordFn(rp);
        } catch (err) {
          if (errorCodeOf(err) !== "ENOENT") {
            recordUnlinkFailed = true;
            blocked.push({
              runId: entry.runId,
              recordPaths: [rp],
              snapshotParent: entry.snapshotParent,
              reason: `record_unlink_failed:${errorCodeOf(err)}`,
            });
          }
        }
      }
      if (recordUnlinkFailed) {
        if (scopeLeaseRef.release) {
          scopeLeaseRef.release(false);
          scopeLeaseRef.release = null;
        }
        if (releaseRecoveryLease) {
          releaseRecoveryLease(false);
          releaseRecoveryLease = null;
        }
        continue;
      }
      // R18-01: Retire protected custody trust record (`<runId>.json` -> fsync) BEFORE unlinking
      // `<runId>.token_dispatched.seal` (-> fsync), and BOTH BEFORE unlinking `.scope`/`.reaped`/`.lock`
      // so an interrupted retirement never loses `.reaped`/`.scope` while the protected record still exists!
      if (effectiveConfinementKind === "linux-subreaper" && recoveryTrustDir !== null) {
        const trustRetired = removeCustodyTrustAndDispatchSeal(
          recoveryTrustDir,
          entry.runId,
          undefined,
          unlinkRecordFn,
        );
        if (!trustRetired.ok) {
          blocked.push({
            runId: entry.runId,
            recordPaths: [join(recoveryTrustDir, `${entry.runId}.json`)],
            snapshotParent: entry.snapshotParent,
            reason: trustRetired.reason,
          });
          if (scopeLeaseRef.release) {
            scopeLeaseRef.release(false);
            scopeLeaseRef.release = null;
          }
          if (releaseRecoveryLease) {
            releaseRecoveryLease(false);
            releaseRecoveryLease = null;
          }
          continue;
        }
      }
      if (scopeLeaseRef.release) {
        scopeLeaseRef.release(true);
        scopeLeaseRef.release = null;
      }
      if (effectiveConfinementKind === "linux-subreaper" && canonicalActiveDir !== null) {
        try {
          unlinkSync(join(canonicalActiveDir, `${entry.runId}.reaped`));
        } catch {
          // ignore ENOENT
        }
      }
      if (releaseRecoveryLease) {
        releaseRecoveryLease(true);
        releaseRecoveryLease = null;
      }
      recovered.push(entry.runId);
    } catch (err) {
      scopeLeaseRef.release?.(false);
      scopeLeaseRef.release = null;
      releaseRecoveryLease?.(false);
      blocked.push({
        runId: entry.runId,
        recordPaths: entry.recordPaths,
        snapshotParent: entry.snapshotParent,
        reason: `reconcile_error:${errorCodeOf(err)}`,
      });
    }
  }

  return {
    ok: blocked.length === 0,
    recovered,
    blocked,
    activeSkipped,
  };
}

const DEFAULT_PROCESS_GROUP_OPS: ProcessGroupOps = {
  signalGroup(pgid: number, signal: "SIGKILL" | 0): void {
    procKill(-pgid, signal);
  },
  signalLeader(pid: number, signal: "SIGKILL" | 0): void {
    procKill(pid, signal);
  },
  signalDescendant(pid: number, signal: "SIGKILL" | 0): void {
    procKill(pid, signal);
  },
  scanRunIdDescendants: defaultScanRunIdDescendants,
  verifyDescendantIdentity: defaultVerifyDescendantIdentity,
  scanSeatbeltCustodyDescendants: defaultScanSeatbeltCustodyDescendants,
  verifySeatbeltCustody: defaultVerifySeatbeltCustody,
  inspectProcessGroup: defaultInspectProcessGroup,
  getProcessStartTime: defaultGetProcessStartTime,
  getProcessPgid: defaultGetProcessPgid,
  maxWaitMs: PGROUP_WAIT_MAX_MS,
  pollMs: PGROUP_POLL_MS,
};

function errorCodeOf(err: unknown): string {
  if (err && typeof err === "object" && "code" in err && typeof (err as { code?: unknown }).code === "string") {
    return (err as { code: string }).code;
  }
  return err instanceof Error ? err.message : String(err);
}

/**
 * Kills verified process-group members AND any escaped same-UID descendants tagged with
 * `CIMEDIC_PRECHECK_RUN_ID`, verifying ownership immediately before sending any `SIGKILL`
 * (NEVER blind-signaling `-pgid` after launcher exit without a verified tagged group member
 * and NEVER blind-signaling `-escapedPid` groups). Requires ALL THREE conditions for
 * `confirmed: true`: launcher exited, kernel PGID empty (or provable unrelated PGID reuse
 * with 0 signals), and UID `envp` scan confirmed empty (R5-01, hardened R6-01 A1-C3/A2-2).
 */
export async function terminateProcessGroupAndWait(
  pgid: number | undefined,
  runId: string,
  childClosed: Promise<void>,
  ops: ProcessGroupOps = DEFAULT_PROCESS_GROUP_OPS,
  launcherStartTime: string | null = null,
  scopeInfo: { readonly scopeDir: string; readonly scopeFilename: string } | null = null,
  custodyInfo: {
    readonly confinementKind: PrecheckConfinementKind;
    readonly custodyTag: string | null;
    readonly minStartTimeFloor?: string | null;
    readonly allowNoCustodyPreExecOnly?: boolean;
    readonly isSubreaperReapConfirmed?: () => boolean;
    readonly getSubreaperReapError?: () => string | null;
    readonly getSubreaperIdentity?: () => {
      readonly subreaperPid: number | null;
      readonly subreaperStartTime: string | null;
      readonly workerPgid: number | null;
      readonly workerStartTime: string | null;
      readonly reapTokenSha256: string | null;
    };
  } = {
    confinementKind: "none",
    custodyTag: null,
  },
  retireBeforeScopeUnlink?: () => { readonly ok: true } | { readonly ok: false; readonly reason: string },
): Promise<CleanupConfirmation> {
  if (pgid === undefined || !Number.isInteger(pgid) || pgid <= 0) {
    return { confirmed: false, reason: "invalid_pgid" };
  }
  const maxWaitMs = ops.maxWaitMs ?? PGROUP_WAIT_MAX_MS;
  const pollMs = ops.pollMs ?? PGROUP_POLL_MS;
  const deadline = Date.now() + maxWaitMs;
  const scanFn = ops.scanRunIdDescendants ?? defaultScanRunIdDescendants;
  const verifyFn = ops.verifyDescendantIdentity ?? defaultVerifyDescendantIdentity;
  const verifyCustodyFn = ops.verifySeatbeltCustody ?? defaultVerifySeatbeltCustody;
  const inspectGroupFn = ops.inspectProcessGroup ?? defaultInspectProcessGroup;
  const getPgidFn = ops.getProcessPgid ?? defaultGetProcessPgid;
  const signalDesc = ops.signalDescendant ?? ((pid: number, sig: "SIGKILL" | 0) => procKill(pid, sig));
  let lastSignalError: string | null = null;
  let lastIdentityUnverified: string | null = null;
  let lastPgroupReason: string | null = null;
  let lastScopeReason: string | null = null;
  let lastCustodyReason: string | null = null;
  let stepKilledProcess = false;
  const scopeLeaseRef: { release: ((unlinkVerified: boolean) => void) | null } = { release: null };

  const killDescendants = (pids: readonly number[], pidStartTimes?: Readonly<Record<number, string>>) => {
    for (const pid of pids) {
      const expectedStart = pidStartTimes?.[pid] ?? null;
      const identity = normalizeIdentityResult(verifyFn(pid, runId, expectedStart));
      if (identity === "gone" || identity === "mismatch") {
        // PID exited or was reused by an unrelated process between scan and signal: NEVER signal it!
        continue;
      }
      if (identity === "unverified") {
        lastIdentityUnverified = lastIdentityUnverified ?? `identity_unverified:${pid}`;
        continue;
      }
      // Signal ONLY the individually re-verified PID — NEVER blind-signal -pid group (R6-01 / A1-C3).
      try {
        signalDesc(pid, "SIGKILL");
        stepKilledProcess = true;
      } catch (err) {
        const code = errorCodeOf(err);
        if (code !== "ESRCH") {
          lastSignalError = lastSignalError ?? code;
        }
      }
    }
  };

  const killCustodyDescendants = (pids: readonly number[], pidStartTimes?: Readonly<Record<number, string>>) => {
    for (const pid of pids) {
      const expectedStart = pidStartTimes?.[pid] ?? null;
      const identity = verifyCustodyFn(pid, runId, expectedStart);
      if (identity === "gone" || identity === "mismatch") {
        continue;
      }
      if (identity === "unverified") {
        lastCustodyReason = lastCustodyReason ?? `custody_identity_unverified:${pid}`;
        continue;
      }
      try {
        signalDesc(pid, "SIGKILL");
        stepKilledProcess = true;
      } catch (err) {
        const code = errorCodeOf(err);
        if (code !== "ESRCH") {
          lastSignalError = lastSignalError ?? code;
        }
      }
    }
  };

  const probeGroup = (): "gone" | "alive" | "error" => {
    let lastCode = "";
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        ops.signalGroup(pgid, 0);
        return "alive";
      } catch (err) {
        const code = errorCodeOf(err);
        if (code === "ESRCH") return "gone";
        lastCode = code;
        if (code === "EPERM" && attempt < 2) {
          try {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
          } catch {
            // A group that is exiting can return EPERM for a moment; pause and probe again.
          }
          continue;
        }
        break;
      }
    }
    if (lastCode === "EPERM" && ops.signalLeader) {
      try {
        ops.signalLeader(pgid, 0);
        // The group signal was refused, but the leader is still alive. Do not call that gone,
        // and do not freeze cleanup on signal_error: the caller can still signal the leader.
        return "alive";
      } catch (err) {
        if (errorCodeOf(err) === "ESRCH") return "alive";
      }
    }
    lastSignalError = lastCode || "unknown";
    return "error";
  };

  const stepAndCheck = (): {
    readonly confirmed: boolean;
    readonly visibleCleared: boolean;
    readonly permanentlyUnverifiable: boolean;
    readonly scan: DescendantScanResult;
  } => {
    stepKilledProcess = false;
    // (a) Verify launcher identity before signaling leader or -pgid
    let launcherCleared = true;
    let launcherVerifiedInPgid = false;
    const launcherId = normalizeIdentityResult(verifyFn(pgid, runId, launcherStartTime));
    if (launcherId === "match") {
      launcherCleared = false;
      const actualPgid = getPgidFn(pgid);
      if (actualPgid === pgid) {
        launcherVerifiedInPgid = true;
        try {
          ops.signalGroup(pgid, "SIGKILL");
          stepKilledProcess = true;
        } catch (err) {
          const code = errorCodeOf(err);
          if (code !== "ESRCH") lastSignalError = code;
        }
      }
      if (ops.signalLeader) {
        try {
          ops.signalLeader(pgid, "SIGKILL");
          stepKilledProcess = true;
        } catch (err) {
          const code = errorCodeOf(err);
          if (code !== "ESRCH") lastSignalError = lastSignalError ?? code;
        }
      }
    } else if (launcherId === "unverified") {
      launcherCleared = false;
      lastIdentityUnverified = lastIdentityUnverified ?? `launcher_identity_unverified:${pgid}`;
    }

    // (b) Independent kernel PGID emptiness & group-membership check
    let pgroupCleared = false;
    const state = probeGroup();
    if (state === "gone") {
      pgroupCleared = true;
    } else if (state === "error") {
      pgroupCleared = false;
      lastPgroupReason = `signal_error:${lastSignalError ?? "unknown"}`;
    } else {
      const grp = inspectGroupFn(pgid, runId);
      if (grp.status === "unverified") {
        pgroupCleared = false;
        lastPgroupReason = `pgroup_members_unverified:${grp.reason}`;
      } else if (grp.status === "empty") {
        // Kernel probe returned alive while member scan returned empty (e.g. stub signalGroup or race): stay unconfirmed!
        pgroupCleared = false;
        lastPgroupReason = "pgroup_still_alive";
      } else {
        const hasTaggedMember = grp.members.some((m) => m.tagged);
        if (hasTaggedMember || launcherVerifiedInPgid) {
          pgroupCleared = false;
          try {
            ops.signalGroup(pgid, "SIGKILL");
            stepKilledProcess = true;
          } catch (err) {
            const code = errorCodeOf(err);
            if (code !== "ESRCH") lastSignalError = code;
          }
          lastPgroupReason = `pgroup_still_alive:${grp.members.map((m) => m.pid).join(",")}`;
        } else if (isProvablyUnrelatedPgidReuse(pgid, grp.members, launcherStartTime)) {
          pgroupCleared = true;
        } else {
          pgroupCleared = false;
          lastPgroupReason = `pgroup_untagged_members_alive:${grp.members.map((m) => m.pid).join(",")}`;
        }
      }
    }

    // (c) UID envp descendant scan
    const scan = normalizeScanResult(scanFn(runId));
    if (scan.status === "alive_found") {
      killDescendants(scan.pids, scan.pidStartTimes);
    } else if (scan.status === "unverified" && Array.isArray(scan.matchedPids) && scan.matchedPids.length > 0) {
      killDescendants(scan.matchedPids, scan.matchedPidStartTimes);
    }

    // (d) Unforgeable inherited LOCK_SH run-scope proof (`<runId>.scope`, R7-01 / R8-02 / A1 C2 / A2 #1)
    // Missing `.scope` (ENOENT or absent scopeInfo) MUST fail closed (NEVER treat missing `.scope` as cleared!).
    // Skip redundant flock Python fork on passes where launcher/PGID/envp scan already found live processes to kill.
    let scopeCleared = true;
    if (!scopeInfo) {
      scopeCleared = false;
      lastScopeReason = `run_scope_missing:${runId}`;
    } else if (!launcherCleared || !pgroupCleared || scan.status === "alive_found") {
      scopeCleared = false;
    } else if (!scopeLeaseRef.release) {
      const scopeRes = tryAcquireRunScopeExclusive(scopeInfo.scopeDir, scopeInfo.scopeFilename);
      if (scopeRes.status === "held_by_active") {
        scopeCleared = false;
        lastScopeReason = `run_scope_descendants_alive:${runId}`;
      } else if (scopeRes.status === "missing") {
        scopeCleared = false;
        lastScopeReason = `run_scope_missing:${runId}`;
      } else if (scopeRes.status === "error") {
        scopeCleared = false;
        lastScopeReason = `run_scope_error:${scopeRes.reason}`;
      } else if (scopeRes.status === "acquired") {
        scopeLeaseRef.release = scopeRes.release;
        lastScopeReason = null;
      }
    }

    // (e) Independent OS process-custody attribution (R8-02 / R9-03 / R10-05 / A1 C5 / A2 #3)
    let custodyCleared = false;
    const requireSeatbeltCustody =
      custodyInfo.confinementKind === "seatbelt" || custodyInfo.custodyTag !== null;
    if (requireSeatbeltCustody) {
      const expectedTag = buildSeatbeltCustodyTag(runId);
      if (custodyInfo.custodyTag !== expectedTag) {
        custodyCleared = false;
        lastCustodyReason = `missing_seatbelt_custody_tag:${runId}`;
      } else {
        const custodyScanFn = ops.scanSeatbeltCustodyDescendants ?? defaultScanSeatbeltCustodyDescendants;
        const custodyMinStart = launcherStartTime ?? custodyInfo.minStartTimeFloor ?? null;
        const custodyScan = custodyScanFn(runId, custodyMinStart ? { minStartTime: custodyMinStart } : {});
        if (custodyScan.status === "unverified") {
          custodyCleared = false;
          lastCustodyReason = `custody_scan_unverified:${custodyScan.reason}`;
          if (Array.isArray(custodyScan.matchedPids) && custodyScan.matchedPids.length > 0) {
            // R19-02 (A1 C2 + A2 C3): Reap all positively-attributed matchedPids (verified via verifySeatbeltCustody)
            // even while foreign unattributable processes keep overall cleanup unconfirmed!
            killCustodyDescendants(custodyScan.matchedPids, custodyScan.matchedPidStartTimes);
          }
        } else if (custodyScan.status === "alive_found") {
          custodyCleared = false;
          lastCustodyReason = `custody_descendants_alive:${custodyScan.pids.join(",")}`;
          killCustodyDescendants(custodyScan.pids, custodyScan.pidStartTimes);
        } else {
          custodyCleared = true;
          lastCustodyReason = null;
        }
      }
    } else if (custodyInfo.confinementKind === "bwrap" || custodyInfo.confinementKind === "custom") {
      custodyCleared = true;
      lastCustodyReason = null;
    } else if (custodyInfo.confinementKind === "scope-flock") {
      // R13-04 (A1 #2 / A2 #4 / Q-C7-UNCONFINED-NO-KERNEL-CUSTODY):
      // Visible launcher/pgroup/envp/.scope descendants are reaped above, then cleanup fails closed
      // because scope-flock without kernel process custody cannot prove escaped descendants are gone!
      custodyCleared = false;
      lastCustodyReason = `scope_flock_no_kernel_custody:${runId}`;
    } else if (custodyInfo.confinementKind === "linux-subreaper") {
      // R11-04 / R13-04 / R14-03 (A1 #3 / A2 #4): Require supervisor-authenticated reap proof
      // (matching preimage of `reap_token_sha256` over FD 6 or durable `<runId>.reaped`) AND kernel
      // verification that the subreaper process itself has exited before confirming cleanup!
      const reapErr = custodyInfo.getSubreaperReapError?.() ?? null;
      const subId = custodyInfo.getSubreaperIdentity?.() ?? {
        subreaperPid: null,
        subreaperStartTime: null,
        workerPgid: null,
        workerStartTime: null,
        reapTokenSha256: null,
      };
      const getStartTimeFn = ops.getProcessStartTime ?? defaultGetProcessStartTime;
      let subreaperStillAlive = false;
      if (subId.subreaperPid !== null && subId.subreaperStartTime !== null) {
        const curSubStart = getStartTimeFn(subId.subreaperPid);
        if (curSubStart !== null && curSubStart === subId.subreaperStartTime) {
          subreaperStillAlive = true;
        }
      }
      let reapOk = custodyInfo.isSubreaperReapConfirmed?.() === true;
      if (!reapOk && reapErr === null && scopeInfo && subId.reapTokenSha256) {
        const reapedPath = join(scopeInfo.scopeDir, `${runId}.reaped`);
        const reapedRead = readRegularFileNoFollow(reapedPath, 4096, scopeInfo.scopeDir);
        if (
          reapedRead.ok &&
          verifyAuthenticatedReapReceipt(reapedRead.bytes.toString("utf8"), subId.reapTokenSha256)
        ) {
          reapOk = true;
        }
      }
      if (custodyInfo.allowNoCustodyPreExecOnly === true && !subreaperStillAlive) {
        custodyCleared = true;
        lastCustodyReason = null;
      } else if (reapOk && reapErr === null && !subreaperStillAlive) {
        custodyCleared = true;
        lastCustodyReason = null;
      } else {
        custodyCleared = false;
        lastCustodyReason = subreaperStillAlive
          ? `linux_subreaper_still_alive:${subId.subreaperPid}`
          : reapErr
            ? `linux_subreaper_reap_unconfirmed:${reapErr}`
            : `linux_subreaper_reap_unconfirmed:${runId}`;
      }
    } else if (custodyInfo.allowNoCustodyPreExecOnly === true) {
      // Pre-exec refusal / execve failure before any target code executed.
      custodyCleared = true;
      lastCustodyReason = null;
    } else {
      // R10-05 (A1 C5 / A2 #3): explicit allowUnconfined ran without an independent process-custody
      // boundary (no Seatbelt MAC tag, no Linux PID namespace, no Linux subreaper).
      // Visible launcher/pgroup/envp descendants are still reaped above, then cleanup fails closed!
      custodyCleared = false;
      lastCustodyReason = `unsandboxed_custody_unverified:${runId}`;
    }

    const visibleCleared = launcherCleared && pgroupCleared && scan.status === "confirmed_empty" && scopeCleared;
    const permanentlyUnverifiable =
      custodyInfo.confinementKind === "scope-flock" ||
      (custodyInfo.confinementKind === "none" && custodyInfo.allowNoCustodyPreExecOnly !== true);
    const confirmed = visibleCleared && custodyCleared;
    if (!confirmed && scopeLeaseRef.release) {
      scopeLeaseRef.release(false);
      scopeLeaseRef.release = null;
    }

    return {
      confirmed,
      visibleCleared,
      permanentlyUnverifiable,
      scan,
    };
  };

  const finalizeConfirmedRetirement = async (): Promise<CleanupConfirmation> => {
    await Promise.race([childClosed, new Promise<void>((r) => setTimeout(r, 500))]);
    // Retire active-precheck record BEFORE unlinking `.scope` so a crash or unlink error between them
    // keeps `.scope` intact and leaves startup recovery cleanly retryable (R9-03 / A2 #4).
    if (retireBeforeScopeUnlink) {
      const retired = retireBeforeScopeUnlink();
      if (!retired.ok) {
        scopeLeaseRef.release?.(false);
        scopeLeaseRef.release = null;
        return { confirmed: false, reason: retired.reason };
      }
    }
    scopeLeaseRef.release?.(true);
    scopeLeaseRef.release = null;
    if (scopeInfo && custodyInfo.confinementKind === "linux-subreaper") {
      try {
        unlinkSync(join(scopeInfo.scopeDir, `${runId}.reaped`));
      } catch {
        // ignore ENOENT
      }
    }
    return { confirmed: true };
  };

  // Require 2 consecutive clean sweeps separated by a quiescence tick while holding `.scope` LOCK_EX
  // so PID handoff races across enumeration passes never prematurely confirm empty (R9-03 / A2 #3).
  // R12-05: Grant up to 2 short post-kill verification passes when a CPU-starved pass issued SIGKILL
  // right as deadline elapsed so killed processes are confirmed dead rather than spuriously unconfirmed.
  let consecutiveClean = 0;
  let postKillGraceRemaining = 0;
  const allowPostKillGrace = custodyInfo.confinementKind !== "linux-subreaper";
  const postKillHardCap = deadline + 1_500;
  let cur = stepAndCheck();
  if (cur.confirmed) {
    consecutiveClean = 1;
  } else if (stepKilledProcess && allowPostKillGrace) {
    postKillGraceRemaining = 2;
  }
  while (
    !(cur.visibleCleared && cur.permanentlyUnverifiable) &&
    (Date.now() < deadline ||
      consecutiveClean === 1 ||
      (postKillGraceRemaining > 0 && Date.now() < postKillHardCap))
  ) {
    const usingPostKillGrace = Date.now() >= deadline && consecutiveClean !== 1 && postKillGraceRemaining > 0;
    if (usingPostKillGrace) {
      postKillGraceRemaining -= 1;
    }
    await new Promise<void>((r) => setTimeout(r, consecutiveClean === 1 ? Math.min(pollMs, 15) : pollMs));
    cur = stepAndCheck();
    if (cur.confirmed) {
      consecutiveClean += 1;
      if (consecutiveClean >= 2) {
        return await finalizeConfirmedRetirement();
      }
    } else if (cur.visibleCleared && cur.permanentlyUnverifiable) {
      break;
    } else {
      consecutiveClean = 0;
      if (stepKilledProcess && allowPostKillGrace && !usingPostKillGrace) {
        postKillGraceRemaining = Math.max(postKillGraceRemaining, 2);
      }
      if (Date.now() >= deadline && (postKillGraceRemaining <= 0 || Date.now() >= postKillHardCap)) break;
    }
  }
  scopeLeaseRef.release?.(false);
  scopeLeaseRef.release = null;

  if (lastCustodyReason) {
    return {
      confirmed: false,
      reason: lastCustodyReason,
    };
  }
  if (cur.scan.status === "alive_found") {
    const details = [
      ...(lastIdentityUnverified ? [lastIdentityUnverified] : []),
      ...(lastSignalError ? [`signal_error:${lastSignalError}`] : []),
    ];
    return {
      confirmed: false,
      reason:
        details.length > 0
          ? `escaped_descendants_alive:${cur.scan.pids.join(",")}:${details.join(":")}`
          : `escaped_descendants_alive:${cur.scan.pids.join(",")}`,
    };
  }
  if (cur.scan.status === "unverified") {
    return {
      confirmed: false,
      reason: `descendant_scan_unverified:${cur.scan.reason}`,
    };
  }
  if (lastScopeReason) {
    return {
      confirmed: false,
      reason: lastScopeReason,
    };
  }
  return {
    confirmed: false,
    reason: lastSignalError
      ? `signal_error:${lastSignalError}`
      : (lastPgroupReason ?? lastIdentityUnverified ?? "pgroup_still_alive"),
  };
}

function createHostCommandRunner(cfg: HostCommandRunnerConfig): CommandRunner {
  const defaultTimeout = cfg.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const defaultProbeOpts: DefaultBwrapProbeOptions = {
    ...(cfg.bwrapOptions ? { bwrapOptions: cfg.bwrapOptions } : {}),
    ...(cfg.linuxBwrapSelfCheckTestEnv ? { linuxBwrapSelfCheckTestEnv: cfg.linuxBwrapSelfCheckTestEnv } : {}),
  };
  const probeFn =
    cfg.confinementProbe ?? ((scratchDir: string, pathEnv: string) => defaultConfinementProbe(scratchDir, pathEnv, defaultProbeOpts));
  const custodyProbeFn =
    cfg.custodyBoundaryProbe ??
    ((scratchDir: string, pathEnv: string) => defaultCustodyBoundaryProbe(scratchDir, pathEnv, defaultProbeOpts));
  const pgOps = cfg.processGroupOps ?? DEFAULT_PROCESS_GROUP_OPS;

  return {
    async run(request: CommandRunRequest): Promise<CommandRunResult> {
      if (request.signal?.aborted) {
        return { status: "interrupted" };
      }

      const scratchDir = mkdtempSync(join(tmpdir(), "cimedic-scratch-"));
      mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
      const outsideProbeDir = mkdtempSync(join(tmpdir(), "cimedic-outside-probe-"));
      const outsideProbeFile = join(outsideProbeDir, "probe");
      const bwrapProbePid = (process as unknown as { pid: number }).pid;
      const bwrapProbeRand = randomBytes(16).toString("hex");
      const bwrapOutsideProbeFile = `/tmp/cimedic-probe-${bwrapProbePid}-${bwrapProbeRand}`;
      const bwrapOutsideProbeToken = `cimedic-exec-outside-probe:${bwrapProbePid}:${bwrapProbeRand}`;
      const preparedBwrapCleanups: Array<() => void> = [];
      const prepareFormalBwrapMounts = (
        opts: Omit<LinuxBwrapArgsOptions, "runtimeStageDir">,
      ): readonly string[] => {
        const prepared = prepareLinuxBwrapMounts(opts);
        preparedBwrapCleanups.push(prepared.cleanup);
        return prepared.bwrapArgs;
      };

      try {
        const timeoutMs = request.timeoutMs > 0 ? request.timeoutMs : defaultTimeout;
        const precheckRunId = request.precheckRunId ?? `pre_${ulid()}`;
        if (!isSafePrecheckRunId(precheckRunId)) {
          return { status: "spawn_failed", message: `invalid precheck run_id: ${precheckRunId}` };
        }

        const runtimeProc = (globalThis as { process?: { cwd?: () => string } }).process;
        const runtimeCwd = typeof runtimeProc?.cwd === "function" ? runtimeProc.cwd() : "";
        let trustedTarget: ReturnType<typeof buildTrustedTargetPathEnv>;
        try {
          trustedTarget = buildTrustedTargetPathEnv(
            [
              request.snapshotDir,
              request.snapshotParent ?? "",
              request.dataDir ?? "",
              scratchDir,
              runtimeCwd,
            ],
            request.trustedExecDir !== undefined ? { trustedExecDir: request.trustedExecDir } : undefined,
          );
        } catch (err) {
          return {
            status: "spawn_failed",
            message: `trusted target PATH unavailable: ${err instanceof Error ? err.message : String(err)}`,
          };
        }

        const probe = probeFn(scratchDir, trustedTarget.pathEnv);
        let confinement:
          | { kind: "seatbelt"; profile: string }
          | { kind: "seatbelt-custody"; profile: string }
          | { kind: "bwrap"; binaryPath: string; bwrapArgs: readonly string[] }
          | { kind: "bwrap-custody"; binaryPath: string; bwrapArgs: readonly string[] }
          | { kind: "linux-subreaper"; subreaperPy: string; command?: string }
          | { kind: "custom"; command: string; args: readonly string[] }
          | null = null;
        let confinementKind: PrecheckConfinementKind = "none";
        let custodyTag: string | null = null;
        let subreaperTrustDir: string | null = null;

        const activateUnconfinedCustodyBoundary = (): boolean => {
          const cProbe = custodyProbeFn(scratchDir, trustedTarget.pathEnv);
          if (cProbe.available) {
            if (cProbe.kind === "seatbelt") {
              confinementKind = "seatbelt";
              custodyTag = buildSeatbeltCustodyTag(precheckRunId);
              if (cfg.confinementWrapper) {
                const wrapped = cfg.confinementWrapper(scratchDir, [NODE_EXEC_PATH, EXEC_HELPER_PATH]);
                confinement = { kind: "custom", command: wrapped.command, args: wrapped.args };
              } else {
                confinement = { kind: "seatbelt-custody", profile: buildSeatbeltCustodyOnlyProfile(precheckRunId) };
              }
            } else if (cProbe.kind === "bwrap") {
              const verifiedBwrap = cProbe.binaryPath
                ? resolveTrustedBwrapBinary({ explicitTestPath: cProbe.binaryPath }) ??
                  resolveTrustedBwrapBinary({ candidates: [cProbe.binaryPath] })
                : resolveTrustedBwrapBinary();
              if (verifiedBwrap) {
                try {
                  const builtArgs = prepareFormalBwrapMounts({
                    scratchDir,
                    snapshotDir: request.snapshotDir,
                    forbiddenRoots: [runtimeCwd, request.dataDir ?? ""],
                    mode: "custody",
                    ...(cfg.bwrapOptions ?? {}),
                  });
                  confinementKind = "bwrap";
                  confinement = {
                    kind: "bwrap-custody",
                    binaryPath: verifiedBwrap,
                    bwrapArgs: builtArgs,
                  };
                } catch {
                  // Strict mount socket scan failed closed: do NOT start bwrap!
                  confinementKind = "none";
                  confinement = null;
                }
              }
            } else if (cProbe.kind === "linux-subreaper") {
              // R15-03 / R16-02 (A1 #2 / A2 #3 / Q-C7-UNCONFINED-NO-KERNEL-CUSTODY):
              // Path separation + same-UID permissions do NOT prevent an unconfined same-UID target from
              // rewriting `<custodyStateDir>/reap-trust/<runId>.json` along with both `dataDir` files.
              // Require BOTH a disjoint `cfg.custodyStateDir` AND pre-exec OS write-denial proof against
              // the target process; refuse plain writable-root `linux-subreaper` pre-exec (0 execs).
              const distinctTrustDir = resolveDistinctCustodyTrustDir(
                cfg.custodyStateDir,
                [request.dataDir, scratchDir, request.snapshotDir, request.snapshotParent],
                true,
              );
              const writeIso = distinctTrustDir
                ? cfg.custodyWriteIsolationProbe
                  ? cfg.custodyWriteIsolationProbe(distinctTrustDir)
                  : verifySubreaperCustodyWriteDenial(distinctTrustDir, cfg.linuxSubreaperCommand)
                : { isolated: false, reason: "custody_trust_dir_missing_or_overlapping" };
              if (distinctTrustDir && writeIso.isolated) {
                subreaperTrustDir = distinctTrustDir;
                confinementKind = "linux-subreaper";
                confinement = {
                  kind: "linux-subreaper",
                  subreaperPy: LINUX_SUBREAPER_PY,
                  ...(cfg.linuxSubreaperCommand ? { command: cfg.linuxSubreaperCommand } : {}),
                };
              } else {
                confinementKind = "none";
                confinement = null;
              }
            } else if (cProbe.kind === "custom" && cfg.confinementWrapper) {
              const wrapped = cfg.confinementWrapper(scratchDir, [NODE_EXEC_PATH, EXEC_HELPER_PATH]);
              confinementKind = "custom";
              confinement = { kind: "custom", command: wrapped.command, args: wrapped.args };
            }
          }
          if (confinementKind === "none" || confinement === null) {
            // R14-02 (A1 #2 / A2 #4 / C7-INT-02 steps 5-6, R44b, Q-C7-UNCONFINED-NO-KERNEL-CUSTODY):
            // Verifiable kernel process custody (`seatbelt` MAC tag, `bwrap` PID namespace, `linux-subreaper`,
            // or explicit custom custody wrapper) is a pre-execution prerequisite. Without it, refuse BEFORE
            // exec (0 target executions, 0 stale blocking records, exit 4, 0 Goals).
            confinement = null;
            confinementKind = "none";
            custodyTag = null;
            return false;
          }
          request.onWarning?.("warning: running trusted fixture tests without host isolation");
          return true;
        };

        if (probe.available && probe.selfTestPassed) {
          if (probe.kind === "custom" && cfg.confinementWrapper) {
            const wrapped = cfg.confinementWrapper(scratchDir, [NODE_EXEC_PATH, EXEC_HELPER_PATH]);
            confinement = { kind: "custom", command: wrapped.command, args: wrapped.args };
            confinementKind = "custom";
          } else if (probe.kind === "seatbelt" || (!probe.kind && platform() === "darwin")) {
            const targetCommand = request.argv[0];
            const seatbeltProfileOpts: BuildSeatbeltProfileOptions = {
              snapshotDir: request.snapshotDir,
              ...(request.snapshotParent !== undefined ? { snapshotParent: request.snapshotParent } : {}),
              ...(request.cwd !== undefined ? { cwd: request.cwd } : {}),
              ...(typeof targetCommand === "string" && targetCommand.startsWith("/")
                ? { command: targetCommand }
                : {}),
            };
            const profile = buildSeatbeltProfile(scratchDir, precheckRunId, seatbeltProfileOpts);
            confinementKind = "seatbelt";
            custodyTag = buildSeatbeltCustodyTag(precheckRunId);
            if (cfg.confinementWrapper) {
              const wrapped = cfg.confinementWrapper(scratchDir, [NODE_EXEC_PATH, EXEC_HELPER_PATH]);
              confinement = { kind: "custom", command: wrapped.command, args: wrapped.args };
            } else {
              confinement = { kind: "seatbelt", profile };
            }
          } else if (probe.kind === "bwrap" || (!probe.kind && platform() === "linux")) {
            // Reuse the EXACT verified absolute bwrap binaryPath from probe (never bare "bwrap" via PATH, R7-02 / A1 C3 / A2 #2).
            const verifiedBwrap = probe.binaryPath
              ? resolveTrustedBwrapBinary({ explicitTestPath: probe.binaryPath }) ??
                resolveTrustedBwrapBinary({ candidates: [probe.binaryPath] })
              : resolveTrustedBwrapBinary();
            if (!verifiedBwrap) {
              const allowUnconfined = request.allowUnconfined === true || cfg.allowUnconfined === true;
              if (!allowUnconfined || !activateUnconfinedCustodyBoundary()) {
                return { status: "isolation_unavailable" };
              }
            } else {
              let builtArgs: readonly string[] | null = null;
              try {
                builtArgs = prepareFormalBwrapMounts({
                  scratchDir,
                  snapshotDir: request.snapshotDir,
                  forbiddenRoots: [runtimeCwd, request.dataDir ?? ""],
                  mode: "confined",
                  ...(cfg.bwrapOptions ?? {}),
                });
              } catch {
                builtArgs = null;
              }
              if (!builtArgs) {
                const allowUnconfined = request.allowUnconfined === true || cfg.allowUnconfined === true;
                if (!allowUnconfined || !activateUnconfinedCustodyBoundary()) {
                  return { status: "isolation_unavailable" };
                }
              } else {
                confinement = {
                  kind: "bwrap",
                  binaryPath: verifiedBwrap,
                  bwrapArgs: builtArgs,
                };
                confinementKind = "bwrap";
              }
            }
          }
        } else {
          const allowUnconfined = request.allowUnconfined === true || cfg.allowUnconfined === true;
          if (!allowUnconfined || !activateUnconfinedCustodyBoundary()) {
            return { status: "isolation_unavailable" };
          }
        }
        const preSpawnStartFloor = `${Math.floor(Date.now() / 1000) - 1}.0`;
        const effectiveConfinementKind = confinementKind as PrecheckConfinementKind;
        const reapTokenSecret =
          effectiveConfinementKind === "linux-subreaper" ? randomBytes(32).toString("hex") : null;
        const reapTokenSha256 = reapTokenSecret
          ? createHash("sha256").update(reapTokenSecret).digest("hex")
          : null;
        let workerPgid: number | null = null;
        let workerStartTime: string | null = null;
        let subreaperPid: number | null = null;
        let subreaperStartTime: string | null = null;
        let subreaperReapConfirmed = false;
        let subreaperReapError: string | null = null;
        let subreaperGateReleased = false;
        const custodyInfo = {
          confinementKind: effectiveConfinementKind,
          custodyTag,
          minStartTimeFloor: preSpawnStartFloor,
          isSubreaperReapConfirmed: () => subreaperReapConfirmed,
          getSubreaperReapError: () => subreaperReapError,
          getSubreaperIdentity: () => ({
            subreaperPid,
            subreaperStartTime,
            workerPgid,
            workerStartTime,
            reapTokenSha256,
          }),
        };

        // Create private `<runId>.scope` file with LOCK_SH on a read-only fd passed to launcher -> exec-helper -> target (R7-01 / A1 C2).
        let scopeCreation: RunScopeCreation;
        let reapReceiptCreation: { readonly receiptPath: string; readonly childFd: number } | null = null;
        try {
          const scopeParentDir = request.dataDir
            ? ensureAnchoredSafeStateDir(request.dataDir, ["cli", "active-precheck"])
            : scratchDir;
          scopeCreation = createRunScopeLockFile(scopeParentDir, precheckRunId);
          if (effectiveConfinementKind === "linux-subreaper") {
            reapReceiptCreation = createSubreaperReapReceiptFile(scopeParentDir, precheckRunId);
          }
        } catch (err) {
          if (effectiveConfinementKind === "scope-flock") {
            return { status: "isolation_unavailable" };
          }
          return {
            status: "spawn_failed",
            message: `failed to initialize run-scope lock: ${err instanceof Error ? err.message : String(err)}`,
          };
        }
        const scopeInfo = { scopeDir: scopeCreation.scopeDir, scopeFilename: scopeCreation.scopeFilename };

        let trustedGitDir: string;
        try {
          trustedGitDir = resolveTrustedSystemGitDir([
            request.snapshotDir,
            request.snapshotParent ?? "",
            request.dataDir ?? "",
            scratchDir,
            tmpdir(),
          ]);
        } catch (err) {
          try {
            closeSync(scopeCreation.childFd);
          } catch {
            // ignore
          }
          if (reapReceiptCreation) {
            try {
              closeSync(reapReceiptCreation.childFd);
            } catch {
              // ignore
            }
          }
          return {
            status: "spawn_failed",
            message: `trusted system git unavailable: ${err instanceof Error ? err.message : String(err)}`,
          };
        }

        return await new Promise<CommandRunResult>((resolveFn) => {
          // Spawn launcher.mjs in cwd "/" with minimal trusted system PATH ONLY (NEVER caller PATH or snapshotDir cwd, R8-01 / A1 C1).
          const launcherStdio: Array<unknown> = ["pipe", "pipe", "pipe", "pipe", scopeCreation.childFd];
          if (reapReceiptCreation) {
            launcherStdio.push(reapReceiptCreation.childFd);
          }
          const child = spawn(NODE_EXEC_PATH, [LAUNCHER_PATH], {
            cwd: "/",
            env: {
              PATH: trustedGitDir,
              LANG: request.env.LANG,
              NODE_ENV: "test",
              HOME: scratchDir,
              TMPDIR: scratchDir,
              CIMEDIC_PRECHECK_RUN_ID: precheckRunId,
            },
            detached: true,
            stdio: launcherStdio,
          } as Parameters<typeof spawn>[2]);
          // Parent immediately closes its own copy of scopeChildFd & reapReceiptFd so ONLY child tree holds them!
          try {
            closeSync(scopeCreation.childFd);
          } catch {
            // ignore
          }
          if (reapReceiptCreation) {
            try {
              closeSync(reapReceiptCreation.childFd);
            } catch {
              // ignore
            }
          }

          const getStartTime = pgOps.getProcessStartTime ?? defaultGetProcessStartTime;
          const getPgid = pgOps.getProcessPgid ?? defaultGetProcessPgid;
          let launcherStartTime: string | null =
            child.pid !== undefined ? getStartTime(child.pid) : null;
          let recordedSupervisorPid: number | null = null;
          let recordedSupervisorStartTime: string | null = null;
          let childExited = false;
          const snapshotParentForRecord = request.snapshotParent ?? null;

          let settled = false;
          let stopping = false;
          let terminating = false;
          let released = false;
          let activeRecordPath: string | null = null;
          let supervisorLease: SupervisorLeaseHandle | null = null;
          const tailBuffer = createBoundedRedactedTailBuffer(
            request.knownSecrets ?? [],
            request.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES,
          );
          let ctrlBuf = "";
          let refusedCode: "snapshot_mismatch" | "argv_mismatch" | null = null;
          let execStarted = false;
          let targetExitedCode: number | null = null;
          let targetExitedSignal: number | null = null;
          // R27-05 (A1 #6 / A2 Imp #1): true once the launcher's ctrl pipe reached EOF — every control
          // frame (incl. the typed target_exited now emitted on the subreaper path) is parsed by then.
          let ctrlEnded = false;
          let execFailedMessage: string | null = null;
          // R25-02 (A1 #2 / A2 Imp #1): true ONLY when the launcher confirms a genuine pre-exec failure
          // (pre-release or structured "E:" frame). A post-release abnormal exit is exec_uncertain and
          // MUST NOT bypass full custody reap proof.
          let execFailedPreExecConfirmed = false;
          let confinementFailed = false;

          let resolveChildClosed!: () => void;
          const childClosed = new Promise<void>((r) => {
            resolveChildClosed = r;
          });

          const cleanupListeners = () => {
            clearTimeout(timer);
            if (request.signal) {
              request.signal.removeEventListener("abort", onAbort);
            }
          };

          const finish = (res: CommandRunResult) => {
            if (settled) return;
            settled = true;
            stopping = true;
            cleanupListeners();
            if (supervisorLease) {
              supervisorLease.release(res.status !== "cleanup_unconfirmed");
              supervisorLease = null;
            }
            resolveFn(res);
          };

          const buildCleanupUnconfirmed = (reason: string): CommandRunResult => {
            let pendingCleanupPath: string | undefined;
            if (request.dataDir) {
              const persisted = persistPendingCleanupRecord(
                request.dataDir,
                precheckRunId,
                child.pid,
                launcherStartTime,
                snapshotParentForRecord,
                reason,
                confinementKind,
                custodyTag,
                confinementKind === "linux-subreaper"
                  ? {
                      subreaperPid,
                      subreaperStartTime,
                      workerPgid,
                      workerStartTime,
                      reapTokenSha256,
                    }
                  : undefined,
              );
              if (persisted.ok) {
                pendingCleanupPath = persisted.path;
              } else {
                request.onWarning?.(`failed to persist pending-cleanup record: ${persisted.error}`);
              }
            }
            // Release OFD lock WITHOUT unlinking `<runId>.lock` so next startup recovery can acquire and reconcile it.
            if (supervisorLease) {
              supervisorLease.release(false);
              supervisorLease = null;
            }
            return {
              status: "cleanup_unconfirmed",
              cleanupConfirmed: false,
              reason,
              runId: precheckRunId,
              ...(child.pid !== undefined ? { pgid: child.pid } : {}),
              ...(pendingCleanupPath ? { pendingCleanupPath } : {}),
            };
          };

          const retireActiveAndTrustRecords = () => {
            const retired = removeActivePrecheckRecord(activeRecordPath, pgOps.unlinkRecord);
            if (!retired.ok) {
              return retired;
            }
            return removeCustodyTrustAndDispatchSeal(
              subreaperTrustDir,
              precheckRunId,
              pgOps.fsyncDir,
              pgOps.unlinkRecord,
            );
          };

          const abortWithStatus = (status: "timed_out" | "interrupted" | "spawn_failed", message?: string) => {
            stopping = true;
            try {
              child.stdin?.end();
            } catch {
              // ignore
            }
            if (settled || terminating) return;
            terminating = true;
            cleanupListeners();
            const performStopAndWait = async () => {
              // R11-04 / R12-04 / R13-04 (A1 #3 / A2 #3): For `linux-subreaper`, share ONE total stop budget
              // across subreaper grace wait and launcher termination, NEVER SIGKILL the subreaper before it
              // finishes reaping its descendants, and NEVER blindly signal cached PIDs/PGIDs without verifying
              // live `(pid, start_time)` / direct unreaped child handle!
              const stopStartMs = Date.now();
              let effectivePgOps = pgOps;
              if (confinementKind === "linux-subreaper") {
                const totalStopBudgetMs = Math.min(pgOps.maxWaitMs ?? 3_000, 3_200);
                if (
                  workerPgid !== null &&
                  workerPgid > 1 &&
                  workerStartTime !== null &&
                  getStartTime(workerPgid) === workerStartTime &&
                  getPgid(workerPgid) === workerPgid
                ) {
                  try {
                    pgOps.signalGroup(workerPgid, "SIGKILL");
                  } catch {
                    // ignore ESRCH
                  }
                }
                if (!childExited) {
                  try {
                    child.kill("SIGTERM");
                  } catch {
                    // ignore ESRCH
                  }
                }
                if (
                  subreaperPid !== null &&
                  subreaperPid > 1 &&
                  subreaperStartTime !== null &&
                  getStartTime(subreaperPid) === subreaperStartTime
                ) {
                  try {
                    procKill(subreaperPid, "SIGTERM");
                  } catch {
                    // ignore ESRCH
                  }
                }
                const subWaitMs = Math.max(20, Math.floor(totalStopBudgetMs * 0.6));
                await Promise.race([childClosed, new Promise<void>((r) => setTimeout(r, subWaitMs))]);
                const remainingBudgetMs = Math.max(20, totalStopBudgetMs - (Date.now() - stopStartMs));
                effectivePgOps = { ...pgOps, maxWaitMs: remainingBudgetMs };
                // R13-04 (A1 #3 / A2 #3): NEVER SIGKILL `subreaperPid` while `!subreaperReapConfirmed`!
                // Killing the subreaper destroys custody over adopted descendants; instead keep it alive
                // and retain `activeRecordPath` (via `cleanup_unconfirmed`) so startup recovery can keep
                // signalling/waiting on `(subreaper_pid, subreaper_start_time)` until `<runId>.reaped` is confirmed.
              }
              const abortCustodyInfo =
                !execStarted && status === "spawn_failed" && !subreaperGateReleased
                  ? { ...custodyInfo, allowNoCustodyPreExecOnly: true }
                  : custodyInfo;
              return await terminateProcessGroupAndWait(
                child.pid,
                precheckRunId,
                childClosed,
                effectivePgOps,
                launcherStartTime,
                scopeInfo,
                abortCustodyInfo,
                () => retireActiveAndTrustRecords(),
              );
            };
            void performStopAndWait().then((cleanup) => {
              if (!cleanup.confirmed) {
                finish(buildCleanupUnconfirmed(cleanup.reason));
                return;
              }
              supervisorLease?.release(true);
              supervisorLease = null;
              if (status === "spawn_failed") {
                finish({ status: "spawn_failed", message: message ?? execFailedMessage ?? "spawn failed" });
                return;
              }
              finish({ status });
            });
          };

          const onAbort = () => {
            abortWithStatus("interrupted");
          };

          if (request.signal) {
            if (request.signal.aborted) {
              abortWithStatus("interrupted");
              return;
            }
            request.signal.addEventListener("abort", onAbort, { once: true });
          }

          const timer = setTimeout(() => {
            abortWithStatus("timed_out");
          }, timeoutMs);

          child.stdin?.on("error", () => {
            // Launcher exited early; handled by close/control channel.
          });

          child.on("error", (err: Error) => {
            stopping = true;
            resolveChildClosed();
            const retired = retireActiveAndTrustRecords();
            if (!retired.ok) {
              finish(buildCleanupUnconfirmed(retired.reason));
              return;
            }
            supervisorLease?.release(true);
            supervisorLease = null;
            const sc = tryAcquireRunScopeExclusive(scopeInfo.scopeDir, scopeInfo.scopeFilename);
            if (sc.status === "acquired") sc.release(true);
            finish({ status: "spawn_failed", message: err.message });
          });

          const finalizeAfterTargetOrLauncherExit = (exitCode: number) => {
            stopping = true;
            if (settled || terminating) return;
            terminating = true;
            cleanupListeners();
            // Confirm entire process group AND any escaped descendants are dead before returning.
            // R25-02 (A1 #2 / A2 Imp #1): bypass full custody reap proof ONLY for a confirmed pre-exec
            // failure (refusal / confinement failure / launcher-confirmed pre_exec_confirmed). A post-release
            // exec_uncertain (execFailedPreExecConfirmed === false) keeps allowNoCustodyPreExecOnly false so
            // terminateProcessGroupAndWait requires Linux subreaper / Seatbelt custody reap proof and returns
            // cleanup_unconfirmed (retaining recovery records) when that proof is absent.
            const closeCustodyInfo =
              !execStarted && (refusedCode !== null || confinementFailed || execFailedPreExecConfirmed)
                ? { ...custodyInfo, allowNoCustodyPreExecOnly: true }
                : custodyInfo;
            void terminateProcessGroupAndWait(
              child.pid,
              precheckRunId,
              childClosed,
              pgOps,
              launcherStartTime,
              scopeInfo,
              closeCustodyInfo,
              () => retireActiveAndTrustRecords(),
            ).then((cleanup) => {
              if (!cleanup.confirmed) {
                finish(buildCleanupUnconfirmed(cleanup.reason));
                return;
              }
              supervisorLease?.release(true);
              supervisorLease = null;
              if (request.signal?.aborted) {
                finish({ status: "interrupted" });
                return;
              }
              if (refusedCode !== null) {
                finish({ status: "refused", code: refusedCode });
                return;
              }
              if (confinementFailed) {
                finish({ status: "isolation_unavailable" });
                return;
              }
              if (execFailedMessage !== null || !execStarted) {
                finish({
                  status: "spawn_failed",
                  message: execFailedMessage ?? `launcher exited (${exitCode}) before target command started`,
                });
                return;
              }
              finish({
                status: "exited",
                exitCode: targetExitedCode ?? exitCode,
                ...(targetExitedSignal !== null ? { signal: targetExitedSignal } : {}),
                output: tailBuffer.end(),
              });
            });
          };

          const ctrlStream = child.stdio[3] as {
            on(event: "data", cb: (chunk: Buffer) => void): void;
            on(event: "end", cb: () => void): void;
            once(event: "end", cb: () => void): void;
          } | null;

          ctrlStream?.on("data", (chunk: Buffer) => {
            ctrlBuf += chunk.toString("utf8");
            let nl = ctrlBuf.indexOf("\n");
            while (nl !== -1) {
              const line = ctrlBuf.slice(0, nl).trim();
              ctrlBuf = ctrlBuf.slice(nl + 1);
              if (line.length > 0) {
                try {
                  const msg = JSON.parse(line) as {
                    type?: unknown;
                    code?: unknown;
                    message?: unknown;
                    pid?: unknown;
                    pgid?: unknown;
                    subreaperPid?: unknown;
                    workerStartTime?: unknown;
                    subreaperStartTime?: unknown;
                    reason?: unknown;
                    token?: unknown;
                    exitCode?: unknown;
                    signal?: unknown;
                    pre_exec_confirmed?: unknown;
                  };
                  if (msg.type === "ready" && !released) {
                    // Stopping latch: if cancellation/timeout/error already started, NEVER send release (A1-#3 / A2-#3).
                    if (stopping || settled || terminating || request.signal?.aborted) {
                      try {
                        child.stdin?.end();
                      } catch {
                        // ignore
                      }
                    } else {
                      try {
                        request.beforeLauncherExecHook?.(request.snapshotDir);
                      } catch {
                        // Ignore test hook errors; launcher re-verification will decide.
                      }
                      if (stopping || settled || terminating || request.signal?.aborted) {
                        try {
                          child.stdin?.end();
                        } catch {
                          // ignore
                        }
                      } else {
                        if (request.dataDir && child.pid !== undefined) {
                          try {
                            if (launcherStartTime === null) {
                              launcherStartTime = getStartTime(child.pid);
                            }
                            // Acquire exclusive OS flock lease BEFORE writing active-precheck JSON (R6-01 / A1-C1 / A2-1).
                            supervisorLease = acquireSupervisorLease(request.dataDir, precheckRunId);
                            const supervisorPid = (process as unknown as { pid: number }).pid;
                            const supervisorStartTime = getStartTime(supervisorPid);
                            recordedSupervisorPid = supervisorPid;
                            recordedSupervisorStartTime = supervisorStartTime;
                            updateBoundSnapshotMarkerPgid(snapshotParentForRecord, precheckRunId, child.pid);
                            // R17-03 (A1 #2): Persist protected authoritative custody trust record FIRST (Gen 1 `ready`)
                            // BEFORE persisting writable `active-precheck` so recovery always has an authoritative baseline!
                            if (
                              confinementKind === "linux-subreaper" &&
                              subreaperTrustDir !== null &&
                              reapTokenSha256 !== null
                            ) {
                              persistCustodyTrustRecord(
                                subreaperTrustDir,
                                precheckRunId,
                                {
                                  confinementKind: "linux-subreaper",
                                  reapTokenSha256,
                                  gatePhase: "ready",
                                  generation: 1,
                                  previousGeneration: 0,
                                  launcherPid: child.pid,
                                  pgid: child.pid,
                                  launcherStartTime,
                                  supervisorPid: recordedSupervisorPid,
                                  supervisorStartTime: recordedSupervisorStartTime,
                                  subreaperPid,
                                  subreaperStartTime,
                                  workerPgid,
                                  workerStartTime,
                                  snapshotParent: snapshotParentForRecord,
                                },
                                pgOps.fsyncDir,
                              );
                            }
                            activeRecordPath = persistActivePrecheckRecord(
                              request.dataDir,
                              precheckRunId,
                              child.pid,
                              launcherStartTime,
                              supervisorPid,
                              supervisorStartTime,
                              supervisorLease.lockPath,
                              snapshotParentForRecord,
                              confinementKind,
                              custodyTag,
                              pgOps.fsyncDir,
                              reapTokenSha256,
                              confinementKind === "linux-subreaper"
                                ? { gatePhase: "ready", generation: 1 }
                                : undefined,
                            );
                          } catch (err) {
                            if (supervisorLease) {
                              supervisorLease.release(true);
                              supervisorLease = null;
                            }
                            stopping = true;
                            execFailedMessage = `failed to persist active-precheck record: ${err instanceof Error ? err.message : String(err)}`;
                            abortWithStatus("spawn_failed", execFailedMessage);
                            return;
                          }
                        }
                        if (stopping || settled || terminating || request.signal?.aborted) {
                          try {
                            child.stdin?.end();
                          } catch {
                            // ignore
                          }
                        } else {
                          released = true;
                          child.stdin?.write("release\n");
                          if (confinementKind !== "linux-subreaper") {
                            child.stdin?.end();
                          }
                        }
                      }
                    }
                  } else if (msg.type === "subreaper_ready") {
                    if (
                      typeof msg.subreaperPid === "number" &&
                      Number.isInteger(msg.subreaperPid) &&
                      msg.subreaperPid > 1
                    ) {
                      subreaperPid = msg.subreaperPid;
                      if (typeof msg.subreaperStartTime === "string" && msg.subreaperStartTime.trim().length > 0) {
                        subreaperStartTime = msg.subreaperStartTime.trim();
                      } else if (subreaperStartTime === null) {
                        const probedStart = getStartTime(subreaperPid);
                        subreaperStartTime =
                          typeof probedStart === "string" && probedStart.trim().length > 0 ? probedStart.trim() : null;
                      }
                    }
                    if (stopping || settled || terminating || request.signal?.aborted) {
                      try {
                        child.stdin?.end();
                      } catch {
                        // ignore
                      }
                      return;
                    }
                    // R14-03 (A1 #3 / A2 #5): Gate 1 strictly requires complete `(subreaper_pid, subreaper_start_time)`,
                    // an existing active-precheck record, and strict fsync BEFORE sending `subreaper_persisted:<token>`!
                    if (
                      subreaperPid === null ||
                      !Number.isInteger(subreaperPid) ||
                      subreaperPid <= 1 ||
                      subreaperStartTime === null ||
                      subreaperStartTime.trim().length === 0 ||
                      activeRecordPath === null ||
                      reapTokenSecret === null ||
                      reapTokenSha256 === null ||
                      subreaperTrustDir === null
                    ) {
                      stopping = true;
                      execFailedMessage =
                        "missing complete subreaper identity or active-precheck record before Gate 1 release";
                      abortWithStatus("spawn_failed", execFailedMessage);
                      return;
                    }
                    try {
                      // R17-03 (A1 #2): Gate 1 persists explicit Gen 2 (`gate1_subreaper`, prev Gen 1) to the
                      // PROTECTED authoritative custody trust record FIRST before updating writable `active-precheck`!
                      persistCustodyTrustRecord(
                        subreaperTrustDir,
                        precheckRunId,
                        {
                          confinementKind: "linux-subreaper",
                          reapTokenSha256,
                          gatePhase: "gate1_subreaper",
                          generation: 2,
                          previousGeneration: 1,
                          launcherPid: child.pid ?? null,
                          pgid: child.pid ?? null,
                          launcherStartTime,
                          supervisorPid: recordedSupervisorPid,
                          supervisorStartTime: recordedSupervisorStartTime,
                          subreaperPid,
                          subreaperStartTime,
                          workerPgid,
                          workerStartTime,
                          snapshotParent: snapshotParentForRecord,
                        },
                        pgOps.fsyncDir,
                      );
                      updateActivePrecheckSubreaperIdentity(
                        activeRecordPath,
                        precheckRunId,
                        {
                          subreaperPid,
                          subreaperStartTime,
                          workerPgid,
                          workerStartTime,
                          reapTokenSha256,
                          gatePhase: "gate1_subreaper",
                          generation: 2,
                        },
                        pgOps.fsyncDir,
                      );
                    } catch (err) {
                      stopping = true;
                      execFailedMessage = `failed to persist subreaper identity before target exec: ${err instanceof Error ? err.message : String(err)}`;
                      abortWithStatus("spawn_failed", execFailedMessage);
                      return;
                    }
                    if (stopping || settled || terminating || request.signal?.aborted) {
                      try {
                        child.stdin?.end();
                      } catch {
                        // ignore
                      }
                    } else {
                      // R18-01 (A1 C1 / A2 C3): Persist explicit `<runId>.token_dispatched.seal` inside the
                      // protected custody directory AFTER Gate 1 Gen 2 commits and IMMEDIATELY BEFORE writing
                      // `subreaper_persisted:<reapTokenSecret>` to the subreaper pipe!
                      try {
                        persistTokenDispatchedSeal(
                          subreaperTrustDir,
                          precheckRunId,
                          {
                            reapTokenSha256,
                            subreaperPid,
                            subreaperStartTime,
                          },
                          pgOps.fsyncDir,
                        );
                      } catch (err) {
                        stopping = true;
                        execFailedMessage = `failed to persist token_dispatched.seal before release token dispatch: ${err instanceof Error ? err.message : String(err)}`;
                        abortWithStatus("spawn_failed", execFailedMessage);
                        return;
                      }
                      if (stopping || settled || terminating || request.signal?.aborted) {
                        try {
                          child.stdin?.end();
                        } catch {
                          // ignore
                        }
                      } else {
                        subreaperGateReleased = true;
                        child.stdin?.write(`subreaper_persisted:${reapTokenSecret}\n`);
                      }
                    }
                  } else if (msg.type === "refused") {
                    refusedCode = msg.code === "argv_mismatch" ? "argv_mismatch" : "snapshot_mismatch";
                  } else if (msg.type === "exec_started") {
                    execStarted = true;
                    const pidVal = typeof msg.pid === "number" ? msg.pid : null;
                    request.onExecStarted?.(pidVal);
                  } else if (msg.type === "confinement_failed") {
                    confinementFailed = true;
                  } else if (msg.type === "exec_failed") {
                    execFailedMessage = typeof msg.message === "string" ? msg.message : "target command failed to start";
                    execFailedPreExecConfirmed = msg.pre_exec_confirmed === true;
                  } else if (msg.type === "worker_pgid") {
                    if (typeof msg.pgid === "number" && Number.isInteger(msg.pgid) && msg.pgid > 1) {
                      workerPgid = msg.pgid;
                      if (typeof msg.workerStartTime === "string" && msg.workerStartTime.trim().length > 0) {
                        workerStartTime = msg.workerStartTime.trim();
                      } else if (workerStartTime === null) {
                        const probedWorkerStart = getStartTime(workerPgid);
                        workerStartTime =
                          typeof probedWorkerStart === "string" && probedWorkerStart.trim().length > 0
                            ? probedWorkerStart.trim()
                            : null;
                      }
                    }
                    if (
                      typeof msg.subreaperPid === "number" &&
                      Number.isInteger(msg.subreaperPid) &&
                      msg.subreaperPid > 1
                    ) {
                      if (subreaperPid !== null && msg.subreaperPid !== subreaperPid) {
                        stopping = true;
                        execFailedMessage = `subreaper_pid mismatch between Gate 1 (${subreaperPid}) and Gate 2 (${msg.subreaperPid})`;
                        abortWithStatus("spawn_failed", execFailedMessage);
                        return;
                      }
                      subreaperPid = msg.subreaperPid;
                      if (typeof msg.subreaperStartTime === "string" && msg.subreaperStartTime.trim().length > 0) {
                        if (subreaperStartTime !== null && msg.subreaperStartTime.trim() !== subreaperStartTime) {
                          stopping = true;
                          execFailedMessage = "subreaper_start_time mismatch between Gate 1 and Gate 2";
                          abortWithStatus("spawn_failed", execFailedMessage);
                          return;
                        }
                        subreaperStartTime = msg.subreaperStartTime.trim();
                      } else if (subreaperStartTime === null) {
                        const probedSubStart = getStartTime(subreaperPid);
                        subreaperStartTime =
                          typeof probedSubStart === "string" && probedSubStart.trim().length > 0
                            ? probedSubStart.trim()
                            : null;
                      }
                    }
                    if (stopping || settled || terminating || request.signal?.aborted) {
                      try {
                        child.stdin?.end();
                      } catch {
                        // ignore
                      }
                      return;
                    }
                    // R14-03 (A1 #3 / A2 #5): Gate 2 strictly requires complete `(worker_pgid, worker_start_time)`
                    // and complete `(subreaper_pid, subreaper_start_time)`, active record, and strict fsync BEFORE FD 5!
                    if (confinementKind === "linux-subreaper") {
                      if (
                        workerPgid === null ||
                        !Number.isInteger(workerPgid) ||
                        workerPgid <= 1 ||
                        workerStartTime === null ||
                        workerStartTime.trim().length === 0 ||
                        subreaperPid === null ||
                        subreaperStartTime === null ||
                        subreaperStartTime.trim().length === 0 ||
                        activeRecordPath === null ||
                        reapTokenSha256 === null ||
                        subreaperTrustDir === null
                      ) {
                        stopping = true;
                        execFailedMessage =
                          "missing complete worker/subreaper identity or active-precheck record before Gate 2 release";
                        abortWithStatus("spawn_failed", execFailedMessage);
                        return;
                      }
                      try {
                        // R17-03 (A1 #2): Gate 2 persists explicit Gen 3 (`gate2_worker`, prev Gen 2) to the
                        // PROTECTED authoritative custody trust record FIRST before updating writable `active-precheck`!
                        persistCustodyTrustRecord(
                          subreaperTrustDir,
                          precheckRunId,
                          {
                            confinementKind: "linux-subreaper",
                            reapTokenSha256,
                            gatePhase: "gate2_worker",
                            generation: 3,
                            previousGeneration: 2,
                            launcherPid: child.pid ?? null,
                            pgid: child.pid ?? null,
                            launcherStartTime,
                            supervisorPid: recordedSupervisorPid,
                            supervisorStartTime: recordedSupervisorStartTime,
                            subreaperPid,
                            subreaperStartTime,
                            workerPgid,
                            workerStartTime,
                            snapshotParent: snapshotParentForRecord,
                          },
                          pgOps.fsyncDir,
                        );
                        updateActivePrecheckSubreaperIdentity(
                          activeRecordPath,
                          precheckRunId,
                          {
                            subreaperPid,
                            subreaperStartTime,
                            workerPgid,
                            workerStartTime,
                            reapTokenSha256,
                            gatePhase: "gate2_worker",
                            generation: 3,
                          },
                          pgOps.fsyncDir,
                        );
                      } catch (err) {
                        stopping = true;
                        execFailedMessage = `failed to persist worker pgid identity before target exec: ${err instanceof Error ? err.message : String(err)}`;
                        abortWithStatus("spawn_failed", execFailedMessage);
                        return;
                      }
                      if (stopping || settled || terminating || request.signal?.aborted) {
                        try {
                          child.stdin?.end();
                        } catch {
                          // ignore
                        }
                      } else {
                        child.stdin?.write("worker_persisted\n");
                        child.stdin?.end();
                      }
                    }
                  } else if (msg.type === "subreaper_reap_confirmed") {
                    const token = typeof msg.token === "string" ? msg.token.trim() : "";
                    if (verifyReapTokenPreimage(token, reapTokenSha256)) {
                      subreaperReapConfirmed = true;
                    } else {
                      subreaperReapConfirmed = false;
                      subreaperReapError = "invalid_reap_token";
                    }
                  } else if (msg.type === "subreaper_reap_unconfirmed") {
                    subreaperReapConfirmed = false;
                    subreaperReapError =
                      typeof msg.reason === "string" && msg.reason.length > 0 ? msg.reason : "reap_unconfirmed";
                  } else if (msg.type === "target_exited") {
                    targetExitedCode =
                      typeof msg.exitCode === "number" && Number.isInteger(msg.exitCode) ? msg.exitCode : 1;
                    targetExitedSignal =
                      typeof msg.signal === "number" && Number.isInteger(msg.signal) && msg.signal > 0
                        ? msg.signal
                        : null;
                    finalizeAfterTargetOrLauncherExit(targetExitedCode);
                  }
                } catch {
                  // Malformed control frame ignored; missing exec_started fails closed.
                }
              }
              nl = ctrlBuf.indexOf("\n");
            }
          });

          ctrlStream?.on("end", () => {
            ctrlEnded = true;
          });

          child.stdout?.on("data", (chunk: Buffer) => {
            tailBuffer.push(chunk);
          });

          child.stderr?.on("data", (chunk: Buffer) => {
            tailBuffer.push(chunk);
          });

          child.on("close", (code: number | null) => {
            childExited = true;
            stopping = true;
            resolveChildClosed();
            // R27-05 (A1 #6 / A2 Imp #1): wait for the launcher's ctrl pipe EOF so the typed
            // target_exited frame (now emitted on the subreaper path too) is parsed BEFORE the final
            // exit/signal classification — never lose the signal to a close-before-data race.
            const finalizeClose = () => finalizeAfterTargetOrLauncherExit(targetExitedCode ?? code ?? 1);
            if (!ctrlEnded && ctrlStream !== null) {
              ctrlStream.once("end", finalizeClose);
              return;
            }
            finalizeClose();
          });

          const payload = JSON.stringify({
            snapshotDir: request.snapshotDir,
            argv: request.argv,
            expectedArgvSha256: request.expectedArgvSha256,
            expectedBaseTree: request.expectedBaseTree,
            scenarioId: request.scenarioId,
            lockEntry: request.lockEntry ?? {
              scenarios: [{ id: request.scenarioId, base_tree: request.expectedBaseTree }],
            },
            confinement,
            scratchDir,
            outsideProbeFile:
              confinement?.kind === "bwrap"
                ? bwrapOutsideProbeFile
                : confinement &&
                    (confinement.kind === "seatbelt" ||
                      (confinement.kind === "custom" &&
                        probe.available &&
                        probe.selfTestPassed &&
                        readRuntimeNodeEnv() !== "test"))
                  ? outsideProbeFile
                  : null,
            ...(confinement?.kind === "bwrap" ? { outsideProbeToken: bwrapOutsideProbeToken } : {}),
            precheckRunId,
            hasScopeFd: true,
            hasReapReceiptFd: reapReceiptCreation !== null,
            trustedGitDir,
            ...(trustedTarget.verifiedTrustedExecDir !== null
              ? { trustedExecDir: trustedTarget.verifiedTrustedExecDir }
              : {}),
            ...(request.pauseDir ? { pauseDir: request.pauseDir } : {}),
            ...(request.beforeFinalExecVerifyModule
              ? { beforeFinalExecVerifyModule: request.beforeFinalExecVerifyModule }
              : {}),
            env: {
              PATH: trustedTarget.pathEnv,
              LANG: request.env.LANG,
            },
          });
          child.stdin?.write(`${payload}\n`);
        });
      } finally {
        rmSync(scratchDir, { recursive: true, force: true });
        rmSync(outsideProbeDir, { recursive: true, force: true });
        cleanupOwnedUniqueProbeFile(bwrapOutsideProbeFile, bwrapOutsideProbeToken);
        for (const cleanupStage of preparedBwrapCleanups) {
          cleanupStage();
        }
      }
    },
  };
}

export const CommandRunnerFactory = createFactory<CommandRunner>("CommandRunnerFactory");

CommandRunnerFactory.register("host", {
  validate(config: unknown): FieldError[] {
    if (config !== undefined && (typeof config !== "object" || config === null || Array.isArray(config))) {
      return [{ path: "/config" }];
    }
    const c = (config ?? {}) as Record<string, unknown>;
    if (c["timeoutMs"] !== undefined && (typeof c["timeoutMs"] !== "number" || !Number.isFinite(c["timeoutMs"]) || c["timeoutMs"] <= 0)) {
      return [{ path: "/timeoutMs" }];
    }
    return [];
  },
  create(config: unknown) {
    return {
      port: createHostCommandRunner((config ?? {}) as HostCommandRunnerConfig),
      dispose: () => undefined,
    };
  },
  exampleConfig: () => ({ timeoutMs: DEFAULT_TIMEOUT_MS }),
});

CommandRunnerFactory.register("fake", {
  validate(config: unknown): FieldError[] {
    if (config !== undefined && (typeof config !== "object" || config === null || Array.isArray(config))) {
      return [{ path: "/config" }];
    }
    return [];
  },
  create(config: unknown) {
    const c = (config ?? {}) as FakeCommandRunnerConfig;
    const port: CommandRunner = {
      run: c.run ?? (async () => ({ status: "exited", exitCode: 1, output: "# fail 1\n" })),
    };
    return {
      port,
      dispose: () => undefined,
    };
  },
  exampleConfig: () => ({}),
});
