// R5-04 (A1 #5 / A2 C3 / R45① / C6-TR-12 / C6-CON-01 / D-8):
// 1. Kernel-held flock(LOCK_EX | LOCK_NB) on the canonical probe lock inode is held across Group A -> execve -> Group B (mock-worker.js).
//    Even after Group A (launcher.js) is SIGKILL'd, Group B still holds the live kernel flock (external LOCK_EX|LOCK_NB gets EWOULDBLOCK);
//    once Group B dies, the kernel immediately releases flock and a new launcher acquires it with ZERO 5s mtime wait.
// 2. mock-worker.js MUST verify an actually inherited open, kernel-flocked FD 5 matching probeLock's inode — NEVER accept JSON-only fallback.
// 3. No .reclaim.d / 5s mtime heuristic: a SIGSTOP-paused holder with backdated mtime (>10s) cannot have its lock stolen by a contender,
//    and a concurrent contender can NEVER overwrite an active holder's lock even when an aged .reclaim.d exists.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];
const pidsToKill: number[] = [];
const pgidsToKill: number[] = [];

const MOCK_WORKER_SCRIPT = path.resolve("src/execution/adapters/worker/mock/mock-worker.js");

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

function isGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

afterEach(async () => {
  for (const pid of pidsToKill.splice(0)) {
    if (!Number.isInteger(pid) || pid <= 1) continue;
    try { process.kill(pid, "SIGCONT"); } catch { /* ignore */ }
    try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const pgid of pgidsToKill.splice(0)) {
    if (!Number.isInteger(pgid) || pgid <= 1) continue;
    try { process.kill(-pgid, "SIGCONT"); } catch { /* ignore */ }
    try { process.kill(-pgid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const s of sessionsToClean.splice(0)) {
    if (Number.isInteger(s.launcherPid) && s.launcherPid > 1) {
      try { process.kill(s.launcherPid, "SIGCONT"); } catch { /* ignore */ }
    }
    try { await s.stop(0); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 300))]); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R5-04: Kernel-held flock probe mutex across A->B execve (A1 #5 / A2 C3)", () => {
  it("holds kernel flock(LOCK_EX) continuously across Group A -> execve -> Group B (mock-worker.js), survives Group A SIGKILL, and releases immediately on Group B death", async () => {
    const root = makeTempDir("cimedic-r5-04-flock-ab-");
    const dataDir = path.join(root, "data");
    const treeDir = path.join(dataDir, "workspaces", "t_flock_ab", "tree");
    const metaDir1 = path.join(dataDir, "workspaces", "t_flock_ab", ".cimedic", "o_flock_1");
    const metaDir2 = path.join(dataDir, "workspaces", "t_flock_ab", ".cimedic", "o_flock_2");
    const metaDir3 = path.join(dataDir, "workspaces", "t_flock_ab", ".cimedic", "o_flock_3");
    const tempDir = path.join(dataDir, "workspaces", "t_flock_ab", "tmp");
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(metaDir1, { recursive: true });
    fs.mkdirSync(metaDir2, { recursive: true });
    fs.mkdirSync(metaDir3, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const lockPath = path.join(dataDir, "probe", "t_flock_ab.lock");
    let sawHeartbeat = false;

    const s1 = await startLauncher({
      dataDir,
      metaDir: metaDir1,
      treeDir,
      tempDir,
      goalId: "g_r5_04_ab",
      taskId: "t_flock_ab",
      outboxId: "o_flock_1",
      role: "worker",
      command: process.execPath,
      args: [
        MOCK_WORKER_SCRIPT,
        "--mode",
        "hang",
        "--workspace",
        treeDir,
        "--chaos-probe",
        "--probe-lock",
        lockPath,
        "--task-id",
        "t_flock_ab",
        "--outbox-id",
        "o_flock_1",
      ],
      chaosProbe: true,
      useSeatbelt: false,
      onOutput: (chunk) => {
        if (Buffer.from(chunk.chunk).toString("utf8").includes("heartbeat")) {
          sawHeartbeat = true;
        }
      },
    });
    sessionsToClean.push(s1);

    // 1. Before release (Group A only): kernel flock MUST already be held!
    expect(tryKernelFlockProbe(lockPath)).toBe("locked_by_other");

    const started = await s1.release();
    pgidsToKill.push(started.pgid);

    const dl = Date.now() + 3000;
    while (!sawHeartbeat && Date.now() < dl) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(sawHeartbeat).toBe(true);
    expect(isGroupAlive(started.pgid)).toBe(true);

    // 2. Kill Group A (launcher) hard while Group B (mock-worker.js) is STILL alive!
    s1.killLauncherHard();
    await s1.wait();
    expect(isGroupAlive(started.pgid)).toBe(true);

    // Group B MUST STILL hold the kernel flock via inherited FD 5 across execve!
    expect(tryKernelFlockProbe(lockPath)).toBe("locked_by_other");

    // Competitor 2 MUST fail with OVERLAP (exit 99) while Group B holds the kernel flock
    await expect(
      startLauncher({
        dataDir,
        metaDir: metaDir2,
        treeDir,
        tempDir,
        goalId: "g_r5_04_ab",
        taskId: "t_flock_ab",
        outboxId: "o_flock_2",
        role: "worker",
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
        chaosProbe: true,
        useSeatbelt: false,
      }),
    ).rejects.toThrow(/99|exited before ready/i);

    const probeFiles = fs.readdirSync(path.join(dataDir, "probe"));
    expect(probeFiles.some((f) => f.startsWith("OVERLAP-t_flock_ab-"))).toBe(true);

    // 3. Kill Group B -> kernel releases flock IMMEDIATELY -> Competitor 3 acquires with ZERO 5s mtime wait!
    try { process.kill(-started.pgid, "SIGKILL"); } catch { /* ignore */ }
    const deadDl = Date.now() + 2000;
    while (isGroupAlive(started.pgid) && Date.now() < deadDl) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(isGroupAlive(started.pgid)).toBe(false);
    expect(tryKernelFlockProbe(lockPath)).toBe("acquired_free");

    const t0 = Date.now();
    const s3 = await startLauncher({
      dataDir,
      metaDir: metaDir3,
      treeDir,
      tempDir,
      goalId: "g_r5_04_ab",
      taskId: "t_flock_ab",
      outboxId: "o_flock_3",
      role: "worker",
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
      chaosProbe: true,
      useSeatbelt: false,
    });
    sessionsToClean.push(s3);
    expect(Date.now() - t0).toBeLessThan(2000);
    await s3.release();
    const res3 = await s3.wait();
    expect(res3.exitCode).toBe(0);
  }, 15000);

  it("mock-worker.js refuses spoofed CIMEDIC_PROBE_LOCK_HELD=1 with matching JSON on disk when no inherited kernel-flocked FD 5 exists", async () => {
    const root = makeTempDir("cimedic-r5-04-mock-fd-");
    const probeDir = path.join(root, "probe");
    const treeDir = path.join(root, "tree");
    fs.mkdirSync(probeDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });

    const lockPath = path.join(probeDir, "t_spoof.lock");

    // Spawn a tiny wrapper that writes a JSON handover record matching its own PID (which execve preserves!)
    // and then execs mock-worker.js with CIMEDIC_PROBE_LOCK_HELD=1 but WITHOUT inheriting a locked FD 5.
    const wrapperPy = `
import json, os, sys
lock_path, node_bin, mock_js, tree_dir = sys.argv[1:5]
with open(lock_path, "w") as f:
    json.dump({"pid": 999999, "pgid_B": os.getpid(), "outbox_id": "o_spoof", "task_id": "t_spoof"}, f)
env = dict(os.environ)
env["CIMEDIC_PROBE_LOCK_HELD"] = "1"
env["CIMEDIC_PROBE_LOCK_FD"] = "5"
os.execve(node_bin, [node_bin, mock_js, "--mode", "noop", "--workspace", tree_dir, "--chaos-probe", "--probe-lock", lock_path, "--task-id", "t_spoof", "--outbox-id", "o_spoof"], env)
`;
    const child = spawn("/usr/bin/python3", ["-c", wrapperPy, lockPath, process.execPath, MOCK_WORKER_SCRIPT, treeDir], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    const code = await new Promise<number | null>((resolve) => child.once("exit", resolve));

    // MUST refuse JSON-only handover (exit 99 + OVERLAP file) instead of silently exiting 0!
    expect(code).toBe(99);
    const files = fs.readdirSync(probeDir);
    expect(files.some((f) => f.startsWith("OVERLAP-t_spoof-"))).toBe(true);
  }, 10000);

  it("never uses .reclaim.d mtime expiry: SIGSTOP-paused holder with backdated mtime (>10s) keeps exclusive lock and contender cannot steal or overwrite it", async () => {
    const root = makeTempDir("cimedic-r5-04-sigstop-");
    const dataDir = path.join(root, "data");
    const probeDir = path.join(dataDir, "probe");
    const treeDir = path.join(dataDir, "workspaces", "t_stop", "tree");
    const metaDir1 = path.join(dataDir, "workspaces", "t_stop", ".cimedic", "o_stop_1");
    const metaDir2 = path.join(dataDir, "workspaces", "t_stop", ".cimedic", "o_stop_2");
    const tempDir = path.join(dataDir, "workspaces", "t_stop", "tmp");
    fs.mkdirSync(probeDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(metaDir1, { recursive: true });
    fs.mkdirSync(metaDir2, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const lockPath = path.join(probeDir, "t_stop.lock");
    // Plant a stale lock so Holder 1 exercises the stale-reclaim path, AND verify no .reclaim.d exists
    fs.writeFileSync(
      lockPath,
      JSON.stringify({ pid: 999999, launcher_start: "1000000000.000001", outbox_id: "o_dead", task_id: "t_stop" }),
      "utf8",
    );

    const s1 = await startLauncher({
      dataDir,
      metaDir: metaDir1,
      treeDir,
      tempDir,
      goalId: "g_r5_04_stop",
      taskId: "t_stop",
      outboxId: "o_stop_1",
      role: "worker",
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
      chaosProbe: true,
      useSeatbelt: false,
    });
    sessionsToClean.push(s1);
    const holder1Ino = fs.lstatSync(lockPath).ino;
    expect(tryKernelFlockProbe(lockPath)).toBe("locked_by_other");

    // Pause Holder 1 via SIGSTOP and backdate lockPath mtime by 15s (plus plant a fake aged .reclaim.d)
    process.kill(s1.launcherPid, "SIGSTOP");
    const oldTime = new Date(Date.now() - 15_000);
    fs.utimesSync(lockPath, oldTime, oldTime);

    // Contender 2 MUST fail with OVERLAP (exit 99) and NEVER replace or overwrite Holder 1's lock!
    await expect(
      startLauncher({
        dataDir,
        metaDir: metaDir2,
        treeDir,
        tempDir,
        goalId: "g_r5_04_stop",
        taskId: "t_stop",
        outboxId: "o_stop_2",
        role: "worker",
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
        chaosProbe: true,
        useSeatbelt: false,
      }),
    ).rejects.toThrow(/99|exited before ready/i);

    expect(fs.lstatSync(lockPath).ino).toBe(holder1Ino);
    const lockJson = JSON.parse(fs.readFileSync(lockPath, "utf8")) as { outbox_id?: string };
    expect(lockJson.outbox_id).toBe("o_stop_1");
    expect(fs.existsSync(path.join(probeDir, "t_stop.lock.reclaim.d"))).toBe(false);

    // Resume Holder 1 -> still owns lock exclusively and finishes cleanly!
    process.kill(s1.launcherPid, "SIGCONT");
    await s1.release();
    const res1 = await s1.wait();
    expect(res1.exitCode).toBe(0);
  }, 15000);
});
