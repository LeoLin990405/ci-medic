// Canon TDD R3-6: Separate Goal original base_commit from Step-2 integration cmd.base.commit
// (C6-INT-02b / C6-MOCK-01a [step2-integrated]) and reject R51 held modes (patch / slow_progress)
// BEFORE beginSpawn with dead(sandbox_unavailable) (A1 #6 / A2 C7 / A2 C9).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createExecutionExecutors } from "../../../src/execution/index.js";
import type { ClaimedCommand, EventDraft, ExecContext, GoalSnapshot } from "../../../src/execution/ports/executor-context.js";

const tmpDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

const GIT_ENV = {
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_NAME: "T",
  GIT_AUTHOR_EMAIL: "t@local",
  GIT_COMMITTER_NAME: "T",
  GIT_COMMITTER_EMAIL: "t@local",
  PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
};

function git(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, { cwd, encoding: "utf8", env: GIT_ENV });
  if (res.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  return res.stdout.trim();
}

function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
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

function buildMultiCommitFixtureEnv(mockMode: "noop" | "patch" | "slow_progress") {
  const repoRoot = makeTmpDir("cimedic-r3-6-repo-");
  const dataDir = makeTmpDir("cimedic-r3-6-data-");
  const fixturesRoot = path.join(repoRoot, "fixtures");
  const fixtureDir = path.join(fixturesRoot, "shop");
  fs.mkdirSync(path.join(fixtureDir, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(fixtureDir, "mocks"), { recursive: true });

  // Commit A: original fixture base_commit
  const srcRepo = makeTmpDir("cimedic-r3-6-src-");
  git(srcRepo, ["init", "--quiet"]);
  fs.mkdirSync(path.join(srcRepo, "src"), { recursive: true });
  fs.writeFileSync(path.join(srcRepo, "src", "cart.ts"), "export const total = 1;\n");
  git(srcRepo, ["add", "-A"]);
  git(srcRepo, ["commit", "-m", "commit-A-base"]);
  const baseCommit = git(srcRepo, ["rev-parse", "HEAD"]);
  const baseTree = git(srcRepo, ["rev-parse", "HEAD^{tree}"]);

  // Commit B: Step-1 accepted integration commit (registered in trusted_trees!)
  fs.writeFileSync(path.join(srcRepo, "src", "cart.ts"), "export const total = 2; // step1\n");
  git(srcRepo, ["add", "-A"]);
  git(srcRepo, ["commit", "-m", "commit-B-step1-integrated"]);
  const integratedCommit = git(srcRepo, ["rev-parse", "HEAD"]);
  const integratedTree = git(srcRepo, ["rev-parse", "HEAD^{tree}"]);

  // Commit C: Unregistered commit (NOT in trusted_trees!)
  fs.writeFileSync(path.join(srcRepo, "src", "cart.ts"), "export const total = 999; // untrusted\n");
  git(srcRepo, ["add", "-A"]);
  git(srcRepo, ["commit", "-m", "commit-C-unregistered"]);
  const unregisteredCommit = git(srcRepo, ["rev-parse", "HEAD"]);

  // Clone bare with all 3 commits into <dataDir>/repos/<GOAL_ID>.git
  const bareRepo = path.join(dataDir, "repos", `${GOAL_ID}.git`);
  fs.mkdirSync(path.dirname(bareRepo), { recursive: true });
  spawnSync("git", ["clone", "--bare", "--quiet", srcRepo, bareRepo], { env: GIT_ENV });

  // Manifest + mock descriptor
  fs.mkdirSync(path.join(fixtureDir, "patches"), { recursive: true });
  fs.writeFileSync(path.join(fixtureDir, "patches", "noop.patch"), "", "utf8");
  const scriptFile = path.join(fixtureDir, "scripts", "setup.sh");
  fs.writeFileSync(scriptFile, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
  const mockFile = path.join(fixtureDir, "mocks", `${mockMode}.json`);
  fs.writeFileSync(mockFile, JSON.stringify({ mode: mockMode, patch: "patches/noop.patch" }));

  const acceptanceArgv = ["node", "--test", "tests/*.test.js"];
  const manifestObj = {
    name: "shop",
    allowed_scope: ["src/**"],
    acceptance: { command_id: "test", argv: acceptanceArgv, report: "tap" },
    scenarios: [
      {
        id: "off-by-one",
        prd_scenario: "PRD-S1",
        base_commit: baseCommit,
        description: "Multi-step integration fixture",
        flags: {
          "worker.real": false,
          "sandbox.container": false,
          "review.llm": false,
          "trigger.github": false,
          "workflow.large": false,
          "telemetry.otlp": false,
        },
        script: "scripts/setup.sh",
        mock: `mocks/${mockMode}.json`,
        expected: { state: "finished", outcome: "passed", stop_reason: null },
      },
    ],
  };
  const manifestText = JSON.stringify(manifestObj, null, 2);
  fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), manifestText, "utf8");
  const manifestSha = sha256(manifestText);
  const argvSha = sha256(JSON.stringify(acceptanceArgv));

  const trustedLockPath = path.join(fixturesRoot, "TRUSTED.lock");
  fs.writeFileSync(
    trustedLockPath,
    JSON.stringify(
      {
        entries: [
          {
            name: "shop",
            manifest_sha256: manifestSha,
            scenarios: [
              {
                id: "off-by-one",
                base_commit: baseCommit,
                base_tree: baseTree,
                trusted_trees: [integratedTree],
              },
            ],
          },
        ],
      },
      null,
      2,
    ),
    "utf8",
  );

  const goal: GoalSnapshot = {
    goal_id: GOAL_ID,
    target: {
      kind: "local-fixture",
      origin: "fixture",
      fixture: "shop",
      scenario: "off-by-one",
      base_commit: baseCommit,
      allowed_scope: ["src/**"],
      manifest_sha256: manifestSha,
    },
    acceptance: { command_id: "test", argv_sha256: argvSha },
    limits_snapshot: { worker_timeout_ms: 60_000, guard_output_bytes_max: 4194304 },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };

  return {
    repoRoot,
    dataDir,
    fixturesRoot,
    trustedLockPath,
    baseCommit,
    integratedCommit,
    unregisteredCommit,
    goal,
  };
}

function makeCtx(
  goal: GoalSnapshot,
  counters: { beginSpawn: number; progress: EventDraft[] },
): ExecContext {
  return {
    holder: "disp-r3-6",
    host_id: "host-r3-6",
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() {
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() {
      counters.beginSpawn += 1;
      return { ok: true };
    },
    async appendProgress(drafts) {
      counters.progress.push(...drafts);
    },
    onWake() {
      return () => {};
    },
    async pause() {},
    async nowMs() {
      return Date.now();
    },
    async getGoalSnapshot() {
      return goal;
    },
    async getTaskContext() {
      return null;
    },
    artifacts: {
      async putArtifact(_g, _k, bytes) {
        return { sha256: sha256(Buffer.from(bytes).toString("utf8")), bytes: bytes.byteLength, duplicate: false };
      },
      async getArtifact() {
        return new Uint8Array(0);
      },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
}

describe("R3-6: Separate Goal base_commit vs Step-2 integration cmd.base.commit, and reject R51 held modes pre-spawn", () => {
  it("C6-INT-02b / C6-MOCK-01a [step2-integrated]: public createExecutionExecutors accepts registered trusted_trees integration commit and exports it", async () => {
    const env = buildMultiCommitFixtureEnv("noop");
    const counters = { beginSpawn: 0, progress: [] as EventDraft[] };
    const bundle = createExecutionExecutors({
      dataDir: env.dataDir,
      repoRoot: env.repoRoot,
      fixturesRoot: env.fixturesRoot,
      trustedLockPath: env.trustedLockPath,
      useSeatbelt: false,
    });

    const cmd: ClaimedCommand<Record<string, unknown>> = {
      outbox_id: OUTBOX_ID,
      goal_id: GOAL_ID,
      task_id: TASK_ID,
      kind: "start_worker",
      payload: {
        task_id: TASK_ID,
        attempt: 1,
        executor: "mock",
        sandbox: "worktree",
        workspace_ref: `ws/${TASK_ID}`,
        // Step 2 uses integration base commit B (different from goal.target.base_commit A!)
        base: { kind: "integration", commit: env.integratedCommit },
        objective: "Step 2 from accepted integrated commit",
        scope_globs: ["src/**"],
        acceptance: env.goal.acceptance,
        evidence: [],
        mock_output: null,
      },
      attempts: 1,
      claim_token: CLAIM_TOKEN,
      claimed_at: new Date().toISOString(),
      enqueued_event_id: ENQUEUED_EVENT_ID,
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };

    const res = await bundle.start_worker.execute(cmd, makeCtx(env.goal, counters));
    expect(res.kind).toBe("complete");
    expect(counters.beginSpawn).toBe(1);
    if (res.kind === "complete") {
      expect(res.drafts.find((d) => d.type === "worker.exited")?.payload["reason"]).toBe("exited");
      const ev = res.drafts.find((d) => d.type === "task.evidence");
      expect(ev?.payload["scope_ok"]).toBe(true);
      expect(ev?.payload["result_commit"]).toBe(env.integratedCommit);
    }
  }, 15000);

  it("public createExecutionExecutors rejects unregistered integration commit BEFORE beginSpawn with tree_mismatch", async () => {
    const env = buildMultiCommitFixtureEnv("noop");
    const counters = { beginSpawn: 0, progress: [] as EventDraft[] };
    let runnerStarts = 0;
    const bundle = createExecutionExecutors({
      dataDir: env.dataDir,
      repoRoot: env.repoRoot,
      fixturesRoot: env.fixturesRoot,
      trustedLockPath: env.trustedLockPath,
      runner: {
        async start() {
          runnerStarts += 1;
          throw new Error("must NOT spawn on unregistered integration tree");
        },
      },
    });

    const res = await bundle.start_worker.execute(
      {
        outbox_id: OUTBOX_ID,
        goal_id: GOAL_ID,
        task_id: TASK_ID,
        kind: "start_worker",
        payload: {
          base: { kind: "integration", commit: env.unregisteredCommit },
          scope_globs: ["src/**"],
          mock_output: null,
        },
        attempts: 1,
        claim_token: CLAIM_TOKEN,
        claimed_at: new Date().toISOString(),
        enqueued_event_id: ENQUEUED_EVENT_ID,
        goal_kill_requested: false,
        goal_terminal: false,
        spawn_intent_at: null,
        spawn_host: null,
      },
      makeCtx(env.goal, counters),
    );

    expect(res.kind).toBe("dead");
    if (res.kind === "dead") {
      expect(res.error_code).toBe("sandbox_unavailable");
      expect(res.error).toContain("tree_mismatch");
    }
    expect(counters.beginSpawn).toBe(0);
    expect(runnerStarts).toBe(0);
  }, 15000);

  it("rejects R51 held modes (patch and slow_progress) BEFORE beginSpawn with dead(sandbox_unavailable) — zero spawn, zero worker.exited, zero task.evidence", async () => {
    for (const heldMode of ["patch", "slow_progress"] as const) {
      const env = buildMultiCommitFixtureEnv(heldMode);
      const counters = { beginSpawn: 0, progress: [] as EventDraft[] };
      let runnerStarts = 0;
      const bundle = createExecutionExecutors({
        dataDir: env.dataDir,
        repoRoot: env.repoRoot,
        fixturesRoot: env.fixturesRoot,
        trustedLockPath: env.trustedLockPath,
        useSeatbelt: false,
        runner: {
          async start() {
            runnerStarts += 1;
            throw new Error(`must NOT launch worker for held R51 mode ${heldMode}`);
          },
        },
      });

      const res = await bundle.start_worker.execute(
        {
          outbox_id: OUTBOX_ID,
          goal_id: GOAL_ID,
          task_id: TASK_ID,
          kind: "start_worker",
          payload: {
            base: { kind: "fixture", commit: env.baseCommit },
            scope_globs: ["src/**"],
            mock_output: null,
          },
          attempts: 1,
          claim_token: CLAIM_TOKEN,
          claimed_at: new Date().toISOString(),
          enqueued_event_id: ENQUEUED_EVENT_ID,
          goal_kill_requested: false,
          goal_terminal: false,
          spawn_intent_at: null,
          spawn_host: null,
        },
        makeCtx(env.goal, counters),
      );

      expect(res.kind).toBe("dead");
      if (res.kind === "dead") {
        expect(res.error_code).toBe("sandbox_unavailable");
      }
      expect(counters.beginSpawn).toBe(0);
      expect(runnerStarts).toBe(0);
      expect(counters.progress).toEqual([]);
    }
  }, 15000);
});
