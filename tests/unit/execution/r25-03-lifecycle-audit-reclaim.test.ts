// R25-03 (A1 #4 + A2 #4): a lost lifecycle exit audit must not skip Group B reclamation
// or terminal evidence, and stop_worker must not invent a normal crashed exit over that marker.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";
import { createFsExecutionRuntime } from "../../../src/execution/adapters/runtime/fs-runtime.js";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import {
  createStopWorkerExecutor,
  type StopWorkerPayload,
} from "../../../src/execution/application/stop-worker-executor.js";
import type {
  ClaimedCommand,
  ExecContext,
  GoalSnapshot,
  PriorTrace,
} from "../../../src/execution/ports/executor-context.js";
import type { ProcessControl, ScannedProcess } from "../../../src/execution/ports/process-control.js";
import type { Sandbox } from "../../../src/execution/ports/sandbox.js";
import type { Vcs } from "../../../src/execution/ports/vcs.js";
import type { WorkerExitInfo, WorkerRunner } from "../../../src/execution/ports/worker-runner.js";

const tmpDirs: string[] = [];
const sessions: LauncherSession[] = [];
const pgids: number[] = [];

function makeTemp(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const pgid of pgids.splice(0)) {
    try { process.kill(-pgid, "SIGKILL"); } catch { /* ignore */ }
    try { process.kill(pgid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const s of sessions.splice(0)) {
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 300))]); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function goalFor(goalId: string): GoalSnapshot {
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
    limits_snapshot: { worker_timeout_ms: 600_000, guard_output_bytes_max: 4096 },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };
}

function makeVcs(): Vcs {
  return {
    async initIntegrationRepo() {},
    async listTree() { return []; },
    async exportTree() {},
    async computeTreeHash() { return "0".repeat(40); },
    async hashFileNoWrite() { return "0".repeat(40); },
    async commitSnapshot(_r, b) { return { resultCommit: b, diffText: "", files: [] }; },
    async diffNames() { return []; },
    async diffText() { return ""; },
    async countObjects() { return 0; },
  };
}

function makeCtx(goal: GoalSnapshot): ExecContext {
  return {
    holder: "disp",
    host_id: "host-a",
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() { return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }; },
    async beginSpawn() { return { ok: true }; },
    async appendProgress() {},
    onWake() { return () => {}; },
    async pause() {},
    async nowMs() { return Date.parse("2026-11-29T00:00:05.000Z"); },
    async getGoalSnapshot() { return goal; },
    async getTaskContext() { return null; },
    artifacts: {
      async putArtifact(_g, _k, bytes) { return { sha256: "d".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
      async getArtifact() { return new Uint8Array(0); },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
}

function countingPc(): ProcessControl & { readonly scans: () => number } {
  let scans = 0;
  const empty: ScannedProcess[] = [];
  const pc: ProcessControl & { readonly scans: () => number } = {
    scans: () => scans,
    async scanByOutbox() {
      scans += 1;
      return empty;
    },
    async scanGroup() { return empty; },
    async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
    async isGroupEmpty() { return true; },
    async signalGroup() {},
    async isPidAlive() { return false; },
    async readProcStartTime() { return null; },
    async signalPid() {},
  };
  return pc;
}

describe("R25-03 missing lifecycle audit still reclaims and keeps evidence", () => {
  it("reclaims Group B and saves the L0 checkpoint before retrying an incomplete exit audit", async () => {
    const dataDir = makeTemp("cimedic-r25-03-exec-");
    const GOAL_ID = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const TASK_ID = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const outboxId = "o_01ARZ3NDEKTSV4RRFFQ69G5FA2";
    const goal = goalFor(GOAL_ID);
    const vcs = makeVcs();
    const pc = countingPc();
    const sandbox: Sandbox = {
      async prepare(spec) {
        const treeDir = path.join(dataDir, "workspaces", spec.taskId, "tree");
        const metaDir = path.join(dataDir, "workspaces", spec.taskId, ".cimedic", spec.outboxId);
        const tempDir = path.join(dataDir, "workspaces", spec.taskId, "tmp");
        fs.mkdirSync(treeDir, { recursive: true });
        fs.mkdirSync(metaDir, { recursive: true });
        fs.mkdirSync(tempDir, { recursive: true });
        return { workspace: { treeDir, metaDir, tempDir, writeConfinement: "none" }, async dispose() {} };
      },
    };
    const info: WorkerExitInfo = {
      exitCode: null,
      signal: "SIGKILL",
      groupEmptyConfirmed: false,
      launcherExitedAbnormally: true,
      lifecycleFlushIncomplete: true,
      l0Exceeded: { resource: "output", observed: 99, threshold: 10 },
    };
    const runner: WorkerRunner = {
      async start() {
        return {
          handle: {
            pgid: 4242,
            launcherPid: 4241,
            leaderStart: "1764200000.000701",
            async release() {},
            async stop() { return true; },
            async shortenGrace() { return true; },
            async wait() { return info; },
          },
          async dispose() {},
        };
      },
    };
    const runtime = createFsExecutionRuntime(dataDir, vcs);
    const executor = createStartWorkerExecutor({
      sandbox,
      vcs,
      runner,
      processControl: pc,
      runtime,
      verifyTrust: async () => ({ ok: true }),
      wakePollMs: 20,
    });
    const cmd: ClaimedCommand = {
      outbox_id: outboxId,
      goal_id: GOAL_ID,
      task_id: TASK_ID,
      kind: "start_worker",
      payload: {
        mode: "noop",
        base: { kind: "fixture", commit: "a".repeat(40) },
        scope_globs: ["src/**"],
        mock_output: null,
      },
      attempts: 1,
      claim_token: "tok",
      claimed_at: "2026-11-29T00:00:00.000Z",
      enqueued_event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FA0",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };
    const res = await executor.execute(cmd, makeCtx(goal));
    expect(res.kind).toBe("retry");
    expect(pc.scans(), "confirmPriorGone did not scan before the missing-audit retry").toBeGreaterThan(0);
    const metaDir = path.join(dataDir, "workspaces", TASK_ID, ".cimedic", outboxId);
    const pending = runtime.readPendingOutputState?.(metaDir);
    expect(pending?.status).toBe("ok");
    if (pending?.status === "ok") {
      expect(pending.record.l0Violation?.resource).toBe("output");
    }
  }, 20_000);

  it("reclaims a residual group on recover before refusing a normal completion for a missing audit", async () => {
    const dataDir = makeTemp("cimedic-r25-03-recover-");
    const GOAL_ID = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const TASK_ID = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const outboxId = "o_01ARZ3NDEKTSV4RRFFQ69G5FA3";
    const goal = goalFor(GOAL_ID);
    const vcs = makeVcs();
    const pc = countingPc();
    const runtime = createFsExecutionRuntime(dataDir, vcs);
    runtime.markLifecycleAuditMissing?.(outboxId);
    const sandbox: Sandbox = {
      async prepare() {
        throw new Error("recover must not prepare a new workspace");
      },
    };
    const runner: WorkerRunner = {
      async start() { throw new Error("recover must not start again"); },
    };
    const executor = createStartWorkerExecutor({
      sandbox,
      vcs,
      runner,
      processControl: pc,
      runtime,
      verifyTrust: async () => ({ ok: true }),
    });
    const cmd: ClaimedCommand = {
      outbox_id: outboxId,
      goal_id: GOAL_ID,
      task_id: TASK_ID,
      kind: "start_worker",
      payload: {
        mode: "noop",
        base: { kind: "fixture", commit: "a".repeat(40) },
        scope_globs: ["src/**"],
        mock_output: null,
      },
      attempts: 2,
      claim_token: "tok",
      claimed_at: "2026-11-29T00:00:00.000Z",
      enqueued_event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FA0",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: "2026-11-29T00:00:01.000Z",
      spawn_host: "host-a",
    };
    const prior: PriorTrace = {
      spawn_intent_at: "2026-11-29T00:00:01.000Z",
      spawn_host: "host-a",
      events_for_outbox: [{ type: "worker.exited", payload: { reason: "timeout" } }],
    };
    const warns: unknown[] = [];
    const ctx = makeCtx(goal);
    ctx.logger.warn = (...args: unknown[]) => {
      warns.push(args);
    };
    const res = await executor.recover(cmd, prior, ctx);
    expect(pc.scans(), "recover returned before reclaiming the residual group").toBeGreaterThan(0);
    expect(res.kind).toBe("complete");
    if (res.kind === "complete") {
      expect(res.drafts).toEqual([]);
    }
    expect(JSON.stringify(warns)).toContain("lifecycle_exit_audit_missing");
  }, 20_000);

  it("does not synthesize worker.exited crashed when the lifecycle audit marker is set", async () => {
    const dataDir = makeTemp("cimedic-r25-03-stop-");
    const taskId = "t_r25_03_stop";
    const startOutboxId = "o_r25_03_stop_start";
    const runtime = createFsExecutionRuntime(dataDir);
    const metaDir = runtime.metaDirForTask(taskId, startOutboxId);
    fs.mkdirSync(metaDir, { recursive: true });
    const markerDir = path.join(dataDir, ".host-lifecycle-audit-missing");
    fs.mkdirSync(markerDir, { recursive: true });
    fs.writeFileSync(
      path.join(markerDir, `${startOutboxId}.json`),
      `${JSON.stringify({ v: 1, outbox_id: startOutboxId, lifecycle_audit_missing: true })}\n`,
      "utf8",
    );
    const stopExec = createStopWorkerExecutor({
      processControl: countingPc(),
      runtime: {
        ...runtime,
        readTrackedDescendants: () => ({ entries: [], drained: false }),
      },
    });
    const cmd: ClaimedCommand<StopWorkerPayload> = {
      outbox_id: "o_r25_03_stop_cmd",
      goal_id: "g_r25_03_stop",
      task_id: taskId,
      kind: "stop_worker",
      payload: { reason: "kill", grace_ms: 0 },
      attempts: 1,
      claim_token: "tok",
      claimed_at: "2026-11-29T00:00:00.000Z",
      enqueued_event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FA0",
      goal_kill_requested: true,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };
    const ctx = makeCtx(goalFor("g_r25_03_stop"));
    const patched: ExecContext = {
      ...ctx,
      async getTaskContext() {
        return {
          task_id: taskId,
          role: "worker",
          scope_globs: ["src/**"],
          has_worker_started: true,
          has_worker_exited: false,
          start_command: {
            outbox_id: startOutboxId,
            state: "dead",
            error_code: "claims_exhausted",
            spawn_intent_at: "2026-11-29T00:00:01.000Z",
            spawn_host: "host-a",
          },
        };
      },
    };
    const res = await stopExec.execute(cmd, patched);
    expect(res.kind, JSON.stringify(res)).toBe("dead");
    if (res.kind === "dead") {
      expect(res.error_code).toBe("worker_unconfirmed");
      expect(res.error).toContain("lifecycle");
    }
    if (res.kind === "complete") {
      expect(res.drafts.some((d) => d.type === "worker.exited")).toBe(false);
    }
  }, 20_000);

  it("writes the missing-audit marker under both the custody id and the domain outbox id", async () => {
    const root = makeTemp("cimedic-r25-03-marker-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "reviews", "t_r25_03", ".cimedic", "o_r25_03_custody");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });
    const custodyId = "o_r25_03_custody";
    const domainId = "o_r25_03_domain";
    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_r25_03_marker",
      taskId: "t_r25_03",
      outboxId: custodyId,
      lifecycleOutboxId: domainId,
      role: "review",
      useSeatbelt: false,
      workerTimeoutMs: 20_000,
      command: process.execPath,
      args: ["-e", "setInterval(()=>{},1000);"],
      env: {},
    });
    sessions.push(session);
    await session.release();
    pgids.push(session.launcherPid);
    const lifeDir = path.join(dataDir, "lifecycle");
    fs.rmSync(lifeDir, { recursive: true, force: true });
    fs.writeFileSync(lifeDir, "not-a-directory\n");
    session.closeParentPipe();
    await Promise.race([session.wait(), new Promise<void>((r) => setTimeout(r, 6_000))]);
    const markerDir = path.join(dataDir, ".host-lifecycle-audit-missing");
    expect(fs.existsSync(path.join(markerDir, `${custodyId}.json`)), "custody marker missing").toBe(true);
    expect(fs.existsSync(path.join(markerDir, `${domainId}.json`)), "domain marker missing").toBe(true);
  }, 20_000);

  it("keeps the claim when a live group is still unconfirmed", async () => {
    const dataDir = makeTemp("cimedic-r26-05-live-");
    const GOAL_ID = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const TASK_ID = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const outboxId = "o_01ARZ3NDEKTSV4RRFFQ69G5FA4";
    const runtime = createFsExecutionRuntime(dataDir, makeVcs());
    runtime.markLifecycleAuditMissing?.(outboxId);
    const pc = countingPc();
    const realScan = pc.scanByOutbox.bind(pc);
    pc.scanByOutbox = async () => {
      await realScan("x");
      return [{
        pid: 99001,
        pgid: 99001,
        startTime: "1764200000.000701",
        cpuSeconds: 0,
        rssMib: 1,
        command: "node",
        hasEnvMarker: false,
        envReadable: true,
      }];
    };
    const executor = createStartWorkerExecutor({
      sandbox: { async prepare() { throw new Error("must not prepare"); } },
      vcs: makeVcs(),
      runner: { async start() { throw new Error("must not start"); } },
      processControl: pc,
      runtime,
      verifyTrust: async () => ({ ok: true }),
    });
    const cmd: ClaimedCommand = {
      outbox_id: outboxId,
      goal_id: GOAL_ID,
      task_id: TASK_ID,
      kind: "start_worker",
      payload: { mode: "noop", base: { kind: "fixture", commit: "a".repeat(40) }, scope_globs: ["src/**"], mock_output: null },
      attempts: 2,
      claim_token: "tok",
      claimed_at: "2026-11-29T00:00:00.000Z",
      enqueued_event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FA0",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: "2026-11-29T00:00:01.000Z",
      spawn_host: "host-a",
    };
    const prior: PriorTrace = {
      spawn_intent_at: "2026-11-29T00:00:01.000Z",
      spawn_host: "host-a",
      events_for_outbox: [{ type: "worker.exited", payload: { reason: "timeout" } }],
    };
    const res = await executor.recover(cmd, prior, makeCtx(goalFor(GOAL_ID)));
    expect(res.kind).toBe("retry");
    if (res.kind === "retry") expect(res.error).toContain("worker_unconfirmed");
  }, 20_000);

  it("refuses to replay an empty group when worker.exited was never committed", async () => {
    const dataDir = makeTemp("cimedic-r26-05-empty-");
    const GOAL_ID = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const TASK_ID = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const outboxId = "o_01ARZ3NDEKTSV4RRFFQ69G5FA5";
    const runtime = createFsExecutionRuntime(dataDir, makeVcs());
    runtime.markLifecycleAuditMissing?.(outboxId);
    const executor = createStartWorkerExecutor({
      sandbox: { async prepare() { throw new Error("must not prepare"); } },
      vcs: makeVcs(),
      runner: { async start() { throw new Error("must not start"); } },
      processControl: countingPc(),
      runtime,
      verifyTrust: async () => ({ ok: true }),
    });
    const cmd: ClaimedCommand = {
      outbox_id: outboxId,
      goal_id: GOAL_ID,
      task_id: TASK_ID,
      kind: "start_worker",
      payload: { mode: "noop", base: { kind: "fixture", commit: "a".repeat(40) }, scope_globs: ["src/**"], mock_output: null },
      attempts: 2,
      claim_token: "tok",
      claimed_at: "2026-11-29T00:00:00.000Z",
      enqueued_event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FA0",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: "2026-11-29T00:00:01.000Z",
      spawn_host: "host-a",
    };
    const prior: PriorTrace = {
      spawn_intent_at: "2026-11-29T00:00:01.000Z",
      spawn_host: "host-a",
      events_for_outbox: [],
    };
    const res = await executor.recover(cmd, prior, makeCtx(goalFor(GOAL_ID)));
    expect(res.kind).toBe("retry");
    if (res.kind === "retry") expect(res.error).toContain("lifecycle_exit_audit_incomplete");
    if (res.kind === "complete") {
      expect(res.drafts.some((d) => d.type === "worker.exited")).toBe(false);
    }
  }, 20_000);
});
