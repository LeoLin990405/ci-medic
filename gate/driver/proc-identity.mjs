// Process identity for signals and locks. A pid is not an identity: the birth
// time has to match, and a zombie is not a live holder. Linux reads /proc.
// macOS uses ps when the sandbox allows it, then libproc through python3.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";

const NONE = { alive: false, zombie: false, birth: "", unknown: false };
const UNKNOWN = { alive: true, zombie: false, birth: "", unknown: true };

let psBlocked = false;

const BSD_PROBE = [
  "import ctypes, ctypes.util, sys",
  "pid = int(sys.argv[1])",
  "libc = ctypes.CDLL(ctypes.util.find_library('c'))",
  "class Info(ctypes.Structure):",
  "    _fields_ = [",
  "        ('pbi_flags', ctypes.c_uint32), ('pbi_status', ctypes.c_uint32),",
  "        ('pbi_xstatus', ctypes.c_uint32), ('pbi_pid', ctypes.c_uint32),",
  "        ('pbi_ppid', ctypes.c_uint32), ('pbi_uid', ctypes.c_uint32),",
  "        ('pbi_gid', ctypes.c_uint32), ('pbi_ruid', ctypes.c_uint32),",
  "        ('pbi_rgid', ctypes.c_uint32), ('pbi_svuid', ctypes.c_uint32),",
  "        ('pbi_svgid', ctypes.c_uint32), ('rfu_1', ctypes.c_uint32),",
  "        ('pbi_comm', ctypes.c_char * 16), ('pbi_name', ctypes.c_char * 32),",
  "        ('pbi_nfiles', ctypes.c_uint32), ('pbi_pgid', ctypes.c_uint32),",
  "        ('pbi_pjobc', ctypes.c_uint32), ('e_tdev', ctypes.c_uint32),",
  "        ('e_tpgid', ctypes.c_uint32), ('pbi_nice', ctypes.c_int32),",
  "        ('pbi_start_tvsec', ctypes.c_uint64), ('pbi_start_tvusec', ctypes.c_uint64),",
  "    ]",
  "info = Info()",
  "n = libc.proc_pidinfo(pid, 3, 0, ctypes.byref(info), ctypes.sizeof(info))",
  "if n <= 0 or int(info.pbi_pid) != pid:",
  "    sys.stdout.write('gone\\n')",
  "else:",
  "    sys.stdout.write('%s %s.%s\\n' % (int(info.pbi_status), int(info.pbi_start_tvsec), int(info.pbi_start_tvusec)))",
].join("\n");

function linuxStat(pid) {
  if (process.platform !== "linux") return null;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const cut = stat.lastIndexOf(")");
    if (cut < 0) return null;
    const fields = stat.slice(cut + 2).trim().split(/\s+/);
    const state = fields[0] ?? "";
    const start = fields[19] ?? "";
    if (!state || !start) return null;
    return { alive: true, zombie: state === "Z", birth: `linux:${start}`, unknown: false };
  } catch (error) {
    if (error && typeof error === "object" && error.code === "ENOENT") return NONE;
    return null;
  }
}

function psStat(pid) {
  if (psBlocked) return null;
  const ran = spawnSync("/bin/ps", ["-p", String(pid), "-o", "state=", "-o", "lstart="], {
    encoding: "utf8", timeout: 5_000,
  });
  if (ran.error) {
    if (ran.error.code === "EPERM" || ran.error.code === "ENOENT") psBlocked = true;
    return null;
  }
  if (ran.status !== 0) return NONE;
  const text = (ran.stdout ?? "").trim();
  const space = text.indexOf(" ");
  if (space <= 0) return null;
  const state = text.slice(0, space).trim();
  const started = text.slice(space + 1).trim();
  if (!state || !started) return null;
  return { alive: true, zombie: state.startsWith("Z"), birth: `ps:${started}`, unknown: false };
}

function bsdStat(pid) {
  if (process.platform !== "darwin") return null;
  const bins = ["/usr/bin/python3", "python3"];
  for (const bin of bins) {
    const ran = spawnSync(bin, ["-c", BSD_PROBE, String(pid)], { encoding: "utf8" });
    if (ran.error) continue;
    if (ran.status !== 0) return null;
    const text = (ran.stdout ?? "").trim();
    if (text === "gone") return NONE;
    const match = /^(\d+)\s+(\d+\.\d+)$/.exec(text);
    if (!match) return null;
    return { alive: true, zombie: match[1] === "5", birth: `bsd:${match[2]}`, unknown: false };
  }
  return null;
}

/** Alive, zombie, and birth time for one pid. `unknown` means identity could not be read. */
export function processInspect(pid) {
  const id = Number(pid);
  if (!(id > 1)) return NONE;
  return linuxStat(id) ?? psStat(id) ?? bsdStat(id) ?? UNKNOWN;
}

export function processBirth(pid) {
  return processInspect(pid).birth;
}

/**
 * True when this pid is still the recorded process. An unreadable identity is
 * treated as still held, so a recoverer does not take a lock it cannot prove stale.
 */
export function sameProcess(pid, birth) {
  const info = processInspect(pid);
  if (info.unknown) return true;
  if (!info.alive || info.zombie) return false;
  return typeof birth === "string" && birth.length > 0 && info.birth === birth;
}

/** Signal one pid only after its birth matches and it is not a zombie. Never a process group. */
export function signalIfMatch(pid, birth, signal) {
  const info = processInspect(pid);
  if (info.unknown || !info.alive || info.zombie || !info.birth) return false;
  if (typeof birth === "string" && birth.length > 0 && info.birth !== birth) return false;
  if (!(typeof birth === "string" && birth.length > 0)) return false;
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}
