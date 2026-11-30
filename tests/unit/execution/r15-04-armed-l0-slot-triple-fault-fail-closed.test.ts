// R15-04 (Auditor 1 C4, Auditor 2 #5 / C6-TR-09, C6-TR-10/10b, R41):
// 1. Pre-reserve <metaDir>/l0-breach.json BEFORE `go` with `state: "armed"` (NEVER pre-write `state: "none"`),
//    and transition to `state: "none"` ONLY on confirmed clean non-L0 exit.
// 2. Under simultaneous TRIPLE persistence failure on L0 breach:
//    (a) in-place overwrite of l0-breach.json fails (chmod 0o400 EACCES),
//    (b) unlink of l0-breach.json fails (chmod 0o500 <metaDir> EACCES), AND
//    (c) secondary host marker <dataDir>/.host-l0-unpersisted fails (chmod 0o500 EACCES),
//    PLUS host crashed before saving the `exited` frame:
//    l0-breach.json remains `state: "armed"` (never `state: "none"`), emergency SIGKILL still fires,
//    and start_worker.recover() MUST fail closed with `retry` (NEVER plain `worker.exited{crashed}`)!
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
  type Vcs,
} from "../../../src/execution/index.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];
const chmodRestore: Array<{ readonly path: string; readonly mode: number }> = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const item of chmodRestore.splice(0).reverse()) {
    try { fs.chmodSync(item.path, item.mode); } catch { /* ignore */ }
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

const dummyVcs: Vcs = {
  async cloneBare() {},
  async ensureBaseCommit() {},
  async createWorktree() {},
  async removeWorktree() {},
  async computeTreeHash() { return "a".repeat(40); },
  async commitSnapshot() { return { resultCommit: "b".repeat(40), diffText: "", files: [] }; },
  async exportCommitToDir() {},
  async diffFiles() { return []; },
  async diffText() { return ""; },
};

function makeCmd(goalId: string, taskId: string, outboxId: string): ClaimedCommand<StartWorkerPayload> {
  return {
    outbox_id: outboxId,
    goal_id: goalId,
    task_id: taskId,
    kind: "start_worker",
    payload: {
      task_id: taskId,
      base_commit: "a".repeat(40),
      scope_globs: ["src/**"],
      instructions: "r15-04 triple fault test",
    },
    attempts: 2,
    claim_token: "tok_r15_04",
    claimed_at: new Date().toISOString(),
    enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY64",
    goal_kill_requested: false,
    goal_terminal: false,
  };
}

function makeCtx(): ExecContext {
  return {
    holder: "disp-r15-04",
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
    async getGoalSnapshot() { return null; },
    async getTaskContext() { return null; },
    artifacts: {
      async putArtifact(_g, _k, bytes) {
        return { sha256: "d".repeat(64), bytes: bytes.byteLength, duplicate: false };
      },
      async getArtifact() { return new Uint8Array(0); },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
}

function makePrior(taskId: string, outboxId: string): PriorTrace {
  return {
    spawn_intent_at: new Date(Date.now() - 1000).toISOString(),
    spawn_host: "host-a",
    events_for_outbox: [
      {
        type: "worker.started",
        v: 1,
        actor: "host",
        task_id: taskId,
        payload: { task_id: taskId, outbox_id: outboxId, pgid: 12345 },
      },
    ],
  };
}

describe("R15-04: Pre-reserved armed L0 slot & triple persistence failure fail-closed recovery", () => {
  it("pre-reserves l0-breach.json as state='armed' before go and transitions to state='none' ONLY after confirmed clean non-L0 exit (A1 C4, A2 #5)", async () => {
    const root = makeTempDir("cimedic-r15-04-clean-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r15_04_clean";
    const taskId = "t_r15_04_clean";
    const outboxId = "o_r15_04_clean";
    const runtime = createFsExecutionRuntime(dataDir);
    const metaDir = runtime.metaDirForTask(taskId, outboxId);
    const treeDir = path.join(dataDir, "workspaces", taskId, "tree");
    const tempDir = path.join(dataDir, "workspaces", taskId, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });
    runtime.reservePendingOutput?.(metaDir);

    const exitFlag = path.join(treeDir, "exit-now.flag");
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
      args: [
        "-e",
        [
          "const fs = require('node:fs');",
          `const flag = ${JSON.stringify(exitFlag)};`,
          "const t = setInterval(() => { if (fs.existsSync(flag)) { clearInterval(t); process.exit(0); } }, 15);",
          "setTimeout(() => process.exit(0), 5000);",
        ].join(" "),
      ],
      env: {},
    });
    sessionsToClean.push(session);
    await session.release();

    const breachPath = path.join(metaDir, "l0-breach.json");
    const midContent = JSON.parse(fs.readFileSync(breachPath, "utf8").trim()) as { state?: string; outbox_id?: string };
    expect(midContent.state).toBe("armed");
    expect(midContent.outbox_id).toBe(outboxId);
    expect(runtime.readSupervisorL0BreachState?.(metaDir, outboxId)).toEqual({ status: "armed" });

    // Allow clean non-L0 exit -> launcher transitions l0-breach.json to state:"none"!
    fs.writeFileSync(exitFlag, "go", "utf8");
    const exitInfo = await session.wait();
    await session.waitLauncherExit();
    expect(exitInfo.groupEmptyConfirmed).toBe(true);

    const postContent = JSON.parse(fs.readFileSync(breachPath, "utf8").trim()) as { state?: string; outbox_id?: string };
    expect(postContent.state).toBe("none");
    expect(runtime.readSupervisorL0BreachState?.(metaDir, outboxId)).toEqual({ status: "none" });
  }, 15_000);

  it("fails closed with retry (NEVER plain worker.exited{crashed}) under simultaneous TRIPLE L0 persistence failure (0o400 slot + 0o500 metaDir + 0o500 .host-l0-unpersisted) and missing exited frame (A1 C4, A2 #5)", async () => {
    const root = makeTempDir("cimedic-r15-04-triple-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r15_04_triple";
    const taskId = "t_r15_04_triple";
    const outboxId = "o_r15_04_triple";
    const runtime = createFsExecutionRuntime(dataDir);
    const metaDir = runtime.metaDirForTask(taskId, outboxId);
    const treeDir = path.join(dataDir, "workspaces", taskId, "tree");
    const tempDir = path.join(dataDir, "workspaces", taskId, "tmp");
    const fallbackDir = path.join(dataDir, ".host-l0-unpersisted");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });
    fs.mkdirSync(fallbackDir, { recursive: true });
    runtime.reservePendingOutput?.(metaDir);

    const triggerFile = path.join(treeDir, "go-triple-breach.flag");
    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId,
      taskId,
      outboxId,
      role: "worker",
      l0Config: { outputBytes: 256 },
      command: process.execPath,
      args: [
        "-e",
        [
          "const fs = require('node:fs');",
          `const flag = ${JSON.stringify(triggerFile)};`,
          "const t = setInterval(() => {",
          "  if (fs.existsSync(flag)) {",
          "    clearInterval(t);",
          "    process.stdout.write('Z'.repeat(4096) + '\\n');",
          "  }",
          "}, 15);",
          "setTimeout(() => process.exit(0), 5000);",
        ].join(" "),
      ],
      env: {},
    });
    sessionsToClean.push(session);
    const started = await session.release();

    const breachPath = path.join(metaDir, "l0-breach.json");
    expect(fs.existsSync(breachPath)).toBe(true);

    // Inject ALL THREE simultaneous L0 persistence failures:
    // 1. l0-breach.json chmod 0o400 -> in-place O_WRONLY overwrite fails (EACCES)
    // 2. <metaDir> chmod 0o500 -> unlinkPinnedFile(l0-breach.json) fails (EACCES)
    // 3. <dataDir>/.host-l0-unpersisted chmod 0o500 -> secondary host marker fails (EACCES)
    fs.chmodSync(breachPath, 0o400);
    chmodRestore.push({ path: breachPath, mode: 0o600 });
    fs.chmodSync(metaDir, 0o500);
    chmodRestore.push({ path: metaDir, mode: 0o700 });
    fs.chmodSync(fallbackDir, 0o500);
    chmodRestore.push({ path: fallbackDir, mode: 0o700 });

    // Trigger L0 breach without saving host exited frame!
    fs.writeFileSync(triggerFile, "breach", "utf8");
    await session.waitLauncherExit();

    // Restore permissions so recovery can read files cleanly
    fs.chmodSync(fallbackDir, 0o700);
    fs.chmodSync(metaDir, 0o700);
    fs.chmodSync(breachPath, 0o600);

    // Emergency SIGKILL MUST have still killed Group B cleanly
    const pc = createProcessControl();
    expect(await pc.isGroupEmpty(started.pgid)).toBe(true);

    // Verify all 3 persistence writes genuinely failed: secondary marker does NOT exist,
    // and l0-breach.json still contains its pre-reserved non-terminal state ("armed", NEVER "none"!)
    expect(fs.existsSync(path.join(fallbackDir, `${outboxId}.json`))).toBe(false);
    const residual = JSON.parse(fs.readFileSync(breachPath, "utf8").trim()) as { state?: string };
    expect(residual.state).toBe("armed");

    // Fresh recovery MUST fail closed with `retry` (NEVER fabricate plain worker.exited{crashed}!)
    const exec = createStartWorkerExecutor({
      vcs: dummyVcs,
      sandbox: {
        async prepareWorkspace() { throw new Error("must not prepare on recover"); },
        async disposeWorkspace() {},
      },
      workerRunner: {
        async spawn() { throw new Error("must not spawn on recover"); },
      },
      processControl: pc,
      runtime,
    });

    const res = await exec.recover(makeCmd(goalId, taskId, outboxId), makePrior(taskId, outboxId), makeCtx());
    expect(res.kind).toBe("retry");
  }, 15_000);
});
