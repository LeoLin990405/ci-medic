// R16-04 (Auditor 1 C4, Auditor 2 C2 / C6-TR-03b, C6-TR-08/08a, C6-SBX-02a[j], R44b①):
// 1. Host MUST persist durable host-side release evidence outside child-writable `<workspace>/.cimedic/`
//    BEFORE releasing `go` for every worker/review launch.
// 2. When `<workspace>/.cimedic/<outbox_id>` (including `worker.pid` + `descendants.jsonl`) is deleted for
//    a released/started run, BOTH standalone `stop_worker` AND `trusted-command-held` snapshot admission
//    (`checkGoalHasNoActiveProcesses` + `runTrustedCommand`) MUST fail closed — NEVER confirming drained
//    from an empty env-marker scan (`0` `worker.exited` written, `0` snapshots created)!
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";
import {
  checkGoalHasNoActiveProcesses,
} from "../../../src/execution/adapters/trusted-command-held.js";
import {
  computeDirectoryTreeHashSync,
  createFsExecutionRuntime,
  createStopWorkerExecutor,
  createTrustedCommandRunner,
  type ClaimedCommand,
  type ExecContext,
  type StopWorkerPayload,
  type TrustedLockEntry,
} from "../../../src/execution/index.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import { payloadSha256 } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function makeEmptyPc(): ProcessControl {
  return {
    async scanGroup() { return []; },
    async scanByOutbox() { return []; },
    async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
    async isGroupEmpty() { return true; },
    async signalGroup() {},
    async isPidAlive() { return false; },
    async readProcIdentity() { return null; },
    async readProcStartTime() { return null; },
    async signalPid() {},
  };
}

afterEach(async () => {
  for (const s of sessionsToClean.splice(0)) {
    try { await s.stop(0); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 300))]); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R16-04: Durable host release evidence & fail-closed behavior when .cimedic/<outbox_id> is missing", () => {
  it("standalone stop_worker fails closed (dead{worker_unconfirmed}, 0 worker.exited) when .cimedic/<outbox_id> is deleted for a released OR worker.started run (A1 C4, A2 C2)", async () => {
    const root = makeTempDir("cimedic-r16-04-stop-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r16_04_stop";
    const taskId = "t_r16_04_stop";
    const startOutboxId = `o_r16_04_start_${Date.now()}_${process.pid}`;
    const runtime = createFsExecutionRuntime(dataDir);
    const metaDir = runtime.metaDirForTask(taskId, startOutboxId);
    const treeDir = path.join(dataDir, "workspaces", taskId, "tree");
    const tempDir = path.join(dataDir, "workspaces", taskId, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    // 1. Launch and release a real worker (host persists durable release evidence outside .cimedic/)
    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId,
      taskId,
      outboxId: startOutboxId,
      role: "worker",
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
      env: {},
    });
    sessionsToClean.push(session);
    await session.release();
    await session.wait();
    await session.waitLauncherExit();

    // 2. Delete the ENTIRE <workspace>/.cimedic/<outbox_id> directory!
    fs.rmSync(metaDir, { recursive: true, force: true });
    expect(fs.existsSync(metaDir)).toBe(false);

    // 3. Invoke standalone stop_worker with empty-scan PC -> MUST NOT confirm drained from empty env-marker scan!
    const stopExec = createStopWorkerExecutor({
      processControl: makeEmptyPc(),
      runtime,
    });

    const makeStopCmd = (id: string): ClaimedCommand<StopWorkerPayload> => ({
      outbox_id: id,
      goal_id: goalId,
      task_id: taskId,
      kind: "stop_worker",
      payload: { reason: "kill", grace_ms: 0 },
      attempts: 1,
      claim_token: "tok_r16_04",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY64",
      goal_kill_requested: true,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    });

    const makeCtx = (hasWorkerStarted: boolean, outboxIdForStart: string): ExecContext => ({
      holder: "disp-r16-04",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: true, goal_terminal: false, stop_requested: true };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.now(); },
      async getGoalSnapshot() { throw new Error("stop_worker must never read goal snapshot"); },
      async getTaskContext() {
        return {
          task_id: taskId,
          role: "worker",
          scope_globs: ["src/**"],
          has_worker_started: hasWorkerStarted,
          has_worker_exited: false,
          start_command: {
            outbox_id: outboxIdForStart,
            state: "dead",
            error_code: "claims_exhausted",
            spawn_intent_at: new Date(Date.now() - 1000).toISOString(),
            spawn_host: "host-a",
          },
        };
      },
      artifacts: {
        async putArtifact(_g, _k, bytes) { return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    });

    // Case A: Both durable host release record AND worker.started present, .cimedic/<outbox_id> deleted
    const resA = await stopExec.execute(makeStopCmd("o_r16_04_stop_a"), makeCtx(true, startOutboxId));
    expect(resA.kind).toBe("dead");
    if (resA.kind === "dead") {
      expect(resA.error_code).toBe("worker_unconfirmed");
    }

    // Case B: Durable host release record present even BEFORE worker.started was appended, .cimedic/<outbox_id> deleted
    const resB = await stopExec.execute(makeStopCmd("o_r16_04_stop_b"), makeCtx(false, startOutboxId));
    expect(resB.kind).toBe("dead");
    if (resB.kind === "dead") {
      expect(resB.error_code).toBe("worker_unconfirmed");
    }

    // Case C: Persisted worker.started=true in TaskContext even with NO host release file, .cimedic/<outbox_id> deleted
    const resC = await stopExec.execute(makeStopCmd("o_r16_04_stop_c"), makeCtx(true, "o_r16_04_started_only"));
    expect(resC.kind).toBe("dead");
    if (resC.kind === "dead") {
      expect(resC.error_code).toBe("worker_unconfirmed");
    }
  }, 15_000);

  it("trusted-command-held checkGoalHasNoActiveProcesses AND runTrustedCommand fail closed (0 snapshots created) when .cimedic/<outbox_id> is deleted for a released run (A1 C4, A2 C2)", async () => {
    const root = makeTempDir("cimedic-r16-04-snap-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r16_04_snap";
    const taskId = "t_r16_04_snap";
    const startOutboxId = `o_r16_04_snap_${Date.now()}_${process.pid}`;
    const runtime = createFsExecutionRuntime(dataDir);
    const metaDir = runtime.metaDirForTask(taskId, startOutboxId);
    const treeDir = path.join(dataDir, "workspaces", taskId, "tree");
    const tempDir = path.join(dataDir, "workspaces", taskId, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    // 1. Launch and release a real worker for goalId
    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId,
      taskId,
      outboxId: startOutboxId,
      role: "worker",
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
      env: {},
    });
    sessionsToClean.push(session);
    await session.release();
    await session.wait();
    await session.waitLauncherExit();

    // 2. Delete the ENTIRE <workspace>/.cimedic directory (simulating tampered/wiped child-writable meta dir)!
    fs.rmSync(path.join(dataDir, "workspaces", taskId, ".cimedic"), { recursive: true, force: true });
    expect(fs.existsSync(metaDir)).toBe(false);

    // 3. checkGoalHasNoActiveProcesses MUST return false (fail closed, NOT trust empty env-marker scan)!
    const noActive = await checkGoalHasNoActiveProcesses({
      dataDir,
      goalId,
      excludeOutboxId: "o_r16_04_review_next",
      taskIds: [taskId],
      outboxIds: [startOutboxId],
      processControl: makeEmptyPc(),
    });
    expect(noActive).toBe(false);

    // 4. Full createTrustedCommandRunner.runTrustedCommand snapshot admission MUST return retry{active_goal_process}
    //    and create ZERO snapshots / ZERO command executions!
    const sentinel = path.join(root, "executed.txt");
    const repoRoot = path.join(root, "repo");
    const fixturesRoot = path.join(repoRoot, "fixtures");
    const fixtureDir = path.join(fixturesRoot, "shop");
    const workDir = path.join(root, "work");
    fs.mkdirSync(path.join(fixtureDir, "scripts"), { recursive: true });
    fs.mkdirSync(path.join(fixtureDir, "mocks"), { recursive: true });
    fs.mkdirSync(path.join(workDir, "tests"), { recursive: true });
    fs.mkdirSync(path.join(fixtureDir, "patches"), { recursive: true });
    fs.writeFileSync(path.join(fixtureDir, "patches", "noop.patch"), "", "utf8");
    fs.writeFileSync(path.join(fixtureDir, "scripts", "setup.sh"), "#!/bin/sh\nexit 0\n", "utf8");
    fs.writeFileSync(path.join(fixtureDir, "mocks", "noop.json"), JSON.stringify({ mode: "noop", patch: "patches/noop.patch" }), "utf8");
    fs.writeFileSync(
      path.join(workDir, "tests", "run.mjs"),
      `import fs from "node:fs"; fs.writeFileSync(${JSON.stringify(sentinel)}, "EXECUTED");`,
      "utf8",
    );

    const treeHash = computeDirectoryTreeHashSync(workDir);
    const argv = [process.execPath, "tests/run.mjs"];
    const argvSha256 = payloadSha256(argv);
    const manifestObj = {
      name: "shop",
      allowed_scope: ["src/**"],
      acceptance: { command_id: "test", argv },
      scenarios: [{ id: "s1", base_commit: "a".repeat(40), script: "scripts/setup.sh", mock: "mocks/noop.json" }],
    };
    const manifestBytes = Buffer.from(JSON.stringify(manifestObj, null, 2), "utf8");
    const manifestSha = createHash("sha256").update(manifestBytes).digest("hex");
    fs.writeFileSync(path.join(fixtureDir, "cimedic.json"), manifestBytes);

    const lockEntry: TrustedLockEntry = {
      name: "shop",
      manifest_sha256: manifestSha,
      scenarios: [{ id: "s1", base_commit: "a".repeat(40), base_tree: treeHash, trusted_trees: [treeHash] }],
    };
    fs.writeFileSync(path.join(fixturesRoot, "TRUSTED.lock"), JSON.stringify({ entries: [lockEntry] }, null, 2), "utf8");

    const runner = createTrustedCommandRunner({
      repoRoot,
      dataDir,
      useSeatbelt: false,
    });
    const snapRoot = path.join(dataDir, "trusted-snapshots");
    const snapsBefore = fs.existsSync(snapRoot) ? fs.readdirSync(snapRoot).length : 0;

    const trustedRes = await runner.runTrustedCommand({
      lockEntry,
      manifestBytes,
      scenario: "s1",
      command_id: "test",
      argv_sha256: argvSha256,
      role: "base",
      srcDir: workDir,
      sandbox: "worktree",
      goalId,
      taskId: "t_review_next",
      outboxId: "o_r16_04_review_next",
      timeoutMs: 5000,
    });

    expect(trustedRes.ok).toBe(false);
    if (!trustedRes.ok) {
      expect(trustedRes.code).toBe("retry");
      expect(trustedRes.reason).toBe("active_goal_process");
    }
    expect(fs.existsSync(sentinel)).toBe(false);
    const snapsAfter = fs.existsSync(snapRoot) ? fs.readdirSync(snapRoot).length : 0;
    expect(snapsAfter).toBe(snapsBefore);
  }, 15_000);
});
