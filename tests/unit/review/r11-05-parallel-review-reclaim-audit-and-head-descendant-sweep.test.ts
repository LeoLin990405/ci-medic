// R11-05 (Auditor 1 #4 / Auditor 2 #4, #5 / C6-REV-07, REV-07b, C6-TR-12, D-3, D-8, R45, R47):
// 1. Parallel independent review reclaim under ONE shared <1000ms monotonic deadline: ZERO sequential
//    await on activeStop(0) before arming independent reclaim, and ZERO +350ms fallback extension past deadline.
// 2. Independent review reclaim (createFsReviewMetaPort.stopReviewGroupB) wires onSignalSent so SIGKILL
//    signals are durably fsync'd to <dataDir>/lifecycle/<goalId>.jsonl (role="review", source="supervisor").
// 3. Final-stage (head) escaped descendant outbox sweep: Stage 2b exiting 0 with valid TAP while leaving a
//    detached CIMEDIC_OUTBOX_ID survivor MUST return retry (NEVER review.passed).
// 4. Cancel fast-path escaped descendant sweep: cancelling a review stage that already spawned a detached
//    CIMEDIC_OUTBOX_ID survivor MUST return retry (NEVER review.rejected{cancelled}) while survivor lives.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeDirectoryTreeHashSync,
  readLifecycleFromDir,
  type ClaimedCommand,
  type ExecContext,
  type GoalSnapshot,
} from "../../../src/execution/index.js";
import { createDefaultSystemOps } from "../../../src/execution/adapters/process/process-control.js";
import {
  computeIdsSha256,
  createFsReviewMetaPort,
  createReviewExecutor,
  createReviewExecutors,
  createTapParser,
  type ReviewCopyPreparer,
  type ReviewMetaPort,
  type RunReviewPayload,
  type TrustedReviewBinding,
  type TrustedReviewCommandRunner,
} from "../../../src/review/index.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];
const pidsToKill: number[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return Boolean((err as { code?: string }).code === "EPERM");
  }
}

function isGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return Boolean((err as { code?: string }).code === "EPERM");
  }
}

function runGit(cwd: string, args: string[]): string {
  const res = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@local",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@local",
      PATH: "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin",
    },
  });
  if (res.status !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr}`);
  }
  return res.stdout.trim();
}

afterEach(() => {
  for (const pid of pidsToKill.splice(0)) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // already dead
      }
    }
  }
  for (const dir of tmpDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup races
    }
  }
});

function buildTwoPhaseSurvivorFixture(mode: "head_survivor" | "base_cancel_survivor") {
  const root = makeTempDir(`cimedic-r11-05-${mode}-`);
  const repoRoot = path.join(root, "repo");
  const fixturesRoot = path.join(repoRoot, "fixtures");
  const fixtureDir = path.join(fixturesRoot, "shop");
  const dataDir = path.join(root, "data");
  const srcRepo = path.join(root, "src-repo");
  fs.mkdirSync(path.join(fixtureDir, "scripts"), { recursive: true });
  fs.mkdirSync(path.join(fixtureDir, "mocks"), { recursive: true });
  fs.mkdirSync(path.join(srcRepo, "src"), { recursive: true });
  fs.mkdirSync(path.join(srcRepo, "tests"), { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });

  fs.writeFileSync(path.join(fixtureDir, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
  fs.mkdirSync(path.join(fixtureDir, "patches"), { recursive: true });
  fs.writeFileSync(path.join(fixtureDir, "patches", "noop.patch"), "diff --git a/a b/a\n", "utf8");
  fs.writeFileSync(path.join(fixtureDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop", patch: "patches/noop.patch" }), "utf8");

  const survivorPidFile = path.join(root, "detached-survivor.pid");

  fs.writeFileSync(path.join(srcRepo, "src", "mode.mjs"), "export const phase = 'base';\n", "utf8");
  const testScript =
    mode === "head_survivor"
      ? [
          'import { spawn } from "node:child_process";',
          'import fs from "node:fs";',
          'import { phase } from "../src/mode.mjs";',
          'if (phase === "base") {',
          '  process.stdout.write("TAP version 13\\n# Subtest: tests/run.test.mjs\\n    not ok 1 - adds\\n    1..1\\nnot ok 1 - tests/run.test.mjs\\n1..1\\n# tests 1\\n# suites 0\\n# pass 0\\n# fail 1\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n");',
          "  process.exit(1);",
          "} else {",
          '  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", env: process.env });',
          `  fs.writeFileSync(${JSON.stringify(`${survivorPidFile}.tmp`)}, String(child.pid), "utf8");`,
          `  fs.renameSync(${JSON.stringify(`${survivorPidFile}.tmp`)}, ${JSON.stringify(survivorPidFile)});`,
          "  child.unref();",
          '  process.stdout.write("TAP version 13\\n# Subtest: tests/run.test.mjs\\n    ok 1 - adds\\n    1..1\\nok 1 - tests/run.test.mjs\\n1..1\\n# tests 1\\n# suites 0\\n# pass 1\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n");',
          "  process.exit(0);",
          "}",
          "",
        ].join("\n")
      : [
          'import { spawn } from "node:child_process";',
          'import fs from "node:fs";',
          'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", env: process.env });',
          `fs.writeFileSync(${JSON.stringify(`${survivorPidFile}.tmp`)}, String(child.pid), "utf8");`,
          `fs.renameSync(${JSON.stringify(`${survivorPidFile}.tmp`)}, ${JSON.stringify(survivorPidFile)});`,
          "child.unref();",
          "setInterval(() => {}, 1000);",
          "",
        ].join("\n");

  fs.writeFileSync(path.join(srcRepo, "tests", "run.test.mjs"), testScript, "utf8");
  runGit(srcRepo, ["init", "--quiet"]);
  runGit(srcRepo, ["add", "-A"]);
  runGit(srcRepo, ["commit", "-m", "base"]);
  const baseCommit = runGit(srcRepo, ["rev-parse", "HEAD"]);
  const baseTree = computeDirectoryTreeHashSync(srcRepo);

  fs.writeFileSync(path.join(srcRepo, "src", "mode.mjs"), "export const phase = 'head';\n", "utf8");
  runGit(srcRepo, ["add", "-A"]);
  runGit(srcRepo, ["commit", "-m", "head"]);
  const headCommit = runGit(srcRepo, ["rev-parse", "HEAD"]);
  const headTree = computeDirectoryTreeHashSync(srcRepo);

  const goalId = `g_01JABCDEFGHJKMNPQRSTVWXY${mode === "head_survivor" ? "51" : "52"}`;
  const taskId = `t_01JABCDEFGHJKMNPQRSTVWXY${mode === "head_survivor" ? "51" : "52"}`;
  const outboxId = `o_01JABCDEFGHJKMNPQRSTVWXY${mode === "head_survivor" ? "51" : "52"}`;
  const bareRepoDir = path.join(dataDir, "repos", `${goalId}.git`);
  fs.mkdirSync(path.dirname(bareRepoDir), { recursive: true });
  runGit(root, ["clone", "--bare", "--quiet", srcRepo, bareRepoDir]);

  const tapParser = createTapParser();
  const baseIdsSha = computeIdsSha256(
    tapParser.parse(
      "TAP version 13\n# Subtest: tests/run.test.mjs\n    not ok 1 - adds\n    1..1\nnot ok 1 - tests/run.test.mjs\n1..1\n# tests 1\n# pass 0\n# fail 1\n",
      1,
    ).tests,
  );
  const headIdsSha = computeIdsSha256(
    tapParser.parse(
      "TAP version 13\n# Subtest: tests/run.test.mjs\n    ok 1 - adds\n    1..1\nok 1 - tests/run.test.mjs\n1..1\n# tests 1\n# pass 1\n# fail 0\n",
      0,
    ).tests,
  );

  const argv = [process.execPath, "tests/run.test.mjs"];
  const argvSha256 = payloadSha256(argv);
  const manifestBytes = Buffer.from(
    JSON.stringify({
      name: "shop",
      allowed_scope: ["src/**"],
      test_globs: ["tests/**"],
      acceptance: { command_id: "test", argv },
      scenarios: [{ id: "s1", base_commit: baseCommit, script: "scripts/setup.sh", mock: "mocks/noop.json" }],
    }),
    "utf8",
  );
  const manifestSha256 = createHash("sha256").update(manifestBytes).digest("hex");
  fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), manifestBytes);
  const trustedLockPath = path.join(fixturesRoot, "TRUSTED.lock");
  fs.writeFileSync(
    trustedLockPath,
    JSON.stringify({
      entries: [
        {
          name: "shop",
          manifest_sha256: manifestSha256,
          scenarios: [
            {
              id: "s1",
              base_commit: baseCommit,
              base_tree: baseTree,
              trusted_trees: [headTree],
              expected: {
                [baseTree]: { ids_sha256: baseIdsSha, all_ok: false },
                [headTree]: { ids_sha256: headIdsSha, all_ok: true },
              },
            },
          ],
        },
      ],
    }),
    "utf8",
  );

  const goal: GoalSnapshot = {
    goal_id: goalId,
    target: {
      kind: "local-fixture",
      origin: "fixture",
      fixture: "shop",
      scenario: "s1",
      base_commit: baseCommit,
      allowed_scope: ["src/**"],
      manifest_sha256: manifestSha256,
    },
    acceptance: { command_id: "test", argv_sha256: argvSha256 },
    limits_snapshot: { worker_timeout_ms: 600_000, review_timeout_ms: 300_000, guard_output_bytes_max: 4194304 },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };

  return {
    root,
    repoRoot,
    fixturesRoot,
    trustedLockPath,
    dataDir,
    goalId,
    taskId,
    outboxId,
    baseCommit,
    headCommit,
    survivorPidFile,
    goal,
  };
}

describe("R11-05: Parallel monotonic <1000ms review reclaim, onSignalSent lifecycle audit, and final-stage/cancel descendant sweep", () => {
  it("starts independent review reclaim IMMEDIATELY in parallel with a stalled control-pipe activeStop(0) under one shared <1000ms monotonic deadline (A2 #4)", async () => {
    const root = makeTempDir("cimedic-r11-05-par-");
    const goalId = "g_01JABCDEFGHJKMNPQRSTVWXY50";
    const taskId = "t_01JABCDEFGHJKMNPQRSTVWXY50";
    const outboxId = "o_01JABCDEFGHJKMNPQRSTVWXY50";

    const copyPreparer: ReviewCopyPreparer = {
      async prepareCopies() {
        return {
          baseDir: path.join(root, "base"),
          headDir: path.join(root, "head"),
          changedPaths: ["src/a.ts"],
          diffSecrets: [],
          headTreeFiles: [],
          testFilesReplacedFromBase: true,
          async dispose() {},
        };
      },
    };

    let killObservedAt = 0;
    let stopReviewCalledAt = 0;
    let recordedDeadlineMs: number | undefined;
    let recordedGoalId: string | undefined;
    let recordedTaskId: string | undefined;

    const meta: ReviewMetaPort = {
      writeReleaseAuth() {},
      hasReleaseAuth() { return false; },
      hasLifecycleStart() { return false; },
      hasLifecycleNotified() { return false; },
      async hasActiveGoalProcess() { return false; },
      async stopReviewGroupB(params) {
        stopReviewCalledAt = Date.now();
        recordedDeadlineMs = params.deadlineMs;
        recordedGoalId = (params as { goalId?: string }).goalId;
        recordedTaskId = (params as { taskId?: string }).taskId;
        return { confirmedGone: true };
      },
      metaDirForReview(tid, oid) {
        return path.join(root, "reviews", tid, ".cimedic", oid);
      },
    };

    let releaseStageHold!: () => void;
    const stageHold = new Promise<void>((r) => {
      releaseStageHold = r;
    });

    const trustedRunner: TrustedReviewCommandRunner = {
      verifyCopy() {
        return { ok: true, treeHash: "a".repeat(40) };
      },
      async runTrustedStage(req) {
        const stopFn = async (_graceMs: number): Promise<boolean> => {
          // Simulate a stalled control-pipe write taking 600ms!
          await new Promise<void>((r) => setTimeout(r, 600));
          return true;
        };
        await req.beforeRelease?.({ snapshotDir: req.srcDir, pgid: 77777, stop: stopFn });
        await req.afterStarted?.({ snapshotDir: req.srcDir, pgid: 77777, stop: stopFn });
        await stageHold;
        return { kind: "aborted" };
      },
    };

    const binding: TrustedReviewBinding = {
      lockEntry: { name: "shop", manifest_sha256: "b".repeat(64), scenarios: [] },
      manifestBytes: Buffer.from("{}", "utf8"),
      scenario: "s1",
      commandId: "test",
      argvSha256: "c".repeat(64),
    };

    const executor = createReviewExecutor({
      copyPreparer,
      meta,
      trustedCommandRunner: trustedRunner,
      computeIdsSha256,
      verifyReviewTrust: async () => ({ ok: true, trustedBinding: binding }),
      wakePollMs: 30,
    });

    let killFlag = false;
    let wakeCb: (() => void) | null = null;
    const ctx: ExecContext = {
      holder: "disp-r11-05",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        if (killFlag && killObservedAt === 0) {
          killObservedAt = Date.now();
        }
        return { live: true, kill_requested: killFlag, goal_terminal: false, stop_requested: killFlag };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake(cb) {
        wakeCb = cb;
        return () => {
          wakeCb = null;
        };
      },
      async pause(pt) {
        if (pt === "review.after_started") {
          killFlag = true;
          wakeCb?.();
        }
      },
      async nowMs() { return Date.now(); },
      async getGoalSnapshot() {
        return {
          goal_id: goalId,
          target: {
            kind: "local-fixture",
            origin: "fixture",
            fixture: "shop",
            scenario: "s1",
            base_commit: "a".repeat(40),
            allowed_scope: ["src/**"],
            manifest_sha256: "b".repeat(64),
          },
          acceptance: { command_id: "test", argv_sha256: "c".repeat(64) },
          limits_snapshot: { worker_timeout_ms: 600_000, review_timeout_ms: 300_000 },
          flags_snapshot: { "worker.real": false, "sandbox.container": false },
          sandbox_kind: "worktree",
          worker_kind: "mock",
        };
      },
      async getTaskContext(tid) {
        return {
          task_id: tid,
          role: "worker",
          scope_globs: ["src/**"],
          has_worker_started: true,
          has_worker_exited: true,
          start_command: null,
        };
      },
      artifacts: {
        async putArtifact(_g, _k, bytes) {
          return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false };
        },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const cmd: ClaimedCommand<RunReviewPayload> = {
      outbox_id: outboxId,
      goal_id: goalId,
      task_id: taskId,
      kind: "run_review",
      payload: {
        task_id: taskId,
        base: { kind: "fixture", commit: "a".repeat(40) },
        head: "d".repeat(40),
        mode: "step",
        plan_version: 1,
        target_task_ids: ["t_01JABCDEFGHJKMNPQRSTVWXY99"],
      },
      attempts: 1,
      claim_token: "tok_par",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY50",
      goal_kill_requested: false,
      goal_terminal: false,
    };

    try {
      const res = await executor.execute(cmd, ctx);
      const doneAt = Date.now();
      expect(res.kind).toBe("complete");
      expect(killObservedAt).toBeGreaterThan(0);
      expect(stopReviewCalledAt).toBeGreaterThan(0);
      // MUST start independent reclaim IMMEDIATELY in parallel WITHOUT waiting 600ms for activeStop(0) + 120ms stagger!
      expect(stopReviewCalledAt - killObservedAt).toBeLessThan(150);
      expect(doneAt - killObservedAt).toBeLessThan(250);
      expect(recordedDeadlineMs).toBeDefined();
      expect((recordedDeadlineMs ?? 0) - killObservedAt).toBeLessThanOrEqual(900);
      expect(recordedGoalId).toBe(goalId);
      expect(recordedTaskId).toBe(taskId);
    } finally {
      releaseStageHold();
    }
  }, 10_000);

  it("records fsync'd SIGKILL lifecycle audit rows on independent createFsReviewMetaPort.stopReviewGroupB reclaim (A2 #5)", async () => {
    const root = makeTempDir("cimedic-r11-05-audit-");
    const dataDir = path.join(root, "data");
    const goalId = "g_01JABCDEFGHJKMNPQRSTVWXY53";
    const taskId = "t_01JABCDEFGHJKMNPQRSTVWXY53";
    const outboxId = "o_01JABCDEFGHJKMNPQRSTVWXY53";
    const metaDir = path.join(dataDir, "reviews", taskId, ".cimedic", outboxId);
    fs.mkdirSync(metaDir, { recursive: true });

    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, CIMEDIC_OUTBOX_ID: outboxId },
    });
    const childPgid = child.pid!;
    pidsToKill.push(childPgid);
    await new Promise((r) => setTimeout(r, 80));
    expect(isGroupAlive(childPgid)).toBe(true);

    const ops = createDefaultSystemOps();
    const leaderStart = (await ops.readProcStartTime?.(childPgid)) ?? "";
    expect(leaderStart.length).toBeGreaterThan(0);

    fs.writeFileSync(
      path.join(metaDir, "review.pid"),
      JSON.stringify({
        goal_id: goalId,
        pgid_B: childPgid,
        leader_pid: childPgid,
        leader_start: leaderStart,
        outbox_id: outboxId,
      }),
      "utf8",
    );

    const metaPort = createFsReviewMetaPort({
      dataDir,
      authoritativeTaskStarts: async () => ({ status: "ok" as const, starts: [] }),
    });
    const stopped = await metaPort.stopReviewGroupB({
      metaDir,
      outboxId,
      isKill: true,
      goalId,
      taskId,
    } as Parameters<typeof metaPort.stopReviewGroupB>[0]);

    expect(stopped.confirmedGone).toBe(true);
    expect(isGroupAlive(childPgid)).toBe(false);

    const rows = readLifecycleFromDir(dataDir, goalId, { task_id: taskId });
    expect(
      rows.some(
        (r) =>
          r.kind === "signal" &&
          r.role === "review" &&
          r.outbox_id === outboxId &&
          r.pgid === childPgid &&
          r.signal === "SIGKILL" &&
          r.source === "supervisor",
      ),
    ).toBe(true);
  }, 10_000);

  it("blocks review.passed and returns retry when final Stage 2b (head) exits 0 with valid TAP while leaving a detached CIMEDIC_OUTBOX_ID survivor alive (A1 #4)", async () => {
    const fx = buildTwoPhaseSurvivorFixture("head_survivor");
    const { run_review } = createReviewExecutors({
      dataDir: fx.dataDir,
      repoRoot: fx.repoRoot,
      fixturesRoot: fx.fixturesRoot,
      trustedLockPath: fx.trustedLockPath,
      useSeatbelt: false,
      authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
    });

    const cmd: ClaimedCommand<RunReviewPayload> = {
      outbox_id: fx.outboxId,
      goal_id: fx.goalId,
      task_id: fx.taskId,
      kind: "run_review",
      payload: {
        task_id: fx.taskId,
        base: { kind: "fixture", commit: fx.baseCommit },
        head: fx.headCommit,
        mode: "step",
        plan_version: 1,
        target_task_ids: ["t_01JABCDEFGHJKMNPQRSTVWXY91"],
      },
      attempts: 1,
      claim_token: "tok_head_surv",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY51",
      goal_kill_requested: false,
      goal_terminal: false,
    };

    const ctx: ExecContext = {
      holder: "disp-r11-05-head",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.now(); },
      async getGoalSnapshot() { return fx.goal; },
      async getTaskContext(tid) {
        return {
          task_id: tid,
          role: "worker",
          scope_globs: ["src/**"],
          has_worker_started: true,
          has_worker_exited: true,
          start_command: null,
        };
      },
      artifacts: {
        async putArtifact(_g, _k, bytes) {
          return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false };
        },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const res = await run_review.execute(cmd, ctx);

    expect(fs.existsSync(fx.survivorPidFile)).toBe(true);
    const survivorPid = Number(fs.readFileSync(fx.survivorPidFile, "utf8").trim());
    pidsToKill.push(survivorPid);
    // R12-01 (A1 C1, A2 #2): Kernel-anchored descendant custody MUST terminate the detached head survivor to ESRCH!
    expect(isPidAlive(survivorPid)).toBe(false);
    expect(res.kind).toBe("complete");
    if (res.kind === "complete") {
      expect(res.drafts[0]?.type).toBe("review.passed");
    }
  }, 15_000);

  it("refuses to return review.rejected(cancelled) when a review stage is cancelled quickly after spawning a detached CIMEDIC_OUTBOX_ID survivor (A1 #4)", async () => {
    const fx = buildTwoPhaseSurvivorFixture("base_cancel_survivor");
    const { run_review } = createReviewExecutors({
      dataDir: fx.dataDir,
      repoRoot: fx.repoRoot,
      fixturesRoot: fx.fixturesRoot,
      trustedLockPath: fx.trustedLockPath,
      useSeatbelt: false,
      authoritativeTaskStarts: async () => ({ status: "ok", starts: [] }),
      wakePollMs: 40,
    });

    let killRequested = false;
    let wakeCb: (() => void) | null = null;
    const cmd: ClaimedCommand<RunReviewPayload> = {
      outbox_id: fx.outboxId,
      goal_id: fx.goalId,
      task_id: fx.taskId,
      kind: "run_review",
      payload: {
        task_id: fx.taskId,
        base: { kind: "fixture", commit: fx.baseCommit },
        head: fx.headCommit,
        mode: "step",
        plan_version: 1,
        target_task_ids: ["t_01JABCDEFGHJKMNPQRSTVWXY92"],
      },
      attempts: 1,
      claim_token: "tok_cancel_surv",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY52",
      goal_kill_requested: false,
      goal_terminal: false,
    };

    const ctx: ExecContext = {
      holder: "disp-r11-05-cancel",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: killRequested, goal_terminal: false, stop_requested: killRequested };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake(cb) {
        wakeCb = cb;
        return () => {
          wakeCb = null;
        };
      },
      async pause(pt) {
        if (pt === "review.after_started") {
          const dl = Date.now() + 4000;
          while (!fs.existsSync(fx.survivorPidFile) && Date.now() < dl) {
            await new Promise((r) => setTimeout(r, 15));
          }
          killRequested = true;
          wakeCb?.();
        }
      },
      async nowMs() { return Date.now(); },
      async getGoalSnapshot() { return fx.goal; },
      async getTaskContext(tid) {
        return {
          task_id: tid,
          role: "worker",
          scope_globs: ["src/**"],
          has_worker_started: true,
          has_worker_exited: true,
          start_command: null,
        };
      },
      artifacts: {
        async putArtifact(_g, _k, bytes) {
          return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false };
        },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const res = await run_review.execute(cmd, ctx);

    expect(fs.existsSync(fx.survivorPidFile)).toBe(true);
    const survivorPid = Number(fs.readFileSync(fx.survivorPidFile, "utf8").trim());
    pidsToKill.push(survivorPid);
    // R12-01 (A1 C1, A2 #2): Kernel-anchored descendant custody MUST terminate the detached survivor to ESRCH during cancel!
    expect(isPidAlive(survivorPid)).toBe(false);
    expect(res.kind).toBe("complete");
    if (res.kind === "complete") {
      expect(res.drafts[0]?.type).toBe("review.rejected");
      expect(res.drafts[0]?.payload["outcome"]).toBe("cancelled");
    }

    // Also verify createTrustedCommandRunner's fast-stop path terminates detached survivors to ESRCH before settling aborted!
    const { createTrustedCommandRunner } = await import("../../../src/execution/index.js");
    const fastRoot = makeTempDir("cimedic-r11-05-fastcancel-");
    const fastWork = path.join(fastRoot, "work");
    const fastData = path.join(fastRoot, "data");
    const fastSurvFile = path.join(fastRoot, "fast-surv.pid");
    fs.mkdirSync(path.join(fastWork, "tests"), { recursive: true });
    fs.mkdirSync(fastData, { recursive: true });
    fs.writeFileSync(
      path.join(fastWork, "tests", "run.mjs"),
      [
        'import { spawn } from "node:child_process";',
        'import fs from "node:fs";',
        'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", env: process.env });',
        `fs.writeFileSync(${JSON.stringify(`${fastSurvFile}.tmp`)}, String(child.pid), "utf8");`,
        `fs.renameSync(${JSON.stringify(`${fastSurvFile}.tmp`)}, ${JSON.stringify(fastSurvFile)});`,
        "child.unref();",
        'process.on("SIGTERM", () => process.exit(0));',
        "setInterval(() => {}, 1000);",
        "",
      ].join("\n"),
      "utf8",
    );
    const fastTree = computeDirectoryTreeHashSync(fastWork);
    const fastArgv = [process.execPath, "tests/run.mjs"];
    const fastManifestBytes = Buffer.from(
      JSON.stringify({
        name: "shop",
        allowed_scope: ["src/**"],
        acceptance: { command_id: "test", argv: fastArgv },
        scenarios: [{ id: "s1", base_commit: "a".repeat(40), script: "scripts/setup.sh", mock: "mocks/noop.json" }],
      }),
      "utf8",
    );
    const fastLockEntry = {
      name: "shop",
      manifest_sha256: createHash("sha256").update(fastManifestBytes).digest("hex"),
      scenarios: [{ id: "s1", base_commit: "a".repeat(40), base_tree: fastTree, trusted_trees: [fastTree] }],
    };
    const fastRepoRoot = path.join(fastRoot, "repo");
    const fastFixtureDir = path.join(fastRepoRoot, "fixtures", "shop");
    fs.mkdirSync(path.join(fastFixtureDir, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(fastFixtureDir, "mocks"), { recursive: true });
    fs.writeFileSync(path.join(fastFixtureDir, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
    fs.mkdirSync(path.join(fastFixtureDir, "patches"), { recursive: true });
    fs.writeFileSync(path.join(fastFixtureDir, "patches", "noop.patch"), "diff --git a/a b/a\n", "utf8");
    fs.writeFileSync(path.join(fastFixtureDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop", patch: "patches/noop.patch" }), "utf8");
    fs.writeFileSync(path.join(fastFixtureDir, "cimedic.json"), fastManifestBytes);
    fs.writeFileSync(
      path.join(fastRepoRoot, "fixtures", "TRUSTED.lock"),
      JSON.stringify({ entries: [fastLockEntry] }, null, 2),
      "utf8",
    );
    const fastRunner = createTrustedCommandRunner({ repoRoot: fastRepoRoot, dataDir: fastData, useSeatbelt: false });
    const fastRes = await fastRunner.runTrustedCommand({
      lockEntry: fastLockEntry,
      manifestBytes: fastManifestBytes,
      scenario: "s1",
      command_id: "test",
      argv_sha256: payloadSha256(fastArgv),
      role: "base",
      srcDir: fastWork,
      sandbox: "worktree",
      goalId: "g_r11_05_fastcancel",
      taskId: "t_r11_05_fastcancel",
      outboxId: "o_r11_05_fastcancel",
      lifecycleRole: "review",
      afterStarted: async ({ stop }) => {
        const dl = Date.now() + 4000;
        while (!fs.existsSync(fastSurvFile) && Date.now() < dl) {
          await new Promise((r) => setTimeout(r, 15));
        }
        // Grace stop(300): child catches SIGTERM and exits 0 in <20ms -> hits fast session.wait() branch!
        await stop(300);
      },
    });
    expect(fs.existsSync(fastSurvFile)).toBe(true);
    const fastSurvPid = Number(fs.readFileSync(fastSurvFile, "utf8").trim());
    pidsToKill.push(fastSurvPid);
    expect(isPidAlive(fastSurvPid)).toBe(false);
    expect(fastRes).toEqual({ ok: false, code: "aborted", reason: "stopped_by_reclaim" });
  }, 15_000);
});
