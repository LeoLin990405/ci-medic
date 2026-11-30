// R1-C6 (Auditor1 #3 / Auditor2 C3): Explicit groupEmptyConfirmed in launcher protocol,
// abnormal launcher crash detection & independent fallback, blocking snapshot/completion on unconfirmed group,
// and log-fault resilience on launcher signal path.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startLauncher } from "../../../src/execution/adapters/process/launcher-client.js";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import { createStopWorkerExecutor } from "../../../src/execution/application/stop-worker-executor.js";
import type { ClaimedCommand, ExecContext, GoalSnapshot } from "../../../src/execution/ports/executor-context.js";
import { createActiveHandleRegistry } from "../../../src/execution/ports/runtime.js";

const tmpDirs: string[] = [];
const cleanupPgids: number[] = [];

function makeTmpWorkspace(): { dataDir: string; treeDir: string; metaDir: string; tempDir: string } {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cimedic-r1c6-")));
  tmpDirs.push(base);
  const dataDir = path.join(base, "data");
  const rootDir = path.join(dataDir, "workspaces", "t_r1c6");
  const treeDir = path.join(rootDir, "tree");
  const metaDir = path.join(rootDir, ".cimedic", "o_r1c6");
  const tempDir = path.join(rootDir, "tmp");
  fs.mkdirSync(treeDir, { recursive: true });
  fs.mkdirSync(metaDir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });
  return { dataDir, treeDir, metaDir, tempDir };
}

afterEach(() => {
  for (const pgid of cleanupPgids.splice(0)) {
    try { process.kill(-pgid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.chmodSync(path.join(dir, "data", "lifecycle"), 0o700); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const GOAL_ID = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TASK_ID = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const OUTBOX_ID = "o_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const ENQUEUED_EVENT_ID = "e_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const CLAIM_TOKEN = "0123456789abcdef0123456789abcdef";

function makeGoal(): GoalSnapshot {
  return {
    goal_id: GOAL_ID,
    target: {
      kind: "local-fixture",
      origin: "fixture",
      fixture: "shop",
      scenario: "off-by-one",
      base_commit: "a".repeat(40),
      allowed_scope: ["src/**"],
      manifest_sha256: "f".repeat(64),
    },
    acceptance: { command_id: "test", argv_sha256: "e".repeat(64) },
    limits_snapshot: { worker_timeout_ms: 600_000 },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };
}

function makeCtx(): ExecContext {
  return {
    holder: "disp-1",
    host_id: "host-a",
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() {
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() { return { ok: true }; },
    async appendProgress() {},
    onWake() { return () => {}; },
    async pause() {},
    async nowMs() { return Date.parse("2026-11-28T00:00:01.000Z"); },
    async getGoalSnapshot() { return makeGoal(); },
    async getTaskContext() {
      return {
        task_id: TASK_ID,
        role: "worker",
        scope_globs: ["src/**"],
        start_command: {
          outbox_id: OUTBOX_ID,
          state: "running",
          error_code: null,
          spawn_intent_at: "2026-11-28T00:00:00.000Z",
          spawn_host: "host-a",
        },
        has_worker_started: true,
        has_worker_exited: false,
      };
    },
    artifacts: {
      async putArtifact() { return { sha256: "1".repeat(64), bytes: 0, duplicate: false }; },
      async getArtifact() { return new Uint8Array(0); },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
}

describe("R1-C6: Explicit groupEmptyConfirmed, launcher crash fallback, and log-fault resilient signals (Auditor1 #3 / Auditor2 C3)", () => {
  it("reports groupEmptyConfirmed=true on clean exit and groupEmptyConfirmed=false + launcherExitedAbnormally=true when launcher is SIGKILLed", async () => {
    // 1. Clean exit -> groupEmptyConfirmed === true
    {
      const ws = makeTmpWorkspace();
      const s = await startLauncher({
        dataDir: ws.dataDir,
        metaDir: ws.metaDir,
        treeDir: ws.treeDir,
        tempDir: ws.tempDir,
        goalId: "g_r1c6_ok",
        taskId: "t_r1c6",
        outboxId: "o_r1c6_ok",
        role: "worker",
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
      });
      await s.release();
      const info = await s.wait();
      expect((info as { groupEmptyConfirmed?: boolean }).groupEmptyConfirmed).toBe(true);
      expect((info as { launcherExitedAbnormally?: boolean }).launcherExitedAbnormally).not.toBe(true);
    }

    // 2. Launcher killed with SIGKILL while child is running -> groupEmptyConfirmed === false & launcherExitedAbnormally === true
    {
      const ws = makeTmpWorkspace();
      const s = await startLauncher({
        dataDir: ws.dataDir,
        metaDir: ws.metaDir,
        treeDir: ws.treeDir,
        tempDir: ws.tempDir,
        goalId: "g_r1c6_crash",
        taskId: "t_r1c6",
        outboxId: "o_r1c6_crash",
        role: "worker",
        command: process.execPath,
        args: ["-e", "setInterval(() => {}, 1000);"],
      });
      const started = await s.release();
      cleanupPgids.push(started.pgid);
      await new Promise((r) => setTimeout(r, 80));

      s.killLauncherHard();
      const info = await s.wait();
      expect((info as { groupEmptyConfirmed?: boolean }).groupEmptyConfirmed).toBe(false);
      expect((info as { launcherExitedAbnormally?: boolean }).launcherExitedAbnormally).toBe(true);
    }
  });

  it("launcher still delivers SIGTERM/SIGKILL to group B even when lifecycle log path throws EISDIR on write", async () => {
    const ws = makeTmpWorkspace();
    let stdout = "";
    let resolveReady: (() => void) | null = null;
    const readyPromise = new Promise<void>((r) => { resolveReady = r; });

    const s = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_r1c6_logerr",
      taskId: "t_r1c6",
      outboxId: "o_r1c6_logerr",
      role: "worker",
      command: process.execPath,
      args: [
        "-e",
        'process.on("SIGTERM", () => { process.stdout.write("GOT_SIGTERM\\n"); }); process.stdout.write("READY_IGNORE_TERM\\n"); setInterval(() => {}, 1000);',
      ],
      onOutput: (c) => {
        if (c.stream === "stdout") {
          stdout += Buffer.from(c.chunk).toString("utf8");
          if (stdout.includes("READY_IGNORE_TERM") && resolveReady) {
            resolveReady();
            resolveReady = null;
          }
        }
      },
    });
    const started = await s.release();
    cleanupPgids.push(started.pgid);
    await Promise.race([
      readyPromise,
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error("target never became ready")), 3000)),
    ]);
    // Prove target process group is alive in OS BEFORE sabotaging lifecycle log!
    expect(() => process.kill(-started.pgid, 0)).not.toThrow();

    // Sabotage lifecycle file path by replacing it with a directory so fs.appendFileSync throws EISDIR!
    const lifePath = path.join(ws.dataDir, "lifecycle", "g_r1c6_logerr.jsonl");
    fs.rmSync(lifePath, { force: true });
    fs.mkdirSync(lifePath, { recursive: true });

    const t0 = Date.now();
    await s.stop(150);
    const info = await s.wait();
    const elapsed = Date.now() - t0;

    expect(stdout).toContain("GOT_SIGTERM");
    expect(elapsed).toBeGreaterThanOrEqual(100);
    expect(elapsed).toBeLessThan(2000);
    expect(info.signal).toBe("SIGKILL");
    expect((info as { groupEmptyConfirmed?: boolean }).groupEmptyConfirmed).toBe(true);
    // Kernel confirms group B is actually gone
    let alive = true;
    try { process.kill(-started.pgid, 0); } catch { alive = false; }
    expect(alive).toBe(false);
  });

  it("stop_worker falls back to independent verification and returns dead(worker_unconfirmed) when active handle wait returns unconfirmed", async () => {
    const registry = createActiveHandleRegistry();
    registry.set(TASK_ID, OUTBOX_ID, {
      pgid: 7777,
      launcherPid: 7700,
      leaderStart: "1764200000000",
      async release() {},
      async stop() {},
      async shortenGrace() {},
      async wait() {
        return {
          exitCode: null,
          signal: "SIGKILL",
          groupEmptyConfirmed: false,
          launcherExitedAbnormally: true,
        } as unknown as { exitCode: number | null; signal: string | null };
      },
    });

    const stopExec = createStopWorkerExecutor({
      activeHandles: registry,
      processControl: {
        async scanByOutbox() { throw new Error("ps unavailable"); },
        async scanGroup() { throw new Error("ps unavailable"); },
        async readGroupStats() { throw new Error("ps unavailable"); },
        async isGroupEmpty() { throw new Error("ps unavailable"); },
        async signalGroup() {},
      },
      runtime: {
        writeReleaseAuth() {},
        hasReleaseAuth() { return true; },
        readWorkerPid() { return { pgid_B: 7777, leader_pid: 7777, leader_start: "1764200000000", outbox_id: OUTBOX_ID }; },
        hasLauncherRecord() { return true; },
        writeReadOnlyMockOutput() { return ""; },
        createTranslator() { throw new Error("unused"); },
        async evaluateSnapshot() { throw new Error("unused"); },
        integrationRepoDirForGoal() { return ""; },
        metaDirForTask() { return "/virtual/meta"; },
      },
    });

    const res = await stopExec.execute(
      {
        outbox_id: "o_01ARZ3NDEKTSV4RRFFQ69G5FAW",
        goal_id: GOAL_ID,
        task_id: TASK_ID,
        kind: "stop_worker",
        payload: { reason: "kill", grace_ms: 2000 },
        attempts: 1,
        claim_token: CLAIM_TOKEN,
        claimed_at: "2026-11-28T00:00:00.000Z",
        enqueued_event_id: ENQUEUED_EVENT_ID,
        goal_kill_requested: true,
        goal_terminal: false,
        spawn_intent_at: null,
        spawn_host: null,
      },
      makeCtx(),
    );
    expect(res.kind).toBe("dead");
    if (res.kind === "dead") expect(res.error_code).toBe("worker_unconfirmed");
  });

  it("start_worker refuses snapshotting and returns retry(worker_unconfirmed) when launcher crashes abnormally and independent recovery cannot confirm empty", async () => {
    let snapshotCalled = false;
    const startExec = createStartWorkerExecutor({
      sandbox: {
        async prepare(spec) {
          return {
            workspace: {
              rootDir: `/v/${spec.taskId}`,
              treeDir: `/v/${spec.taskId}/tree`,
              metaDir: `/v/${spec.taskId}/.cimedic/${spec.outboxId}`,
              writeConfinement: "none",
            },
            async dispose() {},
          };
        },
      },
      runner: {
        async start() {
          return {
            handle: {
              pgid: 8888,
              launcherPid: 8800,
              leaderStart: "1764200000000",
              async release() {},
              async stop() {},
              async shortenGrace() {},
              async wait() {
                return {
                  exitCode: 0,
                  signal: null,
                  groupEmptyConfirmed: false,
                  launcherExitedAbnormally: true,
                } as unknown as { exitCode: number | null; signal: string | null };
              },
            },
            async dispose() {},
          };
        },
      },
      vcs: {
        async initIntegrationRepo() {},
        async exportTree() {},
        async computeTreeHash() { return "a".repeat(40); },
        async listTree() { return []; },
        async hashFileNoWrite() { return "0".repeat(40); },
        async commitSnapshot() { throw new Error("must not commit when unconfirmed"); },
        async diffNames() { return []; },
        async diffText() { return ""; },
        async countObjects() { return 0; },
      },
      processControl: {
        async scanByOutbox() { throw new Error("ps unavailable"); },
        async scanGroup() { throw new Error("ps unavailable"); },
        async readGroupStats() { throw new Error("ps unavailable"); },
        async isGroupEmpty() { throw new Error("ps unavailable"); },
        async signalGroup() {},
      },
      runtime: {
        writeReleaseAuth() {},
        hasReleaseAuth() { return true; },
        readWorkerPid() { return { pgid_B: 8888, leader_pid: 8888, leader_start: "1764200000000", outbox_id: OUTBOX_ID }; },
        hasLauncherRecord() { return true; },
        writeReadOnlyMockOutput() { return ""; },
        createTranslator() {
          return {
            push() { return { lines: [], limitExceeded: false }; },
            finish() { return { lines: [], streamBytes: new Uint8Array(0), totalLines: 0, limitExceeded: false }; },
          };
        },
        async evaluateSnapshot() {
          snapshotCalled = true;
          return { scopeOk: true, outOfScope: [], entries: [] };
        },
        integrationRepoDirForGoal() { return "/v/repo.git"; },
        metaDirForTask() { return "/v/meta"; },
      },
      verifyTrust: async () => ({ ok: true }),
    });

    const cmd: ClaimedCommand<Record<string, unknown>> = {
      outbox_id: OUTBOX_ID,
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
      claim_token: CLAIM_TOKEN,
      claimed_at: "2026-11-28T00:00:00.000Z",
      enqueued_event_id: ENQUEUED_EVENT_ID,
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };

    const res = await startExec.execute(cmd, makeCtx());
    expect(snapshotCalled).toBe(false);
    expect(res.kind).toBe("retry");
    if (res.kind === "retry") expect(res.error).toContain("worker_unconfirmed");
  });
});
