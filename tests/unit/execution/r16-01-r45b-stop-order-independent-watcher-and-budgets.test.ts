// R16-01 (Auditor 1 C1, Imp #1; Auditor 2 C5, Imp #2 / C6-TR-08a[b,d,g], C6-STOP-01, D-3, R45b③④):
// 1. Strict frozen R45b ③④ sequential takeover order in stopAndConfirmGroupB:
//    Group A SIGKILL & exit confirmation -> re-read {worker,review}.pid -> Group B SIGTERM + FULL nominal
//    grace_ms timer started from the moment SIGTERM is dispatched (NEVER deducting Group A stop or pre-scan
//    latency from grace_ms!) -> SIGKILL Group B + tracked escaped descendants -> dedicated post-SIGKILL
//    custody drain confirmation budget.
// 2. Direct-SIGKILL takeover ALSO follows strict R45b ③④ order (Group A -> re-read PID -> Group B),
//    NEVER signaling Group B concurrently before Group A is confirmed gone.
// 3. Real launcher custody watcher runs in its own independent PGID (setpgid/setsid detached from
//    launcher_pid), surviving Group A SIGKILL and sealing `drained` once Group B + escaped descendants exit.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";
import { stopAndConfirmGroupB } from "../../../src/execution/application/stop-group-b.js";
import { createFsExecutionRuntime } from "../../../src/execution/index.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];
const pidsToKill: number[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function findCustodyWatcherProc(launcherPid: number, pgidB: number): { readonly pid: number; readonly pgid: number } | null {
  if (process.platform === "darwin") {
    const py = `
import ctypes, json, struct, sys
parent = int(sys.argv[1])
pgid_b = int(sys.argv[2])
lib = ctypes.CDLL("/usr/lib/libSystem.B.dylib")
lib.proc_listchildpids.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_int]
lib.proc_listchildpids.restype = ctypes.c_int
arr = (ctypes.c_int32 * 64)()
got = lib.proc_listchildpids(parent, arr, 64 * 4)
bsd = ctypes.create_string_buffer(136)
abuf = ctypes.create_string_buffer(65536)
for i in range(max(0, min(got, 64))):
    pid = int(arr[i])
    if pid <= 1 or pid == pgid_b:
        continue
    if lib.proc_pidinfo(pid, 3, ctypes.c_uint64(0), bsd, 136) >= 136:
        mib = (ctypes.c_int * 3)(1, 49, pid)
        sz = ctypes.c_size_t(65536)
        if lib.sysctl(mib, 3, abuf, ctypes.byref(sz), None, 0) != 0 or sz.value <= 4:
            continue
        if b"descendants.jsonl" not in abuf.raw[:sz.value]:
            continue
        pgid = struct.unpack_from("<I", bsd.raw, 100)[0]
        print(json.dumps({"pid": pid, "pgid": pgid}))
        sys.exit(0)
print("null")
`;
    const res = spawnSync("/usr/bin/python3", ["-c", py, String(launcherPid), String(pgidB)], {
      encoding: "utf8",
      env: { PATH: "/usr/bin:/bin", LC_ALL: "C", TZ: "UTC" },
      timeout: 3000,
    });
    if (res.status === 0 && res.stdout) {
      try {
        const parsed = JSON.parse(res.stdout.trim()) as { pid?: number; pgid?: number } | null;
        if (parsed && typeof parsed.pid === "number" && typeof parsed.pgid === "number") {
          return { pid: parsed.pid, pgid: parsed.pgid };
        }
      } catch {
        return null;
      }
    }
    return null;
  }
  if (process.platform === "linux") {
    try {
      for (const name of fs.readdirSync("/proc")) {
        if (!/^\d+$/.test(name)) continue;
        const pid = Number(name);
        if (pid <= 1 || pid === pgidB || pid === process.pid) continue;
        try {
          const raw = fs.readFileSync(`/proc/${pid}/stat`, "utf8");
          const rp = raw.lastIndexOf(")");
          if (rp === -1) continue;
          const fields = raw.slice(rp + 1).trim().split(/\s+/);
          const ppid = Number(fields[1]);
          const pgid = Number(fields[2]);
          if (ppid === launcherPid && Number.isInteger(pgid) && pgid > 1) {
            const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8");
            if (cmdline.includes("linux-custody-watcher")) {
              return { pid, pgid };
            }
          }
        } catch {
          // exited
        }
      }
    } catch {
      return null;
    }
  }
  return null;
}

afterEach(async () => {
  for (const pid of pidsToKill.splice(0)) {
    try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
    try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const s of sessionsToClean.splice(0)) {
    try { await s.stop(0); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 300))]); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R16-01: Frozen R45b ③④ order, non-starving grace & post-SIGKILL drain budgets, and detached custody watcher PGID", () => {
  it("enforces strict Group A -> re-read PID -> Group B SIGTERM -> full nominal graceMs from SIGTERM dispatch -> SIGKILL -> post-SIGKILL custody drain (A1 C1, A2 C5)", async () => {
    const outboxId = "o_r16_01_order";
    const pgidA = 41001;
    const pgidB = 42002;
    const escapedPid = 43003;
    const startA = "1764322100.000001";
    const startB = "1764322101.000002";
    const startEsc = "1764322102.000003";

    const events: Array<{ readonly step: string; readonly at: number }> = [];
    const monoNow = (): number => Number(process.hrtime.bigint() / 1_000_000n);
    const tStart = monoNow();
    const record = (step: string): void => {
      events.push({ step, at: monoNow() - tStart });
    };

    let groupAAlive = true;
    let groupBAlive = true;
    let escapedAlive = true;
    let escapedKilledAt = 0;

    const pc: ProcessControl = {
      async scanGroup(pgid) {
        if (pgid === pgidA) {
          // Simulate slow 180ms pre-kill Group A scan under load
          await new Promise<void>((r) => setTimeout(r, groupAAlive ? 180 : 15));
          return groupAAlive
            ? [
                {
                  pid: pgidA,
                  pgid: pgidA,
                  startTime: startA,
                  cpuSeconds: 0,
                  rssMib: 1,
                  command: `node launcher.js --outbox ${outboxId}`,
                  hasEnvMarker: false,
                  envReadable: true,
                },
              ]
            : [];
        }
        if (pgid === pgidB) {
          // Simulate slow 200ms pre-SIGTERM Group B scan under load
          await new Promise<void>((r) => setTimeout(r, groupBAlive ? 200 : 15));
          return groupBAlive
            ? [
                {
                  pid: pgidB,
                  pgid: pgidB,
                  startTime: startB,
                  cpuSeconds: 0,
                  rssMib: 1,
                  command: "node worker.js",
                  hasEnvMarker: true,
                  envReadable: true,
                },
              ]
            : [];
        }
        return [];
      },
      async scanByOutbox() {
        return [];
      },
      async readGroupStats() {
        return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 };
      },
      async isGroupEmpty(pgid) {
        if (pgid === pgidA) return !groupAAlive;
        if (pgid === pgidB) return !groupBAlive;
        return true;
      },
      async signalGroup(pgid, sig) {
        record(`signalGroup:${pgid}:${sig}`);
        if (pgid === pgidA && sig === "SIGKILL") groupAAlive = false;
        if (pgid === pgidB && sig === "SIGKILL") groupBAlive = false;
      },
      async isPidAlive(pid) {
        return pid === escapedPid && escapedAlive;
      },
      async readProcIdentity(pid) {
        return pid === escapedPid ? { pgid: escapedPid, startTime: startEsc } : null;
      },
      async readProcStartTime(pid) {
        return pid === escapedPid ? startEsc : null;
      },
      async signalPid(pid, sig) {
        record(`signalPid:${pid}:${sig}`);
        if (pid === escapedPid && sig === "SIGKILL") {
          escapedAlive = false;
          escapedKilledAt = monoNow();
        }
      },
    };

    const nominalGraceMs = 450;
    const res = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId,
      launcherRecord: {
        launcher_pid: pgidA,
        launcher_start: startA,
        pgid_A: pgidA,
        outbox_id: outboxId,
      },
      pidRecord: {
        pgid_B: pgidB,
        leader_pid: pgidB,
        leader_start: startB,
        outbox_id: outboxId,
        custody_armed: true,
      },
      rereadPidRecord: () => {
        record("rereadPidRecord");
        return {
          status: "ok",
          record: {
            pgid_B: pgidB,
            leader_pid: pgidB,
            leader_start: startB,
            outbox_id: outboxId,
            custody_armed: true,
          },
        };
      },
      readTrackedDescendants: () => {
        // Independent custody watcher seals `drained` ~60ms AFTER escapedPid is SIGKILLed!
        const watcherSealed = !groupBAlive && !escapedAlive && escapedKilledAt > 0 && monoNow() - escapedKilledAt >= 60;
        return {
          entries: [{ pid: escapedPid, pgid: escapedPid, start_time: startEsc }],
          ...(watcherSealed ? { drained: true } : { corrupt: true, undrained: true }),
          keySource: "memory",
        };
      },
      hasLauncherOnly: false,
      graceMs: nominalGraceMs,
      directSigkill: false,
      allowGracefulLauncherDrainMs: 600,
      deadlineMonoMs: monoNow() + 3000,
    });

    expect(res.confirmedGone).toBe(true);
    const names = events.map((e) => e.step);
    const idxKillA = names.indexOf(`signalGroup:${pgidA}:SIGKILL`);
    const idxReread = names.indexOf("rereadPidRecord");
    const idxTermB = names.indexOf(`signalGroup:${pgidB}:SIGTERM`);
    const idxKillB = names.indexOf(`signalGroup:${pgidB}:SIGKILL`);
    const idxKillEsc = names.indexOf(`signalPid:${escapedPid}:SIGKILL`);

    // Strict frozen R45b ③④ order: Group A SIGKILL -> re-read PID -> Group B SIGTERM -> Group B SIGKILL -> escaped reap!
    expect(idxKillA).toBeGreaterThanOrEqual(0);
    expect(idxReread).toBeGreaterThan(idxKillA);
    expect(idxTermB).toBeGreaterThan(idxReread);
    expect(idxKillB).toBeGreaterThan(idxTermB);
    expect(idxKillEsc).toBeGreaterThan(idxKillB);

    // Full nominal graceMs measured from SIGTERM dispatch (NOT starved by 180ms Group A + 200ms pre-SIGTERM scan!)
    const termAt = events[idxTermB]!.at;
    const killBAt = events[idxKillB]!.at;
    expect(killBAt - termAt).toBeGreaterThanOrEqual(nominalGraceMs - 20);
  });

  it("enforces strict R45b ③④ order (Group A -> re-read PID -> Group B, NEVER concurrent) even on directSigkill: true (A2 C5)", async () => {
    const outboxId = "o_r16_01_direct_order";
    const pgidA = 44001;
    const pgidB = 45002;
    const startA = "1764322200.000001";
    const startB = "1764322201.000002";

    const order: string[] = [];
    let groupAAlive = true;
    let groupBAlive = true;

    const pc: ProcessControl = {
      async scanGroup(pgid) {
        if (pgid === pgidA) {
          await new Promise<void>((r) => setTimeout(r, groupAAlive ? 80 : 10));
          return groupAAlive
            ? [
                {
                  pid: pgidA,
                  pgid: pgidA,
                  startTime: startA,
                  cpuSeconds: 0,
                  rssMib: 1,
                  command: `node launcher.js --outbox ${outboxId}`,
                  hasEnvMarker: false,
                  envReadable: true,
                },
              ]
            : [];
        }
        if (pgid === pgidB) {
          return groupBAlive
            ? [
                {
                  pid: pgidB,
                  pgid: pgidB,
                  startTime: startB,
                  cpuSeconds: 0,
                  rssMib: 1,
                  command: "node review.js",
                  hasEnvMarker: true,
                  envReadable: true,
                },
              ]
            : [];
        }
        return [];
      },
      async scanByOutbox() {
        return [];
      },
      async readGroupStats() {
        return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 };
      },
      async isGroupEmpty(pgid) {
        if (pgid === pgidA) return !groupAAlive;
        if (pgid === pgidB) return !groupBAlive;
        return true;
      },
      async signalGroup(pgid, sig) {
        order.push(`signal:${pgid}:${sig}`);
        if (pgid === pgidA && sig === "SIGKILL") groupAAlive = false;
        if (pgid === pgidB && sig === "SIGKILL") groupBAlive = false;
      },
    };

    const res = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId,
      launcherRecord: {
        launcher_pid: pgidA,
        launcher_start: startA,
        pgid_A: pgidA,
        outbox_id: outboxId,
      },
      pidRecord: {
        pgid_B: pgidB,
        leader_pid: pgidB,
        leader_start: startB,
        outbox_id: outboxId,
      },
      rereadPidRecord: () => {
        order.push("rereadPidRecord");
        return {
          status: "ok",
          record: {
            pgid_B: pgidB,
            leader_pid: pgidB,
            leader_start: startB,
            outbox_id: outboxId,
          },
        };
      },
      hasLauncherOnly: false,
      graceMs: 0,
      directSigkill: true,
      deadlineMonoMs: Number(process.hrtime.bigint() / 1_000_000n) + 2000,
    });

    expect(res.confirmedGone).toBe(true);
    expect(order.indexOf(`signal:${pgidA}:SIGKILL`)).toBeGreaterThanOrEqual(0);
    expect(order.indexOf("rereadPidRecord")).toBeGreaterThan(order.indexOf(`signal:${pgidA}:SIGKILL`));
    expect(order.indexOf(`signal:${pgidB}:SIGKILL`)).toBeGreaterThan(order.indexOf("rereadPidRecord"));
  });

  it("spawns custody watcher in its own independent PGID so SIGKILL on Group A (-launcher_pid) NEVER kills the watcher and custody seals drained after Group B exits (A1 C1, A2 C5)", async () => {
    const root = makeTempDir("cimedic-r16-01-watcher-pgid-");
    const dataDir = path.join(root, "data");
    const taskId = "t_r16_01_wp";
    const outboxId = "o_r16_01_wp";
    const runtime = createFsExecutionRuntime(dataDir);
    const metaDir = runtime.metaDirForTask(taskId, outboxId);
    const treeDir = path.join(dataDir, "workspaces", taskId, "tree");
    const tempDir = path.join(dataDir, "workspaces", taskId, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_r16_01_wp",
      taskId,
      outboxId,
      role: "worker",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000);"],
      env: {},
    });
    sessionsToClean.push(session);
    const started = await session.release();
    pidsToKill.push(started.pgid);

    const watcher = findCustodyWatcherProc(session.launcherPid, started.pgid);
    expect(watcher).not.toBeNull();
    expect(watcher!.pgid).not.toBe(session.launcherPid);
    expect(watcher!.pgid).toBe(watcher!.pid);
    pidsToKill.push(watcher!.pid);

    // Kill ENTIRE Group A (-launcher_pid) first (frozen R45b Step 1)!
    process.kill(-session.launcherPid, "SIGKILL");
    await session.waitLauncherExit();
    await new Promise<void>((r) => setTimeout(r, 80));

    // Watcher MUST still be alive tracking Group B!
    let watcherStillAlive = false;
    try {
      process.kill(watcher!.pid, 0);
      watcherStillAlive = true;
    } catch {
      watcherStillAlive = false;
    }
    expect(watcherStillAlive).toBe(true);

    // Now kill Group B -> independent watcher MUST observe exit and seal `drained: true`!
    process.kill(-started.pgid, "SIGKILL");
    const dl = Date.now() + 2000;
    let drained = false;
    while (Date.now() < dl) {
      const snap = runtime.readTrackedDescendants!(metaDir, {
        outboxId,
        requireLedger: true,
        requireDrained: true,
      });
      if (snap.drained === true && !snap.corrupt) {
        drained = true;
        break;
      }
      await new Promise<void>((r) => setTimeout(r, 25));
    }
    expect(drained).toBe(true);
  }, 15_000);
});
