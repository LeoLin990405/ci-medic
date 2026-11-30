// Trusted two-stage launcher for local-ci host execution (C7-INT-02, R44a).
// Communicates with parent strictly via dedicated control channel fd 3 (NDJSON) — NEVER stdout/stderr.
// 1. Reads one JSON configuration line from stdin; emits { type: "ready" } on fd 3.
// 2. Waits for the "release" line on stdin.
// 3. Immediately verifies argv_sha256 (C1 requestHash) AND snapshot content hash (C1 verifyWorkCopy),
//    refusing symlinks & mismatch on fd 3 with 0 exec.
// 4. Launches trusted exec-helper.mjs inside the configured OS write-confinement layer with whitelisted env only,
//    forwarding exec_started / exec_failed / confinement_failed from exec-helper's internal fd 3 to parent's fd 3.
import { spawn } from "node:child_process";
import { closeSync, lstatSync, readdirSync, realpathSync, statSync, writeSync } from "node:fs";
import { register } from "node:module";
import { constants as osConstants } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF_PATH = fileURLToPath(import.meta.url);
const EXEC_HELPER_PATH = join(dirname(SELF_PATH), "exec-helper.mjs");
const NODE_EXEC_PATH = process.execPath;
const CANONICAL_SYSTEM_GIT_DIRS = ["/usr/bin", "/bin", "/opt/homebrew/bin", "/usr/local/bin"];

// R27-05 (A1 #6 / A2 Imp #1): map Node's string signal names to numeric signals BEFORE 128+N so a
// signal exit is never string-coerced ("128" + "SIGTERM" would collapse to exit code 1).
/**
 * Linux subreaper RX+EOF convergence. A still-running child counts as started only when FD 6
 * already reported WORKER_EXEC_CONFIRMED for the real target. RX+EOF alone, or a confirm that
 * arrives after a signal frame, does not.
 * @param {object} state
 */
export function linuxSubreaperCountsAsStarted(state) {
  if (!state || state.failureReported) return false;
  if (typeof state.execStatusBuf === "string" && state.execStatusBuf.includes("E")) return false;
  if (!(state.execStatusEnded === true && state.execStatusBuf === "RX")) return false;
  if (state.workerExitSignal !== null && state.workerExitSignal !== undefined) return false;
  if (state.childExitSignal !== null && state.childExitSignal !== undefined) return false;
  // R33-01 (A1 #1 / A2 #1): on the Linux subreaper path, WORKER_EXEC_CONFIRMED is the
  // ONLY positive target-exec proof. RX+EOF and a clean sub-128 exit can both be produced
  // by a worker killed before the target execve, so neither may promote exec_started.
  if (state.workerExecConfirmed === true) return true;
  if (state.isLinuxSubreaper === true) return false;
  return state.childExited === true && state.childExitCode !== null && state.childExitCode !== undefined;
}

function signalNumber(sig) {
  if (typeof sig === "number" && Number.isInteger(sig) && sig > 0) return sig;
  if (typeof sig === "string" && sig.length > 0) {
    const n = osConstants.signals[sig];
    return typeof n === "number" && Number.isInteger(n) && n > 0 ? n : null;
  }
  return null;
}

function verifyLauncherTrustedDir(dir, forbiddenRoots) {
  if (typeof dir !== "string" || !dir.startsWith("/")) return null;
  const roots = new Set();
  for (const r of forbiddenRoots) {
    if (typeof r !== "string" || r.length === 0) continue;
    const abs = resolve(r);
    roots.add(abs);
    try {
      roots.add(realpathSync(abs));
    } catch {
      // ignore
    }
  }
  const insideForbidden = (p) => {
    const vars = [resolve(p)];
    try {
      vars.push(realpathSync(p));
    } catch {
      // ignore
    }
    for (const v of vars) {
      for (const root of roots) {
        if (v === root || v.startsWith(`${root}/`)) return true;
      }
    }
    return false;
  };
  try {
    const dirSt = statSync(dir);
    if (!dirSt.isDirectory() || (dirSt.mode & 0o002) !== 0) return null;
    const realDir = realpathSync(dir);
    const realDirSt = statSync(realDir);
    if (!realDirSt.isDirectory() || (realDirSt.mode & 0o002) !== 0) return null;
    if (insideForbidden(dir) || insideForbidden(realDir)) return null;
    return realDir;
  } catch {
    return null;
  }
}

function buildLauncherTrustedTargetPath(trustedExecDir, forbiddenRoots) {
  const verifiedTrustedExecDir =
    typeof trustedExecDir === "string" && trustedExecDir.length > 0
      ? verifyLauncherTrustedDir(trustedExecDir, forbiddenRoots)
      : null;
  if (typeof trustedExecDir === "string" && trustedExecDir.length > 0 && verifiedTrustedExecDir === null) {
    return null;
  }

  let verifiedNodeDir = null;
  try {
    const realNode = realpathSync(NODE_EXEC_PATH);
    const st = statSync(realNode);
    if (st.isFile() && (st.mode & 0o111) !== 0 && (st.mode & 0o002) === 0) {
      verifiedNodeDir = verifyLauncherTrustedDir(dirname(realNode), forbiddenRoots);
    }
  } catch {
    // ignore
  }

  const dirs = [];
  const pushUnique = (d) => {
    if (d !== null && !dirs.includes(d)) dirs.push(d);
  };
  pushUnique(verifiedTrustedExecDir);
  pushUnique(verifiedNodeDir);
  for (const sysDir of CANONICAL_SYSTEM_GIT_DIRS) {
    pushUnique(verifyLauncherTrustedDir(sysDir, forbiddenRoots));
  }
  if (dirs.length === 0) return null;
  return {
    pathEnv: dirs.join(":"),
    verifiedTrustedExecDir,
  };
}

function resolveLauncherTrustedGitDir(preferredDir, forbiddenRoots) {
  const roots = new Set();
  for (const r of forbiddenRoots) {
    if (typeof r !== "string" || r.length === 0) continue;
    const abs = resolve(r);
    roots.add(abs);
    try {
      roots.add(realpathSync(abs));
    } catch {
      // ignore
    }
  }
  const insideForbidden = (p) => {
    const vars = [resolve(p)];
    try {
      vars.push(realpathSync(p));
    } catch {
      // ignore
    }
    for (const v of vars) {
      for (const root of roots) {
        if (v === root || v.startsWith(`${root}/`)) return true;
      }
    }
    return false;
  };
  const candidates =
    typeof preferredDir === "string" && CANONICAL_SYSTEM_GIT_DIRS.includes(preferredDir)
      ? [preferredDir, ...CANONICAL_SYSTEM_GIT_DIRS]
      : CANONICAL_SYSTEM_GIT_DIRS;
  for (const sysDir of candidates) {
    try {
      const dirSt = statSync(sysDir);
      if (!dirSt.isDirectory() || (dirSt.mode & 0o002) !== 0) continue;
      const realDir = realpathSync(sysDir);
      const realDirSt = statSync(realDir);
      if (!realDirSt.isDirectory() || (realDirSt.mode & 0o002) !== 0) continue;
      if (insideForbidden(sysDir) || insideForbidden(realDir)) continue;
      const gitPath = join(sysDir, "git");
      const st = statSync(gitPath);
      if (!st.isFile() || (st.mode & 0o111) === 0 || (st.mode & 0o002) !== 0) continue;
      const realGit = realpathSync(gitPath);
      const realSt = statSync(realGit);
      if (!realSt.isFile() || (realSt.mode & 0o111) === 0 || (realSt.mode & 0o002) !== 0) continue;
      const realGitDir = dirname(realGit);
      const realGitDirSt = statSync(realGitDir);
      if (!realGitDirSt.isDirectory() || (realGitDirSt.mode & 0o002) !== 0) continue;
      if (insideForbidden(gitPath) || insideForbidden(realGit) || insideForbidden(realGitDir)) continue;
      return realGitDir;
    } catch {
      continue;
    }
  }
  return null;
}

await register("../../../register-ts.mjs", pathToFileURL(SELF_PATH).href);
const { requestHash, verifyWorkCopy } = await import("../../../shared-kernel/index.js");

function sendControl(msg) {
  try {
    writeSync(3, `${JSON.stringify(msg)}\n`);
  } catch {
    // Parent closed fd 3.
  }
}

function containsSymlink(dir) {
  try {
    const stack = [dir];
    while (stack.length > 0) {
      const cur = stack.pop();
      for (const name of readdirSync(cur)) {
        const abs = join(cur, name);
        const st = lstatSync(abs);
        if (st.isSymbolicLink()) return true;
        if (st.isDirectory()) stack.push(abs);
      }
    }
    return false;
  } catch {
    return true;
  }
}

function createStdinLineReader() {
  let buffer = "";
  let ended = false;
  const queued = [];
  const waiters = [];

  const flush = () => {
    while (waiters.length > 0 && (queued.length > 0 || ended)) {
      const w = waiters.shift();
      if (queued.length > 0) {
        w.resolve(queued.shift());
      } else {
        w.resolve(null);
      }
    }
  };

  process.stdin.on("data", (chunk) => {
    buffer += chunk.toString("utf8");
    let nl = buffer.indexOf("\n");
    while (nl !== -1) {
      queued.push(buffer.slice(0, nl));
      buffer = buffer.slice(nl + 1);
      nl = buffer.indexOf("\n");
    }
    flush();
  });
  process.stdin.on("end", () => {
    ended = true;
    flush();
  });
  process.stdin.on("error", () => {
    ended = true;
    flush();
  });

  return {
    nextLine() {
      if (queued.length > 0) {
        return Promise.resolve(queued.shift());
      }
      if (ended) {
        return Promise.resolve(null);
      }
      return new Promise((resolveFn) => {
        waiters.push({ resolve: resolveFn });
      });
    },
  };
}

async function main() {
  const stdinReader = createStdinLineReader();
  const configLine = await stdinReader.nextLine();
  if (configLine === null) {
    throw new Error("launcher closed before config");
  }
  sendControl({ type: "ready" });
  const releaseLine = await stdinReader.nextLine();
  if (releaseLine === null) {
    throw new Error("launcher closed before release");
  }
  if (releaseLine.trim() !== "release") {
    sendControl({ type: "refused", code: "snapshot_mismatch" });
    process.exit(4);
  }
  const cfg = JSON.parse(configLine);
  const {
    snapshotDir,
    argv,
    expectedArgvSha256,
    expectedBaseTree,
    scenarioId,
    lockEntry,
    confinement,
    scratchDir,
    outsideProbeFile,
    beforeFinalExecVerifyModule,
    pauseDir,
    hasScopeFd,
    trustedGitDir,
    trustedExecDir,
    env,
  } = cfg;

  // R8-01 (A1 C1): force cwd "/" and restrict PATH strictly to verified canonical system git dir BEFORE verifyWorkCopy!
  process.chdir("/");
  const verifiedGitDir = resolveLauncherTrustedGitDir(trustedGitDir, [snapshotDir, scratchDir]);
  if (verifiedGitDir === null) {
    sendControl({ type: "exec_failed", message: "trusted system git directory unavailable", pre_exec_confirmed: true });
    process.exit(127);
  }
  process.env["PATH"] = verifiedGitDir;
  if (typeof scratchDir === "string" && scratchDir.length > 0) {
    process.env["TMPDIR"] = scratchDir;
  }
  for (const k of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_INDEX_FILE",
    "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT",
    "GIT_EXEC_PATH",
    "GIT_TEMPLATE_DIR",
    "GIT_EXTERNAL_DIFF",
    "GIT_SSH_COMMAND",
  ]) {
    delete process.env[k];
  }

  // Authoritative pre-exec argv check via C1 requestHash
  if (!Array.isArray(argv) || argv.length === 0 || requestHash(argv) !== expectedArgvSha256) {
    sendControl({ type: "refused", code: "argv_mismatch" });
    process.exit(2);
  }

  // Authoritative pre-exec snapshot verification via C1 verifyWorkCopy (R44a)
  const effectiveLockEntry = lockEntry ?? {
    scenarios: [{ id: scenarioId ?? "default", base_tree: expectedBaseTree }],
  };
  const effectiveScenarioId = scenarioId ?? "default";
  if (containsSymlink(snapshotDir)) {
    sendControl({ type: "refused", code: "snapshot_mismatch" });
    process.exit(4);
  }
  const checked = verifyWorkCopy(effectiveLockEntry, effectiveScenarioId, snapshotDir, "base");
  if (!checked.ok) {
    sendControl({ type: "refused", code: "snapshot_mismatch" });
    process.exit(4);
  }

  // R9-01 (A1 C1 / A2 #1): Build constrained trusted target PATH independently inside launcher.mjs
  // (NEVER propagate untrusted caller PATH into exec-helper or target subprocesses).
  const verifiedTarget = buildLauncherTrustedTargetPath(trustedExecDir, [snapshotDir, scratchDir]);
  if (verifiedTarget === null) {
    sendControl({ type: "exec_failed", message: "trusted target toolchain PATH unavailable", pre_exec_confirmed: true });
    process.exit(127);
  }

  // R11-05 (A2 #9 / C7-INT-02a [env]): Keep CIMEDIC_PRECHECK_RUN_ID on supervisor launcher.mjs only;
  // pass exact 5-key whitelist to exec-helper/target.
  const whitelistedEnv = {
    PATH: verifiedTarget.pathEnv,
    LANG: env.LANG,
    NODE_ENV: "test",
    HOME: scratchDir,
    TMPDIR: scratchDir,
  };

  const isLinuxSubreaper = Boolean(confinement && confinement.kind === "linux-subreaper");
  const hasReapReceiptFd = Boolean(isLinuxSubreaper && cfg.hasReapReceiptFd === true);
  const innerArgv = [NODE_EXEC_PATH, EXEC_HELPER_PATH];
  let cmd = innerArgv[0];
  let cmdArgs = innerArgv.slice(1);
  const requireVerifiedBwrapArgs = () => {
    if (
      Array.isArray(confinement?.bwrapArgs) &&
      confinement.bwrapArgs.length > 0 &&
      confinement.bwrapArgs.every((a) => typeof a === "string" && a.length > 0)
    ) {
      return [...confinement.bwrapArgs];
    }
    sendControl({ type: "confinement_failed", message: "missing verified bwrapArgs" });
    process.exit(4);
  };
  if (
    confinement &&
    (confinement.kind === "seatbelt" || confinement.kind === "seatbelt-custody") &&
    typeof confinement.profile === "string"
  ) {
    cmd = "/usr/bin/sandbox-exec";
    cmdArgs = ["-p", confinement.profile, ...innerArgv];
  } else if (confinement && confinement.kind === "bwrap") {
    if (typeof confinement.binaryPath !== "string" || !confinement.binaryPath.startsWith("/")) {
      sendControl({ type: "confinement_failed", message: "missing verified absolute bwrap binaryPath" });
      process.exit(4);
    }
    cmd = confinement.binaryPath;
    cmdArgs = [...requireVerifiedBwrapArgs(), ...innerArgv];
  } else if (confinement && confinement.kind === "bwrap-custody") {
    if (typeof confinement.binaryPath !== "string" || !confinement.binaryPath.startsWith("/")) {
      sendControl({ type: "confinement_failed", message: "missing verified absolute bwrap binaryPath" });
      process.exit(4);
    }
    cmd = confinement.binaryPath;
    cmdArgs = [...requireVerifiedBwrapArgs(), ...innerArgv];
  } else if (isLinuxSubreaper) {
    // R11-04 / R12-04 (A1 C3 / A2 #2): Unprivileged Linux PR_SET_CHILD_SUBREAPER wrapper isolated in its own
    // session/PGID (`detached: true` + `os.setpgid(0, 0)`) while exec-helper/target runs in a separate
    // worker PGID (`preexec_fn=os.setpgrp`). Dedicated FD 6 delivers WORKER_PGID + SUBREAPER_META + REAP_CONFIRMED/REAP_UNCONFIRMED;
    // optional FD 7 receives durable `<runId>.reaped` confirmation receipt for cross-restart supervisor recovery.
    if (typeof confinement.command === "string" && confinement.command.startsWith("/")) {
      cmd = confinement.command;
      cmdArgs = [...innerArgv];
    } else {
      const subreaperPy = typeof confinement.subreaperPy === "string" ? confinement.subreaperPy : "";
      if (!subreaperPy) {
        sendControl({ type: "confinement_failed", message: "missing linux-subreaper payload" });
        process.exit(4);
      }
      cmd = "/usr/bin/python3";
      cmdArgs = ["-I", "-S", "-c", subreaperPy, ...innerArgv];
    }
  } else if (confinement && confinement.kind === "custom" && typeof confinement.command === "string") {
    cmd = confinement.command;
    cmdArgs = Array.isArray(confinement.args) ? confinement.args : [];
  }

  // Pass inherited read-only LOCK_SH scope fd (FD 4 in launcher) as FD 0 (stdin) of exec-helper
  // so it survives Node's process.execve() with FD_CLOEXEC=0 and stays held by setsid()+clean-env
  // descendants; pass JSON config on dedicated FD 5 pipe instead of stdin (R7-01 / A1 C2).
  // For linux-subreaper, spawn detached into its own PGID with dedicated FD 6 reap-status pipe,
  // optional FD 7 durable reap-receipt fd (inherited from launcher FD 5), and FD 8 pre-exec gate pipe
  // so supervisor persists `(subreaper_pid, subreaper_start_time)` + `(worker_pgid, worker_start_time)`
  // BEFORE permitting target `execve` (R13-04 / A1 #3 / A2 #3).
  const child = spawn(cmd, cmdArgs, {
    cwd: "/",
    env: whitelistedEnv,
    ...(isLinuxSubreaper ? { detached: true } : {}),
    stdio: isLinuxSubreaper
      ? [
          hasScopeFd ? 4 : "ignore",
          "inherit",
          "inherit",
          "pipe",
          "pipe",
          "pipe",
          "pipe",
          hasReapReceiptFd ? 5 : "ignore",
          "pipe",
        ]
      : [hasScopeFd ? 4 : "ignore", "inherit", "inherit", "pipe", "pipe", "pipe"],
  });
  if (hasScopeFd) {
    try {
      closeSync(4);
    } catch {
      // Already closed.
    }
  }
  if (hasReapReceiptFd) {
    try {
      closeSync(5);
    } catch {
      // Already closed.
    }
  }

  let innerPid = null;
  let workerPgid = null;
  let execStarted = false;
  let failureReported = false;
  let refusedExitCode = null;
  let childExited = false;
  let childExitCode = null;
  let childExitSignal = null;
  // R26-05 (A1 Imp #2 / A2 Imp #2): the Linux subreaper reports `WORKER_SIGNAL:<signum>` on FD 6 so a
  // signal death of the worker is not collapsed into a normal exit code (128+N) at the subreaper boundary.
  let workerExitSignal = null;
  // R28-04 (A2 #4): positive exec proof from the subreaper. FD 4 "X" is written BEFORE execve, so
  // "RX"+EOF alone cannot distinguish a successful exec from a pre-exec signal death. The subreaper
  // emits WORKER_EXEC_CONFIRMED once it observes the worker's /proc cmdline change (the kernel fact of
  // execve); only that — or a normal (non-signal) exit at the FD 6 EOF barrier — confirms exec_started.
  let workerExecConfirmed = false;
  // R27-05 (A1 #6 / A2 Imp #1): the FD 6 signal pipe is drained to EOF deterministically before any
  // final exec_started / exit classification (every WORKER_SIGNAL frame precedes the subreaper's EOF).
  let reapStatus = null;
  let reapStatusEnded = false;
  let innerCtrlBuf = "";
  let execStatusBuf = "";
  let execStatusEnded = false;
  let reapStatusBuf = "";
  // R25-02 (A1 #2 / A2 Imp #1): once the exec-helper config is written the wrapper is released toward
  // execve; any abnormal exit afterwards without exec_started is `exec_uncertain`, NOT a confirmed
  // pre-exec failure. `pre_exec_confirmed` is true ONLY before release or on a structured "E:" frame.
  let configReleased = false;
  const preExecConfirmedNow = () =>
    !configReleased || (execStatusBuf.includes("E:") && !execStatusBuf.includes("X"));

  const reportStructuredFd4Error = (buf) => {
    const idx = buf.indexOf("E:");
    const detail = idx >= 0 ? buf.slice(idx + 2).trim() : "process.execve failed";
    if (detail.startsWith("refused:")) {
      const refusedCode = detail.slice("refused:".length).trim() === "argv_mismatch" ? "argv_mismatch" : "snapshot_mismatch";
      refusedExitCode = refusedCode === "argv_mismatch" ? 2 : 4;
      if (!failureReported) {
        failureReported = true;
        sendControl({ type: "refused", code: refusedCode });
      }
      return;
    }
    if (!failureReported) {
      failureReported = true;
      sendControl({ type: "exec_failed", message: detail || "process.execve failed", pre_exec_confirmed: true });
    }
  };

  let resolveSubreaperReady = null;
  const subreaperReadyP = new Promise((r) => {
    resolveSubreaperReady = r;
  });
  let resolveWorkerMeta = null;
  const workerMetaP = new Promise((r) => {
    resolveWorkerMeta = r;
  });

  if (isLinuxSubreaper) {
    reapStatus = child.stdio[6];
    if (reapStatus) {
      reapStatus.on("data", (chunk) => {
        reapStatusBuf += chunk.toString("utf8");
        let nl = reapStatusBuf.indexOf("\n");
        while (nl !== -1) {
          const line = reapStatusBuf.slice(0, nl).trim();
          reapStatusBuf = reapStatusBuf.slice(nl + 1);
          if (line.startsWith("SUBREAPER_READY:")) {
            const parts = line.slice("SUBREAPER_READY:".length).trim().split(":");
            const subPid = Number(parts[0]);
            const subStart = parts[1] && parts[1].length > 0 ? parts[1] : null;
            sendControl({
              type: "subreaper_ready",
              subreaperPid: Number.isInteger(subPid) && subPid > 1 ? subPid : (child.pid ?? null),
              ...(subStart ? { subreaperStartTime: subStart } : {}),
            });
            resolveSubreaperReady?.(true);
            resolveSubreaperReady = null;
          } else if (line.startsWith("WORKER_PGID:")) {
            const parsedPgid = Number(line.slice("WORKER_PGID:".length).trim());
            if (Number.isInteger(parsedPgid) && parsedPgid > 1 && workerPgid === null) {
              workerPgid = parsedPgid;
            }
          } else if (line.startsWith("SUBREAPER_META:")) {
            const parts = line.slice("SUBREAPER_META:".length).trim().split(":");
            const subPid = Number(parts[0]);
            const subStart = parts[1] && parts[1].length > 0 ? parts[1] : null;
            const wPgid = Number(parts[2]);
            const wStart = parts[3] && parts[3].length > 0 ? parts[3] : null;
            if (Number.isInteger(wPgid) && wPgid > 1) {
              workerPgid = wPgid;
              sendControl({
                type: "worker_pgid",
                pgid: wPgid,
                subreaperPid: Number.isInteger(subPid) && subPid > 1 ? subPid : (child.pid ?? null),
                ...(wStart ? { workerStartTime: wStart } : {}),
                ...(subStart ? { subreaperStartTime: subStart } : {}),
              });
              resolveWorkerMeta?.(true);
              resolveWorkerMeta = null;
            }
          } else if (line.startsWith("REAP_CONFIRMED:")) {
            const token = line.slice("REAP_CONFIRMED:".length).trim();
            sendControl({ type: "subreaper_reap_confirmed", token });
          } else if (line === "REAP_CONFIRMED") {
            sendControl({ type: "subreaper_reap_confirmed" });
          } else if (line.startsWith("REAP_UNCONFIRMED:")) {
            const reason = line.slice("REAP_UNCONFIRMED:".length).trim() || "reap_unconfirmed";
            sendControl({ type: "subreaper_reap_unconfirmed", reason });
          } else if (line.startsWith("WORKER_SIGNAL:")) {
            const signum = Number(line.slice("WORKER_SIGNAL:".length).trim());
            if (Number.isInteger(signum) && signum > 0) {
              workerExitSignal = signum;
            }
          } else if (line === "WORKER_EXEC_CONFIRMED") {
            // R32-01: the subreaper emits this only for the real target execve. A signal frame
            // already in hand means the confirm is not a start.
            if (workerExitSignal === null) {
              workerExecConfirmed = true;
            }
            if (
              linuxSubreaperCountsAsStarted({
                execStatusBuf,
                execStatusEnded,
                workerExecConfirmed,
                workerExitSignal,
                childExitSignal,
                failureReported,
                execStarted,
                isLinuxSubreaper: true,
                childExited,
                childExitCode,
              })
            ) {
              emitExecStartedOnce();
            }
          }
          nl = reapStatusBuf.indexOf("\n");
        }
      });
      reapStatus.on("end", () => {
        reapStatusEnded = true;
      });
    }

    // R12-04 (A2 #2): NEVER blind-signal cached `-workerPgid` or `process.kill(child.pid, ...)` after exit!
    // Signal ONLY our direct unreaped `child` handle (`!childExited`) with SIGTERM so the subreaper itself
    // verifies & reaps its own worker + adopted descendants safely.
    const forwardStopToSubreaper = () => {
      if (!childExited) {
        try {
          child.kill("SIGTERM");
        } catch {
          // ignore ESRCH
        }
      }
    };
    process.on("SIGTERM", forwardStopToSubreaper);
    process.on("SIGINT", forwardStopToSubreaper);
  }

  const emitExecStartedOnce = () => {
    if (execStarted) return;
    execStarted = true;
    sendControl({ type: "exec_started", pid: innerPid ?? child.pid ?? null });
  };

  const innerCtrl = child.stdio[3];
  if (innerCtrl) {
    innerCtrl.on("data", (chunk) => {
      innerCtrlBuf += chunk.toString("utf8");
      let nl = innerCtrlBuf.indexOf("\n");
      while (nl !== -1) {
        const line = innerCtrlBuf.slice(0, nl).trim();
        innerCtrlBuf = innerCtrlBuf.slice(nl + 1);
        if (line.length > 0) {
          try {
            const msg = JSON.parse(line);
            if (msg.type === "exec_pid") {
              if (typeof msg.pid === "number") innerPid = msg.pid;
            } else if (msg.type === "refused") {
              failureReported = true;
              sendControl({ type: "refused", code: msg.code === "argv_mismatch" ? "argv_mismatch" : "snapshot_mismatch" });
            } else if (msg.type === "confinement_failed") {
              failureReported = true;
              sendControl({ type: "confinement_failed", message: String(msg.message ?? "confinement failed") });
            } else if (msg.type === "exec_failed") {
              failureReported = true;
              sendControl({
                type: "exec_failed",
                message: String(msg.message ?? "exec failed"),
                pre_exec_confirmed: msg.pre_exec_confirmed === false ? false : true,
              });
            }
          } catch {
            // Ignore malformed control frame; missing O_CLOEXEC RX+EOF fails closed.
          }
        }
        nl = innerCtrlBuf.indexOf("\n");
      }
    });
  }

  // Dedicated O_CLOEXEC exec-status pipe (FD 4, R4 A1-#1 / A2-#1):
  // Confirm target start ONLY when FD 4 delivered "R" + "X" + kernel EOF with NO "E" and NO pre-exec signal kill.
  const execStatus = child.stdio[4];
  if (execStatus) {
    execStatus.on("data", (chunk) => {
      execStatusBuf += chunk.toString("utf8");
    });
    execStatus.on("end", () => {
      execStatusEnded = true;
      if (execStatusBuf.includes("E")) {
        reportStructuredFd4Error(execStatusBuf);
        return;
      }
      if (execStatusBuf === "RX" && !failureReported) {
        // R28-04 (A2 #4): exec_started requires NON-AMBIGUOUS exec-vs-signal evidence. Positive exec
        // proof (WORKER_EXEC_CONFIRMED) or a clean non-signal exit confirms start; a signal death
        // without exec proof is a pre-exec death and stays unconfirmed (never defaulted to started).
        const subreaperStartState = () => ({
          execStatusBuf,
          execStatusEnded,
          workerExecConfirmed,
          workerExitSignal,
          childExitSignal,
          failureReported,
          execStarted,
          isLinuxSubreaper,
          childExited,
          childExitCode,
        });
        const decideAfterDeathEvidence = () => {
          if (failureReported || execStarted) return;
          // R29-03: a subreaper stop (exit 128+N) with no WORKER_SIGNAL and no exec proof is not a
          // start. A clean exit code below 128 with no signal frame still counts, so fakes that
          // exit 0 without WORKER_EXEC_CONFIRMED keep working.
          if (linuxSubreaperCountsAsStarted(subreaperStartState())) {
            emitExecStartedOnce();
          }
        };
        // Positive exec proof already in hand: emit promptly (timely for a running worker; a later
        // WORKER_SIGNAL is then a POST-exec death and cannot retract the confirmed start).
        if (linuxSubreaperCountsAsStarted(subreaperStartState())) {
          emitExecStartedOnce();
          return;
        }
        if (childExited) {
          if (isLinuxSubreaper && !reapStatusEnded) {
            reapStatus?.once("end", decideAfterDeathEvidence);
            return;
          }
          decideAfterDeathEvidence();
          return;
        }
        if (isLinuxSubreaper) {
          // Subreaper alive: FD 4 "RX"+EOF is ambiguous (exec succeeded vs worker killed before execve).
          // Do NOT guess with a few setImmediate turns — wait for the deterministic FD 6 EOF barrier
          // (every WORKER_SIGNAL frame precedes the subreaper closing the pipe) or a WORKER_EXEC_CONFIRMED
          // positive proof (handled in the FD 6 parser). This is the branch the auditor flagged: a
          // pre-exec WORKER_SIGNAL arriving slightly after FD 4 EOF must withhold exec_started.
          if (!reapStatusEnded) {
            reapStatus?.once("end", decideAfterDeathEvidence);
          } else {
            decideAfterDeathEvidence();
          }
          return;
        }
        // Non-subreaper: the child IS the worker, so FD 4 EOF + a still-live child is itself exec proof
        // (a death would exit the child). Drain a bounded number of turns so a racing child.on("exit")
        // signal notification is observed before emitting (R24-04 / R26-05).
        let drainTurns = 3;
        const drain = () => {
          if (failureReported || childExitSignal !== null || workerExitSignal !== null) return;
          if (workerExecConfirmed) {
            emitExecStartedOnce();
            return;
          }
          if (childExited) {
            decideAfterDeathEvidence();
            return;
          }
          if (drainTurns <= 0) {
            emitExecStartedOnce();
            return;
          }
          drainTurns -= 1;
          setImmediate(drain);
        };
        drain();
      }
    });
  }

  const configPipe = child.stdio[5];
  configPipe?.on("error", () => {
    // Wrapper may exit early before reading config (e.g., sandbox_apply failure).
  });
  const writeExecHelperConfig = () => {
    configReleased = true;
    configPipe?.write(
      `${JSON.stringify({
        argv,
        expectedArgvSha256,
        snapshotDir,
        scratchDir,
        scenarioId: effectiveScenarioId,
        lockEntry: effectiveLockEntry,
        outsideProbeFile: confinement ? outsideProbeFile : null,
        trustedGitDir: verifiedGitDir,
        ...(verifiedTarget.verifiedTrustedExecDir !== null
          ? { trustedExecDir: verifiedTarget.verifiedTrustedExecDir }
          : {}),
        ...(beforeFinalExecVerifyModule ? { beforeFinalExecVerifyModule } : {}),
        ...(pauseDir ? { pauseDir } : {}),
      })}\n`,
    );
    configPipe?.end();
  };

  child.on("exit", (code, signal) => {
    childExited = true;
    childExitCode = code;
    resolveSubreaperReady?.(false);
    resolveSubreaperReady = null;
    resolveWorkerMeta?.(false);
    resolveWorkerMeta = null;
    if (!execStarted && signal) {
      childExitSignal = signal;
    }
  });

  if (isLinuxSubreaper) {
    const gatePipe = child.stdio[8];
    gatePipe?.on("error", () => {
      // Subreaper exited before reading gate.
    });
    void (async () => {
      const subReady = await subreaperReadyP;
      if (!subReady || childExited) {
        gatePipe?.end();
        configPipe?.end();
        return;
      }
      const ackSub = await stdinReader.nextLine();
      const ackSubTrimmed = ackSub === null ? "" : ackSub.trim();
      const hasValidTokenAck =
        ackSubTrimmed.startsWith("subreaper_persisted:") &&
        /^[0-9a-f]{64}$/.test(ackSubTrimmed.slice("subreaper_persisted:".length).trim());
      if (!hasValidTokenAck || childExited) {
        gatePipe?.end();
        configPipe?.end();
        if (!childExited) {
          try {
            child.kill("SIGTERM");
          } catch {
            // ignore
          }
        }
        return;
      }
      const reapToken = ackSubTrimmed.slice("subreaper_persisted:".length).trim();
      gatePipe?.write(`GO:${reapToken}\n`);
      gatePipe?.end();

      const workerReady = await workerMetaP;
      if (!workerReady || childExited) {
        configPipe?.end();
        return;
      }
      const ackWorker = await stdinReader.nextLine();
      if (ackWorker === null || ackWorker.trim() !== "worker_persisted" || childExited) {
        configPipe?.end();
        if (!childExited) {
          try {
            child.kill("SIGTERM");
          } catch {
            // ignore
          }
        }
        return;
      }
      writeExecHelperConfig();
    })();
  } else {
    writeExecHelperConfig();
  }

  child.on("error", (err) => {
    if (!failureReported) {
      failureReported = true;
      sendControl({ type: "exec_failed", message: err.message, pre_exec_confirmed: preExecConfirmedNow() });
    }
    process.exit(127);
  });
  child.on("close", (code, signal) => {
    const finalizeClose = () => {
      if (!execStarted) {
        // R34-01 (A1 #1 + A2 #1): route EVERY Linux entry/close decision through the SAME
        // WORKER_EXEC_CONFIRMED-based predicate. RX + EOF + a wrapper exit below 128 is NOT target
        // exec proof: a shim that wrote X and then died on receipt write (exit 1, no WORKER_SIGNAL)
        // must yield exec_failed, never exec_started. No RX-only fallback exists anywhere.
        if (
          linuxSubreaperCountsAsStarted({
            execStatusBuf,
            execStatusEnded,
            workerExecConfirmed,
            workerExitSignal,
            childExitSignal,
            failureReported,
            execStarted,
            isLinuxSubreaper,
            childExited,
            childExitCode,
          })
        ) {
          emitExecStartedOnce();
        }
      }
      if (!execStarted) {
        if (!failureReported) {
          if (execStatusBuf.includes("E:")) {
            reportStructuredFd4Error(execStatusBuf);
          } else {
            failureReported = true;
            sendControl({
              type: "exec_failed",
              message: `confinement wrapper exited (${code ?? signal ?? "unknown"}) before target command started`,
              pre_exec_confirmed: preExecConfirmedNow(),
            });
          }
        }
        process.exit(refusedExitCode ?? 127);
      }
      // R27-05 (A1 #6 / A2 Imp #1): UNIFIED typed exit protocol on BOTH the non-subreaper and the
      // Linux subreaper paths — Node string signal names are mapped to numbers before 128+N, and
      // the subreaper path no longer bypasses the target_exited frame (CommandRunResult.signal).
      const effSignal = signalNumber(signal) ?? workerExitSignal;
      const finalCode = effSignal !== null ? 128 + effSignal : (code ?? 1);
      sendControl({ type: "target_exited", exitCode: finalCode, ...(effSignal !== null ? { signal: effSignal } : {}) });
      if (!isLinuxSubreaper) {
        // Hold our verified tagged PGID leadership alive briefly while host supervisor terminates `-pgid`
        // so untagged surviving grandchildren (under the exact 5-key [env] whitelist) are reaped safely
        // without ever relying on blind `-pgid` kills after leader exit (R11-05 / R1-3).
        setTimeout(() => process.exit(finalCode), 3_000);
        return;
      }
      process.exit(finalCode);
    };
    // R27-05 (A2 Imp #1): drain the FD 6 signal pipe to EOF deterministically before the final exit
    // classification so a WORKER_SIGNAL frame queued at wrapper exit is never missed (no setImmediate
    // guessing). The subreaper closes FD 6 on exit, so EOF is guaranteed once the wrapper is gone.
    if (isLinuxSubreaper && reapStatus !== null && !reapStatusEnded) {
      reapStatus.once("end", finalizeClose);
      return;
    }
    finalizeClose();
  });
}

main().catch((err) => {
  sendControl({ type: "exec_failed", message: err instanceof Error ? err.message : String(err), pre_exec_confirmed: true });
  process.exit(127);
});
