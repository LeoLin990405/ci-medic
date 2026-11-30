// R13-02 (Auditor 1 Imp #1, #2; Auditor 2 #5, Imp #1 / C6-REV-07, C6-STOP-01, C6-TR-10, D-3):
// 1. Launcher confirmGroupEmpty / handleParentPipeEof / handleMainChildExit and trusted-command-held.ts `finally`
//    share ONE monotonic deadline from stop observation (zero Date.now() usage in confirmGroupEmpty, zero fixed
//    probe timeout floors, zero serial 850+350 or 1000+400 finally blowup).
// 2. stopAndConfirmGroupB bounds Step 2.5 descendant isPidAlive waits by remaining monotonic budget AND NEVER drops
//    queued onSignalSent lifecycle audit rows for signals ALREADY delivered to the OS when remainingMs() hits 0.
// 3. run-review-executor.ts handles symmetric parallel stop/reclaim completion: if stagePromise settles first with
//    retry while parallel independent stopReviewGroupB confirms gone within the shared monotonic deadline, the
//    review returns complete(review.rejected: cancelled) instead of flaking to retry.
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  computeDirectoryTreeHashSync,
  createTrustedCommandRunner,
  stopAndConfirmGroupB,
  type ClaimedCommand,
  type ExecContext,
  type GoalSnapshot,
} from "../../../src/execution/index.js";
import { createRunReviewExecutor, type RunReviewPayload } from "../../../src/review/index.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];
const pidsToKill: number[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const pid of pidsToKill.splice(0)) {
    try { process.kill(-pid, "SIGKILL"); } catch { /* ignore */ }
    try { process.kill(pid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R13-02: Shared monotonic stop deadline across launcher/trusted-runner/stopGroupB, non-dropped signal audit, and symmetric review reclaim", () => {
  it("drives launcher confirmGroupEmpty strictly from monotonicMs() and bounds trusted-command-held finally wait by the shared stop monotonic deadline instead of adding serial +1000ms/+400ms (A2 #5)", async () => {
    // 1. Static check: confirmGroupEmpty MUST use monotonicMs() (zero Date.now() calls!)
    const launcherSrc = fs.readFileSync(path.resolve("src/execution/launcher.js"), "utf8");
    const confirmIdx = launcherSrc.indexOf("async function confirmGroupEmpty(");
    expect(confirmIdx).toBeGreaterThan(-1);
    const confirmEnd = launcherSrc.indexOf("\n// R8-03", confirmIdx);
    const confirmBody = launcherSrc.slice(confirmIdx, confirmEnd > confirmIdx ? confirmEnd : confirmIdx + 3500);
    expect(confirmBody).not.toContain("Date.now()");
    expect(confirmBody).toContain("monotonicMs()");

    // 2. Real runtime check: when a SIGSTOP-frozen launcher cannot be confirmed gone (launcher.json removed) and
    //    stop(0) is issued with a shared stop deadline, trusted-command-held.ts `finally` MUST NOT add an extra
    //    serial 1000ms (waitLauncherExit) + 400ms (groupAWaitDeadline) wait past the shared stop deadline!
    const root = makeTempDir("cimedic-r13-02-finally-");
    const dataDir = path.join(root, "data");
    const workDir = path.join(root, "work");
    const metaDir = path.join(dataDir, "reviews", "t_r13_02", ".cimedic", "o_r13_02_finally");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(path.join(workDir, "tests"), { recursive: true });
    fs.mkdirSync(metaDir, { recursive: true });

    fs.writeFileSync(
      path.join(workDir, "tests", "run.mjs"),
      'setInterval(() => {}, 1000);\n',
      "utf8",
    );
    const treeHash = computeDirectoryTreeHashSync(workDir);
    const argv = [process.execPath, "tests/run.mjs"];
    const manifestBytes = Buffer.from(
      JSON.stringify({
        name: "shop",
        allowed_scope: ["src/**"],
        acceptance: { command_id: "test", argv },
        scenarios: [{ id: "s1", base_commit: "a".repeat(40), script: "scripts/setup.sh", mock: "mocks/noop.json" }],
      }),
      "utf8",
    );
    const lockEntry = {
      name: "shop",
      manifest_sha256: createHash("sha256").update(manifestBytes).digest("hex"),
      scenarios: [{ id: "s1", base_commit: "a".repeat(40), base_tree: treeHash, trusted_trees: [treeHash] }],
    };
    const hostRepoRoot = path.join(root, "repo");
    const hostFixtureDir = path.join(hostRepoRoot, "fixtures", "shop");
    fs.mkdirSync(path.join(hostFixtureDir, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(hostFixtureDir, "mocks"), { recursive: true });
    fs.writeFileSync(path.join(hostFixtureDir, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
    fs.writeFileSync(path.join(hostFixtureDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop" }), "utf8");
    fs.writeFileSync(path.join(hostFixtureDir, "cimedic.json"), manifestBytes);
    fs.writeFileSync(
      path.join(hostRepoRoot, "fixtures", "TRUSTED.lock"),
      JSON.stringify({ entries: [lockEntry] }, null, 2),
      "utf8",
    );

    const runner = createTrustedCommandRunner({ repoRoot: hostRepoRoot, dataDir, useSeatbelt: false });
    let stopIssuedAt = 0;
    const res = await runner.runTrustedCommand({
      lockEntry,
      manifestBytes,
      scenario: "s1",
      command_id: "test",
      argv_sha256: payloadSha256(argv),
      role: "base",
      srcDir: workDir,
      sandbox: "worktree",
      goalId: "g_r13_02_finally",
      taskId: "t_r13_02",
      outboxId: "o_r13_02_finally",
      metaDir,
      lifecycleRole: "review",
      timeoutMs: 10_000,
      afterStarted: async ({ stop, pgid }) => {
        pidsToKill.push(pgid);
        const launcherJsonPath = path.join(metaDir, "launcher.json");
        const parsed = JSON.parse(fs.readFileSync(launcherJsonPath, "utf8")) as { launcher_pid: number };
        pidsToKill.push(parsed.launcher_pid);
        // Freeze launcher with SIGSTOP AND remove launcher.json so Group A stays alive while reclaim fails closed;
        // without shared deadline clamping in `finally`, waitLauncherExit(1000) + groupAWait(400) adds ~1400ms on top!
        process.kill(parsed.launcher_pid, "SIGSTOP");
        fs.unlinkSync(launcherJsonPath);
        stopIssuedAt = performance.now();
        await stop(0);
      },
    });
    const elapsedAfterStop = performance.now() - stopIssuedAt;

    expect(res.ok).toBe(false);
    // Shared ~850-900ms stop deadline MUST NOT blow out to ~2250ms from serial finally 1000ms + 400ms waits!
    expect(elapsedAfterStop).toBeLessThan(1350);
  }, 15_000);

  it("bounds Step 2.5 descendant isPidAlive waits by remaining monotonic budget AND flushes queued onSignalSent audit rows for already-delivered signals even when remainingMs() hits 0 (A1 Imp #2)", async () => {
    // Subcase A: Slow isPidAlive during Step 2.5 descendant reap MUST NOT overrun totalDeadlineMono!
    {
      let isPidAliveCalls = 0;
      const slowPc = {
        async scanGroup() { return []; },
        async scanByOutbox() { return []; },
        async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
        async isGroupEmpty() { return true; },
        async signalGroup() {},
        async isPidAlive() {
          isPidAliveCalls += 1;
          if (isPidAliveCalls === 1) return true; // initial alive check passes quickly
          // Post-SIGKILL alive check hangs 700ms (far longer than remaining 100ms budget!)
          await new Promise((r) => setTimeout(r, 700));
          return true;
        },
        async readProcStartTime() { return "1764322200.123456"; },
        async signalPid() {},
      };

      const t0 = performance.now();
      const res = await stopAndConfirmGroupB({
        processControl: slowPc,
        outboxId: "o_r13_02_desc_budget",
        pidRecord: null,
        launcherRecord: null,
        readTrackedDescendants: () => ({
          entries: [{ pid: 77777, pgid: 77777, start_time: "1764322200.123456" }],
          drained: true,
        }),
        hasLauncherOnly: false,
        graceMs: 0,
        directSigkill: true,
        deadlineMonoMs: Number(process.hrtime.bigint() / 1_000_000n) + 120,
      });
      const elapsed = performance.now() - t0;

      expect(res.confirmedGone).toBe(false);
      // MUST abort the 700ms hung isPidAlive probe at the 120ms monotonic deadline (not wait 700ms!)
      expect(elapsed).toBeLessThan(350);
    }

    // Subcase B: When a signal WAS ALREADY DELIVERED to signalGroup and remainingMs() hits 0 immediately after,
    // flushSignalLogsBounded MUST STILL invoke onSignalSent so the delivered SIGKILL audit row is NEVER dropped!
    {
      let fakeMono = 20_000;
      const auditedSignals: Array<{ signal: string; pgid: number }> = [];
      const pc = {
        async scanGroup(pgid: number) {
          return [{
            pid: pgid,
            pgid,
            startTime: "1764322200.123456",
            cpuSeconds: 0,
            rssMib: 1,
            command: "node worker.js",
            hasEnvMarker: true,
            envReadable: true,
          }];
        },
        async scanByOutbox() { return []; },
        async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
        async isGroupEmpty() { return false; },
        async signalGroup() {
          // Simulate monotonic deadline expiring the exact instant after kernel SIGKILL is sent!
          fakeMono = 20_500;
        },
      };

      const res = await stopAndConfirmGroupB({
        processControl: pc,
        outboxId: "o_r13_02_signal_audit",
        pidRecord: {
          pgid_B: 66666,
          leader_pid: 66666,
          leader_start: "1764322200.123456",
          outbox_id: "o_r13_02_signal_audit",
        },
        hasLauncherOnly: false,
        graceMs: 0,
        directSigkill: true,
        deadlineMonoMs: 20_100,
        nowMonoMs: () => fakeMono,
        onSignalSent: (signal, pgid) => {
          auditedSignals.push({ signal, pgid });
        },
      });

      expect(res.confirmedGone).toBe(false);
      // Signal WAS sent to pgid 66666 -> lifecycle audit callback MUST NOT be dropped when remainingMs() === 0!
      expect(auditedSignals).toEqual([{ signal: "SIGKILL", pgid: 66666 }]);
    }
  }, 15_000);

  it("completes with review.rejected(cancelled) instead of flaking to retry when stagePromise settles first with retry while parallel stopReviewGroupB confirms gone within the shared monotonic deadline (A1 Imp #1, A2 Imp #1)", async () => {
    const goalId = "g_01JABCDEFGHJKMNPQRSTVWXY82";
    const taskId = "t_01JABCDEFGHJKMNPQRSTVWXY82";
    const outboxId = "o_01JABCDEFGHJKMNPQRSTVWXY82";
    const baseCommit = "1".repeat(40);
    const headCommit = "2".repeat(40);
    const baseTree = "3".repeat(40);
    const headTree = "4".repeat(40);

    let resolveFirstStopReview: ((v: { readonly confirmedGone: boolean }) => void) | null = null;
    let stopReviewGroupBCalls = 0;
    let killRequested = false;

    const executor = createRunReviewExecutor({
      copyPreparer: {
        async prepareCopies() {
          return {
            baseDir: "/tmp/b",
            headDir: "/tmp/h",
            changedPaths: ["src/a.ts"],
            diffSecrets: [],
            headTreeFiles: [{ path: "src/a.ts", content: "export const a = 1;\n", isTest: false }],
            testFilesReplacedFromBase: true,
            async dispose() {},
          };
        },
      },
      trustedCommandRunner: {
        verifyCopy(_b, role) { return { ok: true, treeHash: role === "base" ? baseTree : headTree }; },
        async runTrustedStage(req) {
          let resolveStage!: (v: { readonly kind: "retry"; readonly reason: "group_unconfirmed" }) => void;
          const stageFinished = new Promise<{ readonly kind: "retry"; readonly reason: "group_unconfirmed" }>((r) => {
            resolveStage = r;
          });
          const stop = async () => {
            // Simulate stagePromise losing race / returning retry 10ms BEFORE parallel stopReviewGroupB finishes!
            setTimeout(() => resolveStage({ kind: "retry", reason: "group_unconfirmed" }), 10);
            setTimeout(() => resolveFirstStopReview?.({ confirmedGone: true }), 45);
            return true;
          };
          await req.beforeRelease?.({ snapshotDir: "/tmp/s", pgid: 1111, stop });
          killRequested = true;
          await req.afterStarted?.({ snapshotDir: "/tmp/s", pgid: 2222, stop });
          return stageFinished;
        },
      },
      verifyReviewTrust: async () => ({
        ok: true,
        trustedBinding: {
          lockEntry: { name: "shop", manifest_sha256: "a".repeat(64), scenarios: [] },
          manifestBytes: new Uint8Array([123, 125]),
          scenario: "s1",
          commandId: "test",
          argvSha256: "b".repeat(64),
          testGlobs: ["tests/**"],
        },
      }),
      meta: {
        writeReleaseAuth() {},
        hasReleaseAuth() { return false; },
        hasLifecycleStart() { return false; },
        async hasActiveGoalProcess() { return false; },
        stopReviewGroupB() {
          stopReviewGroupBCalls += 1;
          if (stopReviewGroupBCalls === 1) {
            return new Promise((resolve) => {
              resolveFirstStopReview = resolve;
            });
          }
          // A redundant 2nd stopReviewGroupB under tight budget fails closed!
          return Promise.resolve({ confirmedGone: false });
        },
        metaDirForReview() { return "/tmp/meta"; },
      },
      tapParser: { parse() { return { tests: [], exitCode: 0, passed: true }; } } as never,
      computeIdsSha256: () => "c".repeat(64),
      wakePollMs: 40,
    });

    const cmd: ClaimedCommand<RunReviewPayload> = {
      outbox_id: outboxId,
      goal_id: goalId,
      task_id: taskId,
      kind: "run_review",
      payload: {
        task_id: taskId,
        base: { kind: "fixture", commit: baseCommit },
        head: headCommit,
        mode: "step",
        plan_version: 1,
        target_task_ids: ["t_worker"],
      },
      attempts: 1,
      claim_token: "tok_r13_02",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY82",
      goal_kill_requested: false,
      goal_terminal: false,
    };

    const goal: GoalSnapshot = {
      goal_id: goalId,
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "s1",
        base_commit: baseCommit,
        allowed_scope: ["src/**"],
        manifest_sha256: "a".repeat(64),
      },
      acceptance: { command_id: "test", argv_sha256: "b".repeat(64) },
      limits_snapshot: { worker_timeout_ms: 600_000, review_timeout_ms: 300_000, guard_output_bytes_max: 4194304 },
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
      sandbox_kind: "worktree",
      worker_kind: "mock",
    };

    const ctx: ExecContext = {
      holder: "disp-r13-02",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: killRequested, goal_terminal: false, stop_requested: killRequested };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.now(); },
      async getGoalSnapshot() { return goal; },
      async getTaskContext(tid) {
        return { task_id: tid, role: "worker", scope_globs: ["src/**"], has_worker_started: true, has_worker_exited: true, start_command: null };
      },
      artifacts: {
        async putArtifact(_g, _k, bytes) { return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const res = await executor.execute(cmd, ctx);
    expect(stopReviewGroupBCalls).toBe(1);
    expect(res.kind).toBe("complete");
    if (res.kind === "complete") {
      expect(res.drafts[0]?.type).toBe("review.rejected");
      expect(res.drafts[0]?.payload["outcome"]).toBe("cancelled");
    }
  }, 10_000);
});
