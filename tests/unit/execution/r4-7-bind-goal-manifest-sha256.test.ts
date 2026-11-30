// R4-7 (A2-C6 / C6-SBX-02a[a]):
// fixture-trust.ts MUST strictly bind manifest bytes AND lockEntry.manifest_sha256 to goal.target.manifest_sha256
// at both pre-beginSpawn and pre-release checks, rejecting re-locked manifests even when base_commit & argv_sha256 match.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createDefaultFixtureMockModeResolver,
  createDefaultManifestTrustVerifier,
  createDefaultTrustVerifier,
} from "../../../src/execution/adapters/runtime/fixture-trust.js";
import { createFakeWorkerRunner } from "../../../src/execution/adapters/fakes/fake-worker-runner.js";
import { computeDirectoryTreeHashSync, createExecutionExecutors, createGitVcs } from "../../../src/execution/index.js";
import type { ClaimedCommand, ExecContext, GoalSnapshot } from "../../../src/execution/ports/executor-context.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function setupFixtureRepo() {
  const root = makeTempDir("cimedic-r4-7-manifest-");
  const repoRoot = path.join(root, "repo");
  const fixturesRoot = path.join(repoRoot, "fixtures");
  const fixtureDir = path.join(fixturesRoot, "shop");
  const srcRepo = path.join(root, "src-repo");
  const dataDir = path.join(root, "data");

  fs.mkdirSync(path.join(fixtureDir, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(fixtureDir, "mocks"), { recursive: true });
  fs.mkdirSync(srcRepo, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  fs.writeFileSync(path.join(fixtureDir, "scripts/setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
  fs.writeFileSync(path.join(fixtureDir, "mocks/noop.json"), JSON.stringify({ mode: "noop" }), "utf8");
  fs.writeFileSync(path.join(fixtureDir, "mocks/crash.json"), JSON.stringify({ mode: "crash" }), "utf8");

  const env = {
    PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@local",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@local",
  };
  spawnSync("git", ["init", "-q"], { cwd: srcRepo, env });
  fs.mkdirSync(path.join(srcRepo, "src"), { recursive: true });
  fs.writeFileSync(path.join(srcRepo, "src/cart.ts"), "export const total = 1;\n", "utf8");
  spawnSync("git", ["add", "."], { cwd: srcRepo, env });
  spawnSync("git", ["commit", "-q", "-m", "base"], { cwd: srcRepo, env });
  const baseCommit = spawnSync("git", ["rev-parse", "HEAD"], { cwd: srcRepo, env, encoding: "utf8" }).stdout.trim();
  const baseTree = computeDirectoryTreeHashSync(srcRepo);

  const argv = ["node", "--test", "tests/cart.test.ts"];
  const argvSha = payloadSha256(argv);
  const trustedLockPath = path.join(fixturesRoot, "TRUSTED.lock");

  function writeManifestAndRelock(mockRel: string): string {
    const manifest = {
      name: "shop",
      allowed_scope: ["src/**"],
      acceptance: { command_id: "test", argv },
      scenarios: [
        {
          id: "off-by-one",
          base_commit: baseCommit,
          script: "scripts/setup.sh",
          mock: mockRel,
        },
      ],
    };
    const manifestText = JSON.stringify(manifest, null, 2);
    const manifestSha = createHash("sha256").update(manifestText).digest("hex");
    fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), manifestText, "utf8");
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
    return manifestSha;
  }

  const originalManifestSha = writeManifestAndRelock("mocks/noop.json");

  return {
    root,
    repoRoot,
    fixturesRoot,
    fixtureDir,
    trustedLockPath,
    srcRepo,
    dataDir,
    baseCommit,
    baseTree,
    argvSha,
    originalManifestSha,
    writeManifestAndRelock,
  };
}

describe("R4-7: fixture-trust strictly binds goal.target.manifest_sha256 (A2-C6 / C6-SBX-02a[a])", () => {
  it("pre-beginSpawn rejects re-locked manifest+TRUSTED.lock with same base_commit & argv_sha256 as dead(sandbox_unavailable) with 0 spawns", async () => {
    const fx = setupFixtureRepo();
    const vcs = createGitVcs();
    const goalId = "g_r4_7_prespawn";
    await vcs.initIntegrationRepo(path.join(fx.dataDir, "repos", `${goalId}.git`), fx.srcRepo, fx.baseCommit);

    // Goal was created with originalManifestSha (mocks/noop.json).
    // Now BOTH cimedic.json AND TRUSTED.lock are re-locked together to mocks/crash.json (same base_commit & argv_sha256)!
    const newManifestSha = fx.writeManifestAndRelock("mocks/crash.json");
    expect(newManifestSha).not.toBe(fx.originalManifestSha);

    const runner = createFakeWorkerRunner({ exitCode: 0 });
    const bundle = createExecutionExecutors({
      dataDir: fx.dataDir,
      repoRoot: fx.repoRoot,
      fixturesRoot: fx.fixturesRoot,
      trustedLockPath: fx.trustedLockPath,
      vcs,
      runner,
    });

    let beginSpawnCalls = 0;
    const goal: GoalSnapshot = {
      goal_id: goalId,
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "off-by-one",
        base_commit: fx.baseCommit,
        allowed_scope: ["src/**"],
        manifest_sha256: fx.originalManifestSha,
      },
      acceptance: { command_id: "test", argv_sha256: fx.argvSha },
      limits_snapshot: { worker_timeout_ms: 600_000 },
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
      sandbox_kind: "worktree",
      worker_kind: "mock",
    };

    const cmd: ClaimedCommand = {
      outbox_id: "o_r4_7_prespawn",
      goal_id: goalId,
      task_id: "t_r4_7_prespawn",
      kind: "start_worker",
      payload: { base: { kind: "fixture", commit: fx.baseCommit }, scope_globs: ["src/**"] },
      attempts: 1,
      claim_token: "tok",
      claimed_at: "2026-11-28T00:00:00.000Z",
      enqueued_event_id: "e_r4_7_1",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };

    const ctx: ExecContext = {
      holder: "disp",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() { return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }; },
      async beginSpawn() { beginSpawnCalls += 1; return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.parse("2026-11-28T00:00:05.000Z"); },
      async getGoalSnapshot() { return goal; },
      async getTaskContext() { return null; },
      artifacts: {
        async putArtifact() { return { sha256: "d".repeat(64), bytes: 0, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const res = await bundle.start_worker.execute(cmd, ctx);
    expect(res.kind).toBe("dead");
    if (res.kind === "dead") {
      expect(res.error_code).toBe("sandbox_unavailable");
      expect(res.error).toContain("manifest_sha256_mismatch");
    }
    expect(beginSpawnCalls).toBe(0);
    expect(runner.launches).toHaveLength(0);
    expect(runner.releasedCount).toBe(0);
  });

  it("pre-release re-verification rejects manifest+TRUSTED.lock re-lock occurring at disp.after_os_spawn with 0 releases", async () => {
    const fx = setupFixtureRepo();
    const vcs = createGitVcs();
    const goalId = "g_r4_7_prerelease";
    await vcs.initIntegrationRepo(path.join(fx.dataDir, "repos", `${goalId}.git`), fx.srcRepo, fx.baseCommit);

    const runner = createFakeWorkerRunner({ exitCode: 0 });
    const bundle = createExecutionExecutors({
      dataDir: fx.dataDir,
      repoRoot: fx.repoRoot,
      fixturesRoot: fx.fixturesRoot,
      trustedLockPath: fx.trustedLockPath,
      vcs,
      runner,
    });

    const goal: GoalSnapshot = {
      goal_id: goalId,
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "off-by-one",
        base_commit: fx.baseCommit,
        allowed_scope: ["src/**"],
        manifest_sha256: fx.originalManifestSha,
      },
      acceptance: { command_id: "test", argv_sha256: fx.argvSha },
      limits_snapshot: { worker_timeout_ms: 600_000 },
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
      sandbox_kind: "worktree",
      worker_kind: "mock",
    };

    const cmd: ClaimedCommand = {
      outbox_id: "o_r4_7_prerelease",
      goal_id: goalId,
      task_id: "t_r4_7_prerelease",
      kind: "start_worker",
      payload: { base: { kind: "fixture", commit: fx.baseCommit }, scope_globs: ["src/**"] },
      attempts: 1,
      claim_token: "tok",
      claimed_at: "2026-11-28T00:00:00.000Z",
      enqueued_event_id: "e_r4_7_2",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };

    const ctx: ExecContext = {
      holder: "disp",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() { return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }; },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause(point) {
        if (point === "disp.after_os_spawn") {
          // Re-lock manifest & TRUSTED.lock together AFTER spawn, BEFORE release!
          fx.writeManifestAndRelock("mocks/crash.json");
        }
      },
      async nowMs() { return Date.parse("2026-11-28T00:00:05.000Z"); },
      async getGoalSnapshot() { return goal; },
      async getTaskContext() { return null; },
      artifacts: {
        async putArtifact() { return { sha256: "d".repeat(64), bytes: 0, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const res = await bundle.start_worker.execute(cmd, ctx);
    expect(runner.releasedCount).toBe(0);
    expect(res.kind).toBe("complete");
    if (res.kind === "complete") {
      expect(res.drafts[0]?.type).toBe("worker.exited");
      expect(res.drafts[0]?.payload["reason"]).toBe("crashed");
      expect(res.drafts[0]?.payload["detail"]).toBe("snapshot verification failed");
    }
  });

  it("rejects null goal.target.manifest_sha256 across manifest verifier, trust verifier, and mock mode resolver", async () => {
    const fx = setupFixtureRepo();
    const cfg = {
      repoRoot: fx.repoRoot,
      fixturesRoot: fx.fixturesRoot,
      trustedLockPath: fx.trustedLockPath,
    };
    const goalNullManifest: GoalSnapshot = {
      goal_id: "g_null",
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "off-by-one",
        base_commit: fx.baseCommit,
        allowed_scope: ["src/**"],
        manifest_sha256: null,
      },
      acceptance: { command_id: "test", argv_sha256: fx.argvSha },
      limits_snapshot: { worker_timeout_ms: 600_000 },
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
      sandbox_kind: "worktree",
      worker_kind: "mock",
    };

    const manifestVerifier = createDefaultManifestTrustVerifier(cfg);
    const trustVerifier = createDefaultTrustVerifier(cfg);
    const modeResolver = createDefaultFixtureMockModeResolver(cfg);

    expect(await manifestVerifier(goalNullManifest, fx.baseCommit)).toEqual({
      ok: false,
      reason: "manifest_sha256_mismatch",
    });
    expect(await trustVerifier(goalNullManifest, fx.baseCommit, fx.srcRepo)).toEqual({
      ok: false,
      reason: "manifest_sha256_mismatch",
    });
    expect(
      await modeResolver(goalNullManifest, {
        outbox_id: "o_null",
        goal_id: "g_null",
        task_id: "t_null",
        kind: "start_worker",
        payload: { base: { kind: "fixture", commit: fx.baseCommit } },
        attempts: 1,
        claim_token: "tok",
        claimed_at: "2026-11-28T00:00:00.000Z",
        enqueued_event_id: "e_1",
        goal_kill_requested: false,
        goal_terminal: false,
        spawn_intent_at: null,
        spawn_host: null,
      }),
    ).toBeNull();
  });
});
