// C6 exec-shim: process group B leader (detached: true; design D-1, S5/S7).
// Writes directly to inherited open FD 4 (never reopens FD by path, which fails with EPERM
// under macOS Seatbelt sandboxes), signals 'R' when ready, blocks on FD 3 (go gate),
// optionally performs synchronous pre-exec tree verification (S7 / C1-CON-15 / R44c①:
// BOTH verifyStrictExecutionSnapshotSync AND C1's authoritative verifyWorkCopy),
// writes 'X' to FD 4, and immediately calls process.execve(cmd, argv, env) with ZERO pause/await
// between verification return and execve so group B leader PID/PGID is preserved.
// H-18 stopwait compliance:
// - S5 exact 'start' counting remains HELD in launcher.js (only conservative 'notified' + explicit 'exec_failed'/'refused').
// - S7 shim.after_go pause hook is NOT implemented (C-1 stopwait).
import fs from "node:fs";
import { register } from "node:module";
import path from "node:path";
import { verifyStrictExecutionSnapshotSync } from "./snapshot-verify.mjs";

const STATUS_FD = 4;

function writeStatusByte(ch) {
  try {
    fs.writeSync(STATUS_FD, ch);
    return true;
  } catch {
    return false;
  }
}

let c1VerifyWorkCopy = null;
let tsLoaderRegistered = false;

async function ensureC1VerifyWorkCopyLoaded() {
  if (typeof c1VerifyWorkCopy === "function") return true;
  try {
    if (!tsLoaderRegistered) {
      tsLoaderRegistered = true;
      register("../register-ts.mjs", import.meta.url);
    }
    const sharedKernel = await import("../shared-kernel/index.js");
    if (typeof sharedKernel.verifyWorkCopy !== "function") {
      return false;
    }
    c1VerifyWorkCopy = sharedKernel.verifyWorkCopy;
    return true;
  } catch {
    return false;
  }
}

// R17-06 (A1 C7): When launched for a trusted command (--trusted-verify), eagerly register
// ../register-ts.mjs and import C1's authoritative verifyWorkCopy BEFORE emitting 'R' so the
// post-'go' verify -> 'X' -> process.execve path is 100% synchronous with ZERO awaits!
if (process.argv.includes("--trusted-verify")) {
  const loaded = await ensureC1VerifyWorkCopyLoaded();
  if (!loaded) {
    writeStatusByte("E");
    process.exit(124);
  }
}

function verifySnapshotSync(cwd, expectedTrees) {
  return verifyStrictExecutionSnapshotSync(cwd, expectedTrees);
}

function verifyC1WorkCopySync(trustedVerify, checkDir, hostTrustedPath) {
  if (typeof c1VerifyWorkCopy !== "function") {
    return false;
  }
  const prevTmpDir = process.env.TMPDIR;
  const prevPath = process.env.PATH;
  try {
    if (typeof trustedVerify.scratchDir === "string" && trustedVerify.scratchDir.length > 0) {
      process.env.TMPDIR = trustedVerify.scratchDir;
    }
    process.env.PATH = hostTrustedPath;
    const res = c1VerifyWorkCopy(
      trustedVerify.lockEntry,
      trustedVerify.scenarioId,
      checkDir,
      trustedVerify.role,
    );
    return Boolean(res && res.ok === true);
  } catch {
    return false;
  } finally {
    if (prevTmpDir === undefined) {
      delete process.env.TMPDIR;
    } else {
      process.env.TMPDIR = prevTmpDir;
    }
    if (prevPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = prevPath;
    }
  }
}

function isExecutableFile(candidate) {
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    const st = fs.statSync(candidate);
    return st.isFile();
  } catch {
    return false;
  }
}

function resolveExecutablePath(cmd, pathEnv) {
  if (!cmd) return null;
  if (cmd.includes("/")) {
    return isExecutableFile(cmd) ? cmd : null;
  }
  const dirs = (pathEnv || "/usr/bin:/bin").split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, cmd);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function buildCleanTargetEnv(rawEnv) {
  const out = {};
  for (const [k, v] of Object.entries(rawEnv || {})) {
    if (v === undefined || v === null) continue;
    if (k === "NODE_OPTIONS" || k === "NODE_ENV" || k.startsWith("CIMEDIC_TEST_")) continue;
    out[k] = String(v);
  }
  return out;
}

// Verify status pipe FD 4 is writable and announce shim readiness ('R') before reading FD 3
if (!writeStatusByte("R")) {
  process.exit(124);
}

let gateBuf = "";
let handled = false;

function handleGateLine(line) {
  if (handled) return;
  handled = true;

  let payload;
  try {
    payload = JSON.parse(line);
  } catch {
    writeStatusByte("A");
    process.exit(125);
  }
  if (!payload || payload.go !== true || typeof payload.command !== "string") {
    writeStatusByte("A");
    process.exit(125);
  }

  const runSync = () => {
    const childEnv = buildCleanTargetEnv(payload.env);
    const cmd = payload.command;
    const args = Array.isArray(payload.args) ? payload.args.map(String) : [];

    // R44c / C1-CON-15 / R10-04 / R11-02 (A1 #2, A2 #1): Seatbelt is ALREADY applied around exec-shim.js by launcher.js.
    // Resolve bare argv[0] strictly against launcher-owned trustedPath (NEVER caller env.PATH) and chdir STRICTLY BEFORE
    // authoritative pre-exec verification, then directly execve the manifest command itself!
    const hostTrustedPath =
      typeof payload.trustedPath === "string" && payload.trustedPath.length > 0
        ? payload.trustedPath
        : "/usr/bin:/bin";
    const resolvedCmd = resolveExecutablePath(cmd, hostTrustedPath);
    if (!resolvedCmd) {
      writeStatusByte("E");
      process.stderr.write(`exec-shim: executable not found: ${cmd}\n`);
      process.exit(127);
    }

    if (payload.cwd) {
      try {
        process.chdir(payload.cwd);
      } catch (err) {
        writeStatusByte("E");
        process.stderr.write(`exec-shim: chdir failed: ${err instanceof Error ? err.message : String(err)}\n`);
        process.exit(127);
      }
    }

    // S7 / R44c① / C1-CON-15 / R17-06 (A1 C7): Authoritative synchronous pre-exec verification immediately before execve:
    // enforce BOTH strict execution-snapshot checks (.git/hardlink/empty-dir) AND C1's authoritative verifyWorkCopy!
    if (payload.trustedVerify && Array.isArray(payload.trustedVerify.expectedTrees)) {
      const checkDir = payload.cwd ? "." : payload.trustedVerify.cwd;
      if (!verifySnapshotSync(checkDir, payload.trustedVerify.expectedTrees)) {
        writeStatusByte("M");
        process.exit(126);
      }
      const tv = payload.trustedVerify;
      if (
        tv.lockEntry !== undefined &&
        typeof tv.scenarioId === "string" &&
        typeof tv.role === "string"
      ) {
        if (!verifyC1WorkCopySync(tv, checkDir, hostTrustedPath)) {
          writeStatusByte("M");
          process.exit(126);
        }
      }
    }

    // R3-5 (A1 #5 / A2 C2): Write pre-exec 'X' then immediately invoke process.execve preserving PID/PGID.
    // ZERO awaits, waits, pauses, or persistence between verification return and process.execve!
    // On actual execve success, kernel O_CLOEXEC closes FD 4 immediately with zero 'E' byte;
    // on execve failure, process.execve throws and FD 4 remains open to deliver 'E' before exit 127.
    writeStatusByte("X");
    try {
      process.execve(resolvedCmd, [resolvedCmd, ...args], childEnv);
    } catch (err) {
      writeStatusByte("E");
      process.stderr.write(`exec-shim: execve failed: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(127);
    }
  };

  const needsC1Verify = Boolean(
    payload.trustedVerify &&
      payload.trustedVerify.lockEntry !== undefined &&
      typeof payload.trustedVerify.scenarioId === "string" &&
      typeof payload.trustedVerify.role === "string",
  );
  if (needsC1Verify && typeof c1VerifyWorkCopy !== "function") {
    void ensureC1VerifyWorkCopyLoaded().then((ok) => {
      if (!ok) {
        writeStatusByte("M");
        process.exit(126);
      }
      runSync();
    });
    return;
  }

  runSync();
}

const gateStream = fs.createReadStream("", { fd: 3, encoding: "utf8", autoClose: true });

gateStream.on("data", (chunk) => {
  gateBuf += chunk;
  const nl = gateBuf.indexOf("\n");
  if (nl !== -1) {
    const line = gateBuf.slice(0, nl);
    gateStream.destroy();
    handleGateLine(line);
  }
});

gateStream.on("end", () => {
  if (!handled) {
    handled = true;
    writeStatusByte("A");
    process.exit(125);
  }
});

gateStream.on("error", () => {
  if (!handled) {
    handled = true;
    writeStatusByte("A");
    process.exit(125);
  }
});
