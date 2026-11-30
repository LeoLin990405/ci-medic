// R23-03 (A1 #2 + A2 #3 / C6-TR-12, C6-TR-12b, design D-8, R22-02 durability promise):
// 1. The lifecycle I/O writer MUST NOT close the shared pinned fd on an ack timeout while the worker
//    thread may still be writing/fsyncing that process-wide descriptor. The fd is released only after the
//    worker actually acks (even late) or terminates. An accepted-but-unacked batch must still land durably.
// 2. Write failure and fsync failure MUST surface as ok:false (never a silent drop).
// 3. launcher.js MUST request fsync on exit lifecycle records AND propagate a lifecycle flush failure to
//    the host via the exited frame (lifecycleFlushIncomplete) instead of silently emitting a clean exit.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createLifecycleIoWriter,
  type LifecycleIoRow,
} from "../../../src/execution/lifecycle-io.mjs";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];
const pgidsToClean: number[] = [];

function makeTmpDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function row(trustedRoot: string, targetPath: string, payload: Record<string, unknown>, fsync = false): LifecycleIoRow {
  return { trustedRoot, targetPath, line: `${JSON.stringify(payload)}\n`, ...(fsync ? { fsync: true } : {}) };
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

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

describe("R23-03 lifecycle writer fd lifecycle and durability failure surfacing", () => {
  it("does NOT close the pinned fd on ack timeout while the worker is still writing (accepted-but-unacked batch lands durably)", async () => {
    const root = makeTmpDir("cimedic-r23-03-fd-");
    const target = path.join(root, "lifecycle", "g.jsonl");
    // Custom worker: accepts the batch, then delays 500ms BEFORE writing the shared fd, then acks.
    const slowWorker = path.join(root, "slow-worker.mjs");
    fs.writeFileSync(
      slowWorker,
      [
        'import fs from "node:fs";',
        'import { parentPort } from "node:worker_threads";',
        'parentPort.on("message", (msg) => {',
        '  if (!msg || msg.type !== "append") return;',
        "  const start = Date.now(); while (Date.now() - start < 500) { /* busy delay */ }",
        "  try {",
        "    for (const line of msg.lines) fs.writeSync(msg.fd, line);",
        "    if (msg.fsync === true) fs.fsyncSync(msg.fd);",
        '    parentPort.postMessage({ type: "ack", id: msg.id, ok: true });',
        "  } catch (err) {",
        '    parentPort.postMessage({ type: "ack", id: msg.id, ok: false, error: String(err && err.message ? err.message : err) });',
        "  }",
        "});",
        'parentPort.postMessage({ type: "ready" });',
      ].join("\n"),
      "utf8",
    );
    const writer = createLifecycleIoWriter({ workerScript: slowWorker });
    const seed = row(root, target, { kind: "notified", source: "supervisor" });
    writer.enqueue(seed);
    // First flush boots the worker and leaves it ready (deterministic for the timed flush below).
    expect(await writer.flush(5000)).toEqual({ ok: true, written: 1, fallback: false });

    const exitRow = row(root, target, { kind: "exit", source: "supervisor" }, true);
    writer.enqueue(exitRow);
    // Flush bound (150ms) is far shorter than the worker's 500ms pre-write delay -> ack timeout.
    const res = await writer.flush(150);
    expect(res.ok).toBe(false);
    expect(res.fallback).toBe(false);

    // The worker finishes its delayed write AFTER the timeout. The fd must still be open, so the row
    // lands durably instead of being lost to a premature main-thread close (EBADF / fd reuse).
    await sleep(800);
    expect(fs.readFileSync(target, "utf8")).toBe(`${seed.line}${exitRow.line}`);
  }, 15_000);

  it("surfaces an explicit write failure as ok:false (never a silent drop)", async () => {
    const root = makeTmpDir("cimedic-r23-03-writefail-");
    const target = path.join(root, "lifecycle", "g.jsonl");
    const failWorker = path.join(root, "writefail-worker.mjs");
    fs.writeFileSync(
      failWorker,
      [
        'import { parentPort } from "node:worker_threads";',
        'parentPort.on("message", (msg) => {',
        '  if (msg && msg.type === "append") parentPort.postMessage({ type: "ack", id: msg.id, ok: false, error: "write_failed" });',
        "});",
        'parentPort.postMessage({ type: "ready" });',
      ].join("\n"),
      "utf8",
    );
    const writer = createLifecycleIoWriter({ workerScript: failWorker });
    writer.enqueue(row(root, target, { kind: "exit", source: "supervisor" }, true));
    const res = await writer.flush(5000);
    expect(res.ok).toBe(false);
    expect(res.written).toBe(0);
  }, 15_000);

  it("surfaces an explicit fsync failure as ok:false (never a silent drop)", async () => {
    const root = makeTmpDir("cimedic-r23-03-fsyncfail-");
    const target = path.join(root, "lifecycle", "g.jsonl");
    const fsyncFailWorker = path.join(root, "fsyncfail-worker.mjs");
    fs.writeFileSync(
      fsyncFailWorker,
      [
        'import fs from "node:fs";',
        'import { parentPort } from "node:worker_threads";',
        'parentPort.on("message", (msg) => {',
        '  if (!msg || msg.type !== "append") return;',
        "  try { for (const line of msg.lines) fs.writeSync(msg.fd, line); } catch { /* ignore */ }",
        '  parentPort.postMessage({ type: "ack", id: msg.id, ok: false, error: "fsync_failed" });',
        "});",
        'parentPort.postMessage({ type: "ready" });',
      ].join("\n"),
      "utf8",
    );
    const writer = createLifecycleIoWriter({ workerScript: fsyncFailWorker });
    writer.enqueue(row(root, target, { kind: "exit", source: "supervisor" }, true));
    const res = await writer.flush(5000);
    expect(res.ok).toBe(false);
  }, 15_000);
});

describe("R23-03 launcher propagates lifecycle durability failure to the host", () => {
  it("normal exit surfaces lifecycleFlushIncomplete on the exited frame when the durable lifecycle flush fails", async () => {
    const root = makeTmpDir("cimedic-r23-03-launcher-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });
    const goalId = "g_r23_03_dur";

    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId,
      taskId: "t_r23_03_dur",
      outboxId: "o_r23_03_dur",
      role: "worker",
      useSeatbelt: false,
      // Force the off-thread lifecycle worker to accept the exit batch but delay its write/ack past the
      // 2500ms durable flush bound -> ack timeout -> lifecycleFlushIncomplete. Sync rows still write fine.
      testLifecycleIoDelayMs: 3000,
      command: process.execPath,
      args: ["-e", "process.exit(0);"],
      env: {},
    });
    sessionsToClean.push(session);
    pgidsToClean.push(session.launcherPid);
    await session.release().catch(() => null);
    const info = await Promise.race([
      session.wait(),
      new Promise<null>((r) => setTimeout(() => r(null), 12_000)),
    ]);
    expect(info).not.toBeNull();
    if (!info) return;
    // The process group was reaped, but the durable lifecycle flush timed out -> the host MUST be told.
    expect(info.lifecycleFlushIncomplete).toBe(true);
  }, 20_000);
});
