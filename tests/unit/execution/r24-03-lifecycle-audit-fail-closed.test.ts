// R24-03 (A1 #5 + A2 #3 / C6-TR-12, C6-TR-12b, D-8):
// A lost lifecycle exit audit must not be treated as a normal completion or as review.passed.
// Parent-pipe disconnect still records source:process. Write, fsync, confirm-timeout, and parent-EOF
// failures fail closed, and a restart sees the missing-audit marker without releasing the command again.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createLifecycleIoWriter } from "../../../src/execution/lifecycle-io.mjs";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";
import { createFsExecutionRuntime } from "../../../src/execution/adapters/runtime/fs-runtime.js";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import type {
  ClaimedCommand,
  ExecContext,
  GoalSnapshot,
} from "../../../src/execution/ports/executor-context.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import type { Sandbox } from "../../../src/execution/ports/sandbox.js";
import type { Vcs } from "../../../src/execution/ports/vcs.js";
import type { WorkerExitInfo, WorkerRunner } from "../../../src/execution/ports/worker-runner.js";

const tmpDirs: string[] = [];
const sessions: LauncherSession[] = [];
const pgids: number[] = [];

function makeTemp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const pgid of pgids.splice(0)) {
    try { process.kill(-pgid, "SIGKILL"); } catch { /* ignore */ }
    try { process.kill(pgid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const s of sessions.splice(0)) {
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 300))]); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R24-03 lifecycle exit audit fails closed", () => {
  it("parent-pipe EOF still records a source:process exit row for the leader", async () => {
    const root = makeTemp("cimedic-r24-03-eof-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });
    const goalId = "g_r24_03_eof";
    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId,
      taskId: "t_r24_03_eof",
      outboxId: "o_r24_03_eof",
      role: "worker",
      useSeatbelt: false,
      workerTimeoutMs: 20_000,
      l0Config: { maxConsecutivePsErrors: 1000 },
      command: process.execPath,
      args: ["-e", "setInterval(()=>{},1000);"],
      env: {},
    });
    sessions.push(session);
    const started = await session.release();
    pgids.push(session.launcherPid, started.pgid);
    session.closeParentPipe();
    await Promise.race([session.waitLauncherExit(), new Promise<void>((r) => setTimeout(r, 4_000))]);
    const lifePath = path.join(dataDir, "lifecycle", `${goalId}.jsonl`);
    const life = fs.existsSync(lifePath) ? fs.readFileSync(lifePath, "utf8") : "";
    expect(life.includes('"source":"process"'), life).toBe(true);
  }, 20_000);

  it("write error, fsync error, and confirm timeout are incomplete flushes", async () => {
    const root = makeTemp("cimedic-r24-03-io-");
    const target = path.join(root, "life.jsonl");
    fs.mkdirSync(root, { recursive: true });
    const worker = path.join(root, "worker.mjs");
    fs.writeFileSync(
      worker,
      [
        'import { parentPort } from "node:worker_threads";',
        'parentPort.on("message", (msg) => {',
        '  if (msg && msg.type === "append") {',
        '    parentPort.postMessage({ type: "ack", id: msg.id, ok: false, error: "fsync_failed" });',
        "  }",
        "});",
        'parentPort.postMessage({ type: "ready" });',
      ].join("\n"),
      "utf8",
    );
    const writer = createLifecycleIoWriter({ workerScript: worker });
    writer.enqueue({
      trustedRoot: root,
      targetPath: target,
      line: '{"kind":"exit","source":"process"}\n',
      fsync: true,
    });
    const fsyncRes = await writer.flush(2_000);
    expect(fsyncRes.ok).toBe(false);

    const blocking = path.join(root, "not-a-dir");
    fs.writeFileSync(blocking, "x");
    const writeWriter = createLifecycleIoWriter({ workerScript: worker });
    writeWriter.enqueue({
      trustedRoot: blocking,
      targetPath: path.join(blocking, "life.jsonl"),
      line: '{"kind":"exit"}\n',
      fsync: true,
    });
    const writeRes = await writeWriter.flush(1_000);
    expect(writeRes.ok).toBe(false);

    const slow = path.join(root, "slow-worker.mjs");
    fs.writeFileSync(
      slow,
      [
        'import { parentPort } from "node:worker_threads";',
        'parentPort.on("message", () => { setTimeout(() => {}, 10_000); });',
        'parentPort.postMessage({ type: "ready" });',
      ].join("\n"),
      "utf8",
    );
    const timeoutWriter = createLifecycleIoWriter({ workerScript: slow });
    const lifeFile = path.join(root, "timeout.jsonl");
    timeoutWriter.enqueue({
      trustedRoot: root,
      targetPath: lifeFile,
      line: '{"kind":"exit","source":"process"}\n',
      fsync: true,
    });
    const timeoutRes = await timeoutWriter.flush(200);
    expect(timeoutRes.ok).toBe(false);
  }, 15_000);

  it("start_worker refuses a clean exit when the lifecycle audit is incomplete and does not release again", async () => {
    const dataDir = makeTemp("cimedic-r24-03-worker-");
    const GOAL_ID = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const TASK_ID = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const outboxId = "o_01ARZ3NDEKTSV4RRFFQ69G5FA1";
    let spawns = 0;
    let releases = 0;
    const goal: GoalSnapshot = {
      goal_id: GOAL_ID,
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "s1",
        base_commit: "a".repeat(40),
        allowed_scope: ["src/**"],
        manifest_sha256: "b".repeat(64),
      },
      acceptance: { command_id: "test", argv_sha256: "c".repeat(64) },
      limits_snapshot: { worker_timeout_ms: 600_000, guard_output_bytes_max: 4096 },
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
      sandbox_kind: "worktree",
      worker_kind: "mock",
    };
    const vcs: Vcs = {
      async initIntegrationRepo() {},
      async listTree() { return []; },
      async exportTree() {},
      async computeTreeHash() { return "0".repeat(40); },
      async hashFileNoWrite() { return "0".repeat(40); },
      async commitSnapshot(_r, b) { return { resultCommit: b, diffText: "", files: [] }; },
      async diffNames() { return []; },
      async diffText() { return ""; },
      async countObjects() { return 0; },
    };
    const sandbox: Sandbox = {
      async prepare(spec) {
        const treeDir = path.join(dataDir, "workspaces", spec.taskId, "tree");
        const metaDir = path.join(dataDir, "workspaces", spec.taskId, ".cimedic", spec.outboxId);
        const tempDir = path.join(dataDir, "workspaces", spec.taskId, "tmp");
        fs.mkdirSync(treeDir, { recursive: true });
        fs.mkdirSync(metaDir, { recursive: true });
        fs.mkdirSync(tempDir, { recursive: true });
        return { workspace: { treeDir, metaDir, tempDir, writeConfinement: "none" }, async dispose() {} };
      },
    };
    const pc: ProcessControl = {
      async scanByOutbox() { return []; },
      async scanGroup() { return []; },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty() { return true; },
      async signalGroup() {},
    };
    const runner: WorkerRunner = {
      async start() {
        const info: WorkerExitInfo = {
          exitCode: 0,
          signal: null,
          groupEmptyConfirmed: true,
          launcherExitedAbnormally: false,
          lifecycleFlushIncomplete: true,
        };
        return {
          handle: {
            pgid: 4242,
            launcherPid: 4241,
            leaderStart: "1764200000.000701",
            async release() { releases += 1; },
            async stop() { return true; },
            async shortenGrace() { return true; },
            async wait() { return info; },
          },
          async dispose() {},
        };
      },
    };
    const executor = createStartWorkerExecutor({
      sandbox,
      vcs,
      runner,
      processControl: pc,
      runtime: createFsExecutionRuntime(dataDir, vcs),
      verifyTrust: async () => ({ ok: true }),
      wakePollMs: 20,
    });
    const cmd: ClaimedCommand = {
      outbox_id: outboxId,
      goal_id: GOAL_ID,
      task_id: TASK_ID,
      kind: "start_worker",
      payload: {
        mode: "noop",
        base: { kind: "fixture", commit: "a".repeat(40) },
        scope_globs: ["src/**"],
        mock_output: null,
      },
      attempts: 1,
      claim_token: "tok",
      claimed_at: "2026-11-29T00:00:00.000Z",
      enqueued_event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FA0",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };
    const ctx: ExecContext = {
      holder: "disp",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() { return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }; },
      async beginSpawn() { spawns += 1; return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.parse("2026-11-29T00:00:05.000Z"); },
      async getGoalSnapshot() { return goal; },
      async getTaskContext() { return null; },
      artifacts: {
        async putArtifact(_g, _k, bytes) { return { sha256: "d".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };
    const first = await executor.execute(cmd, ctx);
    expect(first.kind).toBe("retry");
    const spawnsAfterFirst = spawns;
    const second = await executor.execute(cmd, ctx);
    expect(second.kind).toBe("retry");
    expect(spawns).toBe(spawnsAfterFirst);
    expect(releases).toBe(1);
  }, 20_000);
});
