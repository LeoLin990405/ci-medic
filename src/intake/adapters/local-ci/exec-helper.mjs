// Trusted inner bootstrap executed inside OS write-confinement immediately before target argv starts
// (C7-INT-02, C7-INT-02a [no-start], R44c①, H-18 S7, R4 A1-#1 / A2-#1).
// 1. Reads one JSON line from stdin ({ argv, expectedArgvSha256, snapshotDir, scenarioId, lockEntry, outsideProbeFile, beforeFinalExecVerifyModule, pauseDir, precheckRunId }).
// 2. When confined (outsideProbeFile !== null), proves write-confinement is actually active by verifying
//    creating outsideProbeFile fails; if writable, refuses execution on fd 3.
// 3. Writes "R" to O_CLOEXEC exec-status pipe (fd 4) once ready.
// 4. In NODE_ENV=test only, honours optional `shim.after_go` pauseDir or `beforeFinalExecVerifyModule` tamper seam.
// 5. Synchronously resolves argv[0] in trusted PATH, binds snapshotDir via lstatSync + chdir + cwd (dev, ino)
//    verification, sends exec_pid on fd 3, closes fd 3 BEFORE calling AUTHORITATIVE C1 requestHash(argv) AND
//    C1 verifyWorkCopy(lockEntry, scenarioId, ".", "base").
//    - On refusal after closeCtrl(): writes "E:refused:<code>\n" to fd 4, closes fd 4, exits 2/4.
//    - On verifyWorkCopy ok: ONLY writes "X" to fd 4 (leaving fd 4 open) and calls native process.execve()
//      with the exact 5-key [env] whitelist { PATH, LANG, NODE_ENV, HOME, TMPDIR }.
//    - If process.execve() succeeds: kernel atomically closes fd 4 via O_CLOEXEC (launcher observes R + X + EOF, no E).
//    - If process.execve() throws: catch block writes "E:<msg>\n" to fd 4, closes fd 4, and exits 127.
import {
  accessSync,
  closeSync,
  constants,
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createRequire, register } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const SELF_PATH = fileURLToPath(import.meta.url);
const CANONICAL_SYSTEM_GIT_DIRS = ["/usr/bin", "/bin", "/opt/homebrew/bin", "/usr/local/bin"];
await register("../../../register-ts.mjs", pathToFileURL(SELF_PATH).href);
const { requestHash, verifyWorkCopy } = await import("../../../shared-kernel/index.js");

function resolveExecHelperTrustedGitDir(preferredDir, snapshotDir) {
  const forbid = new Set();
  if (typeof snapshotDir === "string" && snapshotDir.length > 0) {
    forbid.add(resolve(snapshotDir));
    try {
      forbid.add(realpathSync(snapshotDir));
    } catch {
      // ignore
    }
  }
  const insideSnapshot = (p) => {
    const vars = [resolve(p)];
    try {
      vars.push(realpathSync(p));
    } catch {
      // ignore
    }
    for (const v of vars) {
      for (const root of forbid) {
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
      if (insideSnapshot(sysDir) || insideSnapshot(realDir)) continue;
      const gitPath = join(sysDir, "git");
      const st = statSync(gitPath);
      if (!st.isFile() || (st.mode & 0o111) === 0 || (st.mode & 0o002) !== 0) continue;
      const realGit = realpathSync(gitPath);
      const realSt = statSync(realGit);
      if (!realSt.isFile() || (realSt.mode & 0o111) === 0 || (realSt.mode & 0o002) !== 0) continue;
      const realGitDir = dirname(realGit);
      const realGitDirSt = statSync(realGitDir);
      if (!realGitDirSt.isDirectory() || (realGitDirSt.mode & 0o002) !== 0) continue;
      if (insideSnapshot(gitPath) || insideSnapshot(realGit) || insideSnapshot(realGitDir)) continue;
      return realGitDir;
    } catch {
      continue;
    }
  }
  return null;
}

function sendCtrl(msg) {
  try {
    writeSync(3, `${JSON.stringify(msg)}\n`);
  } catch {
    // Control channel already closed by launcher or self.
  }
}

function closeCtrl() {
  try {
    closeSync(3);
  } catch {
    // Already closed.
  }
}

function writeExecStatus(text) {
  try {
    writeSync(execStatusFd, text);
  } catch {
    // Status pipe unavailable or already closed.
  }
}

function closeExecStatus() {
  try {
    closeSync(execStatusFd);
  } catch {
    // Already closed.
  }
}

const TARGET_PROOF_FD = 9;
let targetProofFd = TARGET_PROOF_FD;
let execStatusFd = 4;

function markTargetExecFailed() {
  try {
    writeSync(targetProofFd, Buffer.from("1"));
  } catch {
    // The supervisor did not install a proof fd (seatbelt / bwrap / direct shim).
  }
}

// R33-01: FD_CLOEXEC is a per-descriptor flag, so an inherited Unix socket cannot be
// "re-opened" through /proc/self/fd (Linux returns ENXIO). fcntl(F_SETFD) on the ORIGINAL
// descriptor is the only portable proof, and F_GETFD must read the bit back before execve.
const F_GETFD = 1;
const F_SETFD = 2;
const FD_CLOEXEC = 1;
const TARGET_PROOF_FD_ENV = "CIMEDIC_TARGET_PROOF_FD";

function loadFcntl() {
  try {
    const suppressWarning = () => {};
    process.on("warning", suppressWarning);
    try {
      const ffi = createRequire(import.meta.url)("node:ffi");
      const libraryPath =
        process.platform === "darwin" ? "/usr/lib/system/libsystem_kernel.dylib" : "libc.so.6";
      const handle = ffi.dlopen(libraryPath, {
        // __fcntl is a fixed-arity libc wrapper. macOS variadic fcntl arguments are
        // passed on the stack, which a normal libffi call cannot express.
        __fcntl: { arguments: ["int32", "int32", "int32"], return: "int32" },
        fcntl: { arguments: ["int32", "int32", "int32"], return: "int32" },
      });
      const fn = handle.functions.__fcntl ?? handle.functions.fcntl;
      return typeof fn === "function" ? fn : null;
    } finally {
      process.removeListener("warning", suppressWarning);
    }
  } catch {
    return null;
  }
}

const fcntlFn = loadFcntl();

function setAndVerifyFdCloexec(fd) {
  if (process.env.NODE_ENV === "test" && process.env.CIMEDIC_EXEC_PROOF_FORCE_CLOEXEC_FAIL === "1") {
    return { ok: false, reason: "forced_test_failure" };
  }
  if (fcntlFn === null) return { ok: false, reason: "fcntl_unavailable" };
  const before = fcntlFn(fd, F_GETFD, 0);
  if (before < 0) return { ok: false, reason: `getfd:${fd}` };
  if ((before & FD_CLOEXEC) === 0 && fcntlFn(fd, F_SETFD, before | FD_CLOEXEC) < 0) {
    return { ok: false, reason: `setfd:${fd}` };
  }
  const after = fcntlFn(fd, F_GETFD, 0);
  if (after < 0 || (after & FD_CLOEXEC) === 0) return { ok: false, reason: `verify:${fd}` };
  return { ok: true };
}

function armExecFdsOrFail() {
  // The Linux subreaper sets CIMEDIC_TARGET_PROOF_FD on the shim child. Without that
  // marker (seatbelt / bwrap / direct shim) fd 9 is not an exec-proof handle.
  const proofExpected =
    process.env[TARGET_PROOF_FD_ENV] === String(TARGET_PROOF_FD) ||
    Boolean(process.env.CIMEDIC_EXEC_PROOF_SELFTEST);
  let proofOk = false;
  if (proofExpected) {
    proofOk = setAndVerifyFdCloexec(targetProofFd).ok;
  }
  const status = setAndVerifyFdCloexec(execStatusFd);
  // R33-01: a proof handle that cannot be proven CLOEXEC could be inherited by the
  // target, so EOF would only mean process exit. Refuse execve in production too.
  if ((proofExpected && !proofOk) || !status.ok) {
    markTargetExecFailed();
    writeExecStatus("E:proof-fd\n");
    closeExecStatus();
    process.exit(127);
  }
}

function failBeforeExec(ctrlMsg, exitCode, statusDetail) {
  markTargetExecFailed();
  sendCtrl(ctrlMsg);
  closeCtrl();
  writeExecStatus(`E:${statusDetail}\n`);
  closeExecStatus();
  process.exit(exitCode);
}

function isExecutableRegularFile(candidate) {
  try {
    const st = statSync(candidate);
    if (!st.isFile() || (st.mode & 0o002) !== 0) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function buildForbiddenChecker(forbiddenRoots) {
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
  return (p) => {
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
}

function verifyTrustedExecHelperDir(dir, insideForbidden) {
  if (typeof dir !== "string" || !dir.startsWith("/")) return null;
  try {
    const st = statSync(dir);
    if (!st.isDirectory() || (st.mode & 0o002) !== 0) return null;
    const realDir = realpathSync(dir);
    const realSt = statSync(realDir);
    if (!realSt.isDirectory() || (realSt.mode & 0o002) !== 0) return null;
    if (insideForbidden(dir) || insideForbidden(realDir)) return null;
    return realDir;
  } catch {
    return null;
  }
}

function buildTrustedTargetDirs(trustedExecDir, insideForbidden) {
  const verifiedTrustedExecDir =
    typeof trustedExecDir === "string" && trustedExecDir.length > 0
      ? verifyTrustedExecHelperDir(trustedExecDir, insideForbidden)
      : null;
  if (typeof trustedExecDir === "string" && trustedExecDir.length > 0 && verifiedTrustedExecDir === null) {
    return null;
  }

  let verifiedNodeExec = null;
  let verifiedNodeDir = null;
  try {
    if (isExecutableRegularFile(process.execPath)) {
      const realNode = realpathSync(process.execPath);
      if (isExecutableRegularFile(realNode) && !insideForbidden(process.execPath) && !insideForbidden(realNode)) {
        const nodeDir = verifyTrustedExecHelperDir(dirname(realNode), insideForbidden);
        if (nodeDir !== null) {
          verifiedNodeExec = realNode;
          verifiedNodeDir = nodeDir;
        }
      }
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
    pushUnique(verifyTrustedExecHelperDir(sysDir, insideForbidden));
  }
  if (dirs.length === 0) return null;
  return {
    dirs,
    pathEnv: dirs.join(":"),
    verifiedTrustedExecDir,
    verifiedNodeExec,
  };
}

function resolveTrustedExecutable(cmd, trustedInfo, insideForbidden) {
  if (typeof cmd !== "string" || cmd.length === 0) {
    return { ok: false, message: "empty target executable" };
  }
  if (cmd.includes("/")) {
    // Refuse ANY relative executable path (e.g. ./foo) so nothing resolved before chdir can execute after chdir (R9-01).
    if (!cmd.startsWith("/")) {
      return { ok: false, message: `relative target executable path is not allowed: ${cmd}` };
    }
    if (!isExecutableRegularFile(cmd)) {
      return { ok: false, message: `target executable not found: ${cmd}` };
    }
    try {
      const real = realpathSync(cmd);
      if (!isExecutableRegularFile(real) || insideForbidden(cmd) || insideForbidden(real)) {
        return { ok: false, message: `untrusted target executable path: ${cmd}` };
      }
      return { ok: true, resolvedBin: real };
    } catch {
      return { ok: false, message: `target executable not found: ${cmd}` };
    }
  }

  // Bare command (e.g., "node", "sh"): resolve ONLY against verified trusted toolchain directories.
  // If explicit trustedExecDir is configured, search it first; otherwise for bare "node" prefer canonical process.execPath.
  if (cmd === "node" && trustedInfo.verifiedTrustedExecDir === null && trustedInfo.verifiedNodeExec !== null) {
    return { ok: true, resolvedBin: trustedInfo.verifiedNodeExec };
  }
  for (const dir of trustedInfo.dirs) {
    const candidate = join(dir, cmd);
    if (!isExecutableRegularFile(candidate)) continue;
    try {
      const real = realpathSync(candidate);
      if (!isExecutableRegularFile(real) || insideForbidden(candidate) || insideForbidden(real)) continue;
      return { ok: true, resolvedBin: real };
    } catch {
      continue;
    }
  }
  if (cmd === "node" && trustedInfo.verifiedNodeExec !== null) {
    return { ok: true, resolvedBin: trustedInfo.verifiedNodeExec };
  }
  return { ok: false, message: `target executable not found in trusted toolchain PATH: ${cmd}` };
}

function readConfigLine() {
  return new Promise((resolveFn, rejectFn) => {
    let buf = "";
    let done = false;
    // Read config from dedicated FD 5 pipe (leaving FD 0 untouched as inherited LOCK_SH scope fd, R7-01).
    const stream = createReadStream(null, { fd: 5, autoClose: true });
    const finish = (err, val) => {
      if (done) return;
      done = true;
      stream.destroy();
      if (err) rejectFn(err);
      else resolveFn(val);
    };
    stream.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      const nl = buf.indexOf("\n");
      if (nl !== -1) {
        finish(null, buf.slice(0, nl));
      }
    });
    stream.on("error", (err) => finish(err));
    stream.on("end", () => {
      if (buf.length > 0) finish(null, buf.trim());
      else finish(new Error("exec-helper config pipe closed before config"));
    });
  });
}

async function waitForAfterGoPause(pauseDir) {
  mkdirSync(pauseDir, { recursive: true });
  writeFileSync(join(pauseDir, "shim.after_go.ready"), `${process.pid}\n`);
  const goFile = join(pauseDir, "shim.after_go.go");
  const deadline = Date.now() + 10_000;
  while (!existsSync(goFile) && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function runExecProofSelftest(mode) {
  if (mode === "killgap") {
    writeExecStatus("X");
    await new Promise(() => {});
    return;
  }
  writeExecStatus("X");
  armExecFdsOrFail();
  const target = mode === "fail" ? "/no/such/cimedic-binary-r31" : process.execPath;
  let argv;
  if (mode === "fail") {
    argv = [target];
  } else if (mode === "sleep") {
    argv = [process.execPath, "-e", "setTimeout(() => process.exit(0), 5000)"];
  } else if (mode === "exit0") {
    argv = [process.execPath, "-e", "process.exit(0)"];
  } else {
    argv = [process.execPath, "-e", "process.exit(200)"];
  }
  try {
    process.execve(target, argv, process.env);
  } catch (err) {
    const errno = err && typeof err === "object" && "errno" in err ? String(err.errno) : "1";
    try {
      writeSync(targetProofFd, Buffer.from(errno));
    } catch {
      markTargetExecFailed();
    }
    process.exit(127);
  }
}

async function main() {
  const proofMode = process.env["CIMEDIC_EXEC_PROOF_SELFTEST"];
  if (typeof proofMode === "string" && proofMode.length > 0) {
    await runExecProofSelftest(proofMode);
    return;
  }
  const line = await readConfigLine();
  const cfg = JSON.parse(line);
  const {
    argv,
    expectedArgvSha256,
    snapshotDir,
    scratchDir,
    scenarioId,
    lockEntry,
    outsideProbeFile,
    outsideProbeToken,
    beforeFinalExecVerifyModule,
    pauseDir,
    trustedGitDir,
    trustedExecDir,
  } = cfg;

  if (!Array.isArray(argv) || argv.length === 0) {
    failBeforeExec({ type: "exec_failed", message: "empty target argv" }, 127, "empty target argv");
  }

  // Live confinement verification INSIDE the confined wrapper process before final verify + execve (R19-04 / R20-02):
  // Isolate openSync(O_WRONLY|O_CREAT|O_EXCL|O_NOFOLLOW) in its own try/catch. ONLY EACCES/EPERM/EROFS thrown
  // by openSync itself (with !existsSync confirming non-creation) counts as confinement PASS. Once openSync
  // returns an fd, ALWAYS close + unlink in finally and UNCONDITIONALLY fail closed even if writeSync/closeSync throws!
  if (typeof outsideProbeFile === "string" && outsideProbeFile.length > 0) {
    let blockedByConfinement = false;
    let failureMessage = "write outside scratchDir was not blocked";
    let fd = -1;
    try {
      fd = openSync(
        outsideProbeFile,
        constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? String(err.code) : "";
      if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
        if (!existsSync(outsideProbeFile)) {
          blockedByConfinement = true;
        } else {
          failureMessage = `outside write probe file still exists after ${code}`;
        }
      } else {
        failureMessage = `outside write probe returned non-confinement error (${code || "unknown"})`;
      }
    }
    if (fd >= 0) {
      try {
        if (typeof outsideProbeToken === "string" && outsideProbeToken.length > 0) {
          writeSync(fd, outsideProbeToken);
        }
      } catch {
        // Post-open write errors still mean openSync created a file outside scratchDir -> fail closed unconditionally
      } finally {
        try {
          closeSync(fd);
        } catch {
          // ignore close error; still fail closed and unlink probe file
        }
        try {
          unlinkSync(outsideProbeFile);
        } catch {
          // ignore cleanup failure; host finally cleans only owned token-verified unique probe
        }
      }
      blockedByConfinement = false;
      failureMessage = "write outside scratchDir was not blocked";
    }
    if (!blockedByConfinement) {
      failBeforeExec(
        { type: "confinement_failed", message: failureMessage },
        4,
        "confinement_failed",
      );
    }
  }

  // Mark shim ready on the O_CLOEXEC status pipe (FD 4).
  writeExecStatus("R");

  // Test-only drift injection seams (NODE_ENV=test only): run AFTER outer launcher release and
  // confinement self-test, immediately BEFORE the synchronous verifyWorkCopy + process.execve boundary.
  if (process.env["NODE_ENV"] === "test") {
    if (typeof pauseDir === "string" && pauseDir.length > 0) {
      await waitForAfterGoPause(pauseDir);
    }
    if (typeof beforeFinalExecVerifyModule === "string" && beforeFinalExecVerifyModule.length > 0) {
      const mod = await import(pathToFileURL(beforeFinalExecVerifyModule).href);
      if (typeof mod.default === "function") {
        mod.default(snapshotDir);
      }
    }
  }

  // Synchronously build constrained trusted toolchain PATH and resolve target executable to a
  // verified canonical absolute path BEFORE chdir(snapshotDir) (R9-01 / A1 C1 / A2 #1).
  const insideForbidden = buildForbiddenChecker([snapshotDir, scratchDir ?? process.env["TMPDIR"] ?? ""]);
  const trustedTargetInfo = buildTrustedTargetDirs(trustedExecDir, insideForbidden);
  if (trustedTargetInfo === null) {
    const msg = "trusted target toolchain PATH unavailable";
    failBeforeExec({ type: "exec_failed", message: msg }, 127, msg);
  }
  const resolved = resolveTrustedExecutable(argv[0], trustedTargetInfo, insideForbidden);
  if (!resolved.ok) {
    failBeforeExec({ type: "exec_failed", message: resolved.message }, 127, resolved.message);
  }
  const resolvedBin = resolved.resolvedBin;
  if (typeof process.execve !== "function") {
    const msg = "process.execve unavailable on this runtime";
    failBeforeExec({ type: "exec_failed", message: msg }, 127, msg);
  }

  // R11-05 (A2 #9 / C7-INT-02a [env]): Exact 5-key target env whitelist (NO ...process.env, NO CIMEDIC_PRECHECK_RUN_ID).
  const childEnv = {
    PATH: trustedTargetInfo.pathEnv,
    LANG: typeof process.env["LANG"] === "string" && process.env["LANG"].length > 0 ? process.env["LANG"] : "C",
    NODE_ENV: "test",
    HOME: typeof scratchDir === "string" && scratchDir.length > 0 ? scratchDir : (process.env["HOME"] ?? "/"),
    TMPDIR: typeof scratchDir === "string" && scratchDir.length > 0 ? scratchDir : (process.env["TMPDIR"] ?? "/tmp"),
  };

  // Resolve canonical system git dir BEFORE chdir/closeCtrl so missing git fails cleanly on FD 3 + FD 4.
  const verifiedGitDir = resolveExecHelperTrustedGitDir(trustedGitDir, snapshotDir);
  if (verifiedGitDir === null) {
    failBeforeExec({ type: "exec_failed", message: "trusted system git directory unavailable" }, 127, "trusted_git_unavailable");
  }

  // R11-05 (A2 #5): Bind non-symlink snapshotDir via lstatSync + chdir + cwd (dev, ino) check,
  // send exec_pid on FD 3, and close FD 3 BEFORE final verifyWorkCopy so ZERO chdir/IPC happens after verify!
  try {
    const snapSt = lstatSync(snapshotDir);
    if (snapSt.isSymbolicLink() || !snapSt.isDirectory()) {
      failBeforeExec({ type: "refused", code: "snapshot_mismatch" }, 4, "refused:snapshot_mismatch");
    }
    process.chdir(snapshotDir);
    const cwdSt = lstatSync(".");
    if (
      cwdSt.isSymbolicLink() ||
      !cwdSt.isDirectory() ||
      cwdSt.dev !== snapSt.dev ||
      cwdSt.ino !== snapSt.ino
    ) {
      failBeforeExec({ type: "refused", code: "snapshot_mismatch" }, 4, "refused:snapshot_mismatch");
    }
  } catch {
    failBeforeExec({ type: "refused", code: "snapshot_mismatch" }, 4, "refused:snapshot_mismatch");
  }
  sendCtrl({ type: "exec_pid", pid: process.pid });
  closeCtrl();

  // Authoritative final pre-exec argv & bound-CWD snapshot verification (R44c① / H-18 S7 / A2 #5):
  // ZERO awaits, ZERO chdir, ZERO FD 3 IPC between verifyWorkCopy returning ok and process.execve().
  // Post-closeCtrl() refusals write structured `E:refused:<code>\n` on O_CLOEXEC FD 4.
  if (typeof expectedArgvSha256 !== "string" || requestHash(argv) !== expectedArgvSha256) {
    markTargetExecFailed();
    writeExecStatus("E:refused:argv_mismatch\n");
    closeExecStatus();
    process.exit(2);
  }
  const prevPath = process.env["PATH"];
  let checked;
  try {
    process.env["PATH"] = verifiedGitDir;
    checked = verifyWorkCopy(lockEntry, scenarioId, ".", "base");
  } finally {
    if (prevPath === undefined) {
      delete process.env["PATH"];
    } else {
      process.env["PATH"] = prevPath;
    }
  }
  if (!checked.ok) {
    markTargetExecFailed();
    writeExecStatus("E:refused:snapshot_mismatch\n");
    closeExecStatus();
    process.exit(4);
  }

  // Write "X" on FD 4, then make FD 4 and the target-exec proof fd CLOEXEC so the kernel
  // closes them on the real process.execve — not on the earlier Python exec of this shim.
  writeExecStatus("X");
  armExecFdsOrFail();
  try {
    process.execve(resolvedBin, argv, childEnv);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    markTargetExecFailed();
    writeExecStatus(`E:${msg}\n`);
    closeExecStatus();
    try {
      process.stderr.write(`exec-helper: ${msg}\n`);
    } catch {
      // ignore
    }
    process.exit(127);
  }
}

main().catch((err) => {
  const msg = err instanceof Error ? err.message : String(err);
  markTargetExecFailed();
  sendCtrl({ type: "exec_failed", message: msg });
  closeCtrl();
  writeExecStatus(`E:${msg}\n`);
  closeExecStatus();
  try {
    process.stderr.write(`exec-helper: ${msg}\n`);
  } catch {
    // ignore
  }
  process.exit(127);
});
