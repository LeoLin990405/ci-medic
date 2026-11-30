// R30-01 (A1 #1 / A2 #2): every kernel/alive/PID probe in the final sweep uses the group's OWN
// monotonic slice (including the empty-reread kernel probe), a zero remaining budget returns
// unconfirmed immediately without blocking on a hung fsync / signal-audit callback, and the
// outstanding signal-audit obligation is persisted durably out-of-band instead of being awaited.
import { describe, expect, it } from "vitest";
import {
  stopAndConfirmGroupB,
  type SignalTimestampMeta,
} from "../../../src/execution/application/stop-group-b.js";
import type { ProcessControl, ProcessSignal, ScannedProcess } from "../../../src/execution/ports/process-control.js";

const START = "1764200000.000701";
const OUTBOX = "o_r30_01";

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

function records() {
  return { pgid_B: 42000, leader_pid: 42000, leader_start: START, outbox_id: OUTBOX };
}

function launcher() {
  return { launcher_pid: 41000, launcher_start: START, pgid_A: 41000, outbox_id: OUTBOX };
}

describe("R30-01 per-group probe deadline and decoupled durable signal audit", () => {
  it("bounds the empty-reread kernel probe by the group slice so a later known group is still SIGKILLed", async () => {
    let inFinal = false;
    const finalSignals: Array<{ pgid: number; signal: ProcessSignal }> = [];
    const pc: ProcessControl = {
      async scanByOutbox() {
        inFinal = true;
        return [member(41000, 41000), member(42000, 42000)];
      },
      async scanGroup(pgid) {
        if (!inFinal) return [];
        // Group 1 fresh reread is EMPTY; group 2 still has its verified leader.
        if (pgid === 41000) return [];
        return [member(42000, 42000)];
      },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty(pgid) {
        if (!inFinal) return true;
        // Group 1 kernel liveness probe hangs for the whole shared deadline.
        if (pgid === 41000) return new Promise<boolean>(() => {});
        return true;
      },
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
    expect(kills, "empty-reread kernel probe must not starve the later group").toContain(42000);
    expect(monoNow(), "final sweep must finish inside the monotonic deadline").toBeLessThanOrEqual(deadline + 80);
    expect(res.confirmedGone).toBe(false);
  }, 10_000);

  it("returns promptly at zero budget without awaiting a hung signal-audit fsync and persists the debt durably", async () => {
    const debt: Array<{ signal: ProcessSignal; pgid: number; meta: SignalTimestampMeta }> = [];
    let auditCalls = 0;
    const pc: ProcessControl = {
      async scanByOutbox() { return []; },
      async scanGroup(pgid) { return [member(pgid, pgid)]; },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty() { return true; },
      async signalGroup() {},
      async isPidAlive() { return false; },
    };
    const start = monoNow();
    const deadline = start + 150;
    const before = monoNow();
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
      // The production signal-audit callback hangs forever (fsync never settles).
      onSignalSent: () => {
        auditCalls += 1;
        return new Promise<void>(() => {});
      },
      persistSignalAuditDebt: (entries) => {
        for (const e of entries) debt.push(e);
      },
    });
    const elapsed = monoNow() - before;
    expect(elapsed, "stop must not block on the hung audit fsync past the deadline").toBeLessThan(500);
    expect(debt.length, "outstanding signal audit must be persisted out-of-band").toBeGreaterThanOrEqual(1);
    // R31-02 (A2 C1): restored non-vacuous — wiring the debt writer must NOT silence onSignalSent (R13-02).
    expect(auditCalls, "onSignalSent must still be dispatched fire-and-forget when the debt writer is wired").toBeGreaterThanOrEqual(1);
    expect(res.reason).toBeTruthy();
  }, 10_000);

  it("does not run an unbounded zero-budget PID probe for unknown final-sweep residuals", async () => {
    let inFinal = false;
    let probeCallsAfterZero = 0;
    const pc: ProcessControl = {
      async scanByOutbox() {
        inFinal = true;
        // An UNKNOWN pgid (neither group A nor group B) with several live members.
        return [member(53001, 53000), member(53002, 53000), member(53003, 53000)];
      },
      async scanGroup() { return []; },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty() { return true; },
      async signalGroup() {},
      async isPidAlive(pid) {
        if (inFinal && monoNow() >= deadline) probeCallsAfterZero += 1;
        // Each probe is slow; a zero-budget best-effort probe would still await this.
        await new Promise((r) => setTimeout(r, 40));
        return true;
      },
    };
    const start = monoNow();
    const deadline = start + 120;
    const before = monoNow();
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
    const elapsed = monoNow() - before;
    expect(elapsed, "unknown residual polling must stop at the shared deadline").toBeLessThan(600);
    expect(probeCallsAfterZero, "no PID probe may start once the budget is exhausted").toBe(0);
    expect(res.confirmedGone).toBe(false);
  }, 10_000);
});
