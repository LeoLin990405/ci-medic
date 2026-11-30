// R15-05 (Auditor 2 #7, Auditor 1 Imp #1/#2 / C6-SBX-01, C1-CON-15, R44, D-11):
// 1. Both start_worker (deriveRequiredSandbox) and run_review (deriveWorktreeAllowed) MUST delegate to C1's
//    shared-kernel `requiredSandbox`, returning "container" (sandbox_unavailable) whenever `sandbox.container`
//    is missing or true, while preserving C6's `worker.real` and `workCopyVerified` guards.
// 2. `preflightSandbox("worktree")` MUST verify default `<cwd>/fixtures/TRUSTED.lock` readability when
//    `trustedLockPath`, `fixturesRoot`, and `repoRoot` are all omitted (and `<repoRoot>/fixtures/TRUSTED.lock`
//    when `repoRoot` is supplied), failing closed when unreadable or missing.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createStartWorkerExecutor,
  deriveRequiredSandbox,
  preflightSandbox,
  type ClaimedCommand,
  type ExecContext,
  type ProcessControl,
  type StartWorkerPayload,
  type Vcs,
} from "../../../src/execution/index.js";
import { createRunReviewExecutor, type RunReviewPayload } from "../../../src/review/index.js";
import { requiredSandbox } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

const dummyVcs: Vcs = {
  async cloneBare() { throw new Error("must not call vcs on sandbox_unavailable"); },
  async ensureBaseCommit() { throw new Error("must not call vcs"); },
  async createWorktree() { throw new Error("must not call vcs"); },
  async removeWorktree() {},
  async computeTreeHash() { return "a".repeat(40); },
  async commitSnapshot() { throw new Error("must not commit"); },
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
};

function makeCtxWithFlags(flags: Record<string, boolean>, taskRole: "worker" | "reviewer"): ExecContext {
  return {
    holder: "disp-r15-05",
    host_id: "host-a",
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() {
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() { throw new Error("must not beginSpawn when sandbox_unavailable"); },
    async appendProgress() {},
    onWake() { return () => {}; },
    async pause() {},
    async nowMs() { return Date.now(); },
    async getGoalSnapshot() {
      return {
        goal_id: "g_r15_05",
        target: {
          kind: "local-fixture",
          origin: "fixture",
          fixture: "shop",
          scenario: "s1",
          base_commit: "a".repeat(40),
          allowed_scope: ["src/**"],
          manifest_sha256: "b".repeat(64),
        },
        acceptance: {
          command_id: "test",
          argv_sha256: "c".repeat(64),
        },
        limits_snapshot: { worker_timeout_ms: 60_000 },
        flags_snapshot: flags,
        sandbox_kind: "worktree",
        worker_kind: "mock",
      };
    },
    async getTaskContext(taskId: string) {
      return {
        task_id: taskId,
        role: taskRole,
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
}

describe("R15-05: Shared C1 requiredSandbox delegation & worktree preflight default TRUSTED.lock check", () => {
  it("delegates sandbox derivation to C1 requiredSandbox in BOTH deriveRequiredSandbox (start_worker) and run_review, rejecting missing sandbox.container while keeping worker.real & workCopyVerified guards (A2 #7, A1 Imp #2)", async () => {
    // 1. Direct contract parity with C1 requiredSandbox when sandbox.container is omitted
    expect(requiredSandbox({ origin: "fixture" }, {})).toBe("container");
    expect(deriveRequiredSandbox({ origin: "fixture" }, {})).toBe("container");
    expect(deriveRequiredSandbox({ origin: "fixture" }, { "worker.real": false })).toBe("container");
    // Explicit sandbox.container=false allows worktree iff fixture + !worker.real + workCopyVerified
    expect(deriveRequiredSandbox({ origin: "fixture" }, { "sandbox.container": false })).toBe("worktree");
    expect(
      deriveRequiredSandbox({ origin: "fixture" }, { "sandbox.container": false, "worker.real": true }),
    ).toBe("container");
    expect(
      deriveRequiredSandbox({ origin: "fixture", workCopyVerified: false }, { "sandbox.container": false }),
    ).toBe("container");
    expect(deriveRequiredSandbox({ origin: "external" }, { "sandbox.container": false })).toBe("container");

    // 2. start_worker executor rejects missing sandbox.container flag with dead(sandbox_unavailable) & 0 spawns
    const workerExec = createStartWorkerExecutor({
      vcs: dummyVcs,
      sandbox: {
        async prepareWorkspace() { throw new Error("must not prepare workspace"); },
        async disposeWorkspace() {},
      },
      runner: {
        async start() { throw new Error("must not spawn worker"); },
      },
      processControl: emptyPc,
      runtime: {
        writeReleaseAuth() {},
        hasReleaseAuth() { return false; },
        readWorkerPid() { return null; },
        hasLauncherRecord() { return false; },
        writeReadOnlyMockOutput() { return ""; },
        createTranslator() { throw new Error("unused"); },
        async evaluateSnapshot() { throw new Error("unused"); },
        integrationRepoDirForGoal() { return ""; },
        metaDirForTask() { return "/virtual/meta"; },
      },
    });
    const workerCmd: ClaimedCommand<StartWorkerPayload> = {
      outbox_id: "o_r15_05_w",
      goal_id: "g_r15_05",
      task_id: "t_r15_05_w",
      kind: "start_worker",
      payload: {
        mode: "noop",
        base: { kind: "fixture", commit: "a".repeat(40) },
        scope_globs: ["src/**"],
        mock_output: null,
      },
      attempts: 1,
      claim_token: "tok_w",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY71",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };
    const workerRes = await workerExec.execute(workerCmd, makeCtxWithFlags({ "worker.real": false }, "worker"));
    expect(workerRes.kind).toBe("dead");
    if (workerRes.kind === "dead") {
      expect(workerRes.error_code).toBe("sandbox_unavailable");
    }

    // 3. run_review executor ALSO rejects missing sandbox.container flag with dead(sandbox_unavailable) & 0 spawns
    const reviewExec = createRunReviewExecutor({
      copyPreparer: {
        async prepareCopies() { throw new Error("must not prepare review copies"); },
      },
      trustedCommandRunner: {
        async runStage() { throw new Error("must not run trusted stage"); },
      },
      meta: {
        writeReleaseAuth() {},
        hasReleaseAuth() { return false; },
        hasLifecycleStart() { return false; },
        hasLifecycleNotified() { return false; },
        async hasActiveGoalProcess() { return false; },
        async stopReviewGroupB() { return { confirmedGone: true }; },
        metaDirForReview() { return "/virtual/review-meta"; },
      },
    });
    const reviewCmd: ClaimedCommand<RunReviewPayload> = {
      outbox_id: "o_r15_05_r",
      goal_id: "g_r15_05",
      task_id: "t_r15_05_r",
      kind: "run_review",
      payload: {
        base: "a".repeat(40),
        head: "b".repeat(40),
        mode: "step",
        plan_version: 1,
        target_task_ids: ["t_r15_05_w"],
      },
      attempts: 1,
      claim_token: "tok_r",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY72",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };
    const reviewRes = await reviewExec.execute(reviewCmd, makeCtxWithFlags({ "worker.real": false }, "worker"));
    expect(reviewRes.kind).toBe("dead");
    if (reviewRes.kind === "dead") {
      expect(reviewRes.error_code).toBe("sandbox_unavailable");
    }
  });

  it("preflightSandbox('worktree') checks default <cwd>/fixtures/TRUSTED.lock when lock paths are omitted and checks <repoRoot>/fixtures/TRUSTED.lock when repoRoot is passed (A1 Imp #1)", () => {
    const emptyRepo = makeTmpDir("cimedic-r15-05-preflight-");
    const dataDir = makeTmpDir("cimedic-r15-05-data-");
    const origCwd = process.cwd();

    try {
      process.chdir(emptyRepo);
      // 1. Omitting trustedLockPath, fixturesRoot, AND repoRoot MUST check <cwd>/fixtures/TRUSTED.lock and fail when missing!
      const missingDefault = preflightSandbox("worktree", { dataDir, requireSeatbelt: false });
      expect(missingDefault.ok).toBe(false);
      if (!missingDefault.ok) {
        expect(missingDefault.reason).toContain("TRUSTED.lock");
      }

      // 2. Explicit repoRoot without fixtures/TRUSTED.lock MUST also fail!
      const missingRepoRoot = preflightSandbox("worktree", {
        dataDir,
        repoRoot: emptyRepo,
        requireSeatbelt: false,
      });
      expect(missingRepoRoot.ok).toBe(false);
      if (!missingRepoRoot.ok) {
        expect(missingRepoRoot.reason).toContain("TRUSTED.lock");
      }

      // 3. Creating readable <cwd>/fixtures/TRUSTED.lock makes default preflight pass!
      fs.mkdirSync(path.join(emptyRepo, "fixtures"), { recursive: true });
      fs.writeFileSync(path.join(emptyRepo, "fixtures", "TRUSTED.lock"), JSON.stringify({ entries: [] }), "utf8");
      const okDefault = preflightSandbox("worktree", { dataDir, requireSeatbelt: false });
      expect(okDefault.ok).toBe(true);
    } finally {
      process.chdir(origCwd);
    }
  });
});
