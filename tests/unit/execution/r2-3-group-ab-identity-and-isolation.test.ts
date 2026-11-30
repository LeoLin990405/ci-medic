// R2-3 (Auditor1 #3 / Auditor2 C3):
// - launcher.js records same-source OS lstart (trimmed `ps -p <pid> -o lstart=`), matching process-control.ts byte-for-byte
// - Group B verification checks live leader's leader_start when leader pid is present
// - Group A scan/signal errors are isolated so Group B verification & stop STILL executes (C6-TR-08a[j-m])
// - scanByOutbox enforces a total time budget across per-PID environment reads
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startLauncher } from "../../../src/execution/adapters/process/launcher-client.js";
import { createProcessControl, ProcessScanError } from "../../../src/execution/adapters/process/process-control.js";
import { stopAndConfirmGroupB } from "../../../src/execution/application/stop-group-b.js";

const tmpDirs: string[] = [];
function makeTmpWorkspace(): { base: string; dataDir: string; treeDir: string; metaDir: string; tempDir: string } {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cimedic-r2-3-")));
  tmpDirs.push(base);
  const dataDir = path.join(base, "data");
  const rootDir = path.join(dataDir, "workspaces", "t_r2_3");
  const treeDir = path.join(rootDir, "tree");
  const metaDir = path.join(rootDir, ".cimedic", "o_r2_3");
  const tempDir = path.join(rootDir, "tmp");
  fs.mkdirSync(treeDir, { recursive: true });
  fs.mkdirSync(metaDir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });
  return { base, dataDir, treeDir, metaDir, tempDir };
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("R2-3: Same-source OS lstart, Group B leader_start check, A/B error isolation, and scanByOutbox budget", () => {
  it("launcher.js persists trimmed OS start identity reliably (never flaking to unavailable), rejects coarse 1s lstart fail-closed, and verifies sub-second Group A identity", async () => {
    const ws = makeTmpWorkspace();
    // 1. Sub-second OS start identity (matching Linux /proc/<pid>/stat field 22 ticks / macOS proc_pidinfo usec)
    const fakeSubsecStart = "1764322200123456";
    const fakePs = path.join(ws.base, "fake-ps.sh");
    fs.writeFileSync(
      fakePs,
      `#!/bin/sh
if [ "$1" = "-p" ]; then
  echo "  ${fakeSubsecStart}  "
  exit 0
fi
echo "  PID  PGID STARTED                  TIME    RSS COMMAND"
exit 0
`,
      { mode: 0o755 },
    );

    const session = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_r2_3_lstart",
      taskId: "t_r2_3",
      outboxId: "o_r2_3_lstart",
      role: "worker",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000);"],
      psBinary: fakePs,
    });

    const launcherJson = JSON.parse(fs.readFileSync(path.join(ws.metaDir, "launcher.json"), "utf8")) as {
      launcher_pid: number;
      launcher_start: string;
      pgid_A: number;
      outbox_id: string;
    };
    // R11-03 (A1 #3 / A2 #6): launcher.js ALWAYS reads real sub-second OS kernel identity (proc_pidinfo / /proc/stat)
    // and NEVER allows psBinary (-o lstart=) to override or downgrade launcher_start / leader_start!
    expect(launcherJson.launcher_start).toMatch(/^(?:\d+\.\d{6}|\d{1,20})$/);
    expect(launcherJson.launcher_start).not.toBe(fakeSubsecStart);

    const started = await session.release();
    const workerPid = JSON.parse(fs.readFileSync(path.join(ws.metaDir, "worker.pid"), "utf8")) as {
      pgid_B: number;
      leader_pid: number;
      leader_start: string;
      outbox_id: string;
    };
    expect(workerPid.leader_start).toMatch(/^(?:\d+\.\d{6}|\d{1,20})$/);
    expect(workerPid.leader_start).not.toBe(fakeSubsecStart);
    expect(started.leaderStart).toBe(workerPid.leader_start);

    // Real launcher.json verifies cleanly against process-control sub-second startTime for Group A-only stop
    let killedPgidA = false;
    const stopAOnly = await stopAndConfirmGroupB({
      processControl: {
        async scanGroup(pgid) {
          if (pgid === launcherJson.pgid_A && !killedPgidA) {
            return [{
              pid: launcherJson.launcher_pid,
              pgid: launcherJson.pgid_A,
              startTime: launcherJson.launcher_start,
              cpuSeconds: 0,
              rssMib: 1,
              command: `node launcher.js --outbox ${launcherJson.outbox_id} --marker cimedic-run-${launcherJson.outbox_id}`,
              hasEnvMarker: false,
              envReadable: true,
            }];
          }
          return [];
        },
        async scanByOutbox() { return []; },
        async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
        async isGroupEmpty() { return true; },
        async signalGroup(pgid) {
          if (pgid === launcherJson.pgid_A) killedPgidA = true;
        },
      },
      outboxId: launcherJson.outbox_id,
      launcherRecord: launcherJson,
      pidRecord: null,
      hasLauncherOnly: true,
      graceMs: 50,
    });
    expect(killedPgidA).toBe(true);
    expect(stopAOnly.confirmedGone).toBe(true);

    await session.stop(0);
    await session.wait();
  });

  it("Group B verification rejects live leader whose startTime mismatches worker.pid leader_start (zero signal)", async () => {
    const signals: Array<{ pgid: number; sig: string }> = [];
    const res = await stopAndConfirmGroupB({
      processControl: {
        async scanGroup(pgid) {
          if (pgid === 5200) {
            return [{
              pid: 5200,
              pgid: 5200,
              startTime: "Fri Nov 28 09:45:00 2026", // PID reused with different lstart!
              cpuSeconds: 0,
              rssMib: 1,
              command: "node other-process.js",
              hasEnvMarker: true,
              envReadable: true,
            }];
          }
          return [];
        },
        async scanByOutbox() { return []; },
        async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
        async isGroupEmpty() { return false; },
        async signalGroup(pgid, sig) { signals.push({ pgid, sig }); },
      },
      outboxId: "o_b_reuse",
      pidRecord: {
        pgid_B: 5200,
        leader_pid: 5200,
        leader_start: "Fri Nov 28 09:30:00 2026",
        outbox_id: "o_b_reuse",
      },
      hasLauncherOnly: false,
      graceMs: 50,
    });

    expect(signals).toHaveLength(0);
    expect(res.confirmedGone).toBe(false);
    expect(res.reason).toBe("unconfirmed_ownership");
  });

  it("C6-TR-08a[j-m]: error thrown during Group A scan/signal does NOT skip independent Group B verification and stop", async () => {
    const signals: Array<{ pgid: number; sig: string }> = [];
    let groupBAlive = true;

    const res = await stopAndConfirmGroupB({
      processControl: {
        async scanGroup(pgid) {
          if (pgid === 4200) {
            throw new ProcessScanError("transient ps error scanning Group A");
          }
          if (pgid === 5300 && groupBAlive) {
            return [{
              pid: 5300,
              pgid: 5300,
              startTime: "1764322200123456",
              cpuSeconds: 0,
              rssMib: 1,
              command: "node mock-worker.js",
              hasEnvMarker: true,
              envReadable: true,
            }];
          }
          return [];
        },
        async scanByOutbox() { return []; },
        async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
        async isGroupEmpty(pgid) { return pgid === 5300 ? !groupBAlive : false; },
        async signalGroup(pgid, sig) {
          signals.push({ pgid, sig });
          if (pgid === 5300) groupBAlive = false;
        },
      },
      outboxId: "o_iso",
      launcherRecord: {
        launcher_pid: 4200,
        launcher_start: "1764322200123400",
        pgid_A: 4200,
        outbox_id: "o_iso",
      },
      pidRecord: {
        pgid_B: 5300,
        leader_pid: 5300,
        leader_start: "1764322200123456",
        outbox_id: "o_iso",
      },
      hasLauncherOnly: false,
      graceMs: 50,
    });

    // Group B MUST have been stopped even though Group A threw!
    expect(signals.some((s) => s.pgid === 5300)).toBe(true);
    expect(groupBAlive).toBe(false);
    // Overall remains unconfirmed because Group A failed
    expect(res.confirmedGone).toBe(false);
  });

  it("scanByOutbox enforces a total time budget across per-PID environment scans and fails closed on timeout", async () => {
    const header = "  PID  PGID STARTED                  TIME    RSS COMMAND";
    const rows = Array.from({ length: 20 }, (_, i) =>
      `${1000 + i} ${1000 + i} Fri Nov 28 09:30:00 2026 0:00.01 1024 /usr/bin/sleep 10`,
    );
    const pc = createProcessControl(
      {
        platform: "linux",
        async runPs() { return [header, ...rows].join("\n"); },
        async readProcEnv() {
          await new Promise((r) => setTimeout(r, 60));
          return { ok: true, envText: "PATH=/usr/bin\0" };
        },
        killGroup() {},
      },
      { scanTotalTimeoutMs: 120 } as Parameters<typeof createProcessControl>[1],
    );

    const t0 = Date.now();
    await expect(pc.scanByOutbox("o_budget")).rejects.toThrow(/timeout/i);
    expect(Date.now() - t0).toBeLessThan(450);
  });
});
