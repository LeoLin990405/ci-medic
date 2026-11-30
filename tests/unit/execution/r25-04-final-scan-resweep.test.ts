// R25-04 (A2 #3): the final outbox scan must SIGKILL residual candidates whose pgid is already
// a verified Group A or Group B target, then scan again. An unknown pgid stays unsignaled.
import { describe, expect, it } from "vitest";
import { stopAndConfirmGroupB } from "../../../src/execution/application/stop-group-b.js";
import type { ProcessControl, ScannedProcess } from "../../../src/execution/ports/process-control.js";

function proc(pid: number, pgid: number, command = "node"): ScannedProcess {
  return {
    pid,
    pgid,
    startTime: "1764200000.000701",
    cpuSeconds: 0,
    rssMib: 1,
    command,
    hasEnvMarker: true,
    envReadable: true,
  };
}

describe("R25-04 final outbox scan re-sweeps verified groups", () => {
  it("does not SIGKILL when a fresh group reread is empty and the kernel reports ESRCH", async () => {
    const signaled: number[] = [];
    let scans = 0;
    const pc: ProcessControl = {
      async scanByOutbox() {
        scans += 1;
        return scans === 1
          ? [proc(41000, 41000, "node --outbox o_r25_04_attr"), proc(42000, 42000)]
          : [];
      },
      async scanGroup() { return []; },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty() { return true; },
      async signalGroup(pgid) { signaled.push(pgid); },
      async isPidAlive() { return false; },
    };
    const res = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId: "o_r25_04_attr",
      pidRecord: {
        pgid_B: 42000,
        leader_pid: 42000,
        leader_start: "1764200000.000701",
        outbox_id: "o_r25_04_attr",
      },
      launcherRecord: {
        launcher_pid: 41000,
        launcher_start: "1764200000.000701",
        pgid_A: 41000,
        outbox_id: "o_r25_04_attr",
      },
      hasLauncherOnly: false,
      graceMs: 0,
      directSigkill: true,
      deadlineMs: Date.now() + 3_000,
    });
    expect(signaled).toEqual([]);
    expect(res.confirmedGone, res.detail).toBe(true);
  }, 10_000);

  it("does not signal a pgid that was never a verified target", async () => {
    const signaled: number[] = [];
    const pc: ProcessControl = {
      async scanByOutbox() { return [proc(99001, 99001)]; },
      async scanGroup() { return []; },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty() { return true; },
      async signalGroup(pgid) { signaled.push(pgid); },
      async isPidAlive() { return false; },
    };
    const res = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId: "o_r25_04_unknown",
      pidRecord: {
        pgid_B: 42000,
        leader_pid: 42000,
        leader_start: "1764200000.000701",
        outbox_id: "o_r25_04_unknown",
      },
      launcherRecord: {
        launcher_pid: 41000,
        launcher_start: "1764200000.000701",
        pgid_A: 41000,
        outbox_id: "o_r25_04_unknown",
      },
      hasLauncherOnly: false,
      graceMs: 0,
      directSigkill: true,
      deadlineMs: Date.now() + 3_000,
    });
    expect(signaled).toEqual([]);
    expect(res.confirmedGone).toBe(false);
    expect(res.reason).toBe("unconfirmed_ownership");
    expect(res.detail ?? "").toMatch(/remainingMs=/);
    expect(res.detail ?? "").toContain("99001");
  }, 10_000);
});
