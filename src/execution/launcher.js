// C6 supervisor launcher (design D-1, D-3, D-8, D-10; C6-TR-09, 10, 12).
// Runs in its own group A; spawns launcher-child.js into detached group B after release;
// enforces wallclock, L0 limits (disk, output, ps CPU/RSS/pids), grace escalation & shortening,
// parent-pipe EOF shutdown (<= 1s), background-child reaping, lifecycle logging, and chaos probe lock.
import { execFile, spawn, spawnSync } from "node:child_process";
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  atomicPinnedWriteFile,
  ensurePinnedDirWithin,
  openPinnedAppendFile,
  overwritePinnedPreallocatedFile,
  overwritePinnedPreallocatedFileAsync,
  readPinnedRegularFile,
  safeAppendPinnedFile,
  unlinkPinnedFile,
} from "./pinned-fs.mjs";
import { createLifecycleIoWriter } from "./lifecycle-io.mjs";

const LIFECYCLE_IO_WORKER_SCRIPT = fileURLToPath(new URL("./lifecycle-io.worker.mjs", import.meta.url));
import {
  classifyDescendantKillError,
  hasAliveLinuxTrackedDescendantFromProcRoot,
  scanLinuxDescendantsFromProcRoot,
} from "./linux-custody.mjs";
import { createStatusPipeTracker } from "./status-pipe-state.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EXEC_SHIM_SCRIPT = path.join(__dirname, "exec-shim.js");
const WATCHDOG_SCRIPT = path.join(__dirname, "watchdog.mjs");
const LINUX_CUSTODY_WATCHER_SCRIPT = path.join(__dirname, "linux-custody-watcher.mjs");

// R7-04 (A1 #6): Unified host monotonic clock (CLOCK_MONOTONIC / CLOCK_UPTIME_RAW in ms),
// matching Python watchdog time.monotonic_ns() // 1_000_000 and Node recovery hostMonotonicMs().
function monotonicMs() {
  return Number(process.hrtime.bigint() / 1000000n);
}

function parseProcStatStartTicks(statContent) {
  if (typeof statContent !== "string" || statContent.length === 0) return null;
  const rparen = statContent.lastIndexOf(")");
  if (rparen === -1) return null;
  const tail = statContent.slice(rparen + 1).trim();
  if (!tail) return null;
  const fields = tail.split(/\s+/);
  const ticks = fields[19];
  return ticks && /^\d{1,20}$/.test(ticks) ? ticks : null;
}

const DARWIN_PROC_START_PY = `
import ctypes, struct, sys
pid = int(sys.argv[1])
lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
buf = ctypes.create_string_buffer(136)
n = lib.proc_pidinfo(pid, 3, ctypes.c_uint64(0), buf, 136)
if n >= 136:
    sec, usec = struct.unpack_from("<QQ", buf.raw, 120)
    if sec > 0:
        print(f"{sec}.{usec:06d}")
`;

// R12-01 / R13-01 / R14-02 (A1 C1, C2; A2 #1, #2, #3, Imp #1): Darwin descendant custody tracker using XNU kqueue
// EVFILT_PROC (NOTE_FORK | NOTE_EXIT) combined with proc_listchildpids child enumeration and exact KERN_PROCARGS2
// CIMEDIC_OUTBOX_ID orphan fallback (Darwin XNU rejects FreeBSD child-auto-attach flags with EINVAL). Signs every
// init/spawn/drained/track_err ledger row with a supervisor-only per-launch HMAC-SHA256 key delivered strictly over
// stdin (NEVER argv, env, or disk). Darwin cdir heuristic is completely removed; any kqueue or libSystem probe error
// invokes record_track_err(...) so drained is NEVER sealed on tracking gaps.
const DARWIN_CUSTODY_WATCHER_PY = `
import ctypes, errno, hashlib, hmac, json, os, select, signal, stat, struct, sys, time

try:
    signal.signal(signal.SIGPIPE, signal.SIG_IGN)
except Exception:
    pass

root_pid = int(sys.argv[1])
trusted_root = os.path.realpath(sys.argv[2])
rel_desc_path = sys.argv[3]
outbox_id = sys.argv[4] if len(sys.argv) > 4 and sys.argv[4] else ""
target_env = ("CIMEDIC_OUTBOX_ID=" + outbox_id).encode("utf-8") if outbox_id else b""
my_pid = os.getpid()
my_uid = os.getuid()
stdin_fd = sys.stdin.fileno()

key_buf = b""
while b"\\n" not in key_buf and len(key_buf) < 4096:
    chunk = os.read(stdin_fd, 256)
    if not chunk:
        break
    key_buf += chunk
nl_idx = key_buf.find(b"\\n")
if nl_idx == -1:
    sys.exit(3)
key_line = key_buf[:nl_idx].decode("utf-8", errors="strict").strip()
stdin_pending = key_buf[nl_idx + 1:]
if not key_line.startswith("KEY "):
    sys.exit(3)
key_hex = key_line[4:].strip()
try:
    hmac_key = bytes.fromhex(key_hex)
except ValueError:
    sys.exit(3)
if len(hmac_key) != 32:
    sys.exit(3)

def sign_hmac(payload_str):
    return hmac.new(hmac_key, payload_str.encode("utf-8"), hashlib.sha256).hexdigest()

lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)

def pid_info(pid):
    buf = ctypes.create_string_buffer(136)
    n = lib.proc_pidinfo(pid, 3, ctypes.c_uint64(0), buf, 136)
    if n < 136:
        return None
    status = struct.unpack_from("<I", buf.raw, 4)[0]
    if status == 5:
        return None
    ppid = struct.unpack_from("<I", buf.raw, 16)[0]
    uid = struct.unpack_from("<I", buf.raw, 20)[0]
    pgid = struct.unpack_from("<I", buf.raw, 100)[0]
    sec, usec = struct.unpack_from("<QQ", buf.raw, 120)
    if sec <= 0:
        return None
    return (f"{sec}.{usec:06d}", pgid, ppid, uid, sec, usec)

lib.proc_listchildpids.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_int]
lib.proc_listchildpids.restype = ctypes.c_int
_list_all_pids = getattr(lib, "proc_" + "listpids")
_list_all_pids.argtypes = [ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_int]
_list_all_pids.restype = ctypes.c_int

def list_children(parent_pid):
    out = []
    cap = 64
    arr = (ctypes.c_int32 * cap)()
    ctypes.set_errno(0)
    got = lib.proc_listchildpids(parent_pid, arr, cap * 4)
    if got < 0:
        err = ctypes.get_errno()
        if err not in (0, errno.ESRCH):
            record_track_err(f"list_children_err:{err}")
        return out
    if got == 0:
        return out
    if got > cap:
        cap = got + 32
        arr = (ctypes.c_int32 * cap)()
        ctypes.set_errno(0)
        got = lib.proc_listchildpids(parent_pid, arr, cap * 4)
        if got < 0:
            err = ctypes.get_errno()
            if err not in (0, errno.ESRCH):
                record_track_err(f"list_children_err:{err}")
            return out
    if got <= 0:
        return out
    count = min(got, cap)
    for i in range(count):
        p = int(arr[i])
        if p > 1:
            out.append(p)
    return out

env_reusable_buf = ctypes.create_string_buffer(65536)
def pid_has_outbox_env(pid):
    if not target_env:
        return False
    mib = (ctypes.c_int * 3)(1, 49, pid)
    raw = None
    sz = ctypes.c_size_t(65536)
    ctypes.set_errno(0)
    if lib.sysctl(mib, 3, env_reusable_buf, ctypes.byref(sz), None, 0) == 0 and sz.value > 4:
        raw = env_reusable_buf.raw[:sz.value]
    elif ctypes.get_errno() == 12:
        for buf_cap in (262144, 1048576):
            sz = ctypes.c_size_t(buf_cap)
            buf = ctypes.create_string_buffer(buf_cap)
            ctypes.set_errno(0)
            if lib.sysctl(mib, 3, buf, ctypes.byref(sz), None, 0) == 0 and sz.value > 4:
                raw = buf.raw[:sz.value]
                break
            if ctypes.get_errno() != 12:
                break
    if raw is None or len(raw) < 4:
        return False
    argc = struct.unpack_from("<i", raw, 0)[0]
    if argc < 0 or argc > 100000:
        return False
    pos = 4
    nul = raw.find(b"\\x00", pos)
    if nul == -1:
        return False
    pos = nul + 1
    while pos < len(raw) and raw[pos] == 0:
        pos += 1
    for _ in range(argc):
        nul = raw.find(b"\\x00", pos)
        if nul == -1:
            return False
        pos = nul + 1
    while pos < len(raw):
        if raw[pos] == 0:
            pos += 1
            continue
        nul = raw.find(b"\\x00", pos)
        if nul == -1:
            entry = raw[pos:]
            pos = len(raw)
        else:
            entry = raw[pos:nul]
            pos = nul + 1
        if entry == target_env:
            return True
    return False

root_info = pid_info(root_pid)
if root_info is None:
    sys.exit(1)
leader_start = root_info[0]
root_start_tuple = (root_info[4], root_info[5])

dir_flags = os.O_RDONLY | getattr(os, "O_DIRECTORY", 0) | getattr(os, "O_NOFOLLOW", 0)
segs = [s for s in rel_desc_path.split("/") if s]
if not segs or any(s in (".", "..") for s in segs):
    sys.exit(2)
cur_dfd = os.open(trusted_root, dir_flags)
try:
    for seg in segs[:-1]:
        next_dfd = os.open(seg, dir_flags, dir_fd=cur_dfd)
        os.close(cur_dfd)
        cur_dfd = next_dfd
    o_flags = os.O_WRONLY | os.O_CREAT | os.O_APPEND | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    desc_fd = os.open(segs[-1], o_flags, 0o600, dir_fd=cur_dfd)
finally:
    os.close(cur_dfd)
st = os.fstat(desc_fd)
if not stat.S_ISREG(st.st_mode) or st.st_nlink != 1:
    os.close(desc_fd)
    sys.exit(2)
os.ftruncate(desc_fd, 0)

dirty_desc = False
stdin_closed = False
stdin_closed_at = 0.0
def write_row(obj, echo=False):
    global dirty_desc
    line = json.dumps(obj) + "\\n"
    os.write(desc_fd, line.encode("utf-8"))
    dirty_desc = True
    if echo and not stdin_closed:
        try:
            sys.stdout.write(line)
            sys.stdout.flush()
        except OSError:
            pass

def flush_desc():
    global dirty_desc
    if dirty_desc:
        os.fsync(desc_fd)
        dirty_desc = False

kq = select.kqueue()
NOTE_FORK = getattr(select, "KQ_NOTE_FORK", 0x40000000)
NOTE_EXIT = getattr(select, "KQ_NOTE_EXIT", 0x80000000)
fflags = NOTE_FORK | NOTE_EXIT
ev_add = select.KQ_EV_ADD | select.KQ_EV_ENABLE
kq.control([select.kevent(root_pid, filter=select.KQ_FILTER_PROC, flags=ev_add, fflags=fflags)], 0, 0)

tracked = {root_pid: leader_start}
live_tracked = {root_pid}
observed_fork = False
track_err_seen = False
drained_written = False
spawn_seq = 0
spawn_count = 0

write_row({
    "kind": "init",
    "root_pid": root_pid,
    "leader_start": leader_start,
    "hmac": sign_hmac(f"{outbox_id}:init:{root_pid}:{leader_start}"),
}, echo=False)

def record_track_err(reason):
    global track_err_seen
    if track_err_seen:
        return
    track_err_seen = True
    write_row({
        "kind": "track_err",
        "reason": reason,
        "root_pid": root_pid,
        "hmac": sign_hmac(f"{outbox_id}:track_err:{reason}:{root_pid}"),
    }, echo=True)

def register_child(cpid, already_attached=False):
    global spawn_seq, spawn_count, drained_written
    if cpid <= 1 or cpid == root_pid or cpid == my_pid or cpid in tracked:
        return
    info = pid_info(cpid)
    if info is None:
        return
    st_tok, cpgid, _, _, _, _ = info
    tracked[cpid] = st_tok
    live_tracked.add(cpid)
    if not already_attached:
        try:
            kq.control([select.kevent(cpid, filter=select.KQ_FILTER_PROC, flags=ev_add, fflags=fflags)], 0, 0)
        except OSError as exc:
            if exc.errno == errno.ESRCH:
                live_tracked.discard(cpid)
            else:
                record_track_err(f"kq_attach_err:{exc.errno}")
    spawn_seq += 1
    spawn_count += 1
    write_row({
        "kind": "spawn",
        "seq": spawn_seq,
        "pid": cpid,
        "pgid": cpgid,
        "start_time": st_tok,
        "root_pid": root_pid,
        "hmac": sign_hmac(f"{outbox_id}:{cpid}:{st_tok}:{root_pid}"),
    }, echo=True)
    for grand in list_children(cpid):
        register_child(grand)

def recover_outbox_marked_orphans():
    if not target_env:
        return
    ctypes.set_errno(0)
    nbytes = _list_all_pids(1, 0, None, 0)
    if nbytes < 0:
        record_track_err(f"list_all_pids_err:{ctypes.get_errno()}")
        return
    if nbytes == 0:
        return
    cap = max(nbytes * 2, 4096)
    pbuf = (ctypes.c_int32 * (cap // 4))()
    ctypes.set_errno(0)
    got = _list_all_pids(1, 0, pbuf, cap)
    if got < 0:
        record_track_err(f"list_all_pids_err:{ctypes.get_errno()}")
        return
    if got == 0:
        return
    for i in range(got // 4):
        p = int(pbuf[i])
        if p <= 1 or p == root_pid or p == my_pid or p in tracked:
            continue
        info = pid_info(p)
        if info is None:
            continue
        _, _, ppid, uid, sec, usec = info
        if uid != my_uid or ppid != 1:
            continue
        if (sec, usec) < root_start_tuple:
            continue
        if pid_has_outbox_env(p):
            register_child(p)

def write_drained_footer_once():
    global drained_written
    if drained_written or track_err_seen:
        return
    drained_written = True
    write_row({
        "type": "drained",
        "kind": "drained",
        "count": spawn_count,
        "seq": spawn_seq,
        "root_pid": root_pid,
        "hmac": sign_hmac(f"{outbox_id}:drained:{spawn_count}:{spawn_seq}:{root_pid}"),
    }, echo=False)
    flush_desc()

for cpid in list_children(root_pid):
    register_child(cpid)
flush_desc()
sys.stdout.write(json.dumps({"type": "ready", "leader_start": leader_start}) + "\\n")
sys.stdout.flush()

kq.control([select.kevent(stdin_fd, filter=select.KQ_FILTER_READ, flags=ev_add)], 0, 0)

def process_proc_events(evs):
    global observed_fork
    stdin_ready = False
    need_orphan_scan = False
    exited_pids = []
    for ev in evs:
        if ev.filter == select.KQ_FILTER_READ and int(ev.ident) == stdin_fd:
            stdin_ready = True
            continue
        if ev.filter != select.KQ_FILTER_PROC:
            continue
        if (ev.flags & select.KQ_EV_ERROR) and ev.data not in (0, errno.ESRCH):
            record_track_err(f"kq_ev_err:{ev.data}")
            continue
        ident = int(ev.ident)
        if ev.fflags & NOTE_FORK:
            observed_fork = True
            kids = list_children(ident)
            for cpid in kids:
                register_child(cpid)
            if not kids or (ev.fflags & NOTE_EXIT):
                need_orphan_scan = True
        if ev.fflags & NOTE_EXIT:
            exited_pids.append(ident)
    for ident in exited_pids:
        for cpid in list_children(ident):
            register_child(cpid)
        live_tracked.discard(ident)
    if need_orphan_scan:
        recover_outbox_marked_orphans()
    flush_desc()
    return stdin_ready

def drain_all_and_seal():
    drain_rounds = 1 if not live_tracked else 3
    drain_wait = 0.0 if not live_tracked else 0.015
    for _ in range(drain_rounds):
        try:
            more = kq.control(None, 64, drain_wait)
        except OSError as exc:
            if exc.errno != errno.EINTR:
                record_track_err(f"kq_drain_err:{exc.errno}")
            break
        if not more:
            break
        process_proc_events(more)
    still_alive = []
    for tpid, expected_start in list(tracked.items()):
        tinfo = pid_info(tpid)
        if tinfo is None or tinfo[0] != expected_start:
            live_tracked.discard(tpid)
            continue
        still_alive.append(tpid)
        for cpid in list_children(tpid):
            register_child(cpid)
    if observed_fork:
        recover_outbox_marked_orphans()
    for tpid, expected_start in list(tracked.items()):
        tinfo = pid_info(tpid)
        if tinfo is not None and tinfo[0] == expected_start and tpid not in still_alive:
            still_alive.append(tpid)
    if still_alive or live_tracked or track_err_seen:
        flush_desc()
        return False
    write_drained_footer_once()
    flush_desc()
    return drained_written

while True:
    if b"DRAIN" in stdin_pending:
        stdin_pending = b""
        sealed = drain_all_and_seal()
        if sealed:
            try:
                sys.stdout.write(json.dumps({"type": "drained", "count": spawn_count, "seq": spawn_seq}) + "\\n")
                sys.stdout.flush()
            except OSError:
                pass
            break
        try:
            sys.stdout.write(json.dumps({"type": "undrained", "count": spawn_count, "seq": spawn_seq}) + "\\n")
            sys.stdout.flush()
        except OSError:
            pass
    if stdin_closed and (time.monotonic() - stdin_closed_at) >= 30.0:
        break
    try:
        evs = kq.control(None, 64, 0.01 if stdin_closed else 0.04)
    except OSError as exc:
        if exc.errno != errno.EINTR:
            record_track_err(f"kq_poll_err:{exc.errno}")
        break
    stdin_ready = process_proc_events(evs)
    if (stdin_closed or not evs) and live_tracked:
        for lp in list(live_tracked):
            linfo = pid_info(lp)
            if linfo is None or linfo[0] != tracked.get(lp):
                for cpid in list_children(lp):
                    register_child(cpid)
                live_tracked.discard(lp)
        flush_desc()
    if not live_tracked and not drained_written and not track_err_seen:
        if stdin_closed:
            drain_all_and_seal()
        else:
            try:
                follow = kq.control(None, 64, 0.015)
            except OSError as exc:
                if exc.errno != errno.EINTR:
                    record_track_err(f"kq_follow_err:{exc.errno}")
                follow = []
            if follow:
                if process_proc_events(follow):
                    stdin_ready = True
            if not live_tracked and not drained_written and not track_err_seen:
                for tpid in list(tracked.keys()):
                    for cpid in list_children(tpid):
                        register_child(cpid)
                if observed_fork:
                    recover_outbox_marked_orphans()
                if not live_tracked and not track_err_seen:
                    write_drained_footer_once()
                    flush_desc()
    if stdin_closed and (drained_written or track_err_seen):
        break
    if stdin_ready and not stdin_closed:
        chunk = os.read(stdin_fd, 4096)
        if b"DRAIN" in chunk:
            sealed = drain_all_and_seal()
            if sealed:
                try:
                    sys.stdout.write(json.dumps({"type": "drained", "count": spawn_count, "seq": spawn_seq}) + "\\n")
                    sys.stdout.flush()
                except OSError:
                    pass
                break
            try:
                sys.stdout.write(json.dumps({"type": "undrained", "count": spawn_count, "seq": spawn_seq}) + "\\n")
                sys.stdout.flush()
            except OSError:
                pass
            continue
        if not chunk:
            # Parent launcher died abruptly (SIGKILL): keep kqueue tracking live descendants until all
            # reach ESRCH (or 30s safety cap) so host recovery can reap Group B and receive genuine drained!
            stdin_closed = True
            stdin_closed_at = time.monotonic()
            try:
                kq.control([select.kevent(stdin_fd, filter=select.KQ_FILTER_READ, flags=select.KQ_EV_DELETE)], 0, 0)
            except OSError:
                pass
            if not live_tracked:
                if drain_all_and_seal() or track_err_seen:
                    break
flush_desc()
os.close(desc_fd)
kq.close()
`;

function resolvePythonBinary(cfg) {
  const configured = cfg && typeof cfg.pythonBinary === "string" ? cfg.pythonBinary.trim() : "";
  if (configured.length > 0) {
    if (!path.isAbsolute(configured)) {
      throw new Error(`Refusing non-absolute pythonBinary path: ${configured}`);
    }
    return configured;
  }
  return "/usr/bin/python3";
}

function readOsProcessStartTime(pid, pythonBinary) {
  // Linux: read /proc/<pid>/stat field 22 sub-second kernel start clock ticks directly (D-3, R45b, H-18 S9)
  if (process.platform === "linux") {
    try {
      const rawStat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
      const ticks = parseProcStatStartTicks(rawStat);
      if (ticks) return ticks;
    } catch {
      // fail closed (NEVER fall back to 1-second ps lstart)
    }
    return "unavailable";
  }

  // macOS (R4-3 / R11-03 / A1 #3 / A2 #6): read microsecond pbi_start_tvsec.pbi_start_tvusec via libSystem
  // proc_pidinfo ONLY — NEVER degrade to 1-second /bin/ps lstart and NEVER bypass an explicit invalid pythonBinary!
  if (process.platform === "darwin") {
    try {
      const pyBin =
        typeof pythonBinary === "string" && pythonBinary.trim().length > 0
          ? pythonBinary.trim()
          : "/usr/bin/python3";
      const res = spawnSync(pyBin, ["-c", DARWIN_PROC_START_PY, String(pid)], {
        encoding: "utf8",
        env: { TZ: "UTC", LC_ALL: "C", PATH: "/usr/bin:/bin" },
        timeout: 4000,
      });
      if (res.status === 0 && typeof res.stdout === "string") {
        const trimmed = res.stdout.trim();
        if (/^\d+\.\d{6}$/.test(trimmed)) return trimmed;
      }
    } catch {
      // fail closed
    }
    return "unavailable";
  }

  return "unavailable";
}

function sendFrame(obj) {
  try {
    process.stdout.write(JSON.stringify(obj) + "\n");
  } catch {
    // parent pipe already closed
  }
}

function ensureSafeDirWithin(trustedRoot, targetDir, mode = 0o700) {
  return ensurePinnedDirWithin(trustedRoot, targetDir, mode);
}

function fsyncFileAndDir(filePath, content, trustedRoot) {
  const effectiveRoot = trustedRoot || path.dirname(filePath);
  atomicPinnedWriteFile(effectiveRoot, filePath, content, 0o600);
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

function isGroupAlive(pgid) {
  if (!Number.isInteger(pgid) || pgid <= 0) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return Boolean(err && err.code === "EPERM");
  }
}

const SECRET_PATTERNS = [
  [/-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*?-----END [A-Z ]{0,40}PRIVATE KEY-----/g, "[REDACTED:private_key]"],
  [/-----BEGIN [A-Z ]{0,40}PRIVATE KEY-----[\s\S]*/g, "[REDACTED:private_key_unterminated]"],
  [/sk-ant-[A-Za-z0-9_-]{20,}/g, "[REDACTED:anthropic_key]"],
  [/sk-(?:proj-)?[A-Za-z0-9_-]{20,}/g, "[REDACTED:openai_key]"],
  [/github_pat_[A-Za-z0-9_]{30,}/g, "[REDACTED:github_token]"],
  [/gh[pousr]_[A-Za-z0-9]{30,}/g, "[REDACTED:github_token]"],
  [/(?:AKIA|ASIA)[A-Z0-9]{16}/g, "[REDACTED:aws_access_key]"],
  [/Bearer [A-Za-z0-9._~+/=-]{16,}/g, "[REDACTED:bearer]"],
  [/([a-zA-Z][a-zA-Z0-9+.-]{0,31}:\/\/[^/\s@:]+:)[^/\s@]+(@)/g, "$1[REDACTED:url_credential]$2"],
];

function redactArgv(argv, knownSecrets) {
  return argv.map((arg) => {
    let s = String(arg);
    for (const secret of knownSecrets || []) {
      if (secret && secret.length >= 8) {
        s = s.split(secret).join("[REDACTED:known_secret]");
      }
    }
    for (const [re, rep] of SECRET_PATTERNS) {
      s = s.replace(re, rep);
    }
    return s;
  });
}

const ALLOWED_CHILD_ENV_KEYS = new Set([
  "LANG",
  "LC_ALL",
  "TZ",
  "TERM",
  "NO_COLOR",
  "FORCE_COLOR",
  "CI",
]);

function getHostTrustedPath() {
  const nodeBinDir = path.dirname(process.execPath);
  return `${nodeBinDir}:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin`;
}

function buildSafeChildEnv(cfg) {
  const trustedPath = getHostTrustedPath();
  const env = {
    PATH: trustedPath,
    LANG: process.env.LANG || "C.UTF-8",
    LC_ALL: "C",
    TZ: "UTC",
  };
  for (const [k, v] of Object.entries(cfg.env || {})) {
    if (v === undefined || v === null) continue;
    if (!ALLOWED_CHILD_ENV_KEYS.has(k)) continue;
    env[k] = String(v);
  }
  // Launcher-owned confinement, host PATH & identity fields are set unconditionally AFTER allowlist copy (R2-7 / R11-02 / R13-03).
  // R13-03 (A2 #3): NEVER set or interpolate outboxId into NODE_OPTIONS (prevents --require/--eval preload injection!).
  env.PATH = trustedPath;
  env.HOME = cfg.tempDir || "/tmp";
  env.TMPDIR = cfg.tempDir || "/tmp";
  env.CIMEDIC_OUTBOX_ID = cfg.outboxId;
  if (cfg.chaosProbe && probeLock !== null) {
    env.CIMEDIC_PROBE_LOCK_HELD = "1";
    env.CIMEDIC_PROBE_LOCK_FD = "5";
  }
  delete env.NODE_OPTIONS;
  return env;
}

function buildShimBootEnv(childEnv) {
  const boot = { ...childEnv };
  delete boot.NODE_OPTIONS;
  return boot;
}

function lifecycleDomainOutboxId(cfg) {
  return cfg.lifecycleOutboxId ?? cfg.outboxId;
}

// R20-04 (A1 Imp #1 / A2 #4 / C6-TR-12, C6-REV-08c): a head review run is exactly the run whose custody
// outbox ID differs from its domain lifecycle outbox ID. Tagging every record with this explicit phase
// keeps base custody evidence from ever being mistaken for head release proof (and vice versa).
function lifecyclePhase(cfg) {
  return cfg.lifecycleOutboxId !== undefined && cfg.lifecycleOutboxId !== cfg.outboxId ? "head" : "base";
}

// R20-04 (A1 Imp #1): shared normalization for EVERY lifecycle writer (sync, async, watchdog) so the
// domain outbox ID and explicit phase are consistent across signal/exit/notified rows.
function normalizeLifecycleRow(cfg, row) {
  const full = {
    ...row,
    monotonic_ms: typeof row.monotonic_ms === "number" ? row.monotonic_ms : monotonicMs(),
    wall_ts: typeof row.wall_ts === "string" ? row.wall_ts : new Date().toISOString(),
  };
  if (
    cfg.lifecycleOutboxId !== undefined &&
    cfg.lifecycleOutboxId !== cfg.outboxId &&
    (full.outbox_id === cfg.outboxId || full.outbox_id === undefined)
  ) {
    full.outbox_id = cfg.lifecycleOutboxId;
  }
  if (full.phase === undefined) {
    full.phase = lifecyclePhase(cfg);
  }
  return full;
}

function lifecycleLogPath(cfg, row) {
  const fileName = row.role === "precheck"
    ? `precheck-${cfg.precheckKey || cfg.outboxId || "run"}.jsonl`
    : `${cfg.goalId}.jsonl`;
  return path.join(cfg.dataDir, "lifecycle", fileName);
}

function appendLifecycle(cfg, row, opts) {
  const targetPath = lifecycleLogPath(cfg, row);
  const full = normalizeLifecycleRow(cfg, row);
  const line = JSON.stringify(full) + "\n";
  // R12-03 (A1 C4, A2 #3): Open and append strictly via pinned parent dirfd + "./<leaf>" (O_NOFOLLOW | O_NONBLOCK + nlink===1).
  safeAppendPinnedFile(cfg.dataDir, targetPath, line, opts);
}

const SUBSEC_START_TOKEN_RE = /^\d{1,20}$|^\d+\.\d{1,9}$|^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3,9}Z$/;

function isSubsecondStartToken(val) {
  return typeof val === "string" && SUBSEC_START_TOKEN_RE.test(val.trim());
}

function isRecordedProcessSameInstance(pid, expectedStart, psBinary) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (!isPidAlive(pid)) return false;
  if (isSubsecondStartToken(expectedStart)) {
    const actual = readOsProcessStartTime(pid, psBinary);
    if (actual === "unavailable") return true; // fail closed when cannot verify
    return actual === expectedStart.trim();
  }
  return true;
}

const FLOCK_ACQUIRE_PY = `
import fcntl, os, stat, sys
lock_path = sys.argv[1]
fd = 3
try:
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(2)
except OSError:
    sys.exit(4)
st_fd = os.fstat(fd)
try:
    st_path = os.lstat(lock_path)
except FileNotFoundError:
    sys.exit(3)
if (not stat.S_ISREG(st_fd.st_mode)) or st_fd.st_nlink != 1 or st_fd.st_ino != st_path.st_ino or st_fd.st_dev != st_path.st_dev:
    sys.exit(3)
sys.exit(0)
`;

const EXEC_SHIM_PROBE_PY = `
import hashlib, json, os, stat, sys

STATUS_FD = 4
PROBE_FD = int(os.environ.get("CIMEDIC_PROBE_LOCK_FD") or "5")

def write_status(ch):
    try:
        os.write(STATUS_FD, ch.encode("ascii"))
        return True
    except OSError:
        return False

def git_blob_sha1(data):
    h = hashlib.sha1()
    h.update(("blob %d\\x00" % len(data)).encode("utf-8"))
    h.update(data)
    return h.digest()

def compute_tree_raw(dir_path, is_root):
    names = os.listdir(dir_path)
    items = []
    for name in names:
        if name.lower() == ".git":
            return None
        full = os.path.join(dir_path, name)
        st = os.lstat(full)
        if stat.S_ISLNK(st.st_mode) or (not stat.S_ISDIR(st.st_mode) and not stat.S_ISREG(st.st_mode)):
            return None
        if stat.S_ISDIR(st.st_mode):
            sub = compute_tree_raw(full, False)
            if sub is None or len(sub) == 0:
                return None
            items.append(("40000", name, True, sub))
        elif stat.S_ISREG(st.st_mode):
            if st.st_nlink != 1:
                return None
            with open(full, "rb") as f:
                data = f.read()
            mode = "100755" if (st.st_mode & 0o111) != 0 else "100644"
            items.append((mode, name, False, git_blob_sha1(data)))
    if not items:
        return bytes.fromhex("4b825dc642cb6eb9a060e54bf8d69288fbee4904") if is_root else None
    items.sort(key=lambda it: (it[1] + ("/" if it[2] else "")).encode("utf-8"))
    chunks = []
    body_len = 0
    for mode, name, _is_dir, sha in items:
        prefix = ("%s %s\\x00" % (mode, name)).encode("utf-8")
        chunks.append(prefix)
        chunks.append(sha)
        body_len += len(prefix) + len(sha)
    h = hashlib.sha1()
    h.update(("tree %d\\x00" % body_len).encode("utf-8"))
    for c in chunks:
        h.update(c)
    return h.digest()

def verify_snapshot(cwd, expected):
    try:
        raw = compute_tree_raw(cwd, True)
        if not raw:
            return False
        return isinstance(expected, list) and raw.hex() in expected
    except Exception:
        return False

def is_exec_file(cand):
    try:
        return os.access(cand, os.X_OK) and stat.S_ISREG(os.stat(cand).st_mode)
    except OSError:
        return False

def resolve_exec(cmd, path_env):
    if not cmd:
        return None
    if "/" in cmd:
        return cmd if is_exec_file(cmd) else None
    for d in (path_env or "/usr/bin:/bin").split(os.pathsep):
        if not d:
            continue
        cand = os.path.join(d, cmd)
        if is_exec_file(cand):
            return cand
    return None

if not write_status("R"):
    sys.exit(124)

buf = b""
while True:
    chunk = os.read(3, 4096)
    if not chunk:
        write_status("A")
        sys.exit(125)
    buf += chunk
    if b"\\n" in buf:
        line = buf.split(b"\\n", 1)[0].decode("utf-8", errors="replace")
        break

try:
    payload = json.loads(line)
except Exception:
    write_status("A")
    sys.exit(125)

if not isinstance(payload, dict) or payload.get("go") is not True or not isinstance(payload.get("command"), str):
    write_status("A")
    sys.exit(125)

raw_env = payload.get("env") or {}
child_env = {}
for k, v in raw_env.items():
    if v is None:
        continue
    if k == "NODE_ENV" or k.startswith("CIMEDIC_TEST_"):
        continue
    child_env[str(k)] = str(v)

cmd = payload["command"]
args = [str(a) for a in (payload.get("args") or [])]

# R44c / C1-CON-15 / R10-04 / R11-02: Seatbelt is already applied around the shim by launcher.js.
# Resolve bare argv[0] strictly against launcher-owned trustedPath (NEVER caller env.PATH), chdir, and set FD_CLOEXEC
# STRICTLY BEFORE authoritative pre-exec verify!
resolved = resolve_exec(cmd, payload.get("trustedPath") or "/usr/bin:/bin")
if not resolved:
    write_status("E")
    sys.stderr.write("exec-shim: executable not found: %s\\n" % cmd)
    sys.exit(127)

cwd = payload.get("cwd")
if cwd:
    try:
        os.chdir(cwd)
    except OSError as exc:
        write_status("E")
        sys.stderr.write("exec-shim: chdir failed: %s\\n" % exc)
        sys.exit(127)

# Close gate (FD 3) and status pipe (FD 4) atomically on execve; preserve inherited kernel-flocked probe FD 5!
try:
    os.set_inheritable(3, False)
except OSError:
    pass
os.set_inheritable(STATUS_FD, False)
os.set_inheritable(PROBE_FD, True)

tv = payload.get("trustedVerify")
if isinstance(tv, dict) and isinstance(tv.get("expectedTrees"), list):
    check_dir = "." if cwd else tv.get("cwd")
    if not verify_snapshot(check_dir, tv.get("expectedTrees")):
        write_status("M")
        sys.exit(126)

write_status("X")
try:
    os.execve(resolved, [resolved] + args, child_env)
except OSError as exc:
    write_status("E")
    sys.stderr.write("exec-shim: execve failed: %s\\n" % exc)
    sys.exit(127)
`;

function acquireKernelFlockOnFd(lockFd, lockPath, pythonBinary) {
  const res = spawnSync(pythonBinary || "/usr/bin/python3", ["-c", FLOCK_ACQUIRE_PY, lockPath], {
    stdio: ["ignore", "pipe", "pipe", lockFd],
    encoding: "utf8",
    timeout: 3000,
  });
  if (res.status === 0) return "acquired";
  if (res.status === 2) return "contended";
  if (res.status === 3) return "retry";
  throw new Error(
    `Kernel flock helper failed (status=${String(res.status)}, err=${res.error ? res.error.message : (res.stderr || "").trim()})`,
  );
}

function readLockJsonFromFd(fd) {
  const buf = Buffer.alloc(4096);
  const n = fs.readSync(fd, buf, 0, buf.length, 0);
  if (n <= 0) return null;
  const text = buf.subarray(0, n).toString("utf8").trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function exitWithOverlap(cfg, probeDir) {
  const overlapFile = path.join(probeDir, `OVERLAP-${cfg.taskId}-${process.pid}`);
  fsyncFileAndDir(
    overlapFile,
    JSON.stringify({ task_id: cfg.taskId, pid: process.pid, outbox_id: cfg.outboxId }),
    cfg.dataDir,
  );
  process.exit(99);
}

function acquireProbeLock(cfg, myLauncherStart) {
  if (!cfg.chaosProbe) return null;
  // R5-04 (A1 #5 / A2 C3): Kernel-held flock(LOCK_EX | LOCK_NB) on the canonical lock inode.
  // ZERO .reclaim.d directory, ZERO 5s mtime expiry heuristic; lock lifetime is kernel-bound to the
  // Open File Description inherited continuously across Group A -> execve -> Group B!
  const probeDir = ensureSafeDirWithin(cfg.dataDir, path.join(cfg.dataDir, "probe"), 0o700);
  const lockPath = path.join(probeDir, `${cfg.taskId}.lock`);
  const payload = JSON.stringify({
    pid: process.pid,
    launcher_start: myLauncherStart || "unavailable",
    outbox_id: cfg.outboxId,
    task_id: cfg.taskId,
    created_at: new Date().toISOString(),
  });
  const openFlags = fs.constants.O_RDWR | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW || 0);

  for (let attempt = 0; attempt < 3; attempt += 1) {
    const lockFd = fs.openSync(lockPath, openFlags, 0o600);
    let keepFd = false;
    try {
      const fdSt = fs.fstatSync(lockFd);
      if (!fdSt.isFile() || fdSt.nlink !== 1) {
        throw new Error(`Refusing non-exclusive probe lock (${lockPath})`);
      }

      const flockState = acquireKernelFlockOnFd(lockFd, lockPath, resolvePythonBinary(cfg));
      if (flockState === "contended") {
        // Another live Group A or Group B process holds kernel LOCK_EX on this Open File Description!
        try { fs.closeSync(lockFd); } catch { /* ignore */ }
        exitWithOverlap(cfg, probeDir);
      }
      if (flockState === "retry") {
        // External unlink/replace raced between open() and flock(); re-open canonical path cleanly
        continue;
      }

      // Strictly inside kernel LOCK_EX: defense-in-depth check for synthetic non-flocked live records
      const parsed = readLockJsonFromFd(lockFd);
      if (parsed && parsed.released !== true) {
        const holderPid = Number(parsed.pid);
        const holderPgid = Number(parsed.pgid_B || 0);
        const aAlive = holderPid > 0 && isRecordedProcessSameInstance(holderPid, parsed.launcher_start, cfg.psBinary);
        let bAlive = false;
        if (holderPgid > 0 && isGroupAlive(holderPgid)) {
          if (isPidAlive(holderPgid) && isSubsecondStartToken(parsed.leader_start)) {
            bAlive = isRecordedProcessSameInstance(holderPgid, parsed.leader_start, cfg.psBinary);
          } else {
            bAlive = true;
          }
        }
        if (aAlive || bAlive) {
          try { fs.closeSync(lockFd); } catch { /* ignore */ }
          exitWithOverlap(cfg, probeDir);
        }
      }

      const bytes = Buffer.from(payload, "utf8");
      fs.ftruncateSync(lockFd, 0);
      fs.writeSync(lockFd, bytes, 0, bytes.length, 0);
      fs.fsyncSync(lockFd);

      const postSt = fs.lstatSync(lockPath);
      if (postSt.isSymbolicLink() || !postSt.isFile() || postSt.nlink !== 1 || postSt.ino !== fdSt.ino) {
        continue;
      }
      keepFd = true;
      return { lockPath, lockFd, lockIno: fdSt.ino };
    } finally {
      if (!keepFd) {
        try { fs.closeSync(lockFd); } catch { /* ignore */ }
      }
    }
  }

  exitWithOverlap(cfg, probeDir);
  return null;
}

function updateProbeLockHandover(cfg, lock, targetPgidB, myLauncherStart, leaderStart) {
  if (!lock) return;
  // Verify probe/ ancestor and verify lockPath still refers to our exact kernel-locked inode before updating pgid_B!
  ensureSafeDirWithin(cfg.dataDir, path.dirname(lock.lockPath), 0o700);
  const pathSt = fs.lstatSync(lock.lockPath);
  if (pathSt.isSymbolicLink() || !pathSt.isFile() || pathSt.nlink !== 1 || pathSt.ino !== lock.lockIno) {
    throw new Error(`Probe lock tampered or replaced before handover (${lock.lockPath})`);
  }
  const fdSt = fs.fstatSync(lock.lockFd);
  if (!fdSt.isFile() || fdSt.nlink !== 1 || fdSt.ino !== lock.lockIno) {
    throw new Error(`Probe lock descriptor state mismatch (${lock.lockPath})`);
  }
  const bytes = Buffer.from(
    JSON.stringify({
      pid: process.pid,
      launcher_start: myLauncherStart || "unavailable",
      pgid_B: targetPgidB,
      leader_start: leaderStart || "unavailable",
      outbox_id: cfg.outboxId,
      task_id: cfg.taskId,
    }),
    "utf8",
  );
  fs.ftruncateSync(lock.lockFd, 0);
  fs.writeSync(lock.lockFd, bytes, 0, bytes.length, 0);
  fs.fsyncSync(lock.lockFd);
}

function releaseProbeLock(lock, outboxId) {
  if (!lock) return;
  // Keep canonical lock inode intact (NEVER unlink!) so contending open()+flock() always lock the exact same inode.
  // Mark released while still holding kernel LOCK_EX, fsync, then close lockFd to release kernel flock atomically.
  try {
    const pathSt = fs.lstatSync(lock.lockPath);
    if (!pathSt.isSymbolicLink() && pathSt.isFile() && pathSt.ino === lock.lockIno) {
      const existing = readLockJsonFromFd(lock.lockFd);
      if (existing && existing.outbox_id === outboxId) {
        const marker = Buffer.from(JSON.stringify({ released: true, outbox_id: outboxId }), "utf8");
        fs.ftruncateSync(lock.lockFd, 0);
        fs.writeSync(lock.lockFd, marker, 0, marker.length, 0);
        fs.fsyncSync(lock.lockFd);
      }
    }
  } catch {
    // already gone or tampered
  }
  try {
    fs.closeSync(lock.lockFd);
  } catch {
    // already closed
  }
}

const MAX_DISK_WALK_ENTRIES = 5000;
function measureBoundedDiskMib(rootDir) {
  let entries = 0;
  let totalBytes = 0;
  const stack = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop();
    let list;
    try {
      list = fs.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of list) {
      entries += 1;
      if (entries > MAX_DISK_WALK_ENTRIES) {
        return { exceededEntries: true, entries, mib: totalBytes / (1024 * 1024) };
      }
      const full = path.join(dir, name);
      try {
        const st = fs.lstatSync(full);
        if (st.isDirectory()) {
          stack.push(full);
        } else if (st.isFile()) {
          totalBytes += st.size;
        }
      } catch {
        // ignore racing deletions
      }
    }
  }
  return { exceededEntries: false, entries, mib: totalBytes / (1024 * 1024) };
}

function parsePsCpuSeconds(token) {
  let days = 0;
  let rest = token.trim();
  const dash = rest.indexOf("-");
  if (dash !== -1) {
    days = Number(rest.slice(0, dash)) || 0;
    rest = rest.slice(dash + 1);
  }
  const parts = rest.split(":");
  if (parts.length === 3) {
    return days * 86400 + (Number(parts[0]) || 0) * 3600 + (Number(parts[1]) || 0) * 60 + (Number(parts[2]) || 0);
  }
  if (parts.length === 2) {
    return days * 86400 + (Number(parts[0]) || 0) * 60 + (Number(parts[1]) || 0);
  }
  return Number(rest) || 0;
}

function parsePsGroupOutput(stdout, pgid) {
  let pids = 0;
  let cpuSeconds = 0;
  let rssKb = 0;
  const lines = stdout.split("\n").slice(1);
  for (const line of lines) {
    const parts = line.trim().split(/\s+/);
    if (parts.length < 4) continue;
    if (Number(parts[1]) === pgid) {
      pids += 1;
      cpuSeconds += parsePsCpuSeconds(parts[2]);
      rssKb += Number(parts[3]) || 0;
    }
  }
  return { pids, cpuSeconds, rssMib: rssKb / 1024 };
}

const OPT_IN_PAUSE_POINTS = new Set(["launcher.before_group_b_identity"]);

async function waitPausePoint(cfg, point) {
  if (process.env.NODE_ENV !== "test" || !cfg.testPauseDir) return;
  if (OPT_IN_PAUSE_POINTS.has(point)) {
    if (!Array.isArray(cfg.testPausePoints) || !cfg.testPausePoints.includes(point)) return;
  } else if (Array.isArray(cfg.testPausePoints) && !cfg.testPausePoints.includes(point)) {
    return;
  }
  const reachedPath = path.join(cfg.testPauseDir, `${point}.reached`);
  const releasePath = path.join(cfg.testPauseDir, `${point}.release`);
  fs.mkdirSync(cfg.testPauseDir, { recursive: true });
  fs.writeFileSync(reachedPath, `${process.pid}\n`, "utf8");
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    if (fs.existsSync(releasePath)) return;
    await new Promise((r) => setTimeout(r, 20));
  }
}

function envHasOutboxMarkerInLauncher(envText, outboxId, commandPrefix) {
  const target = `CIMEDIC_OUTBOX_ID=${outboxId}`;
  if (process.platform === "linux" && !(initCfg && typeof initCfg.psBinary === "string" && initCfg.psBinary.length > 0)) {
    return envText.split("\0").includes(target);
  }
  let tail = envText.trim();
  if (commandPrefix && commandPrefix.length > 0) {
    const trimmedCmd = commandPrefix.trim();
    if (!tail.startsWith(trimmedCmd)) {
      return false;
    }
    tail = tail.slice(trimmedCmd.length).trim();
    if (!tail) return false;
  }
  return tail.split(/\s+/).includes(target);
}

const DARWIN_VERIFY_PGID_PY = `
import ctypes, json, os, struct, sys
pgid = int(sys.argv[1])
target_env = ("CIMEDIC_OUTBOX_ID=" + sys.argv[2]).encode("utf-8")
expected_leader_start = sys.argv[3] if len(sys.argv) > 3 else ""
expected_launcher_pid = int(sys.argv[4]) if len(sys.argv) > 4 and sys.argv[4].isdigit() else 0
lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
lib.proc_listpids.argtypes = [ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_int]
lib.proc_listpids.restype = ctypes.c_int
nbytes = lib.proc_listpids(2, pgid, None, 0)
if nbytes < 0:
    print(json.dumps({"state": "unconfirmed", "verifiedPids": []}))
    sys.exit(0)
if nbytes == 0:
    print(json.dumps({"state": "empty", "verifiedPids": []}))
    sys.exit(0)
cap = max(nbytes * 2, 1024)
pbuf = (ctypes.c_int32 * (cap // 4))()
got = lib.proc_listpids(2, pgid, pbuf, cap)
if got < 0:
    print(json.dumps({"state": "unconfirmed", "verifiedPids": []}))
    sys.exit(0)
if got == 0:
    print(json.dumps({"state": "empty", "verifiedPids": []}))
    sys.exit(0)
pids = [int(pbuf[i]) for i in range(got // 4) if int(pbuf[i]) > 0]
if not pids:
    print(json.dumps({"state": "empty", "verifiedPids": []}))
    sys.exit(0)
def pid_bsd_info(pid):
    buf = ctypes.create_string_buffer(136)
    n = lib.proc_pidinfo(pid, 3, ctypes.c_uint64(0), buf, 136)
    if n >= 136:
        pbi_status = struct.unpack_from("<I", buf.raw, 4)[0]
        ppid = struct.unpack_from("<I", buf.raw, 16)[0]
        sec, usec = struct.unpack_from("<QQ", buf.raw, 120)
        tok = f"{sec}.{usec:06d}" if sec > 0 else ""
        return (tok, ppid, pbi_status)
    return ("", 0, 0)
reusable_buf = ctypes.create_string_buffer(65536)
def pid_env_status(pid):
    mib = (ctypes.c_int * 3)(1, 49, pid)
    raw = None
    sz = ctypes.c_size_t(65536)
    ctypes.set_errno(0)
    if lib.sysctl(mib, 3, reusable_buf, ctypes.byref(sz), None, 0) == 0 and sz.value > 4:
        raw = reusable_buf.raw[:sz.value]
    elif ctypes.get_errno() == 12:
        for buf_cap in (262144, 1048576):
            sz = ctypes.c_size_t(buf_cap)
            buf = ctypes.create_string_buffer(buf_cap)
            ctypes.set_errno(0)
            if lib.sysctl(mib, 3, buf, ctypes.byref(sz), None, 0) == 0 and sz.value > 4:
                raw = buf.raw[:sz.value]
                break
            if ctypes.get_errno() != 12:
                break
    if raw is None or len(raw) < 4:
        return "inaccessible"
    argc = struct.unpack_from("<i", raw, 0)[0]
    if argc < 0 or argc > 100000:
        return "inaccessible"
    pos = 4
    nul = raw.find(b"\\x00", pos)
    if nul == -1:
        return "inaccessible"
    pos = nul + 1
    while pos < len(raw) and raw[pos] == 0:
        pos += 1
    for _ in range(argc):
        nul = raw.find(b"\\x00", pos)
        if nul == -1:
            return "inaccessible"
        pos = nul + 1
    env_entries = 0
    while pos < len(raw):
        if raw[pos] == 0:
            pos += 1
            continue
        nul = raw.find(b"\\x00", pos)
        if nul == -1:
            entry = raw[pos:]
            pos = len(raw)
        else:
            entry = raw[pos:nul]
            pos = nul + 1
        if b"=" in entry:
            env_entries += 1
        if entry == target_env:
            return "match"
    return "inaccessible" if env_entries == 0 else "mismatch"
verified = []
has_unverified = False
leader_in_pids = False
bsd_by_pid = {pid: pid_bsd_info(pid) for pid in pids}
if pids and all(bsd_by_pid[pid][2] == 5 for pid in pids):
    # Every member in pgid is already SZOMB awaiting SIGCHLD reap — yield immediately!
    print(json.dumps({"state": "unconfirmed", "verifiedPids": []}))
    sys.exit(0)
exp_parts = expected_leader_start.split(".")
expected_is_microsec = len(exp_parts) == 2 and exp_parts[0].isdigit() and exp_parts[1].isdigit() and len(exp_parts[1]) == 6
for pid in pids:
    leader_ok = True
    if pid == pgid:
        leader_in_pids = True
        actual, _, _ = bsd_by_pid[pid]
        if (not expected_is_microsec) or (not actual) or actual != expected_leader_start:
            leader_ok = False
    env_state = pid_env_status(pid)
    # R12-01 (A1 C2): Strictly require verified CIMEDIC_OUTBOX_ID env marker on EVERY member (NEVER treat
    # an unreadable-env leader as verified on Darwin without custody proof!).
    if leader_ok and env_state == "match":
        verified.append(pid)
    else:
        has_unverified = True
if not leader_in_pids:
    try:
        os.kill(pgid, 0)
        has_unverified = True
    except ProcessLookupError:
        pass
    except OSError:
        has_unverified = True
if not has_unverified:
    state = "owned"
elif verified:
    state = "mixed"
else:
    state = "unconfirmed"
print(json.dumps({"state": state, "verifiedPids": verified}))
`;

function verifyGroupBMemberOwnershipDarwin(cfg, targetPgid, expectedLeaderStart, timeoutMs) {
  try {
    if (Number.isFinite(timeoutMs) && timeoutMs <= 0) {
      return { state: "unconfirmed", verifiedPids: [] };
    }
    const startArg = isSubsecondStartToken(expectedLeaderStart) ? expectedLeaderStart.trim() : "";
    const boundedTimeout = Math.max(10, Math.min(500, Number.isFinite(timeoutMs) ? timeoutMs : 500));
    const res = spawnSync(
      resolvePythonBinary(cfg),
      ["-c", DARWIN_VERIFY_PGID_PY, String(targetPgid), String(cfg.outboxId), startArg, String(process.pid)],
      {
        encoding: "utf8",
        env: { TZ: "UTC", LC_ALL: "C", PATH: "/usr/bin:/bin" },
        timeout: boundedTimeout,
      },
    );
    if (res.status === 0 && typeof res.stdout === "string" && res.stdout.trim()) {
      const parsed = JSON.parse(res.stdout.trim());
      if (parsed && typeof parsed.state === "string" && Array.isArray(parsed.verifiedPids)) {
        return { state: parsed.state, verifiedPids: parsed.verifiedPids };
      }
    }
    if (res.error && res.error.code === "ETIMEDOUT") {
      return { state: "unconfirmed", verifiedPids: [] };
    }
  } catch {
    // fall through to ps fallback / fail-closed
  }
  return null;
}

function verifyGroupBMemberOwnershipLinux(cfg, targetPgid, expectedLeaderStart) {
  const targetMarker = `CIMEDIC_OUTBOX_ID=${cfg.outboxId}`;
  let entries;
  try {
    entries = fs.readdirSync("/proc");
  } catch {
    return { state: "unconfirmed", verifiedPids: [] };
  }
  const verifiedPids = [];
  let hasUnverified = false;
  let leaderInMembers = false;
  let memberCount = 0;

  for (const name of entries) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    if (pid <= 1 || pid === process.pid) continue;
    let rawStat;
    try {
      rawStat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
    } catch {
      if (pid === targetPgid && isPidAlive(pid)) {
        memberCount += 1;
        hasUnverified = true;
      }
      continue;
    }
    const rp = rawStat.lastIndexOf(")");
    if (rp === -1) continue;
    const fields = rawStat.slice(rp + 1).trim().split(/\s+/);
    const pgrp = Number(fields[2]);
    if (pgrp !== targetPgid) continue;
    memberCount += 1;
    if (pid === targetPgid) {
      leaderInMembers = true;
      const ticks = fields[19] || "";
      if (!isSubsecondStartToken(expectedLeaderStart) || ticks !== expectedLeaderStart.trim()) {
        hasUnverified = true;
        continue;
      }
    }
    try {
      const envRaw = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
      if (envRaw.split("\0").includes(targetMarker)) {
        verifiedPids.push(pid);
      } else {
        hasUnverified = true;
      }
    } catch {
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
  if (!leaderInMembers && isPidAlive(targetPgid)) {
    hasUnverified = true;
  }
  if (!hasUnverified) return { state: "owned", verifiedPids };
  if (verifiedPids.length > 0) return { state: "mixed", verifiedPids };
  return { state: "unconfirmed", verifiedPids: [] };
}

function verifyGroupBMemberOwnership(cfg, targetPgid, expectedLeaderStart, opts) {
  const preferKernelOs = opts && opts.preferKernelOs === true;
  const probeTimeoutMs = opts && Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : 400;
  const hasCustomPs = !preferKernelOs && Boolean(cfg && typeof cfg.psBinary === "string" && cfg.psBinary.length > 0);
  if (process.platform === "linux" && !hasCustomPs) {
    return verifyGroupBMemberOwnershipLinux(cfg, targetPgid, expectedLeaderStart);
  }
  // R11-03 (A1 #3 / A2 #6): On macOS, ALWAYS verify via exact microsecond proc_pidinfo + KERN_PROCARGS2;
  // NEVER fall back to 1-second /bin/ps lstart or +/- 1s tolerance!
  if (process.platform === "darwin" && !hasCustomPs) {
    const expectedTrimmed = typeof expectedLeaderStart === "string" ? expectedLeaderStart.trim() : "";
    if (!/^\d+\.\d{6}$/.test(expectedTrimmed)) {
      return { state: "unconfirmed", verifiedPids: [] };
    }
    const darwinRes = verifyGroupBMemberOwnershipDarwin(cfg, targetPgid, expectedTrimmed, probeTimeoutMs);
    return darwinRes ?? { state: "unconfirmed", verifiedPids: [] };
  }

  const psBin = hasCustomPs ? cfg.psBinary : "/bin/ps";
  const psEnv = { TZ: "UTC", LC_ALL: "C", PATH: "/usr/bin:/bin" };
  if (probeTimeoutMs <= 0) {
    return { state: "unconfirmed", verifiedPids: [] };
  }
  const psTimeoutMs = Math.max(10, Math.min(500, probeTimeoutMs));

  let listOut = "";
  try {
    const res = spawnSync(psBin, ["-axww", "-o", "pid,pgid,stat,command"], {
      encoding: "utf8",
      env: psEnv,
      timeout: psTimeoutMs,
    });
    if (res.status !== 0 || typeof res.stdout !== "string") {
      return { state: "unconfirmed", verifiedPids: [] };
    }
    listOut = res.stdout;
  } catch {
    return { state: "unconfirmed", verifiedPids: [] };
  }

  const members = [];
  const lines = listOut.split("\n").slice(1);
  for (const line of lines) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    const pgid = Number(m[2]);
    const procStat = (m[3] || "").trim();
    const command = (m[4] || "").trim();
    if (pgid === targetPgid && Number.isInteger(pid) && pid > 0) {
      members.push({ pid, procStat, command });
    }
  }
  if (members.length === 0) {
    return { state: "empty", verifiedPids: [] };
  }
  if (members.every((m) => m.procStat.startsWith("Z"))) {
    // Every member in pgid is already a zombie awaiting SIGCHLD reap — yield immediately instead of
    // wasting synchronous ps eww calls on dead zombies and starving libuv's SIGCHLD handler!
    return { state: "unconfirmed", verifiedPids: [] };
  }

  const verifiedPids = [];
  let hasUnverified = false;
  let leaderInMembers = false;
  const useLinuxProc = process.platform === "linux" && !hasCustomPs;
  for (const member of members) {
    let owned = false;
    let leaderOk = true;
    if (member.pid === targetPgid) {
      leaderInMembers = true;
      const expectedTrimmed = typeof expectedLeaderStart === "string" ? expectedLeaderStart.trim() : "";
      if (!expectedTrimmed || expectedTrimmed === "unavailable") {
        leaderOk = false;
      } else if (!hasCustomPs && !isSubsecondStartToken(expectedTrimmed)) {
        leaderOk = false;
      } else {
        const actualStart = readOsProcessStartTime(member.pid, hasCustomPs ? cfg.psBinary : undefined, cfg.pythonBinary);
        if (actualStart !== expectedTrimmed) {
          leaderOk = false;
        }
      }
    }
    if (!leaderOk) {
      hasUnverified = true;
      continue;
    }
    if (useLinuxProc) {
      try {
        const envRaw = fs.readFileSync(`/proc/${member.pid}/environ`, "utf8");
        owned = envRaw.split("\0").includes(`CIMEDIC_OUTBOX_ID=${cfg.outboxId}`);
      } catch {
        owned = false;
      }
    } else {
      try {
        const envRes = spawnSync(psBin, ["eww", "-p", String(member.pid), "-o", "command="], {
          encoding: "utf8",
          env: psEnv,
          timeout: psTimeoutMs,
        });
        if (envRes.status === 0 && typeof envRes.stdout === "string") {
          owned = envHasOutboxMarkerInLauncher(envRes.stdout, cfg.outboxId, member.command);
          if (!owned) {
            // Handle macOS setproctitle (--title) changing argv between ps -axwwo and ps eww during child boot
            const freshCmd = spawnSync(psBin, ["-ww", "-p", String(member.pid), "-o", "command="], {
              encoding: "utf8",
              env: psEnv,
              timeout: psTimeoutMs,
            });
            if (freshCmd.status === 0 && typeof freshCmd.stdout === "string" && freshCmd.stdout.trim().length > 0) {
              owned = envHasOutboxMarkerInLauncher(envRes.stdout, cfg.outboxId, freshCmd.stdout.trim());
            }
          }
        }
      } catch {
        owned = false;
      }
    }
    if (owned) {
      verifiedPids.push(member.pid);
    } else {
      hasUnverified = true;
    }
  }

  if (!leaderInMembers && isPidAlive(targetPgid)) {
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

async function confirmGroupEmpty(cfg, targetPgid, opts) {
  // Fast path: kernel ESRCH confirms the group is already gone with zero ps overhead.
  if (!isGroupAlive(targetPgid)) return true;

  // R4-2 / R5-01 / R7-02 / R13-02 (A1 #1, #2; A2 C1, C2, #5):
  // 1. ONLY kernel ESRCH (!isGroupAlive(targetPgid)) confirms group empty!
  // 2. Drive ALL budgets strictly from host monotonicMs() (never wall clock) and respect shared deadlineMonoMs
  //    with zero fixed probe timeout floors!
  const budgetMs = Math.max(50, Number((opts && opts.budgetMs) ?? 1500));
  const preferKernelOs = !(opts && opts.preferKernelOs === false);
  const deadline =
    opts && typeof opts.deadlineMonoMs === "number" && Number.isFinite(opts.deadlineMonoMs)
      ? opts.deadlineMonoMs
      : monotonicMs() + budgetMs;
  while (monotonicMs() < deadline) {
    if (!isGroupAlive(targetPgid)) return true;
    const rem = deadline - monotonicMs();
    if (rem <= 0) break;
    const probeTimeoutMs = Math.min(400, rem);
    const ownership = verifyGroupBMemberOwnership(cfg, targetPgid, kernelLeaderStartTime, {
      preferKernelOs,
      timeoutMs: probeTimeoutMs,
    });
    let sentKill = false;
    if (ownership.state === "owned") {
      let signaled = false;
      let sigMono = 0;
      let sigWall = "";
      try {
        process.kill(-targetPgid, "SIGKILL");
        signaled = true;
        sentKill = true;
        sigMono = monotonicMs();
        sigWall = new Date().toISOString();
      } catch {
        // already gone
      }
      if (signaled) {
        nodeSentSigkill = true;
        safeAppendLifecycleAsync(cfg, {
          kind: "signal",
          role: cfg.role,
          goal_id: cfg.goalId,
          task_id: cfg.taskId,
          outbox_id: cfg.outboxId,
          pgid: targetPgid,
          signal: "SIGKILL",
          source: "supervisor",
          monotonic_ms: sigMono,
          wall_ts: sigWall,
        });
      }
    } else if (ownership.state === "mixed") {
      let signaled = false;
      let sigMono = 0;
      let sigWall = "";
      for (const pid of ownership.verifiedPids) {
        try {
          process.kill(pid, "SIGKILL");
          if (!signaled) {
            sigMono = monotonicMs();
            sigWall = new Date().toISOString();
          }
          signaled = true;
          sentKill = true;
        } catch {
          // already gone
        }
      }
      if (signaled) {
        nodeSentSigkill = true;
        safeAppendLifecycleAsync(cfg, {
          kind: "signal",
          role: cfg.role,
          goal_id: cfg.goalId,
          task_id: cfg.taskId,
          outbox_id: cfg.outboxId,
          pgid: targetPgid,
          signal: "SIGKILL",
          source: "supervisor",
          monotonic_ms: sigMono,
          wall_ts: sigWall,
        });
      }
    }
    if (!isGroupAlive(targetPgid)) return true;
    if (sentKill) {
      // Allow kernel teardown + SIGCHLD reaping to settle cleanly after SIGKILL before another ps scan
      const settleUntil = Math.min(deadline, monotonicMs() + 120);
      while (monotonicMs() < settleUntil) {
        if (!isGroupAlive(targetPgid)) return true;
        const w = Math.min(15, settleUntil - monotonicMs());
        if (w <= 0) break;
        await new Promise((r) => setTimeout(r, w));
      }
      if (!isGroupAlive(targetPgid)) return true;
    } else {
      const w = Math.min(30, deadline - monotonicMs());
      if (w <= 0) break;
      await new Promise((r) => setTimeout(r, w));
    }
  }
  return !isGroupAlive(targetPgid);
}

// R8-03 (Auditor 2 C4): Independent kernel CPU measurement for Group B so CPU limit exhaustion
// is reliably enforced and attributed even when SIGXCPU is ignored or periodic ps reports 0 CPU.
const DARWIN_GROUP_CPU_PY = `
import ctypes, struct, sys
pgid = int(sys.argv[1])
lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
class TimebaseInfo(ctypes.Structure):
    _fields_ = [("numer", ctypes.c_uint32), ("denom", ctypes.c_uint32)]
tb = TimebaseInfo()
if lib.mach_timebase_info(ctypes.byref(tb)) != 0 or tb.denom == 0:
    sys.exit(1)
lib.proc_listpids.argtypes = [ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_int]
lib.proc_listpids.restype = ctypes.c_int
nbytes = lib.proc_listpids(2, pgid, None, 0)
if nbytes <= 0:
    print("0.0")
    sys.exit(0)
cap = max(nbytes * 2, 1024)
pbuf = (ctypes.c_int32 * (cap // 4))()
got = lib.proc_listpids(2, pgid, pbuf, cap)
if got <= 0:
    print("0.0")
    sys.exit(0)
pids = [int(pbuf[i]) for i in range(got // 4) if int(pbuf[i]) > 0]
total_ticks = 0
for pid in pids:
    buf = ctypes.create_string_buffer(96)
    n = lib.proc_pidinfo(pid, 4, ctypes.c_uint64(0), buf, 96)
    if n >= 32:
        u_ticks, s_ticks = struct.unpack_from("<QQ", buf.raw, 16)
        total_ticks += (u_ticks + s_ticks)
total_sec = (total_ticks * tb.numer / tb.denom) / 1e9
print(f"{total_sec:.6f}")
`;

function readLinuxSelfChildrenCpuTicks() {
  try {
    const raw = fs.readFileSync("/proc/self/stat", "utf8");
    const closeIdx = raw.lastIndexOf(")");
    if (closeIdx === -1) return null;
    const fields = raw.slice(closeIdx + 2).trim().split(/\s+/);
    const cutime = Number(fields[13]);
    const cstime = Number(fields[14]);
    if (!Number.isFinite(cutime) || !Number.isFinite(cstime)) return null;
    return cutime + cstime;
  } catch {
    return null;
  }
}

function readLinuxGroupCpuSeconds(targetPgid) {
  try {
    const entries = fs.readdirSync("/proc");
    let totalTicks = 0;
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      try {
        const raw = fs.readFileSync(`/proc/${name}/stat`, "utf8");
        const closeIdx = raw.lastIndexOf(")");
        if (closeIdx === -1) continue;
        const fields = raw.slice(closeIdx + 2).trim().split(/\s+/);
        if (Number(fields[2]) !== targetPgid) continue;
        const utime = Number(fields[11]);
        const stime = Number(fields[12]);
        if (Number.isFinite(utime) && Number.isFinite(stime)) {
          totalTicks += utime + stime;
        }
      } catch {
        // process exited mid-scan
      }
    }
    return totalTicks / 100;
  } catch {
    return null;
  }
}

// Main launcher state machine
let initCfg = null;
let myLauncherStartTime = "unavailable";
let leaderStartTime = "unavailable";
let kernelLeaderStartTime = "unavailable";
let probeLock = null;
let childProc = null;
let pgidB = null;
let released = false;
let goEmitted = false;
let finishing = false;
let stopTimer = null;
let stopDeadlineMs = null;
let activeStopDeadlineMono = null;
let sigkillWatchdog = null;
let sigkillWatchdogDeadlineMs = null;
let nodeSentSigkill = false;
let lastSigtermMonotonicMs = 0;
let groupBReapPromise = null;
let forceStopRetryTimer = null;
let wallclockTimer = null;
let l0PollTimer = null;
let psInFlight = false;
let psChild = null;
let kernelCpuInFlight = false;
let kernelCpuChild = null;
let maxObservedKernelCpuSec = 0;
let linuxBaselineChildrenCpuTicks = null;
let l0SampleErrors = 0;
let wallclockTimedOut = false;
let l0Exceeded = undefined;
let execFailed = false;
let refusedReason = undefined;
let statusPipeDone = Promise.resolve();
let releaseAckDispatched = Promise.resolve();
let totalLines = 0;
let totalBytes = 0;
let outputLimitTriggered = false;
let lifecycleFlushIncomplete = false;

function lifecycleIoDelayMs() {
  const raw = process.env.CIMEDIC_TEST_LIFECYCLE_IO_DELAY_MS;
  if (raw === undefined || raw === "") return 0;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

// R21-01 (A1 Imp #1) + R22-02: off-thread lifecycle log writer. enqueue() does zero I/O on the reclaim loop;
// flush() is the post-reap durable barrier (see lifecycle-io.mjs for why the pinned open stays on this thread).
const lifecycleIo = createLifecycleIoWriter({
  workerScript: LIFECYCLE_IO_WORKER_SCRIPT,
  delayMs: lifecycleIoDelayMs,
});

function testSigtermBarrierEnabled() {
  return process.env.CIMEDIC_TEST_SIGTERM_BARRIER === "1";
}

function maybeWriteTestSigtermBarrier(cfg, signaled) {
  if (!testSigtermBarrierEnabled() || !signaled || !cfg || typeof cfg.metaDir !== "string") return;
  try {
    const safeMeta = ensureSafeDirWithin(cfg.dataDir, cfg.metaDir, 0o700);
    atomicPinnedWriteFile(
      cfg.dataDir,
      path.join(safeMeta, "sigterm-delivered.barrier"),
      `${String(monotonicMs())}\n`,
      0o600,
    );
  } catch {
    // Test-only barrier must never affect production stop signal delivery
  }
}

let custodyHmacKey = "";
let custodyArmed = false;
let custodyReady = false;
let custodyDrainedReceived = false;
let custodyWatcher = null;
let custodyWatcherPid = null;
let custodyTrackErr = false;
let custodyDrainedResolve = null;
let linuxCustodyPollTimer = null;
let linuxCustodySeq = 0;
let linuxCustodyCount = 0;
let linuxCustodyDrained = false;
const trackedDescendants = new Map(); // `${pid}:${start_time}` -> { pid, pgid, start_time }

function signCustodyHmac(keyHex, payload) {
  return createHmac("sha256", Buffer.from(keyHex, "hex")).update(payload).digest("hex");
}

function verifyCustodyHmac(keyHex, payload, actualHex) {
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

function recordTrackedDescendantRow(row, opts) {
  if (!row || typeof row !== "object") return;
  if (row.kind === "track_err") {
    custodyTrackErr = true;
    return;
  }
  if (row.kind !== "spawn") return;
  if (
    typeof row.pid === "number" &&
    Number.isInteger(row.pid) &&
    row.pid > 1 &&
    row.pid !== process.pid &&
    row.pid !== custodyWatcherPid &&
    typeof row.start_time === "string" &&
    isSubsecondStartToken(row.start_time)
  ) {
    const st = row.start_time.trim();
    if (!opts || opts.preVerified !== true) {
      const expectedRoot = pgidB || (typeof row.root_pid === "number" ? row.root_pid : 0);
      if (
        !initCfg ||
        !custodyHmacKey ||
        typeof row.root_pid !== "number" ||
        row.root_pid !== expectedRoot ||
        !verifyCustodyHmac(custodyHmacKey, `${initCfg.outboxId}:${row.pid}:${st}:${row.root_pid}`, row.hmac)
      ) {
        custodyTrackErr = true;
        return;
      }
    }
    const key = `${row.pid}:${st}`;
    trackedDescendants.set(key, {
      pid: row.pid,
      pgid: typeof row.pgid === "number" && Number.isInteger(row.pgid) && row.pgid > 1 ? row.pgid : row.pid,
      start_time: st,
    });
  }
}

function readDescendantsLedgerFromDisk(cfg, keyHex, expectedRootPid, opts) {
  const requireLedger = Boolean(opts && opts.requireLedger);
  const requireDrained = Boolean(opts && opts.requireDrained);
  if (!cfg || !cfg.metaDir || !cfg.dataDir) {
    return { entries: [], trackErr: false, corrupt: requireLedger, missing: requireLedger, drained: false };
  }
  const filePath = path.join(cfg.metaDir, "descendants.jsonl");
  let raw;
  try {
    raw = readPinnedRegularFile(cfg.dataDir, filePath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      return { entries: [], trackErr: false, corrupt: requireLedger, missing: true, drained: false };
    }
    return { entries: [], trackErr: false, corrupt: true, missing: false, drained: false };
  }
  if (!keyHex || !/^[0-9a-f]{64}$/i.test(keyHex)) {
    let sawTrackErr = false;
    for (const line of raw.split("\n")) {
      try {
        const obj = JSON.parse(line.trim());
        if (obj && obj.kind === "track_err") sawTrackErr = true;
      } catch {
        // ignore
      }
    }
    return { entries: [], trackErr: sawTrackErr, corrupt: true, missing: false, drained: false, unauthenticated: true };
  }

  const outboxId = String(cfg.outboxId || "");
  const entries = [];
  let trackErr = false;
  let corrupt = false;
  let sawValidInit = false;
  let sawValidDrained = false;
  let ledgerRootPid = expectedRootPid || 0;
  let lastSeq = 0;
  let spawnCount = 0;
  let drainedCount = -1;
  let drainedSeq = -1;

  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    let obj;
    try {
      obj = JSON.parse(t);
    } catch {
      corrupt = true;
      continue;
    }
    if (!obj || typeof obj !== "object") {
      corrupt = true;
      continue;
    }
    if (obj.kind === "track_err") {
      trackErr = true;
      continue;
    }
    if (obj.kind === "init") {
      const rp = typeof obj.root_pid === "number" && Number.isInteger(obj.root_pid) && obj.root_pid > 1 ? obj.root_pid : 0;
      const ls = typeof obj.leader_start === "string" ? obj.leader_start.trim() : "";
      const rootOk = expectedRootPid ? rp === expectedRootPid : rp > 1;
      if (
        rootOk &&
        ls.length > 0 &&
        verifyCustodyHmac(keyHex, `${outboxId}:init:${rp}:${ls}`, obj.hmac)
      ) {
        sawValidInit = true;
        ledgerRootPid = rp;
      } else {
        corrupt = true;
      }
      continue;
    }
    if (obj.kind === "spawn") {
      const rp = typeof obj.root_pid === "number" && Number.isInteger(obj.root_pid) && obj.root_pid > 1 ? obj.root_pid : 0;
      const seq = typeof obj.seq === "number" && Number.isInteger(obj.seq) ? obj.seq : -1;
      const pid = typeof obj.pid === "number" && Number.isInteger(obj.pid) ? obj.pid : -1;
      const st = typeof obj.start_time === "string" ? obj.start_time.trim() : "";
      const rootOk = expectedRootPid ? rp === expectedRootPid : ledgerRootPid ? rp === ledgerRootPid : rp > 1;
      if (
        rootOk &&
        seq > lastSeq &&
        pid > 1 &&
        isSubsecondStartToken(st) &&
        verifyCustodyHmac(keyHex, `${outboxId}:${pid}:${st}:${rp}`, obj.hmac)
      ) {
        lastSeq = seq;
        spawnCount += 1;
        entries.push({
          pid,
          pgid: typeof obj.pgid === "number" && Number.isInteger(obj.pgid) && obj.pgid > 1 ? obj.pgid : pid,
          start_time: st,
        });
      } else {
        // Forged / tampered / out-of-order row: NEVER add to entries, ALWAYS fail closed!
        corrupt = true;
      }
      continue;
    }
    if (obj.kind === "drained" || obj.type === "drained") {
      const rp = typeof obj.root_pid === "number" && Number.isInteger(obj.root_pid) && obj.root_pid > 1 ? obj.root_pid : 0;
      const cnt = typeof obj.count === "number" && Number.isInteger(obj.count) && obj.count >= 0 ? obj.count : -1;
      const seq = typeof obj.seq === "number" && Number.isInteger(obj.seq) && obj.seq >= 0 ? obj.seq : -1;
      const rootOk = expectedRootPid ? rp === expectedRootPid : ledgerRootPid ? rp === ledgerRootPid : rp > 1;
      if (
        rootOk &&
        cnt >= 0 &&
        seq >= 0 &&
        cnt === spawnCount &&
        seq === lastSeq &&
        verifyCustodyHmac(keyHex, `${outboxId}:drained:${cnt}:${seq}:${rp}`, obj.hmac)
      ) {
        sawValidDrained = true;
        drainedCount = cnt;
        drainedSeq = seq;
      } else {
        corrupt = true;
      }
      continue;
    }
    corrupt = true;
  }

  if (!sawValidInit) {
    corrupt = true;
  }
  if (sawValidDrained && (drainedCount !== spawnCount || drainedSeq !== lastSeq)) {
    corrupt = true;
    sawValidDrained = false;
  }
  if (requireDrained && !sawValidDrained) {
    corrupt = true;
  }
  return { entries, trackErr, corrupt, missing: false, drained: sawValidDrained };
}

function scanLinuxDescendants(rootPid) {
  if (process.platform !== "linux" || !rootPid) {
    return { ok: true, trackErr: false, entries: [] };
  }
  const seeds = [];
  if (isSubsecondStartToken(kernelLeaderStartTime)) {
    seeds.push({ pid: rootPid, start_time: kernelLeaderStartTime });
  }
  if (isSubsecondStartToken(myLauncherStartTime)) {
    seeds.push({ pid: process.pid, start_time: myLauncherStartTime });
  }
  for (const rec of trackedDescendants.values()) {
    if (rec && Number.isInteger(rec.pid) && isSubsecondStartToken(rec.start_time)) {
      seeds.push({ pid: rec.pid, start_time: rec.start_time });
    }
  }
  const excludePids = new Set([rootPid, process.pid]);
  if (custodyWatcherPid) excludePids.add(custodyWatcherPid);
  if (sigkillWatchdog && sigkillWatchdog.pid) excludePids.add(sigkillWatchdog.pid);
  return scanLinuxDescendantsFromProcRoot("/proc", seeds, { excludePids });
}

function appendLinuxCustodyRow(cfg, row, opts) {
  const safeMetaDir = ensureSafeDirWithin(cfg.dataDir, cfg.metaDir, 0o700);
  const descPath = path.join(safeMetaDir, "descendants.jsonl");
  const line = `${JSON.stringify(row)}\n`;
  if (opts && opts.createMissing === false) {
    const fd = openPinnedAppendFile(cfg.dataDir, descPath, 0o600, { createMissing: false });
    try {
      fs.writeSync(fd, line, null, "utf8");
      fs.fsyncSync(fd);
    } finally {
      try { fs.closeSync(fd); } catch { /* ignore */ }
    }
    return;
  }
  safeAppendPinnedFile(cfg.dataDir, descPath, line, { mode: 0o600, fsync: Boolean(!opts || opts.fsync !== false) });
}

function recordLinuxCustodyTrackErr(cfg, rootPid, reason) {
  if (custodyTrackErr) return;
  custodyTrackErr = true;
  if (!cfg || !custodyHmacKey || !rootPid) return;
  try {
    appendLinuxCustodyRow(
      cfg,
      {
        kind: "track_err",
        reason,
        root_pid: rootPid,
        hmac: signCustodyHmac(custodyHmacKey, `${cfg.outboxId}:track_err:${reason}:${rootPid}`),
      },
      { createMissing: false, fsync: true },
    );
  } catch {
    // custodyTrackErr already set -> drained will never be sealed
  }
}

function pollLinuxCustodyDescendants(cfg, rootPid) {
  if (process.platform !== "linux" || !cfg || !rootPid || !custodyHmacKey || linuxCustodyDrained) return;
  const scan = scanLinuxDescendants(rootPid);
  if (!scan.ok || scan.trackErr) {
    recordLinuxCustodyTrackErr(cfg, rootPid, "proc_scan_error");
    return;
  }
  for (const row of scan.entries) {
    const key = `${row.pid}:${row.start_time}`;
    if (trackedDescendants.has(key)) continue;
    linuxCustodySeq += 1;
    linuxCustodyCount += 1;
    const signedRow = {
      kind: "spawn",
      seq: linuxCustodySeq,
      pid: row.pid,
      pgid: row.pgid,
      start_time: row.start_time,
      root_pid: rootPid,
      hmac: signCustodyHmac(custodyHmacKey, `${cfg.outboxId}:${row.pid}:${row.start_time}:${rootPid}`),
    };
    try {
      appendLinuxCustodyRow(cfg, signedRow, { createMissing: false, fsync: true });
      recordTrackedDescendantRow(signedRow, { preVerified: true });
    } catch {
      recordLinuxCustodyTrackErr(cfg, rootPid, "ledger_append_error");
    }
  }
}

function killCustodyWatcherProcess(watcher) {
  if (!watcher) return;
  const pid = watcher.pid;
  if (Number.isInteger(pid) && pid > 1) {
    try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
    try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
  }
  try { watcher.kill("SIGKILL"); } catch { /* ignore */ }
}

function startLinuxCustodyWatcher(cfg, rootPid, leaderStart) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      resolve(ok);
    };
    let realRoot;
    let descPath;
    try {
      const safeMetaDir = ensureSafeDirWithin(cfg.dataDir, cfg.metaDir, 0o700);
      realRoot = fs.realpathSync(path.resolve(cfg.dataDir));
      descPath = path.join(safeMetaDir, "descendants.jsonl");
    } catch {
      custodyTrackErr = true;
      finish(false);
      return;
    }
    let watcher;
    try {
      // R16-01 (A1 C1, A2 C5): Spawn Linux /proc custody watcher in its OWN independent PGID (detached: true)
      // so Group A SIGKILL (-launcher_pid) NEVER terminates tracking or prevents `drained` from sealing!
      watcher = spawn(
        process.execPath,
        [
          LINUX_CUSTODY_WATCHER_SCRIPT,
          String(rootPid),
          String(leaderStart),
          realRoot,
          descPath,
          String(cfg.outboxId || ""),
          String(process.pid),
          "/proc",
        ],
        {
          stdio: ["pipe", "pipe", "pipe"],
          env: { TZ: "UTC", LC_ALL: "C", PATH: "/usr/bin:/bin" },
          detached: true,
        },
      );
    } catch {
      custodyTrackErr = true;
      finish(false);
      return;
    }
    if (watcher.stdin) {
      watcher.stdin.on("error", () => { /* ignore EPIPE */ });
      try {
        watcher.stdin.write(`KEY ${custodyHmacKey}\n`);
      } catch {
        // exit handler will settle failure
      }
    }
    custodyWatcher = watcher;
    custodyWatcherPid = watcher.pid ?? null;
    let outBuf = "";
    const readyTimer = setTimeout(() => {
      killCustodyWatcherProcess(watcher);
      if (custodyWatcher === watcher) {
        custodyWatcher = null;
        custodyWatcherPid = null;
      }
      custodyTrackErr = true;
      finish(false);
    }, 4500);
    watcher.stdout.setEncoding("utf8");
    watcher.stdout.on("data", (chunk) => {
      outBuf += chunk;
      while (true) {
        const nl = outBuf.indexOf("\n");
        if (nl === -1) break;
        const line = outBuf.slice(0, nl).trim();
        outBuf = outBuf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.type === "ready") {
          clearTimeout(readyTimer);
          custodyReady = true;
          finish(true);
        } else if (msg.type === "drained") {
          custodyDrainedReceived = true;
          linuxCustodyDrained = true;
          const cb = custodyDrainedResolve;
          custodyDrainedResolve = null;
          cb?.("drained");
        } else if (msg.type === "undrained") {
          const cb = custodyDrainedResolve;
          custodyDrainedResolve = null;
          cb?.("undrained");
        } else {
          recordTrackedDescendantRow(msg);
        }
      }
    });
    watcher.on("error", () => {
      clearTimeout(readyTimer);
      if (custodyReady && !custodyDrainedReceived) {
        custodyTrackErr = true;
      }
      if (custodyWatcher === watcher) {
        custodyWatcher = null;
        custodyWatcherPid = null;
      }
      const cb = custodyDrainedResolve;
      custodyDrainedResolve = null;
      cb?.();
      finish(false);
    });
    watcher.once("exit", () => {
      clearTimeout(readyTimer);
      if (custodyReady && !custodyDrainedReceived) {
        custodyTrackErr = true;
      }
      if (custodyWatcher === watcher) {
        custodyWatcher = null;
        custodyWatcherPid = null;
      }
      const cb = custodyDrainedResolve;
      custodyDrainedResolve = null;
      cb?.();
      finish(false);
    });
  });
}

async function startLinuxCustodyTracking(cfg, rootPid, leaderStart) {
  if (await startLinuxCustodyWatcher(cfg, rootPid, leaderStart)) {
    return true;
  }
  return false;
}

function stopLinuxCustodyWithoutSeal() {
  if (linuxCustodyPollTimer) {
    clearInterval(linuxCustodyPollTimer);
    linuxCustodyPollTimer = null;
  }
  abortCustodyWatcherWithoutSeal();
}

function hasAliveLinuxTrackedDescendant() {
  if (pgidB && isGroupAlive(pgidB)) return true;
  const excludePids = new Set([process.pid]);
  if (custodyWatcherPid) excludePids.add(custodyWatcherPid);
  if (sigkillWatchdog && sigkillWatchdog.pid) excludePids.add(sigkillWatchdog.pid);
  return hasAliveLinuxTrackedDescendantFromProcRoot("/proc", Array.from(trackedDescendants.values()), {
    excludePids,
    isPidAliveKernel: isPidAlive,
  });
}

async function stopAndSealLinuxCustody(cfg, rootPid, maxWaitMs = 450) {
  if (process.platform !== "linux" || !cfg || !rootPid) return false;
  if (linuxCustodyDrained || custodyDrainedReceived) return true;
  if (custodyTrackErr || hasAliveLinuxTrackedDescendant()) {
    stopLinuxCustodyWithoutSeal();
    return false;
  }
  if (custodyWatcher && custodyWatcher.exitCode === null) {
    const outcome = await drainAndStopCustodyWatcher(maxWaitMs, { keepAliveOnUndrained: false });
    return outcome === "drained" && !custodyTrackErr;
  }
  if (linuxCustodyPollTimer) {
    clearInterval(linuxCustodyPollTimer);
    linuxCustodyPollTimer = null;
  } else {
    // Tracking gap: watcher/poller stopped prematurely before sealing drained -> fail closed!
    custodyTrackErr = true;
    return false;
  }
  pollLinuxCustodyDescendants(cfg, rootPid);
  if (custodyTrackErr || hasAliveLinuxTrackedDescendant()) {
    return false;
  }
  try {
    appendLinuxCustodyRow(
      cfg,
      {
        type: "drained",
        kind: "drained",
        count: linuxCustodyCount,
        seq: linuxCustodySeq,
        root_pid: rootPid,
        hmac: signCustodyHmac(
          custodyHmacKey,
          `${cfg.outboxId}:drained:${linuxCustodyCount}:${linuxCustodySeq}:${rootPid}`,
        ),
      },
      { createMissing: false, fsync: true },
    );
    linuxCustodyDrained = true;
    return true;
  } catch {
    custodyTrackErr = true;
    return false;
  }
}

function startDarwinCustodyWatcher(cfg, targetChildPid) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    let realRoot;
    let relDescPath;
    try {
      const safeMetaDir = ensureSafeDirWithin(cfg.dataDir, cfg.metaDir, 0o700);
      realRoot = fs.realpathSync(path.resolve(cfg.dataDir));
      const descPath = path.join(safeMetaDir, "descendants.jsonl");
      relDescPath = path.relative(realRoot, descPath).split(path.sep).join("/");
      if (!relDescPath || relDescPath.startsWith("..") || path.isAbsolute(relDescPath)) {
        finish({ ok: false, leaderStart: "unavailable" });
        return;
      }
    } catch {
      finish({ ok: false, leaderStart: "unavailable" });
      return;
    }
    const pyBin = resolvePythonBinary(cfg);
    let watcher;
    try {
      watcher = spawn(
        pyBin,
        [
          "-c",
          DARWIN_CUSTODY_WATCHER_PY,
          String(targetChildPid),
          realRoot,
          relDescPath,
          String(cfg.outboxId || ""),
        ],
        {
          stdio: ["pipe", "pipe", "pipe"],
          env: { TZ: "UTC", LC_ALL: "C", PATH: "/usr/bin:/bin" },
          // R16-01 (A1 C1, A2 C5): Spawn custody watcher in its OWN independent PGID (detached: true)
          // so Group A SIGKILL (-launcher_pid) NEVER terminates tracking or prevents `drained` from sealing!
          detached: true,
        },
      );
    } catch {
      finish({ ok: false, leaderStart: "unavailable" });
      return;
    }
    if (watcher.stdin) {
      watcher.stdin.on("error", () => { /* ignore EPIPE */ });
      try {
        watcher.stdin.write(`KEY ${custodyHmacKey}\n`);
      } catch {
        // exit handler will settle failure
      }
    }
    let errBuf = "";
    if (watcher.stderr) {
      watcher.stderr.setEncoding("utf8");
      watcher.stderr.on("data", (d) => {
        if (errBuf.length < 2048) errBuf += d;
      });
    }
    custodyWatcher = watcher;
    custodyWatcherPid = watcher.pid ?? null;
    let outBuf = "";
    const readyTimer = setTimeout(() => {
      killCustodyWatcherProcess(watcher);
      if (custodyWatcher === watcher) {
        custodyWatcher = null;
        custodyWatcherPid = null;
      }
      finish({ ok: false, leaderStart: "unavailable" });
    }, 4500);
    watcher.stdout.setEncoding("utf8");
    watcher.stdout.on("data", (chunk) => {
      outBuf += chunk;
      while (true) {
        const nl = outBuf.indexOf("\n");
        if (nl === -1) break;
        const line = outBuf.slice(0, nl).trim();
        outBuf = outBuf.slice(nl + 1);
        if (!line) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.type === "ready" && typeof msg.leader_start === "string") {
          clearTimeout(readyTimer);
          const ok = isSubsecondStartToken(msg.leader_start);
          if (ok) {
            custodyReady = true;
          }
          finish({ ok, leaderStart: msg.leader_start.trim() });
        } else if (msg.type === "drained") {
          custodyDrainedReceived = true;
          const cb = custodyDrainedResolve;
          custodyDrainedResolve = null;
          cb?.("drained");
        } else if (msg.type === "undrained") {
          const cb = custodyDrainedResolve;
          custodyDrainedResolve = null;
          cb?.("undrained");
        } else {
          recordTrackedDescendantRow(msg);
        }
      }
    });
    watcher.on("error", () => {
      clearTimeout(readyTimer);
      if (custodyReady && !custodyDrainedReceived) {
        custodyTrackErr = true;
      }
      if (custodyWatcher === watcher) {
        custodyWatcher = null;
        custodyWatcherPid = null;
      }
      const cb = custodyDrainedResolve;
      custodyDrainedResolve = null;
      cb?.();
      finish({ ok: false, leaderStart: "unavailable" });
    });
    watcher.once("exit", (code, sig) => {
      clearTimeout(readyTimer);
      if (custodyReady && !custodyDrainedReceived) {
        custodyTrackErr = true;
      }
      if (custodyWatcher === watcher) {
        custodyWatcher = null;
        custodyWatcherPid = null;
      }
      const cb = custodyDrainedResolve;
      custodyDrainedResolve = null;
      cb?.();
      finish({ ok: false, leaderStart: "unavailable", error: `exit=${code} sig=${sig} stderr=${errBuf.trim()}` });
    });
  });
}

function abortCustodyWatcherWithoutSeal() {
  const watcher = custodyWatcher;
  custodyDrainedResolve = null;
  if (watcher) {
    if (watcher.exitCode === null) {
      killCustodyWatcherProcess(watcher);
    }
    if (custodyWatcher === watcher) {
      custodyWatcher = null;
      custodyWatcherPid = null;
    }
  }
}

async function drainAndStopCustodyWatcher(maxWaitMs = 150, opts) {
  const keepAliveOnUndrained = Boolean(opts && opts.keepAliveOnUndrained === true);
  if (custodyDrainedReceived) return "drained";
  const watcher = custodyWatcher;
  if (!watcher || watcher.exitCode !== null) {
    if (custodyReady && !custodyDrainedReceived) {
      custodyTrackErr = true;
    }
    return "failed";
  }
  let outcome = "failed";
  try {
    const reply = new Promise((resolve) => {
      custodyDrainedResolve = resolve;
    });
    if (watcher.stdin && !watcher.stdin.destroyed && watcher.stdin.writable) {
      watcher.stdin.write("DRAIN\n");
      if (!keepAliveOnUndrained) {
        watcher.stdin.end();
      }
    } else {
      custodyDrainedResolve = null;
      return "failed";
    }
    outcome = await Promise.race([
      reply,
      new Promise((r) => watcher.once("exit", () => r("exited"))),
      new Promise((r) => setTimeout(() => r("timeout"), Math.max(15, maxWaitMs))),
    ]);
  } catch {
    custodyTrackErr = true;
  } finally {
    custodyDrainedResolve = null;
    if (keepAliveOnUndrained && outcome === "undrained" && !custodyDrainedReceived && watcher.exitCode === null) {
      // Watcher detected newly live descendants during drain flush and stayed alive keeping kqueue active!
    } else {
      if (custodyReady && !custodyDrainedReceived) {
        custodyTrackErr = true;
      }
      if (watcher.exitCode === null) {
        killCustodyWatcherProcess(watcher);
      }
      if (custodyWatcher === watcher) {
        custodyWatcher = null;
        custodyWatcherPid = null;
      }
    }
  }
  if (custodyDrainedReceived || outcome === "drained") return "drained";
  if (keepAliveOnUndrained && outcome === "undrained" && watcher.exitCode === null) return "undrained";
  return "failed";
}

const DARWIN_BATCH_PROC_START_AND_PGID_PY = `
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
        status = struct.unpack_from("<I", buf.raw, 4)[0]
        pgid = struct.unpack_from("<I", buf.raw, 100)[0]
        sec, usec = struct.unpack_from("<QQ", buf.raw, 120)
        if sec > 0:
            out[str(pid)] = {"startTime": f"{sec}.{usec:06d}", "pgid": pgid, "zombie": status == 5}
print(json.dumps(out))
`;

function batchReadOsProcessStartAndPgid(pids, pythonBinary, timeoutMs = 400) {
  const result = new Map();
  if (!Array.isArray(pids) || pids.length === 0) return result;
  if (Number.isFinite(timeoutMs) && timeoutMs <= 0) return result;
  if (process.platform === "linux") {
    for (const pid of pids) {
      try {
        const rawStat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
        const rp = rawStat.lastIndexOf(")");
        if (rp === -1) continue;
        const fields = rawStat.slice(rp + 1).trim().split(/\s+/);
        const state = fields[0] || "";
        const pgid = Number(fields[2]);
        const startTicks = fields[19] || "";
        if (Number.isInteger(pgid) && pgid > 0 && /^\d{1,20}$/.test(startTicks)) {
          result.set(pid, { startTime: startTicks, pgid, zombie: state === "Z" });
        }
      } catch {
        // exited
      }
    }
    return result;
  }
  if (process.platform === "darwin") {
    try {
      const pyBin =
        typeof pythonBinary === "string" && pythonBinary.trim().length > 0
          ? pythonBinary.trim()
          : "/usr/bin/python3";
      const res = spawnSync(pyBin, ["-c", DARWIN_BATCH_PROC_START_AND_PGID_PY, ...pids.map(String)], {
        encoding: "utf8",
        env: { TZ: "UTC", LC_ALL: "C", PATH: "/usr/bin:/bin" },
        timeout: Math.max(10, Math.min(500, timeoutMs)),
      });
      if (res.status === 0 && typeof res.stdout === "string") {
        const parsed = JSON.parse(res.stdout.trim());
        if (parsed && typeof parsed === "object") {
          for (const [k, v] of Object.entries(parsed)) {
            const p = Number(k);
            if (
              Number.isInteger(p) &&
              v &&
              typeof v.startTime === "string" &&
              /^\d+\.\d{6}$/.test(v.startTime) &&
              typeof v.pgid === "number" &&
              Number.isInteger(v.pgid) &&
              v.pgid > 0
            ) {
              result.set(p, { startTime: v.startTime, pgid: v.pgid, zombie: v.zombie === true });
            }
          }
        }
      }
    } catch {
      // fail closed -> empty map
    }
  }
  return result;
}

async function reapTrackedDescendants(budgetMs = 450, opts) {
  if (!initCfg || !custodyArmed) return true;
  const deadline =
    opts && typeof opts.deadlineMonoMs === "number" && Number.isFinite(opts.deadlineMonoMs)
      ? opts.deadlineMonoMs
      : monotonicMs() + Math.max(50, budgetMs);

  let allConfirmed = !custodyTrackErr;

  const reapKnownPass = async (passDeadline) => {
    let passUnconfirmed = false;
    const aliveCandidates = [];
    // R19-02 (A1 #2 / A2 #4): lifecycle audit rows are collected here and flushed only AFTER every
    // verified escaped descendant of this pass has received its SIGKILL.
    const pendingDescendantRows = [];
    for (const rec of trackedDescendants.values()) {
      if (rec.pid === process.pid || rec.pid === custodyWatcherPid) continue;
      if (sigkillWatchdog && rec.pid === sigkillWatchdog.pid) continue;
      if (isPidAlive(rec.pid)) {
        aliveCandidates.push(rec);
      }
    }
    if (aliveCandidates.length === 0) {
      return { hadAlive: false, signaledCount: 0, unconfirmed: false };
    }
    const probeBudget = Math.max(0, Math.min(450, passDeadline - monotonicMs()));
    const liveMap =
      probeBudget > 0
        ? batchReadOsProcessStartAndPgid(
            aliveCandidates.map((c) => c.pid),
            initCfg.pythonBinary,
            probeBudget,
          )
        : new Map();
    const signaledPids = [];
    const signaledRecs = [];
    let hadLiveDescendant = false;
    for (const rec of aliveCandidates) {
      const live = liveMap.get(rec.pid);
      if (!live || !isSubsecondStartToken(live.startTime)) {
        if (!isPidAlive(rec.pid)) continue;
        hadLiveDescendant = true;
        passUnconfirmed = true;
        continue;
      }
      if (live.startTime !== rec.start_time) {
        // Original descendant exited and PID was reused by OS: NEVER blind-signal!
        continue;
      }
      if (live.zombie === true) {
        // Already-exited zombie awaiting launchd/init waitpid under load (cannot run, fork, or write):
        // do not signal or treat as a live unconfirmed survivor.
        continue;
      }
      hadLiveDescendant = true;
      if (pgidB && live.pgid === pgidB) {
        // Still alive inside Group B after Group B reap -> defer to R45b Group B boundary & mark unconfirmed!
        passUnconfirmed = true;
        continue;
      }
      let sigMono = monotonicMs();
      let sigWall = new Date().toISOString();
      let sent = false;
      try {
        process.kill(rec.pid, "SIGKILL");
        sent = true;
        sigMono = monotonicMs();
        sigWall = new Date().toISOString();
      } catch (killErr) {
        // R14-02 (A2 #3): NEVER swallow non-ESRCH kill errors on a verified-live descendant!
        const stillAliveNow = isPidAlive(rec.pid);
        let liveStartMatchesOrUnknown = true;
        if (stillAliveNow && passDeadline - monotonicMs() > 15) {
          const recheckMap = batchReadOsProcessStartAndPgid(
            [rec.pid],
            initCfg.pythonBinary,
            Math.min(120, passDeadline - monotonicMs()),
          );
          const reLive = recheckMap.get(rec.pid);
          if (reLive && (reLive.zombie === true || (isSubsecondStartToken(reLive.startTime) && reLive.startTime !== rec.start_time))) {
            liveStartMatchesOrUnknown = false;
          }
        }
        if (!classifyDescendantKillError(killErr, stillAliveNow, liveStartMatchesOrUnknown).confirmed) {
          passUnconfirmed = true;
        }
      }
      if (sent) {
        signaledPids.push(rec.pid);
        signaledRecs.push(rec);
        if (lastSigtermMonotonicMs > 0 && sigMono < lastSigtermMonotonicMs) {
          sigMono = lastSigtermMonotonicMs;
        }
        // R19-02 (A1 #2 / A2 #4 / C6-TR-12, D-3): NEVER flush the lifecycle audit row inside the reap
        // loop. Signals for ALL escaped descendants of this pass are delivered first; the audit rows are
        // flushed afterwards, so blocking lifecycle log I/O cannot delay the next descendant SIGKILL.
        pendingDescendantRows.push({
          kind: "signal",
          role: initCfg.role,
          goal_id: initCfg.goalId,
          task_id: initCfg.taskId,
          outbox_id: initCfg.outboxId,
          pgid: live.pgid || rec.pgid || rec.pid,
          signal: "SIGKILL",
          source: "supervisor",
          monotonic_ms: sigMono,
          wall_ts: sigWall,
        });
      }
    }
    for (const row of pendingDescendantRows.splice(0)) {
      queueLifecycleSignalAuditRow(row);
    }
    while (signaledPids.some((p) => isPidAlive(p)) && monotonicMs() < passDeadline) {
      const w = Math.min(15, passDeadline - monotonicMs());
      if (w <= 0) break;
      await new Promise((r) => setTimeout(r, w));
    }
    const remainingSignaled = signaledRecs.filter((r) => isPidAlive(r.pid));
    if (remainingSignaled.length > 0) {
      const remCheck = batchReadOsProcessStartAndPgid(
        remainingSignaled.map((r) => r.pid),
        initCfg.pythonBinary,
        Math.max(40, Math.min(180, deadline - monotonicMs())),
      );
      for (const r of remainingSignaled) {
        if (!isPidAlive(r.pid)) continue;
        const st = remCheck.get(r.pid);
        if (!st || (st.zombie !== true && st.startTime === r.start_time)) {
          passUnconfirmed = true;
        }
      }
    }
    return { hadAlive: hadLiveDescendant, signaledCount: signaledPids.length, unconfirmed: passUnconfirmed };
  };

  // R14-02 / R15-03 (A1 C2, A2 #3): Keep descendant tracking ACTIVE until ALL known descendants
  // and Group B are confirmed ESRCH! NEVER seal `drained` if budget expires, kill errors remain,
  // or live descendants persist when the active reap loop exits.
  const syncActiveTracker = () => {
    if (process.platform === "linux" && pgidB && !custodyWatcher) {
      pollLinuxCustodyDescendants(initCfg, pgidB);
    } else {
      const midDisk = readDescendantsLedgerFromDisk(initCfg, custodyHmacKey, pgidB, {
        requireLedger: false,
        requireDrained: false,
      });
      for (const e of midDisk.entries) {
        recordTrackedDescendantRow({ kind: "spawn", ...e }, { preVerified: true });
      }
    }
  };
  const hasAnyTrackedAlive = () => {
    for (const rec of trackedDescendants.values()) {
      if (rec.pid === process.pid || rec.pid === custodyWatcherPid) continue;
      if (sigkillWatchdog && rec.pid === sigkillWatchdog.pid) continue;
      if (isPidAlive(rec.pid)) return true;
    }
    return false;
  };

  const remTotal = Math.max(0, deadline - monotonicMs());
  const sealReserveMs =
    remTotal <= 750
      ? Math.min(200, Math.max(60, Math.floor(remTotal / 3)))
      : Math.min(450, Math.max(80, Math.floor(remTotal / 2)));
  const activeReapDeadline = Math.max(monotonicMs(), deadline - sealReserveMs);
  let preSealAllGone = false;
  for (let round = 0; round < 8 && monotonicMs() < activeReapDeadline; round += 1) {
    syncActiveTracker();
    const pass = await reapKnownPass(activeReapDeadline);
    if (pass.unconfirmed) {
      allConfirmed = false;
      preSealAllGone = false;
      break;
    }
    if (!pass.hadAlive) {
      // Confirm once more under the STILL-ACTIVE tracker before declaring all known descendants gone
      const knownBefore = trackedDescendants.size;
      syncActiveTracker();
      if (trackedDescendants.size === knownBefore) {
        preSealAllGone = true;
        break;
      }
      continue;
    }
    if (pass.signaledCount === 0) {
      // Alive candidates existed yet none could be safely signaled -> fail closed without sealing drained!
      allConfirmed = false;
      preSealAllGone = false;
      break;
    }
    const pauseMs = Math.min(15, activeReapDeadline - monotonicMs());
    if (pauseMs > 0) {
      await new Promise((r) => setTimeout(r, pauseMs));
    }
  }

  // If budget was already exhausted before entering the loop, check once whether there were zero alive descendants
  if (!preSealAllGone && allConfirmed && !custodyTrackErr && monotonicMs() < deadline) {
    syncActiveTracker();
    if (!hasAnyTrackedAlive()) {
      preSealAllGone = true;
    }
  }

  if (!preSealAllGone || !allConfirmed || custodyTrackErr || (pgidB && isGroupAlive(pgidB))) {
    // R15-03 (A1 C2, A2 #3): Unconfirmed descendants or expired budget -> stop tracker WITHOUT sealing `drained`!
    if (process.platform === "darwin") {
      abortCustodyWatcherWithoutSeal();
    } else if (process.platform === "linux") {
      stopLinuxCustodyWithoutSeal();
    }
    return false;
  }

  // ONLY AFTER all known descendants & Group B reached confirmed ESRCH, drain & seal the custody tracker!
  // On Darwin, if drain flush uncovers a late-forked / slow-starting live descendant ("undrained"), the
  // watcher stays ALIVE keeping kqueue active so we reap those descendants and retry drain within budget!
  if (process.platform === "darwin") {
    let sealed = false;
    for (let attempt = 0; attempt < 4 && monotonicMs() < deadline; attempt += 1) {
      const drainCap = Math.min(550, Math.max(25, deadline - monotonicMs() - 25));
      const outcome = await drainAndStopCustodyWatcher(drainCap, { keepAliveOnUndrained: true });
      if (outcome === "drained") {
        sealed = true;
        break;
      }
      if (outcome !== "undrained" || monotonicMs() >= deadline) {
        break;
      }
      syncActiveTracker();
      const latePass = await reapKnownPass(deadline);
      if (latePass.unconfirmed) {
        allConfirmed = false;
        break;
      }
      if (pgidB && isGroupAlive(pgidB)) {
        allConfirmed = false;
        break;
      }
      if (!latePass.hadAlive && monotonicMs() < deadline) {
        const settleMs = Math.min(25, deadline - monotonicMs());
        if (settleMs > 0) await new Promise((r) => setTimeout(r, settleMs));
      }
    }
    if (!sealed) {
      abortCustodyWatcherWithoutSeal();
      allConfirmed = false;
    }
  } else if (process.platform === "linux" && pgidB) {
    if (!(await stopAndSealLinuxCustody(initCfg, pgidB, Math.max(80, deadline - monotonicMs())))) {
      allConfirmed = false;
    }
  }

  const disk = readDescendantsLedgerFromDisk(initCfg, custodyHmacKey, pgidB, {
    requireLedger: true,
    requireDrained: true,
  });
  for (const e of disk.entries) {
    recordTrackedDescendantRow({ kind: "spawn", ...e }, { preVerified: true });
  }

  // Reap any straggler recorded right during final drain flush; if any live straggler remained post-seal, fail closed!
  if (monotonicMs() < deadline) {
    const finalPass = await reapKnownPass(deadline);
    if (finalPass.unconfirmed || finalPass.hadAlive) {
      allConfirmed = false;
    }
  } else {
    if (hasAnyTrackedAlive()) {
      allConfirmed = false;
    }
  }

  return (
    allConfirmed &&
    !disk.trackErr &&
    !disk.corrupt &&
    !disk.missing &&
    !disk.unauthenticated &&
    disk.drained === true &&
    !custodyTrackErr
  );
}

function cancelSigkillWatchdog() {
  if (sigkillWatchdog) {
    try { sigkillWatchdog.kill("SIGKILL"); } catch { /* ignore */ }
    sigkillWatchdog = null;
  }
  sigkillWatchdogDeadlineMs = null;
}

function clearForceStopRetry() {
  if (forceStopRetryTimer) {
    clearTimeout(forceStopRetryTimer);
    forceStopRetryTimer = null;
  }
}

function clearTimers(opts) {
  if (stopTimer) { clearTimeout(stopTimer); stopTimer = null; }
  if (!opts || opts.keepWatchdog !== true) {
    cancelSigkillWatchdog();
  }
  if (!opts || opts.keepForceRetry !== true) {
    clearForceStopRetry();
  }
  if (wallclockTimer) { clearTimeout(wallclockTimer); wallclockTimer = null; }
  if (l0PollTimer) { clearInterval(l0PollTimer); l0PollTimer = null; }
  if (!opts || opts.keepCustodyPoll !== true) {
    if (linuxCustodyPollTimer) { clearInterval(linuxCustodyPollTimer); linuxCustodyPollTimer = null; }
  }
  if (psChild) {
    try { psChild.kill("SIGKILL"); } catch { /* ignore */ }
    psChild = null;
    psInFlight = false;
  }
  if (kernelCpuChild) {
    try { kernelCpuChild.kill("SIGKILL"); } catch { /* ignore */ }
    kernelCpuChild = null;
    kernelCpuInFlight = false;
  }
}

function safeAppendLifecycle(cfg, row, opts) {
  try {
    appendLifecycle(cfg, row, opts);
  } catch {
    // Lifecycle log fault must NEVER prevent process group signals or shutdown from running
  }
}

function safeAppendLifecycleAsync(cfg, row, opts) {
  // R20-04 (A1 Imp #1): normalize the domain outbox ID + phase identically to the sync writer, at EVENT time,
  // so the row order is the causal order regardless of when the durable flush lands.
  const full = normalizeLifecycleRow(cfg, row);
  try {
    // R21-01 (A1 Imp #1 / A2 #3) + R22-02: zero filesystem I/O on the caller's reclaim loop. The pinned
    // mkdir/open (lifecycle dir included) happens only inside the post-reap flush; the worker writes off-thread.
    lifecycleIo.enqueue({
      trustedRoot: cfg.dataDir,
      targetPath: lifecycleLogPath(cfg, row),
      line: JSON.stringify(full) + "\n",
      fsync: Boolean(opts && opts.fsync === true),
    });
  } catch {
    lifecycleFlushIncomplete = true;
  }
}

// R19-02 (A1 #2 / A2 #4 / C6-TR-12, D-3): upper bound for the durable post-reap lifecycle barrier
// (pinned open + synchronous signal audit rows + worker ack for the off-thread batch) before the supervisor
// exits. Generous enough to survive a blocking lifecycle log, and only ever reached AFTER Group B and every
// escaped descendant are confirmed empty.
const PENDING_LIFECYCLE_FLUSH_BOUND_MS = 2500;

// R19-02 (A1 #2 / A2 #4 / C6-TR-10, C6-TR-12, D-3): signal audit rows are captured IN MEMORY at signal
// delivery time ({ monotonic_ms, wall_ts, pgid, signal }) and flushed to the lifecycle log only AFTER
// Group B and every escaped descendant are confirmed empty, so blocking lifecycle mkdir/open/write/fsync
// can never delay a kernel signal or a descendant reap. `handleMainChildExit` drains this queue before
// the supervisor exits (bounded by PENDING_LIFECYCLE_FLUSH_BOUND_MS).
const pendingSignalAuditRows = [];

function queueLifecycleSignalAuditRow(row) {
  pendingSignalAuditRows.push(row);
}

/**
 * R19-02 / R21-01 / R22-02: the ONE durable lifecycle barrier before `process.exit(0)`. Every exit path
 * (main child exit, parent-pipe EOF, fail-closed force-stop) awaits it. Signal audit rows are written
 * synchronously and fsynced first; queued exit/signal rows follow through the SAME kernel-pinned descriptor on
 * the I/O worker, and the promise settles only after the worker ack (or after the synchronous fallback when
 * the worker never accepted the batch). R22-02: this replaced R21-01's fire-and-forget worker appends, whose
 * pinned walk could never succeed on a worker thread and whose per-request `message` listeners let any ack
 * resolve every pending append before `process.exit(0)` truncated the log.
 */
async function flushQueuedLifecycleRows(maxWaitMs) {
  try {
    const signalRows = pendingSignalAuditRows.splice(0).map((row) => ({
      trustedRoot: initCfg.dataDir,
      targetPath: lifecycleLogPath(initCfg, row),
      line: JSON.stringify(normalizeLifecycleRow(initCfg, row)) + "\n",
      fsync: true,
    }));
    const result = await lifecycleIo.flush(maxWaitMs, signalRows);
    if (!result.ok) lifecycleFlushIncomplete = true;
  } catch {
    // Lifecycle queue drain fault must never block the fail-closed exit frame
    lifecycleFlushIncomplete = true;
  }
}

function armSigkillWatchdog(delayMs, opts) {
  cancelSigkillWatchdog();
  if (!pgidB || !initCfg) return;
  if (finishing && !(opts && opts.allowDuringFinishing === true)) return;
  const targetEpochSec = (Date.now() + Math.max(0, delayMs)) / 1000;
  // R19-02 (A1 #2 / A2 #4 / C6-TR-10, C6-TR-12, D-3): the lifecycle log path is derived PURELY from
  // configuration. ZERO lifecycle directory mkdir/open happens before the independent SIGKILL watchdog
  // is spawned, so blocking lifecycle log I/O can never delay or prevent watchdog arming.
  let lifecyclePath = "";
  try {
    const fileName = initCfg.role === "precheck"
      ? `precheck-${initCfg.precheckKey || initCfg.outboxId || "run"}.jsonl`
      : `${initCfg.goalId}.jsonl`;
    lifecyclePath = path.join(initCfg.dataDir, "lifecycle", fileName);
  } catch {
    lifecyclePath = "";
  }
  const rowTemplate = {
    kind: "signal",
    role: initCfg.role,
    goal_id: initCfg.goalId,
    task_id: initCfg.taskId,
    // R20-04 (A1 Imp #1): the out-of-process watchdog MUST write the domain outbox ID + explicit phase,
    // never the custody `__head` ID, so signal/exit rows aggregate under one domain ID per phase.
    outbox_id: lifecycleDomainOutboxId(initCfg),
    phase: lifecyclePhase(initCfg),
    pgid: pgidB,
    signal: "SIGKILL",
    source: "supervisor",
  };
  const startArg =
    typeof kernelLeaderStartTime === "string" &&
    kernelLeaderStartTime.trim().length > 0 &&
    kernelLeaderStartTime.trim() !== "unavailable"
      ? kernelLeaderStartTime.trim()
      : "";
  const configuredPy =
    initCfg && typeof initCfg.pythonBinary === "string" ? initCfg.pythonBinary.trim() : "";
  const minMono = Math.max(monotonicMs(), lastSigtermMonotonicMs);
  const targetMonoMs = monotonicMs() + Math.max(0, delayMs);
  let descendantsPath = "";
  try {
    const safeMetaDir = ensureSafeDirWithin(initCfg.dataDir, initCfg.metaDir, 0o700);
    descendantsPath = path.join(safeMetaDir, "descendants.jsonl");
  } catch {
    descendantsPath = "";
  }
  try {
    // R10-01 / R12-01 (A1 C3): Spawn pure Node 26 out-of-process SIGKILL watchdog (src/execution/watchdog.mjs)
    // driven by host monotonic deadline targetMonoMs (immune to Date.now() wall-clock jumps) + descendants ledger!
    const wd = spawn(
      process.execPath,
      [
        WATCHDOG_SCRIPT,
        String(targetEpochSec),
        String(pgidB),
        String(initCfg.outboxId),
        startArg,
        lifecyclePath,
        JSON.stringify(rowTemplate),
        String(minMono),
        String(process.pid),
        configuredPy,
        String(targetMonoMs),
        descendantsPath,
        String(initCfg.dataDir || ""),
      ],
      {
        stdio: ["pipe", "ignore", "ignore"],
        detached: false,
      },
    );
    if (wd.stdin) {
      wd.stdin.on("error", () => { /* ignore EPIPE */ });
      try {
        wd.stdin.write(`${JSON.stringify({ custodyHmacKey, rootPid: pgidB })}\n`);
        wd.stdin.end();
      } catch {
        // ignore write race
      }
    }
    // R6-02 / R10-01: Always attach 'error' listener so spawn faults never cause an unhandled crash!
    wd.on("error", () => {
      if (sigkillWatchdog === wd) {
        sigkillWatchdog = null;
        sigkillWatchdogDeadlineMs = null;
      }
    });
    wd.unref();
    wd.once("exit", () => {
      if (sigkillWatchdog === wd) {
        sigkillWatchdog = null;
        sigkillWatchdogDeadlineMs = null;
      }
    });
    sigkillWatchdog = wd;
    sigkillWatchdogDeadlineMs = monotonicMs() + Math.max(0, delayMs);
  } catch {
    // Fallback to in-process stopTimer if watchdog spawn fails
  }
  // R19-02 (A1 #2 / A2 #4): best-effort lifecycle directory creation happens strictly AFTER the
  // watchdog is armed (the watchdog itself creates it after signaling when it fires first).
  try {
    ensureSafeDirWithin(initCfg.dataDir, path.join(initCfg.dataDir, "lifecycle"), 0o700);
  } catch {
    // Lifecycle dir fault must never affect watchdog arming
  }
}

function sendSignalToGroupB(sig, probeTimeoutMs = 400) {
  if (!pgidB || !initCfg) return false;
  if (sig === "SIGTERM" && nodeSentSigkill) return false;
  if (!isGroupAlive(pgidB)) return true;
  // R5-01 (A1 #1): Universal env + leader_start verified signaling across ALL stop/escalation/EOF/L0 paths!
  // Uses kernel OS APIs (libSystem on Darwin / /proc on Linux) so a hanging L0 psBinary never blocks stops.
  const ownership = verifyGroupBMemberOwnership(initCfg, pgidB, kernelLeaderStartTime, {
    preferKernelOs: true,
    timeoutMs: probeTimeoutMs,
  });
  if (ownership.state !== "owned" && ownership.state !== "mixed") {
    // Unverified or reused foreign PGID: NEVER blind-signal!
    return false;
  }

  // R19-02 (A1 #2 / A2 #4 / C6-TR-10, C6-TR-12, D-3): verified Group B SIGKILL/SIGTERM delivery is
  // STRICTLY FIRST. The lifecycle signal audit row (mkdir/open/write/fsync) is flushed only AFTER the
  // kernel signal has been delivered, so blocking lifecycle log I/O can never delay a stop signal.
  let signaled = false;
  let sigMono = 0;
  let sigWall = "";
  try {
    if (ownership.state === "owned") {
      try {
        process.kill(-pgidB, sig);
        signaled = true;
        sigMono = monotonicMs();
        sigWall = new Date().toISOString();
      } catch {
        // group may have just exited
      }
    } else if (ownership.state === "mixed") {
      for (const pid of ownership.verifiedPids) {
        try {
          process.kill(pid, sig);
          if (!signaled) {
            sigMono = monotonicMs();
            sigWall = new Date().toISOString();
          }
          signaled = true;
        } catch {
          // process may have just exited
        }
      }
    }
    if (signaled) {
      if (sig === "SIGTERM") {
        lastSigtermMonotonicMs = Math.max(lastSigtermMonotonicMs, sigMono);
      }
      if (sig === "SIGKILL") {
        nodeSentSigkill = true;
        if (lastSigtermMonotonicMs > 0 && sigMono < lastSigtermMonotonicMs) {
          sigMono = lastSigtermMonotonicMs;
        }
      }
      appendLifecycleSignalAuditRow({
        kind: "signal",
        role: initCfg.role,
        goal_id: initCfg.goalId,
        task_id: initCfg.taskId,
        outbox_id: lifecycleDomainOutboxId(initCfg),
        phase: lifecyclePhase(initCfg),
        pgid: pgidB,
        signal: sig,
        source: "supervisor",
        monotonic_ms: sigMono,
        wall_ts: sigWall,
      });
    }
  } finally {
    // Nothing to release: the audit FD is opened and closed inside appendLifecycleSignalAuditRow.
  }
  return signaled;
}

/**
 * R19-02 (A1 #2 / A2 #4 / C6-TR-10, C6-TR-12, D-3): capture ONE lifecycle signal audit row in memory
 * AFTER the corresponding kernel signal has been delivered. ZERO lifecycle I/O happens here, so the
 * supervisor event loop stays free to reap the signalled child immediately.
 */
function appendLifecycleSignalAuditRow(row) {
  queueLifecycleSignalAuditRow(row);
}

function forceStopGroupBWithRetry(reason, budgetMs = 2500) {
  if (!pgidB || !initCfg || finishing) return;
  // R8-01 / R16-02 (A1 #2, A2 C1): NEVER cancel independent SIGKILL watchdog OR Linux /proc custody polling
  // before kernel ESRCH confirms Group B is empty! Keeping keepCustodyPoll: true prevents tracking gaps across
  // both L0 breach and grace-expiry forced stops.
  clearTimers({ keepForceRetry: true, keepWatchdog: true, keepCustodyPoll: true });
  if (
    isGroupAlive(pgidB) &&
    (!sigkillWatchdog || sigkillWatchdogDeadlineMs === null || sigkillWatchdogDeadlineMs > monotonicMs() + 50)
  ) {
    armSigkillWatchdog(0, { allowDuringFinishing: true });
  }
  sendSignalToGroupB("SIGKILL", 500);
  if (!isGroupAlive(pgidB) || forceStopRetryTimer) return;
  // R6-02 (A2-C3): Retain bounded retry verification + SIGKILL until kernel ESRCH or explicit unconfirmed exit!
  // Use chained setTimeout (NOT setInterval) so libuv ALWAYS receives an unblocked event-loop window between
  // synchronous verification probes to drain pipes and reap SIGCHLD zombies cleanly!
  const deadline = monotonicMs() + Math.max(200, budgetMs);
  const scheduleNextForceRetry = () => {
    forceStopRetryTimer = setTimeout(() => {
      forceStopRetryTimer = null;
      if (finishing || !pgidB) {
        return;
      }
      if (!isGroupAlive(pgidB)) {
        return;
      }
      sendSignalToGroupB("SIGKILL", Math.min(400, Math.max(120, deadline - monotonicMs())));
      if (!isGroupAlive(pgidB)) {
        return;
      }
      if (monotonicMs() >= deadline) {
        finishing = true;
        clearTimers({ keepWatchdog: isGroupAlive(pgidB) });
        if (process.platform === "linux") {
          stopLinuxCustodyWithoutSeal();
        } else {
          abortCustodyWatcherWithoutSeal();
        }
        if (!refusedReason) {
          refusedReason = reason || "force_stop_unconfirmed";
        }
        // R22-02: one durable barrier (signal audit rows + queued rows) before the fail-closed exit frame.
        void flushQueuedLifecycleRows(80).finally(() => {
          sendFrame({
            type: "exited",
            exitCode: null,
            signal: null,
            groupEmptyConfirmed: false,
            wallclockTimedOut,
            outputTruncated: outputLimitTriggered,
            l0Exceeded,
            l0SampleErrors,
            execFailed,
            refusedReason,
          });
          process.exit(0);
        });
        return;
      }
      scheduleNextForceRetry();
    }, 100);
  };
  scheduleNextForceRetry();
}

const L0_BREACH_SLOT_BYTES = 1024;

function formatFixedL0BreachPayload(obj) {
  const raw = JSON.stringify(obj);
  const rawBytes = Buffer.byteLength(raw, "utf8");
  if (rawBytes >= L0_BREACH_SLOT_BYTES) {
    throw new Error(`L0 breach payload exceeds ${L0_BREACH_SLOT_BYTES} bytes`);
  }
  return `${raw}${" ".repeat(L0_BREACH_SLOT_BYTES - rawBytes - 1)}\n`;
}

function preReserveSupervisorL0Breach(cfg) {
  const breachPath = path.join(cfg.metaDir, "l0-breach.json");
  // R15-04 (A1 C4, A2 #5): Pre-reserve fixed 1024-byte slot with non-terminal `state: "armed"` (NEVER `"none"`!)
  // so even if overwrite + unlink + fallback marker ALL fail simultaneously on L0 breach, recovery sees `"armed"`
  // and fails closed (`retry`) rather than mistaking it for confirmed no-breach!
  const initialPayload = formatFixedL0BreachPayload({
    v: 1,
    state: "armed",
    outbox_id: cfg.outboxId,
    task_id: cfg.taskId,
  });
  atomicPinnedWriteFile(cfg.dataDir, breachPath, initialPayload, 0o600);
}

function persistSupervisorL0Clean(cfg) {
  if (!cfg || !cfg.dataDir || !cfg.metaDir || cfg.role !== "worker") return false;
  const breachPath = path.join(cfg.metaDir, "l0-breach.json");
  const cleanPayload = formatFixedL0BreachPayload({
    v: 1,
    state: "none",
    outbox_id: cfg.outboxId,
    task_id: cfg.taskId,
  });
  try {
    overwritePinnedPreallocatedFile(cfg.dataDir, breachPath, cleanPayload);
    return true;
  } catch {
    try {
      atomicPinnedWriteFile(cfg.dataDir, breachPath, cleanPayload, 0o600);
      return true;
    } catch {
      return false;
    }
  }
}

function persistSupervisorL0Breach(cfg, l0Info) {
  if (!cfg || !cfg.dataDir || !cfg.metaDir || !l0Info) return false;
  const breachPath = path.join(cfg.metaDir, "l0-breach.json");
  const payload = formatFixedL0BreachPayload({
    v: 1,
    state: "breached",
    outbox_id: cfg.outboxId,
    task_id: cfg.taskId,
    resource: l0Info.resource,
    observed: l0Info.observed,
    threshold: l0Info.threshold,
    monotonic_ms: monotonicMs(),
    wall_ts: new Date().toISOString(),
  });
  try {
    // R14-05 (A1 C5, A2 #6): Overwrite pre-reserved 1024-byte slot IN PLACE via O_WRONLY | O_NOFOLLOW
    // (zero new directory entries / temp files / block allocations — survives ENOSPC & 0o500 <metaDir>).
    overwritePinnedPreallocatedFile(cfg.dataDir, breachPath, payload);
    return true;
  } catch {
    // NEVER silently swallow a breach write failure while leaving `state: "none"` intact!
    // Invalidate the pre-reserved `"none"` file AND write a secondary host marker outside <metaDir>
    // so crash recovery MUST fail closed (`retry`) instead of fabricating plain worker.exited{crashed}!
    try {
      unlinkPinnedFile(cfg.dataDir, breachPath);
    } catch {
      // If unlink also failed (e.g., 0o500 metaDir + 0o400 breach file), secondary host marker flags recovery!
    }
    try {
      if (
        typeof cfg.outboxId === "string" &&
        cfg.outboxId.length > 0 &&
        cfg.outboxId !== "." &&
        cfg.outboxId !== ".." &&
        !cfg.outboxId.includes("..") &&
        /^[A-Za-z0-9._-]+$/.test(cfg.outboxId)
      ) {
        const markerPath = path.join(cfg.dataDir, ".host-l0-unpersisted", `${cfg.outboxId}.json`);
        atomicPinnedWriteFile(
          cfg.dataDir,
          markerPath,
          JSON.stringify({
            v: 1,
            state: "persist_failed",
            outbox_id: cfg.outboxId,
            task_id: cfg.taskId,
            resource: l0Info.resource,
          }),
          0o600,
        );
      }
    } catch {
      // Best-effort secondary marker; emergency SIGKILL already fired first!
    }
    return false;
  }
}

function persistSupervisorL0BreachPending(cfg, resource) {
  if (!cfg || !cfg.dataDir || !cfg.metaDir) return false;
  const breachPath = path.join(cfg.metaDir, "l0-breach.json");
  const payload = formatFixedL0BreachPayload({
    v: 1,
    state: "breach_pending",
    outbox_id: cfg.outboxId,
    task_id: cfg.taskId,
    resource: String(resource || "unknown"),
    monotonic_ms: monotonicMs(),
    wall_ts: new Date().toISOString(),
  });
  try {
    overwritePinnedPreallocatedFile(cfg.dataDir, breachPath, payload);
    return true;
  } catch {
    return false;
  }
}

let pendingL0BreachPersist = null;

function persistSupervisorL0BreachFallback(cfg, l0Info) {
  const breachPath = path.join(cfg.metaDir, "l0-breach.json");
  // NEVER silently swallow a breach write failure while leaving `state: "none"` intact!
  // Invalidate the pre-reserved file AND write a secondary host marker outside <metaDir>
  // so crash recovery MUST fail closed (`retry`) instead of fabricating plain worker.exited{crashed}!
  try {
    unlinkPinnedFile(cfg.dataDir, breachPath);
  } catch {
    // If unlink also failed (e.g., 0o500 metaDir + 0o400 breach file), secondary host marker flags recovery!
  }
  try {
    if (
      typeof cfg.outboxId === "string" &&
      cfg.outboxId.length > 0 &&
      cfg.outboxId !== "." &&
      cfg.outboxId !== ".." &&
      !cfg.outboxId.includes("..") &&
      /^[A-Za-z0-9._-]+$/.test(cfg.outboxId)
    ) {
      const markerPath = path.join(cfg.dataDir, ".host-l0-unpersisted", `${cfg.outboxId}.json`);
      atomicPinnedWriteFile(
        cfg.dataDir,
        markerPath,
        JSON.stringify({
          v: 1,
          state: "persist_failed",
          outbox_id: cfg.outboxId,
          task_id: cfg.taskId,
          resource: l0Info.resource,
        }),
        0o600,
      );
    }
  } catch {
    // Best-effort secondary marker; pre-reserved `armed` slot remains fail-closed!
  }
  persistSupervisorL0BreachPending(cfg, l0Info.resource);
}

function scheduleSupervisorL0BreachPersist(cfg, l0Info) {
  if (!cfg || !cfg.dataDir || !cfg.metaDir || !l0Info) return null;
  const breachPath = path.join(cfg.metaDir, "l0-breach.json");
  const payload = formatFixedL0BreachPayload({
    v: 1,
    state: "breached",
    outbox_id: cfg.outboxId,
    task_id: cfg.taskId,
    resource: l0Info.resource,
    observed: l0Info.observed,
    threshold: l0Info.threshold,
    monotonic_ms: monotonicMs(),
    wall_ts: new Date().toISOString(),
  });
  const p = Promise.resolve()
    .then(() => overwritePinnedPreallocatedFileAsync(cfg.dataDir, breachPath, payload))
    .then(() => true)
    .catch(() => {
      persistSupervisorL0BreachFallback(cfg, l0Info);
      return false;
    });
  pendingL0BreachPersist = p;
  return p;
}

function flushPendingL0BreachPersist(maxWaitMs = 250) {
  if (!pendingL0BreachPersist) return Promise.resolve();
  return Promise.race([
    pendingL0BreachPersist.then(() => undefined, () => undefined),
    new Promise((r) => {
      const t = setTimeout(r, Math.max(20, maxWaitMs));
      if (typeof t.unref === "function") t.unref();
    }),
  ]);
}

function triggerL0Kill(resource, observed, threshold) {
  if (l0Exceeded || finishing) return;
  l0Exceeded = { resource, observed, threshold };
  // R18-01 (A1 #1, A2 #1 / C6-TR-10): Arm independent out-of-process SIGKILL watchdog AND
  // initiate immediate verified Group B SIGKILL STRICTLY BEFORE any disk persistence / fsync!
  // Pre-reserved `state: "armed"` on disk guarantees fail-closed recovery if Group A dies
  // before decoupled async L0 breach persistence completes.
  if (pgidB && isGroupAlive(pgidB)) {
    armSigkillWatchdog(0, { allowDuringFinishing: true });
  }
  forceStopGroupBWithRetry(`l0_${resource}_unconfirmed`);
  scheduleSupervisorL0BreachPersist(initCfg, l0Exceeded);
}

function scheduleSigkill(delayMs) {
  if (stopTimer) clearTimeout(stopTimer);
  const delay = Math.max(0, delayMs);
  stopDeadlineMs = monotonicMs() + delay;
  // R5-01 (A1 #1 / A2 C2): Arm independent out-of-process SIGKILL watchdog BEFORE returning so even a frozen
  // or I/O-blocked launcher event loop still delivers env-verified SIGKILL on time!
  armSigkillWatchdog(delay);
  stopTimer = setTimeout(() => {
    stopTimer = null;
    stopDeadlineMs = null;
    // R8-01 (A1 #2): Keep the firing independent watchdog armed across sync ownership verification until ESRCH!
    forceStopGroupBWithRetry("grace_sigkill_unconfirmed");
  }, delay);
}

function startStopGrace(graceMs) {
  if (finishing) return;
  if (!pgidB) {
    // R9-01 (A1 #1): If stop arrives before Group B exists, abort Group A cleanly instead of silently ignoring!
    if (!released) {
      clearTimers();
      if (custodyWatcher && custodyWatcher.exitCode === null) {
        killCustodyWatcherProcess(custodyWatcher);
        custodyWatcher = null;
        custodyWatcherPid = null;
      }
      if (initCfg) {
        releaseProbeLock(probeLock, initCfg.outboxId);
        probeLock = null;
      }
      process.exit(0);
    }
    return;
  }
  const delay = Number.isFinite(graceMs) ? Math.max(0, graceMs) : 5000;
  // Direct SIGKILL when graceMs === 0 (never send SIGTERM first, Auditor1 #4 / C6-REV-07b)
  if (delay <= 0) {
    if (activeStopDeadlineMono === null) {
      activeStopDeadlineMono = monotonicMs() + 850;
    }
    if (stopTimer) {
      clearTimeout(stopTimer);
      stopTimer = null;
    }
    stopDeadlineMs = null;
    const remBudget = Math.max(200, Math.min(2500, activeStopDeadlineMono - monotonicMs()));
    forceStopGroupBWithRetry("direct_sigkill_unconfirmed", remBudget);
    return;
  }
  if (stopTimer) {
    shortenStopGrace(delay);
    return;
  }
  // R4-2 + R10-01 (A2 Imp #2): Seed monotonic SIGTERM floor BEFORE arming SIGKILL escalation
  // (so SIGKILL - SIGTERM >= 0 ALWAYS holds even across out-of-process watchdog), while arming
  // scheduleSigkill(delay) strictly BEFORE sendSignalToGroupB("SIGTERM") so slow verify never delays SIGKILL!
  lastSigtermMonotonicMs = Math.max(lastSigtermMonotonicMs, monotonicMs());
  scheduleSigkill(delay);
  const termDelivered = sendSignalToGroupB("SIGTERM");
  // R21-01 (A1 #1 / A2 #1): production stop NEVER writes the test freeze barrier; only a test-gated
  // pinned write bound to verified SIGTERM delivery may observe the barrier file.
  maybeWriteTestSigtermBarrier(initCfg, termDelivered);
}

function shortenStopGrace(newGraceMs) {
  if (!pgidB || finishing) return;
  const delay = Number.isFinite(newGraceMs) ? Math.max(0, newGraceMs) : 2000;
  if (delay <= 0) {
    if (stopTimer) {
      clearTimeout(stopTimer);
      stopTimer = null;
    }
    stopDeadlineMs = null;
    forceStopGroupBWithRetry("shorten_sigkill_unconfirmed");
    return;
  }
  const newDeadline = monotonicMs() + delay;
  if (!stopTimer) {
    startStopGrace(delay);
    return;
  }
  if (stopDeadlineMs === null || newDeadline < stopDeadlineMs) {
    scheduleSigkill(delay);
  }
}

function reapGroupBToEsrch(budgetMs, opts) {
  if (!pgidB || !initCfg) return Promise.resolve(true);
  const targetPgid = pgidB;
  const preferKernelOs = !(opts && opts.preferKernelOs === false);
  const immediateWatchdog = Boolean(opts && opts.immediateWatchdog === true);
  const effectiveDeadline =
    opts && typeof opts.deadlineMonoMs === "number" && Number.isFinite(opts.deadlineMonoMs)
      ? opts.deadlineMonoMs
      : monotonicMs() + Math.max(50, budgetMs);
  const remForWatchdog = Math.max(0, effectiveDeadline - monotonicMs());
  const desiredDelay = immediateWatchdog ? 0 : Math.min(200, Math.max(40, Math.floor(remForWatchdog / 3)));
  const desiredDeadline = monotonicMs() + desiredDelay;
  // R7-02 / R8-01 (A1 #2 / A2 C2): Always preempt any longer grace watchdog (e.g. 2s/5s) on EOF/exit
  // and keep the independent SIGKILL watchdog armed UNTIL kernel ESRCH confirms Group B is empty!
  if (
    preferKernelOs &&
    isGroupAlive(targetPgid) &&
    (!sigkillWatchdog || sigkillWatchdogDeadlineMs === null || sigkillWatchdogDeadlineMs > desiredDeadline + 50)
  ) {
    armSigkillWatchdog(desiredDelay, { allowDuringFinishing: true });
  }
  if (groupBReapPromise) return groupBReapPromise;
  groupBReapPromise = confirmGroupEmpty(initCfg, targetPgid, {
    budgetMs,
    deadlineMonoMs: effectiveDeadline,
    preferKernelOs,
  });
  return groupBReapPromise;
}

let processExitAudited = false;
let processExitCode = null;
let processExitSignal = null;
let resolveProcessExitAudit = () => {};
const processExitAuditDone = new Promise((resolve) => {
  resolveProcessExitAudit = resolve;
});

function isSafeLifecycleMarkerId(id) {
  return (
    typeof id === "string" &&
    id.length > 0 &&
    id.length <= 160 &&
    id !== "." &&
    id !== ".." &&
    !id.includes("..") &&
    !id.includes("/") &&
    !id.includes("\\") &&
    /^[A-Za-z0-9._:-]+$/.test(id)
  );
}

function persistLifecycleAuditMissing(cfg) {
  if (!cfg || typeof cfg.dataDir !== "string") return false;
  const ids = [];
  const domainId = lifecycleDomainOutboxId(cfg);
  if (isSafeLifecycleMarkerId(domainId)) ids.push(domainId);
  if (isSafeLifecycleMarkerId(cfg.outboxId) && cfg.outboxId !== domainId) ids.push(cfg.outboxId);
  if (ids.length === 0) return false;
  let ok = true;
  for (const id of ids) {
    try {
      atomicPinnedWriteFile(
        cfg.dataDir,
        path.join(cfg.dataDir, ".host-lifecycle-audit-missing", `${id}.json`),
        `${JSON.stringify({ v: 1, outbox_id: id, lifecycle_audit_missing: true })}\n`,
        0o600,
      );
    } catch {
      ok = false;
    }
  }
  return ok;
}

// R24-03: record source:process even when parent-pipe EOF already set finishing and owns shutdown.
function recordProcessSourcedExit(exitCode, signal) {
  if (processExitAudited) return;
  processExitCode = exitCode ?? null;
  processExitSignal = signal ?? null;
  if (initCfg) {
    safeAppendLifecycleAsync(initCfg, {
      kind: "exit",
      role: initCfg.role,
      goal_id: initCfg.goalId,
      task_id: initCfg.taskId,
      outbox_id: initCfg.outboxId,
      pgid: pgidB,
      // R29-05: bind the durable process-sourced exit row to the exact run identity (leader pid +
      // subsecond start token) so host reconciliation can verify it belongs to THIS run before clearing
      // exit_audit_pending / lifecycle_audit_missing.
      leader_pid: pgidB,
      leader_start: leaderStartTime,
      exit_code: exitCode ?? null,
      signal: signal ?? null,
      source: "process",
      monotonic_ms: monotonicMs(),
      wall_ts: new Date().toISOString(),
    }, { fsync: true });
  }
  processExitAudited = true;
  resolveProcessExitAudit();
}

// The exit frame is separate from the bounded output drain. If the write is not acknowledged, or the
// lifecycle flush / process-sourced audit is missing, persist the missing-audit marker before exit so a
// slow or disconnected host cannot treat the run as a confirmed audit.
async function deliverExitedFrame(fields) {
  let markerOk = true;
  if (lifecycleFlushIncomplete || !processExitAudited) {
    lifecycleFlushIncomplete = true;
    markerOk = persistLifecycleAuditMissing(initCfg);
  }
  const payload = `${JSON.stringify({
    ...fields,
    ...(lifecycleFlushIncomplete ? { lifecycleFlushIncomplete: true } : {}),
  })}\n`;
  let acked = false;
  await new Promise((resolve) => {
    const fallback = setTimeout(resolve, 2000);
    if (typeof fallback.unref === "function") fallback.unref();
    try {
      process.stdout.write(payload, (err) => {
        if (!err) acked = true;
        clearTimeout(fallback);
        resolve();
      });
    } catch {
      clearTimeout(fallback);
      resolve();
    }
  });
  if (!acked) {
    if (lifecycleFlushIncomplete || !processExitAudited) {
      // Durable exit audit genuinely incomplete — keep the missing-audit marker.
      lifecycleFlushIncomplete = true;
      markerOk = persistLifecycleAuditMissing(initCfg) && markerOk;
    }
    // R29-05 (A1 #5 / A2 #5): otherwise the durable process-sourced exit row IS on disk and only the
    // exit-frame delivery failed (parent disconnected before ACK). That is exit_frame_undelivered —
    // recoverable by the host via the durable row — NOT durable audit absence. Never fabricate
    // lifecycle_audit_missing for a complete audit, which would brick recover/stop_worker forever.
  }
  if (!acked && !markerOk) {
    // Exit frame and the missing-audit marker both failed. Name the failure so the
    // host does not treat a non-zero exit as an ordinary crash.
    try { process.stderr.write("exit_audit_unconfirmed\n"); } catch { /* stderr may be gone too */ }
  }
  process.exit(markerOk ? 0 : 1);
}

async function handleMainChildExit(exitCode, signal) {
  recordProcessSourcedExit(exitCode, signal);
  if (finishing) return;
  finishing = true;
  clearTimers({ keepWatchdog: true, keepCustodyPoll: true });

  // R13-02 (A2 #5): Share ONE host monotonic deadline across Group B reap, descendant reap, watchdog wait & flush!
  // Keep explicit activeStopDeadlineMono strictly honored on stop/kill paths; give normal exits 1400ms so
  // Darwin custody drain + fsync completes cleanly under heavy multi-worker host load.
  const sharedExitDeadlineMono = activeStopDeadlineMono ?? (monotonicMs() + 1400);

  // Reap group B to confirmed kernel ESRCH FIRST while independent SIGKILL watchdog stays armed!
  const useKernelReap = !(initCfg && typeof initCfg.psBinary === "string" && initCfg.psBinary.length > 0);
  const groupBSubDeadline = Math.min(sharedExitDeadlineMono, monotonicMs() + 650);
  const groupBEmptyConfirmed = pgidB
    ? await reapGroupBToEsrch(Math.max(50, groupBSubDeadline - monotonicMs()), {
        deadlineMonoMs: groupBSubDeadline,
        preferKernelOs: useKernelReap,
      })
    : true;
  // R12-01 / R13-02 (A1 C1, A2 #2, #5): Drain kernel custody tracker and terminate ALL escaped descendants
  // strictly within the SAME shared monotonic deadline!
  const descendantsEmptyConfirmed = await reapTrackedDescendants(
    Math.max(50, sharedExitDeadlineMono - monotonicMs()),
    { deadlineMonoMs: sharedExitDeadlineMono },
  );
  const groupEmptyConfirmed = groupBEmptyConfirmed && descendantsEmptyConfirmed;
  // If the independent watchdog delivered SIGKILL ahead of Node's stopTimer, give it a brief
  // bounded window (clamped to shared deadline) to finish flushing its SIGKILL lifecycle row.
  const wdWaitMs = Math.min(120, Math.max(0, sharedExitDeadlineMono - monotonicMs()));
  if (wdWaitMs > 0 && signal === "SIGKILL" && !nodeSentSigkill && sigkillWatchdog && sigkillWatchdog.exitCode === null) {
    const activeWd = sigkillWatchdog;
    await Promise.race([
      new Promise((r) => activeWd.once("exit", r)),
      new Promise((r) => setTimeout(r, wdWaitMs)),
    ]);
  }
  // R8-01 (A1 #2 / A2 C2): Only disarm watchdog once kernel ESRCH confirms Group B is empty!
  if (!pgidB || !isGroupAlive(pgidB)) {
    cancelSigkillWatchdog();
  }

  // Wait briefly for status pipe EOF AND release ack ('started' or 'start_failed') so ordering before 'exited' is deterministic
  const ackWaitMs = Math.min(120, Math.max(15, sharedExitDeadlineMono - monotonicMs()));
  await Promise.race([statusPipeDone, new Promise((r) => setTimeout(r, ackWaitMs))]);
  await Promise.race([releaseAckDispatched, new Promise((r) => setTimeout(r, ackWaitMs))]);

  // R23-04 (A1 #3 / A2 #4): the child is already reaped above; now bounded-drain its output pipes BEFORE
  // emitting `exited`, so a buffered tail is forwarded rather than dropped by process.exit(0). If the pipes
  // fail to drain within budget (slow host / backpressure), childOutputDrained=false flags the lost tail.
  const outputDrainBudgetMs = Math.min(1200, Math.max(50, sharedExitDeadlineMono - monotonicMs()));
  const childOutputDrained = await drainChildOutputPipesWithin(outputDrainBudgetMs);

  if (groupEmptyConfirmed) {
    safeAppendLifecycleAsync(initCfg, {
      kind: "exit",
      role: initCfg.role,
      goal_id: initCfg.goalId,
      task_id: initCfg.taskId,
      outbox_id: initCfg.outboxId,
      pgid: pgidB,
      exit_code: exitCode,
      signal: signal ?? null,
      source: "supervisor",
    }, { fsync: true });
    releaseProbeLock(probeLock, initCfg.outboxId);
    probeLock = null;
  }

  const maxCpuLimit = Math.max(1, Math.floor(Number((initCfg.l0Config && initCfg.l0Config.cpuSeconds) ?? 600)));
  if (!l0Exceeded && !wallclockTimedOut) {
    if (signal === "SIGXCPU") {
      l0Exceeded = { resource: "cpu", observed: maxCpuLimit, threshold: maxCpuLimit };
      scheduleSupervisorL0BreachPersist(initCfg, l0Exceeded);
    } else if (signal === "SIGKILL" && !nodeSentSigkill) {
      let observedCpuSec = maxObservedKernelCpuSec;
      if (process.platform === "linux" && linuxBaselineChildrenCpuTicks !== null) {
        const afterTicks = readLinuxSelfChildrenCpuTicks();
        if (afterTicks !== null && afterTicks >= linuxBaselineChildrenCpuTicks) {
          observedCpuSec = Math.max(observedCpuSec, (afterTicks - linuxBaselineChildrenCpuTicks) / 100);
        }
      }
      // R9-08 (A2 #8): Conservative CPU-limit attribution — ONLY attribute non-Node SIGKILL to
      // l0Exceeded.cpu when observed kernel CPU provably reached/exceeded maxCpuLimit (no 0.75 heuristic,
      // no clamping observed up to maxCpuLimit). External SIGKILL below limit stays unattributed!
      if (observedCpuSec >= maxCpuLimit) {
        l0Exceeded = {
          resource: "cpu",
          observed: Math.ceil(observedCpuSec),
          threshold: maxCpuLimit,
        };
        scheduleSupervisorL0BreachPersist(initCfg, l0Exceeded);
      }
    }
  }

  // R15-04 (A1 C4, A2 #5): Transition pre-reserved `state: "armed"` -> `state: "none"` ONLY after
  // confirmed clean non-L0 exit (NEVER before `go` and NEVER when `l0Exceeded` triggered)!
  if (!l0Exceeded && groupEmptyConfirmed && initCfg.role === "worker") {
    persistSupervisorL0Clean(initCfg);
  }

  await flushPendingL0BreachPersist(Math.min(300, Math.max(50, sharedExitDeadlineMono - monotonicMs())));
  // R19-02 (A1 #2 / A2 #4) + R22-02: every queued lifecycle row MUST be durable before the supervisor exits.
  // This runs strictly AFTER Group B and all escaped descendants are confirmed empty, so a blocking
  // lifecycle log can only delay the final exit frame - never a signal or a descendant reap.
  await flushQueuedLifecycleRows(PENDING_LIFECYCLE_FLUSH_BOUND_MS);
  // R23-03 / R24-03: never silently emit a clean exit when the durable lifecycle flush failed.
  // deliverExitedFrame surfaces lifecycleFlushIncomplete and persists the missing-audit marker.
  await deliverExitedFrame({
    type: "exited",
    exitCode,
    signal: signal ?? null,
    groupEmptyConfirmed,
    wallclockTimedOut,
    outputTruncated: outputLimitTriggered || !childOutputDrained,
    l0Exceeded,
    l0SampleErrors,
    execFailed,
    refusedReason,
  });
}

// R23-04 (A1 #3 / A2 #4): bounded-drain the child's stdout/stderr pipes AND the launcher's own stdout
// after the child is reaped. The child `exit` event can fire while pipe data is still buffered; resuming +
// waiting for both child `end` events forwards the tail before `exited`. The launcher stdout must also flush
// to the host (writableNeedDrain clears). Returns false if any pipe fails to drain within budget (slow host
// / backpressure), so the caller flags the potentially lost tail as outputTruncated instead of dropping it
// silently with outputTruncated:false.
function drainChildOutputPipesWithin(budgetMs) {
  return new Promise((resolve) => {
    const out = childProc && childProc.stdout;
    const err = childProc && childProc.stderr;
    let outDone = !out || out.readableEnded === true;
    let errDone = !err || err.readableEnded === true;
    const allDone = () => outDone && errDone && !process.stdout.writableNeedDrain;
    if (allDone()) {
      resolve(true);
      return;
    }
    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (out) out.removeListener("end", onOut);
      if (err) err.removeListener("end", onErr);
      process.stdout.removeListener("drain", onStdoutDrain);
      resolve(val);
    };
    const check = () => {
      if (allDone()) finish(true);
    };
    const onOut = () => {
      outDone = true;
      check();
    };
    const onErr = () => {
      errDone = true;
      check();
    };
    const onStdoutDrain = () => check();
    const timer = setTimeout(() => finish(false), Math.max(1, budgetMs));
    if (out) {
      out.on("end", onOut);
      out.resume();
    }
    if (err) {
      err.on("end", onErr);
      err.resume();
    }
    process.stdout.on("drain", onStdoutDrain);
  });
}

function emitBoundedOutputChunk(stream, buf) {
  if (outputLimitTriggered || !buf || buf.length === 0) return;
  const l0 = initCfg.l0Config || {};
  const maxLines = l0.outputLines ?? 2000;
  const maxBytes = l0.outputBytes ?? 4194304;

  // Preserve exact valid line/byte prefix regardless of pipe chunk boundaries (R2-6 / Auditor2 C10)
  let allowedLen = 0;
  let exceeded = null;
  for (let i = 0; i < buf.length; i += 1) {
    if (totalBytes + 1 > maxBytes) {
      exceeded = { observed: totalBytes + (buf.length - i), threshold: maxBytes };
      break;
    }
    if (totalLines >= maxLines) {
      let extraLines = 0;
      for (let j = i; j < buf.length; j += 1) {
        if (buf[j] === 0x0a) extraLines += 1;
      }
      exceeded = { observed: totalLines + Math.max(1, extraLines), threshold: maxLines };
      break;
    }
    totalBytes += 1;
    allowedLen += 1;
    if (buf[i] === 0x0a) {
      totalLines += 1;
    }
  }
  if (allowedLen > 0) {
    sendFrame({ type: "output", stream, data_b64: buf.subarray(0, allowedLen).toString("base64") });
  }
  if (exceeded) {
    outputLimitTriggered = true;
    triggerL0Kill("output", exceeded.observed, exceeded.threshold);
  }
}

async function handleRelease() {
  if (released || !initCfg) return;
  released = true;

  const childEnv = buildSafeChildEnv(initCfg);
  const cpuLimitSeconds = Math.max(1, Math.floor(Number((initCfg.l0Config && initCfg.l0Config.cpuSeconds) ?? 600)));

  // Enforce kernel per-process RLIMIT_CPU via ulimit -t; fail-fast (exit 123) if ulimit fails so an uncapped child NEVER execs (R2-7)
  // When chaosProbe is enabled, inherit kernel-flocked probeLock.lockFd on stdio[5] across Group A -> os.execve -> Group B (R5-04 / A1 #5 / A2 C3).
  // Node.js process.execve closes FDs >= 3, so when probeLock is active (and no testExecShimScriptPath override),
  // launch /usr/bin/python3 with EXEC_SHIM_PROBE_PY which closes FD 3/4 via FD_CLOEXEC and preserves FD 5 across os.execve!
  const spawnStdio = probeLock
    ? ["ignore", "pipe", "pipe", "pipe", "pipe", probeLock.lockFd]
    : ["ignore", "pipe", "pipe", "pipe", "pipe"];
  const hasTestShimOverride =
    process.env.NODE_ENV === "test" &&
    typeof initCfg.testExecShimScriptPath === "string" &&
    initCfg.testExecShimScriptPath.length > 0;
  const needsTrustedVerify = Boolean(initCfg.trustedVerify && typeof initCfg.trustedVerify === "object");
  const innerShimArgv =
    probeLock && !hasTestShimOverride
      ? [resolvePythonBinary(initCfg), "-c", EXEC_SHIM_PROBE_PY]
      : [
          process.execPath,
          ...(needsTrustedVerify ? ["--no-warnings"] : []),
          hasTestShimOverride ? initCfg.testExecShimScriptPath : EXEC_SHIM_SCRIPT,
          ...(needsTrustedVerify ? ["--trusted-verify"] : []),
        ];
  // R10-04 (A2 #4): Apply macOS Seatbelt policy AROUND exec-shim.js at Group B spawn time so the shim
  // performs authoritative pre-exec snapshot verification INSIDE the already-applied policy and then
  // directly execve's the manifest command itself (no wrapper binary after verify)!
  const wrappedShimArgv =
    initCfg.seatbeltPolicy && process.platform === "darwin"
      ? ["/usr/bin/sandbox-exec", "-p", String(initCfg.seatbeltPolicy), ...innerShimArgv]
      : innerShimArgv;
  const shimCmdArgs = [
    "-c",
    `ulimit -t ${cpuLimitSeconds} || exit 123; exec "$@"`,
    "--",
    ...wrappedShimArgv,
  ];
  if (process.platform === "linux") {
    linuxBaselineChildrenCpuTicks = readLinuxSelfChildrenCpuTicks();
  }
  childProc = spawn("/bin/sh", shimCmdArgs, {
    cwd: initCfg.treeDir,
    env: buildShimBootEnv(childEnv),
    detached: true,
    stdio: spawnStdio,
  });
  pgidB = childProc.pid;

  // Attach status pipe (fd 4) listener BEFORE sending go so R / X / E / M / A is never missed.
  // R5-06 (A1 #7 / A2 C5): Uses the single shared status-pipe-state.mjs tracker. Drives exec_failed/refused
  // strictly from explicit pre-exec frames ('E', 'M', 'A') or missing 'R'/'X' (NO heuristic post-X signal timer).
  // H-18 stopwait S5: exact 'start' counting remains HELD; only conservative 'notified' + explicit 'exec_failed'/'refused' are logged.
  const statusStream = childProc.stdio[4];
  const statusTracker = createStatusPipeTracker();
  const redacted = Array.isArray(initCfg.redactedArgv)
    ? initCfg.redactedArgv
    : redactArgv([initCfg.command, ...(initCfg.args || [])], initCfg.knownSecrets);
  let startLogged = false;
  let execFailedLogged = false;
  let refusedLogged = false;
  let statusFinalized = false;

  let resolveStatusPipe = () => {};
  statusPipeDone = new Promise((r) => {
    resolveStatusPipe = r;
  });

  let resolveShimReady = () => {};
  let shimReadySettled = false;
  const shimReadyPromise = new Promise((r) => {
    resolveShimReady = r;
  });

  let resolvePostGo = () => {};
  let postGoSettled = false;
  const postGoPromise = new Promise((r) => {
    resolvePostGo = r;
  });

  let resolveReleaseAck = () => {};
  let releaseAckSettled = false;
  releaseAckDispatched = new Promise((r) => {
    resolveReleaseAck = r;
  });
  function markReleaseAckDispatched() {
    if (releaseAckSettled) return;
    releaseAckSettled = true;
    resolveReleaseAck();
  }

  function settleShimReady(res) {
    if (shimReadySettled) return;
    shimReadySettled = true;
    resolveShimReady(res);
  }

  function settlePostGo(res) {
    if (postGoSettled) return;
    postGoSettled = true;
    resolvePostGo(res);
  }

  function recordRefused() {
    refusedReason = "snapshot_mismatch";
    if (!refusedLogged) {
      refusedLogged = true;
      safeAppendLifecycle(initCfg, {
        kind: "refused",
        role: initCfg.role,
        goal_id: initCfg.goalId,
        task_id: initCfg.taskId,
        outbox_id: initCfg.outboxId,
        pgid: pgidB,
        reason: "snapshot_mismatch",
        source: "supervisor",
      });
    }
  }

  function recordExecFailed() {
    execFailed = true;
    if (!execFailedLogged) {
      execFailedLogged = true;
      safeAppendLifecycle(initCfg, {
        kind: "exec_failed",
        role: initCfg.role,
        goal_id: initCfg.goalId,
        task_id: initCfg.taskId,
        outbox_id: initCfg.outboxId,
        pgid: pgidB,
        source: "supervisor",
      });
    }
  }

  function recordStartConfirmed() {
    if (startLogged) return;
    startLogged = true;
    safeAppendLifecycle(initCfg, {
      kind: "start",
      role: initCfg.role,
      goal_id: initCfg.goalId,
      task_id: initCfg.taskId,
      outbox_id: initCfg.outboxId,
      pgid: pgidB,
      ...(initCfg.reviewPhase ? { phase: initCfg.reviewPhase } : {}),
      argv: redacted,
    });
  }

  function applyPostGoOutcome(outcome) {
    if (!outcome) return;
    if (outcome.ok) {
      recordStartConfirmed();
      settlePostGo({ ok: true });
    } else if (outcome.refusedReason) {
      recordRefused();
      settlePostGo(outcome);
    } else {
      recordExecFailed();
      settlePostGo(outcome);
    }
  }

  function finalizeStatusPipe() {
    if (statusFinalized) return;
    statusFinalized = true;
    // R5-06 (A1 #7 / A2 C5): Settle strictly from explicit FD 4 protocol state ('E'/'M'/'A' or missing 'R'/'X').
    // Never guess exec_failed via a signal-exit timing window after 'X' + EOF; S5 kind:"start" remains HELD.
    const outcome = statusTracker.onEof();
    if (!statusTracker.isReady()) {
      settleShimReady({ ok: false, reason: outcome.ok ? "shim_init_failed" : (outcome.reason || "shim_init_failed") });
    }
    applyPostGoOutcome(outcome);
    resolveStatusPipe();
  }

  if (statusStream) {
    statusStream.on("data", (buf) => {
      const step = statusTracker.onChunk(buf.toString("utf8"));
      if (step.ready) {
        settleShimReady({ ok: true });
      }
      if (step.postGo !== null) {
        applyPostGoOutcome(step.postGo);
      }
    });
    statusStream.once("end", () => { finalizeStatusPipe(); });
    statusStream.once("close", () => { finalizeStatusPipe(); });
    statusStream.once("error", () => {
      settleShimReady({ ok: false, reason: "status_pipe_error" });
      settlePostGo({ ok: false, execFailed: true, reason: "status_pipe_error" });
      resolveStatusPipe();
    });
  } else {
    settleShimReady({ ok: false, reason: "missing_status_pipe" });
    settlePostGo({ ok: false, execFailed: true, reason: "missing_status_pipe" });
    resolveStatusPipe();
  }

  // R22-fix: respect parent-stdout backpressure when forwarding child output. A multi-MiB child burst
  // consumed by a slow host (per-char tail redaction under CPU load) otherwise queues unbounded frames in
  // our userspace stdout buffer; the bounded pre-exit flush fallback would then process.exit(0) and truncate
  // the queued `exited` frame, so the host fails closed with group_unconfirmed on a clean L0 output kill.
  // Pausing child reads bounds the queue to one pipe buffer; after the output cutoff we keep draining
  // (discarding) so the child never blocks on a full pipe while SIGKILL is in flight.
  let childOutputPaused = false;
  function setChildOutputPaused(paused) {
    if (childOutputPaused === paused) return;
    childOutputPaused = paused;
    if (paused) {
      childProc.stdout.pause();
      childProc.stderr.pause();
    } else {
      childProc.stdout.resume();
      childProc.stderr.resume();
    }
  }
  function updateChildOutputBackpressure() {
    setChildOutputPaused(!outputLimitTriggered && process.stdout.writableNeedDrain);
  }
  process.stdout.on("drain", updateChildOutputBackpressure);
  childProc.stdout.on("data", (buf) => {
    emitBoundedOutputChunk("stdout", buf);
    updateChildOutputBackpressure();
  });
  childProc.stderr.on("data", (buf) => {
    emitBoundedOutputChunk("stderr", buf);
    updateChildOutputBackpressure();
  });

  childProc.once("exit", (code, sig) => {
    // Drain any remaining buffered child output (forwarded pre-cutoff, discarded post-cutoff).
    setChildOutputPaused(false);
    void (async () => {
      // Allow FD 4 status pipe ('X' + EOF or 'X' + 'E') to finish draining before falling back on exit
      await Promise.race([statusPipeDone, new Promise((r) => setTimeout(r, 150))]);
      if (!shimReadySettled) {
        settleShimReady({ ok: false, reason: `shim_exited_before_ready_${String(code ?? sig)}` });
      }
      if (!postGoSettled) {
        settlePostGo({ ok: false, execFailed: true, reason: `shim_exited_${String(code ?? sig)}` });
      }
      await handleMainChildExit(code, sig);
    })();
  });

  // Wait for exec-shim readiness ('R') BEFORE reading sub-second leader_start and recording worker.pid/notified/go,
  // so immediate pre-exec failures (e.g. ulimit -t exit 123) surface execFailed cleanly without losing childProc exit handling!
  const shimReady = await Promise.race([
    shimReadyPromise,
    new Promise((r) => setTimeout(() => r({ ok: false, reason: "shim_ready_timeout" }), 5000)),
  ]);
  if (!shimReady || !shimReady.ok) {
    try {
      childProc.stdio[3]?.end();
    } catch {
      // ignore close race
    }
    recordExecFailed();
    sendFrame({
      type: "start_failed",
      execFailed: true,
      reason: (shimReady && shimReady.reason) || "shim_init_failed",
    });
    markReleaseAckDispatched();
    if (pgidB && isGroupAlive(pgidB)) {
      const curStart = readOsProcessStartTime(childProc.pid, initCfg.pythonBinary);
      if (isSubsecondStartToken(curStart)) {
        leaderStartTime = curStart;
        kernelLeaderStartTime = curStart;
      }
      sendSignalToGroupB("SIGKILL");
    }
    return;
  }

  // R25-02: the shim is alive and paused on FD 3, but Group B identity is not verified yet.
  // A test can stop in this window. `go` must stay closed if stopping has already begun.
  await waitPausePoint(initCfg, "launcher.before_group_b_identity");
  if (releaseStoppedBeforeGo()) return;

  // R11-03 / R12-01 (A1 C1, C2; A2 #2, #6): Read authoritative sub-second Group B leader identity (and arm
  // kernel kqueue NOTE_TRACK descendant custody watcher on Darwin) while exec-shim is guaranteed alive and paused
  // at the FD 3 gate. If unavailable, close FD 3 so exec-shim exits cleanly on EOF (ZERO blind -pgid SIGKILL!)
  // and abort BEFORE writing worker.pid, notified, or go!
  let leaderStart = "unavailable";
  if (process.platform === "darwin") {
    const custody = await startDarwinCustodyWatcher(initCfg, childProc.pid);
    if (custody.ok && isSubsecondStartToken(custody.leaderStart)) {
      leaderStart = custody.leaderStart;
      custodyArmed = true;
    }
  } else {
    leaderStart = readOsProcessStartTime(childProc.pid, initCfg.pythonBinary);
    if (isSubsecondStartToken(leaderStart)) {
      if (await startLinuxCustodyTracking(initCfg, childProc.pid, leaderStart)) {
        custodyArmed = true;
      } else {
        leaderStart = "unavailable";
      }
    }
  }
  if (!isSubsecondStartToken(leaderStart) || !custodyArmed) {
    await drainAndStopCustodyWatcher(40);
    try {
      childProc.stdio[3]?.end();
      childProc.stdio[3]?.destroy?.();
    } catch {
      // ignore close race
    }
    refusedReason = "subsecond_identity_unavailable";
    sendFrame({
      type: "start_failed",
      refusedReason: "subsecond_identity_unavailable",
    });
    markReleaseAckDispatched();
    return;
  }
  leaderStartTime = leaderStart;
  kernelLeaderStartTime = leaderStart;

  // R14-05 (A1 C5, A2 #6): Pre-reserve fixed-size identity-bound <metaDir>/l0-breach.json (`state:"none"`)
  // BEFORE writing worker.pid, notified, and `go` so L0 breaches can overwrite in place without creating
  // new directory entries/temp files and recovery can distinguish "none" from write-failure/missing!
  let l0BreachReserved = false;
  if (initCfg.role === "worker") {
    try {
      preReserveSupervisorL0Breach(initCfg);
      l0BreachReserved = true;
    } catch {
      await drainAndStopCustodyWatcher(40);
      try {
        childProc.stdio[3]?.end();
        childProc.stdio[3]?.destroy?.();
      } catch {
        // ignore close race
      }
      refusedReason = "l0_breach_reserve_failed";
      sendFrame({
        type: "start_failed",
        refusedReason: "l0_breach_reserve_failed",
      });
      markReleaseAckDispatched();
      return;
    }
  }

  // Record group B pid strictly BEFORE notified & gate byte on fd 3 (R45a, D-1)
  const pidFileName = initCfg.role === "review" ? "review.pid" : "worker.pid";
  const pidPath = path.join(initCfg.metaDir, pidFileName);
  const effectiveWriteConfinement = initCfg.writeConfinement === "seatbelt" ? "seatbelt" : "none";
  fsyncFileAndDir(
    pidPath,
    JSON.stringify({
      goal_id: initCfg.goalId,
      pgid_B: pgidB,
      leader_pid: childProc.pid,
      leader_start: leaderStart,
      outbox_id: initCfg.outboxId,
      custody_armed: true,
      write_confinement: effectiveWriteConfinement,
      ...(l0BreachReserved ? { l0_breach_reserved: true } : {}),
    }),
    initCfg.dataDir,
  );

  // Update exclusive probe lock with pgid_B + leader_start BEFORE notified & go; handover failure MUST refuse release (R3-4 / R4-5)
  if (probeLock) {
    try {
      updateProbeLockHandover(initCfg, probeLock, pgidB, myLauncherStartTime, leaderStart);
    } catch {
      if (l0BreachReserved) {
        persistSupervisorL0Clean(initCfg);
      }
      await drainAndStopCustodyWatcher(40);
      try {
        childProc.stdio[3]?.end();
        childProc.stdio[3]?.destroy?.();
      } catch {
        // ignore close race
      }
      refusedReason = "probe_lock_handover_failed";
      sendFrame({
        type: "start_failed",
        refusedReason: "probe_lock_handover_failed",
      });
      markReleaseAckDispatched();
      return;
    }
  }

  // Test pause point: launcher.after_pid_record (strictly before notified & go)
  await waitPausePoint(initCfg, "launcher.after_pid_record");
  // R24-02: a stop that arrived during the pause must not resume into notified / go.
  if (releaseStoppedBeforeGo()) return;

  // S5: append & fsync conservative kind: "notified" STRICTLY BEFORE writing go to fd 3; kind: "start" is recorded after confirmed execve.
  if (releaseStoppedBeforeGo()) return;
  appendLifecycle(
    initCfg,
    {
      kind: "notified",
      role: initCfg.role,
      goal_id: initCfg.goalId,
      task_id: initCfg.taskId,
      outbox_id: initCfg.outboxId,
      pgid: pgidB,
      argv: redacted,
      source: "supervisor",
    },
    { fsync: true },
  );

  if (releaseStoppedBeforeGo()) return;
  goEmitted = true;
  const gatePipe = childProc.stdio[3];
  gatePipe.write(
    JSON.stringify({
      go: true,
      command: initCfg.command,
      args: initCfg.args,
      cwd: initCfg.treeDir,
      env: childEnv,
      trustedPath: getHostTrustedPath(),
      trustedVerify: initCfg.trustedVerify
        ? {
            ...initCfg.trustedVerify,
            scratchDir: initCfg.trustedVerify.scratchDir || initCfg.tempDir,
          }
        : null,
    }) + "\n",
  );
  gatePipe.end();

  // R7-03 / R12-02 (A1 #3, A2 #5 / C6-TR-10 / D-3): Validate workerTimeoutMs strictly and start wall-clock
  // deadline and L0 observation immediately when `go` is written!
  // Internal startLauncher callers may pass workerTimeoutMs === 0 to disable wall-clock timeout
  // (public runCommandInSandbox / runTrustedCommand strictly reject timeout_ms / timeoutMs <= 0 beforehand).
  if (initCfg.workerTimeoutMs !== undefined && initCfg.workerTimeoutMs !== 0) {
    const rawTo = initCfg.workerTimeoutMs;
    if (typeof rawTo !== "number" || !Number.isFinite(rawTo) || rawTo < 1 || rawTo > 2147483647) {
      forceStopGroupBWithRetry("invalid_worker_timeout");
      return;
    }
    const scale = process.env.NODE_ENV === "test" && initCfg.testTimeScale > 0 ? initCfg.testTimeScale : 1;
    const ms = Math.max(10, Math.min(2147483647, Math.round(rawTo / scale)));
    wallclockTimer = setTimeout(() => {
      if (finishing) return;
      wallclockTimedOut = true;
      forceStopGroupBWithRetry("wallclock_sigkill_unconfirmed");
    }, ms);
  }

  // L0 observation poll every 250 ms (non-blocking bounded async ps with explicit error counting)
  const l0 = initCfg.l0Config || {};
  const maxCpu = l0.cpuSeconds ?? 600;
  const maxRss = l0.rssMib ?? 1024;
  const maxPids = l0.pids ?? 64;
  const maxDisk = l0.diskMib ?? 50;
  const psBinary = typeof initCfg.psBinary === "string" && initCfg.psBinary.length > 0 ? initCfg.psBinary : "/bin/ps";
  const maxConsecutivePsErrors = Math.max(1, Math.floor(Number(l0.maxConsecutivePsErrors ?? 12)));
  let consecutivePsErrors = 0;

  function recordPsSampleFailure(errMsg) {
    l0SampleErrors += 1;
    consecutivePsErrors += 1;
    sendFrame({ type: "l0_sample_error", error: errMsg });
    // Consecutive ps sampling failures trigger a bounded stop rather than losing L0 supervision indefinitely (R2-7 / Auditor1 #7)
    if (consecutivePsErrors >= maxConsecutivePsErrors && !finishing) {
      forceStopGroupBWithRetry("l0_ps_errors_unconfirmed");
    }
  }

  function sampleKernelGroupCpu(currentPgid) {
    if (finishing || !pgidB) return;
    if (process.platform === "linux") {
      const sec = readLinuxGroupCpuSeconds(currentPgid);
      if (sec !== null) {
        if (sec > maxObservedKernelCpuSec) maxObservedKernelCpuSec = sec;
        if (sec > maxCpu + 0.15) {
          triggerL0Kill("cpu", Math.max(maxCpu, Math.ceil(sec)), maxCpu);
        }
      }
      return;
    }
    if (process.platform === "darwin") {
      // R10-01: Avoid python3 subprocess storm for normal workers (maxCpu > 10) where ps already monitors CPU;
      // only run optional libSystem CPU probe when maxCpu <= 10 (tight CPU budget) or ps failed, with 1200ms timeout.
      if (maxCpu > 10 && consecutivePsErrors === 0) return;
      if (kernelCpuInFlight) return;
      kernelCpuInFlight = true;
      try {
        kernelCpuChild = execFile(
          resolvePythonBinary(initCfg),
          ["-c", DARWIN_GROUP_CPU_PY, String(currentPgid)],
          {
            encoding: "utf8",
            env: { TZ: "UTC", LC_ALL: "C", PATH: "/usr/bin:/bin" },
            timeout: 1200,
            killSignal: "SIGKILL",
          },
          (err, stdout) => {
            kernelCpuInFlight = false;
            kernelCpuChild = null;
            if (finishing || !pgidB || err || !stdout) return;
            const sec = Number(stdout.trim());
            if (!Number.isFinite(sec) || sec < 0) return;
            if (sec > maxObservedKernelCpuSec) maxObservedKernelCpuSec = sec;
            if (sec > maxCpu + 0.15) {
              triggerL0Kill("cpu", Math.max(maxCpu, Math.ceil(sec)), maxCpu);
            }
          },
        );
      } catch {
        kernelCpuInFlight = false;
        kernelCpuChild = null;
      }
    }
  }

  function runL0SampleTick() {
    if (finishing || !pgidB) return;
    // 1. Bounded disk check on treeDir
    const disk = measureBoundedDiskMib(initCfg.treeDir);
    if (disk.exceededEntries) {
      triggerL0Kill("disk", disk.entries, MAX_DISK_WALK_ENTRIES);
      return;
    }
    if (disk.mib > maxDisk) {
      triggerL0Kill("disk", Math.ceil(disk.mib), maxDisk);
      return;
    }
    // 1b. Independent kernel CPU check (works even when SIGXCPU is ignored or psBinary fails/returns 0 CPU)
    sampleKernelGroupCpu(pgidB);
    // 2. Non-overlapping bounded async ps group check (NEVER blocks wallclock/stop timers!)
    if (psInFlight) return;
    psInFlight = true;
    const currentPgid = pgidB;
    try {
      psChild = execFile(
        psBinary,
        ["-axo", "pid,pgid,time,rss"],
        {
          encoding: "utf8",
          env: { TZ: "UTC", LC_ALL: "C", PATH: "/usr/bin:/bin" },
          timeout: 1000,
          killSignal: "SIGKILL",
        },
        (err, stdout) => {
          psInFlight = false;
          psChild = null;
          if (finishing || !pgidB) return;
          if (err || !stdout) {
            recordPsSampleFailure(err ? err.message : "empty ps output");
            return;
          }
          consecutivePsErrors = 0;
          const ps = parsePsGroupOutput(stdout, currentPgid);
          if (ps.cpuSeconds > maxCpu) {
            triggerL0Kill("cpu", Math.ceil(ps.cpuSeconds), maxCpu);
            return;
          }
          if (ps.rssMib > maxRss) {
            triggerL0Kill("memory", Math.ceil(ps.rssMib), maxRss);
            return;
          }
          if (ps.pids > maxPids) {
            triggerL0Kill("pids", ps.pids, maxPids);
          }
        },
      );
    } catch (syncErr) {
      psInFlight = false;
      psChild = null;
      recordPsSampleFailure(syncErr instanceof Error ? syncErr.message : String(syncErr));
    }
  }

  l0PollTimer = setInterval(runL0SampleTick, 150);

  // Wait for exec-shim post-go outcome ('X' + FD4 EOF vs 'E' / 'M' / 'A' / early exit) before announcing 'started' (R3-5)
  const postGo = await Promise.race([
    postGoPromise,
    new Promise((r) => setTimeout(() => r({ ok: false, execFailed: true, reason: "shim_post_go_timeout" }), 3000)),
  ]);
  if (postGo && postGo.refusedReason) {
    recordRefused();
    if (!releaseAckSettled) {
      sendFrame({ type: "start_failed", refusedReason: postGo.refusedReason });
      markReleaseAckDispatched();
    }
    if (pgidB && isGroupAlive(pgidB)) {
      forceStopGroupBWithRetry("post_go_failed_unconfirmed");
    }
    return;
  }
  if (postGo && postGo.ok && !wallclockTimedOut && !l0Exceeded) {
    if (!releaseAckSettled) {
      sendFrame({
        type: "started",
        pgid: pgidB,
        leader_pid: childProc.pid,
        leader_start: leaderStart,
      });
      markReleaseAckDispatched();
    }
    return;
  }
  if (finishing) {
    if (!releaseAckSettled) {
      sendFrame({
        type: "start_failed",
        ...(refusedReason ? { refusedReason } : {}),
        reason: wallclockTimedOut
          ? "wallclock_timeout"
          : l0Exceeded
            ? `l0_${l0Exceeded.resource}`
            : "exited_before_started",
      });
      markReleaseAckDispatched();
    }
    return;
  }
  if (!postGo || !postGo.ok) {
    recordExecFailed();
    sendFrame({
      type: "start_failed",
      execFailed: true,
      reason: (postGo && postGo.reason) || "exec_failed",
    });
    markReleaseAckDispatched();
    if (pgidB && isGroupAlive(pgidB)) {
      forceStopGroupBWithRetry("post_go_failed_unconfirmed");
    }
    return;
  }
}

let parentPipeEofHandling = false;
let irreversibleStop = false;

function closeGoReleasePipe() {
  const gate = childProc && childProc.stdio ? childProc.stdio[3] : null;
  if (!gate) return;
  try { gate.end(); } catch { /* ignore close race */ }
  try {
    if (typeof gate.destroy === "function") gate.destroy();
  } catch { /* ignore close race */ }
}

// R24-02: abort and output-pipe EPIPE/disconnect share ONE irreversible stop. The go pipe is closed
// immediately. Duplicate entry must not call clearTimers() — handleParentPipeEof's first entry keeps
// the watchdog and Linux trace poll until cleanup is confirmed empty.
function killSpawnedGroupBeforeGo() {
  if (goEmitted || !childProc || !childProc.pid) return;
  // R26-02: pgidB is assigned to child.pid at spawn, before leader_start exists.
  // The pre-identity shim is reaped only through the direct child handle. A group
  // signal requires verified leader_start ownership and the audited signal path.
  try { childProc.kill("SIGKILL"); } catch { /* ignore */ }
  if (!isSubsecondStartToken(kernelLeaderStartTime)) return;
  sendSignalToGroupB("SIGKILL");
}

function beginIrreversibleStop() {
  if (!irreversibleStop) {
    irreversibleStop = true;
    closeGoReleasePipe();
    killSpawnedGroupBeforeGo();
  }
  void handleParentPipeEof();
}

function releaseStoppedBeforeGo() {
  if (!irreversibleStop) return false;
  closeGoReleasePipe();
  void handleParentPipeEof();
  return true;
}

async function handleParentPipeEof() {
  if (parentPipeEofHandling) return;
  parentPipeEofHandling = true;
  if (!released || !pgidB) {
    if (custodyWatcher && custodyWatcher.exitCode === null) {
      killCustodyWatcherProcess(custodyWatcher);
      custodyWatcher = null;
      custodyWatcherPid = null;
    }
    if (initCfg) {
      releaseProbeLock(probeLock, initCfg.outboxId);
      probeLock = null;
    }
    process.exit(0);
    return;
  }
  // R7-02 / R8-01 / R13-02 (A2 C2, #5): Share ONE single <1000ms monotonic deadline across Group B reap,
  // descendant reap, watchdog wait, and lifecycle flush (ZERO serial 850+350+120+80 blowup)!
  const eofDeadlineMono = activeStopDeadlineMono ?? (monotonicMs() + 900);
  const groupBSubDeadline = Math.min(eofDeadlineMono, monotonicMs() + 600);
  if (finishing) {
    await reapGroupBToEsrch(Math.max(50, groupBSubDeadline - monotonicMs()), {
      deadlineMonoMs: groupBSubDeadline,
      preferKernelOs: true,
      immediateWatchdog: true,
    });
    await reapTrackedDescendants(Math.max(0, eofDeadlineMono - monotonicMs()), {
      deadlineMonoMs: eofDeadlineMono,
    });
    return;
  }
  finishing = true;
  clearTimers({ keepWatchdog: true, keepCustodyPoll: true });
  // R22-02: boot the lifecycle I/O worker BEFORE the reap so its startup never lands inside the EOF flush bound.
  lifecycleIo.ensureWorker();
  const groupBConfirmed = await reapGroupBToEsrch(Math.max(50, groupBSubDeadline - monotonicMs()), {
    deadlineMonoMs: groupBSubDeadline,
    preferKernelOs: true,
    immediateWatchdog: true,
  });
  const descConfirmed = await reapTrackedDescendants(Math.max(0, eofDeadlineMono - monotonicMs()), {
    deadlineMonoMs: eofDeadlineMono,
  });
  const confirmed = groupBConfirmed && descConfirmed;
  const wdRemMs = Math.min(100, Math.max(0, eofDeadlineMono - monotonicMs()));
  if (wdRemMs > 0 && !nodeSentSigkill && sigkillWatchdog && sigkillWatchdog.exitCode === null) {
    const activeWd = sigkillWatchdog;
    await Promise.race([
      new Promise((r) => activeWd.once("exit", r)),
      new Promise((r) => setTimeout(r, wdRemMs)),
    ]);
  }
  if (!pgidB || !isGroupAlive(pgidB)) {
    cancelSigkillWatchdog();
  }
  // The reap SIGKILLs the leader. Wait for its exit event to queue source:process before we flush.
  // A missing event is an incomplete audit, not a clean supervisor-only exit.
  await Promise.race([
    processExitAuditDone,
    new Promise((resolve) => setTimeout(resolve, 400)),
  ]);
  if (!processExitAudited) {
    lifecycleFlushIncomplete = true;
    persistLifecycleAuditMissing(initCfg);
  }
  if (confirmed) {
    if (!l0Exceeded && initCfg.role === "worker") {
      persistSupervisorL0Clean(initCfg);
    }
    safeAppendLifecycleAsync(initCfg, {
      kind: "exit",
      role: initCfg.role,
      goal_id: initCfg.goalId,
      task_id: initCfg.taskId,
      outbox_id: initCfg.outboxId,
      pgid: pgidB,
      exit_code: processExitCode,
      signal: processExitSignal ?? "SIGKILL",
      source: "supervisor",
    });
    releaseProbeLock(probeLock, initCfg.outboxId);
    probeLock = null;
  }
  // R20-05 (A2 #5) + R22-02: durable lifecycle barrier BEFORE the EOF exit, so a parent-pipe EOF never drops
  // the verified stop signal evidence nor the supervisor exit row (mirrors handleMainChildExit).
  await flushQueuedLifecycleRows(
    Math.min(PENDING_LIFECYCLE_FLUSH_BOUND_MS, Math.max(50, eofDeadlineMono - monotonicMs())),
  );
  if (lifecycleFlushIncomplete || !processExitAudited) {
    lifecycleFlushIncomplete = true;
    persistLifecycleAuditMissing(initCfg);
  }
  // Parent disconnect owns this frame. Do not claim groupEmptyConfirmed: a go-sent / pre-started
  // abort can reap the shim while a detached worker is still starting (R23-02). The host must reclaim
  // by kernel state. The process-sourced row and lifecycleFlushIncomplete are still delivered.
  await deliverExitedFrame({
    type: "exited",
    exitCode: processExitCode,
    signal: processExitSignal ?? "SIGKILL",
    groupEmptyConfirmed: false,
    wallclockTimedOut,
    outputTruncated: outputLimitTriggered,
    l0Exceeded,
    l0SampleErrors,
    execFailed,
    refusedReason,
  });
}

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
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (msg.type === "init" && !initCfg) {
      const SAFE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
      const isSafeInitId = (v) =>
        typeof v === "string" && SAFE_ID_RE.test(v) && v !== "." && v !== ".." && !v.includes("..");
      if (
        !isSafeInitId(msg.outboxId) ||
        (msg.taskId !== undefined && !isSafeInitId(msg.taskId)) ||
        (msg.goalId !== undefined && !isSafeInitId(msg.goalId))
      ) {
        process.stderr.write("launcher init failed: invalid process identifier\n");
        process.exit(1);
      }
      initCfg = msg;
      custodyHmacKey =
        typeof msg.custodyHmacKey === "string" && /^[0-9a-f]{64}$/i.test(msg.custodyHmacKey)
          ? msg.custodyHmacKey.toLowerCase()
          : randomBytes(32).toString("hex");
      try {
        const launcherStart = readOsProcessStartTime(process.pid, initCfg.pythonBinary);
        if (!isSubsecondStartToken(launcherStart)) {
          throw new Error(`subsecond_identity_unavailable: launcher_start=${JSON.stringify(launcherStart)}`);
        }
        myLauncherStartTime = launcherStart;
        probeLock = acquireProbeLock(initCfg, launcherStart);
        fsyncFileAndDir(
          path.join(initCfg.metaDir, "launcher.json"),
          JSON.stringify({
            goal_id: initCfg.goalId,
            launcher_pid: process.pid,
            launcher_start: launcherStart,
            pgid_A: process.pid,
            outbox_id: initCfg.outboxId,
            write_confinement: initCfg.writeConfinement === "seatbelt" ? "seatbelt" : "none",
          }),
          initCfg.dataDir,
        );
        sendFrame({
          type: "ready",
          launcher_pid: process.pid,
          launcher_start: launcherStart,
          pgid_A: process.pid,
        });
      } catch (initErr) {
        process.stderr.write(`launcher init failed: ${initErr instanceof Error ? initErr.message : String(initErr)}\n`);
        process.exit(1);
      }
    } else if (msg.type === "release") {
      void handleRelease();
    } else if (msg.type === "abort") {
      // R24-02: do not clearTimers() here. Duplicate abort must leave the watchdog and trace poll
      // armed until handleParentPipeEof confirms the kernel group is empty.
      beginIrreversibleStop();
    } else if (msg.type === "stop") {
      if (typeof msg.deadlineMonoMs === "number" && Number.isFinite(msg.deadlineMonoMs)) {
        activeStopDeadlineMono =
          activeStopDeadlineMono === null ? msg.deadlineMonoMs : Math.min(activeStopDeadlineMono, msg.deadlineMonoMs);
      }
      // R25-02: a stop before `go` locks the release pipe immediately, even when Group B
      // identity is not verified yet. handleRelease must not resume into notified / go.
      if (!goEmitted) {
        beginIrreversibleStop();
      } else {
        startStopGrace(Number(msg.graceMs ?? 5000));
      }
    } else if (msg.type === "shorten_grace") {
      shortenStopGrace(Number(msg.graceMs ?? 2000));
    }
  }
});

process.stdin.on("end", () => {
  beginIrreversibleStop();
});
process.stdin.on("close", () => {
  beginIrreversibleStop();
});

// R23-02 (A2 #2): async EPIPE on the launcher's OWN output pipes (host exited and closed the read ends
// while the child is still writing) is an 'error' event, NOT a synchronous throw — the try/catch in
// sendFrame cannot catch it. Without a listener the launcher dies with exit 1 before the stop watchdog
// runs, losing the <1s parent-disconnect Group-B cleanup. Route stdout & stderr pipe errors into the
// same idempotent reclaim path used for stdin EOF.
function handleOutputPipeError(err) {
  const code = err && err.code;
  if (code === "EPIPE" || code === "ERR_STREAM_DESTROYED" || code === "ECONNRESET" || code === "EOF") {
    beginIrreversibleStop();
  }
}
process.stdout.on("error", handleOutputPipeError);
process.stderr.on("error", handleOutputPipeError);
