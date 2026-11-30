// R23-01 (A1 #1 / C6-TR-08a[h,i], design D-3, R40/R40a): stop_worker MUST reserve independent
// bounded budgets for the base and head reclaim phases (or run them concurrently while preserving
// strict A->B order within each phase). A base scan/reclaim delay that exhausts the overall deadline
// MUST NOT skip the head identity scan + signal: a live verifiable head process must still be stopped.
// The overall cleared conclusion remains the conjunction of BOTH phases confirming disappearance.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  createFsExecutionRuntime,
  createStopWorkerExecutor,
  reviewHeadCustodyOutboxId,
  reviewHeadMetaDir,
  type ClaimedCommand,
  type ExecContext,
  type StopWorkerPayload,
} from "../../../src/execution/index.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import type { Vcs } from "../../../src/execution/ports/vcs.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

const dummyVcs: Vcs = {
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

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function makeCtx(taskId: string, getTaskContext: ExecContext["getTaskContext"]): ExecContext {
  return {
    holder: "disp-r23-01",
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
    getTaskContext,
    artifacts: {
      async putArtifact(_g, _k, bytes) { return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
      async getArtifact() { return new Uint8Array(0); },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
}

describe("R23-01: base reclaim budget exhaustion must not starve head identity scan + signal", () => {
  it("head still receives SIGKILL after identity verification when the base scan exhausts the overall deadline", async () => {
    const root = makeTempDir("cimedic-r23-01-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r23_01";
    const taskId = "t_r23_01";
    const outboxId = "o_r23_01";
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
    const metaDir = runtime.metaDirForReview!(taskId, outboxId);
    const headMetaDir = reviewHeadMetaDir(metaDir);
    const headOutboxId = reviewHeadCustodyOutboxId(outboxId);
    const basePgid = 56101;
    const headPgid = 56201;
    const baseStart = "1764333000.111111";
    const headStart = "1764333000.222222";

    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(headMetaDir, { recursive: true });
    fs.writeFileSync(
      path.join(metaDir, "review.pid"),
      JSON.stringify({ goal_id: goalId, outbox_id: outboxId, leader_pid: basePgid, pgid_B: basePgid, leader_start: baseStart }) + "\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(headMetaDir, "review.pid"),
      JSON.stringify({ goal_id: goalId, outbox_id: headOutboxId, leader_pid: headPgid, pgid_B: headPgid, leader_start: headStart }) + "\n",
      "utf8",
    );

    let headAlive = true;
    let headScanCount = 0;
    const headSignals: string[] = [];
    const pc: ProcessControl = {
      async scanGroup(pgid) {
        if (pgid === basePgid) {
          // Fault injection: base scan stalls past the overall hard deadline (900ms).
          await new Promise((r) => setTimeout(r, 1500));
          return [];
        }
        if (pgid === headPgid) {
          headScanCount += 1;
          if (headAlive) {
            return [{ pid: headPgid, pgid: headPgid, startTime: headStart, cpuSeconds: 0, rssMib: 1, command: "node head", hasEnvMarker: true, envReadable: true }];
          }
        }
        return [];
      },
      async scanByOutbox(scanOutboxId) {
        if (scanOutboxId === outboxId) {
          // Base final marker scan also stalls, consuming the remaining overall budget so the
          // sequential head phase would start with an already-exhausted deadline.
          await new Promise((r) => setTimeout(r, 1500));
        }
        return [];
      },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty(pgid) { return pgid === headPgid ? !headAlive : pgid !== basePgid; },
      async signalGroup(pgid, sig) {
        if (pgid === headPgid) {
          headSignals.push(String(sig));
          if (sig === "SIGKILL") headAlive = false;
        }
      },
      async isPidAlive(pid) { return pid === headPgid && headAlive; },
      async readProcIdentity() { return null; },
      async readProcStartTime() { return headStart; },
      async signalPid() {},
    };

    const stopExec = createStopWorkerExecutor({ processControl: pc, runtime, hardDeadlineMs: 900 });
    const cmd = {
      outbox_id: "o_stop_r23_01", goal_id: goalId, task_id: taskId, kind: "stop_worker",
      payload: { reason: "kill", grace_ms: 0 },
      attempts: 1, claim_token: "tok", claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY23",
      goal_kill_requested: true, goal_terminal: false, spawn_intent_at: null, spawn_host: null,
    } as ClaimedCommand<StopWorkerPayload>;
    const ctx = makeCtx(taskId, async () => ({
      task_id: taskId, role: "reviewer" as const, scope_globs: ["src/**"],
      has_worker_started: true, has_review_started: true, has_worker_exited: false, has_review_result: false,
      start_command: { outbox_id: outboxId, spawn_host: "host-a", spawn_intent_at: new Date().toISOString(), state: "running" },
    }));

    const res = await stopExec.execute(cmd, ctx);

    // The head MUST have undergone identity verification and received a clean stop signal even
    // though the base phase consumed the entire overall deadline.
    expect(headScanCount).toBeGreaterThan(0);
    expect(headSignals).toContain("SIGKILL");
    expect(headAlive).toBe(false);
    // Base never confirmed disappearance -> overall stop stays unconfirmed (conjunction of both phases).
    expect(res.kind).toBe("dead");
    expect((res as { error_code?: string }).error_code).toBe("worker_unconfirmed");
  }, 15_000);
});
