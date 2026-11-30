// R14-03 (Auditor 1 C3, Imp #2; Auditor 2 #4 / C6-STOP-01, C6-TR-08, C6-SBX-02a[j], R44b①, R45b②④):
// 1. Standalone stop_worker MUST re-read persisted PID/admission state and pass requireLedger+requireDrained
//    whenever custody_armed is set (including after rereadPidRecord), failing closed on missing or undrained
//    descendants.jsonl rather than treating missing ledgers as empty [] or closing dead(claims_exhausted).
// 2. Review pre-snapshot Goal clean-slate check (checkGoalHasNoActiveProcesses) MUST enforce the same custody
//    ledger verification (missing/undrained ledger OR live clean-env tracked descendant -> returns false, blocking snapshot).
// 3. stopAndConfirmGroupB MUST check each ledger PID's current PGID: if it is still inside pgidB, enforce the
//    four-item Group B membership/marker predicate (R45b) and NEVER bypass it via escaped-descendant signalPid!
// 4. pinned-fs.mjs readPinnedRegularFile MUST enforce a strict 1 MiB cap on synchronous ledger reads.
import { createHmac, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  checkGoalHasNoActiveProcesses,
  createFsExecutionRuntime,
  createProcessControl,
  createStopWorkerExecutor,
  stopAndConfirmGroupB,
  type ClaimedCommand,
  type ExecContext,
  type ProcessControl,
  type StopWorkerPayload,
} from "../../../src/execution/index.js";
import { registerSupervisorCustodyKey } from "../../../src/execution/adapters/process/custody-key-registry.js";
import { createDefaultSystemOps } from "../../../src/execution/adapters/process/process-control.js";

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

function signHmac(keyHex: string, payload: string): string {
  return createHmac("sha256", Buffer.from(keyHex, "hex")).update(payload).digest("hex");
}

function makeStopCmd(goalId: string, taskId: string, outboxId: string): ClaimedCommand<StopWorkerPayload> {
  return {
    outbox_id: outboxId,
    goal_id: goalId,
    task_id: taskId,
    kind: "stop_worker",
    payload: {
      task_id: taskId,
      reason: "kill_requested",
      grace_ms: 0,
    },
    attempts: 1,
    claim_token: "tok_r14_03",
    claimed_at: new Date().toISOString(),
    enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY31",
    goal_kill_requested: true,
    goal_terminal: false,
  };
}

function makeStopCtx(taskId: string, startOutboxId: string): ExecContext {
  return {
    holder: "disp-r14-03",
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
    async getGoalSnapshot() { return null; },
    async getTaskContext() {
      return {
        task_id: taskId,
        role: "worker",
        scope_globs: ["src/**"],
        has_worker_started: true,
        has_worker_exited: false,
        start_command: {
          outbox_id: startOutboxId,
          status: "dead",
          error_code: "claims_exhausted",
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
}

const emptyPc: ProcessControl = {
  async scanGroup() { return []; },
  async scanByOutbox() { return []; },
  async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
  async isGroupEmpty() { return true; },
  async signalGroup() {},
  async isPidAlive() { return false; },
  async readProcStartTime() { return null; },
  async signalPid() {},
};

describe("R14-03: stop_worker & clean-slate custody enforcement, Group B membership predicate, and 1 MiB pinned ledger cap", () => {
  it("fails closed in standalone stop_worker when an armed run has missing or undrained descendants.jsonl (including after rereadPidRecord) instead of treating missing ledger as empty [] (A1 C3, A2 #4)", async () => {
    const root = makeTempDir("cimedic-r14-03-stop-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r14_03_stop";
    const taskId = "t_r14_03_stop";
    const runtime = createFsExecutionRuntime(dataDir);

    // Subcase A: worker.pid has custody_armed: true, processes already dead, descendants.jsonl is MISSING!
    {
      const startOutbox = "o_r14_03_missing";
      const metaDir = runtime.metaDirForTask(taskId, startOutbox);
      fs.mkdirSync(metaDir, { recursive: true });
      fs.writeFileSync(
        path.join(metaDir, "worker.pid"),
        JSON.stringify({
          goal_id: goalId,
          pgid_B: 999991,
          leader_pid: 999991,
          leader_start: "1764322200.123456",
          outbox_id: startOutbox,
          custody_armed: true,
        }),
        "utf8",
      );
      registerSupervisorCustodyKey(startOutbox, randomBytes(32).toString("hex"));

      const exec = createStopWorkerExecutor({ processControl: emptyPc, runtime });
      const res = await exec.execute(makeStopCmd(goalId, taskId, "o_stop_a"), makeStopCtx(taskId, startOutbox));
      // MUST fail closed (worker_unconfirmed), NEVER complete / emit worker.exited!
      expect(res.kind).toBe("dead");
      if (res.kind === "dead") {
        expect(res.error_code).toBe("worker_unconfirmed");
      }
    }

    // Subcase B: worker.pid has custody_armed: true, descendants.jsonl has valid HMAC init ONLY (missing drained footer)!
    {
      const startOutbox = "o_r14_03_undrained";
      const metaDir = runtime.metaDirForTask(taskId, startOutbox);
      fs.mkdirSync(metaDir, { recursive: true });
      const keyHex = randomBytes(32).toString("hex");
      registerSupervisorCustodyKey(startOutbox, keyHex);
      fs.writeFileSync(
        path.join(metaDir, "worker.pid"),
        JSON.stringify({
          goal_id: goalId,
          pgid_B: 999992,
          leader_pid: 999992,
          leader_start: "1764322200.123456",
          outbox_id: startOutbox,
          custody_armed: true,
        }),
        "utf8",
      );
      fs.writeFileSync(
        path.join(metaDir, "descendants.jsonl"),
        JSON.stringify({
          kind: "init",
          root_pid: 999992,
          leader_start: "1764322200.123456",
          hmac: signHmac(keyHex, `${startOutbox}:init:999992:1764322200.123456`),
        }) + "\n",
        "utf8",
      );

      const exec = createStopWorkerExecutor({ processControl: emptyPc, runtime });
      const res = await exec.execute(makeStopCmd(goalId, taskId, "o_stop_b"), makeStopCtx(taskId, startOutbox));
      expect(res.kind).toBe("dead");
      if (res.kind === "dead") {
        expect(res.error_code).toBe("worker_unconfirmed");
      }
    }
  });

  it("blocks Goal clean-slate (checkGoalHasNoActiveProcesses returns false) when a sibling armed run has missing/undrained descendants.jsonl OR a live clean-env tracked descendant (A2 #4)", async () => {
    const root = makeTempDir("cimedic-r14-03-cs-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r14_03_cs";
    const taskId = "t_r14_03_sibling";

    // Subcase A: sibling worker.pid has custody_armed: true, descendants.jsonl is MISSING -> clean slate MUST return false!
    {
      const sibOutbox = "o_r14_03_cs_missing";
      const metaDir = path.join(dataDir, "workspaces", taskId, ".cimedic", sibOutbox);
      fs.mkdirSync(metaDir, { recursive: true });
      fs.writeFileSync(
        path.join(metaDir, "worker.pid"),
        JSON.stringify({
          goal_id: goalId,
          pgid_B: 999993,
          leader_pid: 999993,
          leader_start: "1764322200.123456",
          outbox_id: sibOutbox,
          custody_armed: true,
        }),
        "utf8",
      );
      registerSupervisorCustodyKey(sibOutbox, randomBytes(32).toString("hex"));

      const clean = await checkGoalHasNoActiveProcesses({
        dataDir,
        goalId,
        excludeOutboxId: "o_r14_03_review",
        taskIds: [taskId],
        outboxIds: [sibOutbox],
        processControl: emptyPc,
      });
      expect(clean).toBe(false);
      fs.rmSync(metaDir, { recursive: true, force: true });
    }

    // Subcase B: sibling has authenticated drained descendants.jsonl recording a LIVE detached clean-env ({ env: {} }) survivor!
    {
      const sibOutbox = "o_r14_03_cs_live_desc";
      const metaDir = path.join(dataDir, "workspaces", taskId, ".cimedic", sibOutbox);
      fs.mkdirSync(metaDir, { recursive: true });
      const survivor = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
        detached: true,
        stdio: "ignore",
        env: {},
      });
      const survPid = survivor.pid!;
      pidsToKill.push(survPid);
      await new Promise((r) => setTimeout(r, 80));

      const ops = createDefaultSystemOps();
      const survStart = (await ops.readProcStartTime?.(survPid)) ?? "";
      expect(survStart.length).toBeGreaterThan(0);

      const keyHex = randomBytes(32).toString("hex");
      registerSupervisorCustodyKey(sibOutbox, keyHex);
      const fakeRootPid = 999994;
      fs.writeFileSync(
        path.join(metaDir, "worker.pid"),
        JSON.stringify({
          goal_id: goalId,
          pgid_B: fakeRootPid,
          leader_pid: fakeRootPid,
          leader_start: survStart,
          outbox_id: sibOutbox,
          custody_armed: true,
        }),
        "utf8",
      );
      fs.writeFileSync(
        path.join(metaDir, "descendants.jsonl"),
        [
          JSON.stringify({
            kind: "init",
            root_pid: fakeRootPid,
            leader_start: survStart,
            hmac: signHmac(keyHex, `${sibOutbox}:init:${fakeRootPid}:${survStart}`),
          }),
          JSON.stringify({
            kind: "spawn",
            seq: 1,
            pid: survPid,
            pgid: survPid,
            start_time: survStart,
            root_pid: fakeRootPid,
            hmac: signHmac(keyHex, `${sibOutbox}:${survPid}:${survStart}:${fakeRootPid}`),
          }),
          JSON.stringify({
            type: "drained",
            kind: "drained",
            count: 1,
            seq: 1,
            root_pid: fakeRootPid,
            hmac: signHmac(keyHex, `${sibOutbox}:drained:1:1:${fakeRootPid}`),
          }),
        ].join("\n") + "\n",
        "utf8",
      );

      const clean = await checkGoalHasNoActiveProcesses({
        dataDir,
        goalId,
        excludeOutboxId: "o_r14_03_review",
        taskIds: [taskId],
        outboxIds: [sibOutbox],
        processControl: createProcessControl(),
      });
      expect(clean).toBe(false);
    }
  }, 15_000);

  it("refuses to bypass Group B's four-item R45b marker predicate via escaped-descendant signalPid when a tracked PID is STILL inside pgidB (A1 C3)", async () => {
    const groupSignals: Array<{ pgid: number; signal: string }> = [];
    const pidSignals: Array<{ pid: number; signal: string }> = [];
    const pgidB = 55555;
    const memberPid = 55556;
    const startTime = "1764322200.123456";

    const pc: ProcessControl = {
      async scanGroup(pgid) {
        if (pgid === pgidB) {
          // Member is inside pgidB WITHOUT CIMEDIC_OUTBOX_ID marker -> R45b Group B check MUST refuse to signal!
          return [
            {
              pid: memberPid,
              pgid: pgidB,
              startTime,
              cpuSeconds: 0,
              rssMib: 1,
              command: "unrelated-proc",
              hasEnvMarker: false,
              envReadable: true,
            },
          ];
        }
        if (pgid === 44444) {
          return [
            {
              pid: 44444,
              pgid: 44444,
              startTime: "1764322199.000001",
              cpuSeconds: 0,
              rssMib: 1,
              command: "node launcher.js",
              hasEnvMarker: true,
              envReadable: true,
            },
          ];
        }
        return [];
      },
      async scanByOutbox() { return []; },
      async readGroupStats() { return { memberCount: 1, totalCpuSeconds: 0, totalRssMib: 1 }; },
      async isGroupEmpty(pgid) { return pgid !== pgidB; },
      async signalGroup(pgid, signal) { groupSignals.push({ pgid, signal }); },
      async isPidAlive(pid) { return pid === memberPid; },
      async readProcStartTime(pid) { return pid === memberPid ? startTime : null; },
      async signalPid(pid, signal) { pidSignals.push({ pid, signal }); },
    };

    const res = await stopAndConfirmGroupB({
      processControl: pc,
      outboxId: "o_r14_03_in_pgidb",
      launcherRecord: {
        launcher_pid: 44444,
        launcher_start: "1764322199.000001",
        pgid_A: 44444,
        outbox_id: "o_r14_03_in_pgidb",
      },
      pidRecord: {
        pgid_B: pgidB,
        leader_pid: pgidB,
        leader_start: startTime,
        outbox_id: "o_r14_03_in_pgidb",
        custody_armed: true,
      },
      readTrackedDescendants: () => ({
        entries: [{ pid: memberPid, pgid: pgidB, start_time: startTime }],
        drained: false,
      }),
      hasLauncherOnly: false,
      graceMs: 0,
      directSigkill: true,
      allowGracefulLauncherDrainMs: 120,
      deadlineMonoMs: Number(process.hrtime.bigint() / 1_000_000n) + 400,
    });

    expect(res.confirmedGone).toBe(false);
    // Group B failed R45b marker check -> NEITHER signalGroup(pgidB) NOR signalPid(memberPid) may be called!
    expect(groupSignals.filter((s) => s.pgid === pgidB)).toHaveLength(0);
    expect(pidSignals.filter((s) => s.pid === memberPid)).toHaveLength(0);
  });

  it("enforces the 1 MiB read cap on pinned-fs.mjs readPinnedRegularFile (A1 Imp #2)", async () => {
    const mod = (await import(path.resolve("src/execution/pinned-fs.mjs"))) as {
      readPinnedRegularFile: (trustedRoot: string, filePath: string, opts?: { readonly maxBytes?: number }) => string;
    };
    const root = makeTempDir("cimedic-r14-03-cap-");
    const bigFile = path.join(root, "descendants.jsonl");
    fs.writeFileSync(bigFile, Buffer.alloc(1024 * 1024 + 256, 0x61));

    expect(() => mod.readPinnedRegularFile(root, bigFile)).toThrow(/FILE_TOO_LARGE/i);
  });
});
