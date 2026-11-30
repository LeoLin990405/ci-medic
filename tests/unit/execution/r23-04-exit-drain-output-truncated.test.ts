// R23-04 (A1 #3 + A2 #4 / C6-OUT-01, C6-TR-09, C6-TR-09b, C6-TR-10b, R41, C1-RED-05):
// Even under R22-fix, a below-L0 normal exit with a slow host consumer can lose buffered child output:
// the launcher may emit `exited` before the child stdout/stderr pipes fully drain, or the 2s forced exit
// truncates queued output, while `outputTruncated` stays false (misleading redactor finalization).
// Contract: independently reap the child, then bounded-drain its output pipes; ANY lost tail MUST be
// flagged (outputTruncated:true or launcherExitedAbnormally:true). Zero lost UNFLAGGED bytes.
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

function setupWorkspace(prefix: string) {
  const root = makeTempDir(prefix);
  const dataDir = path.join(root, "data");
  const metaDir = path.join(dataDir, "workspaces", "t_r23_04", ".cimedic", "o_r23_04");
  const treeDir = path.join(dataDir, "workspaces", "t_r23_04", "tree");
  const tempDir = path.join(dataDir, "workspaces", "t_r23_04", "tmp");
  fs.mkdirSync(metaDir, { recursive: true });
  fs.mkdirSync(treeDir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });
  return { root, dataDir, metaDir, treeDir, tempDir };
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

// A below-L0 payload (well under the 4 MiB output cap). The child writes every chunk respecting stdout
// backpressure and exits only after its final drain callback, so ALL bytes reach the child stdout pipe
// (no child-side truncation). The launcher must then drain the buffered pipe tail after the child `exit`
// event fires; any loss is launcher-side and must be flagged.
const PAYLOAD_SCRIPT = [
  'const chunk = "Z".repeat(8192) + "\\n";',
  "let i = 0;",
  "function pump() {",
  "  while (i < 64) {",
  "    const ok = process.stdout.write(chunk);",
  "    i += 1;",
  '    if (!ok) { process.stdout.once("drain", pump); return; }',
  "  }",
  '  process.stdout.write("", () => process.exit(0));',
  "}",
  "pump();",
].join(" ");
const TOTAL_BYTES = 64 * 8193;

describe("R23-04: below-L0 normal exit must not lose unflagged output under a slow host", () => {
  it("delivers the full payload OR flags truncation when the host stalls mid-output (no lost unflagged bytes)", async () => {
    const ws = setupWorkspace("cimedic-r23-04-mid-");
    const sab = new Int32Array(new SharedArrayBuffer(4));
    let receivedBytes = 0;
    let stalled = false;
    const session = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_r23_04_mid",
      taskId: "t_r23_04",
      outboxId: `o_r23_04_mid_${process.pid}`,
      role: "worker",
      useSeatbelt: false,
      workerTimeoutMs: 20_000,
      l0Config: { maxConsecutivePsErrors: 1000 },
      command: process.execPath,
      args: ["-e", PAYLOAD_SCRIPT],
      env: {},
      onOutput: (chunk) => {
        receivedBytes += chunk.chunk.byteLength;
        if (!stalled && receivedBytes >= 8193) {
          stalled = true;
          // Stall the host event loop mid-output, past the launcher's 2s forced-exit fallback.
          Atomics.wait(sab, 0, 0, 2600);
        }
      },
    });
    sessionsToClean.push(session);
    const started = await session.release();
    pgidsToClean.push(session.launcherPid, started.pgid);
    const info = await Promise.race([
      session.wait(),
      new Promise<null>((r) => setTimeout(() => r(null), 15_000)),
    ]);
    expect(info).not.toBeNull();
    if (!info) return;
    expect(stalled).toBe(true);
    const flagged = info.outputTruncated === true || info.launcherExitedAbnormally === true;
    // Zero lost UNFLAGGED bytes: either the whole payload arrived, or the loss is explicitly flagged.
    expect(receivedBytes === TOTAL_BYTES || flagged).toBe(true);
    // A clean confirmed exit (exited frame delivered, group empty) MUST carry the entire payload.
    if (info.groupEmptyConfirmed === true && info.launcherExitedAbnormally !== true) {
      expect(receivedBytes).toBe(TOTAL_BYTES);
    }
  }, 30_000);

  it("a clean below-L0 exit under a 1500ms host stall still delivers the full payload (drain + backpressure)", async () => {
    const ws = setupWorkspace("cimedic-r23-04-tail-");
    const sab = new Int32Array(new SharedArrayBuffer(4));
    let receivedBytes = 0;
    let stalled = false;
    const session = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_r23_04_tail",
      taskId: "t_r23_04",
      outboxId: `o_r23_04_tail_${process.pid}`,
      role: "worker",
      useSeatbelt: false,
      workerTimeoutMs: 20_000,
      l0Config: { maxConsecutivePsErrors: 1000 },
      command: process.execPath,
      args: ["-e", PAYLOAD_SCRIPT],
      env: {},
      onOutput: (chunk) => {
        receivedBytes += chunk.chunk.byteLength;
        if (!stalled && receivedBytes >= 8193) {
          stalled = true;
          // Stall under the 2s forced-exit fallback so the exited frame still delivers; the bounded
          // drain + backpressure must recover the full payload rather than drop a tail unflagged.
          Atomics.wait(sab, 0, 0, 1500);
        }
      },
    });
    sessionsToClean.push(session);
    const started = await session.release();
    pgidsToClean.push(session.launcherPid, started.pgid);
    const info = await Promise.race([
      session.wait(),
      new Promise<null>((r) => setTimeout(() => r(null), 15_000)),
    ]);
    expect(info).not.toBeNull();
    if (!info) return;
    expect(stalled).toBe(true);
    const flagged = info.outputTruncated === true || info.launcherExitedAbnormally === true;
    expect(receivedBytes === TOTAL_BYTES || flagged).toBe(true);
    if (info.groupEmptyConfirmed === true && info.launcherExitedAbnormally !== true) {
      expect(receivedBytes).toBe(TOTAL_BYTES);
    }
  }, 30_000);
});
