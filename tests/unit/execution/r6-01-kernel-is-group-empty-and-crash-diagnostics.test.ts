// R6-01 (A1-1 / A2-C1 + A1-2):
// 1. Real createProcessControl().isGroupEmpty(pgid) MUST query kernel ops.killGroup(pgid, 0):
//    return true ONLY on ESRCH; return false on alive (0), EPERM, other errors, or pgid <= 1.
//    With real createProcessControl + incomplete runPs omitting a live group, stopAndConfirmGroupB MUST return confirmedGone: false.
// 2. stopAndConfirmGroupB uses kernel isGroupEmpty fast-path after SIGKILL without spamming per-tick ps scans,
//    and preserves explicit diagnostic stage & detail instead of folding all errors into an opaque unconfirmed_scan_error.
import { describe, expect, it } from "vitest";
import { createProcessControl, ProcessScanError } from "../../../src/execution/adapters/process/process-control.js";
import { stopAndConfirmGroupB } from "../../../src/execution/application/stop-group-b.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";

describe("R6-01: Real kernel ProcessControl.isGroupEmpty(pgid) & stopAndConfirmGroupB diagnostics", () => {
  it("real createProcessControl.isGroupEmpty uses kernel killGroup(pgid, 0) ESRCH only, and stopAndConfirmGroupB fails closed when runPs omits a live group", async () => {
    let kernelMode: "alive" | "eperm" | "other_err" | "esrch" = "alive";
    const killProbes: Array<{ pgid: number; sig: string | 0 }> = [];

    const pc = createProcessControl({
      platform: "darwin",
      async runPs() {
        // Incomplete ps output omitting the still-live pgid 55200!
        return "  PID  PGID STARTED                        TIME    RSS COMMAND\n";
      },
      async readProcEnv() {
        return { ok: true, envText: "" };
      },
      killGroup(pgid, sig) {
        killProbes.push({ pgid, sig });
        if (kernelMode === "alive") return;
        if (kernelMode === "eperm") {
          const e = new Error("Operation not permitted") as Error & { code: string };
          e.code = "EPERM";
          throw e;
        }
        if (kernelMode === "other_err") {
          const e = new Error("Invalid argument") as Error & { code: string };
          e.code = "EINVAL";
          throw e;
        }
        const e = new Error("No such process") as Error & { code: string };
        e.code = "ESRCH";
        throw e;
      },
    });

    // Invalid pgids <= 1 MUST return false without claiming empty
    expect(await pc.isGroupEmpty(0)).toBe(false);
    expect(await pc.isGroupEmpty(1)).toBe(false);
    expect(await pc.isGroupEmpty(-5)).toBe(false);

    // Alive group omitted by ps -> MUST return false and fail closed in stopAndConfirmGroupB!
    expect(await pc.isGroupEmpty(55200)).toBe(false);
    expect(killProbes.some((k) => k.pgid === 55200 && k.sig === 0)).toBe(true);

    const aliveRes = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId: "o_r6_01_live",
      pidRecord: {
        pgid_B: 55200,
        leader_pid: 55200,
        leader_start: "1764200000.000001",
        outbox_id: "o_r6_01_live",
      },
      hasLauncherOnly: false,
      graceMs: 50,
      directSigkill: true,
      deadlineMs: Date.now() + 200,
    });
    expect(aliveRes.confirmedGone).toBe(false);

    // EPERM & arbitrary non-ESRCH error MUST return false
    kernelMode = "eperm";
    expect(await pc.isGroupEmpty(55200)).toBe(false);
    kernelMode = "other_err";
    expect(await pc.isGroupEmpty(55200)).toBe(false);

    // ONLY ESRCH confirms kernel group empty -> stopAndConfirmGroupB now succeeds!
    kernelMode = "esrch";
    expect(await pc.isGroupEmpty(55200)).toBe(true);
    const goneRes = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId: "o_r6_01_live",
      pidRecord: {
        pgid_B: 55200,
        leader_pid: 55200,
        leader_start: "1764200000.000001",
        outbox_id: "o_r6_01_live",
      },
      hasLauncherOnly: false,
      graceMs: 50,
      directSigkill: true,
      deadlineMs: Date.now() + 500,
    });
    expect(goneRes).toEqual({ confirmedGone: true, reason: "confirmed_empty" });
  });

  it("post-SIGKILL confirmation polls kernel isGroupEmpty without spamming scanGroup and preserves diagnostic stage/detail on scan errors", async () => {
    let scanGroupCalls = 0;
    let isGroupEmptyCalls = 0;
    let killed = false;

    const pcFast: ProcessControl = {
      async scanGroup(pgid) {
        scanGroupCalls += 1;
        if (!killed) {
          return [{
            pid: pgid,
            pgid,
            startTime: "1764200000.000001",
            cpuSeconds: 0,
            rssMib: 1,
            command: "node mock",
            hasEnvMarker: true,
            envReadable: true,
          }];
        }
        return [];
      },
      async scanByOutbox() {
        return [];
      },
      async readGroupStats() {
        return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 };
      },
      async isGroupEmpty() {
        isGroupEmptyCalls += 1;
        // Take 4 kernel polls after SIGKILL before ESRCH arrives
        return killed && isGroupEmptyCalls >= 4;
      },
      async signalGroup(_pgid, sig) {
        if (sig === "SIGKILL") killed = true;
      },
    };

    const okRes = await stopAndConfirmGroupB({
      processControl: pcFast,
      outboxId: "o_r6_01_fast",
      pidRecord: {
        pgid_B: 55300,
        leader_pid: 55300,
        leader_start: "1764200000.000001",
        outbox_id: "o_r6_01_fast",
      },
      hasLauncherOnly: false,
      graceMs: 50,
      directSigkill: true,
      pollIntervalMs: 10,
      deadlineMs: Date.now() + 1000,
    });
    expect(okRes).toEqual({ confirmedGone: true, reason: "confirmed_empty" });
    expect(isGroupEmptyCalls).toBeGreaterThanOrEqual(4);
    // scanGroup MUST NOT be spammed on every post-SIGKILL tick before ESRCH (1 initial + at most 1 post-ESRCH check)
    expect(scanGroupCalls).toBeLessThanOrEqual(2);

    // Verify distinct diagnostic stage & detail on Group A vs Group B vs Step 3 failures
    const makeErrPc = (failStage: "group_a" | "group_b" | "final_scan"): ProcessControl => ({
      async scanGroup(pgid) {
        if (failStage === "group_a" && pgid === 4100) throw new ProcessScanError("boom-group-a");
        if (failStage === "group_b" && pgid === 4200) throw new ProcessScanError("boom-group-b");
        return [];
      },
      async scanByOutbox() {
        if (failStage === "final_scan") throw new ProcessScanError("boom-final-scan");
        return [];
      },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty() { return true; },
      async signalGroup() {},
    });

    const errA = await stopAndConfirmGroupB({
      processControl: makeErrPc("group_a"),
      outboxId: "o_diag",
      launcherRecord: { launcher_pid: 4100, launcher_start: "1764200000.000001", pgid_A: 4100, outbox_id: "o_diag" },
      pidRecord: { pgid_B: 4200, leader_pid: 4200, leader_start: "1764200000.000002", outbox_id: "o_diag" },
      hasLauncherOnly: false,
      graceMs: 50,
      directSigkill: true,
    });
    expect(errA.confirmedGone).toBe(false);
    expect(errA.reason).toBe("unconfirmed_scan_error");
    expect(errA.stage).toBe("group_a");
    expect(errA.detail).toContain("boom-group-a");

    const errB = await stopAndConfirmGroupB({
      processControl: makeErrPc("group_b"),
      outboxId: "o_diag",
      pidRecord: { pgid_B: 4200, leader_pid: 4200, leader_start: "1764200000.000002", outbox_id: "o_diag" },
      hasLauncherOnly: false,
      graceMs: 50,
      directSigkill: true,
    });
    expect(errB.confirmedGone).toBe(false);
    expect(errB.stage).toBe("group_b");
    expect(errB.detail).toContain("boom-group-b");

    const errFinal = await stopAndConfirmGroupB({
      processControl: makeErrPc("final_scan"),
      outboxId: "o_diag",
      pidRecord: { pgid_B: 4200, leader_pid: 4200, leader_start: "1764200000.000002", outbox_id: "o_diag" },
      hasLauncherOnly: false,
      graceMs: 50,
      directSigkill: true,
    });
    expect(errFinal.confirmedGone).toBe(false);
    expect(errFinal.stage).toBe("final_scan");
    expect(errFinal.detail).toContain("boom-final-scan");
  });
});
