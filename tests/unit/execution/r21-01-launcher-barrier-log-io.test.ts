// R21-01 (A1 #1 + A2 #1, #3 / C6-TR-09, C6-TR-12, C6-STOP-01, D-3, D-8, D-10, D-11):
// 1. Production stop MUST NOT write `sigterm-delivered.barrier` via plain path-following I/O; test sync is
//    test-gated and bound to verified SIGTERM delivery + pinned meta write only.
// 2. Lifecycle log mkdir/open/fsync MUST run off the reclaim event-loop thread; EOF exit MUST durably flush
//    queued signal audit rows (or report explicit flush failure) within stop bounds.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readLifecycleFromDir } from "../../../src/execution/adapters/lifecycle/recorder.js";
import {
  startLauncher,
  type LauncherSession,
  type LauncherStartOptions,
} from "../../../src/execution/adapters/process/launcher-client.js";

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
  for (const pgid of pgidsToKill.splice(0)) {
    if (!Number.isInteger(pgid) || pgid <= 1) continue;
    try { process.kill(-pgid, "SIGCONT"); } catch { /* ignore */ }
    try { process.kill(-pgid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const pid of pidsToKill.splice(0)) {
    try { process.kill(pid, "SIGCONT"); } catch { /* ignore */ }
    try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const s of sessionsToClean.splice(0)) {
    try { process.kill(s.launcherPid, "SIGCONT"); } catch { /* ignore */ }
    try { await s.stop(0); } catch { /* ignore */ }
    try { await s.wait(); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R21-01 launcher stop barrier + lifecycle I/O offload", () => {
  it("production stop never writes sigterm-delivered.barrier and leaves an external symlink sentinel untouched (A1 #1)", async () => {
    const root = makeTempDir("cimedic-r21-01-prod-barrier-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    const externalSentinel = path.join(root, "external-sentinel.txt");
    const MARKER = "R21_01_UNTOUCHED_SENTINEL";
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });
    fs.writeFileSync(externalSentinel, `${MARKER}\n`, "utf8");
    fs.symlinkSync(externalSentinel, path.join(metaDir, "sigterm-delivered.barrier"));

    const workerScript = path.join(root, "worker.js");
    fs.writeFileSync(
      workerScript,
      `setTimeout(() => process.exit(0), 60_000);\n`,
      "utf8",
    );

    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_r21_01_prod",
      taskId: "t_r21_01_prod",
      outboxId: "o_r21_01_prod",
      role: "worker",
      command: process.execPath,
      args: [workerScript],
      useSeatbelt: false,
    });
    sessionsToClean.push(session);
    pidsToKill.push(session.launcherPid);
    const started = await session.release();
    pgidsToKill.push(started.pgid);
    expect(isGroupAlive(started.pgid)).toBe(true);

    await session.stop(200);
    await session.wait();

    expect(fs.readFileSync(externalSentinel, "utf8")).toContain(MARKER);
    expect(fs.lstatSync(path.join(metaDir, "sigterm-delivered.barrier")).isSymbolicLink()).toBe(true);
    expect(fs.existsSync(path.join(metaDir, "sigterm-delivered.barrier.real"))).toBe(false);
  }, 20_000);

  it("test-gated SIGTERM barrier appears only after verified delivery (pinned meta) when testSigtermBarrier is enabled (A2 #1)", async () => {
    const root = makeTempDir("cimedic-r21-01-test-barrier-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    const readyFile = path.join(metaDir, "child-ready");
    const childPidFile = path.join(metaDir, "child-pid.txt");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const workerScript = path.join(root, "worker.mjs");
    fs.writeFileSync(
      workerScript,
      `import fs from "node:fs";
const ready = ${JSON.stringify(readyFile)};
const pidFile = ${JSON.stringify(childPidFile)};
fs.writeFileSync(pidFile, String(process.pid) + "\\n", "utf8");
fs.writeFileSync(ready, "1\\n", "utf8");
setTimeout(() => process.exit(0), 120_000);
`,
      "utf8",
    );

    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_r21_01_test",
      taskId: "t_r21_01_test",
      outboxId: "o_r21_01_test",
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

    const barrierPath = path.join(metaDir, "sigterm-delivered.barrier");
    await session.stop(800);
    const termDl = Date.now() + 2000;
    while (!fs.existsSync(barrierPath) && Date.now() < termDl) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(fs.existsSync(barrierPath)).toBe(true);
    expect(fs.lstatSync(barrierPath).isSymbolicLink()).toBe(false);
    const barrierSt = fs.lstatSync(barrierPath);
    expect(barrierSt.isFile()).toBe(true);
    expect(barrierSt.nlink).toBe(1);

    process.kill(session.launcherPid, "SIGCONT");
    await session.wait();
  }, 20_000);

  it("parent-pipe EOF drain leaves queued SIGTERM signal audit row durable (A2 #3)", async () => {
    const root = makeTempDir("cimedic-r21-01-eof-flush-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const workerScript = path.join(root, "worker.js");
    fs.writeFileSync(workerScript, `setTimeout(() => process.exit(0), 120_000);\n`, "utf8");

    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_r21_01_eof",
      taskId: "t_r21_01_eof",
      outboxId: "o_r21_01_eof",
      role: "worker",
      command: process.execPath,
      args: [workerScript],
      useSeatbelt: false,
    });
    sessionsToClean.push(session);
    pidsToKill.push(session.launcherPid);
    const started = await session.release();
    pgidsToKill.push(started.pgid);
    expect(isGroupAlive(started.pgid)).toBe(true);

    await session.stop(400);
    await new Promise((r) => setTimeout(r, 80));
    session.closeParentPipe();
    const exitDl = Date.now() + 5000;
    while (!session.isExited() && Date.now() < exitDl) {
      await new Promise((r) => setTimeout(r, 25));
    }
    await session.waitLauncherExit();

    let rows = readLifecycleFromDir(dataDir, "g_r21_01_eof", { task_id: "t_r21_01_eof" });
    const rowDl = Date.now() + 2500;
    while (!rows.some((r) => r.kind === "signal" && r.signal === "SIGTERM") && Date.now() < rowDl) {
      await new Promise((r) => setTimeout(r, 25));
      rows = readLifecycleFromDir(dataDir, "g_r21_01_eof", { task_id: "t_r21_01_eof" });
    }
    expect(rows.some((r) => r.kind === "signal" && r.signal === "SIGTERM")).toBe(true);
  }, 20_000);

  it("slow lifecycle I/O on a worker thread does not block SIGKILL escalation past the stop budget (A1 Imp #1)", async () => {
    const root = makeTempDir("cimedic-r21-01-log-block-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    const readyFile = path.join(metaDir, "child-ready");
    const childPidFile = path.join(metaDir, "child-pid.txt");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const workerScript = path.join(root, "worker-block.mjs");
    fs.writeFileSync(
      workerScript,
      `import fs from "node:fs";
const ready = ${JSON.stringify(readyFile)};
const pidFile = ${JSON.stringify(childPidFile)};
fs.writeFileSync(pidFile, String(process.pid) + "\\n", "utf8");
fs.writeFileSync(ready, "1\\n", "utf8");
setTimeout(() => process.exit(0), 120_000);
`,
      "utf8",
    );

    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_r21_01_block",
      taskId: "t_r21_01_block",
      outboxId: "o_r21_01_block",
      role: "worker",
      command: process.execPath,
      args: [workerScript],
      useSeatbelt: false,
      testSigtermBarrier: true,
      testLifecycleIoDelayMs: 250,
    });
    sessionsToClean.push(session);
    pidsToKill.push(session.launcherPid);
    const started = await session.release();
    pgidsToKill.push(started.pgid);

    const readyDl = Date.now() + 3000;
    while (!fs.existsSync(readyFile) && Date.now() < readyDl) {
      await new Promise((r) => setTimeout(r, 15));
    }
    const subPid = Number(fs.readFileSync(childPidFile, "utf8").trim());
    pidsToKill.push(subPid);

    const t0 = Date.now();
    await session.stop(400);
    const barrierPath = path.join(metaDir, "sigterm-delivered.barrier");
    const termDl = Date.now() + 2000;
    while (!fs.existsSync(barrierPath) && Date.now() < termDl) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(fs.existsSync(barrierPath)).toBe(true);
    process.kill(session.launcherPid, "SIGSTOP");

    const killDl = Date.now() + 2500;
    while (isPidAlive(subPid) && Date.now() < killDl) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const elapsed = Date.now() - t0;
    process.kill(session.launcherPid, "SIGCONT");
    await session.wait();
    expect(isPidAlive(subPid)).toBe(false);
    expect(elapsed).toBeLessThan(3500);
  }, 25_000);
});