// D3 unit tests: real ProcessControl ps parsing, R45 env-marker ownership, and fail-closed errors.
import { describe, expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

const PC_MOD = "src/execution/adapters/process/process-control.ts";

interface PsRow {
  pid: number;
  pgid: number;
  startTime: string;
  cpuSeconds: number;
  rssMib: number;
  command: string;
}

interface ScannedProcess {
  readonly pid: number;
  readonly pgid: number;
  readonly startTime: string;
  readonly cpuSeconds: number;
  readonly rssMib: number;
  readonly command: string;
  readonly hasEnvMarker: boolean;
  readonly envReadable: boolean;
}

interface SystemOps {
  platform: "darwin" | "linux";
  runPs(): Promise<string>;
  readProcEnv(pid: number): Promise<{ ok: true; envText: string } | { ok: false }>;
  killGroup(pgid: number, signal: "SIGTERM" | "SIGKILL" | 0): void;
}

interface RealProcessControl {
  scanByOutbox(outboxId: string): Promise<ScannedProcess[]>;
  scanGroup(pgid: number, outboxId: string): Promise<ScannedProcess[]>;
  readGroupStats(pgid: number): Promise<{ memberCount: number; totalCpuSeconds: number; totalRssMib: number }>;
  isGroupEmpty(pgid: number): Promise<boolean>;
  signalGroup(pgid: number, signal: "SIGTERM" | "SIGKILL"): Promise<void>;
}

describe("Real ProcessControl adapter (D3)", () => {
  it("parses macOS and Linux ps -axo pid,pgid,lstart,time,rss,command rows accurately", async () => {
    const parsePsOutput = await importOrFail<(raw: string) => PsRow[]>(PC_MOD, "parsePsOutput");
    const sample = [
      "  PID  PGID STARTED                        TIME    RSS COMMAND",
      " 1234  1234 Fri Nov 27 23:55:00 2026    0:12.50  65536 node mock-worker.js --flag",
      " 1235  1234 Fri Nov 27 23:55:01 2026   01:02:03 131072 /usr/bin/python3 sub.py",
      " 2000  2000 Fri Nov 27 20:00:00 2026 1-00:00:05  10240 /sbin/other",
    ].join("\n");

    const rows = parsePsOutput(sample);
    expect(rows).toHaveLength(3);
    expect(rows[0]).toEqual({
      pid: 1234,
      pgid: 1234,
      startTime: "Fri Nov 27 23:55:00 2026",
      cpuSeconds: 12.5,
      rssMib: 64,
      command: "node mock-worker.js --flag",
    });
    expect(rows[1]?.cpuSeconds).toBe(3723);
    expect(rows[1]?.rssMib).toBe(128);
    expect(rows[2]?.cpuSeconds).toBe(86405);
  });

  it("R45 ownership confirms group B members via CIMEDIC_OUTBOX_ID on both Linux and macOS env formats", async () => {
    const createProcessControl = await importOrFail<(ops: SystemOps) => RealProcessControl>(
      PC_MOD,
      "createProcessControl",
    );
    const psRaw = [
      "  PID  PGID STARTED                        TIME    RSS COMMAND",
      " 5001  5000 Fri Nov 27 23:55:00 2026    0:01.00  32768 node worker-child.js",
      " 9001  9000 Fri Nov 27 23:55:00 2026    0:00.10  16384 sleep 60",
    ].join("\n");

    const linuxPc = createProcessControl({
      platform: "linux",
      async runPs() { return psRaw; },
      async readProcEnv(pid) {
        if (pid === 5001) return { ok: true, envText: "PATH=/usr/bin\0CIMEDIC_OUTBOX_ID=cmd_abc\0HOME=/tmp\0" };
        return { ok: true, envText: "PATH=/usr/bin\0" };
      },
      killGroup() { /* noop */ },
    });

    const groupMembers = await linuxPc.scanGroup(5000, "cmd_abc");
    expect(groupMembers).toHaveLength(1);
    expect(groupMembers[0]?.hasEnvMarker).toBe(true);
    expect(groupMembers[0]?.envReadable).toBe(true);

    const byOutbox = await linuxPc.scanByOutbox("cmd_abc");
    expect(byOutbox.map((p) => p.pid)).toEqual([5001]);

    const macPc = createProcessControl({
      platform: "darwin",
      async runPs() { return psRaw; },
      async readProcEnv(pid) {
        if (pid === 5001) return { ok: true, envText: "node worker-child.js PATH=/usr/bin CIMEDIC_OUTBOX_ID=cmd_abc HOME=/tmp" };
        return { ok: true, envText: "sleep 60 PATH=/usr/bin" };
      },
      killGroup() { /* noop */ },
    });

    const macMembers = await macPc.scanGroup(5000, "cmd_abc");
    expect(macMembers[0]?.hasEnvMarker).toBe(true);
    expect(macMembers[0]?.envReadable).toBe(true);
  });

  it("R45 same-tick pgid reuse without CIMEDIC_OUTBOX_ID yields hasEnvMarker=false and non-empty group", async () => {
    const createProcessControl = await importOrFail<(ops: SystemOps) => RealProcessControl>(
      PC_MOD,
      "createProcessControl",
    );
    const pc = createProcessControl({
      platform: "darwin",
      async runPs() {
        return [
          "  PID  PGID STARTED                        TIME    RSS COMMAND",
          " 7000  7000 Fri Nov 27 23:55:00 2026    0:00.10  10240 sentinel-unrelated",
        ].join("\n");
      },
      async readProcEnv() {
        return { ok: true, envText: "sentinel-unrelated PATH=/usr/bin CIMEDIC_OUTBOX_ID=cmd_other" };
      },
      killGroup() { /* noop */ },
    });

    const members = await pc.scanGroup(7000, "cmd_target");
    expect(members).toHaveLength(1);
    expect(members[0]?.envReadable).toBe(true);
    expect(members[0]?.hasEnvMarker).toBe(false);
    expect(await pc.isGroupEmpty(7000)).toBe(false);
  });

  it("fails closed when ps errors and marks envReadable=false when env lookup fails", async () => {
    const createProcessControl = await importOrFail<(ops: SystemOps) => RealProcessControl>(
      PC_MOD,
      "createProcessControl",
    );
    const failingPs = createProcessControl({
      platform: "darwin",
      async runPs() { throw new Error("spawnSync /bin/ps EPERM"); },
      async readProcEnv() { return { ok: false }; },
      killGroup() { /* noop */ },
    });

    await expect(failingPs.scanGroup(1234, "cmd_1")).rejects.toThrow(/EPERM|ps/i);
    // R6-01: isGroupEmpty queries kernel killGroup(pgid, 0) directly (never ps): returns false unless ESRCH
    expect(await failingPs.isGroupEmpty(1234)).toBe(false);

    const unreadableEnv = createProcessControl({
      platform: "linux",
      async runPs() {
        return [
          "  PID  PGID STARTED                        TIME    RSS COMMAND",
          " 4000  4000 Fri Nov 27 23:55:00 2026    0:00.10  10240 mystery-proc",
        ].join("\n");
      },
      async readProcEnv() { return { ok: false }; },
      killGroup() { /* noop */ },
    });

    const members = await unreadableEnv.scanGroup(4000, "cmd_1");
    expect(members).toHaveLength(1);
    expect(members[0]?.envReadable).toBe(false);
    expect(members[0]?.hasEnvMarker).toBe(false);
  });

  it("aggregates total CPU seconds, total RSS MiB, and member count in readGroupStats", async () => {
    const createProcessControl = await importOrFail<(ops: SystemOps) => RealProcessControl>(
      PC_MOD,
      "createProcessControl",
    );
    const pc = createProcessControl({
      platform: "darwin",
      async runPs() {
        return [
          "  PID  PGID STARTED                        TIME    RSS COMMAND",
          " 3001  3000 Fri Nov 27 23:55:00 2026    0:05.50  20480 worker-a",
          " 3002  3000 Fri Nov 27 23:55:01 2026    0:04.50  30720 worker-b",
          " 9999  9999 Fri Nov 27 23:55:01 2026    9:59.00 500000 unrelated",
        ].join("\n");
      },
      async readProcEnv() { return { ok: true, envText: "" }; },
      killGroup() { /* noop */ },
    });

    const stats = await pc.readGroupStats(3000);
    expect(stats.memberCount).toBe(2);
    expect(stats.totalCpuSeconds).toBeCloseTo(10.0, 2);
    expect(stats.totalRssMib).toBeCloseTo(50, 2);
  });

  it("verifyGroupBOwnership classifies empty, owned, and unconfirmed strictly", async () => {
    const verifyGroupBOwnership = await importOrFail<
      (members: readonly ScannedProcess[], expectedPgid: number) => "empty" | "owned" | "unconfirmed"
    >(PC_MOD, "verifyGroupBOwnership");

    expect(verifyGroupBOwnership([], 5000)).toBe("empty");
    expect(
      verifyGroupBOwnership(
        [{ pid: 5001, pgid: 5000, startTime: "t", cpuSeconds: 0, rssMib: 1, command: "x", hasEnvMarker: true, envReadable: true }],
        5000,
      ),
    ).toBe("owned");
    expect(
      verifyGroupBOwnership(
        [{ pid: 5001, pgid: 5000, startTime: "t", cpuSeconds: 0, rssMib: 1, command: "x", hasEnvMarker: false, envReadable: true }],
        5000,
      ),
    ).toBe("unconfirmed");
    expect(
      verifyGroupBOwnership(
        [{ pid: 5001, pgid: 5000, startTime: "t", cpuSeconds: 0, rssMib: 1, command: "x", hasEnvMarker: true, envReadable: false }],
        5000,
      ),
    ).toBe("unconfirmed");
  });
});
