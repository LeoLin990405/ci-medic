// Pure Node 26 out-of-process SIGKILL watchdog (R10-01 / A1 Imp #2 / A2 Imp #2 / C6-STOP-01).
// Runs independently of launcher.js (survives launcher SIGKILL/SIGSTOP), uses ZERO mandatory python3,
// enforces fail-closed group ownership verification (Linux /proc, macOS /bin/ps with optional nested-Seatbelt fallback),
// and records unified host monotonic_ms on SIGKILL delivery.
import { spawnSync } from "node:child_process";
import { createHmac, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { openPinnedAppendFile, readPinnedRegularFile } from "./pinned-fs.mjs";

const [
  targetEpochSecStr,
  pgidStr,
  outboxId,
  expectedStartRaw,
  lifecyclePath,
  rowTemplateJson,
  minMonoStr,
  excludePidStr,
  optionalPythonBin,
  targetMonoMsStr,
  descendantsPath,
  trustedRootArg,
] = process.argv.slice(2);

const targetEpochSec = Number(targetEpochSecStr);
const targetMonoMs =
  typeof targetMonoMsStr === "string" && targetMonoMsStr.trim().length > 0 && Number.isFinite(Number(targetMonoMsStr))
    ? Number(targetMonoMsStr)
    : null;
const pgid = Number(pgidStr);
const expectedStart = (expectedStartRaw || "").trim();
const minMonotonicMs = Number.isFinite(Number(minMonoStr)) ? Number(minMonoStr) : 0;
const excludePid = Number.isInteger(Number(excludePidStr)) ? Number(excludePidStr) : -1;

if (!Number.isInteger(pgid) || pgid <= 1 || !outboxId) {
  process.exit(0);
}

let rowTemplate = {};
try {
  rowTemplate = JSON.parse(rowTemplateJson || "{}");
} catch {
  rowTemplate = {};
}

function hostMonotonicMs() {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function isGroupAlive(targetPgid) {
  if (!Number.isInteger(targetPgid) || targetPgid <= 1) return false;
  try {
    process.kill(-targetPgid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function parseProcStatFields(statContent) {
  if (typeof statContent !== "string" || statContent.length === 0) return null;
  const rparen = statContent.lastIndexOf(")");
  if (rparen === -1) return null;
  const tail = statContent.slice(rparen + 1).trim();
  if (!tail) return null;
  const fields = tail.split(/\s+/);
  const pgrp = Number(fields[2]);
  const startTicks = fields[19] || "";
  if (!Number.isInteger(pgrp) || pgrp <= 0) return null;
  return { pgrp, startTicks };
}

function queryPidPgidBestEffort(pid) {
  try {
    const res = spawnSync("/bin/ps", ["-o", "pgid=", "-p", String(pid)], {
      encoding: "utf8",
      env: { TZ: "UTC", LC_ALL: "C", PATH: "/usr/bin:/bin" },
      timeout: 300,
    });
    if (res.status === 0 && typeof res.stdout === "string") {
      const n = Number(res.stdout.trim());
      if (Number.isInteger(n) && n > 0) return n;
    }
  } catch {
    // ignore -> fail closed below
  }
  return null;
}

function isSubsecondStartToken(token, platform) {
  const trimmed = typeof token === "string" ? token.trim() : "";
  if (!trimmed || trimmed === "unavailable") return false;
  if (platform === "linux") return /^\d{1,20}$/.test(trimmed);
  if (platform === "darwin") return /^\d+\.\d{6}$/.test(trimmed);
  return /^\d{1,20}$|^\d+\.\d{1,9}$/.test(trimmed);
}

function verifyLinux(targetPgid, expectedOutbox, expectedLeaderStart, procRoot) {
  if (!isSubsecondStartToken(expectedLeaderStart, "linux")) {
    return { state: "unconfirmed", verifiedPids: [] };
  }
  const targetMarker = `CIMEDIC_OUTBOX_ID=${expectedOutbox}`;
  let entries;
  try {
    entries = fs.readdirSync(procRoot);
  } catch {
    return { state: "unconfirmed", verifiedPids: [] };
  }
  const verifiedPids = [];
  let hasUnverified = false;
  let leaderSeen = false;
  let memberCount = 0;

  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid <= 1 || pid === process.pid || pid === excludePid) continue;

    let statRaw;
    try {
      statRaw = fs.readFileSync(`${procRoot}/${pid}/stat`, "utf8");
    } catch (err) {
      if (err && err.code !== "ENOENT" && isPidAlive(pid)) {
        if (pid === targetPgid) {
          memberCount += 1;
          hasUnverified = true;
        } else {
          const livePgid = queryPidPgidBestEffort(pid);
          if (livePgid === null || livePgid === targetPgid) {
            memberCount += 1;
            hasUnverified = true;
          }
        }
      }
      continue;
    }
    const parsed = parseProcStatFields(statRaw);
    if (!parsed) {
      if (isPidAlive(pid)) {
        const livePgid = pid === targetPgid ? targetPgid : queryPidPgidBestEffort(pid);
        if (livePgid === null || livePgid === targetPgid) {
          memberCount += 1;
          hasUnverified = true;
        }
      }
      continue;
    }
    if (parsed.pgrp !== targetPgid) continue;

    memberCount += 1;
    if (pid === targetPgid) {
      leaderSeen = true;
      if (!expectedLeaderStart || parsed.startTicks !== expectedLeaderStart) {
        hasUnverified = true;
        continue;
      }
    }

    try {
      const envRaw = fs.readFileSync(`${procRoot}/${pid}/environ`, "utf8");
      if (envRaw.split("\0").includes(targetMarker)) {
        verifiedPids.push(pid);
      } else {
        hasUnverified = true;
      }
    } catch {
      // Fail closed on OSError/PermissionError if the process is still alive!
      if (isPidAlive(pid)) {
        hasUnverified = true;
      }
    }
  }

  if (memberCount === 0) {
    return isGroupAlive(targetPgid)
      ? { state: "unconfirmed", verifiedPids: [] }
      : { state: "empty", verifiedPids: [] };
  }
  if (!leaderSeen && isPidAlive(targetPgid)) {
    hasUnverified = true;
  }
  if (!hasUnverified) {
    return { state: "owned", verifiedPids };
  }
  if (verifiedPids.length > 0) {
    return { state: "mixed", verifiedPids };
  }
  return { state: "unconfirmed", verifiedPids: [] };
}

const DARWIN_VERIFY_PY = `
import ctypes, json, os, struct, sys
pgid = int(sys.argv[1])
outbox = sys.argv[2]
expected_start = sys.argv[3]
exclude_pid = int(sys.argv[4]) if len(sys.argv) > 4 and sys.argv[4].isdigit() else -1
exp_parts = expected_start.split(".")
if len(exp_parts) != 2 or not exp_parts[0].isdigit() or not exp_parts[1].isdigit() or len(exp_parts[1]) != 6:
    print(json.dumps({"state": "unconfirmed", "verifiedPids": []}))
    sys.exit(0)
target = ("CIMEDIC_OUTBOX_ID=" + outbox).encode("utf-8")
lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
lib.proc_listpids.argtypes = [ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_int]
lib.proc_listpids.restype = ctypes.c_int
nbytes = lib.proc_listpids(2, pgid, None, 0)
if nbytes <= 0:
    print(json.dumps({"state": "empty", "verifiedPids": []}))
    sys.exit(0)
cap = max(nbytes * 2, 1024)
pbuf = (ctypes.c_int32 * (cap // 4))()
got = lib.proc_listpids(2, pgid, pbuf, cap)
if got <= 0:
    print(json.dumps({"state": "empty", "verifiedPids": []}))
    sys.exit(0)
bsd = ctypes.create_string_buffer(136)
reusable_buf = ctypes.create_string_buffer(65536)
def check_env(pid):
    mib = (ctypes.c_int * 3)(1, 49, pid)
    raw = None
    sz = ctypes.c_size_t(65536)
    ctypes.set_errno(0)
    if lib.sysctl(mib, 3, reusable_buf, ctypes.byref(sz), None, 0) == 0 and sz.value > 4:
        raw = reusable_buf.raw[:sz.value]
    elif ctypes.get_errno() == 12:
        for bcap in (262144, 1048576):
            sz = ctypes.c_size_t(bcap)
            buf = ctypes.create_string_buffer(bcap)
            ctypes.set_errno(0)
            if lib.sysctl(mib, 3, buf, ctypes.byref(sz), None, 0) == 0 and sz.value > 4:
                raw = buf.raw[:sz.value]
                break
            if ctypes.get_errno() != 12:
                break
    if raw is None or len(raw) < 4:
        return None
    argc = struct.unpack_from("<i", raw, 0)[0]
    if argc < 0 or argc > 100000:
        return None
    pos = 4
    nul = raw.find(b"\\x00", pos)
    if nul == -1:
        return None
    pos = nul + 1
    while pos < len(raw) and raw[pos] == 0:
        pos += 1
    for _ in range(argc):
        nul = raw.find(b"\\x00", pos)
        if nul == -1:
            return None
        pos = nul + 1
    return target in raw[pos:].split(b"\\x00")
verified = []
has_unverified = False
seen = set()
member_statuses = []
leader_seen = False
for i in range(got // 4):
    pid = int(pbuf[i])
    if pid <= 1 or pid in seen or pid == os.getpid() or pid == exclude_pid:
        continue
    seen.add(pid)
    if lib.proc_pidinfo(pid, 3, ctypes.c_uint64(0), bsd, 136) < 136:
        continue
    actual_pgid = struct.unpack_from("<I", bsd.raw, 100)[0]
    if actual_pgid != pgid:
        continue
    pbi_status = struct.unpack_from("<I", bsd.raw, 4)[0]
    member_statuses.append(pbi_status)
    if pid == pgid:
        leader_seen = True
        sec, usec = struct.unpack_from("<QQ", bsd.raw, 120)
        if sec <= 0 or f"{sec}.{usec:06d}" != expected_start:
            has_unverified = True
            continue
    ok = check_env(pid)
    if ok is True:
        verified.append(pid)
    elif ok is False:
        has_unverified = True
    else:
        if lib.proc_pidinfo(pid, 3, ctypes.c_uint64(0), bsd, 136) >= 136:
            has_unverified = True
if not member_statuses:
    print(json.dumps({"state": "empty", "verifiedPids": []}))
elif all(st == 5 for st in member_statuses):
    print(json.dumps({"state": "unconfirmed", "verifiedPids": []}))
elif not has_unverified and (leader_seen or lib.proc_pidinfo(pgid, 3, ctypes.c_uint64(0), bsd, 136) < 136):
    print(json.dumps({"state": "owned", "verifiedPids": verified}))
elif verified:
    print(json.dumps({"state": "mixed", "verifiedPids": verified}))
else:
    print(json.dumps({"state": "unconfirmed", "verifiedPids": []}))
`;

function verifyDarwin(targetPgid, expectedOutbox, expectedLeaderStart) {
  // R11-03 (A1 #3 / A2 #6): Strict microsecond proc_pidinfo parity — ZERO 1-second /bin/ps lstart
  // fallback and ZERO +/- 1s tolerance! If expectedLeaderStart lacks microsecond precision or probe
  // cannot confirm exact microsecond start + outbox env marker, fail closed (zero signals).
  if (!isSubsecondStartToken(expectedLeaderStart, "darwin")) {
    return { state: "unconfirmed", verifiedPids: [] };
  }
  const psEnv = { TZ: "UTC", LC_ALL: "C", PATH: "/usr/bin:/bin" };
  const pyBin =
    typeof optionalPythonBin === "string" && optionalPythonBin.trim().length > 0
      ? optionalPythonBin.trim()
      : "/usr/bin/python3";
  if (!pyBin.startsWith("/")) {
    return { state: "unconfirmed", verifiedPids: [] };
  }
  try {
    fs.accessSync(pyBin, fs.constants.X_OK);
    const res = spawnSync(
      pyBin,
      ["-c", DARWIN_VERIFY_PY, String(targetPgid), expectedOutbox, expectedLeaderStart, String(excludePid)],
      { encoding: "utf8", env: psEnv, timeout: 800 },
    );
    if (res.status === 0 && res.stdout) {
      const parsed = JSON.parse(res.stdout.trim());
      if (parsed && typeof parsed.state === "string" && Array.isArray(parsed.verifiedPids)) {
        return { state: parsed.state, verifiedPids: parsed.verifiedPids };
      }
    }
  } catch {
    // fail closed
  }
  return { state: "unconfirmed", verifiedPids: [] };
}

function readSupervisorStdinConfig() {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    const fallback = setTimeout(() => finish({ custodyHmacKey: "", rootPid: 0 }), 80);
    if (typeof fallback.unref === "function") fallback.unref();
    let buf = "";
    try {
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        if (buf.length < 4096) buf += chunk;
      });
      const parseAndDone = () => {
        clearTimeout(fallback);
        const trimmed = buf.trim();
        if (!trimmed) {
          finish({ custodyHmacKey: "", rootPid: 0 });
          return;
        }
        try {
          const parsed = JSON.parse(trimmed);
          const key =
            parsed && typeof parsed.custodyHmacKey === "string" && /^[0-9a-f]{64}$/i.test(parsed.custodyHmacKey)
              ? parsed.custodyHmacKey.toLowerCase()
              : "";
          const rootPid =
            parsed && typeof parsed.rootPid === "number" && Number.isInteger(parsed.rootPid) && parsed.rootPid > 1
              ? parsed.rootPid
              : 0;
          finish({ custodyHmacKey: key, rootPid });
        } catch {
          finish({ custodyHmacKey: "", rootPid: 0 });
        }
      };
      process.stdin.once("end", parseAndDone);
      process.stdin.once("close", parseAndDone);
      process.stdin.once("error", () => {
        clearTimeout(fallback);
        finish({ custodyHmacKey: "", rootPid: 0 });
      });
      process.stdin.resume();
    } catch {
      clearTimeout(fallback);
      finish({ custodyHmacKey: "", rootPid: 0 });
    }
  });
}

function verifyHmacHex(keyHex, payload, actualHex) {
  if (!keyHex || typeof actualHex !== "string" || !/^[0-9a-f]{64}$/i.test(actualHex)) {
    return false;
  }
  try {
    const expected = createHmac("sha256", Buffer.from(keyHex, "hex")).update(payload).digest();
    const actual = Buffer.from(actualHex.toLowerCase(), "hex");
    return expected.length === actual.length && timingSafeEqual(expected, actual);
  } catch {
    return false;
  }
}

const DARWIN_BATCH_PID_INFO_PY = `
import ctypes, json, struct, sys
lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
buf = ctypes.create_string_buffer(136)
out = {}
for arg in sys.argv[1:]:
    try:
        pid = int(arg)
    except ValueError:
        continue
    if pid <= 1:
        continue
    n = lib.proc_pidinfo(pid, 3, ctypes.c_uint64(0), buf, 136)
    if n >= 136:
        pgid = struct.unpack_from("<I", buf.raw, 100)[0]
        sec, usec = struct.unpack_from("<QQ", buf.raw, 120)
        if sec > 0:
            out[str(pid)] = {"startTime": f"{sec}.{usec:06d}", "pgid": pgid}
print(json.dumps(out))
`;

function batchReadLivePidInfo(pids, effectivePlatform, procRoot, pyBin, timeoutMs = 400) {
  const result = new Map();
  if (!pids || pids.length === 0) return result;
  if (effectivePlatform === "linux") {
    for (const pid of pids) {
      try {
        const parsed = parseProcStatFields(fs.readFileSync(`${procRoot}/${pid}/stat`, "utf8"));
        if (parsed && parsed.startTicks) {
          result.set(pid, { startTime: parsed.startTicks, pgid: parsed.pgrp });
        }
      } catch {
        // exited
      }
    }
    return result;
  }
  try {
    const res = spawnSync(pyBin, ["-c", DARWIN_BATCH_PID_INFO_PY, ...pids.map(String)], {
      encoding: "utf8",
      env: { TZ: "UTC", LC_ALL: "C", PATH: "/usr/bin:/bin" },
      timeout: Math.max(50, Math.min(500, timeoutMs)),
    });
    if (res.status === 0 && res.stdout) {
      const parsed = JSON.parse(res.stdout.trim());
      if (parsed && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed)) {
          const p = Number(k);
          if (
            Number.isInteger(p) &&
            v &&
            typeof v.startTime === "string" &&
            typeof v.pgid === "number" &&
            Number.isInteger(v.pgid)
          ) {
            result.set(p, { startTime: v.startTime, pgid: v.pgid });
          }
        }
      }
    }
  } catch {
    // fail closed -> empty map
  }
  return result;
}

function appendLifecycleSignalRow(lifecycleFd, row) {
  if (lifecycleFd === null) return;
  try {
    fs.writeSync(lifecycleFd, `${JSON.stringify(row)}\n`, null, "utf8");
    fs.fsyncSync(lifecycleFd);
  } catch {
    // Lifecycle write error must never fail watchdog exit
  }
}

/**
 * R19-02 (A1 #2 / A2 #4 / C6-TR-09, C6-TR-10, C6-STOP-01, D-3): open the lifecycle log and flush ALL
 * pending signal audit rows ONLY AFTER every Group B and escaped-descendant SIGKILL has been delivered.
 * The directory itself is created here (never before signaling), so blocking lifecycle dir/log I/O can
 * never delay a kernel signal or the escaped-descendant reap.
 */
function flushPendingLifecycleSignalRows(trustedRoot, lifecyclePath, rows) {
  if (!lifecyclePath || !rows || rows.length === 0) return;
  let fd = null;
  try {
    fd = openPinnedAppendFile(trustedRoot, lifecyclePath, 0o600);
  } catch {
    fd = null;
  }
  if (fd === null) return;
  try {
    for (const row of rows) {
      appendLifecycleSignalRow(fd, row);
    }
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // ignore close error
    }
  }
}

function fire(stdinCfg) {
  const groupAlive = isGroupAlive(pgid);
  if (!groupAlive && !descendantsPath) {
    process.exit(0);
  }
  const effectivePlatform = process.env.CIMEDIC_WATCHDOG_FORCE_PLATFORM || process.platform;
  const procRoot = process.env.CIMEDIC_WATCHDOG_PROC_ROOT || "/proc";

  const effectiveTrustedRoot =
    typeof trustedRootArg === "string" && trustedRootArg.trim().length > 0
      ? trustedRootArg.trim()
      : lifecyclePath
        ? (path.basename(path.dirname(lifecyclePath)) === "lifecycle"
            ? path.dirname(path.dirname(lifecyclePath))
            : path.dirname(lifecyclePath))
        : "";

  let ownership = { state: "empty", verifiedPids: [] };
  if (groupAlive) {
    ownership =
      effectivePlatform === "linux"
        ? verifyLinux(pgid, outboxId, expectedStart, procRoot)
        : verifyDarwin(pgid, outboxId, expectedStart);
  }

  // R19-02 (A1 #2 / A2 #4): the lifecycle log FD is NO LONGER opened before signaling. Process
  // attribution and every SIGKILL (verified Group B + escaped descendants) happen STRICTLY FIRST;
  // the lifecycle log mkdir/open/write/fsync is flushed afterwards through flushPendingLifecycleSignalRows.
  const pendingLifecycleRows = [];

  let signaled = false;
  let sigMono = null;
  let sigWall = null;

  try {
    if (ownership.state === "owned") {
      try {
        process.kill(-pgid, "SIGKILL");
        signaled = true;
        sigMono = Math.max(hostMonotonicMs(), minMonotonicMs);
        sigWall = new Date().toISOString();
      } catch {
        // group already exited
      }
    } else if (ownership.state === "mixed") {
      for (const pid of ownership.verifiedPids) {
        try {
          process.kill(pid, "SIGKILL");
          if (!signaled) {
            sigMono = Math.max(hostMonotonicMs(), minMonotonicMs);
            sigWall = new Date().toISOString();
          }
          signaled = true;
        } catch {
          // process already exited
        }
      }
    }

    if (signaled) {
      pendingLifecycleRows.push({
        ...rowTemplate,
        monotonic_ms: sigMono ?? Math.max(hostMonotonicMs(), minMonotonicMs),
        wall_ts: sigWall ?? new Date().toISOString(),
      });
    }

    // R13-01 (A1 C1, C2; A2 #1, Imp #2): ALWAYS inspect authenticated descendants.jsonl EVEN IF Group B was
    // already ESRCH! Verify supervisor-only HMAC-SHA256 (crypto.timingSafeEqual) before ANY signal, fix pgidB->pgid,
    // batch PID probes, and write + fsync a C6-TR-12b signal audit row for every reaped descendant!
    const custodyHmacKey = stdinCfg && typeof stdinCfg.custodyHmacKey === "string" ? stdinCfg.custodyHmacKey : "";
    const expectedRootPid = stdinCfg && stdinCfg.rootPid > 1 ? stdinCfg.rootPid : pgid;
    if (descendantsPath && custodyHmacKey) {
      try {
        const descRoot = effectiveTrustedRoot || path.dirname(descendantsPath);
        const dRaw = readPinnedRegularFile(descRoot, descendantsPath);
        const pyBin =
          optionalPythonBin && optionalPythonBin.trim().length > 0
            ? optionalPythonBin.trim()
            : "/usr/bin/python3";

        const verifiedCandidates = [];
        const seenPidStart = new Set();
        for (const line of dRaw.split("\n")) {
          const t = line.trim();
          if (!t) continue;
          let rec;
          try {
            rec = JSON.parse(t);
          } catch {
            continue;
          }
          if (
            !rec ||
            rec.kind !== "spawn" ||
            typeof rec.pid !== "number" ||
            !Number.isInteger(rec.pid) ||
            rec.pid <= 1 ||
            rec.pid === process.pid ||
            rec.pid === excludePid ||
            typeof rec.start_time !== "string" ||
            typeof rec.hmac !== "string"
          ) {
            continue;
          }
          const recRootPid =
            typeof rec.root_pid === "number" && Number.isInteger(rec.root_pid) && rec.root_pid > 1
              ? rec.root_pid
              : 0;
          if (recRootPid !== expectedRootPid) continue;
          const stTrimmed = rec.start_time.trim();
          if (!isSubsecondStartToken(stTrimmed, effectivePlatform)) continue;
          const payload = `${outboxId}:${rec.pid}:${stTrimmed}:${recRootPid}`;
          if (!verifyHmacHex(custodyHmacKey, payload, rec.hmac)) {
            // Forged/tampered row: NEVER signal!
            continue;
          }
          const dedupKey = `${rec.pid}:${stTrimmed}`;
          if (seenPidStart.has(dedupKey)) continue;
          seenPidStart.add(dedupKey);
          if (isPidAlive(rec.pid)) {
            verifiedCandidates.push({
              pid: rec.pid,
              pgid: typeof rec.pgid === "number" && Number.isInteger(rec.pgid) && rec.pgid > 1 ? rec.pgid : rec.pid,
              start_time: stTrimmed,
            });
          }
        }

        if (verifiedCandidates.length > 0) {
          const liveMap = batchReadLivePidInfo(
            verifiedCandidates.map((c) => c.pid),
            effectivePlatform,
            procRoot,
            pyBin,
            400,
          );
          for (const rec of verifiedCandidates) {
            const live = liveMap.get(rec.pid);
            if (!live) continue;
            if (live.startTime === rec.start_time && live.pgid !== pgid) {
              let dSent = false;
              let dMono = Math.max(hostMonotonicMs(), minMonotonicMs);
              let dWall = new Date().toISOString();
              try {
                process.kill(rec.pid, "SIGKILL");
                dSent = true;
                dMono = Math.max(hostMonotonicMs(), minMonotonicMs);
                dWall = new Date().toISOString();
              } catch {
                // already exited
              }
              if (dSent) {
                pendingLifecycleRows.push({
                  ...rowTemplate,
                  pgid: live.pgid || rec.pgid || rec.pid,
                  signal: "SIGKILL",
                  monotonic_ms: dMono,
                  wall_ts: dWall,
                });
              }
            }
          }
        }
      } catch {
        // fail closed: ignore unreadable ledger (host/recovery checks ledger integrity)
      }
    }
    // R19-02 (A1 #2 / A2 #4): flush lifecycle signal audit rows only AFTER every signal was delivered.
    flushPendingLifecycleSignalRows(effectiveTrustedRoot, lifecyclePath, pendingLifecycleRows);
  } catch {
    // never fail watchdog exit
  }
  process.exit(0);
}

// R12-01 / R13-01 (A1 C3): Prefer host-wide monotonic targetMonoMs over wall-clock targetEpochSec!
const stdinCfgPromise = readSupervisorStdinConfig();
const waitMs =
  targetMonoMs !== null
    ? Math.max(0, Math.round(targetMonoMs - hostMonotonicMs()))
    : Number.isFinite(targetEpochSec)
      ? Math.max(0, Math.round(targetEpochSec * 1000 - Date.now()))
      : 0;
if (waitMs <= 0) {
  void stdinCfgPromise.then((cfg) => fire(cfg));
} else {
  setTimeout(() => {
    void stdinCfgPromise.then((cfg) => fire(cfg));
  }, waitMs);
}
