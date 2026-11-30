// R23-02 (A2 #1, #2 / C6-TR-04, C6-TR-09, C6-TR-10, C6-STOP-01, R45b):
// 1. From `go` emission onward Group B is potentially started. An `abort` in the go-sent / pre-`started`
//    window MUST reclaim Group B by kernel state (launcher) and the host MUST NOT classify the close as
//    `groupEmptyConfirmed: true` without reclaimed proof — a detached worker may already be running.
// 2. Async EPIPE on the launcher's own output pipes (host exited + closed pipes while the child writes)
//    is an `error` event, not a synchronous throw. It MUST route into the idempotent parent-disconnect
//    Group-B cleanup instead of killing the launcher with exit 1 before the stop watchdog runs.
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
} {
  const root = makeTempDir(prefix);
  const dataDir = path.join(root, "data");
  const metaDir = path.join(dataDir, "workspaces", "t_r23_02", ".cimedic", "o_r23_02");
  const treeDir = path.join(dataDir, "workspaces", "t_r23_02", "tree");
  const tempDir = path.join(dataDir, "workspaces", "t_r23_02", "tmp");
  fs.mkdirSync(metaDir, { recursive: true });
  fs.mkdirSync(treeDir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });
  return { root, dataDir, metaDir, treeDir, tempDir };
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

describe("R23-02: abort-after-go reclaim and output-pipe EPIPE cleanup", () => {
  it("abort in the go-sent / pre-started window reclaims Group B by kernel state and never claims groupEmptyConfirmed", async () => {
    const ws = setupWorkspace("cimedic-r23-02-abort-");
    const pgidFile = path.join(ws.root, "groupb-pgid.txt");
    // Custom exec shim: record the detached Group B leader pgid on `go`, then widen the go->started
    // window by delaying 'X'/execve so the host can abort BEFORE the `started` frame arrives.
    const shimPath = path.join(ws.root, "delay-shim.mjs");
    fs.writeFileSync(
      shimPath,
      [
        'import fs from "node:fs";',
        "const STATUS_FD = 4;",
        "const w = (ch) => { try { fs.writeSync(STATUS_FD, ch); } catch { /* ignore */ } };",
        'w("R");',
        'let buf = "";',
        'const gate = fs.createReadStream("", { fd: 3, encoding: "utf8", autoClose: true });',
        'gate.on("data", (c) => {',
        "  buf += c;",
        '  if (buf.indexOf("\\n") === -1) return;',
        "  gate.destroy();",
        `  fs.writeFileSync(${JSON.stringify(pgidFile)}, String(process.pid));`,
        "  setTimeout(() => {",
        '    w("X");',
        '    try { process.execve(process.execPath, [process.execPath, "-e", "setInterval(()=>{},1000);"], process.env); }',
        "    catch { process.exit(127); }",
        "  }, 1500);",
        "});",
        'gate.on("end", () => { w("A"); process.exit(125); });',
        'gate.on("error", () => { w("A"); process.exit(125); });',
      ].join("\n"),
      "utf8",
    );

    const session = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_r23_02_abort",
      taskId: "t_r23_02",
      outboxId: `o_r23_02_abort_${process.pid}`,
      role: "worker",
      useSeatbelt: false,
      workerTimeoutMs: 20_000,
      l0Config: { maxConsecutivePsErrors: 1000 },
      testExecShimScriptPath: shimPath,
      command: process.execPath,
      args: ["-e", "setInterval(()=>{},1000);"],
      env: {},
    });
    sessionsToClean.push(session);

    // Send `go` but do NOT await `started` (the shim delays it 1500ms).
    const releasePromise = session.release().catch(() => null);
    const gotPgid = await waitUntil(() => fs.existsSync(pgidFile), 4000);
    expect(gotPgid).toBe(true);
    const groupBPgid = Number(fs.readFileSync(pgidFile, "utf8").trim());
    pgidsToClean.push(groupBPgid, session.launcherPid);
    expect(groupBPgid).toBeGreaterThan(1);
    expect(isGroupAliveKernel(groupBPgid)).toBe(true);
    // `started` has NOT arrived yet: the host has no pgid proof.
    expect(session.pgidB()).toBeNull();

    // Abort in the go-sent / pre-started window.
    await session.abort();
    await releasePromise;
    await Promise.race([session.waitLauncherExit(), new Promise<void>((r) => setTimeout(r, 3000))]);

    // The launcher MUST have reclaimed the detached Group B by kernel state.
    const gone = await waitUntil(() => !isGroupAliveKernel(groupBPgid), 2500);
    expect(gone).toBe(true);
    expect(isGroupAliveKernel(groupBPgid)).toBe(false);
    // The host MUST NOT treat this close as a vacuous clean pre-release exit.
    const info = session.exitInfo();
    expect(info?.groupEmptyConfirmed).not.toBe(true);
  }, 20_000);

  it("host output-pipe closure (EPIPE) while the child writes routes into idempotent Group-B reclaim", async () => {
    const ws = setupWorkspace("cimedic-r23-02-epipe-");
    let receivedBytes = 0;
    const session = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_r23_02_epipe",
      taskId: "t_r23_02",
      outboxId: `o_r23_02_epipe_${process.pid}`,
      role: "worker",
      useSeatbelt: false,
      workerTimeoutMs: 20_000,
      // Raise the L0 output cap so the 4 MiB output cutoff does NOT independently kill Group B;
      // the only reclaim path under test is the output-pipe EPIPE -> parent-disconnect cleanup.
      l0Config: { maxConsecutivePsErrors: 1000, outputBytes: 64 * 1024 * 1024 },
      command: process.execPath,
      args: ["-e", 'const big="Y".repeat(65536)+"\\n"; process.stderr.on("error",()=>{}); setInterval(()=>{ try{process.stderr.write(big);}catch{} }, 10);'],
      env: {},
      onOutput: (chunk) => { receivedBytes += chunk.chunk.byteLength; },
    });
    sessionsToClean.push(session);
    const started = await session.release();
    pgidsToClean.push(session.launcherPid, started.pgid);
    expect(isGroupAliveKernel(started.pgid)).toBe(true);

    // Wait until the child is actively writing and the launcher is forwarding output frames.
    const flowing = await waitUntil(() => receivedBytes > 0, 4000);
    expect(flowing).toBe(true);

    // Simulate the host exiting and closing BOTH output pipes (read ends) while the child keeps writing.
    // The launcher's next process.stdout.write hits async EPIPE; stdin stays open so the ONLY trigger is
    // the output-pipe error (isolating the EPIPE cleanup path from the stdin-EOF path).
    session.closeOutputPipes();

    const gone = await waitUntil(() => !isGroupAliveKernel(started.pgid), 2500);
    expect(gone).toBe(true);
    expect(isGroupAliveKernel(started.pgid)).toBe(false);
  }, 20_000);
});
