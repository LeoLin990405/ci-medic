// R5-01 (A1 #1, #2 / A2 C1, C2 + A2 Imp-lifecycle):
// 1. Kernel ESRCH emptiness in stopAndConfirmGroupB: empty scanGroup() MUST NOT confirm group gone while isGroupEmpty() is false.
// 2. Kernel ESRCH emptiness in launcher.js confirmGroupEmpty: empty ps enumeration MUST NOT confirm groupEmptyConfirmed while kernel kill(-pgid,0) says alive.
// 3. Universal env-verified signaling in launcher.js: normal stop(graceMs), delayed SIGKILL escalation, and parent-pipe EOF NEVER blind-signal
//    unverified/foreign processes lacking CIMEDIC_OUTBOX_ID.
// 4. Independent non-blocking SIGKILL escalation: even if launcher.js's event loop is completely frozen (SIGSTOP) mid-grace after SIGTERM,
//    SIGKILL escalation still fires on time and kills verified Group B.
// 5. C6-TR-12 lifecycle signal evidence is emitted for BOTH launcher.js confirmGroupEmpty kills AND independent stopAndConfirmGroupB recovery.
import { spawnSync } from "node:child_process";
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readLifecycleFromDir } from "../../../src/execution/adapters/lifecycle/recorder.js";
import { registerSupervisorCustodyKey } from "../../../src/execution/adapters/process/custody-key-registry.js";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";
import { createFsExecutionRuntime } from "../../../src/execution/adapters/runtime/fs-runtime.js";
import { stopAndConfirmGroupB } from "../../../src/execution/application/stop-group-b.js";
import { createStopWorkerExecutor } from "../../../src/execution/application/stop-worker-executor.js";
import type { ClaimedCommand, ExecContext, TaskContext } from "../../../src/execution/ports/executor-context.js";
import type { ProcessControl, ScannedProcess } from "../../../src/execution/ports/process-control.js";
import type { Vcs } from "../../../src/execution/ports/vcs.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];
const pidsToKill: number[] = [];
const pgidsToKill: number[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function isGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

afterEach(async () => {
  for (const pid of pidsToKill.splice(0)) {
    if (!Number.isInteger(pid) || pid <= 1) continue;
    try { process.kill(pid, "SIGCONT"); } catch { /* ignore */ }
    try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const pgid of pgidsToKill.splice(0)) {
    if (!Number.isInteger(pgid) || pgid <= 1) continue;
    try { process.kill(-pgid, "SIGCONT"); } catch { /* ignore */ }
    try { process.kill(-pgid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const s of sessionsToClean.splice(0)) {
    if (Number.isInteger(s.launcherPid) && s.launcherPid > 1) {
      try { process.kill(s.launcherPid, "SIGCONT"); } catch { /* ignore */ }
    }
    try { await s.stop(0); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 300))]); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R5-01: Kernel ESRCH emptiness, universal env-verified signaling, independent SIGKILL escalation, and C6-TR-12 signal records", () => {
  it("stopAndConfirmGroupB NEVER confirms group gone when scanGroup returns [] while kernel isGroupEmpty returns false", async () => {
    let kernelEmptyB = false;
    const pcB: ProcessControl = {
      async scanGroup() {
        return [];
      },
      async scanByOutbox() {
        return [];
      },
      async readGroupStats() {
        return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 };
      },
      async isGroupEmpty() {
        return kernelEmptyB;
      },
      async signalGroup() {},
    };

    // 1. Group B enumeration returns [] while kernel says group STILL ALIVE -> MUST fail closed (confirmedGone: false)!
    const resBAlive = await stopAndConfirmGroupB({
      processControl: pcB,
      outboxId: "o_r5_01_esrch_b",
      pidRecord: {
        pgid_B: 55100,
        leader_pid: 55100,
        leader_start: "1764200000.000001",
        outbox_id: "o_r5_01_esrch_b",
      },
      hasLauncherOnly: false,
      graceMs: 100,
      directSigkill: true,
      deadlineMs: Date.now() + 250,
    });
    expect(resBAlive.confirmedGone).toBe(false);

    // 2. Group A enumeration returns [] while kernel says Group A STILL ALIVE -> MUST fail closed (confirmedGone: false)!
    const resAAlive = await stopAndConfirmGroupB({
      processControl: pcB,
      outboxId: "o_r5_01_esrch_a",
      pidRecord: null,
      launcherRecord: {
        launcher_pid: 55099,
        launcher_start: "1764200000.000001",
        pgid_A: 55099,
        outbox_id: "o_r5_01_esrch_a",
      },
      hasLauncherOnly: true,
      graceMs: 100,
      directSigkill: true,
      deadlineMs: Date.now() + 250,
    });
    expect(resAAlive.confirmedGone).toBe(false);

    // 3. Once kernel returns ESRCH (isGroupEmpty === true) AND final scanByOutbox is [], confirmation succeeds!
    kernelEmptyB = true;
    const resGone = await stopAndConfirmGroupB({
      processControl: pcB,
      outboxId: "o_r5_01_esrch_b",
      pidRecord: {
        pgid_B: 55100,
        leader_pid: 55100,
        leader_start: "1764200000.000001",
        outbox_id: "o_r5_01_esrch_b",
      },
      hasLauncherOnly: false,
      graceMs: 100,
      directSigkill: true,
      deadlineMs: Date.now() + 250,
    });
    expect(resGone.confirmedGone).toBe(true);
  });

  it("launcher.js confirmGroupEmpty NEVER reports groupEmptyConfirmed: true when ps enumeration returns empty while kernel kill(-pgid,0) still sees a live child", async () => {
    const root = makeTempDir("cimedic-r5-01-esrch-lnch-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    // Fake ps binary that always prints an empty process table (simulating enumeration miss!)
    const fakePs = path.join(root, "fake-empty-ps.sh");
    fs.writeFileSync(fakePs, "#!/bin/sh\necho '  PID  PGID COMMAND'\nexit 0\n", { mode: 0o755 });

    const bgPidFile = path.join(root, "bg.pid");
    const workerScript = path.join(root, "spawn-bg.mjs");
    fs.writeFileSync(
      workerScript,
      `
import { spawn } from "node:child_process";
import fs from "node:fs";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  stdio: "ignore",
  detached: false,
  env: { ...process.env },
});
fs.writeFileSync(${JSON.stringify(bgPidFile)}, String(child.pid), "utf8");
child.unref();
setTimeout(() => process.exit(0), 50);
`,
      "utf8",
    );

    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_r5_01_esrch",
      taskId: "t_r5_01_esrch",
      outboxId: "o_r5_01_esrch",
      role: "worker",
      command: process.execPath,
      args: [workerScript],
      psBinary: fakePs,
      useSeatbelt: false,
    });
    sessionsToClean.push(session);

    const started = await session.release();
    pgidsToKill.push(started.pgid);
    const exitInfo = await session.wait();

    const bgPid = Number(fs.readFileSync(bgPidFile, "utf8").trim());
    pidsToKill.push(bgPid);

    // Kernel still sees the background child alive -> groupEmptyConfirmed MUST be false!
    expect(isPidAlive(bgPid)).toBe(true);
    expect(isGroupAlive(started.pgid)).toBe(true);
    expect(exitInfo.groupEmptyConfirmed).toBe(false);
  }, 15000);

  it("launcher.js normal stop, delayed SIGKILL escalation, and parent-pipe EOF NEVER blind-signal an unverified process in pgidB lacking CIMEDIC_OUTBOX_ID", async () => {
    for (const trigger of ["grace_escalation", "parent_pipe_eof"] as const) {
      const root = makeTempDir(`cimedic-r5-01-env-${trigger}-`);
      const dataDir = path.join(root, "data");
      const metaDir = path.join(dataDir, "meta");
      const treeDir = path.join(root, "tree");
      const tempDir = path.join(root, "tmp");
      fs.mkdirSync(metaDir, { recursive: true });
      fs.mkdirSync(treeDir, { recursive: true });
      fs.mkdirSync(tempDir, { recursive: true });

      const foreignPidFile = path.join(root, "foreign.pid");
      const readyFile = path.join(root, "ready.txt");
      const workerScript = path.join(root, "mixed-group.mjs");
      fs.writeFileSync(
        workerScript,
        `
import { spawn } from "node:child_process";
import fs from "node:fs";
process.on("SIGTERM", () => {});
const foreign = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], {
  stdio: "ignore",
  detached: false,
  env: { PATH: process.env.PATH || "/usr/bin:/bin" }, // NO CIMEDIC_OUTBOX_ID!
});
fs.writeFileSync(${JSON.stringify(foreignPidFile)}, String(foreign.pid), "utf8");
foreign.unref();
setTimeout(() => fs.writeFileSync(${JSON.stringify(readyFile)}, "READY", "utf8"), 80);
setInterval(() => {}, 1000);
`,
        "utf8",
      );

      const session = await startLauncher({
        dataDir,
        metaDir,
        treeDir,
        tempDir,
        goalId: `g_r5_01_${trigger}`,
        taskId: `t_r5_01_${trigger}`,
        outboxId: `o_r5_01_${trigger}`,
        role: "worker",
        command: process.execPath,
        args: [workerScript],
        useSeatbelt: false,
      });
      sessionsToClean.push(session);

      const started = await session.release();
      pgidsToKill.push(started.pgid);

      const dl = Date.now() + 3000;
      while (!fs.existsSync(readyFile) && Date.now() < dl) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(fs.existsSync(readyFile)).toBe(true);
      const foreignPid = Number(fs.readFileSync(foreignPidFile, "utf8").trim());
      pidsToKill.push(foreignPid);
      expect(isPidAlive(foreignPid)).toBe(true);

      if (trigger === "grace_escalation") {
        await session.stop(150);
      } else {
        session.closeParentPipe();
      }
      await session.wait();

      // The owned leader (carrying CIMEDIC_OUTBOX_ID) MUST be killed, while the unverified foreign process
      // lacking CIMEDIC_OUTBOX_ID MUST NOT have been blind-killed!
      expect(isPidAlive(started.leaderPid)).toBe(false);
      expect(isPidAlive(foreignPid)).toBe(true);
      // R20-05 (A2 #5): the verified stop signal audit row MUST be durable even on parent-pipe EOF exit
      // (queued signal rows are flushed before the launcher exits, not dropped).
      const eofSigRows = readLifecycleFromDir(dataDir, `g_r5_01_${trigger}`, { task_id: `t_r5_01_${trigger}` })
        .filter((r) => r.kind === "signal");
      expect(eofSigRows.some((r) => r.signal === "SIGKILL")).toBe(true);
    }
  }, 15000);

  it("SIGKILL escalation fires on time independently even when launcher.js event loop is frozen by SIGSTOP right after SIGTERM", async () => {
    const root = makeTempDir("cimedic-r5-01-watchdog-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const childPidFile = path.join(root, "owned-child.pid");
    const readyFile = path.join(root, "watchdog-ready.txt");
    const workerScript = path.join(root, "term-ignore-with-child.mjs");
    fs.writeFileSync(
      workerScript,
      `
import { spawn } from "node:child_process";
import fs from "node:fs";
process.on("SIGTERM", () => {});
const sub = spawn(process.execPath, ["-e", 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], {
  stdio: "ignore",
  detached: false,
  env: { ...process.env },
});
fs.writeFileSync(${JSON.stringify(childPidFile)}, String(sub.pid), "utf8");
sub.unref();
setTimeout(() => fs.writeFileSync(${JSON.stringify(readyFile)}, "READY", "utf8"), 80);
setInterval(() => {}, 1000);
`,
      "utf8",
    );

    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_r5_01_watchdog",
      taskId: "t_r5_01_watchdog",
      outboxId: "o_r5_01_watchdog",
      role: "worker",
      command: process.execPath,
      args: [workerScript],
      useSeatbelt: false,
      testSigtermBarrier: true,
    });
    sessionsToClean.push(session);
    pidsToKill.push(session.launcherPid);

    const started = await session.release();
    pgidsToKill.push(started.pgid);

    const readyDl = Date.now() + 3000;
    while (!fs.existsSync(readyFile) && Date.now() < readyDl) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(fs.existsSync(readyFile)).toBe(true);
    const subPid = Number(fs.readFileSync(childPidFile, "utf8").trim());
    pidsToKill.push(subPid);
    expect(isPidAlive(subPid)).toBe(true);
    expect(isGroupAlive(started.pgid)).toBe(true);

    // R21-01 (A2 #5): synchronize the freeze window on a TEST-GATED launcher barrier that is written
    // immediately after SIGTERM dispatch — independent of the delayed lifecycle signal-audit flush
    // (which only lands after Group B is empty, by which time the launcher has already exited -> ESRCH).
    const t0 = Date.now();
    await session.stop(800);
    const barrierPath = path.join(metaDir, "sigterm-delivered.barrier");
    const termDl = Date.now() + 2000;
    while (!fs.existsSync(barrierPath) && Date.now() < termDl) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(fs.existsSync(barrierPath)).toBe(true);
    process.kill(session.launcherPid, "SIGSTOP");

    // While launcher.js is frozen (cannot reap its direct child, so leader becomes zombie 'Z' upon SIGKILL),
    // the grandchild subPid is reaped immediately by init (ESRCH) and leader enters zombie/dead state!
    function isLeaderDeadOrZombie(pid: number): boolean {
      if (!isPidAlive(pid)) return true;
      const ps = spawnSync("/bin/ps", ["-p", String(pid), "-o", "stat="], { encoding: "utf8", timeout: 1000 });
      if (ps.status !== 0) return true;
      const st = (ps.stdout || "").trim();
      return st.length === 0 || st.startsWith("Z");
    }

    const killDl = Date.now() + 2500;
    while ((isPidAlive(subPid) || !isLeaderDeadOrZombie(started.leaderPid)) && Date.now() < killDl) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const elapsed = Date.now() - t0;
    const subStillAlive = isPidAlive(subPid);
    const leaderTerminated = isLeaderDeadOrZombie(started.leaderPid);
    // Allow brief bounded window for independent Python watchdog to flush its SIGKILL lifecycle fsync while launcher stays SIGSTOP'd
    let rowsWhileFrozen = readLifecycleFromDir(dataDir, "g_r5_01_watchdog", { task_id: "t_r5_01_watchdog" });
    const logFlushDl = Date.now() + 500;
    while (!rowsWhileFrozen.some((r) => r.kind === "signal" && r.signal === "SIGKILL") && Date.now() < logFlushDl) {
      await new Promise((r) => setTimeout(r, 20));
      rowsWhileFrozen = readLifecycleFromDir(dataDir, "g_r5_01_watchdog", { task_id: "t_r5_01_watchdog" });
    }

    // Resume launcher so it reaps zombie & exits cleanly
    process.kill(session.launcherPid, "SIGCONT");
    await session.wait();

    expect(subStillAlive).toBe(false);
    expect(leaderTerminated).toBe(true);
    expect(elapsed).toBeLessThan(2500);
    expect(rowsWhileFrozen.some((r) => r.kind === "signal" && r.signal === "SIGKILL")).toBe(true);
    // R20-05 (A2 #5): the queued SIGTERM signal audit row MUST be durable after the launcher exits.
    const rowsAfterExit = readLifecycleFromDir(dataDir, "g_r5_01_watchdog", { task_id: "t_r5_01_watchdog" });
    expect(rowsAfterExit.some((r) => r.kind === "signal" && r.signal === "SIGTERM")).toBe(true);
  }, 15000);

  it("records C6-TR-12 lifecycle signal events on BOTH launcher.js confirmGroupEmpty AND independent stop_worker recovery (A2 Imp-lifecycle)", async () => {
    // Part A: launcher.js confirmGroupEmpty kills a lingering owned child after leader exit
    {
      const root = makeTempDir("cimedic-r5-01-lc-lnch-");
      const dataDir = path.join(root, "data");
      const metaDir = path.join(dataDir, "meta");
      const treeDir = path.join(root, "tree");
      const tempDir = path.join(root, "tmp");
      fs.mkdirSync(metaDir, { recursive: true });
      fs.mkdirSync(treeDir, { recursive: true });
      fs.mkdirSync(tempDir, { recursive: true });

      const workerScript = path.join(root, "bg-owned.mjs");
      fs.writeFileSync(
        workerScript,
        `
import { spawn } from "node:child_process";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  stdio: "ignore",
  detached: false,
  env: { ...process.env },
});
child.unref();
setTimeout(() => process.exit(0), 60);
`,
        "utf8",
      );

      const session = await startLauncher({
        dataDir,
        metaDir,
        treeDir,
        tempDir,
        goalId: "g_r5_01_lc_lnch",
        taskId: "t_r5_01_lc_lnch",
        outboxId: "o_r5_01_lc_lnch",
        role: "worker",
        command: process.execPath,
        args: [workerScript],
        useSeatbelt: false,
      });
      sessionsToClean.push(session);

      const started = await session.release();
      pgidsToKill.push(started.pgid);
      const exitInfo = await session.wait();
      expect(exitInfo.groupEmptyConfirmed).toBe(true);

      const rows = readLifecycleFromDir(dataDir, "g_r5_01_lc_lnch", { task_id: "t_r5_01_lc_lnch" });
      const sigRows = rows.filter((r) => r.kind === "signal");
      expect(sigRows.length).toBeGreaterThanOrEqual(1);
      expect(sigRows.some((r) => r.signal === "SIGKILL" && r.pgid === started.pgid)).toBe(true);
    }

    // Part B: independent recovery via stop_worker -> stopAndConfirmGroupB -> FsExecutionRuntime records signal rows!
    {
      const root = makeTempDir("cimedic-r5-01-lc-rec-");
      const dataDir = path.join(root, "data");
      const dummyVcs: Vcs = {
        async initIntegrationRepo() {},
        async listTree() { return []; },
        async exportTree() {},
        async computeTreeHash() { return "0".repeat(40); },
        async hashFileNoWrite() { return "0".repeat(40); },
        async commitSnapshot(_r, b) { return { resultCommit: b, diffText: "", files: [] }; },
        async diffNames() { return []; },
        async diffText() { return ""; },
        async countObjects() { return 0; },
      };
      const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
      const metaDir = runtime.metaDirForTask("t_r5_01_lc_rec", "o_orig_rec");
      fs.mkdirSync(metaDir, { recursive: true });
      fs.writeFileSync(
        path.join(metaDir, "worker.pid"),
        JSON.stringify({
          pgid_B: 66200,
          leader_pid: 66200,
          leader_start: "1764200000.000200",
          outbox_id: "o_orig_rec",
        }),
        "utf8",
      );
      {
        const outboxId = "o_orig_rec";
        const keyHex = "cd".repeat(32);
        registerSupervisorCustodyKey(outboxId, keyHex, dataDir, { persistToDisk: false });
        const sign = (p: string): string => createHmac("sha256", Buffer.from(keyHex, "hex")).update(p).digest("hex");
        const rows = [
          JSON.stringify({ kind: "init", root_pid: 66200, leader_start: "1764200000.000200", hmac: sign(`${outboxId}:init:66200:1764200000.000200`) }),
          JSON.stringify({ kind: "drained", count: 0, seq: 0, root_pid: 66200, hmac: sign(`${outboxId}:drained:0:0:66200`) }),
        ].join("\n") + "\n";
        fs.writeFileSync(path.join(metaDir, "descendants.jsonl"), rows, "utf8");
      }

      let alive = true;
      const pc: ProcessControl = {
        async scanGroup(pgid): Promise<ScannedProcess[]> {
          if (!alive || pgid !== 66200) return [];
          return [
            {
              pid: 66200,
              pgid: 66200,
              startTime: "1764200000.000200",
              cpuSeconds: 0,
              rssMib: 10,
              command: "node mock",
              hasEnvMarker: true,
              envReadable: true,
            },
          ];
        },
        async scanByOutbox() {
          return [];
        },
        async readGroupStats() {
          return { memberCount: alive ? 1 : 0, totalCpuSeconds: 0, totalRssMib: 10 };
        },
        async isGroupEmpty() {
          return !alive;
        },
        async signalGroup(_pgid, sig) {
          if (sig === "SIGKILL") alive = false;
        },
      };

      const stopExec = createStopWorkerExecutor({ processControl: pc, runtime });
      const taskCtx: TaskContext = {
        task_id: "t_r5_01_lc_rec",
        role: "worker",
        scope_globs: ["src/**"],
        start_command: {
          outbox_id: "o_orig_rec",
          state: "running",
          error_code: null,
          spawn_intent_at: "2026-11-28T00:00:00.000Z",
          spawn_host: "host-a",
        },
        has_worker_started: true,
        has_worker_exited: false,
      };
      const cmd: ClaimedCommand<{ reason?: "kill"; grace_ms?: number }> = {
        outbox_id: "o_stop_rec",
        goal_id: "g_r5_01_lc_rec",
        task_id: "t_r5_01_lc_rec",
        kind: "stop_worker",
        payload: { reason: "kill", grace_ms: 50 },
        attempts: 1,
        claim_token: "tok",
        claimed_at: "2026-11-28T00:00:00.000Z",
        enqueued_event_id: "e_stop",
        goal_kill_requested: false,
        goal_terminal: false,
        spawn_intent_at: null,
        spawn_host: null,
      };
      const ctx: ExecContext = {
        holder: "disp",
        host_id: "host-a",
        signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
        async assertLive() {
          return { live: true, kill_requested: false, goal_terminal: false, stop_requested: true };
        },
        async beginSpawn() { return { ok: true }; },
        async appendProgress() {},
        onWake() { return () => {}; },
        async pause() {},
        async nowMs() { return Date.now(); },
        async getGoalSnapshot() { throw new Error("unused"); },
        async getTaskContext() { return taskCtx; },
        artifacts: {
          async putArtifact() { return { sha256: "0".repeat(64), bytes: 0, duplicate: false }; },
          async getArtifact() { return new Uint8Array(0); },
        },
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        scope: { register() {} },
      };

      const res = await stopExec.execute(cmd, ctx);
      expect(res.kind).toBe("complete");

      const rows = readLifecycleFromDir(dataDir, "g_r5_01_lc_rec", { task_id: "t_r5_01_lc_rec" });
      const sigRows = rows.filter((r) => r.kind === "signal");
      expect(sigRows.map((r) => r.signal)).toContain("SIGTERM");
      expect(sigRows.map((r) => r.signal)).toContain("SIGKILL");
      expect(sigRows.every((r) => r.pgid === 66200 && r.outbox_id === "o_orig_rec")).toBe(true);
    }
  }, 15000);
});
