// Sandbox preflight check for /readyz (design D-10, D-11; C6-MOCK-01b).
// Never reports worker_cli; degrades Seatbelt gracefully to write_confinement: "none".
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { SandboxKind } from "../domain/sandbox-policy.js";
import type { WriteConfinement } from "../ports/sandbox.js";
import { ensureSafeDirWithin } from "./fs/safe-fs.js";
import { probeSeatbelt } from "./sandbox/seatbelt.js";

const DEFAULT_LAUNCHER_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
  "launcher.js",
);

export interface PreflightSandboxConfig {
  readonly dataDir: string;
  readonly repoRoot?: string;
  readonly fixturesRoot?: string;
  readonly trustedLockPath?: string;
  readonly launcherScriptPath?: string;
  readonly pythonBinary?: string;
  readonly requireSeatbelt?: boolean;
  readonly probeSeatbeltFn?: () => WriteConfinement;
}

export type PreflightSandboxResult =
  | { readonly ok: true; readonly write_confinement: WriteConfinement; readonly python_binary?: string }
  | { readonly ok: false; readonly reason: string };

const PREFLIGHT_LAUNCH_PROBE_SCRIPT = `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const [launcherPath, probeRoot, pythonBinary] = process.argv.slice(1);
const treeDir = path.join(probeRoot, "tree");
const metaDir = path.join(probeRoot, "meta");
const tempDir = path.join(probeRoot, "tmp");
fs.mkdirSync(treeDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(metaDir, { recursive: true, mode: 0o700 });
fs.mkdirSync(tempDir, { recursive: true, mode: 0o700 });
const nodeBin = path.dirname(process.execPath);
const proc = spawn(process.execPath, [launcherPath, "--outbox", "preflight", "--marker", "cimedic-run-preflight"], {
  stdio: ["pipe", "pipe", "pipe"],
  env: {
    PATH: nodeBin + ":/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    HOME: tempDir,
    TMPDIR: tempDir,
    LANG: "C.UTF-8",
    LC_ALL: "C",
    TZ: "UTC",
  },
});
let buf = "";
let gotStarted = false;
let readyLauncherStart = "";
let startedLeaderStart = "";
let done = false;
const SUBSECOND_START_RE =
  process.platform === "darwin"
    ? /^\\d+\\.\\d{6}$/
    : process.platform === "linux"
      ? /^\\d{1,20}$/
      : /^\\d{1,20}$|^\\d+\\.\\d{1,9}$|^\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}\\.\\d{3,9}Z$/;
const timer = setTimeout(() => {
  if (!done) {
    done = true;
    try { proc.kill("SIGKILL"); } catch {}
    process.stderr.write("preflight launch probe timeout");
    process.exit(2);
  }
}, 4000);
proc.stdout.on("data", (chunk) => {
  buf += chunk.toString("utf8");
  while (true) {
    const nl = buf.indexOf("\\n");
    if (nl === -1) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    let f;
    try { f = JSON.parse(line); } catch { continue; }
    if (f.type === "ready") {
      readyLauncherStart = typeof f.launcher_start === "string" ? f.launcher_start.trim() : "";
      proc.stdin.write(JSON.stringify({ type: "release" }) + "\\n");
    } else if (f.type === "started") {
      gotStarted = true;
      startedLeaderStart = typeof f.leader_start === "string" ? f.leader_start.trim() : "";
    } else if (f.type === "start_failed") {
      done = true;
      clearTimeout(timer);
      process.stderr.write(String(f.reason || f.refusedReason || "start_failed"));
      process.exit(3);
    } else if (f.type === "exited") {
      done = true;
      clearTimeout(timer);
      if (gotStarted && f.exitCode === 0 && f.groupEmptyConfirmed === true && !f.execFailed) {
        if (!SUBSECOND_START_RE.test(readyLauncherStart) || !SUBSECOND_START_RE.test(startedLeaderStart)) {
          process.stderr.write(
            "launcher missing sub-second process start identity (launcher_start=" +
            JSON.stringify(readyLauncherStart) +
            ", leader_start=" +
            JSON.stringify(startedLeaderStart) +
            ")",
          );
          process.exit(6);
        }
        process.exit(0);
      }
      process.stderr.write("unexpected exit: " + JSON.stringify(f));
      process.exit(4);
    }
  }
});
proc.on("exit", (code) => {
  if (!done) {
    done = true;
    clearTimeout(timer);
    process.stderr.write("launcher exited early: " + String(code));
    process.exit(5);
  }
});
proc.stdin.write(JSON.stringify({
  type: "init",
  dataDir: probeRoot,
  metaDir,
  treeDir,
  tempDir,
  goalId: "g_preflight",
  taskId: "t_preflight",
  outboxId: "o_preflight",
  role: "precheck",
  precheckKey: "preflight-" + process.pid,
  command: process.execPath,
  args: ["-e", "process.exit(0)"],
  redactedArgv: [process.execPath, "-e", "process.exit(0)"],
  env: {},
  knownSecrets: [],
  workerTimeoutMs: 3000,
  l0Config: {},
  chaosProbe: false,
  seatbeltPolicy: null,
  ...(pythonBinary ? { pythonBinary } : {}),
}) + "\\n");
`;

function probeRealLaunchPath(
  launcherPath: string,
  dataDir: string,
  pythonBinary: string,
): { ok: true } | { ok: false; reason: string } {
  const probeRoot = path.join(dataDir, `.preflight-launch-${process.pid}-${randomBytes(8).toString("hex")}`);
  try {
    ensureSafeDirWithin(dataDir, probeRoot, 0o700);
    const nodeBin = path.dirname(process.execPath);
    const res = spawnSync(
      process.execPath,
      ["-e", PREFLIGHT_LAUNCH_PROBE_SCRIPT, launcherPath, probeRoot, pythonBinary],
      {
        encoding: "utf8",
        timeout: 5000,
        env: {
          PATH: `${nodeBin}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`,
          HOME: probeRoot,
          TMPDIR: probeRoot,
          LANG: "C.UTF-8",
          LC_ALL: "C",
          TZ: "UTC",
        },
      },
    );
    if (res.status !== 0) {
      const detail = (res.stderr || res.error?.message || `exit ${String(res.status)}`).trim();
      return { ok: false, reason: `launcher launch probe failed: ${detail}` };
    }
    return { ok: true };
  } catch (err) {
    return { ok: false, reason: `launcher launch probe failed: ${err instanceof Error ? err.message : String(err)}` };
  } finally {
    try {
      fs.rmSync(probeRoot, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

let boundPreflightPython: string | undefined;

/** Remember the interpreter `preflightSandbox` just verified so Git publication uses that same path. */
export function notePreflightVerifiedPython(pythonBinary: string | undefined): void {
  boundPreflightPython = pythonBinary;
}

/** The interpreter verified by the most recent preflight in this process, if any. */
export function preflightVerifiedPythonBinary(): string | undefined {
  return boundPreflightPython;
}

export function resolveVerifiedPythonBinary(
  configured?: string,
): { readonly ok: true; readonly pythonBinary: string } | { readonly ok: false; readonly reason: string } {
  const candidate = typeof configured === "string" && configured.trim().length > 0
    ? configured.trim()
    : "/usr/bin/python3";
  const prefix = process.platform === "darwin" ? "sandbox_unavailable: " : "";
  if (!candidate.startsWith("/")) {
    return {
      ok: false,
      reason: `${prefix}python3 runtime must be an absolute executable path (got ${JSON.stringify(candidate)})`,
    };
  }
  try {
    const st = fs.statSync(candidate);
    if (!st.isFile()) {
      return { ok: false, reason: `${prefix}python3 runtime is not a regular file: ${candidate}` };
    }
    fs.accessSync(candidate, fs.constants.X_OK);
  } catch (err) {
    return {
      ok: false,
      reason: `${prefix}python3 runtime unavailable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  // R16-06 (A1 C6, A2 Imp #3): On Darwin, directly verify the exact `libSystem.B.dylib` `proc_pidinfo`
  // microsecond start-time probe required by `launcher.js` at `ready` handshake!
  const pyCheck =
    process.platform === "darwin"
      ? [
          "import ctypes, os, struct",
          'lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib")',
          "buf = ctypes.create_string_buffer(136)",
          "n = lib.proc_pidinfo(os.getpid(), 3, ctypes.c_uint64(0), buf, 136)",
          'assert n >= 136, f"proc_pidinfo returned {n}"',
          'sec, usec = struct.unpack_from("<QQ", buf.raw, 120)',
          'assert sec > 0, "sec <= 0"',
          'print(f"{sec}.{usec:06d}")',
        ].join("; ")
      : 'import ctypes, fcntl, json, os, signal, stat, struct, sys, time; print("ok")';
  try {
    const res = spawnSync(candidate, ["-c", pyCheck], {
      encoding: "utf8",
      timeout: 3000,
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" },
    });
    const out = (res.stdout ?? "").trim();
    const probeOk =
      res.status === 0 &&
      (process.platform === "darwin" ? /^\d+\.\d{6}$/.test(out) : out === "ok");
    if (!probeOk) {
      const detail = (res.stderr || res.error?.message || `unexpected output ${JSON.stringify(out)} (exit ${String(res.status)})`).trim();
      return {
        ok: false,
        reason: `${prefix}darwin proc_pidinfo python3 probe failed: ${detail}`,
      };
    }
    return { ok: true, pythonBinary: candidate };
  } catch (err) {
    return {
      ok: false,
      reason: `${prefix}python3 runtime unavailable: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

export function preflightSandbox(
  kind: SandboxKind,
  config: PreflightSandboxConfig,
): PreflightSandboxResult {
  if (kind === "container") {
    return { ok: false, reason: "sandbox_unavailable" };
  }

  // 1. Check git is executable
  const gitCheck = spawnSync("git", ["--version"], {
    encoding: "utf8",
    timeout: 5000,
    env: { PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin" },
  });
  if (gitCheck.status !== 0) {
    return { ok: false, reason: "git executable unavailable" };
  }

  // 2. Check launcher script exists
  const launcherPath = config.launcherScriptPath ?? DEFAULT_LAUNCHER_PATH;
  if (!fs.existsSync(launcherPath)) {
    return { ok: false, reason: `launcher script missing: ${path.basename(launcherPath)}` };
  }

  // 3. Check TRUSTED.lock readable unconditionally for worktree preflight (D-11 / R15-05 A1 Imp #1):
  // when trustedLockPath, fixturesRoot, and repoRoot are all omitted, verify default `<cwd>/fixtures/TRUSTED.lock`.
  const lockPath =
    config.trustedLockPath ??
    (config.fixturesRoot
      ? path.join(config.fixturesRoot, "TRUSTED.lock")
      : config.repoRoot
        ? path.join(config.repoRoot, "fixtures", "TRUSTED.lock")
        : path.resolve("fixtures", "TRUSTED.lock"));
  try {
    const lockSt = fs.lstatSync(lockPath);
    if (lockSt.isSymbolicLink() || !lockSt.isFile()) {
      return { ok: false, reason: "TRUSTED.lock missing or unreadable" };
    }
    fs.accessSync(lockPath, fs.constants.R_OK);
  } catch {
    return { ok: false, reason: "TRUSTED.lock missing or unreadable" };
  }

  // 4. Verify dataDir is a real non-symlink directory and writable via exclusive non-predictable O_EXCL | O_NOFOLLOW probe (R3-4 / A1 #4)
  try {
    const safeDataDir = ensureSafeDirWithin(config.dataDir, config.dataDir, 0o700);
    const probe = path.join(safeDataDir, `.preflight-probe-${process.pid}-${randomBytes(8).toString("hex")}`);
    const fsConst = fs.constants as unknown as Record<string, number | undefined>;
    const openFlags =
      (fsConst["O_WRONLY"] ?? 1) |
      (fsConst["O_CREAT"] ?? 0) |
      (fsConst["O_EXCL"] ?? 0) |
      (fsConst["O_NOFOLLOW"] ?? 0);
    const fd = fs.openSync(probe, openFlags, 0o600);
    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile() || st.nlink !== 1) {
        return { ok: false, reason: "preflight probe file is not an exclusive regular file" };
      }
      fs.writeSync(fd, "ok", undefined, "utf8");
    } finally {
      fs.closeSync(fd);
      try {
        fs.unlinkSync(probe);
      } catch {
        // ignore cleanup error
      }
    }
  } catch {
    return { ok: false, reason: "dataDir is not writable or invalid" };
  }

  // 5. R16-06 (A1 C6, A2 Imp #3): On Darwin, production `launcher.js` requires `/usr/bin/python3` +
  //    `libSystem.B.dylib` `proc_pidinfo` for R45 ③ sub-second process identity; preflight MUST directly
  //    verify it and fail closed with `sandbox_unavailable` when missing/broken (tracked in Q-C6-R16-DARWIN-PROC-PIDINFO).
  //    On Linux, `/proc` provides native ticks with pure Git + Node 26 (no python3 required unless explicitly configured).
  let verifiedPythonBinary: string | undefined;
  if (process.platform === "darwin" || config.pythonBinary !== undefined) {
    const pyProbe = resolveVerifiedPythonBinary(config.pythonBinary);
    if (!pyProbe.ok) {
      return pyProbe;
    }
    verifiedPythonBinary = pyProbe.pythonBinary;
  }
  notePreflightVerifiedPython(verifiedPythonBinary);

  // 6. Probe the real Node 26 launcher + exec-shim + execve launch path (zero python3 required)
  const launchProbe = probeRealLaunchPath(launcherPath, config.dataDir, verifiedPythonBinary ?? "");
  if (!launchProbe.ok) {
    return launchProbe;
  }

  // 7. Probe macOS Seatbelt write confinement (frozen D-10 §4: report "none" by default; fail closed only when requireSeatbelt === true!)
  const writeConfinement = (config.probeSeatbeltFn ?? probeSeatbelt)();
  if (process.platform === "darwin" && config.requireSeatbelt === true && writeConfinement !== "seatbelt") {
    return {
      ok: false,
      reason: "seatbelt_unavailable: macOS Seatbelt write confinement unavailable",
    };
  }
  return {
    ok: true,
    write_confinement: writeConfinement,
    ...(verifiedPythonBinary !== undefined ? { python_binary: verifiedPythonBinary } : {}),
  };
}
