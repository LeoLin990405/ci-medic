// R19-02 (Auditor 1 #2 + Auditor 2 #4 / C6-TR-09, C6-TR-10, C6-TR-10a, C6-TR-12, C6-STOP-01, D-3):
// Process attribution + SIGKILL delivery to verified Group B AND the escaped-descendant reap MUST happen
// STRICTLY FIRST in BOTH src/execution/launcher.js and src/execution/watchdog.mjs. Lifecycle directory
// mkdir / log open / write / fsync is flushed only AFTER every kernel signal has been delivered, so a
// 1500ms stall on the lifecycle log can never push either stop path past the 1000ms L0 ceiling.
import { spawn, spawnSync } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createFsExecutionRuntime,
  readLifecycleFromDir,
  type Vcs,
} from "../../../src/execution/index.js";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";
import { createDefaultSystemOps } from "../../../src/execution/adapters/process/process-control.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];
const pgidsToClean: number[] = [];

const STALL_MS = 1500;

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

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

async function waitForGroupEmpty(pgid: number, maxWaitMs: number): Promise<{ empty: boolean; elapsedMs: number }> {
  const t0 = performance.now();
  while (performance.now() - t0 < maxWaitMs) {
    if (!isGroupAliveKernel(pgid)) {
      return { empty: true, elapsedMs: performance.now() - t0 };
    }
    await new Promise<void>((r) => setTimeout(r, 10));
  }
  return { empty: !isGroupAliveKernel(pgid), elapsedMs: performance.now() - t0 };
}

async function waitForPidGone(pid: number, maxWaitMs: number): Promise<{ gone: boolean; elapsedMs: number }> {
  const t0 = performance.now();
  while (performance.now() - t0 < maxWaitMs) {
    if (!isPidAlive(pid)) {
      return { gone: true, elapsedMs: performance.now() - t0 };
    }
    await new Promise<void>((r) => setTimeout(r, 10));
  }
  return { gone: !isPidAlive(pid), elapsedMs: performance.now() - t0 };
}

/**
 * Wrapper that stalls the lifecycle log (identified by its exact leaf filename) for STALL_MS on either
 * `open` or `fsync`, then hands control to the real supervisor script. When `armFilePath` is given the
 * stall only applies once that marker file exists, so ONLY the stop-path lifecycle I/O is delayed (never
 * unrelated startup writes). Proves the injected fault is live through a JSONL trace file.
 */
function writeStallingWrapper(opts: {
  readonly wrapperPath: string;
  readonly tracePath: string;
  readonly targetLeaf: string;
  readonly realScriptAbs: string;
  readonly mode: "open" | "fsync";
  readonly armFilePath?: string;
}): void {
  const script = `
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const TRACE_PATH = ${JSON.stringify(opts.tracePath)};
const STALL_MS = ${JSON.stringify(STALL_MS)};
const MODE = ${JSON.stringify(opts.mode)};
const TARGET_LEAF = ${JSON.stringify(opts.targetLeaf)};
const ARM_FILE = ${JSON.stringify(opts.armFilePath ?? null)};

const stalledFds = new Set();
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

function isLifecycleLogTarget(p) {
  return path.basename(String(p ?? "")) === TARGET_LEAF;
}

function isArmed() {
  if (ARM_FILE === null) return true;
  try {
    return fs.existsSync(ARM_FILE);
  } catch {
    return false;
  }
}

function isWriteOpen(flags) {
  const numFlags = typeof flags === "number" ? flags : 0;
  return (
    (typeof flags === "string" && /[wa+]/.test(flags)) ||
    (numFlags & (fs.constants.O_WRONLY | fs.constants.O_RDWR)) !== 0
  );
}

function stallSync(event) {
  appendTrace(event + "_start");
  Atomics.wait(sab, 0, 0, STALL_MS);
  appendTrace(event + "_end");
}

fs.openSync = function patchedOpenSync(filePath, flags, mode) {
  const fd = mode === undefined ? origOpenSync(filePath, flags) : origOpenSync(filePath, flags, mode);
  if (isLifecycleLogTarget(filePath) && isWriteOpen(flags) && isArmed()) {
    stalledFds.add(fd);
    if (MODE === "open") stallSync("open");
  }
  return fd;
};

fs.closeSync = function patchedCloseSync(fd) {
  stalledFds.delete(fd);
  return origCloseSync(fd);
};

fs.close = function patchedClose(fd, cb) {
  stalledFds.delete(fd);
  return origClose(fd, cb);
};

fs.fsyncSync = function patchedFsyncSync(fd) {
  if (stalledFds.has(fd) && MODE === "fsync") stallSync("fsyncSync");
  return origFsyncSync(fd);
};

fs.fsync = function patchedFsync(fd, cb) {
  if (stalledFds.has(fd) && MODE === "fsync") {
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

await import(pathToFileURL(${JSON.stringify(opts.realScriptAbs)}).href);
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

function setupLauncherWorkspace(prefix: string): {
  readonly root: string;
  readonly dataDir: string;
  readonly metaDir: string;
  readonly treeDir: string;
  readonly tempDir: string;
} {
  const root = makeTempDir(prefix);
  const dataDir = path.join(root, "data");
  const goalId = `g_r19_02_${prefix.replace(/[^a-z0-9]+/gi, "")}`.slice(0, 40);
  const taskId = `t_r19_02_${prefix.replace(/[^a-z0-9]+/gi, "")}`.slice(0, 40);
  const metaDir = path.join(dataDir, "workspaces", taskId, ".cimedic", `o_${taskId}`);
  const treeDir = path.join(dataDir, "workspaces", taskId, "tree");
  const tempDir = path.join(dataDir, "workspaces", taskId, "tmp");
  fs.mkdirSync(metaDir, { recursive: true });
  fs.mkdirSync(treeDir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });
  return { root, dataDir, metaDir, treeDir, tempDir };
}

async function startStallingLauncherSession(
  ws: { readonly dataDir: string; readonly metaDir: string; readonly treeDir: string; readonly tempDir: string },
  mode: "open" | "fsync",
): Promise<{ readonly session: LauncherSession; readonly goalId: string; readonly tracePath: string; readonly pgid: number; readonly armFilePath: string }> {
  const goalId = `g_r19_02_${mode}`;
  const taskId = `t_r19_02_${mode}`;
  const outboxId = `o_r19_02_${mode}_${process.pid}`;
  const runtime = createFsExecutionRuntime(ws.dataDir, dummyVcs);
  const metaDir = runtime.metaDirForTask(taskId, outboxId);
  const treeDir = path.join(ws.dataDir, "workspaces", taskId, "tree");
  const tempDir = path.join(ws.dataDir, "workspaces", taskId, "tmp");
  fs.mkdirSync(metaDir, { recursive: true });
  fs.mkdirSync(treeDir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });
  runtime.reservePendingOutput?.(metaDir);

  const wrapperPath = path.join(ws.root, `stalling-launcher-${mode}.mjs`);
  const tracePath = path.join(ws.root, `stall-trace-${mode}.jsonl`);
  const armFilePath = path.join(ws.root, `stall-arm-${mode}.flag`);
  writeStallingWrapper({
    wrapperPath,
    tracePath,
    targetLeaf: `${goalId}.jsonl`,
    realScriptAbs: path.resolve("src/execution/launcher.js"),
    mode,
    armFilePath,
  });

  const session = await startLauncher({
    dataDir: ws.dataDir,
    metaDir,
    treeDir,
    tempDir,
    goalId,
    taskId,
    outboxId,
    role: "worker",
    useSeatbelt: false,
    launcherScriptPath: wrapperPath,
    l0Config: { outputBytes: 4096 },
    workerTimeoutMs: 20_000,
    command: process.execPath,
    args: [
      "-e",
      [
        "process.on('SIGTERM', () => process.exit(0));",
        "setInterval(() => {}, 1000);",
      ].join(" "),
    ],
    env: {},
  });
  sessionsToClean.push(session);
  const started = await session.release();
  pgidsToClean.push(session.launcherPid, started.pgid);
  return { session, goalId, tracePath, pgid: started.pgid, armFilePath };
}

function signSpawnRow(keyHex: string, outboxId: string, pid: number, startTime: string, rootPid: number): string {
  return createHmac("sha256", Buffer.from(keyHex, "hex")).update(`${outboxId}:${pid}:${startTime}:${rootPid}`).digest("hex");
}

function signInitRow(keyHex: string, outboxId: string, rootPid: number, leaderStart: string): string {
  return createHmac("sha256", Buffer.from(keyHex, "hex")).update(`${outboxId}:init:${rootPid}:${leaderStart}`).digest("hex");
}

async function runWatchdogStallScenario(mode: "open" | "fsync"): Promise<void> {
  const root = makeTempDir(`cimedic-r19-02-wd-${mode}-`);
  const dataDir = path.join(root, "data");
  const goalId = `g_r19_02_wd_${mode}`;
  const outboxId = `o_r19_02_wd_${mode}`;
  const metaDir = path.join(dataDir, "workspaces", "t_wd", ".cimedic", outboxId);
  const lifecycleDir = path.join(dataDir, "lifecycle");
  fs.mkdirSync(metaDir, { recursive: true });
  fs.mkdirSync(lifecycleDir, { recursive: true });
  const lifecyclePath = path.join(lifecycleDir, `${goalId}.jsonl`);
  fs.writeFileSync(lifecyclePath, "", { mode: 0o600 });

  // Escaped descendant: real detached process in its OWN process group (outside Group B).
  const grandchild = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: true,
    stdio: "ignore",
    env: {},
  });
  const grandchildPid = grandchild.pid ?? 0;
  pgidsToClean.push(grandchildPid);
  await new Promise<void>((r) => setTimeout(r, 80));
  expect(isPidAlive(grandchildPid)).toBe(true);

  // LIVE verified Group B: detached leader carrying the supervisor outbox marker, so the watchdog must
  // attribute ownership, SIGKILL the group, and THEN reap the escaped descendant.
  const groupLeader = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    detached: true,
    stdio: "ignore",
    env: { CIMEDIC_OUTBOX_ID: outboxId },
  });
  const groupPgid = groupLeader.pid ?? 0;
  pgidsToClean.push(groupPgid);
  await new Promise<void>((r) => setTimeout(r, 80));
  expect(isGroupAliveKernel(groupPgid)).toBe(true);

  const ops = createDefaultSystemOps();
  const grandchildStart = (await ops.readProcStartTime?.(grandchildPid)) ?? "";
  const groupLeaderStart = (await ops.readProcStartTime?.(groupPgid)) ?? "";
  expect(grandchildStart.length).toBeGreaterThan(0);
  expect(groupLeaderStart.length).toBeGreaterThan(0);

  const custodyHmacKey = randomBytes(32).toString("hex");
  const descendantsPath = path.join(metaDir, "descendants.jsonl");
  fs.writeFileSync(
    descendantsPath,
    [
      JSON.stringify({ kind: "init", root_pid: groupPgid, leader_start: groupLeaderStart, hmac: signInitRow(custodyHmacKey, outboxId, groupPgid, groupLeaderStart) }),
      JSON.stringify({
        kind: "spawn",
        seq: 1,
        pid: grandchildPid,
        pgid: grandchildPid,
        start_time: grandchildStart,
        root_pid: groupPgid,
        hmac: signSpawnRow(custodyHmacKey, outboxId, grandchildPid, grandchildStart, groupPgid),
      }),
    ].join("\n") + "\n",
    { mode: 0o600 },
  );

  const wrapperPath = path.join(root, `stalling-watchdog-${mode}.mjs`);
  const tracePath = path.join(root, `wd-stall-trace-${mode}.jsonl`);
  writeStallingWrapper({
    wrapperPath,
    tracePath,
    targetLeaf: `${goalId}.jsonl`,
    realScriptAbs: path.resolve("src/execution/watchdog.mjs"),
    mode,
  });

  const rowTemplate = JSON.stringify({
    kind: "signal",
    role: "worker",
    goal_id: goalId,
    task_id: "t_wd",
    outbox_id: outboxId,
    pgid: groupPgid,
    signal: "SIGKILL",
    source: "supervisor",
  });

  const t0 = performance.now();
  // Poll the escaped descendant CONCURRENTLY so the measured delay is the descendant death time,
  // independent of how long the (deliberately stalled) watchdog process takes to flush and exit.
  const deathAtPromise = (async () => {
    while (true) {
      if (!isPidAlive(grandchildPid)) return performance.now();
      await new Promise<void>((r) => setTimeout(r, 5));
    }
  })();
  const child = spawn(
    process.execPath,
    [
      wrapperPath,
      String(Date.now() / 1000 - 1),
      String(groupPgid),
      outboxId,
      groupLeaderStart,
      lifecyclePath,
      rowTemplate,
      "0",
      String(process.pid),
      "",
      "0",
      descendantsPath,
      dataDir,
    ],
    {
      stdio: ["pipe", "ignore", "pipe"],
    },
  );
  let stderrText = "";
  child.stderr?.on("data", (chunk: Uint8Array) => {
    stderrText += Buffer.from(chunk).toString("utf8");
  });
  child.stdin?.write(`${JSON.stringify({ custodyHmacKey, rootPid: groupPgid })}\n`);
  child.stdin?.end();
  const exitCode = await new Promise<number | null>((resolve) => {
    const timer = setTimeout(() => resolve(null), 8000);
    if (typeof timer.unref === "function") timer.unref();
    child.on("exit", (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  });
  expect(exitCode).toBe(0);
  const reapResult = await waitForPidGone(grandchildPid, 3000);
  // Measured from watchdog spawn start, so a pre-signal lifecycle stall shows up directly.
  const deathAt = await Promise.race([
    deathAtPromise,
    new Promise<number>((r) => {
      const timer = setTimeout(() => r(performance.now()), 3000);
      if (typeof timer.unref === "function") timer.unref();
    }),
  ]);
  const reapElapsedMs = deathAt - t0;

  // C6-TR-09/10/12: verified Group B AND the escaped descendant MUST be reaped without waiting for the
  // 1500ms lifecycle log stall.
  expect(reapResult.gone).toBe(true);
  expect(reapElapsedMs).toBeLessThan(1000);
  expect(isGroupAliveKernel(groupPgid)).toBe(false);
  expect(stderrText).toBe("");

  // The injected stall really fired on the lifecycle log.
  const traceRaw = fs.existsSync(tracePath) ? fs.readFileSync(tracePath, "utf8") : "";
  expect(traceRaw).toMatch(mode === "open" ? /open(_stall)?_start/ : /fsync(Sync|Async)(_stall)?_start/);

  // Lifecycle signal audit rows still flush cleanly AFTER signaling (group row + descendant row).
  const rows = readLifecycleFromDir(dataDir, goalId, { task_id: "t_wd" });
  expect(
    rows.some(
      (r) =>
        r.kind === "signal" &&
        r.outbox_id === outboxId &&
        r.signal === "SIGKILL" &&
        r.source === "supervisor" &&
        r.pgid === grandchildPid,
    ),
  ).toBe(true);
  expect(performance.now() - t0).toBeGreaterThan(0);
}

afterEach(async () => {
  for (const pgid of pgidsToClean.splice(0)) {
    try { process.kill(-pgid, "SIGKILL"); } catch { /* ignore */ }
    try { process.kill(pgid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const s of sessionsToClean.splice(0)) {
    try { await s.stop(0); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 500))]); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R19-02: signals and descendant reap strictly precede blocking lifecycle log I/O", () => {
  for (const mode of ["open", "fsync"] as const) {
    it(`launcher.js delivers verified Group B SIGTERM and flushes its audit row when the lifecycle log ${mode} stalls for 1500ms (A1 #2, A2 #4)`, async () => {
      const ws = setupLauncherWorkspace(`launcher-${mode}`);
      const { session, goalId, tracePath, pgid, armFilePath } = await startStallingLauncherSession(ws, mode);
      expect(isGroupAliveKernel(pgid)).toBe(true);

      // Arm the stall so ONLY the stop-path lifecycle log I/O is delayed (never startup writes).
      fs.writeFileSync(armFilePath, "go", "utf8");
      const t0 = performance.now();
      await session.stop(3000);
      const emptyResult = await waitForGroupEmpty(pgid, 2500);
      console.log("DEBUG elapsed", emptyResult.elapsedMs, "trace", fs.existsSync(tracePath) ? fs.readFileSync(tracePath, "utf8") : "(none)");
      console.log("DEBUG lifecycle", fs.existsSync(path.join(ws.dataDir, "lifecycle", `${goalId}.jsonl`)) ? fs.readFileSync(path.join(ws.dataDir, "lifecycle", `${goalId}.jsonl`), "utf8") : "(none)");

      // C6-TR-10/10a: Group B MUST be empty well under 1000ms despite the 1500ms lifecycle stall.
      expect(emptyResult.empty).toBe(true);
      expect(emptyResult.elapsedMs).toBeLessThan(1000);

      const exitInfo = await Promise.race([
        session.wait(),
        new Promise<null>((r) => setTimeout(() => r(null), 5000)),
      ]);
      await Promise.race([
        session.waitLauncherExit(),
        new Promise<void>((r) => setTimeout(r, 5000)),
      ]);
      expect(exitInfo).not.toBeNull();

      // The injected lifecycle-log stall really fired.
      const traceRaw = fs.existsSync(tracePath) ? fs.readFileSync(tracePath, "utf8") : "";
      expect(traceRaw).toMatch(mode === "open" ? /open(_stall)?_start/ : /fsync(Sync|Async)(_stall)?_start/);

      // The signal audit row still flushed cleanly after signaling.
      const rows = readLifecycleFromDir(ws.dataDir, goalId, { task_id: `t_r19_02_${mode}` });
      expect(
        rows.some((r) => r.kind === "signal" && r.signal === "SIGTERM" && r.source === "supervisor" && r.pgid === pgid),
      ).toBe(true);
      expect(performance.now() - t0).toBeGreaterThan(0);
    }, 30_000);

    it(`watchdog.mjs reaps escaped descendants and flushes audit rows when the lifecycle log ${mode} stalls for 1500ms (A1 #2, A2 #4)`, async () => {
      await runWatchdogStallScenario(mode);
    }, 30_000);
  }
});
