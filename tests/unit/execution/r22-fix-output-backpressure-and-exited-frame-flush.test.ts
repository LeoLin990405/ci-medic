// R22-fix (PM verification of e7a7f413, isolated r12-05 Subcase B failure):
// 1. launcher.js MUST respect parent-stdout backpressure when forwarding child output frames. A >4 MiB
//    child burst consumed by a slow host (per-char tail redaction under CPU load) otherwise queues
//    multi-MiB in the launcher's userspace stdout buffer; the fixed 2000ms pre-exit flush fallback then
//    fires process.exit(0) and TRUNCATES the queued `exited` frame -> host sees launcherExitedAbnormally
//    and runCommandInSandbox fails closed with retry/group_unconfirmed despite a clean L0 output kill.
// 2. launcher-client MUST NOT synthesize an abnormal exit from the `exit` event while launcher stdout
//    data (possibly including a fully flushed `exited` frame) is still unread: Node's `exit` event can
//    fire before stdio drains; only `close` guarantees every flushed frame was parsed.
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

function setupWorkspace(prefix: string): {
  readonly root: string;
  readonly dataDir: string;
  readonly metaDir: string;
  readonly treeDir: string;
  readonly tempDir: string;
} {
  const root = makeTempDir(prefix);
  const dataDir = path.join(root, "data");
  const metaDir = path.join(dataDir, "workspaces", "t_r22fix", ".cimedic", "o_r22fix");
  const treeDir = path.join(dataDir, "workspaces", "t_r22fix", "tree");
  const tempDir = path.join(dataDir, "workspaces", "t_r22fix", "tmp");
  fs.mkdirSync(metaDir, { recursive: true });
  fs.mkdirSync(treeDir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });
  return { root, dataDir, metaDir, treeDir, tempDir };
}

afterEach(async () => {
  for (const pgid of pgidsToClean.splice(0)) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // ignore
    }
    try {
      process.kill(pgid, "SIGKILL");
    } catch {
      // ignore
    }
  }
  for (const s of sessionsToClean.splice(0)) {
    try {
      await s.stop(0);
    } catch {
      // ignore
    }
    try {
      s.killLauncherHard();
    } catch {
      // ignore
    }
    try {
      await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 500))]);
    } catch {
      // ignore
    }
  }
  for (const dir of tmpDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup races
    }
  }
});

describe("R22-fix: launcher output backpressure and lossless exited-frame flush", () => {
  it("delivers the full capped output AND a clean exited frame when the host consumer stalls 3500ms on a >4 MiB stderr burst", async () => {
    const ws = setupWorkspace("cimedic-r22fix-backpressure-");
    const sab = new Int32Array(new SharedArrayBuffer(4));
    let receivedBytes = 0;
    let stalled = false;

    const session = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_r22fix_bp",
      taskId: "t_r22fix",
      outboxId: `o_r22fix_bp_${process.pid}`,
      role: "worker",
      useSeatbelt: false,
      workerTimeoutMs: 20_000,
      // This restricted macOS sandbox returns spawn EPERM for setuid /bin/ps (see D2/R1 reports), so the
      // L0 ps sampler would fail-closed kill Group B after 12 errors (~3s) BEFORE the slow host drains the
      // burst. Tolerate ps errors here so the test isolates the output-backpressure/flush contract.
      l0Config: { maxConsecutivePsErrors: 1000 },
      command: process.execPath,
      args: [
        "-e",
        [
          'const big = "X".repeat(65536) + "\\n";',
          "for (let i = 0; i < 72; i += 1) process.stderr.write(big);",
          "setInterval(() => {}, 1000);",
        ].join(" "),
      ],
      env: {},
      onOutput: (chunk) => {
        receivedBytes += chunk.chunk.byteLength;
        // Deterministic slow-consumer fault: block the host event loop ONCE on the first large frame,
        // exactly like the per-char dual-tail redactor under heavy CPU load (r12-05 Subcase B).
        if (!stalled && chunk.chunk.byteLength >= 32_768) {
          stalled = true;
          Atomics.wait(sab, 0, 0, 3500);
        }
      },
    });
    sessionsToClean.push(session);
    const started = await session.release();
    pgidsToClean.push(session.launcherPid, started.pgid);

    const exitInfo = await Promise.race([
      session.wait(),
      new Promise<null>((r) => setTimeout(() => r(null), 15_000)),
    ]);
    expect(exitInfo).not.toBeNull();
    if (!exitInfo) return;

    // The L0 output cutoff MUST still trigger and kill Group B cleanly...
    expect(exitInfo.outputTruncated).toBe(true);
    expect(exitInfo.groupEmptyConfirmed).toBe(true);
    expect(exitInfo.launcherExitedAbnormally).not.toBe(true);
    // ...and the host MUST receive the ENTIRE capped 4 MiB prefix: zero frames may be lost to a
    // process.exit(0) truncation of the launcher's queued stdout backlog.
    expect(stalled).toBe(true);
    expect(receivedBytes).toBe(4 * 1024 * 1024);
  }, 30_000);

  it("honors an exited frame flushed before launcher exit even when the host parses output frames slowly (exit-vs-close race)", async () => {
    const ws = setupWorkspace("cimedic-r22fix-exit-close-");
    const stubPath = path.join(ws.root, "flush-then-exit-launcher.js");
    fs.writeFileSync(
      stubPath,
      [
        'process.stdout.write(JSON.stringify({ type: "ready", launcher_pid: process.pid, launcher_start: "100", pgid_A: process.pid }) + "\\n");',
        "setTimeout(() => {",
        '  const payload = Buffer.from("A".repeat(45000)).toString("base64");',
        '  process.stdout.write(JSON.stringify({ type: "output", stream: "stderr", data_b64: payload }) + "\\n", () => {',
        "    setTimeout(() => {",
        '      process.stdout.write(JSON.stringify({ type: "exited", exitCode: 0, signal: null, groupEmptyConfirmed: true }) + "\\n", () => {',
        "        process.exit(0);",
        "      });",
        "    }, 50);",
        "  });",
        "}, 80);",
      ].join("\n"),
      "utf8",
    );

    const sab = new Int32Array(new SharedArrayBuffer(4));
    let stalled = false;
    const session = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_r22fix_ec",
      taskId: "t_r22fix",
      outboxId: `o_r22fix_ec_${process.pid}`,
      role: "worker",
      useSeatbelt: false,
      launcherScriptPath: stubPath,
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
      onOutput: () => {
        if (!stalled) {
          stalled = true;
          // Stay synchronously busy while the stub flushes `exited` and exits, so the host's `exit`
          // event is pending BEFORE the final stdout chunk carrying `exited` has been read/parsed.
          Atomics.wait(sab, 0, 0, 400);
        }
      },
    });
    sessionsToClean.push(session);
    pgidsToClean.push(session.launcherPid);

    const exitInfo = await Promise.race([
      session.wait(),
      new Promise<null>((r) => setTimeout(() => r(null), 10_000)),
    ]);
    expect(exitInfo).not.toBeNull();
    if (!exitInfo) return;
    expect(stalled).toBe(true);
    expect(exitInfo.exitCode).toBe(0);
    expect(exitInfo.groupEmptyConfirmed).toBe(true);
    expect(exitInfo.launcherExitedAbnormally).not.toBe(true);
  }, 20_000);
});
