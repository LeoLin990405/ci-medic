// R7-02 (A1 #1, #2 / A2 C2 / R45④ / R45b② / C6-TR-03a[d], TR-09a, TR-10a[g]):
// 1. Fail-closed leader proc_start verification & Linux member stat verification:
//    - Empty/unavailable expected_leader_start MUST NOT allow leader PID to be verified or group to be classified "owned" (-pgid).
//    - Unreadable /proc/<pid>/stat for a live member in the same PGID MUST mark has_unverified=True (NEVER blind -pgid).
// 2. handleMainChildExit keeps the independent SIGKILL watchdog armed until kernel ESRCH and decouples lifecycle log I/O
//    from the group-B stop critical path (never runs sync appendLifecycle before reaping group B).
// 3. Parent-pipe EOF retries transient ownership verification failures within the bounded stop budget until kernel ESRCH,
//    and never leaks group B when racing with main child exit (finishing).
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
const chmodRestore: Array<{ readonly target: string; readonly mode: number }> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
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

async function waitForPositivePidFile(filePath: string, timeoutMs = 3000): Promise<number> {
  const dl = Date.now() + timeoutMs;
  while (Date.now() < dl) {
    if (fs.existsSync(filePath)) {
      const raw = fs.readFileSync(filePath, "utf8").trim();
      if (/^[1-9][0-9]*$/.test(raw)) {
        const pid = Number(raw);
        if (Number.isInteger(pid) && pid > 1) return pid;
      }
    }
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Timed out waiting for valid positive PID in ${filePath}`);
}

function extractConstPy(constName: string): string {
  const src = fs.readFileSync(path.resolve("src/execution/launcher.js"), "utf8");
  const re = new RegExp(`const ${constName} = \`([\\s\\S]*?)\`;`);
  const m = re.exec(src);
  if (!m?.[1]) {
    throw new Error(`Could not locate ${constName} in src/execution/launcher.js`);
  }
  return m[1].replace(/\\\\/g, "\\");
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
  for (const item of chmodRestore.splice(0).reverse()) {
    try { fs.chmodSync(item.target, item.mode); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R7-02: Fail-closed leader proc_start/stat verification & decoupled exit/EOF deadline reaper", () => {
  it("fail-closes leader proc_start verification when expected_leader_start is empty/unavailable AND when a Linux group member /proc/<pid>/stat is unreadable (NEVER sends -pgid)", async () => {
    // Part A: Real detached PGID leader carrying CIMEDIC_OUTBOX_ID, verified with EMPTY expected_leader_start ("unavailable")!
    const rootA = makeTempDir("cimedic-r7-02-empty-start-");
    const outboxA = "o_r7_02_empty_start";
    const leaderA = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, CIMEDIC_OUTBOX_ID: outboxA },
    });
    const pgidA = leaderA.pid!;
    pgidsToKill.push(pgidA);
    pidsToKill.push(pgidA);
    await new Promise((r) => setTimeout(r, 80));
    expect(isPidAlive(pgidA)).toBe(true);

    const watchdogScript = path.resolve("src/execution/watchdog.mjs");
    if (process.platform === "darwin") {
      // 1. DARWIN_VERIFY_PGID_PY with empty expected_leader_start MUST NOT classify group as "owned" or verify leader PID!
      const darwinVerifyPy = extractConstPy("DARWIN_VERIFY_PGID_PY");
      const verifyRes = spawnSync(
        "/usr/bin/python3",
        ["-c", darwinVerifyPy, String(pgidA), outboxA, ""],
        { encoding: "utf8", timeout: 3000 },
      );
      expect(verifyRes.status).toBe(0);
      const parsedVerify = JSON.parse((verifyRes.stdout || "{}").trim()) as { state: string; verifiedPids: number[] };
      expect(parsedVerify.state).not.toBe("owned");
      expect(parsedVerify.verifiedPids).not.toContain(pgidA);

      // 2. Pure-Node watchdog.mjs (Darwin) with empty expected_leader_start MUST NOT kill the live leader!
      const wdResA = spawnSync(
        process.execPath,
        [
          watchdogScript,
          String(Date.now() / 1000 - 1),
          String(pgidA),
          outboxA,
          "",
          "",
          JSON.stringify({ kind: "signal", signal: "SIGKILL" }),
          "0",
          "-1",
          "",
        ],
        { encoding: "utf8", timeout: 4000 },
      );
      expect(wdResA.status).toBe(0);
      await new Promise((r) => setTimeout(r, 80));
      expect(isPidAlive(pgidA)).toBe(true);
    }
    try { process.kill(-pgidA, "SIGKILL"); } catch { /* ignore */ }

    // Part B: Linux watchdog verify_linux() when a live member in the SAME PGID has unreadable /proc/<pid>/stat (chmod 0o000)
    // MUST mark has_unverified=True and NEVER send -pgid (sentinel MUST survive)!
    const rootB = makeTempDir("cimedic-r7-02-linux-stat-");
    const procRoot = path.join(rootB, "proc");
    fs.mkdirSync(procRoot, { recursive: true });

    const sentinelPidFile = path.join(rootB, "sentinel.pid");
    const leaderScript = path.join(rootB, "leader.mjs");
    fs.writeFileSync(
      leaderScript,
      `
import { spawn } from "node:child_process";
import fs from "node:fs";
const sentinel = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  stdio: "ignore",
  detached: false,
});
fs.writeFileSync(${JSON.stringify(`${sentinelPidFile}.tmp`)}, String(sentinel.pid), "utf8");
fs.renameSync(${JSON.stringify(`${sentinelPidFile}.tmp`)}, ${JSON.stringify(sentinelPidFile)});
sentinel.unref();
setInterval(() => {}, 1000);
`,
      "utf8",
    );
    const leaderB = spawn(process.execPath, [leaderScript], {
      detached: true,
      stdio: "ignore",
    });
    const pgidB = leaderB.pid!;
    pgidsToKill.push(pgidB);
    pidsToKill.push(pgidB);

    const sentinelPid = await waitForPositivePidFile(sentinelPidFile, 3000);
    pidsToKill.push(sentinelPid);
    expect(isPidAlive(pgidB)).toBe(true);
    expect(isPidAlive(sentinelPid)).toBe(true);

    const makeStatLine = (pid: number, comm: string, grp: number, startTicks: string): string => {
      const tail = ["S", "1", String(grp), "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", startTicks];
      return `${pid} (${comm}) ${tail.join(" ")}\n`;
    };
    const leaderDir = path.join(procRoot, String(pgidB));
    fs.mkdirSync(leaderDir, { recursive: true });
    fs.writeFileSync(path.join(leaderDir, "stat"), makeStatLine(pgidB, "node", pgidB, "777888"), "utf8");
    fs.writeFileSync(path.join(leaderDir, "environ"), "PATH=/usr/bin\0CIMEDIC_OUTBOX_ID=o_r7_02_lin\0", "utf8");

    // Sentinel is in the SAME PGID (os.getpgid(sentinelPid) === pgidB), but its /proc/<pid>/stat is unreadable (chmod 0o000)!
    const sentinelDir = path.join(procRoot, String(sentinelPid));
    fs.mkdirSync(sentinelDir, { recursive: true });
    const sentinelStatPath = path.join(sentinelDir, "stat");
    fs.writeFileSync(sentinelStatPath, makeStatLine(sentinelPid, "sentinel", pgidB, "777889"), "utf8");
    fs.chmodSync(sentinelStatPath, 0o000);
    chmodRestore.push({ target: sentinelStatPath, mode: 0o600 });

    const wdResB = spawnSync(
      process.execPath,
      [
        watchdogScript,
        String(Date.now() / 1000 - 1),
        String(pgidB),
        "o_r7_02_lin",
        "777888",
        "",
        JSON.stringify({ kind: "signal", signal: "SIGKILL" }),
        "0",
        "-1",
        "",
      ],
      {
        encoding: "utf8",
        timeout: 4000,
        env: {
          ...process.env,
          CIMEDIC_WATCHDOG_FORCE_PLATFORM: "linux",
          CIMEDIC_WATCHDOG_PROC_ROOT: procRoot,
        },
      },
    );
    expect(wdResB.status).toBe(0);
    await new Promise((r) => setTimeout(r, 100));

    // Sentinel MUST survive (NEVER killed via -pgid because its stat was unreadable!)
    expect(isPidAlive(sentinelPid)).toBe(true);
    try { process.kill(pgidB, "SIGKILL"); } catch { /* ignore */ }
    try { process.kill(sentinelPid, "SIGKILL"); } catch { /* ignore */ }
    expect(fs.existsSync(rootA)).toBe(true);
  }, 12000);

  it("keeps independent SIGKILL watchdog armed across main child exit and decouples exit lifecycle I/O from reaping lingering background children", async () => {
    // 1. Structural + live behavioral proof: handleMainChildExit MUST NOT run sync safeAppendLifecycle before confirmGroupEmpty
    //    and MUST NOT disarm the independent SIGKILL watchdog before kernel ESRCH!
    const root = makeTempDir("cimedic-r7-02-exit-reap-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    const lifecycleDir = path.join(dataDir, "lifecycle");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });
    fs.mkdirSync(lifecycleDir, { recursive: true });

    // Worker spawns an owned background child and exits cleanly when it receives SIGTERM;
    // meanwhile a slow pythonBinary delays launcher's in-process confirmGroupEmpty by 900ms,
    // so if handleMainChildExit canceled the active SIGKILL watchdog (grace=250ms) on leader exit,
    // the background child would still be alive at 750ms!
    const bgPidFile = path.join(root, "bg.pid");
    const bgReadyFile = path.join(root, "bg-ready.txt");
    const readyFile = path.join(root, "ready.txt");
    const workerScript = path.join(root, "worker-exit-bg.mjs");
    fs.writeFileSync(
      workerScript,
      `
import { spawn } from "node:child_process";
import fs from "node:fs";
const child = spawn(process.execPath, ["-e", ${JSON.stringify(`process.on("SIGTERM", () => {}); require("node:fs").writeFileSync(${JSON.stringify(bgReadyFile)}, "BG_OK"); setInterval(() => {}, 1000);`)}], {
  stdio: "ignore",
  detached: false,
  env: { ...process.env },
});
fs.writeFileSync(${JSON.stringify(bgPidFile)}, String(child.pid), "utf8");
child.unref();
process.on("SIGTERM", () => {
  process.exit(0);
});
const waitBg = setInterval(() => {
  if (fs.existsSync(${JSON.stringify(bgReadyFile)})) {
    clearInterval(waitBg);
    fs.writeFileSync(${JSON.stringify(readyFile)}, "READY", "utf8");
  }
}, 10);
setInterval(() => {}, 1000);
`,
      "utf8",
    );

    // Delay ONLY launcher's inline DARWIN_VERIFY_PGID_PY (which prints JSON {"state":...}) after leader exit,
    // NOT the independent SIGKILL_WATCHDOG_PY (which has target_epoch = float(sys.argv[1]))!
    const verifyCountFile = path.join(root, "verify-count.txt");
    const slowVerifyPy = path.join(root, "slow-verify-py.sh");
    fs.writeFileSync(
      slowVerifyPy,
      `#!/bin/sh
if [ "$1" = "-c" ] && echo "$2" | grep -q 'print(json.dumps({"state": state'; then
  n=0
  if [ -f "${verifyCountFile}" ]; then
    n=$(cat "${verifyCountFile}")
  fi
  n=$((n + 1))
  echo "$n" > "${verifyCountFile}"
  # First call is for SIGTERM; second call is confirmGroupEmpty after leader exits -> sleep 0.9s to stall in-process reap!
  if [ "$n" -ge 2 ]; then
    sleep 0.9
  fi
fi
exec /usr/bin/python3 "$@"
`,
      { mode: 0o755 },
    );

    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_r7_02_fifo",
      taskId: "t_r7_02_fifo",
      outboxId: "o_r7_02_fifo",
      role: "worker",
      command: process.execPath,
      args: [workerScript],
      pythonBinary: slowVerifyPy,
      useSeatbelt: false,
    });
    sessionsToClean.push(session);

    const started = await session.release();
    pgidsToKill.push(started.pgid);

    const readyDl = Date.now() + 3000;
    while (!fs.existsSync(readyFile) && Date.now() < readyDl) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(fs.existsSync(readyFile)).toBe(true);
    const bgPid = await waitForPositivePidFile(bgPidFile, 3000);
    pidsToKill.push(bgPid);
    expect(isPidAlive(bgPid)).toBe(true);

    // Replace lifecycle file with a FIFO right before stop() so any blocking open/write on exit would fail/stall
    const fifoPath = path.join(lifecycleDir, "g_r7_02_fifo.jsonl");
    try { fs.unlinkSync(fifoPath); } catch { /* ignore */ }
    const mkfifoRes = spawnSync("/usr/bin/mkfifo", [fifoPath], { encoding: "utf8" });
    expect(mkfifoRes.status).toBe(0);

    // Issue stop(250): arms independent 250ms SIGKILL watchdog + sends SIGTERM;
    // leader exits immediately on SIGTERM leaving bgPid alive while in-process confirmGroupEmpty is stalled 900ms!
    // Because the independent SIGKILL watchdog MUST remain armed until kernel ESRCH, bgPid MUST die well before 700ms!
    const t0 = Date.now();
    await session.stop(250);
    const killDl = Date.now() + 750;
    while (isPidAlive(bgPid) && Date.now() < killDl) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const bgKillElapsed = Date.now() - t0;
    const bgAliveAt750 = isPidAlive(bgPid);

    const exitInfo = await session.wait();
    expect(bgAliveAt750).toBe(false);
    expect(bgKillElapsed).toBeLessThan(750);
    expect(exitInfo.groupEmptyConfirmed).toBe(true);
  }, 12000);

  it("parent-pipe EOF retries transient ownership verification failures across bounded budget and terminates group B to confirmed kernel ESRCH", async () => {
    const root = makeTempDir("cimedic-r7-02-eof-retry-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    // Wrapper that returns transient "unconfirmed" for the FIRST 4 inline verification calls, then delegates to real python3!
    const countFile = path.join(root, "eof-verify-count.txt");
    const flakyPy = path.join(root, "flaky-eof-py.sh");
    fs.writeFileSync(
      flakyPy,
      `#!/bin/sh
if [ "$1" = "-c" ] && echo "$2" | grep -q 'print(json.dumps({"state": state'; then
  n=0
  if [ -f "${countFile}" ]; then
    n=$(cat "${countFile}")
  fi
  n=$((n + 1))
  echo "$n" > "${countFile}"
  if [ "$n" -le 4 ]; then
    echo '{"state":"unconfirmed","verifiedPids":[]}'
    exit 0
  fi
fi
exec /usr/bin/python3 "$@"
`,
      { mode: 0o755 },
    );

    const readyFile = path.join(root, "eof-ready.txt");
    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_r7_02_eof",
      taskId: "t_r7_02_eof",
      outboxId: "o_r7_02_eof",
      role: "worker",
      command: process.execPath,
      args: [
        "-e",
        `require("node:fs").writeFileSync(${JSON.stringify(readyFile)}, "OK"); setInterval(() => {}, 1000);`,
      ],
      pythonBinary: flakyPy,
      useSeatbelt: false,
    });
    sessionsToClean.push(session);

    const started = await session.release();
    pgidsToKill.push(started.pgid);

    const readyDl = Date.now() + 3000;
    while (!fs.existsSync(readyFile) && Date.now() < readyDl) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(fs.existsSync(readyFile)).toBe(true);
    expect(isGroupAlive(started.pgid)).toBe(true);

    // Close parent pipe (simulating host crash / EOF)
    const t0 = Date.now();
    session.closeParentPipe();
    await session.wait();

    // Wait briefly for kernel reap after launcher exits
    const reapDl = Date.now() + 500;
    while (isGroupAlive(started.pgid) && Date.now() < reapDl) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const elapsed = Date.now() - t0;

    expect(isGroupAlive(started.pgid)).toBe(false);
    expect(elapsed).toBeLessThanOrEqual(1000);
    const attempts = fs.existsSync(countFile) ? Number(fs.readFileSync(countFile, "utf8").trim()) : 0;
    expect(attempts).toBeGreaterThanOrEqual(2);
  }, 12000);
});
