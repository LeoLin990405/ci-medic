// R2-5 (Auditor1 #5 / Auditor2 C5):
// - Default fixture trust verifier aligns with repo fixtures/TRUSTED.lock (`entries`) + `cimedic.json`
// - Passes complete `refs` (script, mock, mock.patch) and command `baseCommit` to C1 resolveTrustedTarget
// - Fails closed if `treeDir` is omitted; verifies exported `treeDir` BEFORE beginSpawn() (0 intent, 0 launcher on drift!)
// - Positive end-to-end test through public `createExecutionExecutors` with real git repo + TRUSTED.lock + cimedic.json
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createDefaultTrustVerifier } from "../../../src/execution/adapters/runtime/fixture-trust.js";
import { createExecutionExecutors } from "../../../src/execution/index.js";
import type { ClaimedCommand, ExecContext, GoalSnapshot } from "../../../src/execution/ports/executor-context.js";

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

function buildRealFixtureEnv(opts?: {
  tamperRefSymlink?: boolean;
  tamperTreeHash?: boolean;
  extraPatchRefOutside?: boolean;
}) {
  const repoRoot = makeTmpDir("cimedic-r2-5-repo-");
  const dataDir = makeTmpDir("cimedic-r2-5-data-");
  const fixturesRoot = path.join(repoRoot, "fixtures");
  const fixtureDir = path.join(fixturesRoot, "shop");
  fs.mkdirSync(path.join(fixtureDir, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(fixtureDir, "mocks"), { recursive: true });

  // Build real source git repo & clone bare into <dataDir>/repos/<GOAL_ID>.git
  const srcRepo = makeTmpDir("cimedic-r2-5-src-");
  git(srcRepo, ["init", "--quiet"]);
  fs.mkdirSync(path.join(srcRepo, "src"), { recursive: true });
  fs.writeFileSync(path.join(srcRepo, "src", "cart.ts"), "export const total = 1;\n");
  git(srcRepo, ["add", "-A"]);
  git(srcRepo, ["commit", "-m", "base"]);
  const baseCommit = git(srcRepo, ["rev-parse", "HEAD"]);
  const baseTree = git(srcRepo, ["rev-parse", "HEAD^{tree}"]);

  const bareRepo = path.join(dataDir, "repos", `${GOAL_ID}.git`);
  fs.mkdirSync(path.dirname(bareRepo), { recursive: true });
  spawnSync("git", ["clone", "--bare", "--quiet", srcRepo, bareRepo], { env: GIT_ENV });

  // Write script & mock files inside fixtures/shop/
  const scriptFile = path.join(fixtureDir, "scripts", "setup.sh");
  fs.writeFileSync(scriptFile, "#!/bin/sh\nexit 0\n", { mode: 0o755 });

  const outsideDir = makeTmpDir("cimedic-r2-5-out-");
  const outsideFile = path.join(outsideDir, "evil.json");
  fs.writeFileSync(outsideFile, JSON.stringify({ mode: "noop" }));

  const mockFile = path.join(fixtureDir, "mocks", "noop.json");
  if (opts?.tamperRefSymlink) {
    fs.symlinkSync(outsideFile, mockFile);
  } else if (opts?.extraPatchRefOutside) {
    const patchLink = path.join(fixtureDir, "mocks", "fix.patch");
    fs.symlinkSync(outsideFile, patchLink);
    fs.writeFileSync(mockFile, JSON.stringify({ mode: "noop", patch: "mocks/fix.patch" }));
  } else {
    fs.writeFileSync(mockFile, JSON.stringify({ mode: "noop" }));
  }

  const acceptanceArgv = ["node", "--test", "tests/*.test.js"];
  const manifestObj = {
    name: "shop",
    allowed_scope: ["src/**"],
    acceptance: {
      command_id: "test",
      argv: acceptanceArgv,
      report: "tap",
    },
    scenarios: [
      {
        id: "off-by-one",
        prd_scenario: "PRD-S1",
        base_commit: baseCommit,
        description: "Shop off-by-one scenario",
        flags: {
          "worker.real": false,
          "sandbox.container": false,
          "review.llm": false,
          "trigger.github": false,
          "workflow.large": false,
          "telemetry.otlp": false,
        },
        script: "scripts/setup.sh",
        mock: "mocks/noop.json",
        expected: { state: "finished", outcome: "passed", stop_reason: null },
      },
    ],
  };
  const manifestText = JSON.stringify(manifestObj, null, 2);
  const manifestPath = path.join(fixtureDir, "cimedic.json");
  fs.writeFileSync(manifestPath, manifestText, "utf8");
  const manifestSha = sha256(manifestText);
  const argvSha = sha256(JSON.stringify(acceptanceArgv));

  const trustedLockPath = path.join(fixturesRoot, "TRUSTED.lock");
  const lockedTree = opts?.tamperTreeHash ? "0".repeat(40) : baseTree;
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
                base_tree: lockedTree,
                trusted_trees: [],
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
    limits_snapshot: { worker_timeout_ms: 60_000 },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };

  return { repoRoot, dataDir, fixturesRoot, trustedLockPath, baseCommit, goal };
}

function makeCtx(goal: GoalSnapshot, counters: { beginSpawn: number }): ExecContext {
  return {
    holder: "disp-1",
    host_id: "host-a",
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() {
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() {
      counters.beginSpawn += 1;
      return { ok: true };
    },
    async appendProgress() {},
    onWake() { return () => {}; },
    async pause() {},
    async nowMs() { return Date.now(); },
    async getGoalSnapshot() { return goal; },
    async getTaskContext() { return null; },
    artifacts: {
      async putArtifact(_g, _k, bytes) {
        return { sha256: sha256(Buffer.from(bytes).toString("utf8")), bytes: bytes.byteLength, duplicate: false };
      },
      async getArtifact() { return new Uint8Array(0); },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
}

describe("R2-5: Default fixture trust aligned with TRUSTED.lock(entries) + cimedic.json + refs + pre-beginSpawn tree verification", () => {
  it("positive end-to-end run through public createExecutionExecutors with real TRUSTED.lock(entries) + cimedic.json resolves mock mode and completes cleanly", async () => {
    const env = buildRealFixtureEnv();
    const counters = { beginSpawn: 0 };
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
      // Formal C1 payload: NO `mode` field — must resolve from cimedic.json -> mocks/noop.json!
      payload: {
        task_id: TASK_ID,
        attempt: 1,
        executor: "mock",
        sandbox: "worktree",
        workspace_ref: `ws/${TASK_ID}`,
        base: { kind: "fixture", commit: env.baseCommit },
        objective: "Run noop",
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
    expect(counters.beginSpawn).toBe(1);
    expect(res.kind).toBe("complete");
    if (res.kind === "complete") {
      expect(res.drafts.find((d) => d.type === "worker.exited")?.payload["reason"]).toBe("exited");
      expect(res.drafts.find((d) => d.type === "task.evidence")?.payload["scope_ok"]).toBe(true);
    }
  });

  it("rejects unregistered exported tree BEFORE beginSpawn (zero spawn intent, zero launcher)", async () => {
    const env = buildRealFixtureEnv({ tamperTreeHash: true });
    const counters = { beginSpawn: 0 };
    let runnerStarts = 0;
    const bundle = createExecutionExecutors({
      dataDir: env.dataDir,
      repoRoot: env.repoRoot,
      fixturesRoot: env.fixturesRoot,
      trustedLockPath: env.trustedLockPath,
      runner: {
        async start() {
          runnerStarts += 1;
          throw new Error("launcher must NOT be started on unregistered tree");
        },
      },
    });

    const res = await bundle.start_worker.execute(
      {
        outbox_id: OUTBOX_ID,
        goal_id: GOAL_ID,
        task_id: TASK_ID,
        kind: "start_worker",
        payload: { base: { kind: "fixture", commit: env.baseCommit }, scope_globs: ["src/**"], mock_output: null },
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
  });

  it("rejects symlinked mock or mock.patch ref BEFORE beginSpawn (zero spawn intent, zero launcher) and fails closed if treeDir omitted or baseCommit mismatches", async () => {
    // 1. Symlinked mock ref
    {
      const env = buildRealFixtureEnv({ tamperRefSymlink: true });
      const counters = { beginSpawn: 0 };
      const bundle = createExecutionExecutors({
        dataDir: env.dataDir,
        repoRoot: env.repoRoot,
        fixturesRoot: env.fixturesRoot,
        trustedLockPath: env.trustedLockPath,
      });
      const res = await bundle.start_worker.execute(
        {
          outbox_id: OUTBOX_ID,
          goal_id: GOAL_ID,
          task_id: TASK_ID,
          kind: "start_worker",
          payload: { base: { kind: "fixture", commit: env.baseCommit }, scope_globs: ["src/**"], mock_output: null },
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
        expect(res.error).toContain("manifest_untrusted");
      }
      expect(counters.beginSpawn).toBe(0);
    }

    // 2. Symlinked mock.patch ref
    {
      const env = buildRealFixtureEnv({ extraPatchRefOutside: true });
      const counters = { beginSpawn: 0 };
      const bundle = createExecutionExecutors({
        dataDir: env.dataDir,
        repoRoot: env.repoRoot,
        fixturesRoot: env.fixturesRoot,
        trustedLockPath: env.trustedLockPath,
      });
      const res = await bundle.start_worker.execute(
        {
          outbox_id: OUTBOX_ID,
          goal_id: GOAL_ID,
          task_id: TASK_ID,
          kind: "start_worker",
          payload: { base: { kind: "fixture", commit: env.baseCommit }, scope_globs: ["src/**"], mock_output: null },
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
        expect(res.error).toContain("manifest_untrusted");
      }
      expect(counters.beginSpawn).toBe(0);
    }

    // 3. Direct verifier call without treeDir MUST fail closed with missing_work_copy, and mismatched command baseCommit MUST fail closed with base_commit_mismatch
    {
      const env = buildRealFixtureEnv();
      const verifier = createDefaultTrustVerifier({
        repoRoot: env.repoRoot,
        fixturesRoot: env.fixturesRoot,
        trustedLockPath: env.trustedLockPath,
      });
      const noTree = await verifier(env.goal, env.baseCommit);
      expect(noTree.ok).toBe(false);
      expect(noTree.reason).toBe("missing_work_copy");

      const badCommit = await verifier(env.goal, "b".repeat(40), env.dataDir);
      expect(badCommit.ok).toBe(false);
      expect(badCommit.reason).toContain("base_commit_mismatch");
    }
  });
});
