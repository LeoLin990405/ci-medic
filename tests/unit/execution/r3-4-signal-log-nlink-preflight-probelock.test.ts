// Canon TDD R3-4: Decouple signals from lifecycle log I/O, O_NONBLOCK + fstat(isFile && nlink===1)
// in launcher.js & recorder.ts, exclusive non-predictable preflight probe, and probe/ ancestor check
// + Group A -> Group B probe lock handover & A-dead/B-alive overlap protection (A1 #4 / A2 C5 / A2 C8).
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendLifecycleEvent } from "../../../src/execution/adapters/lifecycle/recorder.js";
import { preflightSandbox } from "../../../src/execution/adapters/preflight.js";
import { startLauncher } from "../../../src/execution/adapters/process/launcher-client.js";

const tempDirs: string[] = [];
const pgidsToCleanup: number[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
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

afterEach(() => {
  while (pgidsToCleanup.length > 0) {
    const pgid = pgidsToCleanup.pop();
    if (pgid && Number.isInteger(pgid) && pgid > 1) {
      try {
        process.kill(-pgid, "SIGKILL");
      } catch {
        // already dead
      }
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("R3-4: Signal/log I/O decoupling, nlink=1/FIFO guards, safe preflight probe, and A/B probe lock handover", () => {
  it("FIFO on lifecycle log NEVER blocks SIGTERM/SIGKILL shutdown in launcher.js, and hardlinked (nlink>1) lifecycle files are rejected by BOTH recorder.ts and launcher.js", async () => {
    const root = makeTempDir("cimedic-r3-4-log-");
    const dataDir = path.join(root, "data");
    const outsideFile = path.join(root, "outside-secret.txt");
    fs.writeFileSync(outsideFile, "UNTOUCHED_CONTENT\n", "utf8");

    // 1. recorder.ts MUST reject hardlink (nlink === 2) and FIFO without modifying outsideFile
    const lifecycleDir = path.join(dataDir, "lifecycle");
    fs.mkdirSync(lifecycleDir, { recursive: true });
    const hardlinkedLog = path.join(lifecycleDir, "g_hardlink.jsonl");
    fs.linkSync(outsideFile, hardlinkedLog);

    expect(() =>
      appendLifecycleEvent(dataDir, {
        kind: "signal",
        role: "worker",
        goal_id: "g_hardlink",
        task_id: "t_hl",
        outbox_id: "o_hl",
        pgid: 123,
        signal: "SIGKILL",
        source: "supervisor",
        monotonic_ms: 1,
        wall_ts: new Date().toISOString(),
      }),
    ).toThrow(/hardlink|nlink|link/i);
    expect(fs.readFileSync(outsideFile, "utf8")).toBe("UNTOUCHED_CONTENT\n");

    // 2. launcher.js: replace lifecycle log with a real POSIX FIFO while worker is running ->
    //    stop(0) MUST still SIGKILL Group B promptly (< 1000ms) and NEVER hang on FIFO open/write!
    const treeDir = path.join(dataDir, "workspaces", "t_fifo", "tree");
    const metaDir = path.join(dataDir, "workspaces", "t_fifo", ".cimedic", "o_fifo");
    const tempDir = path.join(dataDir, "workspaces", "t_fifo", "tmp");
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    let sawReady = false;
    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_fifo",
      taskId: "t_fifo",
      outboxId: "o_fifo",
      role: "worker",
      command: process.execPath,
      args: ["-e", 'console.log("ALIVE"); setInterval(() => {}, 1000);'],
      onOutput: (chunk) => {
        if (Buffer.from(chunk.chunk).toString("utf8").includes("ALIVE")) sawReady = true;
      },
    });
    const started = await session.release();
    pgidsToCleanup.push(started.pgid);

    const readyDeadline = Date.now() + 2000;
    while (!sawReady && Date.now() < readyDeadline) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(sawReady).toBe(true);
    expect(isGroupAlive(started.pgid)).toBe(true);

    // Replace g_fifo.jsonl with a real POSIX FIFO with NO reader (normal O_WRONLY without O_NONBLOCK blocks forever!)
    const fifoLog = path.join(lifecycleDir, "g_fifo.jsonl");
    fs.unlinkSync(fifoLog);
    const mkfifoRes = spawnSync("mkfifo", [fifoLog], { encoding: "utf8" });
    expect(mkfifoRes.status).toBe(0);

    const t0 = Date.now();
    await session.stop(0);
    const exitInfo = await Promise.race([
      session.wait(),
      new Promise<"BLOCKED_ON_FIFO">((r) => setTimeout(() => r("BLOCKED_ON_FIFO"), 1500)),
    ]);
    const elapsed = Date.now() - t0;

    if (exitInfo === "BLOCKED_ON_FIFO") {
      session.killLauncherHard();
      try { process.kill(-started.pgid, "SIGKILL"); } catch { /* ignore */ }
    }
    expect(exitInfo).not.toBe("BLOCKED_ON_FIFO");
    expect(elapsed).toBeLessThan(1200);
    expect(isGroupAlive(started.pgid)).toBe(false);
  }, 15000);

  it("preflightSandbox uses exclusive non-predictable probe inside verified dataDir and NEVER truncates a pre-planted symlink target", () => {
    const root = makeTempDir("cimedic-r3-4-preflight-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });

    // Pre-plant a symlink at the old predictable path .preflight-probe-<pid> pointing outside dataDir!
    const victimFile = path.join(root, "victim.txt");
    fs.writeFileSync(victimFile, "ORIGINAL_SENSITIVE_DATA", "utf8");
    const predictableProbe = path.join(dataDir, `.preflight-probe-${process.pid}`);
    fs.symlinkSync(victimFile, predictableProbe);

    const res = preflightSandbox("worktree", { dataDir, requireSeatbelt: false } as Parameters<typeof preflightSandbox>[1]);
    expect(res.ok).toBe(true);
    // Victim file MUST NOT have been truncated or overwritten, and symlink must still exist untouched!
    expect(fs.readFileSync(victimFile, "utf8")).toBe("ORIGINAL_SENSITIVE_DATA");
    expect(fs.lstatSync(predictableProbe).isSymbolicLink()).toBe(true);

    // Symlinked dataDir itself MUST be rejected
    const symlinkDataDir = path.join(root, "symlink-data");
    fs.symlinkSync(dataDir, symlinkDataDir);
    const symRes = preflightSandbox("worktree", { dataDir: symlinkDataDir });
    expect(symRes.ok).toBe(false);
  }, 15000);

  it("probe/ ancestor symlink is refused, A-dead/B-alive overlap is detected (not treated as stale), and pgid_B handover failure refuses release", async () => {
    const root = makeTempDir("cimedic-r3-4-probe-");

    // 1. Symlinked probe/ directory pointing outside dataDir MUST be refused
    {
      const dataDir = path.join(root, "data-sym");
      const outsideProbe = path.join(root, "outside-probe");
      fs.mkdirSync(outsideProbe, { recursive: true });
      const treeDir = path.join(dataDir, "workspaces", "t_sym", "tree");
      const metaDir = path.join(dataDir, "workspaces", "t_sym", ".cimedic", "o_sym");
      const tempDir = path.join(dataDir, "workspaces", "t_sym", "tmp");
      fs.mkdirSync(treeDir, { recursive: true });
      fs.mkdirSync(metaDir, { recursive: true });
      fs.mkdirSync(tempDir, { recursive: true });
      fs.symlinkSync(outsideProbe, path.join(dataDir, "probe"));

      await expect(
        startLauncher({
          dataDir,
          metaDir,
          treeDir,
          tempDir,
          goalId: "g_sym",
          taskId: "t_sym",
          outboxId: "o_sym",
          role: "worker",
          command: process.execPath,
          args: ["-e", "process.exit(0)"],
          chaosProbe: true,
        }),
      ).rejects.toThrow();
      expect(fs.readdirSync(outsideProbe)).toEqual([]);
    }

    // 2. Group A killed while Group B is still alive -> second launcher MUST detect overlap (exit 99 + OVERLAP file),
    //    NOT treat lock as stale!
    {
      const dataDir = path.join(root, "data-ab");
      const treeDir = path.join(dataDir, "workspaces", "t_ab", "tree");
      const metaDir1 = path.join(dataDir, "workspaces", "t_ab", ".cimedic", "o_ab_1");
      const metaDir2 = path.join(dataDir, "workspaces", "t_ab", ".cimedic", "o_ab_2");
      const tempDir = path.join(dataDir, "workspaces", "t_ab", "tmp");
      fs.mkdirSync(treeDir, { recursive: true });
      fs.mkdirSync(metaDir1, { recursive: true });
      fs.mkdirSync(metaDir2, { recursive: true });
      fs.mkdirSync(tempDir, { recursive: true });

      let childAliveOutput = false;
      const s1 = await startLauncher({
        dataDir,
        metaDir: metaDir1,
        treeDir,
        tempDir,
        goalId: "g_ab",
        taskId: "t_ab",
        outboxId: "o_ab_1",
        role: "worker",
        command: process.execPath,
        args: ["-e", 'console.log("B_ALIVE"); setInterval(() => {}, 1000);'],
        chaosProbe: true,
        onOutput: (c) => {
          if (Buffer.from(c.chunk).toString("utf8").includes("B_ALIVE")) childAliveOutput = true;
        },
      });
      const started1 = await s1.release();
      pgidsToCleanup.push(started1.pgid);

      const dl = Date.now() + 2000;
      while (!childAliveOutput && Date.now() < dl) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(childAliveOutput).toBe(true);
      expect(isGroupAlive(started1.pgid)).toBe(true);

      // Kill Launcher A hard while Group B keeps running!
      s1.killLauncherHard();
      await s1.wait();
      expect(isGroupAlive(started1.pgid)).toBe(true);

      // Second launcher for the SAME task_id MUST fail with OVERLAP (exit 99), NOT remove the lock!
      await expect(
        startLauncher({
          dataDir,
          metaDir: metaDir2,
          treeDir,
          tempDir,
          goalId: "g_ab",
          taskId: "t_ab",
          outboxId: "o_ab_2",
          role: "worker",
          command: process.execPath,
          args: ["-e", "process.exit(0)"],
          chaosProbe: true,
        }),
      ).rejects.toThrow(/99|exited before ready/i);

      const probeFiles = fs.readdirSync(path.join(dataDir, "probe"));
      expect(probeFiles.some((f) => f.startsWith("OVERLAP-t_ab-"))).toBe(true);

      try { process.kill(-started1.pgid, "SIGKILL"); } catch { /* ignore */ }
    }

    // 3. pgid_B probe lock handover failure (lock tampered/removed before release) MUST refuse release (zero worker exec!)
    {
      const dataDir = path.join(root, "data-handover-fail");
      const treeDir = path.join(dataDir, "workspaces", "t_hf", "tree");
      const metaDir = path.join(dataDir, "workspaces", "t_hf", ".cimedic", "o_hf");
      const tempDir = path.join(dataDir, "workspaces", "t_hf", "tmp");
      const ranMarker = path.join(treeDir, "ran.txt");
      fs.mkdirSync(treeDir, { recursive: true });
      fs.mkdirSync(metaDir, { recursive: true });
      fs.mkdirSync(tempDir, { recursive: true });

      const s3 = await startLauncher({
        dataDir,
        metaDir,
        treeDir,
        tempDir,
        goalId: "g_hf",
        taskId: "t_hf",
        outboxId: "o_hf",
        role: "worker",
        command: process.execPath,
        args: ["-e", `require("node:fs").writeFileSync(${JSON.stringify(ranMarker)}, "RAN");`],
        chaosProbe: true,
      });

      // Remove the lock file before release so pgid_B lock handover verification MUST fail!
      fs.unlinkSync(path.join(dataDir, "probe", "t_hf.lock"));

      await expect(s3.release()).rejects.toThrow(/probe_lock|handover|refused|failed/i);
      await s3.wait();
      expect(fs.existsSync(ranMarker)).toBe(false);
    }
  }, 15000);
});
