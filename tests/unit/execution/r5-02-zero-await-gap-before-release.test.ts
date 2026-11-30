// R5-02 (A1 #3 / R47 / design D-1 / C6-TR-01/02/07 / C6-REV-07):
// Zero normal awaits (e.g. ctx.nowMs()) may run between locked assertLive({ lock: true }) and release()
// in BOTH start_worker and run_review (preserving only spec-defined disp.between_recheck_and_release).
// Abort / local deadline triggered before release MUST prevent writeReleaseAuth and release() synchronously.
import { describe, expect, it } from "vitest";
import { createFakeWorkerRunner } from "../../../src/execution/adapters/fakes/fake-worker-runner.js";
import { createOutputTranslator } from "../../../src/execution/adapters/worker/output-translator.js";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import type {
  ClaimedCommand,
  ExecContext,
  GoalSnapshot,
  LivenessSnapshot,
} from "../../../src/execution/ports/executor-context.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import type { ExecutionRuntimePort } from "../../../src/execution/ports/runtime.js";
import type { Sandbox } from "../../../src/execution/ports/sandbox.js";
import type { Vcs } from "../../../src/execution/ports/vcs.js";
import type {
  ReviewCommandOutcome,
  ReviewCommandRunner,
  ReviewCopyPreparer,
  ReviewMetaPort,
} from "../../../src/review/ports/review-runtime.js";
import { createRunReviewExecutorForTesting } from "../../../src/review/testing.js";

const GOOD_BASE_TAP = [
  "TAP version 13",
  "# Subtest: cart",
  "    # Subtest: adds items",
  "    not ok 1 - adds items",
  "    1..1",
  "ok 1 - cart",
  "1..1",
].join("\n");

const GOOD_HEAD_TAP = [
  "TAP version 13",
  "# Subtest: cart",
  "    # Subtest: adds items",
  "    ok 1 - adds items",
  "    1..1",
  "ok 1 - cart",
  "1..1",
].join("\n");

function makeGoal(): GoalSnapshot {
  return {
    goal_id: "g_r5_02",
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
    limits_snapshot: { worker_timeout_ms: 600_000, review_timeout_ms: 60_000 },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };
}

function makeStartCmd(claimedAt = "2026-11-28T00:00:00.000Z"): ClaimedCommand {
  return {
    outbox_id: "o_r5_02_worker",
    goal_id: "g_r5_02",
    task_id: "t_r5_02_worker",
    kind: "start_worker",
    payload: {
      mode: "noop",
      base: { kind: "fixture", commit: "a".repeat(40) },
      scope_globs: ["src/**"],
    },
    attempts: 1,
    claim_token: "tok",
    claimed_at: claimedAt,
    enqueued_event_id: "e_r5_02_worker",
    goal_kill_requested: false,
    goal_terminal: false,
    spawn_intent_at: null,
    spawn_host: null,
  };
}

function makeReviewCmd(claimedAt = "2026-11-28T00:00:00.000Z"): ClaimedCommand<{
  readonly target_task_ids: readonly string[];
  readonly mode: "single" | "integrated";
  readonly plan_version: number;
  readonly base: string;
  readonly head: string;
}> {
  return {
    outbox_id: "o_r5_02_review",
    goal_id: "g_r5_02",
    task_id: "t_r5_02_review",
    kind: "run_review",
    payload: {
      target_task_ids: ["t_r5_02_worker"],
      mode: "single",
      plan_version: 1,
      base: "a".repeat(40),
      head: "d".repeat(40),
    },
    attempts: 1,
    claim_token: "tok",
    claimed_at: claimedAt,
    enqueued_event_id: "e_r5_02_review",
    goal_kill_requested: false,
    goal_terminal: false,
    spawn_intent_at: null,
    spawn_host: null,
  };
}

function makeAbortSignalController() {
  let aborted = false;
  const listeners = new Set<() => void>();
  return {
    signal: {
      get aborted() {
        return aborted;
      },
      addEventListener(_type: "abort", fn: () => void) {
        listeners.add(fn);
      },
      removeEventListener(_type: "abort", fn: () => void) {
        listeners.delete(fn);
      },
    },
    abort() {
      aborted = true;
      for (const fn of [...listeners]) fn();
    },
  };
}

describe("R5-02: Zero normal await gap between locked assertLive({ lock: true }) and release() (A1 #3)", () => {
  it("start_worker executes ZERO ctx.nowMs() calls between assertLive({ lock: true }) and release()", async () => {
    const timeline: string[] = [];
    const baseRunner = createFakeWorkerRunner({ exitCode: 0 });
    const runner: typeof baseRunner = {
      ...baseRunner,
      async start(req) {
        const started = await baseRunner.start(req);
        return {
          ...started,
          handle: {
            ...started.handle,
            async release() {
              timeline.push("release");
              return started.handle.release();
            },
          },
        };
      },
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
      async prepare() {
        return {
          workspace: { treeDir: "/tmp/t", metaDir: "/tmp/m", tempDir: "/tmp/tmp", writeConfinement: "none" },
          async dispose() {},
        };
      },
    };
    const processControl: ProcessControl = {
      async scanByOutbox() { return []; },
      async scanGroup() { return []; },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty() { return true; },
      async signalGroup() {},
    };
    const runtime: ExecutionRuntimePort = {
      writeReleaseAuth() { timeline.push("writeReleaseAuth"); },
      hasReleaseAuth() { return false; },
      readWorkerPid() { return null; },
      hasLauncherRecord() { return false; },
      writeReadOnlyMockOutput() { return ""; },
      createTranslator() {
        return createOutputTranslator({ knownSecrets: [] });
      },
      async evaluateSnapshot() { return { scopeOk: true, outOfScope: [], entries: [] }; },
      integrationRepoDirForGoal() { return "/tmp/repo"; },
      metaDirForTask() { return "/tmp/m"; },
    };

    const executor = createStartWorkerExecutor({
      sandbox,
      runner,
      vcs,
      processControl,
      runtime,
      verifyTrust: async () => ({ ok: true }),
    });

    const sigCtrl = makeAbortSignalController();
    const ctx: ExecContext = {
      holder: "disp",
      host_id: "host-a",
      signal: sigCtrl.signal,
      async assertLive(opts): Promise<LivenessSnapshot> {
        if (opts?.lock) timeline.push("assertLive:locked");
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause(name) { timeline.push(`pause:${name}`); },
      async nowMs() {
        timeline.push("nowMs");
        return Date.parse("2026-11-28T00:00:05.000Z");
      },
      async getGoalSnapshot() { return makeGoal(); },
      async getTaskContext() {
        return {
          task_id: "t_r5_02_worker",
          role: "worker",
          scope_globs: ["src/**"],
          start_command: null,
          has_worker_started: true,
          has_worker_exited: true,
        };
      },
      artifacts: {
        async putArtifact() { return { sha256: "e".repeat(64), bytes: 0, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const res = await executor.execute(makeStartCmd(), ctx);
    expect(res.kind).toBe("complete");

    const lockedIdx = timeline.indexOf("assertLive:locked");
    const releaseIdx = timeline.indexOf("release");
    expect(lockedIdx).toBeGreaterThan(-1);
    expect(releaseIdx).toBeGreaterThan(lockedIdx);
    const between = timeline.slice(lockedIdx + 1, releaseIdx);
    // ONLY spec pause point and synchronous writeReleaseAuth are permitted — ZERO nowMs() awaits!
    expect(between.filter((e) => e === "nowMs")).toEqual([]);
    expect(between).toEqual(["pause:disp.between_recheck_and_release", "writeReleaseAuth"]);
  });

  it("start_worker aborts BEFORE writeReleaseAuth and release() when ctx.signal aborts during disp.between_recheck_and_release", async () => {
    const runner = createFakeWorkerRunner({ exitCode: 0 });
    let authWrites = 0;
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
      async prepare() {
        return {
          workspace: { treeDir: "/tmp/t", metaDir: "/tmp/m", tempDir: "/tmp/tmp", writeConfinement: "none" },
          async dispose() {},
        };
      },
    };
    const processControl: ProcessControl = {
      async scanByOutbox() { return []; },
      async scanGroup() { return []; },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty() { return true; },
      async signalGroup() {},
    };
    const runtime: ExecutionRuntimePort = {
      writeReleaseAuth() { authWrites += 1; },
      hasReleaseAuth() { return false; },
      readWorkerPid() { return null; },
      hasLauncherRecord() { return false; },
      writeReadOnlyMockOutput() { return ""; },
      createTranslator() {
        return createOutputTranslator({ knownSecrets: [] });
      },
      async evaluateSnapshot() { return { scopeOk: true, outOfScope: [], entries: [] }; },
      integrationRepoDirForGoal() { return "/tmp/repo"; },
      metaDirForTask() { return "/tmp/m"; },
    };

    const executor = createStartWorkerExecutor({
      sandbox,
      runner,
      vcs,
      processControl,
      runtime,
      verifyTrust: async () => ({ ok: true }),
    });

    const sigCtrl = makeAbortSignalController();
    const ctx: ExecContext = {
      holder: "disp",
      host_id: "host-a",
      signal: sigCtrl.signal,
      async assertLive(): Promise<LivenessSnapshot> {
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause(name) {
        if (name === "disp.between_recheck_and_release") {
          sigCtrl.abort();
        }
      },
      async nowMs() { return Date.parse("2026-11-28T00:00:05.000Z"); },
      async getGoalSnapshot() { return makeGoal(); },
      async getTaskContext() {
        return {
          task_id: "t_r5_02_worker",
          role: "worker",
          scope_globs: ["src/**"],
          start_command: null,
          has_worker_started: true,
          has_worker_exited: true,
        };
      },
      artifacts: {
        async putArtifact() { return { sha256: "e".repeat(64), bytes: 0, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const res = await executor.execute(makeStartCmd(), ctx);
    expect(authWrites).toBe(0);
    expect(runner.releasedCount).toBe(0);
    expect(res.kind).toBe("complete");
    if (res.kind === "complete") {
      expect(res.drafts[0]?.type).toBe("worker.exited");
      expect(res.drafts[0]?.payload["reason"]).toBe("timeout");
    }
  });

  it("run_review executes ZERO ctx.nowMs() between assertLive({ lock: true }) and release(), and aborts before release on pre-release signal abort", async () => {
    const timeline: string[] = [];
    let releasedStages: string[] = [];
    let authWrites = 0;

    const copyPreparer: ReviewCopyPreparer = {
      async prepareCopies() {
        return {
          baseDir: "/tmp/base",
          headDir: "/tmp/head",
          changedPaths: ["src/cart.ts"],
          diffSecrets: [],
          headTreeFiles: [{ path: "src/cart.ts", content: "export const ok = true;\n" }],
          testFilesReplacedFromBase: true,
          async dispose() {},
        };
      },
    };
    const meta: ReviewMetaPort = {
      writeReleaseAuth(_dir, run) {
        authWrites += 1;
        timeline.push(`writeReleaseAuth:${run}`);
      },
      hasReleaseAuth() { return false; },
      hasLifecycleStart() { return false; },
      async stopReviewGroupB() { return { confirmedGone: true }; },
      metaDirForReview() { return "/tmp/review-meta"; },
    };
    const commandRunner: ReviewCommandRunner = {
      async start(req) {
        const outcome: ReviewCommandOutcome = {
          exitCode: req.run === "base" ? 1 : 0,
          signal: null,
          stdout: req.run === "base" ? GOOD_BASE_TAP : GOOD_HEAD_TAP,
          stderr: "",
          groupEmpty: true,
        };
        return {
          handle: {
            pgid: 9001,
            async release() {
              releasedStages.push(req.run);
              timeline.push(`release:${req.run}`);
            },
            async stop() { return true; },
            async wait() { return outcome; },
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
    });

    // Case 1: Happy path — ZERO nowMs() between assertLive:locked and release for BOTH base & head
    const sig1 = makeAbortSignalController();
    const res1 = await executor.execute(makeReviewCmd(), {
      holder: "disp",
      host_id: "host-a",
      signal: sig1.signal,
      async assertLive(opts) {
        if (opts?.lock) timeline.push("assertLive:locked");
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause(name) { timeline.push(`pause:${name}`); },
      async nowMs() {
        timeline.push("nowMs");
        return Date.parse("2026-11-28T00:00:05.000Z");
      },
      async getGoalSnapshot() { return makeGoal(); },
      async getTaskContext() {
        return {
          task_id: "t_r5_02_worker",
          role: "worker",
          scope_globs: ["src/**"],
          start_command: null,
          has_worker_started: true,
          has_worker_exited: true,
        };
      },
      artifacts: {
        async putArtifact() { return { sha256: "e".repeat(64), bytes: 0, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    });
    expect(res1.kind).toBe("complete");
    expect(releasedStages).toEqual(["base", "head"]);

    const firstLock = timeline.indexOf("assertLive:locked");
    const firstRel = timeline.indexOf("release:base");
    expect(timeline.slice(firstLock + 1, firstRel)).toEqual([
      "pause:disp.between_recheck_and_release",
      "writeReleaseAuth:base",
    ]);
    const secondLock = timeline.indexOf("assertLive:locked", firstRel + 1);
    const secondRel = timeline.indexOf("release:head");
    expect(timeline.slice(secondLock + 1, secondRel)).toEqual([
      "pause:disp.between_recheck_and_release",
      "writeReleaseAuth:head",
    ]);

    // Case 2: ctx.signal aborts during disp.between_recheck_and_release -> 0 writeReleaseAuth, 0 releases!
    releasedStages = [];
    authWrites = 0;
    const sig2 = makeAbortSignalController();
    const res2 = await executor.execute(makeReviewCmd(), {
      holder: "disp",
      host_id: "host-a",
      signal: sig2.signal,
      async assertLive() {
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause(name) {
        if (name === "disp.between_recheck_and_release") sig2.abort();
      },
      async nowMs() { return Date.parse("2026-11-28T00:00:05.000Z"); },
      async getGoalSnapshot() { return makeGoal(); },
      async getTaskContext() {
        return {
          task_id: "t_r5_02_worker",
          role: "worker",
          scope_globs: ["src/**"],
          start_command: null,
          has_worker_started: true,
          has_worker_exited: true,
        };
      },
      artifacts: {
        async putArtifact() { return { sha256: "e".repeat(64), bytes: 0, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    });
    expect(authWrites).toBe(0);
    expect(releasedStages).toEqual([]);
    expect(res2.kind).toBe("complete");
    if (res2.kind === "complete") {
      expect(res2.drafts[0]?.type).toBe("review.rejected");
      expect(res2.drafts[0]?.payload["outcome"]).toBe("timeout");
    }
  });
});
