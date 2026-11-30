// R1-C3 (Auditor1 #1 / Auditor2 C1): Fail-closed trust verification & non-bypassable review dynamic gate.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import { createExecutionExecutors } from "../../../src/execution/index.js";
import type { ClaimedCommand, ExecContext, GoalSnapshot } from "../../../src/execution/ports/executor-context.js";
import { createRunReviewExecutor } from "../../../src/review/application/run-review-executor.js";
import { createRunReviewExecutorForTesting } from "../../../src/review/testing.js";

const GOAL_ID = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TASK_ID = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const WORKER_TASK_ID = "t_01ARZ3NDEKTSV4RRFFQ69G5FAW";
const OUTBOX_ID = "o_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const ENQUEUED_EVENT_ID = "e_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const CLAIM_TOKEN = "0123456789abcdef0123456789abcdef";
const BASE_COMMIT = "a".repeat(40);
const HEAD_COMMIT = "b".repeat(40);

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), "cimedic-r1c3-"));
  tmpDirs.push(d);
  return d;
}

afterEach(() => {
  for (const d of tmpDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function makeGoal(): GoalSnapshot {
  return {
    goal_id: GOAL_ID,
    target: {
      kind: "local-fixture",
      origin: "fixture",
      fixture: "shop",
      scenario: "off-by-one",
      base_commit: BASE_COMMIT,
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
      async putArtifact(_g, _k, bytes) { return { sha256: "1".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
      async getArtifact() { return new Uint8Array(0); },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
}

function makeStartCmd(): ClaimedCommand<Record<string, unknown>> {
  return {
    outbox_id: OUTBOX_ID,
    goal_id: GOAL_ID,
    task_id: TASK_ID,
    kind: "start_worker",
    payload: {
      mode: "noop",
      base: { kind: "fixture", commit: BASE_COMMIT },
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
}

function makeReviewCmd(): ClaimedCommand<Record<string, unknown>> {
  return {
    outbox_id: OUTBOX_ID,
    goal_id: GOAL_ID,
    task_id: TASK_ID,
    kind: "run_review",
    payload: {
      base: { kind: "fixture", commit: BASE_COMMIT },
      head: HEAD_COMMIT,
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
  };
}

describe("R1-C3: Fail-closed trust verification & non-bypassable review gate (Auditor1 #1 / Auditor2 C1)", () => {
  it("start_worker fails closed (dead sandbox_unavailable) when verifyTrust is omitted", async () => {
    let released = 0;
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
              pgid: 1001,
              launcherPid: 1000,
              leaderStart: "1764200000000",
              async release() { released += 1; },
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
        async commitSnapshot() { return { resultCommit: BASE_COMMIT, diffText: "", files: [] }; },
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
      // NOTE: verifyTrust intentionally OMITTED!
    });

    const res = await exec.execute(makeStartCmd(), makeCtx());
    expect(res.kind).toBe("dead");
    if (res.kind === "dead") expect(res.error_code).toBe("sandbox_unavailable");
    expect(released).toBe(0);
  });

  it("createExecutionExecutors default wiring fails closed without TRUSTED.lock / verifyTrust", async () => {
    const dataDir = makeTmpDir();
    const bundle = createExecutionExecutors({ dataDir });
    const res = await bundle.start_worker.execute(makeStartCmd(), makeCtx());
    expect(res.kind).toBe("dead");
    if (res.kind === "dead") expect(res.error_code).toBe("sandbox_unavailable");
  });

  it("start_worker re-verifies trust immediately before release and refuses release on drift", async () => {
    let trustCalls = 0;
    let released = 0;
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
              pgid: 1001,
              launcherPid: 1000,
              leaderStart: "1764200000000",
              async release() { released += 1; },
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
        async commitSnapshot() { return { resultCommit: BASE_COMMIT, diffText: "", files: [] }; },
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
        trustCalls += 1;
        // Pass before beginSpawn, drift before release!
        return trustCalls === 1 ? { ok: true } : { ok: false, reason: "tree_mismatch" };
      },
    });

    const res = await exec.execute(makeStartCmd(), makeCtx());
    expect(trustCalls).toBeGreaterThanOrEqual(2);
    expect(released).toBe(0);
    // After beginSpawn, must complete (C2 V2: cannot return dead after intent) as crashed
    expect(res.kind).toBe("complete");
    if (res.kind === "complete") {
      expect(res.drafts[0]?.type).toBe("worker.exited");
      expect(res.drafts[0]?.payload["reason"]).toBe("crashed");
    }
  });

  it("run_review fails closed (dead sandbox_unavailable) when verifyReviewTrust is omitted", async () => {
    let launched = 0;
    const exec = createRunReviewExecutor({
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
          launched += 1;
          throw new Error("should never launch");
        },
      },
      meta: {
        writeReleaseAuth() {},
        hasReleaseAuth() { return false; },
        hasLifecycleStart() { return false; },
        async stopReviewGroupB() { return { confirmedGone: true }; },
        metaDirForReview() { return "/v/rev"; },
      },
      // NOTE: verifyReviewTrust intentionally OMITTED!
    });

    const res = await exec.execute(makeReviewCmd() as unknown as Parameters<typeof exec.execute>[0], makeCtx());
    expect(res.kind).toBe("dead");
    if (res.kind === "dead") expect(res.error_code).toBe("sandbox_unavailable");
    expect(launched).toBe(0);
  });

  it("run_review refuses default dynamic candidate execution & review.passed while R44/R48 remain held, and re-verifies trust before each release when dynamic test runner is enabled", async () => {
    // 1. Default wiring (without explicit verified trusted snapshot runner) MUST refuse dynamic execution / review.passed!
    {
      let launched = 0;
      const exec = createRunReviewExecutor({
        copyPreparer: {
          async prepareCopies() {
            return {
              baseDir: "/v/b",
              headDir: "/v/h",
              changedPaths: ["src/a.ts"],
              diffSecrets: [],
              headTreeFiles: [{ path: "src/a.ts", content: "export const x = 1;\n" }],
              testFilesReplacedFromBase: true,
              async dispose() {},
            };
          },
        },
        commandRunner: {
          async start() {
            launched += 1;
            return {
              handle: {
                pgid: 9001,
                async release() {},
                async stop() {},
                async wait() {
                  return {
                    exitCode: 0,
                    signal: null,
                    stdout: "TAP version 13\n# Subtest: t\nok 1 - t\n1..1\n",
                    stderr: "",
                    groupEmpty: true,
                  };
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

      const res = await exec.execute(makeReviewCmd() as unknown as Parameters<typeof exec.execute>[0], makeCtx());
      expect(launched).toBe(0);
      expect(res.kind).toBe("dead");
      if (res.kind === "dead") expect(res.error_code).toBe("sandbox_unavailable");
    }

    // 2. When dynamic execution is enabled for Stage-2 testing, trust is re-verified BEFORE base and BEFORE head release
    {
      let trustCalls = 0;
      let launchedRuns: string[] = [];
      const exec = createRunReviewExecutorForTesting({
        copyPreparer: {
          async prepareCopies() {
            return {
              baseDir: "/v/b",
              headDir: "/v/h",
              changedPaths: ["src/a.ts"],
              diffSecrets: [],
              headTreeFiles: [{ path: "src/a.ts", content: "export const x = 1;\n" }],
              testFilesReplacedFromBase: true,
              async dispose() {},
            };
          },
        },
        commandRunner: {
          async start(req) {
            return {
              handle: {
                pgid: 9001,
                async release() { launchedRuns.push(req.run); },
                async stop() {},
                async wait() {
                  return {
                    exitCode: req.run === "base" ? 1 : 0,
                    signal: null,
                    stdout: `TAP version 13\n# Subtest: t\n${req.run === "base" ? "not ok" : "ok"} 1 - t\n1..1\n`,
                    stderr: "",
                    groupEmpty: true,
                  };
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
        verifyReviewTrust: async () => {
          trustCalls += 1;
          // Call 1 (before beginSpawn): ok; Call 2 (before base release): ok; Call 3 (before head release): DRIFT!
          return trustCalls <= 2 ? { ok: true } : { ok: false, reason: "snapshot_mismatch" };
        },
      });

      const res = await exec.execute(makeReviewCmd() as unknown as Parameters<typeof exec.execute>[0], makeCtx());
      expect(trustCalls).toBe(3);
      expect(launchedRuns).toEqual(["base"]); // head was NOT released!
      expect(res.kind).toBe("complete");
      if (res.kind === "complete") {
        expect(res.drafts[0]?.type).toBe("review.rejected");
        const checks = res.drafts[0]?.payload["checks"] as Array<{ id: string; detail: string }>;
        expect(checks.find((c) => c.id === "fresh_clone_tests")?.detail).toBe("snapshot verification failed");
      }
    }
  });
});
