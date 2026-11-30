// Independent-PGID pure Node 26 Linux /proc descendant custody watcher (R16-01 / R16-02).
// Spawned detached from launcher_pid (Group A) so SIGKILL on Group A NEVER terminates custody tracking
// or prevents `drained` from sealing after Group B and escaped descendants exit.
import { createHmac } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { openPinnedAppendFile } from "./pinned-fs.mjs";
import { scanLinuxDescendantsFromProcRoot } from "./linux-custody.mjs";

const [
  rootPidStr,
  leaderStartArg,
  trustedRootArg,
  descPathArg,
  outboxIdArg,
  launcherPidStr,
  procRootArg,
] = process.argv.slice(2);

const rootPid = Number(rootPidStr);
const leaderStart = (leaderStartArg || "").trim();
const trustedRoot = (trustedRootArg || "").trim();
const descPath = (descPathArg || "").trim();
const outboxId = (outboxIdArg || "").trim();
const launcherPid = Number(launcherPidStr);
const procRoot = (procRootArg || "").trim() || "/proc";

if (!Number.isInteger(rootPid) || rootPid <= 1 || !leaderStart || !trustedRoot || !descPath || !outboxId) {
  process.exit(1);
}

let custodyHmacKey = "";
let seq = 0;
let count = 0;
let trackErrSeen = false;
let drainedWritten = false;
let stdinClosed = false;
let stdinClosedAtMs = 0;
const tracked = new Map(); // `${pid}:${start_time}` -> { pid, pgid, start_time }
let descFd = null;

function monoMs() {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

function signHmac(payload) {
  return createHmac("sha256", Buffer.from(custodyHmacKey, "hex")).update(payload).digest("hex");
}

function writeRow(obj, echo = false) {
  const line = `${JSON.stringify(obj)}\n`;
  fs.writeSync(descFd, line, null, "utf8");
  fs.fsyncSync(descFd);
  if (echo) {
    try {
      process.stdout.write(line);
    } catch {
      // parent launcher exited; ignore EPIPE
    }
  }
}

function recordTrackErr(reason) {
  if (trackErrSeen) return;
  trackErrSeen = true;
  try {
    writeRow(
      {
        kind: "track_err",
        reason,
        root_pid: rootPid,
        hmac: signHmac(`${outboxId}:track_err:${reason}:${rootPid}`),
      },
      true,
    );
  } catch {
    // trackErrSeen already latched -> drained will never be sealed
  }
}

function isPidAliveKernel(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function isPidAliveNonZombie(pid, expectedStart) {
  // When using a synthetic procRoot in behavioral tests, rely on procRoot stat first
  const realProc = procRoot === "/proc";
  if (realProc && !isPidAliveKernel(pid)) return false;
  try {
    const raw = fs.readFileSync(path.join(procRoot, String(pid), "stat"), "utf8");
    const rp = raw.lastIndexOf(")");
    if (rp === -1) return true;
    const fields = raw.slice(rp + 1).trim().split(/\s+/);
    const state = fields[0] || "";
    const startTicks = fields[19] || "";
    if (state === "Z" || state === "X" || state === "x") {
      return false;
    }
    return startTicks === expectedStart;
  } catch (err) {
    const code = err && typeof err === "object" ? err.code : undefined;
    if (code === "ENOENT" || code === "ESRCH") {
      return false;
    }
    return realProc ? isPidAliveKernel(pid) : true;
  }
}

function pollOnce() {
  if (drainedWritten || trackErrSeen) return;
  const seeds = [{ pid: rootPid, start_time: leaderStart }];
  for (const rec of tracked.values()) {
    seeds.push({ pid: rec.pid, start_time: rec.start_time });
  }
  const excludePids = new Set([rootPid, process.pid]);
  if (Number.isInteger(launcherPid) && launcherPid > 1) {
    excludePids.add(launcherPid);
  }
  const scan = scanLinuxDescendantsFromProcRoot(procRoot, seeds, { excludePids });
  if (!scan.ok || scan.trackErr) {
    recordTrackErr("proc_scan_error");
    return;
  }
  for (const row of scan.entries) {
    const key = `${row.pid}:${row.start_time}`;
    if (tracked.has(key)) continue;
    seq += 1;
    count += 1;
    const signedRow = {
      kind: "spawn",
      seq,
      pid: row.pid,
      pgid: row.pgid,
      start_time: row.start_time,
      root_pid: rootPid,
      hmac: signHmac(`${outboxId}:${row.pid}:${row.start_time}:${rootPid}`),
    };
    try {
      writeRow(signedRow, true);
      tracked.set(key, { pid: row.pid, pgid: row.pgid, start_time: row.start_time });
    } catch {
      recordTrackErr("ledger_append_error");
      return;
    }
  }
}

function hasAnyLiveTrackedOrRoot() {
  if (isPidAliveNonZombie(rootPid, leaderStart)) return true;
  for (const rec of tracked.values()) {
    if (rec.pid === process.pid || rec.pid === launcherPid) continue;
    if (isPidAliveNonZombie(rec.pid, rec.start_time)) return true;
  }
  return false;
}

function trySealDrained() {
  if (drainedWritten) return true;
  if (trackErrSeen) return false;
  pollOnce();
  if (trackErrSeen) return false;
  if (hasAnyLiveTrackedOrRoot()) return false;
  try {
    writeRow(
      {
        type: "drained",
        kind: "drained",
        count,
        seq,
        root_pid: rootPid,
        hmac: signHmac(`${outboxId}:drained:${count}:${seq}:${rootPid}`),
      },
      false,
    );
    drainedWritten = true;
    return true;
  } catch {
    recordTrackErr("drained_append_error");
    return false;
  }
}

let pollTimer = null;
function finishAndExit(code = 0) {
  if (pollTimer) {
    clearInterval(pollTimer);
    pollTimer = null;
  }
  if (descFd !== null) {
    try {
      fs.closeSync(descFd);
    } catch {
      // ignore
    }
    descFd = null;
  }
  process.exit(code);
}

function startPolling() {
  try {
    descFd = openPinnedAppendFile(trustedRoot, descPath, 0o600);
    fs.ftruncateSync(descFd, 0);
    writeRow(
      {
        kind: "init",
        root_pid: rootPid,
        leader_start: leaderStart,
        hmac: signHmac(`${outboxId}:init:${rootPid}:${leaderStart}`),
      },
      false,
    );
  } catch {
    finishAndExit(2);
    return;
  }

  pollOnce();
  try {
    process.stdout.write(`${JSON.stringify({ type: "ready", leader_start: leaderStart })}\n`);
  } catch {
    // ignore
  }

  pollTimer = setInterval(() => {
    pollOnce();
    if (stdinClosed) {
      if (drainedWritten || trackErrSeen) {
        finishAndExit(0);
        return;
      }
      if (!hasAnyLiveTrackedOrRoot()) {
        trySealDrained();
        if (drainedWritten || trackErrSeen) {
          finishAndExit(0);
          return;
        }
      }
      if (monoMs() - stdinClosedAtMs >= 30_000) {
        finishAndExit(0);
      }
    }
  }, 15);
}

let keyReceived = false;
let stdinBuf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  stdinBuf += chunk;
  while (true) {
    const nl = stdinBuf.indexOf("\n");
    if (nl === -1) break;
    const line = stdinBuf.slice(0, nl).trim();
    stdinBuf = stdinBuf.slice(nl + 1);
    if (!line) continue;
    if (!keyReceived) {
      if (!line.startsWith("KEY ")) {
        finishAndExit(3);
        return;
      }
      const hex = line.slice(4).trim();
      if (!/^[0-9a-f]{64}$/i.test(hex)) {
        finishAndExit(3);
        return;
      }
      custodyHmacKey = hex.toLowerCase();
      keyReceived = true;
      startPolling();
      continue;
    }
    if (line === "DRAIN") {
      const sealed = trySealDrained();
      try {
        process.stdout.write(
          `${JSON.stringify({ type: sealed ? "drained" : "undrained", count, seq })}\n`,
        );
      } catch {
        // ignore EPIPE
      }
      if (sealed) {
        finishAndExit(0);
        return;
      }
    }
  }
});

function onStdinClosed() {
  if (!keyReceived) {
    finishAndExit(3);
    return;
  }
  if (stdinClosed) return;
  stdinClosed = true;
  stdinClosedAtMs = monoMs();
  if (!hasAnyLiveTrackedOrRoot()) {
    trySealDrained();
    if (drainedWritten || trackErrSeen) {
      finishAndExit(0);
    }
  }
}

process.stdin.on("end", onStdinClosed);
process.stdin.on("close", onStdinClosed);
process.stdin.on("error", onStdinClosed);
process.stdout.on("error", () => {
  // parent launcher exited; keep polling in stdinClosed mode
});
