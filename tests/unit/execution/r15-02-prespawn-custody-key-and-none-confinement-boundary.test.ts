// R15-02 (Auditor 2 #2, Auditor 1 C1, Auditor 2 Imp #3 / C6-TR-02, C6-TR-03b, C6-SBX-02a[j], R45b, D-10):
// 1. Pre-spawn custody key persistence & dataDir validation: startLauncher MUST validate dataDir and
//    persist custody keys (when Seatbelt-confined) STRICTLY BEFORE calling spawn(), so persistence/path
//    failures produce 0 launcher spawns, 0 leaked timers, and 0 unhandledRejection events.
// 2. Post-spawn handshake failures MUST reap the spawned launcher, clear timers, and emit 0 unhandledRejection.
// 3. Under write_confinement="none" (Linux or macOS Seatbelt unavailable/disabled), NEVER write custody HMAC
//    keys to <dataDir>/.host-custody-keys (memory + private stdin pipe ONLY); ignore any child-planted disk
//    key; and NEVER call signalPid() on an uncorroborated live PID from a non-host-memory ledger or accept
//    a forged drained footer.
import { createHmac } from "node:crypto";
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

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function isPidAliveKernel(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

afterEach(async () => {
  for (const s of sessionsToClean.splice(0)) {
    try { await s.stop(0); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 300))]); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.chmodSync(dir, 0o700); } catch { /* ignore */ }
    try {
      const custody = path.join(dir, "data", ".host-custody-keys");
      if (fs.existsSync(custody)) fs.chmodSync(custody, 0o700);
    } catch { /* ignore */ }
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R15-02: Pre-spawn custody key persistence, zero unhandled rejections, & write_confinement=none boundary", () => {
  it("validates dataDir & persists custody key STRICTLY BEFORE spawn(), causing 0 spawns and 0 unhandledRejection events on invalid/symlinked custody store (A2 #2)", async () => {
    const root = makeTempDir("cimedic-r15-02-prespawn-");
    const spawnMarker = path.join(root, "spawned.log");
    const stubLauncher = path.join(root, "stub-launcher.mjs");
    fs.writeFileSync(
      stubLauncher,
      `import fs from "node:fs";
fs.appendFileSync(${JSON.stringify(spawnMarker)}, String(process.pid) + "\\n");
setTimeout(() => process.exit(1), 50);
`,
      "utf8",
    );

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      // Case A: dataDir is a regular file (invalid dataDir) with write_confinement="none"
      const badDataFile = path.join(root, "not-a-dir");
      fs.writeFileSync(badDataFile, "x", "utf8");
      await expect(
        startLauncher({
          dataDir: badDataFile,
          metaDir: path.join(badDataFile, "workspaces", "t1", ".cimedic", "o_r15_02_bad"),
          treeDir: path.join(root, "tree"),
          tempDir: path.join(root, "tmp"),
          goalId: "g_r15_02",
          taskId: "t1",
          outboxId: "o_r15_02_bad",
          role: "worker",
          command: process.execPath,
          args: ["-e", "process.exit(0)"],
          launcherScriptPath: stubLauncher,
          handshakeTimeoutMs: 150,
          useSeatbelt: false,
        }),
      ).rejects.toThrow();

      // Case B: symlinked .host-custody-keys under Seatbelt (macOS) or symlinked dataDir
      const dataDir = path.join(root, "data");
      const metaDir = path.join(dataDir, "workspaces", "t2", ".cimedic", "o_r15_02_sym");
      const treeDir = path.join(dataDir, "workspaces", "t2", "tree");
      const tempDir = path.join(dataDir, "workspaces", "t2", "tmp");
      fs.mkdirSync(metaDir, { recursive: true });
      fs.mkdirSync(treeDir, { recursive: true });
      fs.mkdirSync(tempDir, { recursive: true });
      const outsideTarget = path.join(root, "outside");
      fs.mkdirSync(outsideTarget, { recursive: true });
      fs.symlinkSync(outsideTarget, path.join(dataDir, ".host-custody-keys"));

      if (process.platform === "darwin") {
        await expect(
          startLauncher({
            dataDir,
            metaDir,
            treeDir,
            tempDir,
            goalId: "g_r15_02",
            taskId: "t2",
            outboxId: "o_r15_02_sym",
            role: "worker",
            command: process.execPath,
            args: ["-e", "process.exit(0)"],
            launcherScriptPath: stubLauncher,
            handshakeTimeoutMs: 150,
            useSeatbelt: true,
            preResolvedWriteConfinement: "seatbelt",
          }),
        ).rejects.toThrow();
      }

      // Wait past handshakeTimeoutMs to ensure zero armed timers fire late or reject unhandled
      await new Promise<void>((r) => setTimeout(r, 300));

      expect(fs.existsSync(spawnMarker)).toBe(false);
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("reaps spawned launcher and clears handshake timers with 0 unhandledRejection events on handshake timeout or premature exit (A2 #2)", async () => {
    const root = makeTempDir("cimedic-r15-02-handshake-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "workspaces", "t1", ".cimedic", "o_r15_02_hang");
    const treeDir = path.join(dataDir, "workspaces", "t1", "tree");
    const tempDir = path.join(dataDir, "workspaces", "t1", "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const pidFile = path.join(root, "hung-launcher.pid");
    const hangLauncher = path.join(root, "hang-launcher.mjs");
    fs.writeFileSync(
      hangLauncher,
      `import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), "utf8");
setInterval(() => {}, 1000);
`,
      "utf8",
    );

    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown): void => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      await expect(
        startLauncher({
          dataDir,
          metaDir,
          treeDir,
          tempDir,
          goalId: "g_r15_02_hs",
          taskId: "t1",
          outboxId: "o_r15_02_hang",
          role: "worker",
          command: process.execPath,
          args: ["-e", "process.exit(0)"],
          launcherScriptPath: hangLauncher,
          handshakeTimeoutMs: 180,
          useSeatbelt: false,
        }),
      ).rejects.toThrow(/handshake timeout/i);

      await new Promise<void>((r) => setTimeout(r, 150));
      if (fs.existsSync(pidFile)) {
        const pid = Number(fs.readFileSync(pidFile, "utf8").trim());
        expect(isPidAliveKernel(pid)).toBe(false);
      }
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("under write_confinement=none, NEVER writes custody HMAC key to disk/env/argv and rejects child-planted disk key + forged drained (A1 C1, A2 Imp #3)", async () => {
    const root = makeTempDir("cimedic-r15-02-none-");
    const dataDir = path.join(root, "data");
    const taskId = "t_r15_02_none";
    const outboxId = "o_r15_02_none";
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
      goalId: "g_r15_02_none",
      taskId,
      outboxId,
      role: "worker",
      command: process.execPath,
      args: [
        "-e",
        "require('node:fs').writeFileSync(require('node:path').join(process.cwd(), 'env.json'), JSON.stringify({env:process.env, argv:process.argv}));",
      ],
      env: {},
      useSeatbelt: true,
      preResolvedWriteConfinement: "none",
    });
    sessionsToClean.push(session);
    await session.release();
    await session.wait();
    await session.waitLauncherExit();

    // 1. ZERO key file on disk under write_confinement="none"!
    expect(fs.existsSync(path.join(dataDir, ".host-custody-keys", `${outboxId}.key`))).toBe(false);
    expect(fs.existsSync(path.join(dataDir, ".host-custody-keys"))).toBe(false);

    // 2. Child never sees the custody key in env/argv
    const envDump = fs.readFileSync(path.join(treeDir, "env.json"), "utf8");
    expect(envDump).not.toContain(session.custodyHmacKey);

    // 3. Persisted worker.pid & launcher.json explicitly tag write_confinement="none"
    const pidRec = runtime.readWorkerPidState?.(metaDir);
    expect(pidRec?.status).toBe("ok");
    if (pidRec?.status === "ok") {
      expect(pidRec.record.write_confinement).toBe("none");
    }
    const launcherRec = runtime.readLauncherRecordState?.(metaDir);
    expect(launcherRec?.status).toBe("ok");
    if (launcherRec?.status === "ok") {
      expect(launcherRec.record.write_confinement).toBe("none");
    }

    // 4. Same-process recovery STILL authenticates via host-memory-only key!
    const liveSnap = runtime.readTrackedDescendants!(metaDir, {
      outboxId,
      requireLedger: true,
      requireDrained: true,
      writeConfinement: "none",
    });
    expect(liveSnap.corrupt).not.toBe(true);
    expect(liveSnap.drained).toBe(true);
    expect(liveSnap.keySource).toBe("memory");

    // 5. Simulate child under write_confinement="none" planting its own key on disk for an outbox NOT in host RAM
    //    and forging init + spawn(unrelated pid) + drained!
    const forgedOutbox = "o_r15_02_forged_none";
    const forgedMeta = runtime.metaDirForTask("t_forged", forgedOutbox);
    fs.mkdirSync(forgedMeta, { recursive: true });
    const childForgedKey = "ab".repeat(32);
    fs.mkdirSync(path.join(dataDir, ".host-custody-keys"), { recursive: true });
    fs.writeFileSync(path.join(dataDir, ".host-custody-keys", `${forgedOutbox}.key`), `${childForgedKey}\n`, "utf8");
    const sign = (payload: string): string =>
      createHmac("sha256", Buffer.from(childForgedKey, "hex")).update(payload).digest("hex");
    const rootPid = 55555;
    const leaderStart = "1700000000.123456";
    const unrelatedPid = process.pid;
    const unrelatedStart = "1700000001.654321";
    const forgedLedger = [
      JSON.stringify({
        kind: "init",
        root_pid: rootPid,
        leader_start: leaderStart,
        hmac: sign(`${forgedOutbox}:init:${rootPid}:${leaderStart}`),
      }),
      JSON.stringify({
        kind: "spawn",
        seq: 1,
        root_pid: rootPid,
        pid: unrelatedPid,
        pgid: unrelatedPid,
        start_time: unrelatedStart,
        hmac: sign(`${forgedOutbox}:${unrelatedPid}:${unrelatedStart}:${rootPid}`),
      }),
      JSON.stringify({
        kind: "drained",
        count: 1,
        seq: 1,
        root_pid: rootPid,
        hmac: sign(`${forgedOutbox}:drained:1:1:${rootPid}`),
      }),
    ].join("\n") + "\n";
    fs.writeFileSync(path.join(forgedMeta, "descendants.jsonl"), forgedLedger, "utf8");

    const forgedSnap = runtime.readTrackedDescendants!(forgedMeta, {
      outboxId: forgedOutbox,
      expectedRootPid: rootPid,
      requireLedger: true,
      requireDrained: true,
      writeConfinement: "none",
    });
    expect(forgedSnap.unauthenticated).toBe(true);
    expect(forgedSnap.corrupt).toBe(true);
    expect(forgedSnap.drained).not.toBe(true);
    expect(forgedSnap.entries).toEqual([]);
  }, 15_000);

  it("under write_confinement=none, stopAndConfirmGroupB NEVER signals an uncorroborated live PID from a non-host-memory ledger and fails closed (A1 C1, R45b)", async () => {
    const signaledPids: number[] = [];
    const unrelatedPid = 424242;
    const unrelatedStart = "1700000123.456789";

    const pc: ProcessControl = {
      async scanGroup() {
        return [];
      },
      async scanByOutbox() {
        // Unrelated same-UID process does NOT carry CIMEDIC_OUTBOX_ID=o_r15_02_uncorr
        return [];
      },
      async signalGroup() {},
      async signalPid(pid) {
        signaledPids.push(pid);
      },
      async isGroupEmpty() {
        return true;
      },
      async isPidAlive(pid) {
        return pid === unrelatedPid;
      },
      async readProcIdentity(pid) {
        if (pid === unrelatedPid) {
          return { pgid: unrelatedPid, startTime: unrelatedStart };
        }
        return null;
      },
      async readProcStartTime(pid) {
        return pid === unrelatedPid ? unrelatedStart : null;
      },
      async groupStats() {
        return { cpuSeconds: 0, rssMib: 0, pids: 0 };
      },
    };

    const res = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId: "o_r15_02_uncorr",
      pidRecord: {
        pgid_B: 50000,
        leader_pid: 50000,
        leader_start: "1700000100.000001",
        outbox_id: "o_r15_02_uncorr",
        custody_armed: true,
        write_confinement: "none",
      },
      hasLauncherOnly: false,
      graceMs: 0,
      directSigkill: true,
      writeConfinement: "none",
      readTrackedDescendants: () => ({
        entries: [{ pid: unrelatedPid, pgid: unrelatedPid, start_time: unrelatedStart }],
        drained: true,
        keySource: "disk",
      }),
    });

    expect(signaledPids).toEqual([]);
    expect(res.confirmedGone).toBe(false);
    expect(res.reason).toBe("unconfirmed_ownership");
  });
});
