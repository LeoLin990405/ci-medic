// R13-04 (Auditor 1 C4, Auditor 2 #4 / R41, C6-OUT-01, C6-TR-07/09/10/10b):
// 1. Supervisor-side durable L0 breach persistence (`<metaDir>/l0-breach.json` via pinned dirfd):
//    when launcher.js detects an L0 breach and begins emergency SIGKILL while the host crashes BEFORE
//    receiving the `exited` frame or writing any host checkpoint (5 pre-allocated slots remain at gen=0),
//    a fresh restarted start_worker.recover() MUST read `l0-breach.json` and emit the atomic
//    `[guard.escalated, worker.exited]` pair (NEVER plain `worker.exited{crashed}`)!
// 2. Generation-aware uncommitted write-intent persistence + `inMemory.gen > disk.gen` comparison:
//    when gen=1 is committed on disk and a non-L0 gen=2 carrying new batch/stream evidence fails on
//    `pending-dirty.json`:
//      (a) gen=1 remains 100% intact & readable on disk AND `unpersistedNewerGen === 2` is durably recorded;
//      (b) fresh restarted recover() (no in-memory handoff) detects `unpersistedNewerGen === 2` and fails
//          closed (`retry`) rather than silently dropping gen=2's evidence;
//      (c) same-process recover() compares `inMemory.generation (2) > disk.generation (1)` and recovers
//          ALL of gen=2's new batch + stream evidence without being clobbered by stale disk gen=1!
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerSupervisorCustodyKey } from "../../../src/execution/adapters/process/custody-key-registry.js";
import {
  createFsExecutionRuntime,
  createProcessControl,
  createStartWorkerExecutor,
  type ClaimedCommand,
  type EventDraft,
  type ExecContext,
  type GoalSnapshot,
  type PriorTrace,
  type ProcessControl,
  type Sandbox,
  type StartWorkerPayload,
  type Vcs,
} from "../../../src/execution/index.js";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of sessionsToClean.splice(0)) {
    try { await s.stop(0); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 300))]); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

const dummyVcs: Vcs = {
  async cloneBare() {},
  async ensureBaseCommit() {},
  async createWorktree() {},
  async removeWorktree() {},
  async computeTreeHash() { return "a".repeat(40); },
  async commitSnapshot() { return { resultCommit: "b".repeat(40), diffText: "", files: [] }; },
  async exportCommitToDir() {},
  async diffFiles() { return []; },
  async diffText() { return ""; },
};

const emptyPc: ProcessControl = {
  async scanGroup() { return []; },
  async scanByOutbox() { return []; },
  async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
  async isGroupEmpty() { return true; },
  async signalGroup() {},
};

function makeSandbox(dataDir: string): Sandbox {
  return {
    async prepareWorkspace(spec) {
      const rootDir = path.join(dataDir, "workspaces", spec.taskId);
      const treeDir = path.join(rootDir, "tree");
      const metaDir = path.join(rootDir, ".cimedic", spec.outboxId);
      const tempDir = path.join(rootDir, "tmp");
      fs.mkdirSync(treeDir, { recursive: true });
      fs.mkdirSync(metaDir, { recursive: true });
      fs.mkdirSync(tempDir, { recursive: true });
      return {
        workspace: { rootDir, treeDir, metaDir, tempDir },
        writeConfinement: "none",
      };
    },
    async disposeWorkspace() {},
  };
}

function makeStartCmd(goalId: string, taskId: string, outboxId: string, attempts = 1): ClaimedCommand<StartWorkerPayload> {
  return {
    outbox_id: outboxId,
    goal_id: goalId,
    task_id: taskId,
    kind: "start_worker",
    payload: {
      task_id: taskId,
      base_commit: "a".repeat(40),
      scope_globs: ["src/**"],
      instructions: "test",
    },
    attempts,
    claim_token: `tok_${attempts}`,
    claimed_at: new Date().toISOString(),
    enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY94",
    goal_kill_requested: false,
    goal_terminal: false,
  };
}

function makeWorkerCtx(
  goalId: string,
  sink: { progress: EventDraft[]; artifacts: Uint8Array[]; failAppendProgress?: boolean },
): ExecContext {
  const goal: GoalSnapshot = {
    goal_id: goalId,
    target: {
      kind: "local-fixture",
      origin: "fixture",
      fixture: "shop",
      scenario: "s1",
      base_commit: "a".repeat(40),
      allowed_scope: ["src/**"],
    },
    acceptance: { command_id: "test", argv_sha256: "b".repeat(64) },
    limits_snapshot: { worker_timeout_ms: 10_000, review_timeout_ms: 10_000, guard_output_bytes_max: 64 * 1024 },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };
  return {
    holder: "disp-r13-04",
    host_id: "host-a",
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() {
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() { return { ok: true }; },
    async appendProgress(drafts) {
      if (sink.failAppendProgress && drafts.some((d) => d.type === "worker.output")) {
        throw new Error("ECONNRESET: injected appendProgress failure");
      }
      sink.progress.push(...drafts);
    },
    onWake() { return () => {}; },
    async pause() {},
    async nowMs() { return Date.now(); },
    async getGoalSnapshot() { return goal; },
    async getTaskContext(tid) {
      return {
        task_id: tid,
        role: "worker",
        scope_globs: ["src/**"],
        has_worker_started: false,
        has_worker_exited: false,
        start_command: null,
      };
    },
    artifacts: {
      async putArtifact(_g, _k, bytes) {
        sink.artifacts.push(Uint8Array.from(bytes));
        return { sha256: "c".repeat(64), bytes: bytes.byteLength, duplicate: false };
      },
      async getArtifact() { return new Uint8Array(0); },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
}

describe("R13-04: Supervisor durable L0 breach persistence across pre-frame host crash & generation-aware checkpoint recovery", () => {
  it("persists <metaDir>/l0-breach.json in launcher.js when L0 triggers so fresh start_worker.recover() emits atomic [guard.escalated, worker.exited] even if host died BEFORE receiving the exited frame (A1 C4)", async () => {
    const root = makeTempDir("cimedic-r13-04-supl0-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r13_04_supl0";
    const taskId = "t_r13_04_supl0";
    const outboxId = "o_r13_04_supl0";

    const rt1 = createFsExecutionRuntime(dataDir, dummyVcs);
    const metaDir = rt1.metaDirForTask(taskId, outboxId);
    const treeDir = path.join(dataDir, "workspaces", taskId, "tree");
    const tempDir = path.join(dataDir, "workspaces", taskId, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    // Host pre-reserves pristine gen=0 slots & release_authorized before launch (normal Claim 1 setup)
    rt1.reservePendingOutput?.(metaDir, { maxOutputBytes: 64 * 1024 });
    rt1.writeReleaseAuth(metaDir, "worker", new Date().toISOString());

    // Launch real launcher.js with tight L0 outputLines=5 limit; child floods 50 lines!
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
      args: ["-e", 'for (let i = 0; i < 50; i++) console.log("LINE_" + i); setInterval(() => {}, 1000);'],
      l0Config: { outputLines: 5, outputBytes: 64 * 1024 },
      workerTimeoutMs: 8000,
      useSeatbelt: false,
    });
    sessionsToClean.push(session);
    await session.release();

    // Wait for launcher to observe L0 breach and persist l0-breach.json / exit, simulating a host that
    // NEVER calls savePendingOutput (crashed BEFORE processing the `exited` frame!)
    const exitInfo = await session.wait();
    expect(exitInfo.l0Exceeded?.resource).toBe("output");
    // Host NEVER wrote pending-terminal.json: the 5 pre-allocated slots remain at pristine gen=0!
    expect(rt1.verifyPendingOutputReserved?.(metaDir, { maxOutputBytes: 64 * 1024 })).toBe(true);
    // Supervisor MUST have persisted durable <metaDir>/l0-breach.json!
    expect(fs.existsSync(path.join(metaDir, "l0-breach.json"))).toBe(true);

    // Fresh restarted host (brand-new runtime + executor, zero in-memory state!) runs recover()
    const rt2 = createFsExecutionRuntime(dataDir, dummyVcs);
    const exec2 = createStartWorkerExecutor({
      sandbox: makeSandbox(dataDir),
      vcs: dummyVcs,
      runner: { async start() { throw new Error("must not respawn"); } },
      processControl: createProcessControl(),
      runtime: rt2,
      verifyTrust: async () => ({ ok: true }),
    });

    const prior: PriorTrace = {
      spawn_intent_at: new Date().toISOString(),
      spawn_host: "host-a",
      events_for_outbox: [{ event_id: "e_start", type: "worker.started", payload: { task_id: taskId, outbox_id: outboxId } }],
    };
    const rec = await exec2.recover(
      makeStartCmd(goalId, taskId, outboxId, 2),
      prior,
      makeWorkerCtx(goalId, { progress: [], artifacts: [] }),
    );
    expect(rec.kind).toBe("complete");
    if (rec.kind === "complete") {
      expect(rec.drafts.map((d) => d.type)).toEqual(["guard.escalated", "worker.exited"]);
      expect(rec.drafts[0]?.payload["detector"]).toBe("resource_output");
      expect(rec.drafts[1]?.payload["reason"]).toBe("crashed");
      expect(rec.drafts[1]?.payload["detail"]).toBe("l0_output");
    }
  }, 15_000);

  it("persists uncommitted gen=2 write-intent on non-L0 dirty failure so fresh restart fails closed (never drops batch #2) while same-process recover() prefers newer inMemory gen=2 over stale disk gen=1 (A2 #4)", async () => {
    const root = makeTempDir("cimedic-r13-04-gen-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r13_04_gen";
    const taskId = "t_r13_04_gen";

    const makeOutDraft = (outboxId: string, lineNo: number, text: string): EventDraft => ({
      type: "worker.output",
      v: 1,
      actor: "worker",
      task_id: taskId,
      causation_id: "e_01JABCDEFGHJKMNPQRSTVWXY94",
      idem_key: `${outboxId}:out:${lineNo}`,
      payload: { task_id: taskId, outbox_id: outboxId, line_no: lineNo, stream: "stdout", text },
    });

    const failDirtyWrites = () => {
      const origOpen = fs.openSync;
      const origRename = fs.renameSync;
      vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
        if (String(args[0]).includes("pending-dirty.json")) {
          const err = new Error("EIO: injected dirty write failure") as Error & { code?: string };
          err.code = "EIO";
          throw err;
        }
        return origOpen(...args);
      });
      vi.spyOn(fs, "renameSync").mockImplementation((oldP, newP) => {
        if (String(newP).includes("pending-dirty.json")) {
          const err = new Error("EIO: injected dirty rename failure") as Error & { code?: string };
          err.code = "EIO";
          throw err;
        }
        return origRename(oldP, newP);
      });
    };

    const prior: PriorTrace = {
      spawn_intent_at: new Date().toISOString(),
      spawn_host: "host-a",
      events_for_outbox: [{ event_id: "e_start", type: "worker.started", payload: { task_id: taskId } }],
    };

    // Subcase A (Fresh host restart after non-L0 gen=2 dirty failure):
    // gen=1 stays intact & readable on disk AND unpersistedNewerGen=2 is detected -> fresh restart MUST retry (NEVER drop batch #2!)
    {
      const outboxId = "o_r13_04_restart";
      const rt1 = createFsExecutionRuntime(dataDir, dummyVcs);
      const metaDir = rt1.metaDirForTask(taskId, outboxId);
      fs.mkdirSync(metaDir, { recursive: true });
      rt1.reservePendingOutput?.(metaDir, { maxOutputBytes: 64 * 1024 });
      rt1.writeReleaseAuth(metaDir, "worker", new Date().toISOString());
      {
        const keyHex = "cd".repeat(32);
        registerSupervisorCustodyKey(outboxId, keyHex, dataDir, { persistToDisk: false });
        const sign = (p: string): string => createHmac("sha256", Buffer.from(keyHex, "hex")).update(p).digest("hex");
        const rows = [
          JSON.stringify({ kind: "init", root_pid: 87001, leader_start: "1764200000.000871", hmac: sign(`${outboxId}:init:87001:1764200000.000871`) }),
          JSON.stringify({ kind: "drained", count: 0, seq: 0, root_pid: 87001, hmac: sign(`${outboxId}:drained:0:0:87001`) }),
        ].join("\n") + "\n";
        fs.writeFileSync(path.join(metaDir, "descendants.jsonl"), rows, "utf8");
      }

      // Commit gen=1 (non-L0 batch #1)
      rt1.savePendingOutput?.(metaDir, {
        batches: [[makeOutDraft(outboxId, 1, "BATCH_1_ONLY")]],
        streamBytesBase64: Buffer.from("BATCH_1_ONLY\n", "utf8").toString("base64"),
        artifactStored: false,
        artifactExpected: true,
        exitReason: "crashed",
        exitCode: 1,
        signal: null,
      });

      // Now gen=2 (non-L0 batch #2 + updated stream) fails on pending-dirty.json!
      failDirtyWrites();
      expect(() =>
        rt1.savePendingOutput?.(metaDir, {
          batches: [[makeOutDraft(outboxId, 1, "BATCH_1_ONLY"), makeOutDraft(outboxId, 2, "BATCH_2_NEW_EVIDENCE")]],
          streamBytesBase64: Buffer.from("BATCH_1_ONLY\nBATCH_2_NEW_EVIDENCE\n", "utf8").toString("base64"),
          artifactStored: false,
          artifactExpected: true,
          exitReason: "crashed",
          exitCode: 1,
          signal: null,
        }),
      ).toThrow(/EIO/);
      vi.restoreAllMocks();

      // Fresh restart runtime reads intact gen=1 AND sees unpersistedNewerGen === 2!
      const rt2 = createFsExecutionRuntime(dataDir, dummyVcs);
      const state = rt2.readPendingOutputState?.(metaDir);
      expect(state?.status).toBe("ok");
      if (state?.status === "ok") {
        expect(state.record.batches).toHaveLength(1);
        expect(Buffer.from(state.record.streamBytesBase64 ?? "", "base64").toString("utf8")).toBe("BATCH_1_ONLY\n");
        expect(state.record.generation).toBe(1);
        expect(state.record.unpersistedNewerGen).toBe(2);
      }

      // Fresh restarted executor MUST NOT complete with stale gen=1 and silently drop BATCH_2_NEW_EVIDENCE!
      const execRestart = createStartWorkerExecutor({
        sandbox: makeSandbox(dataDir),
        vcs: dummyVcs,
        runner: { async start() { throw new Error("unused"); } },
        processControl: emptyPc,
        runtime: rt2,
        verifyTrust: async () => ({ ok: true }),
      });
      const recRestart = await execRestart.recover(
        makeStartCmd(goalId, taskId, outboxId, 2),
        prior,
        makeWorkerCtx(goalId, { progress: [], artifacts: [] }),
      );
      expect(recRestart.kind).toBe("retry");
    }

    // Subcase B (Same-process recovery without host restart):
    // Disk has committed gen=1 ([batch1, batch2]); Claim 1 recover() flushes batch1 to store, fails on batch2,
    // and fails saving gen=2 ([batch2] only) on pending-dirty.json -> disk stays at gen=1 while in-memory handoff
    // holds gen=2; Claim 2 in the SAME executor compares inMemory gen=2 > disk gen=1 and flushes ONLY batch2!
    {
      const outboxId = "o_r13_04_sameproc";
      const rt = createFsExecutionRuntime(dataDir, dummyVcs);
      const metaDir = rt.metaDirForTask(taskId, outboxId);
      fs.mkdirSync(metaDir, { recursive: true });
      rt.reservePendingOutput?.(metaDir, { maxOutputBytes: 64 * 1024 });
      rt.writeReleaseAuth(metaDir, "worker", new Date().toISOString());
      {
        const keyHex = "cd".repeat(32);
        registerSupervisorCustodyKey(outboxId, keyHex, dataDir, { persistToDisk: false });
        const sign = (p: string): string => createHmac("sha256", Buffer.from(keyHex, "hex")).update(p).digest("hex");
        const rows = [
          JSON.stringify({ kind: "init", root_pid: 87002, leader_start: "1764200000.000872", hmac: sign(`${outboxId}:init:87002:1764200000.000872`) }),
          JSON.stringify({ kind: "drained", count: 0, seq: 0, root_pid: 87002, hmac: sign(`${outboxId}:drained:0:0:87002`) }),
        ].join("\n") + "\n";
        fs.writeFileSync(path.join(metaDir, "descendants.jsonl"), rows, "utf8");
      }

      // Commit gen=1 on disk with TWO separate output batches
      rt.savePendingOutput?.(metaDir, {
        batches: [
          [makeOutDraft(outboxId, 1, "BATCH_1_ALREADY_FLUSHED")],
          [makeOutDraft(outboxId, 2, "BATCH_2_REMAINING_ONLY")],
        ],
        streamBytesBase64: Buffer.from("BATCH_1_ALREADY_FLUSHED\nBATCH_2_REMAINING_ONLY\n", "utf8").toString("base64"),
        artifactStored: false,
        artifactExpected: true,
        exitReason: "crashed",
        exitCode: 1,
        signal: null,
      });

      const execSame = createStartWorkerExecutor({
        sandbox: makeSandbox(dataDir),
        vcs: dummyVcs,
        runner: { async start() { throw new Error("must not respawn"); } },
        processControl: emptyPc,
        runtime: rt,
        verifyTrust: async () => ({ ok: true }),
      });

      // Claim 1 recover(): batch 1 commits to store, batch 2 fails transiently AND pending-dirty.json fails EIO!
      const claim1Committed: EventDraft[] = [];
      let outputBatchAttempt = 0;
      const claim1Ctx: ExecContext = {
        ...makeWorkerCtx(goalId, { progress: claim1Committed, artifacts: [] }),
        async appendProgress(drafts) {
          if (drafts.some((d) => d.type === "worker.output")) {
            outputBatchAttempt += 1;
            if (outputBatchAttempt === 1) {
              claim1Committed.push(...drafts);
              return;
            }
            failDirtyWrites();
            throw new Error("ECONNRESET: injected batch 2 failure");
          }
          claim1Committed.push(...drafts);
        },
      };
      const claim1 = await execSame.recover(makeStartCmd(goalId, taskId, outboxId, 2), prior, claim1Ctx);
      vi.restoreAllMocks();
      expect(claim1.kind).toBe("retry");
      expect(claim1Committed.map((d) => String(d.payload["text"]))).toEqual(["BATCH_1_ALREADY_FLUSHED"]);

      // Disk still has gen=1 intact (with both batches) AND flags unpersistedNewerGen === 2!
      const midDisk = rt.readPendingOutputState?.(metaDir);
      expect(midDisk?.status).toBe("ok");
      if (midDisk?.status === "ok") {
        expect(midDisk.record.generation).toBe(1);
        expect(midDisk.record.unpersistedNewerGen).toBe(2);
        expect(midDisk.record.batches).toHaveLength(2);
      }

      // Claim 2 in the SAME process: recover() MUST compare generation (inMem 2 > disk 1) and flush ONLY batch 2
      // (NOT stale disk gen=1 which would re-emit BATCH_1_ALREADY_FLUSHED or fail closed on unpersistedNewerGen)!
      const recoveredProgress: EventDraft[] = [];
      const recoveredArtifacts: Uint8Array[] = [];
      const claim2 = await execSame.recover(
        makeStartCmd(goalId, taskId, outboxId, 3),
        prior,
        makeWorkerCtx(goalId, { progress: recoveredProgress, artifacts: recoveredArtifacts }),
      );
      expect(claim2.kind).toBe("complete");
      expect(recoveredProgress.map((d) => String(d.payload["text"]))).toEqual(["BATCH_2_REMAINING_ONLY"]);
      expect(recoveredArtifacts).toHaveLength(1);
      expect(Buffer.from(recoveredArtifacts[0] ?? new Uint8Array(0)).toString("utf8")).toContain(
        "BATCH_2_REMAINING_ONLY",
      );
    }
  }, 15_000);
});
