// Real ProcessControl adapter (design §3.3, §4, D-3, R45).
// All ps output parsing is encapsulated in this anti-corruption layer.
// NOTE: Group A (launcher.json) signalling & handover (Q-r4b3-01 / 4b2-C1) is intentionally HELD.
import { execFile } from "node:child_process";
import fs from "node:fs";
import { isSubsecondStartTime, parseProcStatStartTicks } from "../../domain/process-identity.js";
import type {
  GroupStats,
  ProcIdentity,
  ProcessControl,
  ProcessSignal,
  ScanBudgetOptions,
  ScannedProcess,
} from "../../ports/process-control.js";

export { isSubsecondStartTime, parseProcStatStartTicks };

export class ProcessScanError extends Error {
  readonly code = "PROCESS_SCAN_FAILED";
  constructor(message: string) {
    super(message);
    this.name = "ProcessScanError";
  }
}

export interface PsRow {
  readonly pid: number;
  readonly pgid: number;
  readonly uid?: number;
  readonly startTime: string;
  readonly cpuSeconds: number;
  readonly rssMib: number;
  readonly command: string;
}

export type ReadProcEnvResult =
  | { readonly ok: true; readonly envText: string }
  | { readonly ok: false; readonly vanished?: boolean };

export interface ProcessSystemOps {
  readonly platform: "darwin" | "linux";
  readonly currentUid?: number;
  runPs(timeoutMs?: number): Promise<string>;
  readProcEnv(pid: number, timeoutMs?: number): Promise<ReadProcEnvResult>;
  readProcEnvs?(pids: readonly number[], timeoutMs?: number): Promise<Map<number, ReadProcEnvResult>>;
  readProcStartTime?(pid: number): Promise<string | null>;
  readProcStartTimes?(pids: readonly number[], timeoutMs?: number): Promise<Map<number, string>>;
  readProcIdentity?(pid: number, timeoutMs?: number): Promise<ProcIdentity | null>;
  scanGroupFast?(pgid: number, outboxId: string, timeoutMs?: number): Promise<ScannedProcess[] | null>;
  scanByOutboxFast?(
    outboxId: string,
    targetPgids: readonly number[] | null,
    effectiveUid: number | undefined,
    timeoutMs?: number,
  ): Promise<ScannedProcess[] | null>;
  killGroup(pgid: number, signal: ProcessSignal | 0): void;
  killPid?(pid: number, signal: ProcessSignal | 0): void;
  isPidZombie?(pid: number): Promise<boolean> | boolean;
}

const MINIMAL_PS_ENV: Record<string, string> = {
  TZ: "UTC",
  LC_ALL: "C",
  PATH: "/usr/bin:/bin",
};

const DARWIN_BATCH_START_TIMES_PY = `
import ctypes, json, struct, sys
lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
out = {}
buf = ctypes.create_string_buffer(136)
for arg in sys.argv[1:]:
    try:
        pid = int(arg)
    except Exception:
        continue
    n = lib.proc_pidinfo(pid, 3, ctypes.c_uint64(0), buf, 136)
    if n >= 136:
        sec, usec = struct.unpack_from("<QQ", buf.raw, 120)
        if sec > 0:
            out[str(pid)] = f"{sec}.{usec:06d}"
print(json.dumps(out))
`;

const DARWIN_IS_ZOMBIE_PY = `
import ctypes, struct, sys
lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
buf = ctypes.create_string_buffer(136)
try:
    pid = int(sys.argv[1])
except Exception:
    print("A")
    sys.exit(0)
n = lib.proc_pidinfo(pid, 3, ctypes.c_uint64(0), buf, 136)
if n < 136:
    print("G")
    sys.exit(0)
status = struct.unpack_from("<I", buf.raw, 4)[0]
print("Z" if status == 5 else "A")
`;

const DARWIN_PROC_IDENTITY_PY = `
import ctypes, json, struct, sys
lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
buf = ctypes.create_string_buffer(136)
try:
    pid = int(sys.argv[1])
except Exception:
    print("null")
    sys.exit(0)
n = lib.proc_pidinfo(pid, 3, ctypes.c_uint64(0), buf, 136)
if n >= 136:
    pgid = struct.unpack_from("<I", buf.raw, 100)[0]
    sec, usec = struct.unpack_from("<QQ", buf.raw, 120)
    if sec > 0 and pgid > 0:
        print(json.dumps({"startTime": f"{sec}.{usec:06d}", "pgid": pgid}))
        sys.exit(0)
print("null")
`;

const DARWIN_BATCH_ENVS_PY = `
import ctypes, json, struct, sys, time
lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
bsd = ctypes.create_string_buffer(136)
reusable_buf = ctypes.create_string_buffer(65536)
out = {}
def read_env(pid):
    mib = (ctypes.c_int * 3)(1, 49, pid)
    raw = None
    sz = ctypes.c_size_t(65536)
    ctypes.set_errno(0)
    if lib.sysctl(mib, 3, reusable_buf, ctypes.byref(sz), None, 0) == 0 and sz.value > 4:
        raw = reusable_buf.raw[:sz.value]
    elif ctypes.get_errno() == 12:
        for cap in (262144, 1048576):
            sz = ctypes.c_size_t(cap)
            buf = ctypes.create_string_buffer(cap)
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
    entries = []
    while pos < len(raw):
        if raw[pos] == 0:
            pos += 1
            continue
        nul = raw.find(b"\\x00", pos)
        if nul == -1:
            part = raw[pos:]
            pos = len(raw)
        else:
            part = raw[pos:nul]
            pos = nul + 1
        if part:
            entries.append(part.decode("utf-8", errors="replace"))
    return "\\x00" + "\\x00".join(entries) + "\\x00"
retry_pids = []
for arg in sys.argv[1:]:
    try:
        pid = int(arg)
    except Exception:
        continue
    env_text = read_env(pid)
    if env_text is not None:
        out[str(pid)] = {"ok": True, "env": env_text}
    else:
        n = lib.proc_pidinfo(pid, 3, ctypes.c_uint64(0), bsd, 136)
        status = struct.unpack_from("<I", bsd.raw, 4)[0] if n >= 136 else 0
        if n >= 136 and status != 5:
            retry_pids.append(pid)
        else:
            out[str(pid)] = {"ok": False, "vanished": True}
if retry_pids:
    time.sleep(0.01)
    for pid in retry_pids:
        env_text = read_env(pid)
        if env_text is not None:
            out[str(pid)] = {"ok": True, "env": env_text}
        else:
            n = lib.proc_pidinfo(pid, 3, ctypes.c_uint64(0), bsd, 136)
            status = struct.unpack_from("<I", bsd.raw, 4)[0] if n >= 136 else 0
            alive = n >= 136 and status != 5
            out[str(pid)] = {"ok": False, "vanished": not alive}
print(json.dumps(out))
`;

const DARWIN_SCAN_GROUP_PY = `
import ctypes, json, os, struct, sys
pgid = int(sys.argv[1])
lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
lib.proc_listpids.argtypes = [ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_int]
lib.proc_listpids.restype = ctypes.c_int
nbytes = lib.proc_listpids(2, pgid, None, 0)
if nbytes <= 0:
    print("[]")
    sys.exit(0)
cap = max(nbytes * 2, 1024)
pbuf = (ctypes.c_int32 * (cap // 4))()
got = lib.proc_listpids(2, pgid, pbuf, cap)
if got <= 0:
    print("[]")
    sys.exit(0)
bsd = ctypes.create_string_buffer(136)
reusable_buf = ctypes.create_string_buffer(32768)
def read_cmd_and_env(pid, fallback):
    mib = (ctypes.c_int * 3)(1, 49, pid)
    raw = None
    sz = ctypes.c_size_t(32768)
    ctypes.set_errno(0)
    if lib.sysctl(mib, 3, reusable_buf, ctypes.byref(sz), None, 0) == 0 and sz.value > 4:
        raw = reusable_buf.raw[:sz.value]
    elif ctypes.get_errno() == 12:
        for buf_cap in (131072, 1048576):
            sz = ctypes.c_size_t(buf_cap)
            buf = ctypes.create_string_buffer(buf_cap)
            ctypes.set_errno(0)
            if lib.sysctl(mib, 3, buf, ctypes.byref(sz), None, 0) == 0 and sz.value > 4:
                raw = buf.raw[:sz.value]
                break
            if ctypes.get_errno() != 12:
                break
    if raw is None or len(raw) < 4:
        return (fallback, None)
    argc = struct.unpack_from("<i", raw, 0)[0]
    if argc < 0 or argc > 100000:
        return (fallback, None)
    pos = 4
    nul = raw.find(b"\\x00", pos)
    if nul == -1:
        return (fallback, None)
    pos = nul + 1
    while pos < len(raw) and raw[pos] == 0:
        pos += 1
    args = []
    for _ in range(argc):
        nul = raw.find(b"\\x00", pos)
        if nul == -1:
            return (fallback, None)
        args.append(raw[pos:nul].decode("utf-8", errors="replace").replace("\\n", " "))
        pos = nul + 1
    cmd = " ".join(p for p in args if p).strip() or fallback
    entries = []
    while pos < len(raw):
        if raw[pos] == 0:
            pos += 1
            continue
        nul = raw.find(b"\\x00", pos)
        if nul == -1:
            part = raw[pos:]
            pos = len(raw)
        else:
            part = raw[pos:nul]
            pos = nul + 1
        if part:
            entries.append(part.decode("utf-8", errors="replace"))
    return (cmd, "\\x00" + "\\x00".join(entries) + "\\x00")
out = []
seen = set()
for i in range(got // 4):
    pid = int(pbuf[i])
    if pid <= 0 or pid in seen:
        continue
    seen.add(pid)
    if lib.proc_pidinfo(pid, 3, ctypes.c_uint64(0), bsd, 136) < 136:
        continue
    uid = struct.unpack_from("<I", bsd.raw, 20)[0]
    actual_pgid = struct.unpack_from("<I", bsd.raw, 100)[0]
    if actual_pgid != pgid:
        continue
    sec, usec = struct.unpack_from("<QQ", bsd.raw, 120)
    start_str = f"{sec}.{usec:06d}" if sec > 0 else "unavailable"
    comm = bsd.raw[48:64].split(b"\\x00", 1)[0].decode("utf-8", errors="replace") or "proc"
    cmd, env_text = read_cmd_and_env(pid, comm)
    if env_text is not None:
        out.append({"pid": pid, "pgid": actual_pgid, "uid": uid, "startTime": start_str, "command": cmd, "envOk": True, "envText": env_text})
    else:
        alive = lib.proc_pidinfo(pid, 3, ctypes.c_uint64(0), bsd, 136) >= 136
        if alive:
            out.append({"pid": pid, "pgid": actual_pgid, "uid": uid, "startTime": start_str, "command": cmd, "envOk": False, "envText": ""})
print(json.dumps(out))
`;

const DARWIN_LIST_PROCS_PY = `
import ctypes, os, struct, sys, time
self_pid = os.getpid()
self_uid = os.getuid()
lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
lib.proc_listpids.argtypes = [ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_int]
lib.proc_listpids.restype = ctypes.c_int
nbytes = lib.proc_listpids(1, 0, None, 0)
if nbytes <= 0:
    sys.exit(1)
cap = max(nbytes * 2, 4096)
pbuf = (ctypes.c_int32 * (cap // 4))()
got = lib.proc_listpids(1, 0, pbuf, cap)
if got <= 0:
    sys.exit(1)
print("  PID  PGID   UID STARTED                        TIME    RSS COMMAND")
bsd = ctypes.create_string_buffer(136)
def read_cmd(pid, fallback):
    mib = (ctypes.c_int * 3)(1, 49, pid)
    sz = ctypes.c_size_t(16384)
    abuf = ctypes.create_string_buffer(16384)
    if lib.sysctl(mib, 3, abuf, ctypes.byref(sz), None, 0) != 0 or sz.value <= 4:
        return fallback
    raw = abuf.raw[:sz.value]
    argc = struct.unpack_from("<i", raw, 0)[0]
    if argc <= 0 or argc > 1000:
        return fallback
    pos = 4
    nul = raw.find(b"\\x00", pos)
    if nul == -1:
        return fallback
    pos = nul + 1
    while pos < len(raw) and raw[pos] == 0:
        pos += 1
    parts = []
    for _ in range(argc):
        nul = raw.find(b"\\x00", pos)
        if nul == -1:
            break
        parts.append(raw[pos:nul].decode("utf-8", errors="replace").replace("\\n", " "))
        pos = nul + 1
    cmd = " ".join(p for p in parts if p).strip()
    return cmd if cmd else fallback
seen = set()
for i in range(got // 4):
    pid = int(pbuf[i])
    if pid <= 0 or pid == self_pid or pid in seen:
        continue
    seen.add(pid)
    if lib.proc_pidinfo(pid, 3, ctypes.c_uint64(0), bsd, 136) < 136:
        continue
    uid = struct.unpack_from("<I", bsd.raw, 20)[0]
    pgid = struct.unpack_from("<I", bsd.raw, 100)[0]
    sec = struct.unpack_from("<Q", bsd.raw, 120)[0]
    comm = bsd.raw[48:64].split(b"\\x00", 1)[0].decode("utf-8", errors="replace") or "proc"
    lstart = time.strftime("%a %b %d %H:%M:%S %Y", time.gmtime(sec)) if sec > 0 else "Thu Jan 01 00:00:00 1970"
    cmd = read_cmd(pid, comm) if uid == self_uid else comm
    print(f"{pid:5d} {pgid:5d} {uid:5d} {lstart} 0:00 0 {cmd}")
`;

const DARWIN_SCAN_BY_OUTBOX_PY = `
import ctypes, json, os, struct, sys, time
outbox_id = sys.argv[1]
eff_uid_str = sys.argv[2] if len(sys.argv) > 2 else ""
eff_uid = int(eff_uid_str) if eff_uid_str.isdigit() else None
tpgids_str = sys.argv[3] if len(sys.argv) > 3 else ""
target_pgids = set(int(x) for x in tpgids_str.split(",") if x.isdigit())
self_pid = os.getpid()
target_env = ("CIMEDIC_OUTBOX_ID=" + outbox_id).encode("utf-8")
lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib", use_errno=True)
lib.proc_listpids.argtypes = [ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_int]
lib.proc_listpids.restype = ctypes.c_int
nbytes = lib.proc_listpids(1, 0, None, 0)
if nbytes <= 0:
    sys.exit(1)
cap = max(nbytes * 2, 4096)
pbuf = (ctypes.c_int32 * (cap // 4))()
got = lib.proc_listpids(1, 0, pbuf, cap)
if got <= 0:
    sys.exit(1)
bsd = ctypes.create_string_buffer(136)
reusable_buf = ctypes.create_string_buffer(65536)
def inspect_pid(pid):
    mib = (ctypes.c_int * 3)(1, 49, pid)
    raw = None
    sz = ctypes.c_size_t(65536)
    ctypes.set_errno(0)
    if lib.sysctl(mib, 3, reusable_buf, ctypes.byref(sz), None, 0) == 0 and sz.value > 4:
        raw = reusable_buf.raw[:sz.value]
    elif ctypes.get_errno() == 12:
        for bcap in (262144, 1048576):
            sz = ctypes.c_size_t(bcap)
            big = ctypes.create_string_buffer(bcap)
            ctypes.set_errno(0)
            if lib.sysctl(mib, 3, big, ctypes.byref(sz), None, 0) == 0 and sz.value > 4:
                raw = big.raw[:sz.value]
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
    arg_start = pos
    for _ in range(argc):
        nul = raw.find(b"\\x00", pos)
        if nul == -1:
            return None
        pos = nul + 1
    arg_slice = raw[arg_start:pos]
    env_slice = raw[pos:]
    has_env = False
    if target_env in env_slice:
        has_env = target_env in env_slice.split(b"\\x00")
    has_flag = False
    if b"--outbox" in arg_slice:
        parts = [p.decode("utf-8", errors="replace") for p in arg_slice.split(b"\\x00") if p]
        for idx in range(len(parts) - 1):
            if parts[idx] == "--outbox" and parts[idx + 1] == outbox_id:
                has_flag = True
                break
    if not has_env and not has_flag:
        return (False, False, "")
    cmd_parts = [p.decode("utf-8", errors="replace").replace("\\n", " ") for p in arg_slice.split(b"\\x00") if p]
    return (has_env, has_flag, " ".join(cmd_parts).strip())
out = []
seen = set()
retry_candidates = []
for i in range(got // 4):
    pid = int(pbuf[i])
    if pid <= 0 or pid == self_pid or pid in seen:
        continue
    seen.add(pid)
    if lib.proc_pidinfo(pid, 3, ctypes.c_uint64(0), bsd, 136) < 136:
        continue
    status = struct.unpack_from("<I", bsd.raw, 4)[0]
    uid = struct.unpack_from("<I", bsd.raw, 20)[0]
    pgid = struct.unpack_from("<I", bsd.raw, 100)[0]
    if eff_uid is not None and uid != eff_uid and pgid not in target_pgids:
        continue
    if status == 5 and pgid not in target_pgids:
        continue
    info = inspect_pid(pid)
    if info is None:
        n2 = lib.proc_pidinfo(pid, 3, ctypes.c_uint64(0), bsd, 136)
        st2 = struct.unpack_from("<I", bsd.raw, 4)[0] if n2 >= 136 else 0
        if n2 >= 136 and (st2 != 5 or pgid in target_pgids):
            retry_candidates.append((pid, uid, pgid))
        continue
    has_env, has_flag, cmd = info
    if has_env or has_flag:
        sec, usec = struct.unpack_from("<QQ", bsd.raw, 120)
        comm = bsd.raw[48:64].split(b"\\x00", 1)[0].decode("utf-8", errors="replace") or "proc"
        out.append({
            "pid": pid,
            "pgid": pgid,
            "uid": uid,
            "startTime": f"{sec}.{usec:06d}" if sec > 0 else "unavailable",
            "command": cmd or comm,
            "hasEnvMarker": has_env,
            "envReadable": True,
        })
if retry_candidates:
    time.sleep(0.015)
    for pid, uid, pgid in retry_candidates:
        info = inspect_pid(pid)
        if info is None:
            n3 = lib.proc_pidinfo(pid, 3, ctypes.c_uint64(0), bsd, 136)
            st3 = struct.unpack_from("<I", bsd.raw, 4)[0] if n3 >= 136 else 0
            alive = n3 >= 136 and (st3 != 5 or pgid in target_pgids)
            if alive:
                sec, usec = struct.unpack_from("<QQ", bsd.raw, 120)
                comm = bsd.raw[48:64].split(b"\\x00", 1)[0].decode("utf-8", errors="replace") or "proc"
                out.append({
                    "pid": pid,
                    "pgid": pgid,
                    "uid": uid,
                    "startTime": f"{sec}.{usec:06d}" if sec > 0 else "unavailable",
                    "command": comm,
                    "hasEnvMarker": False,
                    "envReadable": False,
                })
        else:
            has_env, has_flag, cmd = info
            if has_env or has_flag:
                n3 = lib.proc_pidinfo(pid, 3, ctypes.c_uint64(0), bsd, 136)
                sec, usec = struct.unpack_from("<QQ", bsd.raw, 120) if n3 >= 136 else (0, 0)
                comm = bsd.raw[48:64].split(b"\\x00", 1)[0].decode("utf-8", errors="replace") or "proc"
                out.append({
                    "pid": pid,
                    "pgid": pgid,
                    "uid": uid,
                    "startTime": f"{sec}.{usec:06d}" if sec > 0 else "unavailable",
                    "command": cmd or comm,
                    "hasEnvMarker": has_env,
                    "envReadable": True,
                })
print(json.dumps(out))
`;

export interface DefaultSystemOpsOptions {
  readonly pythonBinary?: string;
}

function execPython3(
  script: string,
  args: readonly string[],
  timeoutMs = 1500,
  pythonBinary = "/usr/bin/python3",
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      pythonBinary,
      ["-c", script, ...args],
      { encoding: "utf8", env: MINIMAL_PS_ENV, timeout: Math.max(100, timeoutMs), maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          reject(new ProcessScanError(`python3 proc_pidinfo failed: ${err.message}`));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

function execPsFile(args: readonly string[], timeoutMs = 1500): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "/bin/ps",
      [...args],
      { encoding: "utf8", env: MINIMAL_PS_ENV, timeout: Math.max(50, timeoutMs), maxBuffer: 8 * 1024 * 1024 },
      (err, stdout) => {
        if (err) {
          reject(new ProcessScanError(`ps failed: ${err.message}`));
          return;
        }
        resolve(stdout);
      },
    );
  });
}

export function createDefaultSystemOps(options?: DefaultSystemOpsOptions): ProcessSystemOps {
  const platform: "darwin" | "linux" = process.platform === "linux" ? "linux" : "darwin";
  const currentUid = typeof process.getuid === "function" ? process.getuid() : undefined;
  const pythonBinary =
    typeof options?.pythonBinary === "string" && options.pythonBinary.length > 0
      ? options.pythonBinary
      : "/usr/bin/python3";
  let psFailedOnDarwin = false;

  async function readDarwinStartTimesBatch(pids: readonly number[], timeoutMs = 1500): Promise<Map<number, string>> {
    const out = new Map<number, string>();
    if (pids.length === 0) return out;
    try {
      const stdout = await execPython3(
        DARWIN_BATCH_START_TIMES_PY,
        pids.map((p) => String(p)),
        timeoutMs,
        pythonBinary,
      );
      const parsed = JSON.parse(stdout.trim() || "{}") as Record<string, string>;
      for (const [k, v] of Object.entries(parsed)) {
        if (typeof v === "string" && /^\d+\.\d{6}$/.test(v)) {
          out.set(Number(k), v);
        }
      }
    } catch {
      // fail closed (empty map -> callers treat as missing / unavailable)
    }
    return out;
  }

  async function readDarwinEnvsBatch(
    pids: readonly number[],
    timeoutMs = 1500,
  ): Promise<Map<number, ReadProcEnvResult>> {
    const out = new Map<number, ReadProcEnvResult>();
    if (pids.length === 0) return out;
    try {
      const stdout = await execPython3(
        DARWIN_BATCH_ENVS_PY,
        pids.map((p) => String(p)),
        timeoutMs,
        pythonBinary,
      );
      const parsed = JSON.parse(stdout.trim() || "{}") as Record<
        string,
        { ok?: boolean; env?: string; vanished?: boolean }
      >;
      for (const pid of pids) {
        const entry = parsed[String(pid)];
        if (entry?.ok && typeof entry.env === "string") {
          out.set(pid, { ok: true, envText: entry.env });
        } else {
          out.set(pid, { ok: false, ...(entry?.vanished === true ? { vanished: true } : {}) });
        }
      }
      return out;
    } catch {
      return out;
    }
  }

  return {
    platform,
    ...(currentUid !== undefined ? { currentUid } : {}),
    async runPs(timeoutMs?: number) {
      const budget = timeoutMs ?? 1500;
      if (platform === "darwin" && psFailedOnDarwin) {
        return execPython3(DARWIN_LIST_PROCS_PY, [], budget, pythonBinary);
      }
      try {
        return await execPsFile(["-axo", "pid,pgid,uid,lstart,time,rss,command"], budget);
      } catch (psErr) {
        if (platform === "darwin") {
          psFailedOnDarwin = true;
          // Under macOS Seatbelt, setuid /bin/ps returns EPERM; fall back to libSystem proc_listpids + proc_pidinfo
          return execPython3(DARWIN_LIST_PROCS_PY, [], budget, pythonBinary);
        }
        throw psErr;
      }
    },
    async scanGroupFast(pgid: number, outboxId: string, timeoutMs?: number) {
      // R10-01: Instant kernel ESRCH fast path — zero subprocesses when group is already empty!
      if (Number.isInteger(pgid) && pgid > 1) {
        try {
          process.kill(-pgid, 0);
        } catch (err) {
          if ((err as { code?: string }).code === "ESRCH") {
            return [];
          }
        }
      }
      if (platform === "linux") {
        // Pure Node 26 Linux /proc scan — ZERO ps and ZERO python3 spawns!
        try {
          const entries = fs.readdirSync("/proc");
          const out: ScannedProcess[] = [];
          for (const name of entries) {
            if (!/^\d+$/.test(name)) continue;
            const pid = Number(name);
            let rawStat: string;
            try {
              rawStat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
            } catch {
              continue;
            }
            const rp = rawStat.lastIndexOf(")");
            if (rp === -1) continue;
            const fields = rawStat.slice(rp + 1).trim().split(/\s+/);
            if (Number(fields[2]) !== pgid) continue;
            const ticks = parseProcStatStartTicks(rawStat) ?? "unavailable";
            let uid: number | undefined;
            try {
              uid = (fs.statSync(`/proc/${pid}`) as unknown as { uid?: number }).uid;
            } catch {
              uid = undefined;
            }
            let cmd = "";
            try {
              cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0+/g, " ").trim();
            } catch {
              cmd = "";
            }
            let envReadable = false;
            let hasEnvMarker = false;
            try {
              const envRaw = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
              envReadable = true;
              hasEnvMarker = envHasOutboxMarker(envRaw, outboxId, "linux", cmd);
            } catch (err) {
              const code = (err as { code?: string }).code;
              if (code === "ENOENT" || code === "ESRCH") continue;
            }
            out.push({
              pid,
              pgid,
              ...(uid !== undefined ? { uid } : {}),
              startTime: ticks,
              cpuSeconds: 0,
              rssMib: 0,
              command: cmd,
              hasEnvMarker,
              envReadable,
            });
          }
          return out;
        } catch {
          return null;
        }
      }
      const budget = timeoutMs ?? 1500;
      try {
        const stdout = await execPython3(DARWIN_SCAN_GROUP_PY, [String(pgid)], budget, pythonBinary);
        const parsed = JSON.parse(stdout.trim() || "[]") as Array<{
          pid: number;
          pgid: number;
          uid?: number;
          startTime: string;
          command: string;
          envOk: boolean;
          envText: string;
        }>;
        return parsed.map((row) => ({
          pid: row.pid,
          pgid: row.pgid,
          ...(row.uid !== undefined ? { uid: row.uid } : {}),
          startTime: row.startTime,
          cpuSeconds: 0,
          rssMib: 0,
          command: row.command,
          hasEnvMarker: row.envOk ? envHasOutboxMarker(row.envText, outboxId, "darwin", row.command) : false,
          envReadable: row.envOk,
        }));
      } catch {
        return null;
      }
    },
    async scanByOutboxFast(
      outboxId: string,
      targetPgids: readonly number[] | null,
      effectiveUid: number | undefined,
      timeoutMs?: number,
    ) {
      if (platform === "linux") {
        // Pure Node 26 Linux /proc outbox scan — ZERO ps and ZERO python3 spawns!
        try {
          const tSet = targetPgids && targetPgids.length > 0 ? new Set(targetPgids) : null;
          const entries = fs.readdirSync("/proc");
          const out: ScannedProcess[] = [];
          for (const name of entries) {
            if (!/^\d+$/.test(name)) continue;
            const pid = Number(name);
            if (pid === process.pid) continue;
            let rawStat: string;
            try {
              rawStat = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
            } catch {
              continue;
            }
            const rp = rawStat.lastIndexOf(")");
            if (rp === -1) continue;
            const fields = rawStat.slice(rp + 1).trim().split(/\s+/);
            const pgid = Number(fields[2]);
            let uid: number | undefined;
            try {
              uid = (fs.statSync(`/proc/${pid}`) as unknown as { uid?: number }).uid;
            } catch {
              uid = undefined;
            }
            let cmd = "";
            try {
              cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0+/g, " ").trim();
            } catch {
              cmd = "";
            }
            const hasFlag = commandHasOutboxFlag(cmd, outboxId);
            const inTarget = tSet !== null && tSet.has(pgid);
            if (!hasFlag && !inTarget && uid !== undefined && effectiveUid !== undefined && uid !== effectiveUid) {
              continue;
            }
            let envReadable = false;
            let hasEnvMarker = false;
            try {
              const envRaw = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
              envReadable = true;
              hasEnvMarker = envHasOutboxMarker(envRaw, outboxId, "linux", cmd);
            } catch (err) {
              const code = (err as { code?: string }).code;
              if (code === "ENOENT" || code === "ESRCH") continue;
            }
            // Unreadable env is reported only for a targeted group, so a same-UID stranger
            // cannot enter the kill set on a bare pid/pgid match.
            if (hasEnvMarker || hasFlag || (inTarget && !envReadable)) {
              out.push({
                pid,
                pgid,
                ...(uid !== undefined ? { uid } : {}),
                startTime: parseProcStatStartTicks(rawStat) ?? "unavailable",
                cpuSeconds: 0,
                rssMib: 0,
                command: cmd,
                hasEnvMarker,
                envReadable,
              });
            }
          }
          return out;
        } catch {
          return null;
        }
      }
      const budget = timeoutMs ?? 1500;
      try {
        const uidArg = effectiveUid !== undefined ? String(effectiveUid) : "";
        const pgidArg = targetPgids && targetPgids.length > 0 ? targetPgids.join(",") : "";
        const stdout = await execPython3(
          DARWIN_SCAN_BY_OUTBOX_PY,
          [outboxId, uidArg, pgidArg],
          budget,
          pythonBinary,
        );
        const parsed = JSON.parse(stdout.trim() || "[]") as Array<{
          pid: number;
          pgid: number;
          uid?: number;
          startTime: string;
          command: string;
          hasEnvMarker: boolean;
          envReadable: boolean;
        }>;
        return parsed.map((row) => ({
          pid: row.pid,
          pgid: row.pgid,
          ...(row.uid !== undefined ? { uid: row.uid } : {}),
          startTime: row.startTime,
          cpuSeconds: 0,
          rssMib: 0,
          command: row.command,
          hasEnvMarker: row.hasEnvMarker,
          envReadable: row.envReadable,
        }));
      } catch {
        return null;
      }
    },
    async readProcStartTime(pid: number) {
      if (platform === "linux") {
        try {
          const statRaw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
          return parseProcStatStartTicks(statRaw);
        } catch {
          return null;
        }
      }
      const map = await readDarwinStartTimesBatch([pid], 1500);
      return map.get(pid) ?? null;
    },
    async readProcStartTimes(pids: readonly number[], timeoutMs?: number) {
      if (platform === "linux") {
        const out = new Map<number, string>();
        for (const pid of pids) {
          try {
            const ticks = parseProcStatStartTicks(fs.readFileSync(`/proc/${pid}/stat`, "utf8"));
            if (ticks) out.set(pid, ticks);
          } catch {
            // ignore vanished/unreadable pid
          }
        }
        return out;
      }
      return readDarwinStartTimesBatch(pids, timeoutMs ?? 1500);
    },
    async readProcIdentity(pid: number, timeoutMs?: number) {
      if (platform === "linux") {
        try {
          const statRaw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
          const rp = statRaw.lastIndexOf(")");
          if (rp === -1) return null;
          const fields = statRaw.slice(rp + 1).trim().split(/\s+/);
          const pgid = Number(fields[2]);
          const startTime = parseProcStatStartTicks(statRaw);
          if (!startTime || !Number.isInteger(pgid) || pgid <= 0) return null;
          return { startTime, pgid };
        } catch {
          return null;
        }
      }
      try {
        const stdout = await execPython3(
          DARWIN_PROC_IDENTITY_PY,
          [String(pid)],
          timeoutMs ?? 1500,
          pythonBinary,
        );
        const parsed = JSON.parse(stdout.trim() || "null") as { startTime?: unknown; pgid?: unknown } | null;
        if (
          parsed &&
          typeof parsed.startTime === "string" &&
          /^\d+\.\d{6}$/.test(parsed.startTime) &&
          typeof parsed.pgid === "number" &&
          Number.isInteger(parsed.pgid) &&
          parsed.pgid > 0
        ) {
          return { startTime: parsed.startTime, pgid: parsed.pgid };
        }
        return null;
      } catch {
        return null;
      }
    },
    async readProcEnv(pid: number, timeoutMs?: number) {
      if (platform === "linux") {
        try {
          const buf = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
          return { ok: true, envText: buf };
        } catch (err) {
          const code = (err as { code?: string }).code;
          return { ok: false, ...(code === "ENOENT" || code === "ESRCH" ? { vanished: true } : {}) };
        }
      }
      const batch = await readDarwinEnvsBatch([pid], Math.min(timeoutMs ?? 1000, 1500));
      const hit = batch.get(pid);
      if (hit) return hit;
      try {
        const out = await execPsFile(["eww", "-p", String(pid), "-o", "command="], Math.min(timeoutMs ?? 800, 1500));
        return { ok: true, envText: out };
      } catch {
        return { ok: false };
      }
    },
    async readProcEnvs(pids: readonly number[], timeoutMs?: number) {
      if (platform === "linux") {
        const out = new Map<number, ReadProcEnvResult>();
        for (const pid of pids) {
          try {
            out.set(pid, { ok: true, envText: fs.readFileSync(`/proc/${pid}/environ`, "utf8") });
          } catch (err) {
            const code = (err as { code?: string }).code;
            out.set(pid, { ok: false, ...(code === "ENOENT" || code === "ESRCH" ? { vanished: true } : {}) });
          }
        }
        return out;
      }
      return readDarwinEnvsBatch(pids, timeoutMs ?? 1500);
    },
    killGroup(pgid: number, signal: ProcessSignal | 0) {
      process.kill(-pgid, signal);
    },
    killPid(pid: number, signal: ProcessSignal | 0) {
      process.kill(pid, signal);
    },
    async isPidZombie(pid: number): Promise<boolean> {
      if (platform === "linux") {
        try {
          const statRaw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
          const rp = statRaw.lastIndexOf(")");
          if (rp === -1) return false;
          const state = statRaw.slice(rp + 1).trim().split(/\s+/)[0] ?? "";
          return state === "Z" || state === "X" || state === "x";
        } catch (err) {
          const code = (err as { code?: string }).code;
          return code === "ENOENT" || code === "ESRCH";
        }
      }
      try {
        const stdout = await execPython3(DARWIN_IS_ZOMBIE_PY, [String(pid)], 400, pythonBinary);
        const tok = stdout.trim();
        return tok === "Z" || tok === "G";
      } catch {
        // Fail closed as alive if zombie probe itself fails
        return false;
      }
    },
  };
}

export function parsePsCpuTime(raw: string): number {
  let days = 0;
  let rest = raw.trim();
  const dash = rest.indexOf("-");
  if (dash !== -1) {
    days = Number(rest.slice(0, dash)) || 0;
    rest = rest.slice(dash + 1);
  }
  const parts = rest.split(":");
  if (parts.length === 3) {
    return (
      days * 86400 +
      (Number(parts[0]) || 0) * 3600 +
      (Number(parts[1]) || 0) * 60 +
      (Number(parts[2]) || 0)
    );
  }
  if (parts.length === 2) {
    return days * 86400 + (Number(parts[0]) || 0) * 60 + (Number(parts[1]) || 0);
  }
  return Number(rest) || 0;
}

const PS_ROW_RE_NO_UID =
  /^\s*(\d+)\s+(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(\S+)\s+(\d+)\s+(.*)$/;
const PS_ROW_RE_WITH_UID =
  /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s+(\S+)\s+(\d+)\s+(.*)$/;

export function parsePsOutput(raw: string): PsRow[] {
  const rows: PsRow[] = [];
  const lines = raw.split("\n");
  const headerTokens = (lines[0] ?? "").trim().toUpperCase().split(/\s+/);
  const hasUidColumn = headerTokens[2] === "UID" || headerTokens[2] === "EUID";
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (!line || !line.trim()) continue;
    let pid: number;
    let pgid: number;
    let uid: number | undefined;
    let startTime: string;
    let timeToken: string;
    let rssKb: number;
    let command: string;
    if (hasUidColumn) {
      const match = PS_ROW_RE_WITH_UID.exec(line);
      if (!match) {
        throw new ProcessScanError(`unparseable ps output line: ${line.slice(0, 80)}`);
      }
      pid = Number(match[1]);
      pgid = Number(match[2]);
      uid = Number(match[3]);
      startTime = match[4] ?? "";
      timeToken = match[5] ?? "0:00";
      rssKb = Number(match[6]);
      command = (match[7] ?? "").trim();
    } else {
      const match = PS_ROW_RE_NO_UID.exec(line);
      if (!match) {
        throw new ProcessScanError(`unparseable ps output line: ${line.slice(0, 80)}`);
      }
      pid = Number(match[1]);
      pgid = Number(match[2]);
      startTime = match[3] ?? "";
      timeToken = match[4] ?? "0:00";
      rssKb = Number(match[5]);
      command = (match[6] ?? "").trim();
    }
    if (!Number.isFinite(pid) || !Number.isFinite(pgid) || (uid !== undefined && !Number.isFinite(uid))) {
      throw new ProcessScanError(`invalid pid/pgid/uid in ps output line`);
    }
    rows.push({
      pid,
      pgid,
      ...(uid !== undefined ? { uid } : {}),
      startTime,
      cpuSeconds: parsePsCpuTime(timeToken),
      rssMib: rssKb / 1024,
      command,
    });
  }
  return rows;
}

export function commandHasOutboxFlag(command: string, outboxId: string): boolean {
  const tokens = command.trim().split(/\s+/);
  for (let i = 0; i < tokens.length - 1; i += 1) {
    if (tokens[i] === "--outbox" && tokens[i + 1] === outboxId) {
      return true;
    }
  }
  return false;
}

export function envHasOutboxMarker(
  envText: string,
  outboxId: string,
  platform: "darwin" | "linux",
  commandPrefix?: string,
): boolean {
  const target = `CIMEDIC_OUTBOX_ID=${outboxId}`;
  // NUL-delimited kernel envp (Linux /proc/<pid>/environ or macOS sysctl KERN_PROCARGS2)
  if (platform === "linux" || envText.includes("\0")) {
    return envText.split("\0").includes(target);
  }
  // macOS `ps eww` renders "<argv> <ENV1=VAL1> <ENV2=VAL2>".
  // Strip the exact argv prefix so an unrelated process passing CIMEDIC_OUTBOX_ID=... in argv cannot spoof env!
  let tail = envText.trim();
  if (commandPrefix && commandPrefix.length > 0) {
    const trimmedCmd = commandPrefix.trim();
    if (!tail.startsWith(trimmedCmd)) {
      return false;
    }
    tail = tail.slice(trimmedCmd.length).trim();
    if (!tail) return false;
  }
  const tokens = tail.split(/\s+/);
  return tokens.includes(target);
}

export type GroupBOwnership = "empty" | "owned" | "unconfirmed";

export function verifyGroupBOwnership(
  members: readonly ScannedProcess[],
  expectedPgid: number,
): GroupBOwnership {
  const inGroup = members.filter((m) => m.pgid === expectedPgid);
  if (inGroup.length === 0) {
    return "empty";
  }
  for (const proc of inGroup) {
    if (!proc.envReadable || !proc.hasEnvMarker) {
      return "unconfirmed";
    }
  }
  return "owned";
}

export interface ProcessControlOptions {
  readonly scanTotalTimeoutMs?: number;
  readonly pythonBinary?: string;
}

function isProcessSystemOps(value: unknown): value is ProcessSystemOps {
  return Boolean(
    value &&
      typeof value === "object" &&
      typeof (value as { runPs?: unknown }).runPs === "function" &&
      typeof (value as { readProcEnv?: unknown }).readProcEnv === "function",
  );
}

function raceWithTimeout<T>(promise: Promise<T>, remainingMs: number, message: string): Promise<T> {
  if (remainingMs <= 0) {
    return Promise.reject(new ProcessScanError(message));
  }
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new ProcessScanError(message));
    }, remainingMs);
    promise.then(
      (val) => {
        clearTimeout(timer);
        resolve(val);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export function createProcessControl(
  opsOrOptions?: ProcessSystemOps | ProcessControlOptions,
  options?: ProcessControlOptions,
): ProcessControl {
  const resolvedOptions: ProcessControlOptions | undefined = isProcessSystemOps(opsOrOptions)
    ? options
    : (opsOrOptions ?? options);
  const ops: ProcessSystemOps = isProcessSystemOps(opsOrOptions)
    ? opsOrOptions
    : createDefaultSystemOps(
        resolvedOptions?.pythonBinary !== undefined
          ? { pythonBinary: resolvedOptions.pythonBinary }
          : undefined,
      );
  const scanTotalTimeoutMs = Math.max(50, resolvedOptions?.scanTotalTimeoutMs ?? 4000);

  async function attachEnv(
    row: PsRow,
    outboxId: string,
    timeoutMs?: number,
    prefetched?: {
      readonly startTimes?: Map<number, string>;
      readonly envs?: Map<number, ReadProcEnvResult>;
    },
  ): Promise<ScannedProcess | null> {
    let resolvedStartTime = row.startTime;
    const prefetchedStart = prefetched?.startTimes?.get(row.pid);
    if (prefetchedStart !== undefined && prefetchedStart.length > 0) {
      resolvedStartTime = prefetchedStart;
    } else if (prefetched?.startTimes !== undefined) {
      // Batch lookup succeeded for this scan; missing entry means process vanished or unreadable
      if (ops.platform === "linux") {
        resolvedStartTime = "unavailable";
      }
    } else if (ops.readProcStartTime) {
      try {
        const subsec = await ops.readProcStartTime(row.pid);
        if (subsec !== null && subsec.length > 0) {
          resolvedStartTime = subsec;
        } else if (ops.platform === "linux") {
          // Linux requires /proc/<pid>/stat field 22 ticks; never silently downgrade to 1s lstart
          resolvedStartTime = "unavailable";
        }
      } catch {
        if (ops.platform === "linux") {
          resolvedStartTime = "unavailable";
        }
      }
    }
    const prefetchedEnv = prefetched?.envs?.get(row.pid);
    const envRes = prefetchedEnv !== undefined ? prefetchedEnv : await ops.readProcEnv(row.pid, timeoutMs);
    if (!envRes.ok) {
      // Process already exited (ESRCH / ENOENT) between ps listing and env inspection -> gone, NOT live-unreadable
      if (envRes.vanished === true) {
        return null;
      }
      return {
        pid: row.pid,
        pgid: row.pgid,
        ...(row.uid !== undefined ? { uid: row.uid } : {}),
        startTime: resolvedStartTime,
        cpuSeconds: row.cpuSeconds,
        rssMib: row.rssMib,
        command: row.command,
        hasEnvMarker: false,
        envReadable: false,
      };
    }
    return {
      pid: row.pid,
      pgid: row.pgid,
      ...(row.uid !== undefined ? { uid: row.uid } : {}),
      startTime: resolvedStartTime,
      cpuSeconds: row.cpuSeconds,
      rssMib: row.rssMib,
      command: row.command,
      hasEnvMarker: envHasOutboxMarker(envRes.envText, outboxId, ops.platform, row.command),
      envReadable: true,
    };
  }

  async function prefetchCandidateInfo(
    rows: readonly PsRow[],
    deadline: number,
    label: string,
  ): Promise<{
    readonly startTimes?: Map<number, string>;
    readonly envs?: Map<number, ReadProcEnvResult>;
  }> {
    const pids = rows.map((r) => r.pid);
    if (pids.length === 0) return {};
    let startTimes: Map<number, string> | undefined;
    let envs: Map<number, ReadProcEnvResult> | undefined;
    const rem = deadline - Date.now();
    if (rem <= 0) throw new ProcessScanError(label);
    const [stRes, envRes] = await Promise.all([
      ops.readProcStartTimes
        ? raceWithTimeout(ops.readProcStartTimes(pids, rem), rem, label)
        : Promise.resolve(undefined),
      ops.readProcEnvs
        ? raceWithTimeout(ops.readProcEnvs(pids, rem), rem, label)
        : Promise.resolve(undefined),
    ]);
    if (stRes) startTimes = stRes;
    if (envRes && envRes.size > 0) envs = envRes;
    return {
      ...(startTimes !== undefined ? { startTimes } : {}),
      ...(envs !== undefined ? { envs } : {}),
    };
  }

  return {
    async scanByOutbox(outboxId: string, scanOpts?: ScanBudgetOptions): Promise<ScannedProcess[]> {
      const budgetMs = Math.max(50, scanOpts?.timeoutMs ?? scanTotalTimeoutMs);
      const deadline = Date.now() + budgetMs;
      const effectiveUid = scanOpts?.currentUid ?? ops.currentUid;
      const targetPgids =
        scanOpts?.targetPgids && scanOpts.targetPgids.length > 0 ? new Set(scanOpts.targetPgids) : null;
      if (ops.scanByOutboxFast) {
        const fast = await raceWithTimeout(
          ops.scanByOutboxFast(outboxId, scanOpts?.targetPgids ?? null, effectiveUid, budgetMs),
          deadline - Date.now(),
          `scanByOutbox total timeout exceeded (${budgetMs}ms)`,
        );
        if (fast !== null) {
          return fast;
        }
      }
      const raw = await raceWithTimeout(
        ops.runPs(budgetMs),
        deadline - Date.now(),
        `scanByOutbox total timeout exceeded (${budgetMs}ms)`,
      );
      const rows = parsePsOutput(raw);
      const candidates: Array<{ readonly row: PsRow; readonly hasFlag: boolean }> = [];
      for (const row of rows) {
        const hasFlag = commandHasOutboxFlag(row.command, outboxId);
        const inTargetPgid = targetPgids !== null && targetPgids.has(row.pgid);
        // R3-3 (A1 #3): On unprivileged hosts, skip unrelated processes owned by other UIDs (e.g. root/systemd)
        // unless they match targetPgids or carry --outbox <id>. Same-UID (or unknown-UID) unreadable rows STILL fail closed!
        if (!hasFlag && !inTargetPgid && row.uid !== undefined && effectiveUid !== undefined && row.uid !== effectiveUid) {
          continue;
        }
        candidates.push({ row, hasFlag });
      }
      // R10-01: Prefetch ONLY envs first; fetch subsecond start times ONLY for matched rows (typically 0 PIDs)!
      let prefetchedEnvs: Map<number, ReadProcEnvResult> | undefined;
      if (ops.readProcEnvs && candidates.length > 0) {
        const remEnv = deadline - Date.now();
        if (remEnv <= 0) throw new ProcessScanError(`scanByOutbox total timeout exceeded (${budgetMs}ms)`);
        const envRes = await raceWithTimeout(
          ops.readProcEnvs(candidates.map((c) => c.row.pid), remEnv),
          remEnv,
          `scanByOutbox total timeout exceeded (${budgetMs}ms)`,
        );
        if (envRes.size > 0) prefetchedEnvs = envRes;
      }
      const matchedCandidates: Array<{
        readonly row: PsRow;
        readonly hasEnvMarker: boolean;
        readonly envReadable: boolean;
      }> = [];
      for (const { row, hasFlag } of candidates) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new ProcessScanError(`scanByOutbox total timeout exceeded (${budgetMs}ms)`);
        }
        const prefetchedEnv = prefetchedEnvs?.get(row.pid);
        const envRes =
          prefetchedEnv !== undefined
            ? prefetchedEnv
            : await raceWithTimeout(
                ops.readProcEnv(row.pid, remaining),
                remaining,
                `scanByOutbox total timeout exceeded (${budgetMs}ms)`,
              );
        if (!envRes.ok) {
          if (envRes.vanished === true) continue;
          matchedCandidates.push({ row, hasEnvMarker: false, envReadable: false });
          continue;
        }
        const hasEnvMarker = envHasOutboxMarker(envRes.envText, outboxId, ops.platform, row.command);
        if (hasEnvMarker || hasFlag) {
          matchedCandidates.push({ row, hasEnvMarker, envReadable: true });
        }
      }
      if (matchedCandidates.length === 0) {
        return [];
      }
      let matchedStartTimes: Map<number, string> | undefined;
      if (ops.readProcStartTimes) {
        const remSt = deadline - Date.now();
        if (remSt <= 0) throw new ProcessScanError(`scanByOutbox total timeout exceeded (${budgetMs}ms)`);
        matchedStartTimes = await raceWithTimeout(
          ops.readProcStartTimes(matchedCandidates.map((m) => m.row.pid), remSt),
          remSt,
          `scanByOutbox total timeout exceeded (${budgetMs}ms)`,
        );
      }
      const matched: ScannedProcess[] = [];
      for (const item of matchedCandidates) {
        let resolvedStartTime = item.row.startTime;
        const prefetchedStart = matchedStartTimes?.get(item.row.pid);
        if (prefetchedStart !== undefined && prefetchedStart.length > 0) {
          resolvedStartTime = prefetchedStart;
        } else if (matchedStartTimes !== undefined) {
          if (ops.platform === "linux") resolvedStartTime = "unavailable";
        } else if (ops.readProcStartTime) {
          try {
            const subsec = await ops.readProcStartTime(item.row.pid);
            if (subsec !== null && subsec.length > 0) {
              resolvedStartTime = subsec;
            } else if (ops.platform === "linux") {
              resolvedStartTime = "unavailable";
            }
          } catch {
            if (ops.platform === "linux") resolvedStartTime = "unavailable";
          }
        }
        matched.push({
          pid: item.row.pid,
          pgid: item.row.pgid,
          ...(item.row.uid !== undefined ? { uid: item.row.uid } : {}),
          startTime: resolvedStartTime,
          cpuSeconds: item.row.cpuSeconds,
          rssMib: item.row.rssMib,
          command: item.row.command,
          hasEnvMarker: item.hasEnvMarker,
          envReadable: item.envReadable,
        });
      }
      return matched;
    },

    async scanGroup(pgid: number, outboxId: string, scanOpts?: ScanBudgetOptions): Promise<ScannedProcess[]> {
      const budgetMs = Math.max(50, scanOpts?.timeoutMs ?? scanTotalTimeoutMs);
      const deadline = Date.now() + budgetMs;
      if (ops.scanGroupFast) {
        const fast = await raceWithTimeout(
          ops.scanGroupFast(pgid, outboxId, budgetMs),
          deadline - Date.now(),
          `scanGroup total timeout exceeded (${budgetMs}ms)`,
        );
        if (fast !== null) {
          return fast;
        }
      }
      const raw = await raceWithTimeout(
        ops.runPs(budgetMs),
        deadline - Date.now(),
        `scanGroup total timeout exceeded (${budgetMs}ms)`,
      );
      const rows = parsePsOutput(raw).filter((r) => r.pgid === pgid);
      const prefetched = await prefetchCandidateInfo(
        rows,
        deadline,
        `scanGroup total timeout exceeded (${budgetMs}ms)`,
      );
      const out: ScannedProcess[] = [];
      for (const row of rows) {
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          throw new ProcessScanError(`scanGroup total timeout exceeded (${budgetMs}ms)`);
        }
        const scanned = await raceWithTimeout(
          attachEnv(row, outboxId, remaining, prefetched),
          remaining,
          `scanGroup total timeout exceeded (${budgetMs}ms)`,
        );
        if (scanned !== null) {
          out.push(scanned);
        }
      }
      return out;
    },

    async readGroupStats(pgid: number): Promise<GroupStats> {
      const raw = await ops.runPs();
      const rows = parsePsOutput(raw).filter((r) => r.pgid === pgid);
      let totalCpuSeconds = 0;
      let totalRssMib = 0;
      for (const row of rows) {
        totalCpuSeconds += row.cpuSeconds;
        totalRssMib += row.rssMib;
      }
      return {
        memberCount: rows.length,
        totalCpuSeconds,
        totalRssMib,
      };
    },

    async isGroupEmpty(pgid: number): Promise<boolean> {
      if (!Number.isInteger(pgid) || pgid <= 1) return false;
      try {
        ops.killGroup(pgid, 0);
        return false;
      } catch (err) {
        return (err as { code?: string }).code === "ESRCH";
      }
    },

    async signalGroup(pgid: number, signal: ProcessSignal): Promise<void> {
      if (!Number.isInteger(pgid) || pgid <= 1) return;
      try {
        ops.killGroup(pgid, signal);
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code !== "ESRCH") throw err;
      }
    },

    async readProcStartTime(pid: number, readOpts?: { readonly timeoutMs?: number }): Promise<string | null> {
      if (!Number.isInteger(pid) || pid <= 1) return null;
      if (!ops.readProcStartTime) return null;
      const budget = Math.max(25, readOpts?.timeoutMs ?? 400);
      try {
        return await raceWithTimeout(
          ops.readProcStartTime(pid),
          budget,
          `readProcStartTime(${pid}) timeout`,
        );
      } catch {
        return null;
      }
    },

    async readProcIdentity(pid: number, readOpts?: { readonly timeoutMs?: number }): Promise<ProcIdentity | null> {
      if (!Number.isInteger(pid) || pid <= 1) return null;
      if (!ops.readProcIdentity) return null;
      const budget = Math.max(25, readOpts?.timeoutMs ?? 400);
      try {
        return await raceWithTimeout(
          ops.readProcIdentity(pid, budget),
          budget,
          `readProcIdentity(${pid}) timeout`,
        );
      } catch {
        return null;
      }
    },

    async isPidAlive(pid: number): Promise<boolean> {
      if (!Number.isInteger(pid) || pid <= 1) return false;
      try {
        if (ops.killPid) {
          ops.killPid(pid, 0);
        } else {
          process.kill(pid, 0);
        }
      } catch (err) {
        return (err as { code?: string }).code === "EPERM";
      }
      // R16-02 (A2 Imp #1): Exclude already-exited zombies (Linux Z/X, Darwin SZOMB) so kill(pid, 0)
      // on an unreaped zombie never blocks drain confirmation!
      if (ops.isPidZombie) {
        try {
          if (await ops.isPidZombie(pid)) {
            return false;
          }
        } catch {
          return true;
        }
      }
      return true;
    },

    async signalPid(pid: number, signal: ProcessSignal): Promise<void> {
      if (!Number.isInteger(pid) || pid <= 1) return;
      try {
        process.kill(pid, signal);
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code !== "ESRCH") throw err;
      }
    },
  };
}
