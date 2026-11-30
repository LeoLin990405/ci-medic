// R29-05: a parent that exits before the exit-frame ACK must not leave lifecycle_audit_missing
// set when the launcher already wrote the full process-sourced exit row. recover and stop_worker
// complete from that durable row. This test never calls reconcile or clear helpers.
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
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import type { Vcs } from "../../../src/execution/ports/vcs.js";
import type { StartWorkerPayload } from "../../../src/execution/application/start-worker-executor.js";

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
  for (const session of sessions.splice(0)) {
    try { session.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([session.wait(), new Promise<void>((r) => setTimeout(r, 300))]); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function emptyPc(): ProcessControl {
  return {
    async scanByOutbox() { return []; },
    async scanGroup() { return []; },
    async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
    async isGroupEmpty() { return true; },
    async signalGroup() {},
    async isPidAlive() { return false; },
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

function ctxFor(goal: GoalSnapshot, task?: ExecContext["getTaskContext"]): ExecContext {
  return {
    holder: "disp-r29-05",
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
    async getGoalSnapshot() { return goal; },
    async getTaskContext(taskId) {
      return task ? task(taskId) : null;
    },
    artifacts: {
      async putArtifact(_g, _k, bytes) { return { sha256: "d".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
      async getArtifact() { return new Uint8Array(0); },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
}

describe("R29-05 parent disconnect versus durable exit audit", () => {
  // R30-05: each recovery path proves reconciliation from its OWN independent launcher run + dataDir
  // (a copied dataDir cannot carry the host-RAM custody key, so the fixtures must be launched separately).
  async function runDisconnectScenario(tag: string): Promise<{ dataDir: string; goalId: string; taskId: string; outboxId: string }> {
    const root = makeTemp(`cimedic-r29-05-${tag}-`);
    const dataDir = path.join(root, "data");
    const goalId = `g_r29_05_${tag}`;
    const taskId = `t_r29_05_${tag}`;
    const outboxId = `o_r29_05_${tag}`;
    const metaDir = path.join(dataDir, "workspaces", taskId, ".cimedic", outboxId);
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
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
      useSeatbelt: false,
      workerTimeoutMs: 20_000,
      l0Config: { maxConsecutivePsErrors: 1000 },
      command: process.execPath,
      args: ["-e", "setTimeout(() => process.exit(0), 700)"],
      env: {},
    });
    sessions.push(session);
    const started = await session.release();
    pgids.push(session.launcherPid, started.pgid);
    session.closeOutputPipes();
    session.closeParentPipe();
    await Promise.race([session.waitLauncherExit(), new Promise<void>((r) => setTimeout(r, 8_000))]);

    const lifePath = path.join(dataDir, "lifecycle", `${goalId}.jsonl`);
    const life = fs.existsSync(lifePath) ? fs.readFileSync(lifePath, "utf8") : "";
    const rows = life
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0)
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    const exitRow = rows.find((row) => row["kind"] === "exit" && row["source"] === "process" && row["outbox_id"] === outboxId);
    expect(exitRow, life).toBeTruthy();
    expect(exitRow?.["goal_id"]).toBe(goalId);
    expect(exitRow?.["task_id"]).toBe(taskId);
    expect(typeof exitRow?.["pgid"]).toBe("number");
    expect(exitRow?.["wall_ts"]).toBeTruthy();
    expect(exitRow?.["leader_start"]).toBeTruthy();
    expect(exitRow?.["exit_code"] !== undefined || exitRow?.["signal"] !== undefined).toBe(true);
    return { dataDir, goalId, taskId, outboxId };
  }

  it("completes recover and stop_worker after the parent drops the exit frame", async () => {
    const recoverFx = await runDisconnectScenario("recover");
    const { dataDir, goalId, taskId, outboxId } = recoverFx;

    const runtime = createFsExecutionRuntime(dataDir, makeVcs());
    const recoverExec = createStartWorkerExecutor({
      sandbox: { async prepare() { throw new Error("must not prepare"); } },
      vcs: makeVcs(),
      runner: { async start() { throw new Error("must not start"); } },
      processControl: emptyPc(),
      runtime,
      verifyTrust: async () => ({ ok: true }),
    });
    const recoverCmd: ClaimedCommand<StartWorkerPayload> = {
      outbox_id: outboxId,
      goal_id: goalId,
      task_id: taskId,
      kind: "start_worker",
      payload: { mode: "noop", base: { kind: "fixture", commit: "a".repeat(40) }, scope_globs: ["src/**"], mock_output: null },
      attempts: 2,
      claim_token: "tok",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_r29_05_recover",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: "2026-11-30T00:00:01.000Z",
      spawn_host: "host-a",
    };
    const prior: PriorTrace = {
      spawn_intent_at: "2026-11-30T00:00:01.000Z",
      spawn_host: "host-a",
      events_for_outbox: [],
    };
    const recovered = await recoverExec.recover(recoverCmd, prior, ctxFor(goalFor(goalId)));
    expect(recovered.kind, JSON.stringify(recovered)).toBe("complete");
    if (recovered.kind === "complete") {
      expect(recovered.drafts.some((d) => d.type === "worker.exited")).toBe(true);
    }

    // Independent fixture for stop_worker: its own launcher run + dataDir, untouched by recover above.
    const stopFx = await runDisconnectScenario("stop");
    const stopRuntime = createFsExecutionRuntime(stopFx.dataDir, makeVcs());
    const stopExec = createStopWorkerExecutor({
      processControl: emptyPc(),
      runtime: stopRuntime,
    });
    const stopCmd: ClaimedCommand<StopWorkerPayload> = {
      outbox_id: "stop_r29_05",
      goal_id: stopFx.goalId,
      task_id: stopFx.taskId,
      kind: "stop_worker",
      payload: { reason: "kill", grace_ms: 0 },
      attempts: 1,
      claim_token: "tok",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_r29_05_stop",
      goal_kill_requested: true,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };
    const stopped = await stopExec.execute(stopCmd, ctxFor(goalFor(stopFx.goalId), async () => ({
      task_id: stopFx.taskId,
      role: "worker",
      scope_globs: ["src/**"],
      has_worker_started: true,
      has_worker_exited: false,
      start_command: {
        outbox_id: stopFx.outboxId,
        state: "dead",
        error_code: "claims_exhausted",
        spawn_intent_at: "2026-11-30T00:00:01.000Z",
        spawn_host: "host-a",
      },
    })));
    expect(stopped.kind, JSON.stringify(stopped)).toBe("complete");
    if (stopped.kind === "complete") {
      expect(stopped.drafts.some((d) => d.type === "worker.exited")).toBe(true);
    }
  }, 20_000);
});
