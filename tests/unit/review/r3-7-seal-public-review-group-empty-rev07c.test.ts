// Canon TDD R3-7: Seal public createRunReviewExecutor against allowUnverifiedTestRunnerForTesting bypass,
// enforce explicit ReviewCommandOutcome.groupEmpty confirmation on cancel/timeout/completion, and
// wire REV-07c[a] disp.after_os_spawn pause hook after commandRunner.start() and before trust recheck
// (A1 #7 / A1 Imp #2 / A2 Imp #1).
import { describe, expect, it } from "vitest";
import * as executionPublic from "../../../src/execution/index.js";
import * as reviewPublic from "../../../src/review/index.js";
import * as reviewTesting from "../../../src/review/testing.js";
import type { ClaimedCommand, ExecContext, GoalSnapshot } from "../../../src/execution/index.js";
import type { RunReviewExecutorDeps, RunReviewPayload } from "../../../src/review/index.js";

const BASE_COMMIT = "a".repeat(40);
const HEAD_COMMIT = "b".repeat(40);

function makeGoal(): GoalSnapshot {
  return {
    goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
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
    limits_snapshot: { worker_timeout_ms: 600_000, review_timeout_ms: 300_000, guard_output_bytes_max: 4194304 },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };
}

function makeCmd(): ClaimedCommand<RunReviewPayload> {
  return {
    outbox_id: "o_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    kind: "run_review",
    goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    task_id: "t_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    claim_token: "c".repeat(32),
    attempts: 1,
    claimed_at: "2026-11-28T04:00:00.000Z",
    enqueued_event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    goal_kill_requested: false,
    goal_terminal: false,
    payload: {
      task_id: "t_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      base: { kind: "fixture", commit: BASE_COMMIT },
      head: HEAD_COMMIT,
      mode: "step",
      plan_version: 0,
      target_task_ids: ["t_worker_1"],
    },
  };
}

function makeCtx(overrides?: Partial<ExecContext>): ExecContext {
  return {
    holder: "disp-rev",
    host_id: "host-rev",
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() {
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() {
      return { ok: true };
    },
    async appendProgress() {},
    onWake() {
      return () => {};
    },
    async pause() {},
    async nowMs() {
      return Date.parse("2026-11-28T04:00:01.000Z");
    },
    async getGoalSnapshot() {
      return makeGoal();
    },
    async getTaskContext() {
      return {
        task_id: "t_worker_1",
        role: "worker",
        scope_globs: ["src/**"],
        has_worker_started: true,
        has_worker_exited: true,
        start_command: null,
      };
    },
    artifacts: {
      async putArtifact() {
        return { sha256: "1".repeat(64), bytes: 0, duplicate: false };
      },
      async getArtifact() {
        return new Uint8Array(0);
      },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
    ...overrides,
  };
}

function makeBaseDeps(overrides?: Partial<RunReviewExecutorDeps>): RunReviewExecutorDeps {
  return {
    copyPreparer: {
      async prepareCopies() {
        return {
          baseDir: "/v/base",
          headDir: "/v/head",
          changedPaths: ["src/cart.ts"],
          diffSecrets: [],
          headTreeFiles: [{ path: "src/cart.ts", content: "export const x = 2;\n" }],
          testFilesReplacedFromBase: true,
          async dispose() {},
        };
      },
    },
    commandRunner: {
      async start() {
        return {
          handle: {
            pgid: 8001,
            async release() {},
            async stop() {},
            async wait() {
              return {
                exitCode: 0,
                signal: null,
                stdout: "TAP version 13\n1..1\nok 1 - test\n",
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
      hasReleaseAuth() {
        return false;
      },
      hasLifecycleStart() {
        return false;
      },
      hasLifecycleNotified() {
        return false;
      },
      async stopReviewGroupB() {
        return { confirmedGone: true };
      },
      metaDirForReview() {
        return "/v/rev/meta";
      },
    },
    async verifyReviewTrust() {
      return { ok: true };
    },
    ...overrides,
  };
}

describe("R3-7: Public review bypass sealing, explicit groupEmpty check, and REV-07c[a] pause hook", () => {
  it("public createRunReviewExecutor rejects Stage 2 even if allowUnverifiedTestRunnerForTesting is sneaked in, while testing.ts exposes test-only factory", async () => {
    let runnerStartCalls = 0;
    const sneakedDeps = {
      ...makeBaseDeps({
        commandRunner: {
          async start() {
            runnerStartCalls += 1;
            throw new Error("public createRunReviewExecutor MUST NEVER start unverified runner!");
          },
        },
      }),
      allowUnverifiedTestRunnerForTesting: true,
    } as unknown as RunReviewExecutorDeps;

    const exec = reviewPublic.createRunReviewExecutor(sneakedDeps);
    const res = await exec.execute(makeCmd(), makeCtx());
    expect(res.kind).toBe("dead");
    if (res.kind === "dead") {
      expect(res.error_code).toBe("sandbox_unavailable");
    }
    expect(runnerStartCalls).toBe(0);

    // Public entries must NOT export the testing factory; only review/testing.ts does
    expect((reviewPublic as Record<string, unknown>)["createRunReviewExecutorForTesting"]).toBeUndefined();
    expect((executionPublic as Record<string, unknown>)["createRunReviewExecutorForTesting"]).toBeUndefined();
    expect(typeof (reviewTesting as Record<string, unknown>)["createRunReviewExecutorForTesting"]).toBe("function");
  });

  it("review wait() groupEmpty=false forces independent stopReviewGroupB confirmation before returning cancelled/timeout/passed", async () => {
    const createForTesting = (reviewTesting as Record<string, unknown>)["createRunReviewExecutorForTesting"] as
      | ((deps: RunReviewExecutorDeps) => ReturnType<typeof reviewPublic.createRunReviewExecutor>)
      | undefined;
    expect(typeof createForTesting).toBe("function");
    if (!createForTesting) return;

    // 1. Timeout with groupEmpty=false and fallback stopReviewGroupB unable to confirm -> MUST retry (unconfirmed), NEVER emit review.rejected(timeout)!
    let fallbackStopCalls = 0;
    const execUnconfirmedTimeout = createForTesting(
      makeBaseDeps({
        commandRunner: {
          async start() {
            return {
              handle: {
                pgid: 8010,
                async release() {},
                async stop() {},
                async wait() {
                  return {
                    exitCode: null,
                    signal: "SIGKILL",
                    stdout: "",
                    stderr: "",
                    timedOut: true,
                    groupEmpty: false,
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
          hasLifecycleNotified() { return false; },
          async stopReviewGroupB() {
            fallbackStopCalls += 1;
            return { confirmedGone: false };
          },
          metaDirForReview() { return "/v/rev/meta"; },
        },
      }),
    );

    const resUnconfirmed = await execUnconfirmedTimeout.execute(makeCmd(), makeCtx());
    expect(fallbackStopCalls).toBe(1);
    expect(resUnconfirmed.kind).toBe("retry");

    // 2. Normal exit with groupEmpty=false and fallback unable to confirm -> MUST retry, NEVER emit review.passed!
    let fallbackNormalCalls = 0;
    const execUnconfirmedNormal = createForTesting(
      makeBaseDeps({
        commandRunner: {
          async start() {
            return {
              handle: {
                pgid: 8011,
                async release() {},
                async stop() {},
                async wait() {
                  return {
                    exitCode: 0,
                    signal: null,
                    stdout: "TAP version 13\n1..1\nok 1 - test\n",
                    stderr: "",
                    groupEmpty: false,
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
          hasLifecycleNotified() { return false; },
          async stopReviewGroupB() {
            fallbackNormalCalls += 1;
            return { confirmedGone: false };
          },
          metaDirForReview() { return "/v/rev/meta"; },
        },
      }),
    );

    const resNormal = await execUnconfirmedNormal.execute(makeCmd(), makeCtx());
    expect(fallbackNormalCalls).toBe(1);
    expect(resNormal.kind).toBe("retry");
  });

  it("C6-REV-07c [a]: pauses at disp.after_os_spawn strictly AFTER commandRunner.start() and BEFORE trust recheck & assertLive, cancelling with zero releases on kill", async () => {
    const createForTesting = (reviewTesting as Record<string, unknown>)["createRunReviewExecutorForTesting"] as
      | ((deps: RunReviewExecutorDeps) => ReturnType<typeof reviewPublic.createRunReviewExecutor>)
      | undefined;
    expect(typeof createForTesting).toBe("function");
    if (!createForTesting) return;

    const trace: string[] = [];
    let killRequested = false;
    let releaseCalls = 0;
    let stopCalls = 0;

    const exec = createForTesting(
      makeBaseDeps({
        commandRunner: {
          async start() {
            trace.push("commandRunner.start");
            return {
              handle: {
                pgid: 8020,
                async release() {
                  releaseCalls += 1;
                },
                async stop() {
                  stopCalls += 1;
                },
                async wait() {
                  return { exitCode: 0, signal: null, stdout: "", stderr: "", groupEmpty: true };
                },
              },
              async dispose() {},
            };
          },
        },
        async verifyReviewTrust(_goal, _b, _h, cwd) {
          if (cwd) trace.push("verifyReviewTrust:preRelease");
          return { ok: true };
        },
      }),
    );

    const ctx = makeCtx({
      async pause(point) {
        trace.push(`pause:${point}`);
        if (point === "disp.after_os_spawn") {
          // Kill arrives while paused at REV-07c[a]
          killRequested = true;
        }
      },
      async assertLive() {
        trace.push("assertLive");
        return { live: true, kill_requested: killRequested, goal_terminal: false, stop_requested: false };
      },
    });

    const res = await exec.execute(makeCmd(), ctx);
    expect(res.kind).toBe("complete");
    if (res.kind === "complete") {
      expect(res.drafts[0]?.type).toBe("review.rejected");
      expect(res.drafts[0]?.payload["outcome"]).toBe("cancelled");
    }
    expect(releaseCalls).toBe(0);
    expect(stopCalls).toBeGreaterThanOrEqual(1);

    const startIdx = trace.indexOf("commandRunner.start");
    const pauseIdx = trace.indexOf("pause:disp.after_os_spawn");
    const trustIdx = trace.indexOf("verifyReviewTrust:preRelease");
    const liveIdx = trace.indexOf("assertLive");
    expect(startIdx).toBeGreaterThanOrEqual(0);
    expect(pauseIdx).toBeGreaterThan(startIdx);
    expect(trustIdx).toBeGreaterThan(pauseIdx);
    expect(liveIdx).toBeGreaterThan(trustIdx);
  });
});
