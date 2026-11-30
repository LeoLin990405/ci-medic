// R27-01: the outbox scan only discovers candidates. Each PGID is re-read in full,
// unfiltered, immediately before its own SIGKILL. A clean-env member or a reused
// leader that the marker scan omitted blocks the signal. Groups are not shared
// across one stale scan.
import { describe, expect, it } from "vitest";
import { stopAndConfirmGroupB } from "../../../src/execution/application/stop-group-b.js";
import type { ProcessControl, ProcessSignal, ScannedProcess } from "../../../src/execution/ports/process-control.js";

const START = "1764200000.000701";
const OTHER = "1764200000.000999";
const OUTBOX = "o_r27_01";

function member(over: Partial<ScannedProcess> & Pick<ScannedProcess, "pid" | "pgid">): ScannedProcess {
  return {
    startTime: START,
    cpuSeconds: 0,
    rssMib: 1,
    command: "node --outbox " + OUTBOX,
    hasEnvMarker: true,
    envReadable: true,
    ...over,
  };
}

function harness(opts: {
  readonly scanGroup: (pgid: number) => Promise<ScannedProcess[]>;
  readonly scanByOutbox: () => Promise<ScannedProcess[]>;
  readonly isGroupEmpty?: () => Promise<boolean>;
}): { readonly pc: ProcessControl; readonly signals: Array<{ pgid: number; signal: ProcessSignal }> } {
  const signals: Array<{ pgid: number; signal: ProcessSignal }> = [];
  const pc: ProcessControl = {
    scanByOutbox: opts.scanByOutbox,
    scanGroup: opts.scanGroup,
    async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
    isGroupEmpty: opts.isGroupEmpty ?? (async () => true),
    async signalGroup(pgid, signal) { signals.push({ pgid, signal }); },
    async isPidAlive() { return false; },
  };
  return { pc, signals };
}

describe("R27-01 unfiltered per-group reread before SIGKILL", () => {
  it("sends zero SIGKILL when the marker scan omits a readable member with no marker", async () => {
    const seen = new Map<number, number>();
    const { pc, signals } = harness({
      async scanGroup(pgid) {
        const n = (seen.get(pgid) ?? 0) + 1;
        seen.set(pgid, n);
        if (n === 1) return [];
        return [
          member({ pid: 42000, pgid: 42000 }),
          member({
            pid: 42001,
            pgid: 42000,
            command: "sleep",
            hasEnvMarker: false,
            envReadable: true,
          }),
        ];
      },
      async scanByOutbox() {
        return [member({ pid: 42000, pgid: 42000 })];
      },
    });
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
      deadlineMs: Date.now() + 3_000,
    });
    expect(signals.filter((s) => s.signal === "SIGKILL")).toEqual([]);
    expect(res.confirmedGone).toBe(false);
    expect(res.reason).toBe("unconfirmed_ownership");
    expect(res.detail ?? "").toContain("42001");
  });

  it("sends zero SIGKILL when the marker scan omits a reused group leader", async () => {
    const seen = new Map<number, number>();
    const { pc, signals } = harness({
      async scanGroup(pgid) {
        const n = (seen.get(pgid) ?? 0) + 1;
        seen.set(pgid, n);
        if (n === 1) return [];
        return [
          member({ pid: 42000, pgid: 42000, startTime: OTHER, hasEnvMarker: false, command: "unrelated" }),
          member({ pid: 42002, pgid: 42000 }),
        ];
      },
      async scanByOutbox() {
        return [member({ pid: 42002, pgid: 42000 })];
      },
    });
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
      deadlineMs: Date.now() + 3_000,
    });
    expect(signals.filter((s) => s.signal === "SIGKILL")).toEqual([]);
    expect(res.confirmedGone).toBe(false);
    expect(res.reason).toBe("unconfirmed_ownership");
  });

  it("re-reads the next group immediately before its own SIGKILL", async () => {
    const seen = new Map<number, number>();
    const { pc, signals } = harness({
      async scanGroup(pgid) {
        const n = (seen.get(pgid) ?? 0) + 1;
        seen.set(pgid, n);
        if (n === 1) return [];
        if (pgid === 41000) {
          return [member({ pid: 41000, pgid: 41000, command: "node --outbox " + OUTBOX })];
        }
        return [member({ pid: 42000, pgid: 42000, startTime: OTHER })];
      },
      async scanByOutbox() {
        return [
          member({ pid: 41000, pgid: 41000, command: "node --outbox " + OUTBOX }),
          member({ pid: 42000, pgid: 42000 }),
        ];
      },
    });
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
      deadlineMs: Date.now() + 3_000,
    });
    const kills = signals.filter((s) => s.signal === "SIGKILL").map((s) => s.pgid);
    expect(kills).toEqual([41000]);
    expect(res.confirmedGone).toBe(false);
    expect(res.reason).toBe("unconfirmed_ownership");
  });
});
