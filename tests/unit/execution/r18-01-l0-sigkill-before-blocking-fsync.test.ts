// R18-01 (Auditor 1 #1, Auditor 2 #1 / C6-TR-10, C6-TR-10a, D-3):
// L0 breach MUST arm the independent out-of-process SIGKILL watchdog and deliver verified Group B SIGKILL
// STRICTLY BEFORE blocking disk persistence / fsync of l0-breach.json.
// Injecting a 1500ms stall into L0 breach persistence/fsync with a real runaway Group B child MUST still
// terminate Group B and confirm the process group empty in < 1000ms, while keeping post-kill l0-breach.json
// conservatively non-clean ("armed" or "breached", NEVER "none").
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";
import {
  createFsExecutionRuntime,
  createProcessControl,
  createStartWorkerExecutor,
  type ClaimedCommand,
  type ExecContext,
  type PriorTrace,
  type StartWorkerPayload,
} from "../../../src/execution/index.js";
import type { Vcs } from "../../../src/execution/ports/vcs.js";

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

async function waitForGroupEmpty(pgid: number, maxWaitMs: number): Promise<{ readonly empty: boolean; readonly elapsedMs: number }> {
  const t0 = performance.now();
  while (performance.now() - t0 < maxWaitMs) {
    if (!isGroupAliveKernel(pgid)) {
      return { empty: true, elapsedMs: performance.now() - t0 };
    }
    await new Promise<void>((r) => setTimeout(r, 15));
  }
  return { empty: !isGroupAliveKernel(pgid), elapsedMs: performance.now() - t0 };
}

function writeStallingFsyncLauncherWrapper(opts: {
  readonly wrapperPath: string;
  readonly tracePath: string;
  readonly stallMs: number;
}): void {
  const realLauncherAbs = path.resolve("src/execution/launcher.js");
  const script = `
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const TRACE_PATH = ${JSON.stringify(opts.tracePath)};
const STALL_MS = ${JSON.stringify(opts.stallMs)};
const l0Fds = new Set();
const sab = new Int32Array(new SharedArrayBuffer(4));

const origOpenSync = fs.openSync.bind(fs);
const origCloseSync = fs.closeSync.bind(fs);
const origClose = fs.close.bind(fs);
const origFsyncSync = fs.fsyncSync.bind(fs);
const origFsync = fs.fsync.bind(fs);

function appendTrace(event) {
  try {
    fs.appendFileSync(TRACE_PATH, JSON.stringify({ event, ts: Date.now() }) + "\\n", "utf8");
  } catch {
    // ignore trace fault
  }
}

function isL0BreachTarget(p) {
  const s = String(p ?? "");
  return path.basename(s) === "l0-breach.json";
}

fs.openSync = function patchedOpenSync(filePath, flags, mode) {
  const fd = mode === undefined ? origOpenSync(filePath, flags) : origOpenSync(filePath, flags, mode);
  if (isL0BreachTarget(filePath)) {
    const numFlags = typeof flags === "number" ? flags : 0;
    const isWrite =
      (typeof flags === "string" && (flags.includes("w") || flags.includes("a") || flags.includes("+"))) ||
      (numFlags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) !== 0;
    if (isWrite) {
      l0Fds.add(fd);
    }
  }
  return fd;
};

fs.closeSync = function patchedCloseSync(fd) {
  l0Fds.delete(fd);
  return origCloseSync(fd);
};

fs.close = function patchedClose(fd, cb) {
  l0Fds.delete(fd);
  return origClose(fd, cb);
};

fs.fsyncSync = function patchedFsyncSync(fd) {
  if (l0Fds.has(fd)) {
    appendTrace("fsyncSync_stall_start");
    Atomics.wait(sab, 0, 0, STALL_MS);
    appendTrace("fsyncSync_stall_end");
  }
  return origFsyncSync(fd);
};

fs.fsync = function patchedFsync(fd, cb) {
  if (l0Fds.has(fd)) {
    appendTrace("fsyncAsync_stall_start");
    const timer = setTimeout(() => {
      appendTrace("fsyncAsync_stall_end");
      origFsync(fd, cb);
    }, STALL_MS);
    if (typeof timer.unref === "function") timer.unref();
    return;
  }
  return origFsync(fd, cb);
};

await import(pathToFileURL(${JSON.stringify(realLauncherAbs)}).href);
`;
  fs.writeFileSync(opts.wrapperPath, script, "utf8");
}

const dummyVcs: Vcs = {
  async initIntegrationRepo() {},
  async listTree() { return []; },
  async exportTree() {},
  async computeTreeHash() { return "a".repeat(40); },
  async hashFileNoWrite() { return "a".repeat(40); },
  async commitSnapshot(_r, b) { return { resultCommit: b, diffText: "", files: [] }; },
  async diffNames() { return []; },
  async diffText() { return ""; },
  async countObjects() { return 0; },
};

afterEach(async () => {
  for (const pgid of pgidsToClean.splice(0)) {
    try { process.kill(-pgid, "SIGKILL"); } catch { /* ignore */ }
    try { process.kill(pgid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const s of sessionsToClean.splice(0)) {
    try { await s.stop(0); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 300))]); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R18-01: L0 breach arms independent watchdog & kills Group B in < 1000ms despite 1500ms fsync stall", () => {
  it("terminates runaway Group B and empties process group in < 1000ms when L0 breach fsync stalls for 1500ms, keeping l0-breach.json conservative (A1 #1, A2 #1)", async () => {
    const root = makeTempDir("cimedic-r18-01-stall-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r18_01_stall";
    const taskId = "t_r18_01_stall";
    const outboxId = `o_r18_01_stall_${Date.now()}_${process.pid}`;
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
    const metaDir = runtime.metaDirForTask(taskId, outboxId);
    const treeDir = path.join(dataDir, "workspaces", taskId, "tree");
    const tempDir = path.join(dataDir, "workspaces", taskId, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });
    runtime.reservePendingOutput?.(metaDir);

    const wrapperPath = path.join(root, "stalling-launcher.mjs");
    const tracePath = path.join(root, "fsync-trace.jsonl");
    writeStallingFsyncLauncherWrapper({
      wrapperPath,
      tracePath,
      stallMs: 1500,
    });

    const triggerFile = path.join(treeDir, "trigger-l0.flag");
    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId,
      taskId,
      outboxId,
      role: "worker",
      useSeatbelt: false,
      launcherScriptPath: wrapperPath,
      l0Config: { outputBytes: 256 },
      workerTimeoutMs: 10_000,
      command: process.execPath,
      args: [
        "-e",
        [
          "const fs = require('node:fs');",
          `const flag = ${JSON.stringify(triggerFile)};`,
          "const t = setInterval(() => {",
          "  if (fs.existsSync(flag)) {",
          "    clearInterval(t);",
          "    process.stdout.write('R'.repeat(4096) + '\\n');",
          "  }",
          "}, 10);",
          "setInterval(() => {}, 1000);",
        ].join(" "),
      ],
      env: {},
    });
    sessionsToClean.push(session);
    const started = await session.release();
    pgidsToClean.push(session.launcherPid, started.pgid);

    // Pre-breach slot MUST be armed
    const breachPath = path.join(metaDir, "l0-breach.json");
    const beforeState = JSON.parse(fs.readFileSync(breachPath, "utf8").trim()) as { state?: string };
    expect(beforeState.state).toBe("armed");

    // Trigger runaway output exceeding L0 limit while fsync on l0-breach.json stalls for 1500ms!
    fs.writeFileSync(triggerFile, "go", "utf8");
    const emptyResult = await waitForGroupEmpty(started.pgid, 2500);

    // C6-TR-10: Group B MUST terminate and process group MUST empty in < 1000ms (never blocked by 1500ms fsync!)
    expect(emptyResult.empty).toBe(true);
    expect(emptyResult.elapsedMs).toBeLessThan(1000);

    // Wait for launcher exit & verify the 1500ms fsync stall hook actually fired on l0-breach.json
    const exitInfo = await Promise.race([
      session.wait(),
      new Promise<null>((r) => setTimeout(() => r(null), 3000)),
    ]);
    await Promise.race([
      session.waitLauncherExit(),
      new Promise<void>((r) => setTimeout(r, 3000)),
    ]);
    expect(exitInfo?.l0Exceeded?.resource).toBe("output");
    expect(fs.existsSync(tracePath)).toBe(true);
    const traceRaw = fs.readFileSync(tracePath, "utf8");
    expect(traceRaw).toMatch(/fsync(Sync|Async)_stall_start/);

    // Post-kill state MUST remain conservatively non-clean ("armed" or "breached", NEVER "none"!)
    const afterState = JSON.parse(fs.readFileSync(breachPath, "utf8").trim()) as { state?: string };
    expect(["armed", "breached"]).toContain(afterState.state);
    expect(afterState.state).not.toBe("none");

    // Fresh recovery MUST NEVER downgrade the L0 breach to plain worker.exited{crashed}
    const exec = createStartWorkerExecutor({
      vcs: dummyVcs,
      sandbox: {
        async prepare() { throw new Error("must not prepare on recover"); },
      },
      runner: {
        async start() { throw new Error("must not respawn on recover"); },
      },
      processControl: createProcessControl(),
      runtime,
      verifyTrust: async () => ({ ok: true }),
    });
    const cmd: ClaimedCommand<StartWorkerPayload> = {
      outbox_id: outboxId,
      goal_id: goalId,
      task_id: taskId,
      kind: "start_worker",
      payload: {
        task_id: taskId,
        base_commit: "a".repeat(40),
        scope_globs: ["src/**"],
        instructions: "r18-01 recovery",
      },
      attempts: 2,
      claim_token: "tok_r18_01",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY91",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: new Date(Date.now() - 1000).toISOString(),
      spawn_host: "host-a",
    };
    const prior: PriorTrace = {
      spawn_intent_at: cmd.spawn_intent_at,
      spawn_host: "host-a",
      events_for_outbox: [{ type: "worker.started", payload: { task_id: taskId, outbox_id: outboxId } }],
    };
    const ctx: ExecContext = {
      holder: "disp-r18-01",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.now(); },
      async getGoalSnapshot() { throw new Error("unused"); },
      async getTaskContext() { return null; },
      artifacts: {
        async putArtifact(_g, _k, bytes) {
          return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false };
        },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const recRes = await exec.recover(cmd, prior, ctx);
    if (afterState.state === "breached") {
      expect(recRes.kind).toBe("complete");
      if (recRes.kind === "complete") {
        expect(recRes.drafts.map((d) => d.type)).toEqual(["guard.escalated", "worker.exited"]);
      }
    } else {
      // Conservative "armed" fallback -> MUST fail closed with retry, NEVER fabricate plain worker.exited!
      expect(recRes.kind).toBe("retry");
    }
  }, 15_000);
});
