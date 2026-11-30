// R6-06 (A2-Imp1): Prove inherited FD 5 ITSELF is the Open File Description holding kernel flock(LOCK_EX).
// Must reject a spoofed process that opens the exact probeLock inode on FD 5 WITHOUT holding flock
// even when another process holds flock(LOCK_EX) on that same inode!
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";

const MOCK_WORKER_SCRIPT = path.resolve("src/execution/adapters/worker/mock/mock-worker.js");

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];
const pidsToKill: number[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function tryKernelFlockProbe(lockPath: string): "locked_by_other" | "acquired_free" | "error" {
  const py = `
import fcntl, os, sys
fd = os.open(sys.argv[1], os.O_RDWR)
try:
    fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
except BlockingIOError:
    print("LOCKED")
    os.close(fd)
    sys.exit(0)
fcntl.flock(fd, fcntl.LOCK_UN)
os.close(fd)
print("FREE")
`;
  const res = spawnSync("/usr/bin/python3", ["-c", py, lockPath], {
    encoding: "utf8",
    timeout: 3000,
  });
  if (res.status !== 0) return "error";
  const out = (res.stdout || "").trim();
  if (out === "LOCKED") return "locked_by_other";
  if (out === "FREE") return "acquired_free";
  return "error";
}

function execMockWorkerWithUnlockedFd5(params: {
  readonly probeLock: string;
  readonly treeDir: string;
  readonly taskId: string;
  readonly outboxId: string;
}): { status: number | null; stdout: string; stderr: string } {
  const wrapperPy = `
import os, sys
node_bin = sys.argv[1]
mock_script = sys.argv[2]
probe_lock = sys.argv[3]
tree_dir = sys.argv[4]
task_id = sys.argv[5]
outbox_id = sys.argv[6]

# Open the exact canonical probeLock inode WITHOUT acquiring flock on this OFD
fd = os.open(probe_lock, os.O_RDWR)
if fd != 5:
    os.dup2(fd, 5)
    os.close(fd)
os.set_inheritable(5, True)

env = dict(os.environ)
env["CIMEDIC_PROBE_LOCK_HELD"] = "1"
env["CIMEDIC_PROBE_LOCK_FD"] = "5"
argv = [
    node_bin,
    mock_script,
    "--mode", "noop",
    "--workspace", tree_dir,
    "--chaos-probe",
    "--probe-lock", probe_lock,
    "--task-id", task_id,
    "--outbox-id", outbox_id,
]
os.execve(node_bin, argv, env)
`;
  const res = spawnSync(
    "/usr/bin/python3",
    [
      "-c",
      wrapperPy,
      process.execPath,
      MOCK_WORKER_SCRIPT,
      params.probeLock,
      params.treeDir,
      params.taskId,
      params.outboxId,
    ],
    {
      encoding: "utf8",
      timeout: 5000,
    },
  );
  return {
    status: res.status,
    stdout: res.stdout || "",
    stderr: res.stderr || "",
  };
}

afterEach(async () => {
  for (const pid of pidsToKill.splice(0)) {
    try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const s of sessionsToClean.splice(0)) {
    try { await s.stop(0); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 300))]); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R6-06: mock-worker verifies inherited FD 5 ITSELF owns kernel flock(LOCK_EX)", () => {
  it("rejects spoofed mock-worker with exit 99 and OVERLAP marker when FD 5 opens the exact probeLock inode WITHOUT holding flock while a sibling process holds flock(LOCK_EX)", async () => {
    const root = makeTempDir("cimedic-r6-06-sibling-");
    const treeDir = path.join(root, "tree");
    const probeDir = path.join(root, "probe");
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(probeDir, { recursive: true });
    const probeLock = path.join(probeDir, "t_r6_06_sibling.lock");

    // Start an independent sibling process holding kernel flock(LOCK_EX) on probeLock
    const holderPy = `
import fcntl, os, sys, time
fd = os.open(sys.argv[1], os.O_RDWR | os.O_CREAT, 0o600)
fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
sys.stdout.write("LOCK_HELD\\n")
sys.stdout.flush()
time.sleep(30)
`;
    const holder = spawn("/usr/bin/python3", ["-c", holderPy, probeLock], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    if (holder.pid) pidsToKill.push(holder.pid);

    await new Promise<void>((resolve, reject) => {
      let buf = "";
      const timer = setTimeout(() => reject(new Error("Timed out waiting for sibling flock holder")), 3000);
      holder.stdout?.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        if (buf.includes("LOCK_HELD")) {
          clearTimeout(timer);
          resolve();
        }
      });
      holder.once("exit", (code) => {
        clearTimeout(timer);
        reject(new Error(`Sibling holder exited early: ${String(code)}`));
      });
    });

    expect(tryKernelFlockProbe(probeLock)).toBe("locked_by_other");

    // Launch mock-worker with an UNLOCKED FD 5 pointing at the exact same probeLock inode
    const spoofed = execMockWorkerWithUnlockedFd5({
      probeLock,
      treeDir,
      taskId: "t_r6_06_sibling",
      outboxId: "o_r6_06_spoof",
    });

    expect(spoofed.status).toBe(99);
    const markers = fs.readdirSync(probeDir).filter((f) => f.startsWith("OVERLAP-t_r6_06_sibling-"));
    expect(markers.length).toBeGreaterThanOrEqual(1);
  });

  it("rejects spoofed mock-worker with exit 99 and OVERLAP marker when FD 5 opens probeLock unlocked and nobody holds flock, without silently acquiring the lock", () => {
    const root = makeTempDir("cimedic-r6-06-unheld-");
    const treeDir = path.join(root, "tree");
    const probeDir = path.join(root, "probe");
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(probeDir, { recursive: true });
    const probeLock = path.join(probeDir, "t_r6_06_unheld.lock");
    fs.writeFileSync(probeLock, "{}", { mode: 0o600 });

    expect(tryKernelFlockProbe(probeLock)).toBe("acquired_free");

    const spoofed = execMockWorkerWithUnlockedFd5({
      probeLock,
      treeDir,
      taskId: "t_r6_06_unheld",
      outboxId: "o_r6_06_unheld",
    });

    expect(spoofed.status).toBe(99);
    const markers = fs.readdirSync(probeDir).filter((f) => f.startsWith("OVERLAP-t_r6_06_unheld-"));
    expect(markers.length).toBeGreaterThanOrEqual(1);
    expect(tryKernelFlockProbe(probeLock)).toBe("acquired_free");
  });

  it("accepts genuine Group A -> execve -> Group B inherited flocked FD 5 from real startLauncher({ chaosProbe: true })", async () => {
    const root = makeTempDir("cimedic-r6-06-real-");
    const dataDir = path.join(root, "data");
    const treeDir = path.join(dataDir, "workspaces", "t_r6_06_real", "tree");
    const metaDir = path.join(dataDir, "workspaces", "t_r6_06_real", ".cimedic", "o_r6_06_real");
    const tempDir = path.join(dataDir, "workspaces", "t_r6_06_real", "tmp");
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const probeLock = path.join(dataDir, "probe", "t_r6_06_real.lock");

    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_r6_06_real",
      taskId: "t_r6_06_real",
      outboxId: "o_r6_06_real",
      role: "worker",
      command: process.execPath,
      args: [
        MOCK_WORKER_SCRIPT,
        "--mode",
        "noop",
        "--workspace",
        treeDir,
        "--chaos-probe",
        "--probe-lock",
        probeLock,
        "--task-id",
        "t_r6_06_real",
        "--outbox-id",
        "o_r6_06_real",
      ],
      chaosProbe: true,
      useSeatbelt: false,
    });
    sessionsToClean.push(session);

    await session.release();
    const res = await session.wait();
    expect(res.exitCode).toBe(0);

    const probeDir = path.dirname(probeLock);
    const overlaps = fs.existsSync(probeDir)
      ? fs.readdirSync(probeDir).filter((f) => f.startsWith("OVERLAP-"))
      : [];
    expect(overlaps).toEqual([]);
  });
});
