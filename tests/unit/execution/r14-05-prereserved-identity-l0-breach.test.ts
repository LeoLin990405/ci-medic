// R14-05 (Auditor 1 C5, Auditor 2 #6 / C6-TR-09b, C6-TR-10/10b, D-3, R41):
// 1. l0-breach.json MUST be pre-reserved BEFORE releasing `go` (bound to outbox_id + task_id with state:"none",
//    recorded via worker.pid l0_breach_reserved:true) and overwritten in-place on L0 breach WITHOUT creating
//    new directory entries/temp files (succeeds even when <metaDir> is 0o500 read-only!).
// 2. readSupervisorL0BreachState MUST validate outbox_id identity binding (reject mismatched outbox_id as corrupt -> retry).
// 3. When persisting an L0 breach to l0-breach.json FAILS (e.g., chmod 0o400 EACCES) AND the host crashes BEFORE
//    receiving the `exited` frame, launcher.js MUST still deliver emergency SIGKILL immediately and invalidate
//    the "none" sentinel (NEVER silently swallowing the failure!), so fresh start_worker.recover() enters explicit
//    unconfirmed `retry` rather than silently fabricating plain `worker.exited{crashed}` without `guard.escalated`!
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createFsExecutionRuntime,
  createProcessControl,
  createStartWorkerExecutor,
  type ClaimedCommand,
  type ExecContext,
  type PriorTrace,
  type ProcessControl,
  type StartWorkerPayload,
  type Vcs,
} from "../../../src/execution/index.js";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";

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

const emptyPc: ProcessControl = {
  async scanGroup() { return []; },
  async scanByOutbox() { return []; },
  async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
  async isGroupEmpty() { return true; },
  async signalGroup() {},
  async isPidAlive() { return false; },
  async readProcStartTime() { return null; },
  async signalPid() {},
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
      instructions: "r14-05 test",
    },
    attempts: 2,
    claim_token: "tok_r14_05",
    claimed_at: new Date().toISOString(),
    enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY55",
    goal_kill_requested: false,
    goal_terminal: false,
  };
}

function makeCtx(): ExecContext {
  return {
    holder: "disp-r14-05",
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
        return { sha256: "c".repeat(64), bytes: bytes.byteLength, duplicate: false };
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

describe("R14-05: Pre-reserved identity-bound l0-breach.json & fail-closed write failure handling", () => {
  it("rejects mismatched outbox_id in l0-breach.json with retry instead of misattributing another run's L0 breach (A1 C5)", async () => {
    const root = makeTempDir("cimedic-r14-05-id-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r14_05_id";
    const taskId = "t_r14_05_id";
    const outboxId = "o_r14_05_actual";
    const runtime = createFsExecutionRuntime(dataDir);
    const metaDir = runtime.metaDirForTask(taskId, outboxId);
    fs.mkdirSync(metaDir, { recursive: true });
    runtime.reservePendingOutput?.(metaDir);

    // Forge an l0-breach.json carrying a DIFFERENT outbox_id!
    fs.writeFileSync(
      path.join(metaDir, "l0-breach.json"),
      JSON.stringify({
        v: 1,
        state: "breached",
        outbox_id: "o_r14_05_OTHER_RUN",
        resource: "output",
        observed: 9999,
        threshold: 512,
      }),
      "utf8",
    );

    const exec = createStartWorkerExecutor({
      vcs: dummyVcs,
      sandbox: {
        async prepareWorkspace() { throw new Error("must not prepare on recover"); },
        async disposeWorkspace() {},
      },
      workerRunner: {
        async spawn() { throw new Error("must not spawn on recover"); },
      },
      processControl: emptyPc,
      runtime,
    });

    const res = await exec.recover(makeCmd(goalId, taskId, outboxId), makePrior(taskId, outboxId), makeCtx());
    expect(res.kind).toBe("retry");
  });

  it("pre-reserves l0-breach.json before go and overwrites it in place even when <metaDir> is 0o500 read-only so pre-frame host crash recovers atomic [guard.escalated, worker.exited] (A1 C5, A2 #6)", async () => {
    const root = makeTempDir("cimedic-r14-05-inplace-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r14_05_inplace";
    const taskId = "t_r14_05_inplace";
    const outboxId = "o_r14_05_inplace";
    const runtime = createFsExecutionRuntime(dataDir);
    const metaDir = runtime.metaDirForTask(taskId, outboxId);
    const treeDir = path.join(dataDir, "workspaces", taskId, "tree");
    const tempDir = path.join(dataDir, "workspaces", taskId, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });
    runtime.reservePendingOutput?.(metaDir);

    const triggerFile = path.join(treeDir, "go-breach.flag");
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
          "    process.stdout.write('X'.repeat(4096) + '\\n');",
          "  }",
          "}, 15);",
          "setTimeout(() => process.exit(0), 5000);",
        ].join(" "),
      ],
      env: {},
    });
    sessionsToClean.push(session);
    await session.release();

    // Right after release (BEFORE any L0 breach): l0-breach.json MUST already be pre-reserved with state:"armed"!
    const breachPath = path.join(metaDir, "l0-breach.json");
    expect(fs.existsSync(breachPath)).toBe(true);
    const preContent = JSON.parse(fs.readFileSync(breachPath, "utf8").trim()) as { state?: string; outbox_id?: string };
    expect(preContent.state).toBe("armed");
    expect(preContent.outbox_id).toBe(outboxId);

    const pidRec = runtime.readWorkerPid(metaDir) as { l0_breach_reserved?: boolean } | null;
    expect(pidRec?.l0_breach_reserved).toBe(true);

    // Freeze <metaDir> read-only (0o500) so creating new temp files/entries inside <metaDir> FAILS with EACCES!
    // In-place overwrite of pre-reserved l0-breach.json MUST STILL SUCCEED!
    fs.chmodSync(metaDir, 0o500);
    chmodRestore.push({ path: metaDir, mode: 0o700 });

    fs.writeFileSync(triggerFile, "breach", "utf8");
    await session.waitLauncherExit();

    // Restore 0o700 on metaDir for recovery & teardown
    fs.chmodSync(metaDir, 0o700);

    // Simulate host crash BEFORE receiving `exited` frame (5 pending slots still at gen=0)
    const exec = createStartWorkerExecutor({
      vcs: dummyVcs,
      sandbox: {
        async prepareWorkspace() { throw new Error("must not prepare on recover"); },
        async disposeWorkspace() {},
      },
      workerRunner: {
        async spawn() { throw new Error("must not spawn on recover"); },
      },
      processControl: createProcessControl(),
      runtime,
    });

    const res = await exec.recover(makeCmd(goalId, taskId, outboxId), makePrior(taskId, outboxId), makeCtx());
    expect(res.kind).toBe("complete");
    if (res.kind === "complete") {
      expect(res.drafts.map((d) => d.type)).toEqual(["guard.escalated", "worker.exited"]);
    }
  }, 15_000);

  it("fails closed with retry (NEVER plain worker.exited{crashed}) when persisting L0 breach to l0-breach.json fails AND host died before receiving exited frame (A1 C5, A2 #6)", async () => {
    const root = makeTempDir("cimedic-r14-05-fail-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r14_05_fail";
    const taskId = "t_r14_05_fail";
    const outboxId = "o_r14_05_fail";
    const runtime = createFsExecutionRuntime(dataDir);
    const metaDir = runtime.metaDirForTask(taskId, outboxId);
    const treeDir = path.join(dataDir, "workspaces", taskId, "tree");
    const tempDir = path.join(dataDir, "workspaces", taskId, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });
    runtime.reservePendingOutput?.(metaDir);

    const triggerFile = path.join(treeDir, "go-breach-fail.flag");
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
          "    process.stdout.write('Y'.repeat(4096) + '\\n');",
          "  }",
          "}, 15);",
          "setTimeout(() => process.exit(0), 5000);",
        ].join(" "),
      ],
      env: {},
    });
    sessionsToClean.push(session);
    const started = await session.release();

    // Inject OS write failure on pre-reserved l0-breach.json (chmod 0o400 -> EACCES on O_WRONLY open!)
    const breachPath = path.join(metaDir, "l0-breach.json");
    expect(fs.existsSync(breachPath)).toBe(true);
    fs.chmodSync(breachPath, 0o400);
    chmodRestore.push({ path: breachPath, mode: 0o600 });

    // Trigger L0 breach while simulating host crash (do NOT store exited frame into pending checkpoint!)
    fs.writeFileSync(triggerFile, "breach", "utf8");
    await session.waitLauncherExit();

    // Emergency SIGKILL MUST still have killed Group B cleanly despite l0-breach.json write failure!
    const pc = createProcessControl();
    expect(await pc.isGroupEmpty(started.pgid)).toBe(true);

    // Fresh restarted host recovery MUST enter explicit unconfirmed `retry`, NEVER silently emit plain worker.exited!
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
