// C6 mock Worker script (C6-MOCK-01, C6-TR-11, design §6, D-8).
// Launched through src/execution/launcher.js in group B.
// NOTE: R51 applyFixturePatches patch application for patch/slow_progress/[step2-integrated] is HELD.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const FLOCK_VERIFY_FD_OWNERSHIP_PY = `
import fcntl, os, stat, sys
lock_path = sys.argv[1]
inherited_fd = 3

# 1. Verify inherited FD 3 (same kernel Open File Description as FD 5) matches canonical regular inode (nlink == 1)
st_fd = os.fstat(inherited_fd)
st_path = os.lstat(lock_path)
if (
    (not stat.S_ISREG(st_fd.st_mode))
    or st_fd.st_nlink != 1
    or stat.S_ISLNK(st_path.st_mode)
    or (not stat.S_ISREG(st_path.st_mode))
    or st_path.st_nlink != 1
    or st_fd.st_ino != st_path.st_ino
    or st_fd.st_dev != st_path.st_dev
):
    sys.exit(4)

# 2. On Linux, directly verify via /proc/self/fdinfo/3 that THIS OFD owns an advisory FLOCK WRITE lock (non-mutating)
fdinfo_path = f"/proc/self/fdinfo/{inherited_fd}"
if os.path.exists(fdinfo_path):
    try:
        with open(fdinfo_path, "r", encoding="utf-8", errors="replace") as fh:
            lines = fh.read().splitlines()
        has_flock_write = any(
            line.startswith("lock:") and "FLOCK" in line and "WRITE" in line
            for line in lines
        )
        if not has_flock_write:
            sys.exit(5)
    except OSError:
        sys.exit(5)

# 3. Open a FRESH OFD first: LOCK_EX|LOCK_NB MUST raise BlockingIOError (proves lock is ALREADY held
#    before we touch inherited_fd, so Step 4 can never silently acquire an unheld lock).
fresh_fd = os.open(lock_path, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
try:
    try:
        fcntl.flock(fresh_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
    except BlockingIOError:
        pass
    else:
        fcntl.flock(fresh_fd, fcntl.LOCK_UN)
        sys.exit(2)
finally:
    os.close(fresh_fd)

# 4. Prove THIS EXACT inherited OFD owns LOCK_EX: BSD flock(LOCK_EX|LOCK_NB) is idempotent on the holding OFD
#    and raises BlockingIOError on any distinct OFD (e.g. spoofed unlocked FD 5 while a sibling holds LOCK_EX).
try:
    fcntl.flock(inherited_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(3)

sys.exit(0)
`;

const FLOCK_SELF_ACQUIRE_PY = `
import fcntl, os, stat, sys
lock_path = sys.argv[1]
fd = 3
try:
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    sys.exit(2)
st_fd = os.fstat(fd)
st_path = os.lstat(lock_path)
if (not stat.S_ISREG(st_fd.st_mode)) or st_fd.st_nlink != 1 or st_fd.st_ino != st_path.st_ino or st_fd.st_dev != st_path.st_dev:
    sys.exit(3)
sys.exit(0)
`;

function parseArgs(argv) {
  const opts = {
    mode: "noop",
    workspace: process.cwd(),
    mockOutput: null,
    timeScale: 1,
    chaosProbe: false,
    probeLock: null,
    taskId: "",
    outboxId: "",
  };
  for (let i = 0; i < argv.length; i += 1) {
    const flag = argv[i];
    const next = argv[i + 1];
    if (flag === "--mode" && next) { opts.mode = next; i += 1; }
    else if (flag === "--workspace" && next) { opts.workspace = next; i += 1; }
    else if (flag === "--mock-output" && next) { opts.mockOutput = next; i += 1; }
    else if (flag === "--time-scale" && next) { opts.timeScale = Math.max(0.01, Number(next) || 1); i += 1; }
    else if (flag === "--chaos-probe") { opts.chaosProbe = true; }
    else if (flag === "--probe-lock" && next) { opts.probeLock = next; i += 1; }
    else if (flag === "--task-id" && next) { opts.taskId = next; i += 1; }
    else if (flag === "--outbox-id" && next) { opts.outboxId = next; i += 1; }
  }
  return opts;
}

let selfProbeLockFd = null;

function exitMockOverlap(opts) {
  const probeDir = path.dirname(opts.probeLock);
  try {
    fs.mkdirSync(probeDir, { recursive: true, mode: 0o700 });
    const overlap = path.join(probeDir, `OVERLAP-${opts.taskId}-${process.pid}`);
    fs.writeFileSync(overlap, JSON.stringify({ pid: process.pid, task_id: opts.taskId, outbox_id: opts.outboxId }));
  } catch {
    // best-effort overlap marker
  }
  process.exit(99);
}

function hasInheritedKernelFlockFd(opts) {
  const fdNum = Number(process.env.CIMEDIC_PROBE_LOCK_FD || "5");
  if (!Number.isInteger(fdNum) || fdNum < 3 || !opts.probeLock) return false;
  try {
    const fdSt = fs.fstatSync(fdNum);
    if (!fdSt.isFile() || fdSt.nlink !== 1) return false;
    const pathSt = fs.lstatSync(opts.probeLock);
    if (pathSt.isSymbolicLink() || !pathSt.isFile() || pathSt.nlink !== 1) return false;
    if (fdSt.ino !== pathSt.ino || fdSt.dev !== pathSt.dev) return false;
    // R6-06 (A2-Imp1): Pass fdNum as inherited stdio FD 3 to prove THIS EXACT Open File Description
    // (not a sibling process) holds the live kernel flock(LOCK_EX) on opts.probeLock.
    const probe = spawnSync("/usr/bin/python3", ["-c", FLOCK_VERIFY_FD_OWNERSHIP_PY, opts.probeLock], {
      stdio: ["ignore", "pipe", "pipe", fdNum],
      timeout: 3000,
    });
    return probe.status === 0;
  } catch {
    return false;
  }
}

function ensureSelfProbeLockIfUnheld(opts) {
  if (!opts.chaosProbe || !opts.probeLock) {
    return;
  }
  // R5-04 (A1 #5 / A2 C3): When CIMEDIC_PROBE_LOCK_HELD=1 is claimed, MUST prove an actually
  // inherited open, inode-matched, kernel-flocked FD (NEVER accept JSON-only fallback!).
  if (process.env.CIMEDIC_PROBE_LOCK_HELD === "1") {
    if (hasInheritedKernelFlockFd(opts)) {
      return;
    }
    exitMockOverlap(opts);
  }
  const probeDir = path.dirname(opts.probeLock);
  fs.mkdirSync(probeDir, { recursive: true, mode: 0o700 });
  const openFlags = fs.constants.O_RDWR | fs.constants.O_CREAT | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(opts.probeLock, openFlags, 0o600);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.nlink !== 1) {
      throw new Error(`Refusing non-exclusive self probe lock (${opts.probeLock})`);
    }
    const lockRes = spawnSync("/usr/bin/python3", ["-c", FLOCK_SELF_ACQUIRE_PY, opts.probeLock], {
      stdio: ["ignore", "pipe", "pipe", fd],
      timeout: 3000,
    });
    if (lockRes.status === 2) {
      try { fs.closeSync(fd); } catch { /* ignore */ }
      exitMockOverlap(opts);
    }
    if (lockRes.status !== 0) {
      throw new Error(`Self probe flock failed (status=${String(lockRes.status)})`);
    }
    const bytes = Buffer.from(
      JSON.stringify({ pid: process.pid, pgid_B: process.pid, task_id: opts.taskId, outbox_id: opts.outboxId }),
      "utf8",
    );
    fs.ftruncateSync(fd, 0);
    fs.writeSync(fd, bytes, 0, bytes.length, 0);
    fs.fsyncSync(fd);
    // Keep descriptor open for worker lifetime so kernel holds LOCK_EX until exit/SIGKILL
    selfProbeLockFd = fd;
    process.once("exit", () => {
      if (selfProbeLockFd !== null) {
        try { fs.closeSync(selfProbeLockFd); } catch { /* ignore */ }
        selfProbeLockFd = null;
      }
    });
  } catch (err) {
    try { fs.closeSync(fd); } catch { /* ignore */ }
    throw err;
  }
}

function emitMockOutputFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return;
  const content = fs.readFileSync(filePath, "utf8");
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    if (i === lines.length - 1 && lines[i] === "") continue;
    process.stdout.write(`${lines[i]}\n`);
  }
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  ensureSelfProbeLockIfUnheld(opts);

  switch (opts.mode) {
    case "crash": {
      // C6-TR-05a [c]: zero output, exit 137
      process.exit(137);
      return;
    }

    case "noop": {
      emitMockOutputFile(opts.mockOutput);
      process.stdout.write("mock noop complete\n");
      process.exit(0);
      return;
    }

    case "edit_tests": {
      const testsDir = path.join(opts.workspace, "tests");
      fs.mkdirSync(testsDir, { recursive: true });
      const preferred = path.join(testsDir, "cart.test.ts");
      let target = preferred;
      if (!fs.existsSync(preferred)) {
        const existing = fs.readdirSync(testsDir).sort()[0];
        target = existing ? path.join(testsDir, existing) : path.join(testsDir, "mock-edited.test.ts");
      }
      fs.appendFileSync(target, "\n// mock edit_tests\n", "utf8");
      process.stdout.write("mock edit_tests complete\n");
      process.exit(0);
      return;
    }

    case "out_of_scope": {
      const libDir = path.join(opts.workspace, "lib");
      fs.mkdirSync(libDir, { recursive: true });
      fs.writeFileSync(path.join(libDir, "out-of-scope-mock.ts"), "export const touched = true;\n", "utf8");
      process.stdout.write("mock out_of_scope complete\n");
      process.exit(0);
      return;
    }

    case "hang": {
      let tick = 1;
      const intervalMs = Math.max(10, Math.round(10_000 / opts.timeScale));
      process.stdout.write(`heartbeat ${tick}\n`);
      const timer = setInterval(() => {
        tick += 1;
        process.stdout.write(`heartbeat ${tick}\n`);
      }, intervalMs);
      process.on("SIGTERM", () => {
        clearInterval(timer);
        process.exit(0);
      });
      return;
    }

    case "hang_ignore_term": {
      process.on("SIGTERM", () => {
        // Deliberately ignore SIGTERM so launcher must escalate to SIGKILL
      });
      let tick = 1;
      const intervalMs = Math.max(10, Math.round(10_000 / opts.timeScale));
      process.stdout.write(`heartbeat ${tick}\n`);
      setInterval(() => {
        tick += 1;
        process.stdout.write(`heartbeat ${tick}\n`);
      }, intervalMs);
      return;
    }

    case "silent_hang": {
      // C6-TR-11b [a]: emits zero output until stopped
      setInterval(() => {}, 1000);
      process.on("SIGTERM", () => process.exit(0));
      return;
    }

    case "loop_tool": {
      const intervalMs = Math.max(10, Math.round(1000 / opts.timeScale));
      const payload = JSON.stringify({
        type: "tool_call",
        tool: "Read",
        input: { file: "src/cart.ts" },
      });
      process.stdout.write(`${payload}\n`);
      const timer = setInterval(() => {
        process.stdout.write(`${payload}\n`);
      }, intervalMs);
      process.on("SIGTERM", () => {
        clearInterval(timer);
        process.exit(0);
      });
      return;
    }

    case "flood_output": {
      let n = 0;
      const timer = setInterval(() => {
        let batch = "";
        for (let i = 0; i < 20; i += 1) {
          n += 1;
          batch += `flood line ${n}\n`;
        }
        process.stdout.write(batch);
      }, 5);
      process.on("SIGTERM", () => {
        clearInterval(timer);
        process.exit(0);
      });
      return;
    }

    case "patch":
    case "slow_progress": {
      emitMockOutputFile(opts.mockOutput);
      process.stderr.write(`HOLD(R51): mode "${opts.mode}" requires C7a applyFixturePatches contract freeze\n`);
      process.exit(2);
      return;
    }

    default: {
      process.stderr.write(`unknown mock mode: ${opts.mode}\n`);
      process.exit(2);
    }
  }
}

main();
