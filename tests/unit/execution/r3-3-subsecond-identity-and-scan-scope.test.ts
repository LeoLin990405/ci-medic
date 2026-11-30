// Canon TDD R3-3: Linux /proc/<pid>/stat field 22 sub-second identity, fail-closed coarse 1s lstart,
// C6-TR-03b [same-tick-reuse], and UID/targetPgid-scoped final scan (A1 #3 / A2 C3).
import { describe, expect, it } from "vitest";
import { createProcessControl, parsePsOutput } from "../../../src/execution/adapters/process/process-control.js";
import * as processControlMod from "../../../src/execution/adapters/process/process-control.js";
import { stopAndConfirmGroupB } from "../../../src/execution/application/stop-group-b.js";
import type { ProcessSignal } from "../../../src/execution/ports/process-control.js";

describe("R3-3: Sub-second process start identity, [same-tick-reuse], and UID-scoped final scan", () => {
  it("parses Linux /proc/<pid>/stat field 22 sub-second start ticks safely even when comm contains spaces and parentheses", () => {
    const parseTicks = (processControlMod as Record<string, unknown>)["parseProcStatStartTicks"] as
      | ((stat: string) => string | null)
      | undefined;
    expect(typeof parseTicks).toBe("function");

    // Fields: 1=pid, 2=(comm with ) and spaces), 3=state(S), 4..21 (18 fields), 22=starttime(987654321)
    const fields3to21 = [
      "S", // 3
      "1", // 4 ppid
      "4242", // 5 pgrp
      "4242", // 6 session
      "0", // 7 tty_nr
      "-1", // 8 tpgid
      "4194304", // 9 flags
      "100", // 10 minflt
      "0", // 11 cminflt
      "0", // 12 majflt
      "0", // 13 cmajflt
      "5", // 14 utime
      "2", // 15 stime
      "0", // 16 cutime
      "0", // 17 cstime
      "20", // 18 priority
      "0", // 19 nice
      "4", // 20 num_threads
      "0", // 21 itrealvalue
      "987654321", // 22 starttime (clock ticks since boot)
      "12345678", // 23 vsize
    ].join(" ");
    const statLine = `4242 (node (ci medic) worker) ${fields3to21}\n`;
    expect(parseTicks!(statLine)).toBe("987654321");
    expect(parseTicks!("corrupt line without parens")).toBeNull();
  });

  it("fails closed (ZERO signals, confirmedGone: false) when Group A or live Group B leader only has coarse 1-second ps lstart", async () => {
    const coarseLstart = "Fri Nov 28 09:30:00 2026";
    const signalsA: Array<{ pgid: number; sig: ProcessSignal }> = [];
    const resA = await stopAndConfirmGroupB({
      processControl: {
        async scanGroup(pgid) {
          if (pgid === 6100) {
            return [
              {
                pid: 6100,
                pgid: 6100,
                startTime: coarseLstart,
                cpuSeconds: 0,
                rssMib: 5,
                command: "node launcher.js --outbox o_coarse_a --marker cimedic-run-o_coarse_a",
                hasEnvMarker: false,
                envReadable: true,
              },
            ];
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
          return false;
        },
        async signalGroup(pgid, sig) {
          signalsA.push({ pgid, sig });
        },
      },
      outboxId: "o_coarse_a",
      launcherRecord: {
        launcher_pid: 6100,
        launcher_start: coarseLstart,
        pgid_A: 6100,
        outbox_id: "o_coarse_a",
      },
      pidRecord: null,
      hasLauncherOnly: true,
      graceMs: 50,
    });
    expect(signalsA).toEqual([]);
    expect(resA.confirmedGone).toBe(false);
    expect(resA.reason).toBe("unconfirmed_group_a");

    const signalsB: Array<{ pgid: number; sig: ProcessSignal }> = [];
    const resB = await stopAndConfirmGroupB({
      processControl: {
        async scanGroup(pgid) {
          if (pgid === 6200) {
            return [
              {
                pid: 6200,
                pgid: 6200,
                startTime: coarseLstart,
                cpuSeconds: 0,
                rssMib: 5,
                command: "node worker.js",
                hasEnvMarker: true,
                envReadable: true,
              },
            ];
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
          return false;
        },
        async signalGroup(pgid, sig) {
          signalsB.push({ pgid, sig });
        },
      },
      outboxId: "o_coarse_b",
      pidRecord: {
        pgid_B: 6200,
        leader_pid: 6200,
        leader_start: coarseLstart,
        outbox_id: "o_coarse_b",
      },
      hasLauncherOnly: false,
      graceMs: 50,
    });
    expect(signalsB).toEqual([]);
    expect(resB.confirmedGone).toBe(false);
    expect(resB.reason).toBe("unconfirmed_ownership");
  });

  it("C6-TR-03b [same-tick-reuse]: sentinel reusing pgid in the exact same sub-second tick without env marker is NEVER signalled and keeps slot unconfirmed", async () => {
    const signals: Array<{ pgid: number; sig: ProcessSignal }> = [];
    const resReuse = await stopAndConfirmGroupB({
      processControl: {
        async scanGroup(pgid) {
          if (pgid === 7300) {
            return [
              {
                pid: 7300,
                pgid: 7300,
                startTime: "987654321", // Exact same sub-second tick!
                cpuSeconds: 0,
                rssMib: 4,
                command: "sentinel-unrelated",
                hasEnvMarker: false, // No CIMEDIC_OUTBOX_ID marker!
                envReadable: true,
              },
            ];
          }
          return [];
        },
        async scanByOutbox() {
          return [];
        },
        async readGroupStats() {
          return { memberCount: 1, totalCpuSeconds: 0, totalRssMib: 4 };
        },
        async isGroupEmpty() {
          return false;
        },
        async signalGroup(pgid, sig) {
          signals.push({ pgid, sig });
        },
      },
      outboxId: "o_same_tick",
      pidRecord: {
        pgid_B: 7300,
        leader_pid: 7300,
        leader_start: "987654321",
        outbox_id: "o_same_tick",
      },
      hasLauncherOnly: false,
      graceMs: 50,
    });
    expect(signals).toEqual([]);
    expect(resReuse.confirmedGone).toBe(false);
    expect(resReuse.reason).toBe("unconfirmed_ownership");

    // Positive sub-second consistency via createProcessControl + Linux readProcStartTime
    let alive = true;
    const signalsOk: Array<{ pgid: number; sig: ProcessSignal }> = [];
    const pc = createProcessControl({
      platform: "linux",
      currentUid: 1000,
      async runPs() {
        const header = "  PID  PGID   UID STARTED                  TIME    RSS COMMAND";
        if (!alive) return header + "\n";
        return [
          header,
          " 7301  7301  1000 Fri Nov 28 09:30:00 2026 0:00.01 1024 node worker.js",
        ].join("\n");
      },
      async readProcStartTime(pid: number) {
        return pid === 7301 ? "987654321" : null;
      },
      async readProcEnv(pid: number) {
        if (pid === 7301) return { ok: true, envText: "CIMEDIC_OUTBOX_ID=o_subsec_ok\0PATH=/usr/bin\0" };
        return { ok: false };
      },
      killGroup(pgid, sig) {
        if (!alive) {
          throw Object.assign(new Error("ESRCH"), { code: "ESRCH" });
        }
        if (sig === "SIGTERM" || sig === "SIGKILL") {
          signalsOk.push({ pgid, sig });
          if (pgid === 7301) alive = false;
        }
      },
    } as Parameters<typeof createProcessControl>[0]);

    const resOk = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId: "o_subsec_ok",
      pidRecord: {
        pgid_B: 7301,
        leader_pid: 7301,
        leader_start: "987654321",
        outbox_id: "o_subsec_ok",
      },
      hasLauncherOnly: false,
      graceMs: 50,
    });
    expect(resOk.confirmedGone).toBe(true);
    expect(signalsOk.length).toBeGreaterThanOrEqual(1);
  });

  it("final scan scopes candidates by current UID / target PGIDs so unrelated root daemons do not deadlock unprivileged Linux hosts, while same-UID unreadable processes still fail closed", async () => {
    // 1. Parse 7-column ps output with UID
    const rawPs = [
      "  PID  PGID   UID STARTED                  TIME    RSS COMMAND",
      "    1     1     0 Fri Nov 28 09:00:00 2026 0:01.00 4096 /sbin/init",
      "  500   500     0 Fri Nov 28 09:00:05 2026 0:00.50 8192 /usr/sbin/sshd",
      " 2001  2001  1000 Fri Nov 28 09:30:00 2026 0:00.01 1024 /bin/sh unrelated-user-proc",
    ].join("\n");
    const parsed = parsePsOutput(rawPs);
    expect(parsed).toHaveLength(3);
    expect((parsed[0] as { uid?: number }).uid).toBe(0);
    expect((parsed[2] as { uid?: number }).uid).toBe(1000);

    // 2. Unprivileged UID 1000 host: root processes (uid=0) have unreadable /proc/<pid>/environ,
    //    same-UID process (2001) is readable and has no marker -> scanByOutbox MUST return [] (cleanly confirmed!)
    const pcClean = createProcessControl({
      platform: "linux",
      currentUid: 1000,
      async runPs() {
        return rawPs;
      },
      async readProcEnv(pid: number) {
        if (pid === 2001) return { ok: true, envText: "HOME=/home/user\0PATH=/usr/bin\0" };
        // Root processes (1, 500) return EACCES -> ok: false
        return { ok: false };
      },
      killGroup() {},
    } as Parameters<typeof createProcessControl>[0]);

    const cleanMatches = await pcClean.scanByOutbox("o_clean_task");
    expect(cleanMatches).toEqual([]);

    // 3. Same-UID process (2001, uid=1000) has unreadable /proc/2001/environ -> MUST STILL fail closed!
    const pcSameUidUnreadable = createProcessControl({
      platform: "linux",
      currentUid: 1000,
      async runPs() {
        return rawPs;
      },
      async readProcEnv() {
        return { ok: false };
      },
      killGroup() {},
    } as Parameters<typeof createProcessControl>[0]);

    const failClosedMatches = await pcSameUidUnreadable.scanByOutbox("o_clean_task");
    expect(failClosedMatches.some((p) => p.pid === 2001 && !p.envReadable)).toBe(true);
    expect(failClosedMatches.some((p) => p.pid === 1)).toBe(false);
  });
});
