// R20-04 (Auditor 1 #3 + Auditor 2 #4 + Imp #1 / C6-TR-12, C6-REV-08, C6-REV-08c, C6-TR-08a[h/i], R45b):
// 1. EVERY launcher lifecycle writer (sync, async, watchdog) MUST normalize the domain outbox ID and
//    tag an explicit phase (`base`/`head`) — a head run's signal/exit rows must never carry `__head`.
// 2. recover() handover with a ready-but-UNRELEASED head must yield exactly one `interrupted; not rerun`
//    rejection with ZERO head releases (base `notified` is not head release proof).
// 3. stop_worker(reviewer) MUST verify & signal the head independently even when the base ledger is
//    corrupt / the base scan timed out.
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { appendLifecycleEvent, readLifecycleFromDir } from "../../../src/execution/adapters/lifecycle/recorder.js";
import { registerSupervisorCustodyKey } from "../../../src/execution/adapters/process/custody-key-registry.js";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";
import {
  createFsExecutionRuntime,
  createStopWorkerExecutor,
  reviewHeadCustodyOutboxId,
  reviewHeadMetaDir,
  type ClaimedCommand,
  type ExecContext,
  type PriorTrace,
  type StopWorkerPayload,
} from "../../../src/execution/index.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import type { Vcs } from "../../../src/execution/ports/vcs.js";
import { createFsReviewMetaPort, type RunReviewPayload } from "../../../src/review/index.js";
import { createRunReviewExecutorForTesting } from "../../../src/review/testing.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];
const pgidsToKill: number[] = [];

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

function seedDrainedLedger(dataDir: string, metaDir: string, outboxId: string, rootPid: number): void {
  fs.mkdirSync(metaDir, { recursive: true });
  const keyHex = "cd".repeat(32);
  registerSupervisorCustodyKey(outboxId, keyHex, dataDir, { persistToDisk: false });
  const sign = (p: string): string => createHmac("sha256", Buffer.from(keyHex, "hex")).update(p).digest("hex");
  const leaderStart = "1764333000.123456";
  fs.writeFileSync(
    path.join(metaDir, "descendants.jsonl"),
    [
      JSON.stringify({ kind: "init", root_pid: rootPid, leader_start: leaderStart, hmac: sign(`${outboxId}:init:${rootPid}:${leaderStart}`) }),
      JSON.stringify({ kind: "drained", count: 0, seq: 0, root_pid: rootPid, hmac: sign(`${outboxId}:drained:0:0:${rootPid}`) }),
    ].join("\n") + "\n",
    "utf8",
  );
}

function makeReviewCtx(taskId: string): ExecContext {
  return {
    holder: "disp-r20-04",
    host_id: "host-a",
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() { return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }; },
    async beginSpawn() { return { ok: true }; },
    async appendProgress() {},
    onWake() { return () => {}; },
    async pause() {},
    async nowMs() { return Date.now(); },
    async getGoalSnapshot() {
      return { goal_id: "g_r20_04", target: { allowed_scope: ["src/**"] }, state: "running" };
    },
    async getTaskContext(tid: string) {
      return {
        task_id: tid,
        role: "reviewer",
        scope_globs: ["src/**"],
        has_worker_started: false,
        has_review_started: false,
        has_worker_exited: false,
        has_review_result: false,
        start_command: null,
      };
    },
  };
}

afterEach(async () => {
  for (const pgid of pgidsToKill.splice(0)) {
    if (!Number.isInteger(pgid) || pgid <= 1) continue;
    try { process.kill(-pgid, "SIGCONT"); } catch { /* ignore */ }
    try { process.kill(-pgid, "SIGKILL"); } catch { /* ignore */ }
  }
  for (const s of sessionsToClean.splice(0)) {
    try { process.kill(s.launcherPid, "SIGCONT"); } catch { /* ignore */ }
    try { await s.stop(0); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 300))]); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R20-04: phase-isolated lifecycle custody and dual-phase recovery/stop", () => {
  it("real launcher head run writes domain outbox ID + phase=head on EVERY lifecycle row (Imp #1, A2 #4)", async () => {
    const root = makeTempDir("cimedic-r20-04-launcher-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });
    const goalId = "g_r20_04_lnch";
    const domainOutbox = "o_r20_04_domain";
    const headCustody = reviewHeadCustodyOutboxId(domainOutbox);

    const workerScript = path.join(root, "quick-exit.mjs");
    fs.writeFileSync(workerScript, "setTimeout(() => process.exit(0), 40);\n", "utf8");

    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId,
      taskId: "t_r20_04_lnch",
      outboxId: headCustody,
      lifecycleOutboxId: domainOutbox,
      role: "review",
      command: process.execPath,
      args: [workerScript],
      useSeatbelt: false,
    });
    sessionsToClean.push(session);
    const started = await session.release();
    pgidsToKill.push(started.pgid);
    await session.wait();
    // Allow queued async lifecycle writes to flush.
    await new Promise((r) => setTimeout(r, 200));

    const rows = readLifecycleFromDir(dataDir, goalId, { task_id: "t_r20_04_lnch" });
    expect(rows.length).toBeGreaterThan(0);
    // ZERO rows may carry the custody `__head` ID; every row must use the domain ID + phase=head.
    expect(rows.some((r) => r.outbox_id === headCustody)).toBe(false);
    expect(rows.every((r) => r.outbox_id === domainOutbox)).toBe(true);
    expect(rows.every((r) => (r as { phase?: string }).phase === "head")).toBe(true);
  }, 20_000);

  it("recover handover with ready-but-unreleased head yields ONE interrupted;not-rerun and ZERO head releases (A2 #4)", async () => {
    const root = makeTempDir("cimedic-r20-04-recover-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r20_04_rec";
    const taskId = "t_r20_04_rec";
    const outboxId = "o_r20_04_rec";
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
    const pc = makeEmptyPc();
    const metaDir = runtime.metaDirForReview!(taskId, outboxId);
    const headMetaDir = reviewHeadMetaDir(metaDir);
    const headOutboxId = reviewHeadCustodyOutboxId(outboxId);

    // Base: released + drained + notified (base phase).
    seedDrainedLedger(dataDir, metaDir, outboxId, 44950);
    fs.writeFileSync(path.join(metaDir, "release_authorized"), JSON.stringify({ run: "base", authorized_at: new Date().toISOString() }) + "\n", "utf8");
    appendLifecycleEvent(dataDir, {
      kind: "notified", role: "review", goal_id: goalId, task_id: taskId,
      outbox_id: outboxId, pgid: 44950, source: "supervisor", monotonic_ms: 1, wall_ts: new Date().toISOString(),
    });
    // Head: ready (review.pid present) but NEVER released — no head ledger/release_auth/host-state/lifecycle.
    fs.mkdirSync(headMetaDir, { recursive: true });
    fs.writeFileSync(
      path.join(headMetaDir, "review.pid"),
      JSON.stringify({ goal_id: goalId, outbox_id: headOutboxId, leader_pid: 44951, pgid_B: 44951, leader_start: "1764333000.654321" }) + "\n",
      "utf8",
    );

    const reviewMeta = createFsReviewMetaPort({
      dataDir,
      processControl: pc,
      authoritativeTaskStarts: async () => ({ status: "ok" as const, starts: [] }),
    });
    const exec = createRunReviewExecutorForTesting({
      meta: reviewMeta,
      verifyReviewTrust: async () => ({ ok: true }),
      copyPreparer: {
        async prepareCopies() {
          return {
            baseDir: path.join(root, "base"), headDir: path.join(root, "head"),
            changedPaths: [], diffSecrets: [], headTreeFiles: [], testFilesReplacedFromBase: true,
            async dispose() {},
          };
        },
      },
      commandRunner: { async start() { throw new Error("unused"); } },
    });
    const cmd: ClaimedCommand<RunReviewPayload> = {
      outbox_id: outboxId, goal_id: goalId, task_id: taskId, kind: "run_review",
      payload: { base: { kind: "fixture", commit: "a".repeat(40) }, head: "b".repeat(40), mode: "final", plan_version: 1, target_task_ids: [taskId] },
      attempts: 1, claim_token: "tok", claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY04",
      goal_kill_requested: false, goal_terminal: false,
      spawn_intent_at: new Date().toISOString(), spawn_host: "host-a",
    };
    const prior: PriorTrace = {
      spawn_intent_at: cmd.spawn_intent_at, spawn_host: "host-a",
      events_for_outbox: [{ type: "review.started", v: 1 } as never],
    };
    const res = await exec.recover(cmd, prior, makeReviewCtx(taskId));

    expect(res.kind).toBe("complete");
    if (res.kind === "complete") {
      expect(res.drafts.length).toBe(1);
      const draft = res.drafts[0]!;
      expect(draft.type).toBe("review.rejected");
      expect((draft.payload as { outcome?: string }).outcome).toBe("checks_failed");
    }
    // ZERO head release authorization records may exist.
    expect(fs.existsSync(path.join(headMetaDir, "release_authorized"))).toBe(false);
  }, 30_000);

  it("stop_worker(reviewer) signals & stops a verifiable head even when the base ledger is corrupt (A1 #3)", async () => {
    const root = makeTempDir("cimedic-r20-04-stopworker-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r20_04_sw";
    const taskId = "t_r20_04_sw";
    const outboxId = "o_r20_04_sw";
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
    const metaDir = runtime.metaDirForReview!(taskId, outboxId);
    const headMetaDir = reviewHeadMetaDir(metaDir);
    const headOutboxId = reviewHeadCustodyOutboxId(outboxId);
    const headPgid = 55900;

    // Base: corrupt host-run-state -> base stop cannot confirm.
    fs.mkdirSync(path.join(dataDir, ".host-run-state"), { recursive: true });
    fs.writeFileSync(path.join(dataDir, ".host-run-state", `${outboxId}.json`), "{corrupt", "utf8");
    // Head: verifiable pid record + live group until signaled.
    fs.mkdirSync(headMetaDir, { recursive: true });
    fs.writeFileSync(
      path.join(headMetaDir, "review.pid"),
      JSON.stringify({ goal_id: goalId, outbox_id: headOutboxId, leader_pid: headPgid, pgid_B: headPgid, leader_start: "1764333000.999999" }) + "\n",
      "utf8",
    );

    let headAlive = true;
    const headSignals: string[] = [];
    const pc: ProcessControl = {
      async scanGroup(pgid) {
        if (pgid === headPgid && headAlive) {
          return [{ pid: headPgid, pgid: headPgid, startTime: "1764333000.999999", cpuSeconds: 0, rssMib: 1, command: "node head", hasEnvMarker: true, envReadable: true }];
        }
        return [];
      },
      async scanByOutbox() { return []; },
      async readGroupStats() { return { memberCount: headAlive ? 1 : 0, totalCpuSeconds: 0, totalRssMib: 1 }; },
      async isGroupEmpty(pgid) { return pgid === headPgid ? !headAlive : true; },
      async signalGroup(pgid, sig) { if (pgid === headPgid) { headSignals.push(String(sig)); if (sig === "SIGKILL") headAlive = false; } },
      async isPidAlive(pid) { return pid === headPgid && headAlive; },
      async readProcIdentity() { return null; },
      async readProcStartTime() { return "1764333000.999999"; },
      async signalPid() {},
    };

    const stopExec = createStopWorkerExecutor({ processControl: pc, runtime });
    const res = await stopExec.execute(
      {
        outbox_id: "o_sw_r20_04", goal_id: goalId, task_id: taskId, kind: "stop_worker",
        payload: { reason: "kill", grace_ms: 0 },
        attempts: 1, claim_token: "tok", claimed_at: new Date().toISOString(),
        enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY05",
        goal_kill_requested: true, goal_terminal: false, spawn_intent_at: null, spawn_host: null,
      } as ClaimedCommand<StopWorkerPayload>,
      {
        ...makeReviewCtx(taskId),
        async getTaskContext() {
          return {
            task_id: taskId, role: "reviewer" as const, scope_globs: ["src/**"],
            has_worker_started: true, has_review_started: true, has_worker_exited: false, has_review_result: false,
            start_command: { outbox_id: outboxId, spawn_host: "host-a", spawn_intent_at: new Date().toISOString(), state: "running" },
          };
        },
      },
    );

    // The head MUST have received a stop signal and been cleared even though base is corrupt.
    expect(headSignals.length).toBeGreaterThan(0);
    expect(headAlive).toBe(false);
    // R21-04: corrupt base MUST keep the overall stop unconfirmed (`dead`), not a vacuous success.
    expect(res.kind).toBe("dead");
    expect((res as { error_code?: string }).error_code).toBe("worker_unconfirmed");
  }, 30_000);
});
