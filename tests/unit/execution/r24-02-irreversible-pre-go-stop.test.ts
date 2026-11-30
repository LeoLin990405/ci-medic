// R24-02 (A1 #4 + A2 #2 / C6-TR-04, C6-TR-10a[g], C6-REV-07, R45b):
// abort and output-pipe EPIPE/disconnect must share one irreversible stopping transition that closes
// the go-release pipe immediately and refuses `notified` / `go` once stopping has begun. A stop at the
// pre-go pause must produce zero exec and an empty kernel group. A second stop (either order of EPIPE
// and abort) must not cancel the watchdog / trace poll until that cleanup is confirmed empty.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];
const pgidsToClean: number[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function isGroupAliveKernel(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

function setupWorkspace(prefix: string): {
  readonly root: string;
  readonly dataDir: string;
  readonly metaDir: string;
  readonly treeDir: string;
  readonly tempDir: string;
  readonly pauseDir: string;
} {
  const root = makeTempDir(prefix);
  const dataDir = path.join(root, "data");
  const metaDir = path.join(dataDir, "workspaces", "t_r24_02", ".cimedic", "o_r24_02");
  const treeDir = path.join(dataDir, "workspaces", "t_r24_02", "tree");
  const tempDir = path.join(dataDir, "workspaces", "t_r24_02", "tmp");
  const pauseDir = path.join(root, "pause");
  fs.mkdirSync(metaDir, { recursive: true });
  fs.mkdirSync(treeDir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });
  fs.mkdirSync(pauseDir, { recursive: true });
  return { root, dataDir, metaDir, treeDir, tempDir, pauseDir };
}

async function waitUntil(pred: () => boolean, timeoutMs: number): Promise<boolean> {
  const dl = Date.now() + timeoutMs;
  while (Date.now() < dl) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return pred();
}

afterEach(async () => {
  for (const pgid of pgidsToClean.splice(0)) {
    try { process.kill(-pgid, "SIGKILL"); } catch { /* ignore */ }
    try { process.kill(pgid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const s of sessionsToClean.splice(0)) {
    try { await s.stop(0); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 400))]); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function writePreGoShim(root: string, pidFile: string, execFile: string): string {
  const shimPath = path.join(root, "pre-go-shim.mjs");
  fs.writeFileSync(
    shimPath,
    [
      'import fs from "node:fs";',
      "const STATUS_FD = 4;",
      "const w = (ch) => { try { fs.writeSync(STATUS_FD, ch); } catch { /* ignore */ } };",
      'w("R");',
      `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));`,
      'let buf = "";',
      'const gate = fs.createReadStream("", { fd: 3, encoding: "utf8", autoClose: false });',
      "let sawGo = false;",
      'gate.on("data", (c) => {',
      "  buf += c;",
      '  if (buf.indexOf("\\n") === -1) return;',
      "  sawGo = true;",
      `  fs.writeFileSync(${JSON.stringify(execFile)}, "exec\\n");`,
      "  setInterval(() => {}, 1000);",
      "});",
      'gate.on("end", () => { if (!sawGo) setInterval(() => {}, 1000); });',
      'gate.on("error", () => { if (!sawGo) setInterval(() => {}, 1000); });',
    ].join("\n"),
    "utf8",
  );
  return shimPath;
}

describe("R24-02: irreversible pre-go stop closes the go pipe and keeps the watchdog", () => {
  it("stop at the pre-go pause writes zero exec and leaves the kernel group empty", async () => {
    const ws = setupWorkspace("cimedic-r24-02-prego-");
    const pidFile = path.join(ws.root, "shim.pid");
    const execFile = path.join(ws.root, "exec.sentinel");
    const shimPath = writePreGoShim(ws.root, pidFile, execFile);
    const session = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_r24_02_prego",
      taskId: "t_r24_02",
      outboxId: `o_r24_02_prego_${process.pid}`,
      role: "worker",
      useSeatbelt: false,
      workerTimeoutMs: 20_000,
      releaseTimeoutMs: 15_000,
      l0Config: { maxConsecutivePsErrors: 1000 },
      testPauseDir: ws.pauseDir,
      testExecShimScriptPath: shimPath,
      command: process.execPath,
      args: ["-e", "setInterval(()=>{},1000);"],
      env: {},
    });
    sessionsToClean.push(session);
    const releasePromise = session.release().catch(() => null);
    const paused = await waitUntil(
      () => fs.existsSync(path.join(ws.pauseDir, "launcher.after_pid_record.reached")),
      8_000,
    );
    expect(paused).toBe(true);
    const gotPid = await waitUntil(() => fs.existsSync(pidFile), 2_000);
    expect(gotPid).toBe(true);
    const groupBPgid = Number(fs.readFileSync(pidFile, "utf8").trim());
    pgidsToClean.push(groupBPgid, session.launcherPid);
    expect(groupBPgid).toBeGreaterThan(1);
    expect(isGroupAliveKernel(groupBPgid)).toBe(true);

    await session.abort();
    // Let the launcher enter stopping, then release the pre-go pause while cleanup is still in flight.
    await new Promise((r) => setTimeout(r, 40));
    fs.writeFileSync(path.join(ws.pauseDir, "launcher.after_pid_record.release"), "go\n");
    await releasePromise;
    await Promise.race([session.waitLauncherExit(), new Promise<void>((r) => setTimeout(r, 4_000))]);

    const lifePath = path.join(ws.dataDir, "lifecycle", "g_r24_02_prego.jsonl");
    const life = fs.existsSync(lifePath) ? fs.readFileSync(lifePath, "utf8") : "";
    expect(life.includes('"kind":"notified"'), life).toBe(false);
    expect(fs.existsSync(execFile)).toBe(false);
    const gone = await waitUntil(() => !isGroupAliveKernel(groupBPgid), 2_500);
    expect(gone).toBe(true);
    expect(isGroupAliveKernel(groupBPgid)).toBe(false);
  }, 20_000);

  it.each([
    ["EPIPE-then-abort", "epipe-first"],
    ["abort-then-EPIPE", "abort-first"],
  ] as const)("%s at the pre-go pause does not resume go and still sweeps the kernel group", async (_label, order) => {
    const ws = setupWorkspace(`cimedic-r24-02-${order}-`);
    const pidFile = path.join(ws.root, "shim.pid");
    const execFile = path.join(ws.root, "exec.sentinel");
    const shimPath = writePreGoShim(ws.root, pidFile, execFile);
    const goalId = `g_r24_02_${order}`;
    const session = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId,
      taskId: "t_r24_02",
      outboxId: `o_r24_02_${order}_${process.pid}`,
      role: "worker",
      useSeatbelt: false,
      workerTimeoutMs: 20_000,
      releaseTimeoutMs: 15_000,
      l0Config: { maxConsecutivePsErrors: 1000, outputBytes: 64 * 1024 * 1024 },
      testPauseDir: ws.pauseDir,
      testExecShimScriptPath: shimPath,
      command: process.execPath,
      args: ["-e", "setInterval(()=>{},1000);"],
      env: {},
    });
    sessionsToClean.push(session);
    const releasePromise = session.release().catch(() => null);
    const paused = await waitUntil(
      () => fs.existsSync(path.join(ws.pauseDir, "launcher.after_pid_record.reached")),
      8_000,
    );
    expect(paused).toBe(true);
    const gotPid = await waitUntil(() => fs.existsSync(pidFile), 2_000);
    expect(gotPid).toBe(true);
    const groupBPgid = Number(fs.readFileSync(pidFile, "utf8").trim());
    pgidsToClean.push(groupBPgid, session.launcherPid);

    if (order === "epipe-first") {
      session.closeOutputPipes();
      await session.abort();
    } else {
      await session.abort();
      session.closeOutputPipes();
    }
    // Duplicate re-entry while the first cleanup is still unconfirmed.
    await session.abort();
    await new Promise((r) => setTimeout(r, 40));
    fs.writeFileSync(path.join(ws.pauseDir, "launcher.after_pid_record.release"), "go\n");
    await releasePromise;
    await Promise.race([session.waitLauncherExit(), new Promise<void>((r) => setTimeout(r, 4_000))]);

    const lifePath = path.join(ws.dataDir, "lifecycle", `${goalId}.jsonl`);
    const life = fs.existsSync(lifePath) ? fs.readFileSync(lifePath, "utf8") : "";
    expect(life.includes('"kind":"notified"'), life).toBe(false);
    expect(fs.existsSync(execFile)).toBe(false);
    const gone = await waitUntil(() => !isGroupAliveKernel(groupBPgid), 2_500);
    expect(gone).toBe(true);
  }, 20_000);
});
