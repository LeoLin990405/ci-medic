// R32-03 (A1 mcode I-3): when the remaining shared stop budget is tight (< 220ms), the escaped-descendant
// reserve must stay PROPORTIONAL (<= 40% of remaining) instead of the old max(220, remaining/2) floor.
// The old floor consumed the ENTIRE remaining budget below 220ms, leaving Group B — the group REV-07b
// requires to be empty within 1s — with ZERO signal/verification budget. Group B must still receive a
// nonzero SIGKILL budget and confirm kernel-empty, while unused descendant time stays available via
// totalDeadlineMono (R31-01 descendant fail-closed coverage is pinned separately by r31-01/r11-05).
import { describe, expect, it } from "vitest";
import { stopAndConfirmGroupB } from "../../../src/execution/application/stop-group-b.js";
import type { ProcessControl, ProcessSignal, ScannedProcess } from "../../../src/execution/ports/process-control.js";

const START = "1764200000.000701";
const OUTBOX = "o_r32_03";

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

describe("R32-03 Group B keeps a proportional budget share when the stop budget is tight", () => {
  it("still SIGKILLs and confirms Group B when remaining budget is below the old 220ms reserve floor", async () => {
    const signals: Array<{ pgid: number; signal: ProcessSignal }> = [];
    const debt: Array<{ pgid: number; signal: ProcessSignal }> = [];
    const pc: ProcessControl = {
      async scanByOutbox() { return []; },
      async scanGroup(pgid) { return [member(pgid, pgid)]; },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty() { return true; },
      async signalGroup(pgid, signal) { signals.push({ pgid, signal }); },
      async isPidAlive() { return false; },
    };
    const res = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId: OUTBOX,
      pidRecord: { pgid_B: 42000, leader_pid: 42000, leader_start: START, outbox_id: OUTBOX },
      launcherRecord: null,
      hasLauncherOnly: false,
      graceMs: 0,
      directSigkill: true,
      // 210ms total: below the old 220ms floor, so the old reserve zeroed Group B's deadline.
      deadlineMonoMs: monoNow() + 210,
      nowMonoMs: monoNow,
      pollIntervalMs: 5,
      singleScanTimeoutMs: 550,
      finalScanTimeoutMs: 550,
      readTrackedDescendants: () => ({ entries: [] }),
      persistSignalAuditDebt: (entries) => {
        for (const e of entries) debt.push({ pgid: e.pgid, signal: e.signal });
      },
    });
    expect(
      signals.some((s) => s.pgid === 42000 && s.signal === "SIGKILL"),
      "a tight remaining budget must still leave Group B a nonzero SIGKILL budget",
    ).toBe(true);
    expect(debt.length, "the delivered Group B signal must keep its durable audit obligation").toBeGreaterThanOrEqual(1);
    expect(res.confirmedGone, "Group B must be confirmed kernel-empty within the tight shared budget").toBe(true);
  }, 10_000);
});
