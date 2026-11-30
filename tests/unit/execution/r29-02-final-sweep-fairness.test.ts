// R29-02: the final sweep gives each verified known group its own slice of the
// remaining monotonic deadline, isolates probe/signal failures, and still SIGKILLs
// a later group when an earlier group hangs or throws. Stage A/B signals are not counted.
import { describe, expect, it } from "vitest";
import { stopAndConfirmGroupB } from "../../../src/execution/application/stop-group-b.js";
import type { ProcessControl, ProcessSignal, ScannedProcess } from "../../../src/execution/ports/process-control.js";

const START = "1764200000.000701";
const OUTBOX = "o_r29_02";

function monoNow(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

function member(pid: number, pgid: number): ScannedProcess {
  return {
    pid,
    pgid,
    startTime: START,
    cpuSeconds: 0,
    rssMib: 1,
    command: `node --outbox ${OUTBOX}`,
    hasEnvMarker: true,
    envReadable: true,
  };
}

function records(): {
  readonly pgid_B: number;
  readonly leader_pid: number;
  readonly leader_start: string;
  readonly outbox_id: string;
} {
  return { pgid_B: 42000, leader_pid: 42000, leader_start: START, outbox_id: OUTBOX };
}

function launcher(): {
  readonly launcher_pid: number;
  readonly launcher_start: string;
  readonly pgid_A: number;
  readonly outbox_id: string;
} {
  return { launcher_pid: 41000, launcher_start: START, pgid_A: 41000, outbox_id: OUTBOX };
}

describe("R29-02 final-sweep per-group budget and error isolation", () => {
  it("SIGKILLs group 2 during the final sweep when group 1's probe hangs for the whole deadline", async () => {
    let inFinal = false;
    const finalSignals: Array<{ pgid: number; signal: ProcessSignal }> = [];
    const pc: ProcessControl = {
      async scanByOutbox() {
        inFinal = true;
        return [member(41000, 41000), member(42000, 42000)];
      },
      async scanGroup(pgid) {
        if (!inFinal) return [];
        if (pgid === 41000) return new Promise<ScannedProcess[]>(() => {});
        return [member(42000, 42000)];
      },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty() { return true; },
      async signalGroup(pgid, signal) {
        if (!inFinal) return;
        finalSignals.push({ pgid, signal });
      },
      async isPidAlive() { return false; },
    };
    const start = monoNow();
    const deadline = start + 1_200;
    const res = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId: OUTBOX,
      pidRecord: records(),
      launcherRecord: launcher(),
      hasLauncherOnly: false,
      graceMs: 0,
      directSigkill: true,
      deadlineMonoMs: deadline,
      nowMonoMs: monoNow,
      pollIntervalMs: 5,
      singleScanTimeoutMs: 120_000,
      finalScanTimeoutMs: 120_000,
    });
    const kills = finalSignals.filter((s) => s.signal === "SIGKILL").map((s) => s.pgid);
    expect(kills, "final-sweep SIGKILL must include the later group").toContain(42000);
    expect(monoNow(), "final sweep must finish inside the monotonic deadline").toBeLessThanOrEqual(deadline + 80);
    expect(res.confirmedGone).toBe(false);
  }, 10_000);

  it("SIGKILLs group 2 during the final sweep when group 1's signal throws", async () => {
    let inFinal = false;
    const finalSignals: number[] = [];
    const pc: ProcessControl = {
      async scanByOutbox() {
        inFinal = true;
        return [member(41000, 41000), member(42000, 42000)];
      },
      async scanGroup(pgid) {
        if (!inFinal) return [];
        return [member(pgid, pgid)];
      },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty(pgid) { return !inFinal || pgid === 42000; },
      async signalGroup(pgid) {
        if (!inFinal) return;
        if (pgid === 41000) throw new Error("signalGroupLogged group 1 failed");
        finalSignals.push(pgid);
      },
      async isPidAlive() { return false; },
    };
    const start = monoNow();
    const deadline = start + 1_200;
    const res = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId: OUTBOX,
      pidRecord: records(),
      launcherRecord: launcher(),
      hasLauncherOnly: false,
      graceMs: 0,
      directSigkill: true,
      deadlineMonoMs: deadline,
      nowMonoMs: monoNow,
      pollIntervalMs: 5,
      singleScanTimeoutMs: 120_000,
      finalScanTimeoutMs: 120_000,
    });
    expect(finalSignals, "group 1 throw must not skip group 2 SIGKILL").toContain(42000);
    expect(finalSignals).not.toContain(41000);
    expect(monoNow()).toBeLessThanOrEqual(deadline + 80);
    expect(res.confirmedGone).toBe(false);
    expect(res.detail ?? "").toContain("41000");
  }, 10_000);
});
