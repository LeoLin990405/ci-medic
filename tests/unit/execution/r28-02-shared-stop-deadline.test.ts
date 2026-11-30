// R28-02: unknown grace, PID probes, and later known groups share one monotonic
// deadline. An unknown residual listed first must not starve a verified group,
// and a group that is not yet ESRCH must not skip the next verified group.
import { describe, expect, it } from "vitest";
import { stopAndConfirmGroupB } from "../../../src/execution/application/stop-group-b.js";
import type { ProcessControl, ProcessSignal, ScannedProcess } from "../../../src/execution/ports/process-control.js";

const START = "1764200000.000701";
const OUTBOX = "o_r28_02";

function member(pid: number, pgid: number, command = `node --outbox ${OUTBOX}`): ScannedProcess {
  return {
    pid,
    pgid,
    startTime: START,
    cpuSeconds: 0,
    rssMib: 1,
    command,
    hasEnvMarker: true,
    envReadable: true,
  };
}

describe("R28-02 shared monotonic deadline across groups", () => {
  it("signals the known group and not the unknown residual inside one tight deadline", async () => {
    let now = 5_000;
    const deadline = 5_080;
    const signals: Array<{ pgid: number; signal: ProcessSignal }> = [];
    let scans = 0;
    const pc: ProcessControl = {
      async scanByOutbox() {
        scans += 1;
        if (scans > 1) return [];
        return [member(99001, 99001, "unrelated"), member(42000, 42000)];
      },
      async scanGroup(pgid) {
        if (pgid === 42000) return [member(42000, 42000)];
        return [];
      },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty(pgid) { return pgid === 42000; },
      async signalGroup(pgid, signal) { signals.push({ pgid, signal }); },
      async isPidAlive(pid) {
        if (pid === 99001) {
          now = deadline;
          return true;
        }
        return false;
      },
    };
    const started = Date.now();
    const res = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId: OUTBOX,
      pidRecord: {
        pgid_B: 42000,
        leader_pid: 42000,
        leader_start: START,
        outbox_id: OUTBOX,
      },
      hasLauncherOnly: false,
      graceMs: 0,
      directSigkill: true,
      deadlineMonoMs: deadline,
      nowMonoMs: () => now,
      pollIntervalMs: 25,
    });
    const elapsed = Date.now() - started;
    const kills = signals.filter((s) => s.signal === "SIGKILL").map((s) => s.pgid);
    expect(kills.filter((p) => p === 42000).length).toBeGreaterThanOrEqual(1);
    expect(kills).not.toContain(99001);
    expect(res.confirmedGone).toBe(false);
    expect(res.reason).toBe("unconfirmed_ownership");
    expect(now).toBeLessThanOrEqual(deadline);
    expect(elapsed).toBeLessThan(500);
  }, 10_000);

  it("still signals a later verified group when an earlier group is not ESRCH", async () => {
    let now = 8_000;
    const signals: number[] = [];
    let scans = 0;
    const pc: ProcessControl = {
      async scanByOutbox() {
        scans += 1;
        if (scans > 1) return [];
        return [member(41000, 41000), member(42000, 42000)];
      },
      async scanGroup(pgid) {
        return [member(pgid, pgid)];
      },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty(pgid) {
        // Advance the fake clock on every probe so waits cannot hang under a frozen nowMono.
        now += 20;
        return pgid !== 41000;
      },
      async signalGroup(pgid) {
        signals.push(pgid);
        now += 5;
      },
      async isPidAlive() {
        now += 10;
        return false;
      },
    };
    const res = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId: OUTBOX,
      pidRecord: {
        pgid_B: 42000,
        leader_pid: 42000,
        leader_start: START,
        outbox_id: OUTBOX,
      },
      launcherRecord: {
        launcher_pid: 41000,
        launcher_start: START,
        pgid_A: 41000,
        outbox_id: OUTBOX,
      },
      hasLauncherOnly: false,
      graceMs: 0,
      directSigkill: true,
      deadlineMonoMs: 8_400,
      nowMonoMs: () => now,
      pollIntervalMs: 5,
    });
    expect(signals).toContain(41000);
    expect(signals).toContain(42000);
    expect(res.confirmedGone).toBe(false);
    expect(res.reason === "unconfirmed_timeout" || res.reason === "unconfirmed_ownership").toBe(true);
    expect(res.detail ?? "").toContain("41000");
  }, 10_000);
});
