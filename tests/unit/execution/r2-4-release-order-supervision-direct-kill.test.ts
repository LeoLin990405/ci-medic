// R2-4 (Auditor1 #4 / Auditor2 C4):
// - Final locked assertLive() runs STRICTLY AFTER verifyTrust / verifyReviewTrust and immediately before release
// - Supervision (activeHandles, wake, abort) is installed BEFORE calling handle.release()
// - LauncherReleaseTimeoutError is treated as potentially released -> immediate stop(0) + group-empty confirmation
// - Hard deadline (ctx.signal.aborted) takes priority even when staleClaimDetected is already true
// - Real launcher.js stop(0) sends SIGKILL directly WITHOUT first sending SIGTERM
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readLifecycleFromDir } from "../../../src/execution/adapters/lifecycle/recorder.js";
import { LauncherReleaseTimeoutError, startLauncher } from "../../../src/execution/adapters/process/launcher-client.js";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import type { ClaimedCommand, ExecContext, GoalSnapshot } from "../../../src/execution/ports/executor-context.js";
import { createRunReviewExecutorForTesting } from "../../../src/review/testing.js";

const tmpDirs: string[] = [];
function makeTmpWorkspace(): { base: string; dataDir: string; treeDir: string; metaDir: string; tempDir: string } {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cimedic-r2-4-")));
  tmpDirs.push(base);
  const dataDir = path.join(base, "data");
  const rootDir = path.join(dataDir, "workspaces", "t_r2_4");
  const treeDir = path.join(rootDir, "tree");
  const metaDir = path.join(rootDir, ".cimedic", "o_r2_4");
  const tempDir = path.join(rootDir, "tmp");
  fs.mkdirSync(treeDir, { recursive: true });
  fs.mkdirSync(metaDir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });
  return { base, dataDir, treeDir, metaDir, tempDir };
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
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

describe("R2-4: Final assertLive after verifyTrust, pre-release supervision, release-timeout recovery, stale hard-deadline, and direct SIGKILL", () => {
  it("runs final assertLive() STRICTLY AFTER verifyTrust() in both start_worker and run_review, blocking release if kill arrives during trust check", async () => {
    // 1. start_worker order check
    {
      const order: string[] = [];
      let killArrived = false;
      let released = 0;

      const ctx: ExecContext = {
        holder: "disp-1",
        host_id: "host-a",
        signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
        async assertLive() {
          order.push("assertLive");
          return { live: true, kill_requested: killArrived, goal_terminal: false, stop_requested: false };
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

      let trustCount = 0;
      const exec = createStartWorkerExecutor({
        sandbox: {
          async prepare(spec) {
            return {
              workspace: { rootDir: `/v/${spec.taskId}`, treeDir: `/v/${spec.taskId}/tree`, metaDir: `/v/${spec.taskId}/.cimedic/${spec.outboxId}`, writeConfinement: "none" },
              async dispose() {},
            };
          },
        },
        runner: {
          async start() {
            return {
              handle: {
                pgid: 6001,
                launcherPid: 6000,
                leaderStart: "Fri Nov 28 09:00:00 2026",
                async release() { order.push("release"); released += 1; },
                async stop() {},
                async shortenGrace() {},
                async wait() { return { exitCode: 0, signal: null, groupEmptyConfirmed: true }; },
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
          hasReleaseAuth() { return false; },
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
        verifyTrust: async () => {
          trustCount += 1;
          order.push(`verifyTrust#${trustCount}`);
          // Kill arrives DURING the pre-release trust re-verification!
          if (trustCount === 2) killArrived = true;
          return { ok: true };
        },
      });

      const res = await exec.execute(
        {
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
        },
        ctx,
      );
      expect(released).toBe(0);
      expect(order.lastIndexOf("assertLive")).toBeGreaterThan(order.lastIndexOf("verifyTrust#2"));
      expect(res.kind).toBe("complete");
      if (res.kind === "complete") {
        expect(res.drafts[0]?.payload["reason"]).toBe("cancelled");
      }
    }

    // 2. run_review order check
    {
      const order: string[] = [];
      let killArrived = false;
      let released = 0;
      let trustCount = 0;

      const ctx: ExecContext = {
        holder: "disp-rev",
        host_id: "host-a",
        signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
        async assertLive() {
          order.push("assertLive");
          return { live: true, kill_requested: killArrived, goal_terminal: false, stop_requested: false };
        },
        async beginSpawn() { return { ok: true }; },
        async appendProgress() {},
        onWake() { return () => {}; },
        async pause() {},
        async nowMs() { return Date.parse("2026-11-28T00:00:01.000Z"); },
        async getGoalSnapshot() { return makeGoal(); },
        async getTaskContext(taskId) {
          return { task_id: taskId, role: "worker", scope_globs: ["src/**"], start_command: null, has_worker_started: false, has_worker_exited: false };
        },
        artifacts: {
          async putArtifact() { return { sha256: "0".repeat(64), bytes: 0, duplicate: false }; },
          async getArtifact() { return new Uint8Array(0); },
        },
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        scope: { register() {} },
      };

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
                pgid: 7001,
                async release() { order.push("release"); released += 1; },
                async stop() {},
                async wait() { return { exitCode: 0, signal: null, stdout: "", stderr: "", groupEmpty: true }; },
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
        verifyReviewTrust: async () => {
          trustCount += 1;
          order.push(`verifyTrust#${trustCount}`);
          if (trustCount === 2) killArrived = true;
          return { ok: true };
        },
      });

      const res = await revExec.execute(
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
            target_task_ids: ["t_01ARZ3NDEKTSV4RRFFQ69G5FAW"],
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
      );
      expect(released).toBe(0);
      expect(order.lastIndexOf("assertLive")).toBeGreaterThan(order.lastIndexOf("verifyTrust#2"));
      expect(res.kind).toBe("complete");
      if (res.kind === "complete") {
        expect(res.drafts[0]?.payload["outcome"]).toBe("cancelled");
      }
    }
  });

  it("installs supervision BEFORE release(), handles LauncherReleaseTimeoutError with immediate stop(0) + group-empty confirmation", async () => {
    // Case A: abort fires WHILE release() is pending -> stop(0) issued BEFORE release() settles!
    {
      const stopGraces: number[] = [];
      let rejectRelease: ((err: Error) => void) | null = null;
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
              workspace: { rootDir: `/v/${spec.taskId}`, treeDir: `/v/${spec.taskId}/tree`, metaDir: `/v/${spec.taskId}/.cimedic/${spec.outboxId}`, writeConfinement: "none" },
              async dispose() {},
            };
          },
        },
        runner: {
          async start() {
            return {
              handle: {
                pgid: 6101,
                launcherPid: 6100,
                leaderStart: "Fri Nov 28 09:00:00 2026",
                release() {
                  return new Promise<void>((_, rej) => { rejectRelease = rej; });
                },
                async stop(g) {
                  stopGraces.push(g);
                  if (rejectRelease) {
                    const r = rejectRelease;
                    rejectRelease = null;
                    r(new LauncherReleaseTimeoutError());
                  }
                  if (resolveWait) resolveWait({ exitCode: null, signal: "SIGKILL", groupEmptyConfirmed: true });
                },
                async shortenGrace() {},
                wait() {
                  return new Promise((res) => { resolveWait = res; });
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
      });

      const runP = exec.execute(
        {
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
        },
        ctx,
      );

      await new Promise((r) => setTimeout(r, 20));
      expect(rejectRelease).not.toBeNull();

      // Fire abort WHILE release() is still pending -> MUST call stop(0) immediately!
      aborted = true;
      for (const fn of [...abortListeners]) fn();
      const res = await Promise.race([runP, new Promise<"HUNG">((r) => setTimeout(() => r("HUNG"), 500))]);
      expect(res).not.toBe("HUNG");
      expect(stopGraces).toContain(0);
    }

    // Case B: release() rejects with LauncherReleaseTimeoutError while child is unconfirmed -> returns retry(worker_unconfirmed) instead of throwing uncaught!
    {
      const stopGraces: number[] = [];
      let fallbackScanned = false;
      const ctx: ExecContext = {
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
              workspace: { rootDir: `/v/${spec.taskId}`, treeDir: `/v/${spec.taskId}/tree`, metaDir: `/v/${spec.taskId}/.cimedic/${spec.outboxId}`, writeConfinement: "none" },
              async dispose() {},
            };
          },
        },
        runner: {
          async start() {
            return {
              handle: {
                pgid: 6201,
                launcherPid: 6200,
                leaderStart: "Fri Nov 28 09:00:00 2026",
                async release() { throw new LauncherReleaseTimeoutError(); },
                async stop(g) { stopGraces.push(g); },
                async shortenGrace() {},
                async wait() { return { exitCode: null, signal: "SIGKILL", groupEmptyConfirmed: false, launcherExitedAbnormally: true }; },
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
          async scanByOutbox() { fallbackScanned = true; throw new Error("still alive / unreadable"); },
          async scanGroup() { fallbackScanned = true; throw new Error("still alive / unreadable"); },
          async readGroupStats() { return { memberCount: 1, totalCpuSeconds: 0, totalRssMib: 1 }; },
          async isGroupEmpty() { return false; },
          async signalGroup() {},
        },
        runtime: {
          writeReleaseAuth() {},
          hasReleaseAuth() { return true; },
          readWorkerPid() { return { pgid_B: 6201, leader_pid: 6201, leader_start: "Fri Nov 28 09:00:00 2026", outbox_id: OUTBOX_ID }; },
          hasLauncherRecord() { return true; },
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
      });

      const res = await exec.execute(
        {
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
        },
        ctx,
      );
      expect(stopGraces).toContain(0);
      expect(fallbackScanned).toBe(true);
      expect(res.kind).toBe("retry");
      if (res.kind === "retry") expect(res.error).toContain("worker_unconfirmed");
    }
  });

  it("hard deadline (ctx.signal.aborted) escalates to stop(0) EVEN WHEN staleClaimDetected is already true", async () => {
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
        // Post-release: claim becomes stale! Triggers stop(2000)
        return { live: false, kill_requested: false, goal_terminal: false, stop_requested: false };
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
            workspace: { rootDir: `/v/${spec.taskId}`, treeDir: `/v/${spec.taskId}/tree`, metaDir: `/v/${spec.taskId}/.cimedic/${spec.outboxId}`, writeConfinement: "none" },
            async dispose() {},
          };
        },
      },
      runner: {
        async start() {
          return {
            handle: {
              pgid: 6301,
              launcherPid: 6300,
              leaderStart: "Fri Nov 28 09:00:00 2026",
              async release() {},
              async stop(g) {
                stopGraces.push(g);
                if (g === 0 && resolveWait) {
                  resolveWait({ exitCode: null, signal: "SIGKILL", groupEmptyConfirmed: true });
                }
              },
              async shortenGrace() {},
              wait() { return new Promise((res) => { resolveWait = res; }); },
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
      wakePollMs: 20,
    });

    const runP = exec.execute(
      {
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
      },
      ctx,
    );

    await new Promise((r) => setTimeout(r, 40));
    expect(stopGraces).toEqual([2000]);

    // Hard deadline abort MUST override staleClaimDetected branch and send stop(0)!
    aborted = true;
    for (const fn of [...abortListeners]) fn();
    const res = await Promise.race([runP, new Promise<"HUNG">((r) => setTimeout(() => r("HUNG"), 500))]);
    expect(res).not.toBe("HUNG");
    expect(stopGraces).toEqual([2000, 0]);
  });

  it("real launcher.js stop(0) sends SIGKILL directly WITHOUT first sending SIGTERM", async () => {
    const ws = makeTmpWorkspace();
    let stdout = "";
    let resolveReady: (() => void) | null = null;
    const ready = new Promise<void>((r) => { resolveReady = r; });

    const s = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_r2_4_directkill",
      taskId: "t_r2_4",
      outboxId: "o_r2_4_directkill",
      role: "worker",
      command: process.execPath,
      args: [
        "-e",
        'process.on("SIGTERM", () => { process.stdout.write("GOT_SIGTERM\\n"); }); process.stdout.write("READY\\n"); setInterval(() => {}, 1000);',
      ],
      onOutput: (c) => {
        if (c.stream === "stdout") {
          stdout += Buffer.from(c.chunk).toString("utf8");
          if (stdout.includes("READY") && resolveReady) {
            resolveReady();
            resolveReady = null;
          }
        }
      },
    });
    await s.release();
    await Promise.race([ready, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 3000))]);

    await s.stop(0);
    const exit = await s.wait();
    expect(exit.signal).toBe("SIGKILL");
    expect(stdout).not.toContain("GOT_SIGTERM");

    const rows = readLifecycleFromDir(ws.dataDir, "g_r2_4_directkill");
    const signals = rows.filter((r) => r.kind === "signal").map((r) => r.signal);
    expect(signals).toEqual(["SIGKILL"]);
  });
});
