// R22-02 (PM vitest gate regression introduced by R21-01 / C6-TR-09, C6-TR-10, C6-TR-10a, C6-TR-12, D-3):
// R21-01 routed every off-thread lifecycle row through lifecycle-io.worker.mjs -> pinned-fs.mjs. A worker
// thread cannot process.chdir() (ERR_WORKER_UNSUPPORTED_OPERATION) and macOS has no dirfd-relative open
// (/dev/fd/<dirfd>/<leaf> -> ENOTDIR), so EVERY worker append failed, `exit:process` / `exit:supervisor` and
// the parent-pipe EOF `SIGKILL` rows were dropped before process.exit(0), and the per-request
// `worker.on("message")` listeners let any ack resolve every pending append.
// R22-02 contract:
//   1. The main thread performs ONE kernel-pinned open per durable flush; the worker only write(2)s +
//      fsync(2)s that process-wide descriptor and acks by request id (never resolves a stranger). The main
//      thread closes the descriptor again after the ack (Node tracks opened fds per thread environment).
//   2. enqueue() performs zero I/O; flush(maxWaitMs, syncRows) is the durable barrier. It settles only after
//      the worker ack OR after a synchronous fallback when the worker never accepted the batch (never both,
//      so rows can never be duplicated), and reports failure instead of dropping rows silently.
//   3. launcher.js exits (normal exit, grace escalation, parent-pipe EOF) only after that barrier resolved.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Worker } from "node:worker_threads";
import { afterEach, describe, expect, it } from "vitest";
import { readLifecycleFromDir } from "../../../src/execution/index.js";
import {
  createLifecycleIoWriter,
  type LifecycleIoRow,
  type LifecycleIoWriter,
} from "../../../src/execution/lifecycle-io.mjs";
import {
  startLauncher,
  type LauncherSession,
  type LauncherStartOptions,
} from "../../../src/execution/adapters/process/launcher-client.js";

const WORKER_SCRIPT = path.resolve("src/execution/lifecycle-io.worker.mjs");

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];
const pidsToKill: number[] = [];
const pgidsToKill: number[] = [];

function makeTmpDir(prefix: string): string {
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

function row(trustedRoot: string, targetPath: string, payload: Record<string, unknown>, fsync = false): LifecycleIoRow {
  return {
    trustedRoot,
    targetPath,
    line: `${JSON.stringify(payload)}\n`,
    ...(fsync ? { fsync: true } : {}),
  };
}

type WorkerMessage = Record<string, unknown>;

async function waitForMessage(messages: WorkerMessage[], pick: (msg: WorkerMessage) => boolean): Promise<WorkerMessage> {
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline) {
    const found = messages.find(pick);
    if (found) return found;
    await new Promise((r) => setTimeout(r, 5));
  }
  throw new Error(`worker message not received; got: ${JSON.stringify(messages)}`);
}

function ackFor(messages: WorkerMessage[], id: number): WorkerMessage | undefined {
  return messages.find((m) => m.type === "ack" && m.id === id);
}

async function startSession(opts: Omit<LauncherStartOptions, "dataDir" | "metaDir" | "treeDir" | "tempDir" | "useSeatbelt">, prefix: string) {
  const root = makeTmpDir(prefix);
  const dataDir = path.join(root, "data");
  const metaDir = path.join(dataDir, "meta");
  const treeDir = path.join(root, "tree");
  const tempDir = path.join(root, "tmp");
  fs.mkdirSync(metaDir, { recursive: true });
  fs.mkdirSync(treeDir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });
  const session = await startLauncher({ ...opts, dataDir, metaDir, treeDir, tempDir, useSeatbelt: false });
  sessionsToClean.push(session);
  pidsToKill.push(session.launcherPid);
  const started = await session.release();
  pgidsToKill.push(started.pgid);
  return { root, dataDir, session };
}

const TERM_IGNORING_CHILD = `process.on("SIGTERM", () => {}); process.stdout.write("READY\\n"); setInterval(() => {}, 1000);`;

/** Waits deterministically for the child's SIGTERM handler registration (mirrors launcher.test.ts). */
function readyWaiter(): { readonly promise: Promise<void>; readonly onOutput: NonNullable<LauncherStartOptions["onOutput"]> } {
  let resolveReady!: () => void;
  const promise = new Promise<void>((r) => {
    resolveReady = r;
  });
  return {
    promise,
    onOutput: (chunk) => {
      if (chunk.stream === "stdout" && Buffer.from(chunk.chunk).toString("utf8").includes("READY")) resolveReady();
    },
  };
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
    try { await s.stop(0); } catch { /* ignore */ }
    try { await s.wait(); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R22-02 lifecycle I/O worker protocol (shared pinned fd, id-tagged acks)", () => {
  it("posts ready, appends every line through the main-thread pinned fd, fsyncs, and acks by request id", async () => {
    const root = makeTmpDir("cimedic-r22-02-proto-");
    const target = path.join(root, "lifecycle", "g.jsonl");
    const pinnedFs = (await import(path.resolve("src/execution/pinned-fs.mjs"))) as {
      openPinnedAppendFile: (trustedRoot: string, filePath: string, mode: number) => number;
    };
    const fd = pinnedFs.openPinnedAppendFile(root, target, 0o600);
    fs.writeSync(fd, "seed\n", undefined, "utf8");

    const worker = new Worker(WORKER_SCRIPT);
    const messages: WorkerMessage[] = [];
    worker.on("message", (msg: WorkerMessage) => messages.push(msg));
    try {
      const ready = await waitForMessage(messages, (m) => m.type === "ready");
      expect(ready).toEqual({ type: "ready" });

      worker.postMessage({ type: "append", id: 41, fd, lines: ["a\n", "b\n"], fsync: true, delayMs: 0 });
      expect(await waitForMessage(messages, (m) => m.type === "ack" && m.id === 41)).toEqual({ type: "ack", id: 41, ok: true });
      expect(fs.readFileSync(target, "utf8")).toBe("seed\na\nb\n");

      // Invalid payloads are refused explicitly and echo the request id (never a bare `ok: false`).
      worker.postMessage({ type: "append", id: 42, fd: -1, lines: ["x\n"] });
      expect(ackFor(messages, 42)).toBeUndefined();
      expect(await waitForMessage(messages, (m) => m.type === "ack" && m.id === 42)).toEqual({
        type: "ack",
        id: 42,
        ok: false,
        error: "missing append fields",
      });
      worker.postMessage({ type: "nope", id: 43 });
      expect(await waitForMessage(messages, (m) => m.type === "ack" && m.id === 43)).toMatchObject({
        type: "ack",
        id: 43,
        ok: false,
      });
      expect(fs.readFileSync(target, "utf8")).toBe("seed\na\nb\n");
    } finally {
      await worker.terminate();
    }
  }, 15_000);
});

describe("R22-02 lifecycle I/O writer (durable post-reap barrier)", () => {
  it("enqueues with zero I/O, then ONE flush writes every queued row off-thread and settles only after the ack", async () => {
    const root = makeTmpDir("cimedic-r22-02-writer-");
    const target = path.join(root, "lifecycle", "g.jsonl");
    const writer = createLifecycleIoWriter({ workerScript: WORKER_SCRIPT });
    const processRow = row(root, target, { kind: "exit", source: "process" });
    const supervisorRow = row(root, target, { kind: "exit", source: "supervisor" });

    writer.enqueue(processRow);
    writer.enqueue(supervisorRow);
    expect(writer.pending()).toBe(2);
    expect(fs.existsSync(target)).toBe(false);

    expect(await writer.flush(5000)).toEqual({ ok: true, written: 2, fallback: false });
    expect(writer.pending()).toBe(0);
    expect(fs.readFileSync(target, "utf8")).toBe(`${processRow.line}${supervisorRow.line}`);

    // The booted worker is reused; an empty flush is a no-op that never touches the worker.
    const third = row(root, target, { kind: "signal", signal: "SIGKILL" }, true);
    writer.enqueue(third);
    expect(await writer.flush(5000)).toEqual({ ok: true, written: 1, fallback: false });
    expect(await writer.flush(5000)).toEqual({ ok: true, written: 0, fallback: false });
    expect(fs.readFileSync(target, "utf8")).toBe(`${processRow.line}${supervisorRow.line}${third.line}`);
  }, 15_000);

  it("writes synchronous signal-audit rows FIRST through the same pinned open (fsynced), then the off-thread batch", async () => {
    const root = makeTmpDir("cimedic-r22-02-sync-first-");
    const target = path.join(root, "lifecycle", "g.jsonl");
    const writer = createLifecycleIoWriter({ workerScript: WORKER_SCRIPT });
    const signalRow = row(root, target, { kind: "signal", signal: "SIGTERM" }, true);
    const exitRow = row(root, target, { kind: "exit", source: "process" });
    writer.enqueue(exitRow);

    expect(await writer.flush(5000, [signalRow])).toEqual({ ok: true, written: 2, fallback: false });
    expect(fs.readFileSync(target, "utf8")).toBe(`${signalRow.line}${exitRow.line}`);
  }, 15_000);

  it("falls back to a synchronous durable write when the worker script cannot boot (rows kept, never duplicated)", async () => {
    const root = makeTmpDir("cimedic-r22-02-broken-worker-");
    const target = path.join(root, "lifecycle", "g.jsonl");
    const writer = createLifecycleIoWriter({ workerScript: path.join(root, "missing-worker.mjs") });
    const first = row(root, target, { kind: "exit", source: "process" });
    const second = row(root, target, { kind: "exit", source: "supervisor" }, true);
    writer.enqueue(first);
    writer.enqueue(second);

    expect(await writer.flush(5000)).toEqual({ ok: true, written: 2, fallback: true });
    expect(fs.readFileSync(target, "utf8")).toBe(`${first.line}${second.line}`);

    const third = row(root, target, { kind: "signal", signal: "SIGKILL" }, true);
    writer.enqueue(third);
    expect(await writer.flush(5000)).toEqual({ ok: true, written: 1, fallback: true });
    expect(fs.readFileSync(target, "utf8")).toBe(`${first.line}${second.line}${third.line}`);
  }, 15_000);

  it("falls back synchronously when the worker never signals readiness within the flush bound, and for flush(0)", async () => {
    const silentRoot = makeTmpDir("cimedic-r22-02-silent-");
    const silentScript = path.join(silentRoot, "silent-worker.mjs");
    fs.writeFileSync(silentScript, 'import { parentPort } from "node:worker_threads"; parentPort.on("message", () => {});\n', "utf8");
    const silentTarget = path.join(silentRoot, "lifecycle", "g.jsonl");
    const silentWriter = createLifecycleIoWriter({ workerScript: silentScript });
    const silentRow = row(silentRoot, silentTarget, { kind: "exit", source: "process" });
    silentWriter.enqueue(silentRow);
    expect(await silentWriter.flush(150)).toEqual({ ok: true, written: 1, fallback: true });
    expect(fs.readFileSync(silentTarget, "utf8")).toBe(`${silentRow.line}`);

    const zeroRoot = makeTmpDir("cimedic-r22-02-zero-");
    const zeroTarget = path.join(zeroRoot, "lifecycle", "g.jsonl");
    const zeroWriter = createLifecycleIoWriter({ workerScript: WORKER_SCRIPT });
    const zeroRow = row(zeroRoot, zeroTarget, { kind: "exit", source: "process" });
    zeroWriter.enqueue(zeroRow);
    expect(await zeroWriter.flush(0)).toEqual({ ok: true, written: 1, fallback: true });
    expect(fs.readFileSync(zeroTarget, "utf8")).toBe(`${zeroRow.line}`);
  }, 15_000);

  it("reports an explicit failure (never a silent drop) when the kernel-pinned open refuses a symlinked lifecycle log", async () => {
    const root = makeTmpDir("cimedic-r22-02-symlink-");
    const outside = path.join(root, "outside.jsonl");
    fs.writeFileSync(outside, "", "utf8");
    const lifecycleDir = path.join(root, "lifecycle");
    fs.mkdirSync(lifecycleDir, { recursive: true });
    const target = path.join(lifecycleDir, "g.jsonl");
    fs.symlinkSync(outside, target);
    const writer = createLifecycleIoWriter({ workerScript: WORKER_SCRIPT });
    writer.enqueue(row(root, target, { kind: "exit", source: "process" }));

    expect(await writer.flush(5000)).toEqual({ ok: false, written: 0, fallback: false });
    expect(fs.readFileSync(outside, "utf8")).toBe("");
    expect(writer.pending()).toBe(0);
  }, 15_000);

  it("keeps the worker optional: a writer that only ever flushes synchronous rows never boots a thread", async () => {
    const root = makeTmpDir("cimedic-r22-02-sync-only-");
    const target = path.join(root, "lifecycle", "g.jsonl");
    const writer: LifecycleIoWriter = createLifecycleIoWriter({ workerScript: path.join(root, "never-started.mjs") });
    const signalRow = row(root, target, { kind: "signal", signal: "SIGTERM" }, true);

    expect(await writer.flush(5000, [signalRow])).toEqual({ ok: true, written: 1, fallback: false });
    expect(fs.readFileSync(target, "utf8")).toBe(`${signalRow.line}`);
  }, 15_000);
});

describe("R22-02 launcher.js exits only after the lifecycle barrier (regression: worker append dropped every off-thread row)", () => {
  it("normal exit leaves exactly notified, exit:process, exit:supervisor durable", async () => {
    const { dataDir, session } = await startSession(
      {
        goalId: "g_r22_02_exit",
        taskId: "t_r22_02_exit",
        outboxId: "o_r22_02_exit",
        role: "worker",
        command: process.execPath,
        args: ["-e", 'process.stdout.write("hello-worker\\n");'],
      },
      "cimedic-r22-02-launcher-exit-",
    );
    const exited = await session.wait();
    expect(exited.exitCode).toBe(0);

    const rows = readLifecycleFromDir(dataDir, "g_r22_02_exit", { task_id: "t_r22_02_exit" });
    expect(rows.map((r) => `${r.kind}:${r.source}`)).toEqual(["notified:supervisor", "start:undefined", "exit:process", "exit:supervisor"]);
  }, 20_000);

  it("grace escalation leaves SIGTERM/SIGKILL audit rows plus exit:process and exit:supervisor durable", async () => {
    const ready = readyWaiter();
    const { dataDir, session } = await startSession(
      {
        goalId: "g_r22_02_grace",
        taskId: "t_r22_02_grace",
        outboxId: "o_r22_02_grace",
        role: "worker",
        command: process.execPath,
        args: ["-e", TERM_IGNORING_CHILD],
        onOutput: ready.onOutput,
      },
      "cimedic-r22-02-launcher-grace-",
    );
    await Promise.race([ready.promise, new Promise<void>((r) => setTimeout(r, 3000))]);

    await session.stop(300);
    await session.wait();

    const rows = readLifecycleFromDir(dataDir, "g_r22_02_grace", { task_id: "t_r22_02_grace" });
    const signals = rows.filter((r) => r.kind === "signal").map((r) => r.signal);
    expect(signals).toContain("SIGTERM");
    expect(signals).toContain("SIGKILL");
    expect(rows.filter((r) => r.kind === "exit").map((r) => `${r.kind}:${r.source}`)).toEqual([
      "exit:process",
      "exit:supervisor",
    ]);
    const monotonic = rows.map((r) => r.monotonic_ms);
    expect(monotonic).toEqual([...monotonic].sort((a, b) => a - b));
  }, 20_000);

  it("parent-pipe EOF leaves the supervisor SIGKILL exit row durable inside the 1s EOF budget", async () => {
    const ready = readyWaiter();
    const { dataDir, session } = await startSession(
      {
        goalId: "g_r22_02_eof",
        taskId: "t_r22_02_eof",
        outboxId: "o_r22_02_eof",
        role: "worker",
        command: process.execPath,
        args: ["-e", TERM_IGNORING_CHILD],
        onOutput: ready.onOutput,
      },
      "cimedic-r22-02-launcher-eof-",
    );
    await Promise.race([ready.promise, new Promise<void>((r) => setTimeout(r, 3000))]);

    const t0 = Date.now();
    session.closeParentPipe();
    await session.wait();
    const elapsed = Date.now() - t0;
    expect(elapsed).toBeLessThan(1000);

    const rows = readLifecycleFromDir(dataDir, "g_r22_02_eof", { task_id: "t_r22_02_eof" });
    const eofExit = rows.find((r) => r.kind === "exit" && r.source === "supervisor");
    expect(eofExit).toBeDefined();
    expect(eofExit?.signal).toBe("SIGKILL");
    expect(rows.some((r) => r.kind === "signal" && r.signal === "SIGKILL")).toBe(true);
  }, 20_000);
});
