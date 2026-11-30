// R4-2 (A1-#2 / A2-C1 / A2-C2):
// 1. launcher-client stop()/shortenGrace() expose boolean write failure when pipe is broken/closed.
// 2. start_worker, run_review, and mock-runner dispose() bound stop/wait and escalate to OS recovery on dead/frozen launcher.
// 3. launcher.js startStopGrace() schedules SIGKILL BEFORE sendSignalToGroupB("SIGTERM") (so log I/O cannot delay SIGKILL timer).
// 4. launcher.js post-leader-exit cleanup verifies CIMEDIC_OUTBOX_ID ownership before SIGKILL (never blind-kills unverified/reused PGID).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startLauncher } from "../../../src/execution/adapters/process/launcher-client.js";
import { createMockWorkerRunner } from "../../../src/execution/adapters/worker/mock/mock-runner.js";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import type { ClaimedCommand, ExecContext, GoalSnapshot } from "../../../src/execution/ports/executor-context.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import type { ExecutionRuntimePort } from "../../../src/execution/ports/runtime.js";
import type { Sandbox } from "../../../src/execution/ports/sandbox.js";
import type { Vcs } from "../../../src/execution/ports/vcs.js";
import type { WorkerExitInfo, WorkerRunner } from "../../../src/execution/ports/worker-runner.js";
import { createRunReviewExecutorForTesting } from "../../../src/review/testing.js";
import type { ReviewCommandRunner, ReviewCopyPreparer, ReviewMetaPort } from "../../../src/review/ports/review-runtime.js";

const tmpDirs: string[] = [];
const lingeringPidsToKill: number[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const pid of lingeringPidsToKill.splice(0)) {
    if (!Number.isInteger(pid) || pid <= 1) continue;
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already dead
      }
    }
  }
  for (const d of tmpDirs.splice(0)) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function makeGoal(): GoalSnapshot {
  return {
    goal_id: "g_r4_2",
    target: {
      kind: "local-fixture",
      origin: "fixture",
      fixture: "shop",
      scenario: "off-by-one",
      base_commit: "a".repeat(40),
      allowed_scope: ["src/**"],
      manifest_sha256: "b".repeat(64),
    },
    acceptance: { command_id: "test", argv_sha256: "c".repeat(64) },
    limits_snapshot: { worker_timeout_ms: 600_000 },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };
}

function makeStartCmd(outboxId = "cmd_r4_2"): ClaimedCommand {
  return {
    outbox_id: outboxId,
    goal_id: "g_r4_2",
    task_id: "t_r4_2",
    kind: "start_worker",
    payload: {
      mode: "hang_ignore_term",
      base: { kind: "fixture", commit: "a".repeat(40) },
      scope_globs: ["src/**"],
      mock_output: null,
    },
    attempts: 1,
    claim_token: "tok_r4_2",
    claimed_at: "2026-11-28T00:00:00.000Z",
    enqueued_event_id: "e_r4_2",
    goal_kill_requested: false,
    goal_terminal: false,
    spawn_intent_at: null,
    spawn_host: null,
  };
}

function makeSimpleCtx(opts?: { killOnPoll?: boolean; abortOnStart?: boolean }) {
  let aborted = false;
  const abortListeners: Array<() => void> = [];
  const wakeListeners: Array<() => void> = [];
  let assertCount = 0;

  const ctx: ExecContext = {
    holder: "disp-r4-2",
    host_id: "host-r4-2",
    signal: {
      get aborted() {
        return aborted;
      },
      addEventListener(_type, fn) {
        abortListeners.push(fn);
      },
      removeEventListener(_type, fn) {
        const idx = abortListeners.indexOf(fn);
        if (idx !== -1) abortListeners.splice(idx, 1);
      },
    },
    async assertLive(liveOpts) {
      assertCount += 1;
      if (liveOpts?.lock === true || assertCount === 1) {
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      }
      return {
        live: true,
        kill_requested: opts?.killOnPoll === true,
        goal_terminal: false,
        stop_requested: false,
      };
    },
    async beginSpawn() {
      return { ok: true };
    },
    async appendProgress() {},
    onWake(cb) {
      wakeListeners.push(cb);
      return () => {
        const idx = wakeListeners.indexOf(cb);
        if (idx !== -1) wakeListeners.splice(idx, 1);
      };
    },
    async pause(point) {
      if (point === "worker.after_started" && opts?.abortOnStart) {
        aborted = true;
        for (const fn of [...abortListeners]) fn();
      }
    },
    async nowMs() {
      return Date.parse("2026-11-28T00:00:05.000Z");
    },
    async getGoalSnapshot() {
      return makeGoal();
    },
    async getTaskContext(taskId) {
      return {
        task_id: taskId,
        role: "worker",
        scope_globs: ["src/**"],
        start_command: null,
        has_worker_started: false,
        has_worker_exited: false,
      };
    },
    artifacts: {
      async putArtifact() {
        return { sha256: "d".repeat(64), bytes: 0, duplicate: false };
      },
      async getArtifact() {
        return new Uint8Array(0);
      },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
  return { ctx };
}

describe("R4-2: stop escalation, bounded wait/dispose, SIGKILL timer order, and PGID ownership verification", () => {
  it("launcher-client stop() and shortenGrace() return false when control pipe is closed/broken", async () => {
    const root = makeTempDir("cimedic-r4-2-pipe-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_r4_2_pipe",
      taskId: "t_r4_2_pipe",
      outboxId: "o_r4_2_pipe",
      role: "worker",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      useSeatbelt: false,
    });

    await session.release();
    // Forcefully close parent pipe (without waiting for exit) so subsequent stop/shortenGrace cannot write
    session.closeParentPipe();
    const stopOk = await session.stop(2000);
    const shortenOk = await session.shortenGrace(500);
    await session.wait();

    expect(stopOk).toBe(false);
    expect(shortenOk).toBe(false);
  });

  it("start_worker escalates to OS recovery in bounded time when stop() fails and handle.wait() hangs (unresponsive launcher)", async () => {
    let osScanCalled = 0;
    const hungWait = new Promise<WorkerExitInfo>(() => {
      // Never resolves — simulates SIGSTOP'd / unresponsive launcher
    });
    const brokenRunner: WorkerRunner = {
      async start() {
        return {
          handle: {
            pgid: 42420,
            launcherPid: 42419,
            leaderStart: "1764200000.123456",
            async release() {},
            async stop() {
              // Control pipe broken -> returns false!
              return false as unknown as void;
            },
            async shortenGrace() {
              return false as unknown as void;
            },
            wait: () => hungWait,
          },
          async dispose() {},
        };
      },
    };

    const processControl: ProcessControl = {
      async scanByOutbox() {
        osScanCalled += 1;
        // Return an unreadable member so independent OS confirmation reports unconfirmed -> retry(worker_unconfirmed)
        return [
          {
            pid: 42420,
            pgid: 42420,
            startTime: "1764200000.123456",
            cpuSeconds: 0,
            rssMib: 10,
            command: "node worker",
            hasEnvMarker: false,
            envReadable: false,
          },
        ];
      },
      async scanGroup() {
        osScanCalled += 1;
        return [];
      },
      async readGroupStats() {
        return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 };
      },
      async isGroupEmpty() {
        return false;
      },
      async signalGroup() {},
    };

    const sandbox: Sandbox = {
      async prepare(spec) {
        return {
          workspace: {
            treeDir: `/tmp/r4-2-${spec.outboxId}/tree`,
            metaDir: `/tmp/r4-2-${spec.outboxId}/meta`,
            tempDir: `/tmp/r4-2-${spec.outboxId}/tmp`,
            writeConfinement: "none",
          },
          async dispose() {},
        };
      },
    };
    const vcs: Vcs = {
      async initIntegrationRepo() {},
      async listTree() { return []; },
      async exportTree() {},
      async computeTreeHash() { return "0".repeat(40); },
      async hashFileNoWrite() { return "0".repeat(40); },
      async commitSnapshot(_r, baseCommit) { return { resultCommit: baseCommit, diffText: "", files: [] }; },
      async diffNames() { return []; },
      async diffText() { return ""; },
      async countObjects() { return 0; },
    };
    const runtime: ExecutionRuntimePort = {
      createTranslator() {
        return {
          push() { return { lines: [], limitExceeded: false }; },
          finish() { return { lines: [], streamBytes: new Uint8Array(0) }; },
        };
      },
      async evaluateSnapshot() { return { scopeOk: true, outOfScope: [], entries: [] }; },
      writeReleaseAuth() {},
      writeReadOnlyMockOutput() { return "/tmp/m"; },
      readWorkerPid() { return null; },
      hasLauncherRecord() { return false; },
      metaDirForTask(t, o) { return `/tmp/m/${t}/${o}`; },
      integrationRepoDirForGoal(g) { return `/tmp/r/${g}.git`; },
    };

    const executor = createStartWorkerExecutor({
      sandbox,
      runner: brokenRunner,
      vcs,
      processControl,
      runtime,
      verifyTrust: async () => ({ ok: true }),
      wakePollMs: 50,
    });

    const { ctx } = makeSimpleCtx({ abortOnStart: true });
    const startedAt = Date.now();
    const res = await Promise.race([
      executor.execute(makeStartCmd(), ctx),
      new Promise<"HUNG">((r) => setTimeout(() => r("HUNG"), 1500)),
    ]);
    const elapsed = Date.now() - startedAt;

    expect(res).not.toBe("HUNG");
    expect(elapsed).toBeLessThan(1400);
    expect(osScanCalled).toBeGreaterThanOrEqual(1);
    expect(res).toEqual({ kind: "retry", error: "worker_unconfirmed" });
  });

  it("run_review escalates to stopReviewGroupB in bounded time when stop() fails and wait() hangs", async () => {
    let stopGroupBCalls = 0;
    const copyPreparer: ReviewCopyPreparer = {
      async prepareCopies() {
        return {
          baseDir: "/tmp/rev2/base",
          headDir: "/tmp/rev2/head",
          changedPaths: ["src/cart.ts"],
          diffSecrets: [],
          headTreeFiles: [{ path: "src/cart.ts", content: "export const ok = true;\n" }],
          testFilesReplacedFromBase: true,
          async dispose() {},
        };
      },
    };
    const meta: ReviewMetaPort = {
      writeReleaseAuth() {},
      hasReleaseAuth() { return false; },
      hasLifecycleStart() { return false; },
      async stopReviewGroupB() {
        stopGroupBCalls += 1;
        return { confirmedGone: false };
      },
      metaDirForReview(t, o) { return `/tmp/rev2/${t}/${o}`; },
    };
    const commandRunner: ReviewCommandRunner = {
      async start() {
        return {
          handle: {
            pgid: 62000,
            async release() {},
            async stop() {
              return false as unknown as void;
            },
            wait: () => new Promise(() => {}), // hangs forever!
          },
          async dispose() {},
        };
      },
    };

    const executor = createRunReviewExecutorForTesting({
      copyPreparer,
      commandRunner,
      meta,
      verifyReviewTrust: async () => ({ ok: true }),
      wakePollMs: 30,
    });

    const { ctx } = makeSimpleCtx({ killOnPoll: true });
    const res = await Promise.race([
      executor.execute(
        {
          outbox_id: "cmd_rev_r4_2",
          goal_id: "g_r4_2",
          task_id: "t_rev_r4_2",
          kind: "run_review",
          payload: {
            base: "a".repeat(40),
            head: "b".repeat(40),
            mode: "step",
            plan_version: 1,
            target_task_ids: ["t_w_1"],
          },
          attempts: 1,
          claim_token: "tok",
          claimed_at: "2026-11-28T00:00:00.000Z",
          enqueued_event_id: "e_rev_r4_2",
          goal_kill_requested: false,
          goal_terminal: false,
          spawn_intent_at: null,
          spawn_host: null,
        },
        ctx,
      ),
      new Promise<"HUNG">((r) => setTimeout(() => r("HUNG"), 1500)),
    ]);

    expect(res).not.toBe("HUNG");
    expect(stopGroupBCalls).toBeGreaterThanOrEqual(1);
    expect(res).toEqual({ kind: "retry", error: "review process unconfirmed" });
  });

  it("launcher.js schedules SIGKILL BEFORE sendSignalToGroupB('SIGTERM') in startStopGrace", () => {
    const src = fs.readFileSync(path.resolve("src/execution/launcher.js"), "utf8");
    const fnMatch = /function startStopGrace\(graceMs\)\s*\{([\s\S]*?)\n\}/.exec(src);
    expect(fnMatch).not.toBeNull();
    const body = fnMatch?.[1] ?? "";
    const sigtermIdx = body.indexOf('sendSignalToGroupB("SIGTERM")');
    const scheduleIdx = body.indexOf("scheduleSigkill(delay)");
    expect(sigtermIdx).toBeGreaterThan(-1);
    expect(scheduleIdx).toBeGreaterThan(-1);
    // SIGKILL timer MUST be armed BEFORE sendSignalToGroupB("SIGTERM") writes lifecycle log!
    expect(scheduleIdx).toBeLessThan(sigtermIdx);
  });

  it("launcher.js post-leader-exit cleanup does NOT blind-kill an unverified/reused PGID lacking CIMEDIC_OUTBOX_ID", async () => {
    const root = makeTempDir("cimedic-r4-2-pgid-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const bgPidFile = path.join(root, "bg.pid");
    // Worker spawns a background child in the SAME PGID (simulating a process occupying pgidB after leader exits)
    // and writes its PID, then leader exits immediately.
    const workerScript = path.join(root, "spawn-bg.mjs");
    fs.writeFileSync(
      workerScript,
      `
import { spawn } from "node:child_process";
import fs from "node:fs";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  stdio: "ignore",
  detached: false,
  env: { PATH: process.env.PATH || "/usr/bin:/bin" }, // NO CIMEDIC_OUTBOX_ID! Simulates reused foreign PGID member!
});
fs.writeFileSync(${JSON.stringify(bgPidFile)}, String(child.pid), "utf8");
child.unref();
setTimeout(() => process.exit(0), 50);
`,
      "utf8",
    );

    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_r4_2_pgid",
      taskId: "t_r4_2_pgid",
      outboxId: "o_r4_2_pgid_owned",
      role: "worker",
      command: process.execPath,
      args: [workerScript],
      useSeatbelt: false,
    });

    await session.release();
    const exitInfo = await session.wait();

    const bgPid = Number(fs.readFileSync(bgPidFile, "utf8").trim());
    lingeringPidsToKill.push(bgPid);

    // Because the surviving process in pgidB does NOT carry CIMEDIC_OUTBOX_ID=o_r4_2_pgid_owned,
    // launcher.js MUST NOT blind-SIGKILL it, and MUST report groupEmptyConfirmed: false!
    let stillAlive = false;
    try {
      process.kill(bgPid, 0);
      stillAlive = true;
    } catch {
      stillAlive = false;
    }

    expect(stillAlive).toBe(true);
    expect(exitInfo.groupEmptyConfirmed).toBe(false);
  });

  it("launcher.js post-leader-exit cleanup DOES verify and SIGKILL a lingering child carrying CIMEDIC_OUTBOX_ID", async () => {
    const root = makeTempDir("cimedic-r4-2-pgid-pos-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const bgPidFile = path.join(root, "bg-owned.pid");
    const workerScript = path.join(root, "spawn-bg-owned.mjs");
    fs.writeFileSync(
      workerScript,
      `
import { spawn } from "node:child_process";
import fs from "node:fs";
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
  stdio: "ignore",
  detached: false,
  env: { ...process.env },
});
fs.writeFileSync(${JSON.stringify(bgPidFile)}, String(child.pid), "utf8");
child.unref();
setTimeout(() => process.exit(0), 50);
`,
      "utf8",
    );

    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_r4_2_pgid_pos",
      taskId: "t_r4_2_pgid_pos",
      outboxId: "o_r4_2_pgid_pos",
      role: "worker",
      command: process.execPath,
      args: [workerScript],
      useSeatbelt: false,
    });

    await session.release();
    const exitInfo = await session.wait();

    const bgPid = Number(fs.readFileSync(bgPidFile, "utf8").trim());
    lingeringPidsToKill.push(bgPid);

    let stillAlive = false;
    try {
      process.kill(bgPid, 0);
      stillAlive = true;
    } catch {
      stillAlive = false;
    }

    expect(stillAlive).toBe(false);
    expect(exitInfo.groupEmptyConfirmed).toBe(true);
  });

  it("mock-runner dispose() settles within bounded time even when launcher is frozen with SIGSTOP", async () => {
    const root = makeTempDir("cimedic-r4-2-sigstop-");
    const dataDir = path.join(root, "data");
    const treeDir = path.join(root, "tree");
    fs.mkdirSync(treeDir, { recursive: true });

    const runner = createMockWorkerRunner({ dataDir, useSeatbelt: false });
    const started = await runner.start({
      goalId: "g_r4_2_stop",
      taskId: "t_r4_2_stop",
      outboxId: "o_r4_2_stop",
      workspaceDir: treeDir,
      mode: "hang_ignore_term",
    });
    await started.handle.release();
    const launcherPid = started.handle.launcherPid;
    const workerPgid = started.handle.pgid;
    lingeringPidsToKill.push(launcherPid, workerPgid);

    // Freeze launcher process with SIGSTOP so it cannot respond to stop() or exit!
    process.kill(launcherPid, "SIGSTOP");

    const startedAt = Date.now();
    const outcome = await Promise.race([
      started.dispose().then(() => "DISPOSED"),
      new Promise<"HUNG">((r) => setTimeout(() => r("HUNG"), 1500)),
    ]);
    const elapsed = Date.now() - startedAt;

    // Clean up frozen launcher & group B immediately
    try { process.kill(launcherPid, "SIGKILL"); } catch { /* ignore */ }
    try { process.kill(-workerPgid, "SIGKILL"); } catch { /* ignore */ }

    expect(outcome).toBe("DISPOSED");
    expect(elapsed).toBeLessThan(1400);
  });
});
