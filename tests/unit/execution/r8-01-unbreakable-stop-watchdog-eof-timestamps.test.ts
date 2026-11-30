// R8-01 (Auditor 1 #1, #2 / Auditor 2 C1, C2, Imp #4):
// 1. MockWorkerRunner.dispose() invokes persisted-identity-verified Group A + Group B stop/reclamation
//    when launcher is frozen (SIGSTOP) after release, confirming both groups reach kernel ESRCH.
// 2. launcher.js retains/arms independent Python SIGKILL watchdog across grace expiry, direct SIGKILL,
//    and L0 escalation until kernel ESRCH (so a slow sync ownership verify never breaches the 1s budget).
// 3. Parent-pipe EOF preempts an active 5s grace watchdog and reaps Group B to kernel ESRCH <= 1000ms
//    even when inline ownership verification transiently fails.
// 4. stopAndConfirmGroupB retries transient post-grace ownership scan errors within the remaining deadline
//    until SIGKILL + kernel ESRCH (while leaving unverified foreign groups untouched), and records
//    SIGTERM / SIGKILL lifecycle timestamps at the exact moment signals are sent (not at post-reap flush).
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readLifecycleFromDir } from "../../../src/execution/adapters/lifecycle/recorder.js";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";
import { createProcessControl } from "../../../src/execution/adapters/process/process-control.js";
import { createFsExecutionRuntime } from "../../../src/execution/adapters/runtime/fs-runtime.js";
import { createMockWorkerRunner } from "../../../src/execution/adapters/worker/mock/mock-runner.js";
import { stopAndConfirmGroupB } from "../../../src/execution/application/stop-group-b.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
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

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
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

describe("R8-01: Unbreakable stop loops, watchdog retention, immediate EOF reaper, and signal-time timestamps", () => {
  it("MockWorkerRunner.dispose() reaps BOTH frozen SIGSTOP launcher (Group A) and running hang_ignore_term worker (Group B) to kernel ESRCH", async () => {
    const root = makeTempDir("cimedic-r8-01-dispose-");
    const dataDir = path.join(root, "data");
    const treeDir = path.join(dataDir, "workspaces", "t_r8_01_disp", "tree");
    fs.mkdirSync(treeDir, { recursive: true });

    let sawHeartbeat = false;
    const runner = createMockWorkerRunner({ dataDir, useSeatbelt: false });
    const started = await runner.start({
      goalId: "g_r8_01_disp",
      taskId: "t_r8_01_disp",
      outboxId: "o_r8_01_disp",
      workspaceDir: treeDir,
      mode: "hang_ignore_term",
      onOutput: (chunk) => {
        if (Buffer.from(chunk.chunk).toString("utf8").includes("heartbeat 1")) {
          sawHeartbeat = true;
        }
      },
    });
    await started.handle.release();

    const launcherPid = started.handle.launcherPid;
    const workerPgid = started.handle.pgid;
    pidsToKill.push(launcherPid);
    pgidsToKill.push(workerPgid);

    const hbDl = Date.now() + 3000;
    while (!sawHeartbeat && Date.now() < hbDl) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(sawHeartbeat).toBe(true);
    expect(isPidAlive(launcherPid)).toBe(true);
    expect(isGroupAlive(workerPgid)).toBe(true);

    // Freeze launcher BEFORE dispose() so control pipe stop() and EOF cannot be processed by Group A
    process.kill(launcherPid, "SIGSTOP");

    await started.dispose();

    // Immediately upon dispose() returning (with ZERO external kills), BOTH Group A and Group B MUST be kernel ESRCH!
    expect(isPidAlive(launcherPid)).toBe(false);
    expect(isGroupAlive(workerPgid)).toBe(false);
  }, 12000);

  it("launcher.js retains/arms independent SIGKILL watchdog across slow sync ownership verify during L0 escalation and grace expiry (ESRCH < 1000ms)", async () => {
    const root = makeTempDir("cimedic-r8-01-wd-retain-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    // Wrapper that stalls ONLY inline DARWIN_VERIFY_PGID_PY for 1.3s while allowing independent SIGKILL_WATCHDOG_PY to run immediately!
    const slowVerifyPy = path.join(root, "slow-inline-verify.sh");
    fs.writeFileSync(
      slowVerifyPy,
      `#!/bin/sh
if [ "$1" = "-c" ] && echo "$2" | grep -q 'print(json.dumps({"state": state'; then
  sleep 1.3
fi
exec /usr/bin/python3 "$@"
`,
      { mode: 0o755 },
    );

    const readyFile = path.join(root, "ready.txt");
    const workerScript = path.join(root, "l0-flood.mjs");
    fs.writeFileSync(
      workerScript,
      `
import fs from "node:fs";
fs.writeFileSync(${JSON.stringify(`${readyFile}.tmp`)}, "OK", "utf8");
fs.renameSync(${JSON.stringify(`${readyFile}.tmp`)}, ${JSON.stringify(readyFile)});
// Wait 80ms then exceed 5-line L0 output limit while staying alive forever
setTimeout(() => {
  for (let i = 0; i < 20; i += 1) {
    process.stdout.write("line-" + i + "\\n");
  }
}, 80);
setInterval(() => {}, 1000);
`,
      "utf8",
    );

    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_r8_01_l0",
      taskId: "t_r8_01_l0",
      outboxId: "o_r8_01_l0",
      role: "worker",
      command: process.execPath,
      args: [workerScript],
      l0Config: { outputLines: 5 },
      pythonBinary: slowVerifyPy,
      useSeatbelt: false,
    });
    sessionsToClean.push(session);

    const started = await session.release();
    pgidsToKill.push(started.pgid);

    const readyDl = Date.now() + 3000;
    while (!fs.existsSync(readyFile) && Date.now() < readyDl) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(fs.existsSync(readyFile)).toBe(true);

    // Measure time from L0 trigger window (ready + 80ms) to kernel ESRCH of Group B.
    // If forceStopGroupBWithRetry cancelled/omitted the independent watchdog before sync verify (1.3s),
    // Group B stays alive past 1000ms!
    const t0 = Date.now() + 80;
    const esrchDl = Date.now() + 2500;
    while (isGroupAlive(started.pgid) && Date.now() < esrchDl) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const elapsedFromTrigger = Math.max(0, Date.now() - t0);
    expect(isGroupAlive(started.pgid)).toBe(false);
    expect(elapsedFromTrigger).toBeLessThan(1000);
  }, 12000);

  it("parent-pipe EOF preempts an active 5000ms grace watchdog and reaps Group B to kernel ESRCH <= 1000ms despite transient inline verification failure", async () => {
    const root = makeTempDir("cimedic-r8-01-eof-preempt-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    // Fail inline DARWIN_VERIFY_PGID_PY after the initial SIGTERM verification so inline confirmGroupEmpty
    // hits transient "unconfirmed", forcing the preempted independent EOF watchdog to kill Group B <= 1000ms!
    const countFile = path.join(root, "verify-count.txt");
    const flakyPy = path.join(root, "flaky-eof-preempt.sh");
    fs.writeFileSync(
      flakyPy,
      `#!/bin/sh
if [ "$1" = "-c" ] && echo "$2" | grep -q 'print(json.dumps({"state": state'; then
  n=0
  if [ -f "${countFile}" ]; then
    n=$(cat "${countFile}")
  fi
  n=$((n + 1))
  echo "$n" > "${countFile}"
  if [ "$n" -ge 2 ]; then
    echo '{"state":"unconfirmed","verifiedPids":[]}'
    exit 0
  fi
fi
exec /usr/bin/python3 "$@"
`,
      { mode: 0o755 },
    );

    const readyFile = path.join(root, "ready.txt");
    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_r8_01_eof",
      taskId: "t_r8_01_eof",
      outboxId: "o_r8_01_eof",
      role: "worker",
      command: process.execPath,
      args: [
        "-e",
        `const fs = require("node:fs"); process.on("SIGTERM", () => {}); fs.writeFileSync(${JSON.stringify(`${readyFile}.tmp`)}, "OK"); fs.renameSync(${JSON.stringify(`${readyFile}.tmp`)}, ${JSON.stringify(readyFile)}); setInterval(() => {}, 1000);`,
      ],
      pythonBinary: flakyPy,
      useSeatbelt: false,
    });
    sessionsToClean.push(session);

    const started = await session.release();
    pgidsToKill.push(started.pgid);

    const readyDl = Date.now() + 3000;
    while (!fs.existsSync(readyFile) && Date.now() < readyDl) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(fs.existsSync(readyFile)).toBe(true);
    expect(isGroupAlive(started.pgid)).toBe(true);

    // Arm a long 5000ms grace stop first (arms a 5s watchdog), then immediately simulate parent crash (EOF)!
    await session.stop(5000);
    await new Promise((r) => setTimeout(r, 100));

    const eofAt = Date.now();
    session.closeParentPipe();

    const esrchDl = eofAt + 2000;
    while (isGroupAlive(started.pgid) && Date.now() < esrchDl) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const eofToEsrchMs = Date.now() - eofAt;

    expect(isGroupAlive(started.pgid)).toBe(false);
    expect(eofToEsrchMs).toBeLessThanOrEqual(1000);
  }, 12000);

  it("stopAndConfirmGroupB retries transient post-grace scan failure within deadline to SIGKILL + ESRCH, leaves unverified foreign group untouched, and stamps SIGTERM/SIGKILL at send time", async () => {
    const root = makeTempDir("cimedic-r8-01-stopgroup-");
    const dataDir = path.join(root, "data");
    fs.mkdirSync(dataDir, { recursive: true });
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
    const realPc = createProcessControl();

    // Part A: Spawn a REAL detached SIGTERM-ignoring Group B with CIMEDIC_OUTBOX_ID
    const outboxId = "o_r8_01_retry_b";
    const readyFile = path.join(root, "groupb-ready.txt");
    const child = spawn(
      process.execPath,
      [
        "-e",
        `const fs = require("node:fs"); process.on("SIGTERM", () => {}); fs.writeFileSync(${JSON.stringify(`${readyFile}.tmp`)}, "OK"); fs.renameSync(${JSON.stringify(`${readyFile}.tmp`)}, ${JSON.stringify(readyFile)}); setInterval(() => {}, 1000);`,
      ],
      {
        detached: true,
        stdio: "ignore",
        env: { ...process.env, CIMEDIC_OUTBOX_ID: outboxId },
      },
    );
    const pgidB = child.pid!;
    pgidsToKill.push(pgidB);
    child.unref();

    const readyDl = Date.now() + 3000;
    while (!fs.existsSync(readyFile) && Date.now() < readyDl) {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(fs.existsSync(readyFile)).toBe(true);

    // Read real sub-second startTime of pgidB from realPc
    const initialMembers = await realPc.scanGroup(pgidB, outboxId);
    const leaderMember = initialMembers.find((m) => m.pid === pgidB);
    expect(leaderMember).toBeDefined();

    // Wrap realPc so the VERY FIRST post-grace scanGroup (after SIGTERM was sent) throws a transient error!
    let sawTermSignal = false;
    let injectedPostGraceFailure = false;
    const flakyPc: ProcessControl = {
      async scanGroup(pgid, ob, opts) {
        if (pgid === pgidB && sawTermSignal && !injectedPostGraceFailure) {
          injectedPostGraceFailure = true;
          throw new Error("transient ps timeout after grace");
        }
        return realPc.scanGroup(pgid, ob, opts);
      },
      scanByOutbox: (ob, opts) => realPc.scanByOutbox(ob, opts),
      readGroupStats: (pgid) => realPc.readGroupStats(pgid),
      isGroupEmpty: (pgid) => realPc.isGroupEmpty(pgid),
      async signalGroup(pgid, sig) {
        if (pgid === pgidB && sig === "SIGTERM") {
          sawTermSignal = true;
        }
        return realPc.signalGroup(pgid, sig);
      },
    };

    const res = await stopAndConfirmGroupB({
      processControl: flakyPc,
      outboxId,
      pidRecord: {
        pgid_B: pgidB,
        leader_pid: pgidB,
        leader_start: leaderMember!.startTime,
        outbox_id: outboxId,
      },
      hasLauncherOnly: false,
      graceMs: 250,
      deadlineMs: Date.now() + 2500,
      onSignalSent: (signal, pgid, meta) =>
        runtime.recordSignalLifecycle?.({
          role: "worker",
          goalId: "g_r8_01_ts",
          taskId: "t_r8_01_ts",
          outboxId,
          pgid,
          signal,
          ...(meta ? { monotonicMs: meta.monotonicMs, wallTs: meta.wallTs } : {}),
        }),
    });

    expect(injectedPostGraceFailure).toBe(true);
    expect(res.confirmedGone).toBe(true);
    expect(isGroupAlive(pgidB)).toBe(false);

    // Signal-time timestamps MUST reflect the real ~250ms grace gap between SIGTERM and SIGKILL,
    // NOT identical post-reap flush timestamps (~0-5ms apart)!
    const rows = readLifecycleFromDir(dataDir, "g_r8_01_ts", { task_id: "t_r8_01_ts" });
    const sigterm = rows.find((r) => r.kind === "signal" && r.signal === "SIGTERM");
    const sigkill = rows.find((r) => r.kind === "signal" && r.signal === "SIGKILL");
    expect(sigterm).toBeDefined();
    expect(sigkill).toBeDefined();
    expect(sigkill!.monotonic_ms - sigterm!.monotonic_ms).toBeGreaterThanOrEqual(150);

    // Part B: Unverified foreign process group (NO CIMEDIC_OUTBOX_ID) MUST receive 0 signals and stay alive!
    const foreign = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
      env: { PATH: process.env.PATH || "/usr/bin:/bin" },
    });
    const foreignPgid = foreign.pid!;
    pgidsToKill.push(foreignPgid);
    foreign.unref();
    await new Promise((r) => setTimeout(r, 80));
    expect(isGroupAlive(foreignPgid)).toBe(true);

    let foreignSignals = 0;
    const foreignPc: ProcessControl = {
      ...realPc,
      async signalGroup(pgid, sig) {
        if (pgid === foreignPgid) foreignSignals += 1;
        return realPc.signalGroup(pgid, sig);
      },
    };
    const foreignRes = await stopAndConfirmGroupB({
      processControl: foreignPc,
      outboxId: "o_r8_01_foreign",
      pidRecord: {
        pgid_B: foreignPgid,
        leader_pid: foreignPgid,
        leader_start: "1764200000.000001",
        outbox_id: "o_r8_01_foreign",
      },
      hasLauncherOnly: false,
      graceMs: 100,
      deadlineMs: Date.now() + 800,
    });
    expect(foreignRes.confirmedGone).toBe(false);
    expect(foreignSignals).toBe(0);
    expect(isGroupAlive(foreignPgid)).toBe(true);
  }, 15000);
});
