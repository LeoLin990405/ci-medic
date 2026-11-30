// R17-03 (Auditor 1 C3, Auditor 2 C2 / R45b④, C6-STOP-01, C6-TR-08a[m]):
// When `.host-run-state/<outboxId>.json` is corrupt, takeover (`stop_worker`), `start_worker` recovery/cleanup,
// AND review recovery (`stopReviewGroupB`) MUST NOT return early before running independently verifiable
// Group A (`launcher.json`) and Group B (`worker.pid`/`review.pid` + live start_time + CIMEDIC_OUTBOX_ID) stop steps!
// They MUST actually terminate the verifiable live Group A/B processes, refuse any ledger authorized only by the
// corrupt host record, AND preserve `corrupt` into the final `unconfirmed` outcome so capacity remains held!
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";
import {
  createFsExecutionRuntime,
  createProcessControl,
  createStartWorkerExecutor,
  createStopWorkerExecutor,
  type ClaimedCommand,
  type ExecContext,
  type StartWorkerPayload,
  type StopWorkerPayload,
} from "../../../src/execution/index.js";
import type { Vcs } from "../../../src/execution/ports/vcs.js";
import { createFsReviewMetaPort } from "../../../src/review/index.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];
const pgidsToClean: number[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function isGroupAliveKernel(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

function makeNoopVcs(): Vcs {
  return {
    async initIntegrationRepo() {},
    async listTree() { return []; },
    async exportTree() {},
    async computeTreeHash() { return "a".repeat(40); },
    async hashFileNoWrite() { return "a".repeat(40); },
    async commitSnapshot(_r, b) { return { resultCommit: b, diffText: "", files: [] }; },
    async diffNames() { return []; },
    async diffText() { return ""; },
    async countObjects() { return 0; },
  };
}

afterEach(async () => {
  for (const pgid of pgidsToClean.splice(0)) {
    try { process.kill(-pgid, "SIGKILL"); } catch { /* ignore */ }
    try { process.kill(pgid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const s of sessionsToClean.splice(0)) {
    try { await s.stop(0); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 300))]); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R17-03: Corrupt host run state MUST still terminate independently verifiable Group A/B while staying unconfirmed", () => {
  it("stop_worker terminates live independently verifiable Group A + Group B despite corrupt .host-run-state AND returns dead{worker_unconfirmed} (A1 C3, A2 C2)", async () => {
    const root = makeTempDir("cimedic-r17-03-stop-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r17_03_stop";
    const taskId = "t_r17_03_stop";
    const outboxId = `o_r17_03_stop_${Date.now()}_${process.pid}`;
    const runtime = createFsExecutionRuntime(dataDir, makeNoopVcs());
    const metaDir = runtime.metaDirForTask(taskId, outboxId);
    const treeDir = path.join(dataDir, "workspaces", taskId, "tree");
    const tempDir = path.join(dataDir, "workspaces", taskId, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId,
      taskId,
      outboxId,
      role: "worker",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000);"],
      env: {},
      useSeatbelt: false,
    });
    sessionsToClean.push(session);
    const started = await session.release();
    pgidsToClean.push(session.launcherPid, started.pgid);
    expect(isGroupAliveKernel(started.pgid)).toBe(true);

    // Corrupt .host-run-state/<outboxId>.json while Group A & Group B are STILL ALIVE!
    fs.writeFileSync(path.join(dataDir, ".host-run-state", `${outboxId}.json`), "{corrupt-json", "utf8");

    const stopExec = createStopWorkerExecutor({
      processControl: createProcessControl(),
      runtime,
    });
    const stopCmd: ClaimedCommand<StopWorkerPayload> = {
      outbox_id: `o_r17_03_stopcmd_${Date.now()}`,
      goal_id: goalId,
      task_id: taskId,
      kind: "stop_worker",
      payload: { reason: "kill", grace_ms: 0 },
      attempts: 1,
      claim_token: "tok_r17_03",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY84",
      goal_kill_requested: true,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };
    const ctx: ExecContext = {
      holder: "disp-r17-03",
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
          has_worker_started: true,
          has_worker_exited: false,
          start_command: {
            outbox_id: outboxId,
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
    };

    const res = await stopExec.execute(stopCmd, ctx);

    // 1. Independently verifiable live Group B (and Group A) MUST be terminated!
    expect(isGroupAliveKernel(started.pgid)).toBe(false);
    expect(isGroupAliveKernel(session.launcherPid)).toBe(false);
    // 2. Final outcome MUST stay unconfirmed (retaining capacity because host state is corrupt)!
    expect(res.kind).toBe("dead");
    if (res.kind === "dead") {
      expect(res.error_code).toBe("worker_unconfirmed");
    }
  }, 15_000);

  it("start_worker.cleanup() AND review stopReviewGroupB() BOTH terminate verifiable live Group B despite corrupt .host-run-state while returning unconfirmed (A1 C3, A2 C2)", async () => {
    const root = makeTempDir("cimedic-r17-03-cleanrev-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r17_03_cr";
    const runtime = createFsExecutionRuntime(dataDir, makeNoopVcs());
    const pc = createProcessControl();

    // Part A: start_worker.cleanup() with live Group B + corrupt .host-run-state
    const workerTaskId = "t_r17_03_w";
    const workerOutbox = `o_r17_03_w_${Date.now()}_${process.pid}`;
    const workerMetaDir = runtime.metaDirForTask(workerTaskId, workerOutbox);
    const workerTreeDir = path.join(dataDir, "workspaces", workerTaskId, "tree");
    const workerTempDir = path.join(dataDir, "workspaces", workerTaskId, "tmp");
    fs.mkdirSync(workerMetaDir, { recursive: true });
    fs.mkdirSync(workerTreeDir, { recursive: true });
    fs.mkdirSync(workerTempDir, { recursive: true });

    const wSession = await startLauncher({
      dataDir,
      metaDir: workerMetaDir,
      treeDir: workerTreeDir,
      tempDir: workerTempDir,
      goalId,
      taskId: workerTaskId,
      outboxId: workerOutbox,
      role: "worker",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000);"],
      env: {},
      useSeatbelt: false,
    });
    sessionsToClean.push(wSession);
    const wStarted = await wSession.release();
    pgidsToClean.push(wSession.launcherPid, wStarted.pgid);
    expect(isGroupAliveKernel(wStarted.pgid)).toBe(true);

    fs.writeFileSync(path.join(dataDir, ".host-run-state", `${workerOutbox}.json`), "{bad", "utf8");

    const startExec = createStartWorkerExecutor({
      vcs: makeNoopVcs(),
      sandbox: { async prepare() { throw new Error("unused"); } },
      workerRunner: { async start() { throw new Error("unused"); } },
      processControl: pc,
      runtime,
    });
    const wCmd: ClaimedCommand<StartWorkerPayload> = {
      outbox_id: workerOutbox,
      goal_id: goalId,
      task_id: workerTaskId,
      kind: "start_worker",
      payload: {
        task_id: workerTaskId,
        base_commit: "a".repeat(40),
        scope_globs: ["src/**"],
        instructions: "corrupt host cleanup",
      },
      attempts: 2,
      claim_token: "tok_r17_03_w",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY85",
      goal_kill_requested: true,
      goal_terminal: false,
      spawn_intent_at: new Date(Date.now() - 1000).toISOString(),
      spawn_host: "host-a",
    };
    const wCtx: ExecContext = {
      holder: "disp-r17-03",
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
      async getGoalSnapshot() { throw new Error("unused"); },
      async getTaskContext() { return null; },
      artifacts: {
        async putArtifact(_g, _k, bytes) { return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const cleanupRes = await startExec.cleanup(wCmd, wCtx);
    expect(isGroupAliveKernel(wStarted.pgid)).toBe(false);
    expect(cleanupRes.confirmed_gone).toBe(false);

    // Part B: review stopReviewGroupB() with live Group B + corrupt .host-run-state
    const revTaskId = "t_r17_03_rev";
    const revOutbox = `o_r17_03_rev_${Date.now()}_${process.pid}`;
    const revMetaDir = runtime.metaDirForReview!(revTaskId, revOutbox);
    const revTreeDir = path.join(dataDir, "reviews", revTaskId, "tree");
    const revTempDir = path.join(dataDir, "reviews", revTaskId, "tmp");
    fs.mkdirSync(revMetaDir, { recursive: true });
    fs.mkdirSync(revTreeDir, { recursive: true });
    fs.mkdirSync(revTempDir, { recursive: true });

    const rSession = await startLauncher({
      dataDir,
      metaDir: revMetaDir,
      treeDir: revTreeDir,
      tempDir: revTempDir,
      goalId,
      taskId: revTaskId,
      outboxId: revOutbox,
      role: "review",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000);"],
      env: {},
      useSeatbelt: false,
    });
    sessionsToClean.push(rSession);
    const rStarted = await rSession.release();
    pgidsToClean.push(rSession.launcherPid, rStarted.pgid);
    expect(isGroupAliveKernel(rStarted.pgid)).toBe(true);

    fs.writeFileSync(path.join(dataDir, ".host-run-state", `${revOutbox}.json`), "{bad", "utf8");

    const revMeta = createFsReviewMetaPort({
      dataDir,
      processControl: pc,
      authoritativeTaskStarts: async () => ({ status: "ok" as const, starts: [] }),
    });
    const revRes = await revMeta.stopReviewGroupB({
      metaDir: revMetaDir,
      outboxId: revOutbox,
      isKill: true,
      goalId,
      taskId: revTaskId,
    });
    expect(isGroupAliveKernel(rStarted.pgid)).toBe(false);
    expect(revRes.confirmedGone).toBe(false);
  }, 15_000);
});
