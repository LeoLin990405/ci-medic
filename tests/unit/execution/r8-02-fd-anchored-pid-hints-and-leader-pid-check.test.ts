// R8-02 (Auditor 1 #3 / Auditor 2 C5 / R45b② / C6-TR-03b / C6-STOP-01 / D-2, D-3):
// 1. PID/launcher hint reads anchor inside trusted dataDir, verify non-symlink ancestors BEFORE open,
//    open via O_RDONLY|O_NOFOLLOW|O_NONBLOCK, fstat regular file & bounded size on the SAME FD (no leaf lstat + unbounded readFileSync).
// 2. Poisoned Group B hint (FIFO / dir / symlink parent) NEVER blocks independent Group A verification/stop,
//    and poisoned Group A hint NEVER blocks independent Group B verification/stop.
// 3. Group B PID records enforce leader_pid === pgid_B and outbox_id match in BOTH fs-runtime and stop-group-b;
//    mismatched leader_pid !== pgid_B (even with valid CIMEDIC_OUTBOX_ID env marker!) emits ZERO signals.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createFsExecutionRuntime } from "../../../src/execution/adapters/runtime/fs-runtime.js";
import { stopAndConfirmGroupB } from "../../../src/execution/application/stop-group-b.js";
import { createStopWorkerExecutor } from "../../../src/execution/application/stop-worker-executor.js";
import type { ClaimedCommand, ExecContext, TaskContext } from "../../../src/execution/ports/executor-context.js";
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
  async computeTreeHash() { return "0".repeat(40); },
  async hashFileNoWrite() { return "0".repeat(40); },
  async commitSnapshot(_r, b) { return { resultCommit: b, diffText: "", files: [] }; },
  async diffNames() { return []; },
  async diffText() { return ""; },
  async countObjects() { return 0; },
};

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

function makeStopCtx(taskCtx: TaskContext): ExecContext {
  return {
    holder: "disp-r8-02",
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
    async getGoalSnapshot() { throw new Error("stop_worker must never call getGoalSnapshot"); },
    async getTaskContext() { return taskCtx; },
    artifacts: {
      async putArtifact() { return { sha256: "0".repeat(64), bytes: 0, duplicate: false }; },
      async getArtifact() { return new Uint8Array(0); },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
}

describe("R8-02: FD-anchored bounded PID hint reads & leader_pid === pgid_B verification", () => {
  it("rejects symlinked parent directory inside dataDir with ZERO open/readFileSync calls on outside files and rejects oversized (>16KiB) hints", () => {
    const root = makeTempDir("cimedic-r8-02-symparent-");
    const dataDir = path.join(root, "data");
    const outsideDir = path.join(root, "outside-hints");
    fs.mkdirSync(outsideDir, { recursive: true });

    const outsideWorkerPid = path.join(outsideDir, "worker.pid");
    fs.writeFileSync(
      outsideWorkerPid,
      JSON.stringify({
        pgid_B: 55100,
        leader_pid: 55100,
        leader_start: "1764200000.000100",
        outbox_id: "o_escape",
      }),
      "utf8",
    );
    const outsideLauncher = path.join(outsideDir, "launcher.json");
    fs.writeFileSync(
      outsideLauncher,
      JSON.stringify({
        launcher_pid: 55099,
        launcher_start: "1764200000.000099",
        pgid_A: 55099,
        outbox_id: "o_escape",
      }),
      "utf8",
    );

    const taskRoot = path.join(dataDir, "workspaces", "t_sym");
    fs.mkdirSync(taskRoot, { recursive: true });
    // Symlink parent directory .cimedic -> outsideDir (leaf files are regular files!)
    fs.symlinkSync(outsideDir, path.join(taskRoot, ".cimedic"));
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
    const metaDir = path.join(taskRoot, ".cimedic");

    const readSpy = vi.spyOn(fs, "readFileSync");
    const openSpy = vi.spyOn(fs, "openSync");

    const pidRes = runtime.readWorkerPidState!(metaDir);
    const launcherRes = runtime.readLauncherRecordState!(metaDir);

    expect(pidRes.status).toBe("corrupt");
    expect(launcherRes.status).toBe("corrupt");

    const badReads = readSpy.mock.calls.filter(([p]) => String(p).includes("worker.pid") || String(p).includes("launcher.json"));
    const badOpens = openSpy.mock.calls.filter(([p]) => String(p).includes(outsideDir) || String(p).includes("t_sym/.cimedic/"));
    expect(badReads).toHaveLength(0);
    expect(badOpens).toHaveLength(0);

    // Oversized regular hint file (> 16 KiB) MUST be rejected as corrupt without unbounded read
    const normalMeta = runtime.metaDirForTask("t_big", "o_big");
    fs.mkdirSync(normalMeta, { recursive: true });
    fs.writeFileSync(
      path.join(normalMeta, "worker.pid"),
      JSON.stringify({
        pgid_B: 55200,
        leader_pid: 55200,
        leader_start: "1764200000.000200",
        outbox_id: "o_big",
        pad: "x".repeat(32 * 1024),
      }),
      "utf8",
    );
    expect(runtime.readWorkerPidState!(normalMeta).status).toBe("corrupt");
  });

  it("handles non-regular FIFO/dir PID hints without blocking and isolates Group A vs Group B hint poisoning in stop_worker", async () => {
    const root = makeTempDir("cimedic-r8-02-fifo-");
    const dataDir = path.join(root, "data");
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);

    // Case 1: worker.pid is a POSIX FIFO (blocks blocking open!), while launcher.json is valid -> Group A MUST still be stopped!
    {
      const outboxId = "o_fifo_b";
      const taskId = "t_fifo_b";
      const metaDir = runtime.metaDirForTask(taskId, outboxId);
      fs.mkdirSync(metaDir, { recursive: true });
      const mk = spawnSync("/usr/bin/mkfifo", [path.join(metaDir, "worker.pid")], { encoding: "utf8" });
      expect(mk.status).toBe(0);
      fs.writeFileSync(
        path.join(metaDir, "launcher.json"),
        JSON.stringify({
          launcher_pid: 61001,
          launcher_start: "1764200000.000111",
          pgid_A: 61001,
          outbox_id: outboxId,
        }),
        "utf8",
      );

      let groupAAlive = true;
      const signaled: Array<{ pgid: number; sig: string }> = [];
      const pc: ProcessControl = {
        async scanGroup(pgid) {
          if (pgid === 61001 && groupAAlive) {
            return [{
              pid: 61001,
              pgid: 61001,
              startTime: "1764200000.000111",
              cpuSeconds: 0,
              rssMib: 5,
              command: `node launcher.js --outbox ${outboxId}`,
              hasEnvMarker: false,
              envReadable: true,
            }];
          }
          return [];
        },
        async scanByOutbox() { return []; },
        async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
        async isGroupEmpty(pgid) { return pgid === 61001 ? !groupAAlive : true; },
        async signalGroup(pgid, sig) {
          signaled.push({ pgid, sig });
          if (pgid === 61001 && sig === "SIGKILL") groupAAlive = false;
        },
      };

      const stopExec = createStopWorkerExecutor({ processControl: pc, runtime });
      const cmd: ClaimedCommand<{ reason?: "kill"; grace_ms?: number }> = {
        outbox_id: "o_stop_fifo_b",
        goal_id: "g_fifo",
        task_id: taskId,
        kind: "stop_worker",
        payload: { reason: "kill", grace_ms: 0 },
        attempts: 1,
        claim_token: "tok",
        claimed_at: "2026-11-28T00:00:00.000Z",
        enqueued_event_id: "e_stop",
        goal_kill_requested: true,
        goal_terminal: false,
        spawn_intent_at: null,
        spawn_host: null,
      };
      const t0 = Date.now();
      const res = await stopExec.execute(cmd, makeStopCtx({
        task_id: taskId,
        role: "worker",
        scope_globs: ["src/**"],
        start_command: {
          outbox_id: outboxId,
          state: "running",
          error_code: null,
          spawn_intent_at: "2026-11-28T00:00:00.000Z",
          spawn_host: "host-a",
        },
        has_worker_started: true,
        has_worker_exited: false,
      }));
      expect(Date.now() - t0).toBeLessThan(1200);
      expect(signaled.some((s) => s.pgid === 61001 && s.sig === "SIGKILL")).toBe(true);
      expect(groupAAlive).toBe(false);
      expect(res.kind).toBe("dead");
      expect(res.error_code).toBe("worker_unconfirmed");
    }

    // Case 2: launcher.json is a POSIX FIFO, while worker.pid is valid -> Group B MUST still be stopped!
    {
      const outboxId = "o_fifo_a";
      const taskId = "t_fifo_a";
      const metaDir = runtime.metaDirForTask(taskId, outboxId);
      fs.mkdirSync(metaDir, { recursive: true });
      const mk = spawnSync("/usr/bin/mkfifo", [path.join(metaDir, "launcher.json")], { encoding: "utf8" });
      expect(mk.status).toBe(0);
      fs.writeFileSync(
        path.join(metaDir, "worker.pid"),
        JSON.stringify({
          pgid_B: 62002,
          leader_pid: 62002,
          leader_start: "1764200000.000222",
          outbox_id: outboxId,
        }),
        "utf8",
      );

      let groupBAlive = true;
      const signaled: Array<{ pgid: number; sig: string }> = [];
      const pc: ProcessControl = {
        async scanGroup(pgid) {
          if (pgid === 62002 && groupBAlive) {
            return [{
              pid: 62002,
              pgid: 62002,
              startTime: "1764200000.000222",
              cpuSeconds: 0,
              rssMib: 5,
              command: "node mock-worker",
              hasEnvMarker: true,
              envReadable: true,
            }];
          }
          return [];
        },
        async scanByOutbox() { return []; },
        async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
        async isGroupEmpty(pgid) { return pgid === 62002 ? !groupBAlive : true; },
        async signalGroup(pgid, sig) {
          signaled.push({ pgid, sig });
          if (pgid === 62002 && sig === "SIGKILL") groupBAlive = false;
        },
      };

      const stopExec = createStopWorkerExecutor({ processControl: pc, runtime });
      const cmd: ClaimedCommand<{ reason?: "kill"; grace_ms?: number }> = {
        outbox_id: "o_stop_fifo_a",
        goal_id: "g_fifo",
        task_id: taskId,
        kind: "stop_worker",
        payload: { reason: "kill", grace_ms: 0 },
        attempts: 1,
        claim_token: "tok",
        claimed_at: "2026-11-28T00:00:00.000Z",
        enqueued_event_id: "e_stop",
        goal_kill_requested: true,
        goal_terminal: false,
        spawn_intent_at: null,
        spawn_host: null,
      };
      const t0 = Date.now();
      const res = await stopExec.execute(cmd, makeStopCtx({
        task_id: taskId,
        role: "worker",
        scope_globs: ["src/**"],
        start_command: {
          outbox_id: outboxId,
          state: "running",
          error_code: null,
          spawn_intent_at: "2026-11-28T00:00:00.000Z",
          spawn_host: "host-a",
        },
        has_worker_started: true,
        has_worker_exited: false,
      }));
      expect(Date.now() - t0).toBeLessThan(1200);
      expect(signaled.some((s) => s.pgid === 62002 && s.sig === "SIGKILL")).toBe(true);
      expect(groupBAlive).toBe(false);
      expect(res.kind).toBe("dead");
      expect(res.error_code).toBe("worker_unconfirmed");
    }
  });

  it("enforces leader_pid === pgid_B and outbox_id binding in fs-runtime and stopAndConfirmGroupB, emitting ZERO signals on mismatched PID record even when env marker matches", async () => {
    const root = makeTempDir("cimedic-r8-02-leaderpid-");
    const dataDir = path.join(root, "data");
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
    const metaDir = runtime.metaDirForTask("t_bad_leader", "o_bad_leader");
    fs.mkdirSync(metaDir, { recursive: true });

    // 1. fs-runtime MUST reject leader_pid !== pgid_B as corrupt
    fs.writeFileSync(
      path.join(metaDir, "worker.pid"),
      JSON.stringify({
        pgid_B: 71000,
        leader_pid: 71001, // MISMATCHED: leader_pid !== pgid_B!
        leader_start: "1764200000.000710",
        outbox_id: "o_bad_leader",
      }),
      "utf8",
    );
    expect(runtime.readWorkerPidState!(metaDir).status).toBe("corrupt");

    // 2. Even if stopAndConfirmGroupB is called directly with leader_pid !== pgid_B (or outbox_id mismatch
    //    or unavailable leader_start) while a live group member carries a VALID CIMEDIC_OUTBOX_ID env marker,
    //    Group B MUST stay unconfirmed and receive ZERO signals!
    for (const badRecord of [
      {
        pgid_B: 71000,
        leader_pid: 71001, // leader_pid !== pgid_B
        leader_start: "1764200000.000710",
        outbox_id: "o_bad_leader",
      },
      {
        pgid_B: 71000,
        leader_pid: 71000,
        leader_start: "1764200000.000710",
        outbox_id: "o_WRONG_OUTBOX", // outbox_id mismatch
      },
      {
        pgid_B: 71000,
        leader_pid: 71000,
        leader_start: "unavailable", // unreadable leader identity
        outbox_id: "o_bad_leader",
      },
    ]) {
      let signalCalls = 0;
      const pc: ProcessControl = {
        async scanGroup(pgid) {
          if (pgid === 71000) {
            return [{
              pid: 71000,
              pgid: 71000,
              startTime: "1764200000.000710",
              cpuSeconds: 0,
              rssMib: 10,
              command: "node mock",
              hasEnvMarker: true, // VALID env marker!
              envReadable: true,
            }];
          }
          return [];
        },
        async scanByOutbox() { return []; },
        async readGroupStats() { return { memberCount: 1, totalCpuSeconds: 0, totalRssMib: 10 }; },
        async isGroupEmpty() { return false; },
        async signalGroup() { signalCalls += 1; },
      };

      const res = await stopAndConfirmGroupB({
        processControl: pc,
        outboxId: "o_bad_leader",
        pidRecord: badRecord,
        hasLauncherOnly: false,
        graceMs: 0,
        directSigkill: true,
        deadlineMs: Date.now() + 400,
      });
      expect(res.confirmedGone).toBe(false);
      expect(res.reason).toBe("unconfirmed_ownership");
      expect(signalCalls).toBe(0);
    }
  });
});
