// R2-8 (Auditor1 #8 / Auditor2 C9 / R46, C6-TR-11d[b], C2-PORT-05a[progress-key]):
// Retains the exact pending worker.progress EventDraft (including original tree_hash & changed_files) across a
// disconnect-after-commit even when the workspace mutates to a new tree before the next tick, retrying the exact
// same payload under the same sample_seq/idem_key until confirmed (avoiding C2 IdempotencyConflict), and ONLY then
// sampling and emitting the new tree under sample_seq + 1.
import { describe, expect, it } from "vitest";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import { EXECUTION_IDEM_KEYS } from "../../../src/execution/domain/idempotency.js";
import type { ClaimedCommand, EventDraft, ExecContext, GoalSnapshot } from "../../../src/execution/ports/executor-context.js";

describe("R2-8: R46 worker.progress retains exact pending draft across disconnect-after-commit + tree mutation", () => {
  it("retries original (seq=1, tree=A) after disconnect-after-commit even when tree already mutated to B, then emits (seq=2, tree=B) with zero IdempotencyConflict", async () => {
    const TREE_A = "a".repeat(40);
    const TREE_B = "b".repeat(40);
    let currentTree = TREE_A;
    let currentChangedFiles = 1;

    // Fake C2 store enforcing C2-PORT-05a idempotency key + payload equality
    const committedByKey = new Map<string, { sample_seq: number; tree_hash: string; changed_files: number }>();
    const observedAttempts: Array<{ idem_key: string; sample_seq: number; tree_hash: string; changed_files: number }> = [];
    const conflicts: string[] = [];
    let progressCalls = 0;

    let resolveExit: ((info: { exitCode: number | null; signal: string | null; groupEmptyConfirmed: boolean }) => void) | null = null;
    let resolveThreeAttempts: (() => void) | null = null;
    const threeAttemptsPromise = new Promise<void>((r) => {
      resolveThreeAttempts = r;
    });

    const goal: GoalSnapshot = {
      goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "off-by-one",
        base_commit: "0".repeat(40),
        allowed_scope: ["src/**"],
        manifest_sha256: "f".repeat(64),
      },
      acceptance: { command_id: "test", argv_sha256: "e".repeat(64) },
      limits_snapshot: { worker_timeout_ms: 600_000 },
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
      sandbox_kind: "worktree",
      worker_kind: "mock",
    };

    const ctx: ExecContext = {
      holder: "disp-1",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress(drafts: readonly EventDraft[]) {
        for (const d of drafts) {
          if (d.type !== "worker.progress") continue;
          progressCalls += 1;
          const entry = {
            sample_seq: Number(d.payload["sample_seq"]),
            tree_hash: String(d.payload["tree_hash"]),
            changed_files: Number(d.payload["changed_files"]),
          };
          observedAttempts.push({ idem_key: d.idem_key, ...entry });

          const existing = committedByKey.get(d.idem_key);
          if (existing) {
            if (existing.tree_hash !== entry.tree_hash || existing.changed_files !== entry.changed_files) {
              const msg = `IdempotencyConflict for ${d.idem_key}: committed ${existing.tree_hash}, retried ${entry.tree_hash}`;
              conflicts.push(msg);
              throw new Error(msg);
            }
            // Idempotent duplicate of already-committed observation -> resolves cleanly!
            continue;
          }

          // Commit into DB first...
          committedByKey.set(d.idem_key, entry);
          if (observedAttempts.length >= 3) {
            resolveThreeAttempts?.();
          }

          // ...then on the VERY FIRST progress commit, simulate disconnect AFTER commit while workspace mutates to TREE_B!
          if (progressCalls === 1) {
            currentTree = TREE_B;
            currentChangedFiles = 3;
            throw new Error("ECONNRESET: response lost after DB commit");
          }
        }
      },
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.parse("2026-11-28T00:00:01.000Z"); },
      async getGoalSnapshot() { return goal; },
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
              pgid: 4501,
              launcherPid: 4500,
              leaderStart: "Fri Nov 28 09:00:00 2026",
              async release() {},
              async stop() {},
              async shortenGrace() {},
              wait() {
                return new Promise((res) => { resolveExit = res; });
              },
            },
            async dispose() {},
          };
        },
      },
      vcs: {
        async initIntegrationRepo() {},
        async exportTree() {},
        async computeTreeHash() { return currentTree; },
        async listTree() { return []; },
        async hashFileNoWrite() { return "0".repeat(40); },
        async commitSnapshot() { return { resultCommit: "0".repeat(40), diffText: "", files: [] }; },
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
        countChangedFiles() { return currentChangedFiles; },
        integrationRepoDirForGoal() { return "/v/repo.git"; },
        metaDirForTask() { return "/v/meta"; },
      },
      verifyTrust: async () => ({ ok: true }),
      progressIntervalMs: 15,
      wakePollMs: 100,
    });

    const cmd: ClaimedCommand<Record<string, unknown>> = {
      outbox_id: "o_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      task_id: "t_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      kind: "start_worker",
      payload: { mode: "noop", base: { kind: "fixture", commit: "0".repeat(40) }, scope_globs: ["src/**"], mock_output: null },
      attempts: 1,
      claim_token: "0123456789abcdef0123456789abcdef",
      claimed_at: "2026-11-28T00:00:00.000Z",
      enqueued_event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };

    const runP = exec.execute(cmd, ctx);
    await Promise.race([threeAttemptsPromise, new Promise<void>((r) => setTimeout(r, 2000))]);
    resolveExit?.({ exitCode: 0, signal: null, groupEmptyConfirmed: true });
    await runP;

    expect(conflicts).toEqual([]);
    // Attempt 1: (seq=1, TREE_A, 1) -> committed then lost ACK
    // Attempt 2: MUST retry EXACT SAME (seq=1, TREE_A, 1) even though workspace already mutated to TREE_B!
    // Attempt 3: THEN observes and commits (seq=2, TREE_B, 3)
    const key1 = EXECUTION_IDEM_KEYS.workerProgress("o_01ARZ3NDEKTSV4RRFFQ69G5FAV", 1);
    const key2 = EXECUTION_IDEM_KEYS.workerProgress("o_01ARZ3NDEKTSV4RRFFQ69G5FAV", 2);
    expect(observedAttempts.slice(0, 3)).toEqual([
      { idem_key: key1, sample_seq: 1, tree_hash: TREE_A, changed_files: 1 },
      { idem_key: key1, sample_seq: 1, tree_hash: TREE_A, changed_files: 1 },
      { idem_key: key2, sample_seq: 2, tree_hash: TREE_B, changed_files: 3 },
    ]);
    expect(committedByKey.get(key1)).toEqual({
      sample_seq: 1,
      tree_hash: TREE_A,
      changed_files: 1,
    });
    expect(committedByKey.get(key2)).toEqual({
      sample_seq: 2,
      tree_hash: TREE_B,
      changed_files: 3,
    });
  });
});
