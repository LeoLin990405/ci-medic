// R6-03 (A2-C4 / C6-STOP-01 / C6-TR-08a[m] / C6-TR-12):
// Decouple independent stopAndConfirmGroupB signaling & grace escalation from lifecycle log I/O:
// 1. A blocking synchronous lifecycle callback NEVER delays Group A -> Group B signaling or SIGTERM -> SIGKILL grace escalation.
// 2. A stalled async lifecycle writer NEVER delays stopAndConfirmGroupB return beyond bounded flush, and rows still emit when writer finishes.
// 3. FsExecutionRuntime.recordSignalLifecycle performs non-blocking async file append (returning a Promise) and writes valid C6-TR-12 records.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readLifecycleFromDir } from "../../../src/execution/adapters/lifecycle/recorder.js";
import { createFsExecutionRuntime } from "../../../src/execution/adapters/runtime/fs-runtime.js";
import { stopAndConfirmGroupB } from "../../../src/execution/application/stop-group-b.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import type { Vcs } from "../../../src/execution/ports/vcs.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R6-03: Decoupled non-blocking lifecycle logging in stopAndConfirmGroupB & FsExecutionRuntime", () => {
  it("blocking synchronous onSignalSent NEVER delays Group A -> Group B stop or Group B SIGTERM -> SIGKILL grace escalation", async () => {
    let groupAAlive = true;
    let groupBAlive = true;
    let tASigkill = 0;
    let tBSigterm = 0;
    let tBSigkill = 0;
    const emitted: Array<{ signal: string; pgid: number }> = [];

    const pc: ProcessControl = {
      async scanGroup(pgid) {
        if (pgid === 7100 && groupAAlive) {
          return [{
            pid: 7100,
            pgid: 7100,
            startTime: "1764200000.000100",
            cpuSeconds: 0,
            rssMib: 5,
            command: "node launcher.js --outbox o_r6_03_sync",
            hasEnvMarker: false,
            envReadable: true,
          }];
        }
        if (pgid === 7200 && groupBAlive) {
          return [{
            pid: 7200,
            pgid: 7200,
            startTime: "1764200000.000200",
            cpuSeconds: 0,
            rssMib: 10,
            command: "node mock-worker.js",
            hasEnvMarker: true,
            envReadable: true,
          }];
        }
        return [];
      },
      async scanByOutbox() { return []; },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty(pgid) {
        if (pgid === 7100) return !groupAAlive;
        if (pgid === 7200) return !groupBAlive;
        return true;
      },
      async signalGroup(pgid, sig) {
        const now = Date.now();
        if (pgid === 7100 && sig === "SIGKILL") {
          tASigkill = now;
          groupAAlive = false;
        } else if (pgid === 7200 && sig === "SIGTERM") {
          tBSigterm = now;
        } else if (pgid === 7200 && sig === "SIGKILL") {
          tBSigkill = now;
          groupBAlive = false;
        }
      },
    };

    const res = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId: "o_r6_03_sync",
      launcherRecord: {
        launcher_pid: 7100,
        launcher_start: "1764200000.000100",
        pgid_A: 7100,
        outbox_id: "o_r6_03_sync",
      },
      pidRecord: {
        pgid_B: 7200,
        leader_pid: 7200,
        leader_start: "1764200000.000200",
        outbox_id: "o_r6_03_sync",
      },
      hasLauncherOnly: false,
      graceMs: 100,
      pollIntervalMs: 15,
      deadlineMs: Date.now() + 3000,
      onSignalSent(signal, pgid) {
        // Simulate a 350ms synchronous blocking disk write!
        const end = Date.now() + 350;
        while (Date.now() < end) {
          // busy stall
        }
        emitted.push({ signal, pgid });
      },
    });

    expect(res).toEqual({ confirmedGone: true, reason: "confirmed_empty" });
    expect(tASigkill).toBeGreaterThan(0);
    expect(tBSigterm).toBeGreaterThanOrEqual(tASigkill);
    expect(tBSigkill).toBeGreaterThan(tBSigterm);

    // Group A log stall (350ms) MUST NOT block transition to Group B SIGTERM!
    expect(tBSigterm - tASigkill).toBeLessThan(200);
    // Group B SIGTERM log stall (350ms) MUST NOT delay 100ms grace escalation to SIGKILL!
    expect(tBSigkill - tBSigterm).toBeLessThan(250);

    // Wait briefly for deferred flush and verify all 3 signal audit records were emitted
    await new Promise((r) => setTimeout(r, 50));
    expect(emitted).toEqual([
      { signal: "SIGKILL", pgid: 7100 },
      { signal: "SIGTERM", pgid: 7200 },
      { signal: "SIGKILL", pgid: 7200 },
    ]);
  });

  it("stalled async lifecycle writer does NOT stall stopAndConfirmGroupB return and still emits all signal rows upon completion", async () => {
    let groupBAlive = true;
    const emitted: Array<{ signal: string; pgid: number }> = [];
    const pendingWriters: Array<Promise<void>> = [];

    const pc: ProcessControl = {
      async scanGroup(pgid) {
        if (pgid === 7300 && groupBAlive) {
          return [{
            pid: 7300,
            pgid: 7300,
            startTime: "1764200000.000300",
            cpuSeconds: 0,
            rssMib: 10,
            command: "node mock",
            hasEnvMarker: true,
            envReadable: true,
          }];
        }
        return [];
      },
      async scanByOutbox() { return []; },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty() { return !groupBAlive; },
      async signalGroup(_pgid, sig) {
        if (sig === "SIGKILL") groupBAlive = false;
      },
    };

    const t0 = Date.now();
    const res = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId: "o_r6_03_async",
      pidRecord: {
        pgid_B: 7300,
        leader_pid: 7300,
        leader_start: "1764200000.000300",
        outbox_id: "o_r6_03_async",
      },
      hasLauncherOnly: false,
      graceMs: 60,
      pollIntervalMs: 15,
      deadlineMs: Date.now() + 2000,
      onSignalSent(signal, pgid) {
        const p = new Promise<void>((resolve) => {
          setTimeout(() => {
            emitted.push({ signal, pgid });
            resolve();
          }, 500);
        });
        pendingWriters.push(p);
        return p;
      },
    });
    const elapsed = Date.now() - t0;

    expect(res).toEqual({ confirmedGone: true, reason: "confirmed_empty" });
    // Must complete promptly without waiting 500ms * 2 for slow disk writers!
    expect(elapsed).toBeLessThan(400);

    // Once the slow writers complete, all signal rows are emitted
    await Promise.all(pendingWriters);
    expect(emitted).toEqual([
      { signal: "SIGTERM", pgid: 7300 },
      { signal: "SIGKILL", pgid: 7300 },
    ]);
  });

  it("FsExecutionRuntime.recordSignalLifecycle writes lifecycle rows asynchronously (returns a Promise) without blocking main thread", async () => {
    const dataDir = makeTempDir("cimedic-r6-03-fsrt-");
    const dummyVcs: Vcs = {
      async initIntegrationRepo() {},
      async listTree() { return []; },
      async exportTree() {},
      async computeTreeHash() { return "0".repeat(40); },
      async hashFileNoWrite() { return "0".repeat(40); },
      async commitSnapshot(_r, b) { return { resultCommit: b, diffText: "", files: [] }; },
      async diffNames() { return []; },
      async diffText() { return ""; },
      async countObjects() { return 0; },
    };
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
    const ret = runtime.recordSignalLifecycle?.({
      role: "worker",
      goalId: "g_r6_03_async_rt",
      taskId: "t_r6_03_async_rt",
      outboxId: "o_r6_03_async_rt",
      pgid: 7400,
      signal: "SIGKILL",
    });

    expect(ret).toBeInstanceOf(Promise);
    await ret;

    const rows = readLifecycleFromDir(dataDir, "g_r6_03_async_rt", { task_id: "t_r6_03_async_rt" });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.kind).toBe("signal");
    expect(rows[0]?.signal).toBe("SIGKILL");
    expect(rows[0]?.pgid).toBe(7400);
  });
});
