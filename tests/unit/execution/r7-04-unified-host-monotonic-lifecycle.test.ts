// R7-04 (A1 #6 / C6-TR-12b / D-8 / R45⑤):
// Unify host monotonic_ms across launcher.js (CLOCK_MONOTONIC), Python SIGKILL watchdog (time.monotonic_ns),
// and Node FsExecutionRuntime recovery (process.hrtime.bigint), with deterministic monotonic + causal
// ordering on read so cross-process signal order and SIGKILL - SIGTERM deltas never go backward or drift.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  appendLifecycleEvent,
  readLifecycleFromDir,
} from "../../../src/execution/adapters/lifecycle/recorder.js";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";
import { createFsExecutionRuntime } from "../../../src/execution/adapters/runtime/fs-runtime.js";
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

describe("R7-04: Unified host monotonic clock base & deterministic ordering in lifecycle JSONL", () => {
  it("unifies host monotonic_ms across live Node launcher.js, independent Python SIGKILL watchdog, and Node FsExecutionRuntime recovery so monotonic_ms never goes backward and SIGKILL - SIGTERM delta is accurate", async () => {
    const root = makeTempDir("cimedic-r7-04-mono-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const readyFile = path.join(root, "ready.txt");
    const childPidFile = path.join(root, "child.pid");
    const workerScript = path.join(root, "worker-watchdog-mono.mjs");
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
fs.writeFileSync(${JSON.stringify(`${childPidFile}.tmp`)}, String(sub.pid), "utf8");
fs.renameSync(${JSON.stringify(`${childPidFile}.tmp`)}, ${JSON.stringify(childPidFile)});
sub.unref();
setTimeout(() => fs.writeFileSync(${JSON.stringify(readyFile)}, "OK", "utf8"), 80);
setInterval(() => {}, 1000);
`,
      "utf8",
    );
    const goalId = "g_r7_04_mono";
    const taskId = "t_r7_04_mono";
    const outboxId = "o_r7_04_mono";

    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId,
      taskId,
      outboxId,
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
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(fs.existsSync(readyFile)).toBe(true);
    const subPid = Number(fs.readFileSync(childPidFile, "utf8").trim());
    pidsToKill.push(subPid);
    expect(isPidAlive(subPid)).toBe(true);

    // R21-01 (A2 #5): freeze on the TEST-GATED launcher SIGTERM barrier (written immediately after SIGTERM
    // dispatch) instead of the delayed lifecycle signal-audit flush. The audit row only lands once Group B
    // is empty — by then the launcher has exited, so SIGSTOP raced `kill ESRCH` under heavy parallel load.
    await session.stop(1000);
    const barrierPath = path.join(metaDir, "sigterm-delivered.barrier");
    const termDl = Date.now() + 2000;
    while (!fs.existsSync(barrierPath) && Date.now() < termDl) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(fs.existsSync(barrierPath)).toBe(true);
    process.kill(session.launcherPid, "SIGSTOP");

    // Wait until grandchild subPid dies (ESRCH -> proves Python watchdog actually fired SIGKILL while launcher was frozen!)
    const killDl = Date.now() + 3500;
    while (isPidAlive(subPid) && Date.now() < killDl) {
      await new Promise((r) => setTimeout(r, 20));
    }
    expect(isPidAlive(subPid)).toBe(false);
    // Allow brief bounded window for independent watchdog to finish fsyncing its SIGKILL row while launcher remains SIGSTOP'd
    let rowsWhileFrozen = readLifecycleFromDir(dataDir, goalId, { task_id: taskId });
    const sigkillFlushDl = Date.now() + 500;
    while (!rowsWhileFrozen.some((r) => r.kind === "signal" && r.signal === "SIGKILL") && Date.now() < sigkillFlushDl) {
      await new Promise((r) => setTimeout(r, 15));
      rowsWhileFrozen = readLifecycleFromDir(dataDir, goalId, { task_id: taskId });
    }
    expect(rowsWhileFrozen.some((r) => r.kind === "signal" && r.signal === "SIGKILL")).toBe(true);

    // Resume launcher.js so it writes its exit lifecycle rows
    process.kill(session.launcherPid, "SIGCONT");
    await session.wait();

    // Also append a recovery-side signal row via FsExecutionRuntime (third independent writer/process clock!)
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
    await runtime.recordSignalLifecycle?.({
      role: "worker",
      goalId,
      taskId,
      outboxId: `${outboxId}_recover`,
      pgid: started.pgid,
      signal: "SIGKILL",
    });

    const allRows = readLifecycleFromDir(dataDir, goalId, { task_id: taskId });
    expect(allRows.length).toBeGreaterThanOrEqual(4);

    // 1. monotonic_ms MUST NEVER go backward across launcher.js -> Python watchdog -> launcher exit -> Node recovery!
    for (let i = 1; i < allRows.length; i += 1) {
      expect(allRows[i]!.monotonic_ms).toBeGreaterThanOrEqual(allRows[i - 1]!.monotonic_ms);
    }

    const notified = allRows.find((r) => r.kind === "notified" && r.outbox_id === outboxId);
    const sigterm = allRows.find((r) => r.kind === "signal" && r.signal === "SIGTERM" && r.outbox_id === outboxId);
    const sigkill = allRows.find((r) => r.kind === "signal" && r.signal === "SIGKILL" && r.outbox_id === outboxId);
    const exitRow = allRows.find((r) => r.kind === "exit" && r.outbox_id === outboxId);
    const recoverRow = allRows.find((r) => r.kind === "signal" && r.outbox_id === `${outboxId}_recover`);

    expect(notified).toBeDefined();
    expect(sigterm).toBeDefined();
    expect(sigkill).toBeDefined();
    expect(exitRow).toBeDefined();
    expect(recoverRow).toBeDefined();

    // 2. Real cross-process deltas MUST be accurate and on ONE host monotonic clock (never off by process-uptime offset!)
    const termToKillMs = sigkill!.monotonic_ms - sigterm!.monotonic_ms;
    expect(termToKillMs).toBeGreaterThanOrEqual(100);
    expect(termToKillMs).toBeLessThan(2500);

    const termToRecoverMs = recoverRow!.monotonic_ms - sigterm!.monotonic_ms;
    expect(termToRecoverMs).toBeGreaterThanOrEqual(100);
    expect(termToRecoverMs).toBeLessThan(5000);

    expect(exitRow!.monotonic_ms).toBeGreaterThanOrEqual(sigkill!.monotonic_ms);
  }, 12000);

  it("readLifecycleFromDir deterministically orders asynchronously appended rows by monotonic_ms with causal tie-breaking", () => {
    const dataDir = makeTempDir("cimedic-r7-04-sort-");
    const goalId = "g_r7_04_sort";

    // Write intentionally out-of-order rows as can occur under concurrent async appends
    appendLifecycleEvent(dataDir, {
      kind: "exit",
      role: "worker",
      goal_id: goalId,
      task_id: "t_1",
      outbox_id: "o_1",
      pgid: 9001,
      exit_code: null,
      signal: "SIGKILL",
      source: "supervisor",
      monotonic_ms: 500050,
      wall_ts: "2026-11-28T00:00:01.050Z",
    });
    appendLifecycleEvent(dataDir, {
      kind: "signal",
      role: "worker",
      goal_id: goalId,
      task_id: "t_1",
      outbox_id: "o_1",
      pgid: 9001,
      signal: "SIGKILL",
      source: "supervisor",
      monotonic_ms: 500050,
      wall_ts: "2026-11-28T00:00:01.050Z",
    });
    appendLifecycleEvent(dataDir, {
      kind: "signal",
      role: "worker",
      goal_id: goalId,
      task_id: "t_1",
      outbox_id: "o_1",
      pgid: 9001,
      signal: "SIGTERM",
      source: "supervisor",
      monotonic_ms: 500000,
      wall_ts: "2026-11-28T00:00:01.000Z",
    });
    appendLifecycleEvent(dataDir, {
      kind: "notified",
      role: "worker",
      goal_id: goalId,
      task_id: "t_1",
      outbox_id: "o_1",
      pgid: 9001,
      source: "supervisor",
      monotonic_ms: 499900,
      wall_ts: "2026-11-28T00:00:00.900Z",
    });

    const rows = readLifecycleFromDir(dataDir, goalId);
    expect(rows.map((r) => `${r.kind}:${r.signal ?? ""}`)).toEqual([
      "notified:",
      "signal:SIGTERM",
      "signal:SIGKILL",
      "exit:SIGKILL",
    ]);
  });
});
