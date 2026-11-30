// R1-C8 (Auditor2 C5): Bounded release() handshake, immediate post-release supervision before appendProgress settles,
// cleanup on appendProgress error, and ctx.signal hard-deadline override even when a grace stop is already in progress.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startLauncher } from "../../../src/execution/adapters/process/launcher-client.js";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import type { ClaimedCommand, ExecContext, GoalSnapshot } from "../../../src/execution/ports/executor-context.js";
import { createRunReviewExecutorForTesting } from "../../../src/review/testing.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cimedic-r1c8-")));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

const GOAL_ID = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TASK_ID = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const WORKER_TASK_ID = "t_01ARZ3NDEKTSV4RRFFQ69G5FAW";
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

describe("R1-C8: Bounded release() handshake, immediate supervision, and hard-deadline override (Auditor2 C5)", () => {
  it("launcher-client release() times out on dropped started ack AND rejects immediately if launcher already exited", async () => {
    const dir = makeTmpDir();
    const dropAckLauncher = path.join(dir, "drop-ack-launcher.mjs");
    fs.writeFileSync(
      dropAckLauncher,
      `
      process.stdin.setEncoding("utf8");
      process.stdin.on("data", (chunk) => {
        for (const line of chunk.split("\\n")) {
          if (!line.trim()) continue;
          const msg = JSON.parse(line);
          if (msg.type === "init") {
            process.stdout.write(JSON.stringify({ type: "ready", launcher_pid: process.pid, launcher_start: String(Date.now()), pgid_A: process.pid }) + "\\n");
          }
          // Deliberately ignore 'release' so started ack is never sent!
        }
      });
      setInterval(() => {}, 1000);
      `,
      "utf8",
    );

    // Case 1: Dropped 'started' ack -> rejects within bounded releaseTimeoutMs instead of hanging forever
    {
      const session = await startLauncher({
        dataDir: dir,
        metaDir: dir,
        treeDir: dir,
        tempDir: dir,
        goalId: GOAL_ID,
        taskId: TASK_ID,
        outboxId: OUTBOX_ID,
        role: "worker",
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
        launcherScriptPath: dropAckLauncher,
        releaseTimeoutMs: 150,
      } as Parameters<typeof startLauncher>[0]);

      const t0 = Date.now();
      await expect(session.release()).rejects.toThrow(/release|timeout/i);
      expect(Date.now() - t0).toBeLessThan(1000);
      session.killLauncherHard();
      await session.wait();
    }

    // Case 2: Launcher exits BEFORE release() is called -> release() rejects immediately
    {
      const session = await startLauncher({
        dataDir: dir,
        metaDir: dir,
        treeDir: dir,
        tempDir: dir,
        goalId: GOAL_ID,
        taskId: TASK_ID,
        outboxId: "o_01ARZ3NDEKTSV4RRFFQ69G5FB0",
        role: "worker",
        command: process.execPath,
        args: ["-e", "process.exit(0)"],
        launcherScriptPath: dropAckLauncher,
        releaseTimeoutMs: 500,
      } as Parameters<typeof startLauncher>[0]);

      session.killLauncherHard();
      await session.wait();
      const t0 = Date.now();
      await expect(session.release()).rejects.toThrow(/exited/i);
      expect(Date.now() - t0).toBeLessThan(200);
    }
  });

  it("start_worker installs abort supervision immediately on release (even while appendProgress(worker.started) is blocked) and cleans up on store error", async () => {
    const stopGraces: number[] = [];
    let releaseProgress: (() => void) | null = null;
    let resolveWait: ((info: { exitCode: number | null; signal: string | null; groupEmptyConfirmed: boolean }) => void) | null = null;
    const abortListeners: Array<() => void> = [];
    let aborted = false;

    const ctx: ExecContext = {
      holder: "disp-1",
      host_id: "host-a",
      signal: {
        get aborted() { return aborted; },
        addEventListener(_t, fn) { abortListeners.push(fn); },
        removeEventListener(_t, fn) {
          const i = abortListeners.indexOf(fn);
          if (i !== -1) abortListeners.splice(i, 1);
        },
      },
      async assertLive() {
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {
        await new Promise<void>((resolve) => { releaseProgress = resolve; });
      },
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.parse("2026-11-28T00:00:01.000Z"); },
      async getGoalSnapshot() { return makeGoal(); },
      async getTaskContext() { return null; },
      artifacts: {
        async putArtifact() { return { sha256: "1".repeat(64), bytes: 0, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const exec = createStartWorkerExecutor({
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
              pgid: 3001,
              launcherPid: 3000,
              leaderStart: "1764200000000",
              async release() {},
              async stop(graceMs) {
                stopGraces.push(graceMs);
                if (resolveWait) resolveWait({ exitCode: null, signal: "SIGKILL", groupEmptyConfirmed: true });
              },
              async shortenGrace() {},
              wait() {
                return new Promise((resolve) => { resolveWait = resolve; });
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
        async commitSnapshot() { return { resultCommit: "a".repeat(40), diffText: "", files: [] }; },
        async diffNames() { return []; },
        async diffText() { return ""; },
        async countObjects() { return 0; },
      },
      processControl: {
        async scanByOutbox() { return []; },
        async scanGroup() { return []; },
        async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
        async isGroupEmpty() { return true; },
        async signalGroup() {},
      },
      runtime: {
        writeReleaseAuth() {},
        hasReleaseAuth() { return true; },
        readWorkerPid() { return null; },
        hasLauncherRecord() { return false; },
        writeReadOnlyMockOutput() { return ""; },
        createTranslator() {
          return {
            push() { return { lines: [], limitExceeded: false }; },
            finish() { return { lines: [], streamBytes: new Uint8Array(0), totalLines: 0, limitExceeded: false }; },
          };
        },
        async evaluateSnapshot() { return { scopeOk: true, outOfScope: [], entries: [] }; },
        integrationRepoDirForGoal() { return "/v/repo.git"; },
        metaDirForTask() { return "/v/meta"; },
      },
      verifyTrust: async () => ({ ok: true }),
      wakePollMs: 25,
    });

    const cmd: ClaimedCommand<Record<string, unknown>> = {
      outbox_id: OUTBOX_ID,
      goal_id: GOAL_ID,
      task_id: TASK_ID,
      kind: "start_worker",
      payload: { mode: "noop", base: { kind: "fixture", commit: "a".repeat(40) }, scope_globs: ["src/**"], mock_output: null },
      attempts: 1,
      claim_token: CLAIM_TOKEN,
      claimed_at: "2026-11-28T00:00:00.000Z",
      enqueued_event_id: ENQUEUED_EVENT_ID,
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };

    const runPromise = exec.execute(cmd, ctx);
    // Wait until appendProgress(worker.started) is blocked
    await new Promise((r) => setTimeout(r, 25));
    expect(releaseProgress).not.toBeNull();

    // Fire hard deadline abort WHILE appendProgress is still blocked!
    aborted = true;
    for (const fn of [...abortListeners]) fn();
    await new Promise((r) => setTimeout(r, 25));

    // MUST have already called handle.stop(0) WITHOUT waiting for appendProgress!
    expect(stopGraces).toContain(0);

    // Unblock appendProgress so execute finishes cleanly
    if (releaseProgress) (releaseProgress as () => void)();
    const res = await runPromise;
    expect(res.kind).toBe("complete");
  });

  it("start_worker hard deadline (ctx.signal.aborted) immediately escalates to stop(0) EVEN WHEN a 5s grace stop is already in progress", async () => {
    const stopGraces: number[] = [];
    let resolveWait: ((info: { exitCode: number | null; signal: string | null; groupEmptyConfirmed: boolean }) => void) | null = null;
    const abortListeners: Array<() => void> = [];
    let aborted = false;
    let liveCall = 0;

    const ctx: ExecContext = {
      holder: "disp-1",
      host_id: "host-a",
      signal: {
        get aborted() { return aborted; },
        addEventListener(_t, fn) { abortListeners.push(fn); },
        removeEventListener(_t, fn) {
          const i = abortListeners.indexOf(fn);
          if (i !== -1) abortListeners.splice(i, 1);
        },
      },
      async assertLive() {
        liveCall += 1;
        if (liveCall === 1) {
          return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
        }
        // Post-release: normal stop_requested triggers stop(5000) first!
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: true };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.parse("2026-11-28T00:00:01.000Z"); },
      async getGoalSnapshot() { return makeGoal(); },
      async getTaskContext() { return null; },
      artifacts: {
        async putArtifact() { return { sha256: "1".repeat(64), bytes: 0, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const exec = createStartWorkerExecutor({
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
              pgid: 3002,
              launcherPid: 3000,
              leaderStart: "1764200000000",
              async release() {},
              async stop(graceMs) {
                stopGraces.push(graceMs);
                // Ignore 5000ms grace (worker hangs on SIGTERM); only exit on stop(0)!
                if (graceMs === 0 && resolveWait) {
                  resolveWait({ exitCode: null, signal: "SIGKILL", groupEmptyConfirmed: true });
                }
              },
              async shortenGrace() {},
              wait() {
                return new Promise((resolve) => { resolveWait = resolve; });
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
        async commitSnapshot() { return { resultCommit: "a".repeat(40), diffText: "", files: [] }; },
        async diffNames() { return []; },
        async diffText() { return ""; },
        async countObjects() { return 0; },
      },
      processControl: {
        async scanByOutbox() { return []; },
        async scanGroup() { return []; },
        async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
        async isGroupEmpty() { return true; },
        async signalGroup() {},
      },
      runtime: {
        writeReleaseAuth() {},
        hasReleaseAuth() { return true; },
        readWorkerPid() { return null; },
        hasLauncherRecord() { return false; },
        writeReadOnlyMockOutput() { return ""; },
        createTranslator() {
          return {
            push() { return { lines: [], limitExceeded: false }; },
            finish() { return { lines: [], streamBytes: new Uint8Array(0), totalLines: 0, limitExceeded: false }; },
          };
        },
        async evaluateSnapshot() { return { scopeOk: true, outOfScope: [], entries: [] }; },
        integrationRepoDirForGoal() { return "/v/repo.git"; },
        metaDirForTask() { return "/v/meta"; },
      },
      verifyTrust: async () => ({ ok: true }),
      wakePollMs: 25,
    });

    const cmd: ClaimedCommand<Record<string, unknown>> = {
      outbox_id: OUTBOX_ID,
      goal_id: GOAL_ID,
      task_id: TASK_ID,
      kind: "start_worker",
      payload: { mode: "noop", base: { kind: "fixture", commit: "a".repeat(40) }, scope_globs: ["src/**"], mock_output: null },
      attempts: 1,
      claim_token: CLAIM_TOKEN,
      claimed_at: "2026-11-28T00:00:00.000Z",
      enqueued_event_id: ENQUEUED_EVENT_ID,
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };

    const runPromise = exec.execute(cmd, ctx);
    await new Promise((r) => setTimeout(r, 40));
    expect(stopGraces).toEqual([5000]);

    // Now fire C4 hard deadline abort while 5000ms grace is already in flight!
    aborted = true;
    for (const fn of [...abortListeners]) fn();

    const res = await Promise.race([
      runPromise,
      new Promise<"HUNG">((r) => setTimeout(() => r("HUNG"), 500)),
    ]);
    expect(res).not.toBe("HUNG");
    expect(stopGraces).toEqual([5000, 0]);
  });

  it("run_review stops released review process cleanly if appendProgress(review.started) throws", async () => {
    const stopGraces: number[] = [];
    let resolveWait: ((o: { exitCode: number | null; signal: string | null; stdout: string; stderr: string; groupEmpty: boolean }) => void) | null = null;
    const revExec = createRunReviewExecutorForTesting({
      copyPreparer: {
        async prepareCopies() {
          return {
            baseDir: "/v/b",
            headDir: "/v/h",
            changedPaths: ["src/a.ts"],
            diffSecrets: [],
            headTreeFiles: [],
            testFilesReplacedFromBase: true,
            async dispose() {},
          };
        },
      },
      commandRunner: {
        async start() {
          return {
            handle: {
              pgid: 9100,
              async release() {},
              async stop(g) {
                stopGraces.push(g);
                if (resolveWait) resolveWait({ exitCode: null, signal: "SIGKILL", stdout: "", stderr: "", groupEmpty: true });
              },
              wait() {
                return new Promise((resolve) => { resolveWait = resolve; });
              },
            },
            async dispose() {},
          };
        },
      },
      meta: {
        writeReleaseAuth() {},
        hasReleaseAuth() { return false; },
        hasLifecycleStart() { return false; },
        async stopReviewGroupB() { return { confirmedGone: true }; },
        metaDirForReview() { return "/v/rev"; },
      },
      verifyReviewTrust: async () => ({ ok: true }),
    });

    const ctx: ExecContext = {
      holder: "disp-rev",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {
        throw new Error("db timeout during review.started");
      },
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.parse("2026-11-28T00:00:01.000Z"); },
      async getGoalSnapshot() { return makeGoal(); },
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
        async putArtifact() { return { sha256: "0".repeat(64), bytes: 0, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    await expect(
      revExec.execute(
        {
          outbox_id: OUTBOX_ID,
          goal_id: GOAL_ID,
          task_id: TASK_ID,
          kind: "run_review",
          payload: {
            base: { kind: "fixture", commit: "a".repeat(40) },
            head: "b".repeat(40),
            mode: "step",
            plan_version: 1,
            target_task_ids: [WORKER_TASK_ID],
          },
          attempts: 1,
          claim_token: CLAIM_TOKEN,
          claimed_at: "2026-11-28T00:00:00.000Z",
          enqueued_event_id: ENQUEUED_EVENT_ID,
          goal_kill_requested: false,
          goal_terminal: false,
          spawn_intent_at: null,
          spawn_host: null,
        },
        ctx,
      ),
    ).rejects.toThrow(/db timeout/);
    // Must have stopped the released process before propagating!
    expect(stopGraces).toContain(0);
  });
});
