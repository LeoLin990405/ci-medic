// R31-01 (A1 mcode C-1 + Imp #4): the escaped-descendant reclaim sweep must NEVER equate a failed /
// timed-out ownership-corroboration scan with a verified-empty result, and must NEVER silently abandon
// tracked/corroborated descendants when the shared monotonic budget expires. A live unconfirmed descendant
// must fail closed (confirmedGone=false), and a corroborated tracked descendant must still receive its
// SIGKILL even when the budget runs out mid-sweep — never release a live orphan as "cleaned".
import { describe, expect, it } from "vitest";
import { stopAndConfirmGroupB } from "../../../src/execution/application/stop-group-b.js";
import type {
  ProcessControl,
  ScannedProcess,
} from "../../../src/execution/ports/process-control.js";
import type { TrackedDescendantsSnapshot } from "../../../src/execution/ports/runtime.js";

const START = "1764200000.000701";
const START2 = "1764200000.000702";
const OUTBOX = "o_r31_01";

function monoNow(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

function member(pid: number, startTime: string): ScannedProcess {
  return {
    pid,
    pgid: pid,
    startTime,
    cpuSeconds: 0,
    rssMib: 1,
    command: `node --outbox ${OUTBOX}`,
    hasEnvMarker: true,
    envReadable: true,
  };
}

// An untrusted (disk-key, unsealed) ledger that ALSO reported track_err: the hard-failure branch still
// attempts a safe reap of its authenticated entries, gated by live CIMEDIC_OUTBOX_ID corroboration.
function degradedTrackErrSnapshot(
  entries: ReadonlyArray<{ pid: number; start_time: string }>,
): TrackedDescendantsSnapshot {
  return {
    entries: entries.map((e) => ({ pid: e.pid, pgid: e.pid, start_time: e.start_time })),
    trackErr: true,
    keySource: "disk",
    diskSealVerified: false,
  } as TrackedDescendantsSnapshot;
}

describe("R31-01 descendant reclaim fail-closed corroboration + budget-exhaustion", () => {
  it("retries a failed corroboration scan and still SIGKILLs the corroborated tracked descendant (never treats scan failure as verified-empty)", async () => {
    const survivorPid = 73101;
    let scanCalls = 0;
    let killed = false;
    const signaled: number[] = [];
    const pc: ProcessControl = {
      async scanByOutbox() {
        scanCalls += 1;
        // First corroboration scan fails (timeout/error); a retry must still be attempted.
        if (scanCalls === 1) throw new Error("corroboration scan blew up");
        return killed ? [] : [member(survivorPid, START)];
      },
      async scanGroup() { return []; },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty() { return true; },
      async signalGroup() {},
      async isPidAlive() { return !killed; },
      async readProcIdentity(pid) {
        return pid === survivorPid ? { startTime: START, pgid: survivorPid } : null;
      },
      async signalPid(pid) {
        signaled.push(pid);
        if (pid === survivorPid) killed = true;
      },
    };
    const res = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId: OUTBOX,
      pidRecord: null,
      launcherRecord: null,
      hasLauncherOnly: false,
      graceMs: 0,
      directSigkill: true,
      deadlineMonoMs: monoNow() + 2_000,
      nowMonoMs: monoNow,
      pollIntervalMs: 5,
      singleScanTimeoutMs: 500,
      finalScanTimeoutMs: 500,
      readTrackedDescendants: () => degradedTrackErrSnapshot([{ pid: survivorPid, start_time: START }]),
    });
    expect(signaled, "a failed corroboration scan must not silently skip SIGKILL of a tracked descendant").toContain(survivorPid);
    expect(scanCalls, "the failed corroboration scan must be retried, not cached as verified-empty").toBeGreaterThanOrEqual(2);
    // The ledger reported track_err, so custody stays fail-closed unconfirmed even though the
    // corroborated descendant was actually SIGKILLed — never a fabricated "confirmed_empty".
    expect(res.confirmedGone).toBe(false);
    expect(res.reason).not.toBe("confirmed_empty");
  }, 10_000);

  it("still attempts SIGKILL on a corroborated tracked descendant when the budget expires mid-sweep (never silently breaks)", async () => {
    const pid1 = 73201;
    const pid2 = 73202;
    const signaled: number[] = [];
    const killed = new Set<number>();
    const pc: ProcessControl = {
      async scanByOutbox() {
        const alive = [
          ...(killed.has(pid1) ? [] : [member(pid1, START)]),
          ...(killed.has(pid2) ? [] : [member(pid2, START2)]),
        ];
        return alive;
      },
      async scanGroup() { return []; },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty() { return true; },
      async signalGroup() {},
      async isPidAlive(pid) {
        // Slow probe so the shared budget expires while reaping the first descendant.
        await new Promise((r) => setTimeout(r, 220));
        return !killed.has(pid);
      },
      async readProcIdentity(pid) {
        if (pid === pid1) return { startTime: START, pgid: pid1 };
        if (pid === pid2) return { startTime: START2, pgid: pid2 };
        return null;
      },
      async signalPid(pid) {
        signaled.push(pid);
        killed.add(pid);
      },
    };
    const res = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId: OUTBOX,
      pidRecord: null,
      launcherRecord: null,
      hasLauncherOnly: false,
      graceMs: 0,
      directSigkill: true,
      deadlineMonoMs: monoNow() + 300,
      nowMonoMs: monoNow,
      pollIntervalMs: 5,
      singleScanTimeoutMs: 500,
      finalScanTimeoutMs: 500,
      readTrackedDescendants: () =>
        degradedTrackErrSnapshot([
          { pid: pid1, start_time: START },
          { pid: pid2, start_time: START2 },
        ]),
    });
    expect(signaled, "budget expiry must not silently abandon the second corroborated tracked descendant").toContain(pid2);
    expect(res.confirmedGone, "an unconfirmed (not ESRCH-verified) descendant must fail closed, never settle clean").toBe(false);
    expect(res.reason).not.toBe("confirmed_empty");
  }, 10_000);
});
