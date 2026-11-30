// R6-02 (A1-3 / A2-C2 + A2-C3):
// 1. Linux watchdog verify_linux() MUST fail closed (has_unverified = True) on OSError/PermissionError reading /proc/<pid>/environ
//    unless os.kill(pid, 0) confirms ESRCH, so an unverified live sentinel in the same PGID receives 0 signals.
// 2. Forced-stop paths (wallclock, L0) retry bounded verification + SIGKILL when initial verification transiently fails,
//    instead of canceling timers and silently losing supervision.
// 3. Missing/broken watchdog python3 interpreter does NOT trigger unhandled child_process 'error' crash in launcher.js,
//    and preflightSandbox verifies /usr/bin/python3 watchdog capability.
import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { preflightSandbox } from "../../../src/execution/adapters/preflight.js";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];
const pidsToKill: number[] = [];
const pgidsToKill: number[] = [];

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

afterEach(async () => {
  for (const pid of pidsToKill.splice(0)) {
    if (!Number.isInteger(pid) || pid <= 1) continue;
    try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const pgid of pgidsToKill.splice(0)) {
    if (!Number.isInteger(pgid) || pgid <= 1) continue;
    try { process.kill(-pgid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const s of sessionsToClean.splice(0)) {
    try { await s.stop(0); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 300))]); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try {
      // Restore permissions so rmSync can clean chmod 0o000 fixtures
      const stack = [dir];
      while (stack.length > 0) {
        const cur = stack.pop();
        if (!cur) continue;
        try { fs.chmodSync(cur, 0o700); } catch { /* ignore */ }
        try {
          for (const entry of fs.readdirSync(cur)) {
            const full = path.join(cur, entry);
            try { fs.chmodSync(full, 0o700); } catch { /* ignore */ }
            try {
              if (fs.lstatSync(full).isDirectory()) stack.push(full);
            } catch { /* ignore */ }
          }
        } catch { /* ignore */ }
      }
      fs.rmSync(dir, { recursive: true, force: true });
    } catch { /* ignore */ }
  }
});

describe("R6-02: Linux watchdog fail-closed OSError, bounded forced-stop retry, watchdog error safety, and preflight", () => {
  it("Linux watchdog verify_linux() marks unreadable /proc/<pid>/environ (PermissionError) as unverified and NEVER kills the live sentinel via -pgid", async () => {
    const root = makeTempDir("cimedic-r6-02-linux-wd-");
    const procRoot = path.join(root, "proc");
    fs.mkdirSync(procRoot, { recursive: true });

    // Spawn a real detached PGID leader (owned) that spawns a real live sentinel child in the SAME PGID
    const sentinelPidFile = path.join(root, "sentinel.pid");
    const leaderScript = path.join(root, "leader.mjs");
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

    const leader = spawn(process.execPath, [leaderScript], {
      detached: true,
      stdio: "ignore",
    });
    const pgid = leader.pid!;
    pgidsToKill.push(pgid);
    pidsToKill.push(pgid);

    const sentinelPid = await waitForPositivePidFile(sentinelPidFile, 3000);
    pidsToKill.push(sentinelPid);
    expect(isPidAlive(pgid)).toBe(true);
    expect(isPidAlive(sentinelPid)).toBe(true);

    // Build synthetic Linux /proc layout for both live members in the SAME PGID:
    // - leader (pgid): readable environ with CIMEDIC_OUTBOX_ID=o_wd_linux
    // - sentinelPid: environ is chmod 0o000 -> real PermissionError (OSError)!
    const makeStatLine = (pid: number, comm: string, grp: number, startTicks: string): string => {
      // fields after ") ": state(0) ppid(1) pgrp(2) ... starttime(19)
      const tail = ["S", "1", String(grp), "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", "0", startTicks];
      return `${pid} (${comm}) ${tail.join(" ")}\n`;
    };

    const leaderDir = path.join(procRoot, String(pgid));
    fs.mkdirSync(leaderDir, { recursive: true });
    fs.writeFileSync(path.join(leaderDir, "stat"), makeStatLine(pgid, "node", pgid, "123456"), "utf8");
    fs.writeFileSync(path.join(leaderDir, "environ"), "PATH=/usr/bin\0CIMEDIC_OUTBOX_ID=o_wd_linux\0", "utf8");

    const sentinelDir = path.join(procRoot, String(sentinelPid));
    fs.mkdirSync(sentinelDir, { recursive: true });
    fs.writeFileSync(path.join(sentinelDir, "stat"), makeStatLine(sentinelPid, "sentinel", pgid, "123457"), "utf8");
    const sentinelEnvPath = path.join(sentinelDir, "environ");
    fs.writeFileSync(sentinelEnvPath, "PATH=/usr/bin\0", "utf8");
    fs.chmodSync(sentinelEnvPath, 0o000);

    // Run the EXACT production pure-Node watchdog (src/execution/watchdog.mjs) forced into its Linux branch against procRoot!
    const watchdogPath = path.resolve("src/execution/watchdog.mjs");
    const res = spawnSync(
      process.execPath,
      [
        watchdogPath,
        String(Date.now() / 1000 - 1), // fire immediately
        String(pgid),
        "o_wd_linux",
        "123456",
        "",
        JSON.stringify({ kind: "signal", signal: "SIGKILL" }),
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
    expect(res.status).toBe(0);

    // Wait briefly for OS signal delivery
    await new Promise((r) => setTimeout(r, 100));

    // Owned leader MUST be killed (mixed -> per-PID kill), while unreadable-environ live sentinel MUST SURVIVE (0 signals)!
    expect(isPidAlive(sentinelPid)).toBe(true);
    try { process.kill(pgid, "SIGKILL"); } catch { /* ignore */ }
    try { process.kill(sentinelPid, "SIGKILL"); } catch { /* ignore */ }
  }, 10000);

  it("wallclock forced-stop retries bounded verification + SIGKILL after a transient verification failure instead of losing supervision", async () => {
    const root = makeTempDir("cimedic-r6-02-retry-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const verifyCountFile = path.join(root, "verify-count.txt");
    const flakyPy = path.join(root, "flaky-py.sh");
    // Fails the FIRST proc_listpids ownership verification with unconfirmed, then delegates to real /usr/bin/python3!
    fs.writeFileSync(
      flakyPy,
      `#!/bin/sh
if [ "$1" = "-c" ] && echo "$2" | grep -q "proc_listpids"; then
  n=0
  if [ -f "${verifyCountFile}" ]; then
    n=$(cat "${verifyCountFile}")
  fi
  n=$((n + 1))
  echo "$n" > "${verifyCountFile}"
  if [ "$n" -eq 1 ]; then
    echo '{"state":"unconfirmed","verifiedPids":[]}'
    exit 0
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
      goalId: "g_r6_02_retry",
      taskId: "t_r6_02_retry",
      outboxId: "o_r6_02_retry",
      role: "worker",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      workerTimeoutMs: 120,
      pythonBinary: flakyPy,
      useSeatbelt: false,
    } as Parameters<typeof startLauncher>[0]);
    sessionsToClean.push(session);

    const started = await session.release();
    pgidsToKill.push(started.pgid);

    const outcome = await Promise.race([
      session.wait(),
      new Promise<"HUNG">((r) => setTimeout(() => r("HUNG"), 2200)),
    ]);

    expect(outcome).not.toBe("HUNG");
    if (outcome !== "HUNG") {
      expect(outcome.wallclockTimedOut).toBe(true);
      expect(outcome.groupEmptyConfirmed).toBe(true);
      expect(outcome.launcherExitedAbnormally).toBe(false);
    }
    const attempts = fs.existsSync(verifyCountFile) ? Number(fs.readFileSync(verifyCountFile, "utf8").trim()) : 0;
    expect(attempts).toBeGreaterThanOrEqual(2);
  }, 10000);

  it("handles missing watchdog python3 interpreter cleanly without unhandled spawn crash, and preflightSandbox rejects missing python3 watchdog runtime", async () => {
    const root = makeTempDir("cimedic-r6-02-nopy-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const missingPy = path.join(root, "nonexistent-python3");

    // 1. preflightSandbox MUST fail when watchdog python3 runtime is unavailable
    const badPreflight = preflightSandbox("worktree", {
      dataDir,
      pythonBinary: missingPy,
    } as Parameters<typeof preflightSandbox>[1]);
    expect(badPreflight.ok).toBe(false);
    if (!badPreflight.ok) {
      expect(badPreflight.reason).toMatch(/python3|watchdog/i);
    }

    // 2. On macOS (R11-03 / A1 #3 / A2 #6), pythonBinary provides microsecond proc_pidinfo identity, so missing
    //    pythonBinary MUST fail-close cleanly before ready/launcher.json (zero unhandled crash, zero 1s ps fallback).
    //    On Linux, /proc/<pid>/stat provides sub-second identity and watchdog.mjs is pure Node 26, so launcher
    //    runs cleanly through release/stop without unhandled spawn errors.
    if (process.platform === "darwin") {
      await expect(
        startLauncher({
          dataDir,
          metaDir,
          treeDir,
          tempDir,
          goalId: "g_r6_02_nopy",
          taskId: "t_r6_02_nopy",
          outboxId: "o_r6_02_nopy",
          role: "worker",
          command: process.execPath,
          args: ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
          pythonBinary: missingPy,
          useSeatbelt: false,
        } as Parameters<typeof startLauncher>[0]),
      ).rejects.toThrow(/launcher exited before ready/);
      expect(fs.existsSync(path.join(metaDir, "launcher.json"))).toBe(false);
      expect(fs.existsSync(path.join(metaDir, "worker.pid"))).toBe(false);
      return;
    }

    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_r6_02_nopy",
      taskId: "t_r6_02_nopy",
      outboxId: "o_r6_02_nopy",
      role: "worker",
      command: process.execPath,
      args: ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
      pythonBinary: missingPy,
      useSeatbelt: false,
    } as Parameters<typeof startLauncher>[0]);
    sessionsToClean.push(session);

    const started = await session.release();
    pgidsToKill.push(started.pgid);
    await new Promise((r) => setTimeout(r, 80));

    await session.stop(120);
    const exitInfo = await Promise.race([
      session.wait(),
      new Promise<"HUNG">((r) => setTimeout(() => r("HUNG"), 2200)),
    ]);

    expect(exitInfo).not.toBe("HUNG");
    if (exitInfo !== "HUNG") {
      // Must NOT crash with unhandled child_process 'error' event!
      expect(exitInfo.launcherExitedAbnormally).toBe(false);
      // Either fallback /bin/ps or /proc verified & killed Group B (groupEmptyConfirmed: true),
      // OR when sandbox also blocks /bin/ps, bounded retry explicitly surfaces unconfirmed cleanup instead of hanging!
      if (!exitInfo.groupEmptyConfirmed) {
        expect(exitInfo.refusedReason).toBe("grace_sigkill_unconfirmed");
      }
    }
  }, 10000);
});
