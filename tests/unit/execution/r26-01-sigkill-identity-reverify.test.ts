// R26-01 (A1 #1 + A2 #1): every SIGKILL is preceded by a current-round identity check.
// A reused PGID, an unreadable environment, or an identity change after grace sends no SIGKILL.
// A SIGKILL that does not reach kernel ESRCH stays unconfirmed.
import { describe, expect, it } from "vitest";
import { stopAndConfirmGroupB } from "../../../src/execution/application/stop-group-b.js";
import type { ProcessControl, ProcessSignal, ScannedProcess } from "../../../src/execution/ports/process-control.js";

const START = "1764200000.000701";
const OTHER = "1764200000.000999";

function member(over: Partial<ScannedProcess> & Pick<ScannedProcess, "pid" | "pgid">): ScannedProcess {
  return {
    startTime: START,
    cpuSeconds: 0,
    rssMib: 1,
    command: "node",
    hasEnvMarker: true,
    envReadable: true,
    ...over,
  };
}

function harness(opts: {
  readonly scanGroup: () => Promise<ScannedProcess[]>;
  readonly scanByOutbox?: () => Promise<ScannedProcess[]>;
  readonly isGroupEmpty?: () => Promise<boolean>;
}): { readonly pc: ProcessControl; readonly signals: Array<{ pgid: number; signal: ProcessSignal }> } {
  const signals: Array<{ pgid: number; signal: ProcessSignal }> = [];
  const pc: ProcessControl = {
    scanByOutbox: opts.scanByOutbox ?? (async () => []),
    scanGroup: opts.scanGroup,
    async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
    isGroupEmpty: opts.isGroupEmpty ?? (async () => true),
    async signalGroup(pgid, signal) { signals.push({ pgid, signal }); },
    async isPidAlive() { return false; },
  };
  return { pc, signals };
}

const pidRecord = {
  pgid_B: 42000,
  leader_pid: 42000,
  leader_start: START,
  outbox_id: "o_r26_01",
};

describe("R26-01 current-round identity before SIGKILL", () => {
  it("sends zero signals when a previously empty PGID is reused before the final SIGKILL", async () => {
    const { pc, signals } = harness({
      async scanGroup() { return []; },
      async scanByOutbox() {
        return [member({ pid: 42000, pgid: 42000, startTime: OTHER })];
      },
    });
    const res = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId: "o_r26_01",
      pidRecord,
      hasLauncherOnly: false,
      graceMs: 0,
      directSigkill: true,
      deadlineMs: Date.now() + 3_000,
    });
    expect(signals).toEqual([]);
    expect(res.confirmedGone).toBe(false);
    expect(res.reason).toBe("unconfirmed_ownership");
  });

  it("sends zero signals when the final candidate environment is unreadable", async () => {
    const { pc, signals } = harness({
      async scanGroup() { return []; },
      async scanByOutbox() {
        return [member({ pid: 42000, pgid: 42000, envReadable: false, hasEnvMarker: false })];
      },
    });
    const res = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId: "o_r26_01",
      pidRecord,
      hasLauncherOnly: false,
      graceMs: 0,
      directSigkill: true,
      deadlineMs: Date.now() + 3_000,
    });
    expect(signals).toEqual([]);
    expect(res.confirmedGone).toBe(false);
  });

  it("sends zero SIGKILL when identity changes after grace and the pgid reappears", async () => {
    let scans = 0;
    const { pc, signals } = harness({
      async scanGroup() {
        scans += 1;
        return [member({ pid: 42000, pgid: 42000, startTime: scans === 1 ? START : OTHER })];
      },
      async isGroupEmpty() { return false; },
      async scanByOutbox() {
        return [member({ pid: 42000, pgid: 42000, startTime: OTHER })];
      },
    });
    const res = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId: "o_r26_01",
      pidRecord,
      hasLauncherOnly: false,
      graceMs: 30,
      directSigkill: false,
      deadlineMs: Date.now() + 3_000,
    });
    expect(signals.filter((s) => s.signal === "SIGKILL")).toEqual([]);
    expect(res.confirmedGone).toBe(false);
    expect(res.reason).toBe("unconfirmed_ownership");
  });

  it("does not confirm a group that is still not ESRCH after SIGKILL", async () => {
    const { pc, signals } = harness({
      async scanGroup() {
        return [member({ pid: 42000, pgid: 42000 })];
      },
      async isGroupEmpty() { return false; },
    });
    const res = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId: "o_r26_01",
      pidRecord,
      hasLauncherOnly: false,
      graceMs: 0,
      directSigkill: true,
      deadlineMs: Date.now() + 3_000,
    });
    expect(signals.some((s) => s.signal === "SIGKILL" && s.pgid === 42000)).toBe(true);
    expect(res.confirmedGone).toBe(false);
    expect(res.detail ?? "").toContain("not ESRCH");
  });
});
