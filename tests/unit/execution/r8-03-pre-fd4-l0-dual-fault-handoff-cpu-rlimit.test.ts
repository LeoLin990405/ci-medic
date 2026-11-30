// R8-03 (Auditor 1 #4, #5 / Auditor 2 C3, C4 / C6-TR-05, TR-09, TR-10a/b, R41, C2 V2):
// 1. Pre-FD4 / post-go release() rejections route through unified exit-frame classification & checkpoint
//    persistence, preserving wallclock timeout and L0 [guard.escalated, worker.exited] on final Completion.
// 2. Dual-fault (ENOSPC checkpoint + store append failure on Claim 1 -> Claim 2 recover) preserves
//    exact [guard.escalated, worker.exited] and pending worker.output across BOTH real pre-allocated
//    in-place ENOSPC survival (brand-new executor restart) AND mocked-savePendingOutput dual-fault handoff.
// 3. Kernel RLIMIT_CPU hard-limit SIGKILL (even when child ignores SIGXCPU and periodic ps CPU sampling
//    reports 0 CPU) is attributed to l0Exceeded.resource === "cpu" -> [guard.escalated(resource_cpu), worker.exited(killed)],
//    while an external low-CPU SIGKILL is NOT misattributed to resource_cpu.
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerSupervisorCustodyKey } from "../../../src/execution/adapters/process/custody-key-registry.js";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";
import { createFsExecutionRuntime } from "../../../src/execution/adapters/runtime/fs-runtime.js";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import type {
  ClaimedCommand,
  EventDraft,
  ExecContext,
  GoalSnapshot,
  PriorTrace,
} from "../../../src/execution/ports/executor-context.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import type { Sandbox } from "../../../src/execution/ports/sandbox.js";
import type { Vcs } from "../../../src/execution/ports/vcs.js";
import type { WorkerExitInfo, WorkerRunner } from "../../../src/execution/ports/worker-runner.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];
const pgidsToKill: number[] = [];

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

const emptyPc: ProcessControl = {
  async scanGroup() { return []; },
  async scanByOutbox() { return []; },
  async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
  async isGroupEmpty() { return true; },
  async signalGroup() {},
};

function makeGoal(goalId: string): GoalSnapshot {
  return {
    goal_id: goalId,
    target: {
      kind: "local-fixture",
      origin: "fixture",
      fixture: "shop",
      scenario: "off-by-one",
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

function makeStartCmd(goalId: string, taskId: string, outboxId: string): ClaimedCommand {
  return {
    outbox_id: outboxId,
    goal_id: goalId,
    task_id: taskId,
    kind: "start_worker",
    payload: {
      mode: "noop",
      base: { kind: "fixture", commit: "a".repeat(40) },
      scope_globs: ["src/**"],
      mock_output: null,
    },
    attempts: 1,
    claim_token: `tok_${outboxId}`,
    claimed_at: "2026-11-28T00:00:00.000Z",
    enqueued_event_id: `e_${outboxId}`,
    goal_kill_requested: false,
    goal_terminal: false,
    spawn_intent_at: null,
    spawn_host: null,
  };
}

function makeSandbox(dataDir: string): Sandbox {
  return {
    async prepare(spec) {
      const wsBase = path.join(dataDir, "workspaces", spec.taskId);
      const treeDir = path.join(wsBase, "tree");
      const metaDir = path.join(wsBase, ".cimedic", spec.outboxId);
      const tempDir = path.join(wsBase, "tmp");
      fs.mkdirSync(treeDir, { recursive: true });
      fs.mkdirSync(metaDir, { recursive: true });
      fs.mkdirSync(tempDir, { recursive: true });
      return {
        workspace: { treeDir, metaDir, tempDir, writeConfinement: "none" },
        async dispose() {},
      };
    },
  };
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const pgid of pgidsToKill.splice(0)) {
    if (!Number.isInteger(pgid) || pgid <= 1) continue;
    try { process.kill(-pgid, "SIGKILL"); } catch { /* ignore */ }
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

describe("R8-03: Pre-FD4 L0/wallclock classification, durable dual-fault handoff, and RLIMIT_CPU SIGKILL attribution", () => {
  it("routes pre-FD4 release() rejections through unified classification, preserving wallclock timeout and L0 [guard.escalated, worker.exited]", async () => {
    const dataDir = makeTempDir("cimedic-r8-03-prefd4-");
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);

    // Case A: Pre-FD4 wallclock timeout -> final Completion MUST be worker.exited{reason: "timeout"} (NOT crashed!)
    {
      const goalId = "g_r8_03_wc";
      const taskId = "t_r8_03_wc";
      const outboxId = "o_r8_03_wc";
      const exitInfo: WorkerExitInfo = {
        exitCode: null,
        signal: "SIGKILL",
        groupEmptyConfirmed: true,
        launcherExitedAbnormally: false,
        wallclockTimedOut: true,
      };
      const runner: WorkerRunner = {
        async start() {
          return {
            handle: {
              pgid: 81001,
              launcherPid: 81000,
              leaderStart: "1764200000.000801",
              async release() {
                throw new Error("launcher start failed: wallclock_timeout");
              },
              async stop() { return true; },
              async shortenGrace() { return true; },
              async wait() { return exitInfo; },
            },
            async dispose() {},
          };
        },
      };
      const executor = createStartWorkerExecutor({
        sandbox: makeSandbox(dataDir),
        vcs: dummyVcs,
        runner,
        processControl: emptyPc,
        runtime,
        verifyTrust: async () => ({ ok: true }),
      });
      const ctx: ExecContext = {
        holder: "disp",
        host_id: "host-a",
        signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
        async assertLive() { return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }; },
        async beginSpawn() { return { ok: true }; },
        async appendProgress() {},
        onWake() { return () => {}; },
        async pause() {},
        async nowMs() { return Date.parse("2026-11-28T00:00:10.000Z"); },
        async getGoalSnapshot() { return makeGoal(goalId); },
        async getTaskContext() { return null; },
        artifacts: {
          async putArtifact(_g, _k, bytes) { return { sha256: "d".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
          async getArtifact() { return new Uint8Array(0); },
        },
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        scope: { register() {} },
      };

      const res = await executor.execute(makeStartCmd(goalId, taskId, outboxId), ctx);
      expect(res.kind).toBe("complete");
      if (res.kind === "complete") {
        expect(res.drafts).toHaveLength(1);
        expect(res.drafts[0]?.type).toBe("worker.exited");
        expect(res.drafts[0]?.payload["reason"]).toBe("timeout");
      }
    }

    // Case B: Pre-FD4 L0 breach -> final Completion MUST emit [guard.escalated{resource_output}, worker.exited{killed}] in exact order!
    {
      const goalId = "g_r8_03_l0";
      const taskId = "t_r8_03_l0";
      const outboxId = "o_r8_03_l0";
      const exitInfo: WorkerExitInfo = {
        exitCode: null,
        signal: "SIGKILL",
        groupEmptyConfirmed: true,
        launcherExitedAbnormally: false,
        l0Exceeded: { resource: "output", observed: 2050, threshold: 2000 },
      };
      const runner: WorkerRunner = {
        async start() {
          return {
            handle: {
              pgid: 81002,
              launcherPid: 81000,
              leaderStart: "1764200000.000802",
              async release() {
                throw new Error("launcher start failed: l0_output");
              },
              async stop() { return true; },
              async shortenGrace() { return true; },
              async wait() { return exitInfo; },
            },
            async dispose() {},
          };
        },
      };
      const executor = createStartWorkerExecutor({
        sandbox: makeSandbox(dataDir),
        vcs: dummyVcs,
        runner,
        processControl: emptyPc,
        runtime,
        verifyTrust: async () => ({ ok: true }),
      });
      const ctx: ExecContext = {
        holder: "disp",
        host_id: "host-a",
        signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
        async assertLive() { return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }; },
        async beginSpawn() { return { ok: true }; },
        async appendProgress() {},
        onWake() { return () => {}; },
        async pause() {},
        async nowMs() { return Date.parse("2026-11-28T00:00:10.000Z"); },
        async getGoalSnapshot() { return makeGoal(goalId); },
        async getTaskContext() { return null; },
        artifacts: {
          async putArtifact(_g, _k, bytes) { return { sha256: "d".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
          async getArtifact() { return new Uint8Array(0); },
        },
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        scope: { register() {} },
      };

      const res = await executor.execute(makeStartCmd(goalId, taskId, outboxId), ctx);
      expect(res.kind).toBe("complete");
      if (res.kind === "complete") {
        expect(res.drafts.map((d) => d.type)).toEqual(["guard.escalated", "worker.exited"]);
        expect(res.drafts[0]?.payload["detector"]).toBe("resource_output");
        expect(res.drafts[1]?.payload["reason"]).toBe("crashed");
      }
    }
  });

  it("preserves [guard.escalated, worker.exited] and pending worker.output across single-outbox Claim 1 dual fault (ENOSPC + store append failure) -> Claim 2 recover", async () => {
    // Part A: Real pre-allocated in-place checkpoint survival across ENOSPC on new-file creation AND brand-new executor restart!
    {
      const dataDir = makeTempDir("cimedic-r8-03-dualfault-prealloc-");
      const goalId = "g_r8_03_df1";
      const taskId = "t_r8_03_df1";
      const outboxId = "o_r8_03_df1";
      const cmd = makeStartCmd(goalId, taskId, outboxId);
      const runtime1 = createFsExecutionRuntime(dataDir, dummyVcs);

      const origOpenSync = fs.openSync;
      let blockNewTmpFiles = false;
      vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
        const p = String(args[0]);
        if (blockNewTmpFiles && p.includes(".tmp-")) {
          const err = new Error("ENOSPC: no space left on device") as Error & { code?: string };
          err.code = "ENOSPC";
          throw err;
        }
        return origOpenSync(...args);
      });

      const runner: WorkerRunner = {
        async start(req) {
          return {
            handle: {
              pgid: 82001,
              launcherPid: 82000,
              leaderStart: "1764200000.000821",
              async release() {
                // Disk runs out of new blocks AFTER beginSpawn/prepare!
                blockNewTmpFiles = true;
                req.onOutput?.({ stream: "stdout", chunk: Buffer.from("line-before-l0\n", "utf8") });
              },
              async stop() { return true; },
              async shortenGrace() { return true; },
              async wait() {
                return {
                  exitCode: null,
                  signal: "SIGKILL",
                  groupEmptyConfirmed: true,
                  launcherExitedAbnormally: false,
                  l0Exceeded: { resource: "output", observed: 2050, threshold: 2000 },
                };
              },
            },
            async dispose() {},
          };
        },
      };

      const committedProgress: EventDraft[] = [];
      let putArtifactCalls = 0;
      const exec1 = createStartWorkerExecutor({
        sandbox: makeSandbox(dataDir),
        vcs: dummyVcs,
        runner,
        processControl: emptyPc,
        runtime: runtime1,
        verifyTrust: async () => ({ ok: true }),
      });

      const ctx1: ExecContext = {
        holder: "disp-1",
        host_id: "host-a",
        signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
        async assertLive() { return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }; },
        async beginSpawn() { return { ok: true }; },
        async appendProgress(drafts) {
          if (drafts.some((d) => d.type === "worker.output")) {
            throw new Error("store unavailable on claim 1");
          }
          committedProgress.push(...drafts);
        },
        onWake() { return () => {}; },
        async pause() {},
        async nowMs() { return Date.parse("2026-11-28T00:00:10.000Z"); },
        async getGoalSnapshot() { return makeGoal(goalId); },
        async getTaskContext() { return null; },
        artifacts: {
          async putArtifact(_g, _k, bytes) {
            putArtifactCalls += 1;
            return { sha256: "d".repeat(64), bytes: bytes.byteLength, duplicate: false };
          },
          async getArtifact() { return new Uint8Array(0); },
        },
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        scope: { register() {} },
      };

      // Claim 1: dual fault (tmp-file ENOSPC + appendProgress failure) -> lawful retry
      const res1 = await exec1.execute(cmd, ctx1);
      expect(res1.kind).toBe("retry");

      // Simulate full dispatcher restart: brand-new runtime & executor instance for Claim 2!
      blockNewTmpFiles = false;
      vi.restoreAllMocks();
      const runtime2 = createFsExecutionRuntime(dataDir, dummyVcs);
      {
        const mDir = runtime2.metaDirForTask(taskId, outboxId);
        fs.mkdirSync(mDir, { recursive: true });
        const keyHex = "cd".repeat(32);
        registerSupervisorCustodyKey(outboxId, keyHex, dataDir, { persistToDisk: false });
        const sign = (p: string): string => createHmac("sha256", Buffer.from(keyHex, "hex")).update(p).digest("hex");
        const rows = [
          JSON.stringify({ kind: "init", root_pid: 82001, leader_start: "1764200000.000821", hmac: sign(`${outboxId}:init:82001:1764200000.000821`) }),
          JSON.stringify({ kind: "drained", count: 0, seq: 0, root_pid: 82001, hmac: sign(`${outboxId}:drained:0:0:82001`) }),
        ].join("\n") + "\n";
        fs.writeFileSync(path.join(mDir, "descendants.jsonl"), rows, "utf8");
      }
      const exec2 = createStartWorkerExecutor({
        sandbox: makeSandbox(dataDir),
        vcs: dummyVcs,
        runner,
        processControl: emptyPc,
        runtime: runtime2,
        verifyTrust: async () => ({ ok: true }),
      });
      const ctx2: ExecContext = {
        ...ctx1,
        holder: "disp-2",
        async appendProgress(drafts) {
          committedProgress.push(...drafts);
        },
      };
      const prior: PriorTrace = {
        spawn_intent_at: "2026-11-28T00:00:01.000Z",
        spawn_host: "host-a",
        events_for_outbox: committedProgress.map((d) => ({ type: d.type, idem_key: d.idem_key })),
      };

      const res2 = await exec2.recover({ ...cmd, attempts: 2 }, prior, ctx2);
      expect(res2.kind).toBe("complete");
      if (res2.kind === "complete") {
        expect(res2.drafts.map((d) => d.type)).toEqual(["guard.escalated", "worker.exited"]);
        expect(res2.drafts[0]?.payload["detector"]).toBe("resource_output");
        expect(res2.drafts[1]?.payload["reason"]).toBe("crashed");
      }
      expect(committedProgress.some((d) => d.type === "worker.output" && String(d.payload["text"]).includes("line-before-l0"))).toBe(true);
      expect(putArtifactCalls).toBeGreaterThanOrEqual(1);
    }

    // Part B: Even when savePendingOutput itself ALWAYS throws ENOSPC AND appendProgress fails on Claim 1,
    // Claim 2 recover on the same executor MUST still preserve [guard.escalated, worker.exited] + output!
    {
      const dataDir = makeTempDir("cimedic-r8-03-dualfault-mem-");
      const goalId = "g_r8_03_df2";
      const taskId = "t_r8_03_df2";
      const outboxId = "o_r8_03_df2";
      const cmd = makeStartCmd(goalId, taskId, outboxId);
      const baseRuntime = createFsExecutionRuntime(dataDir, dummyVcs);
      const enospcRuntime = {
        ...baseRuntime,
        savePendingOutput() {
          throw new Error("ENOSPC: simulated hard checkpoint failure");
        },
      };

      const runner: WorkerRunner = {
        async start(req) {
          return {
            handle: {
              pgid: 82002,
              launcherPid: 82000,
              leaderStart: "1764200000.000822",
              async release() {
                req.onOutput?.({ stream: "stdout", chunk: Buffer.from("line-mem-handoff\n", "utf8") });
              },
              async stop() { return true; },
              async shortenGrace() { return true; },
              async wait() {
                return {
                  exitCode: null,
                  signal: "SIGKILL",
                  groupEmptyConfirmed: true,
                  launcherExitedAbnormally: false,
                  l0Exceeded: { resource: "output", observed: 2050, threshold: 2000 },
                };
              },
            },
            async dispose() {},
          };
        },
      };

      const committedProgress: EventDraft[] = [];
      let failOutputAppend = true;
      const exec = createStartWorkerExecutor({
        sandbox: makeSandbox(dataDir),
        vcs: dummyVcs,
        runner,
        processControl: emptyPc,
        runtime: enospcRuntime,
        verifyTrust: async () => ({ ok: true }),
      });

      const ctx: ExecContext = {
        holder: "disp-mem",
        host_id: "host-a",
        signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
        async assertLive() { return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }; },
        async beginSpawn() { return { ok: true }; },
        async appendProgress(drafts) {
          if (failOutputAppend && drafts.some((d) => d.type === "worker.output")) {
            throw new Error("store unavailable on claim 1");
          }
          committedProgress.push(...drafts);
        },
        onWake() { return () => {}; },
        async pause() {},
        async nowMs() { return Date.parse("2026-11-28T00:00:10.000Z"); },
        async getGoalSnapshot() { return makeGoal(goalId); },
        async getTaskContext() { return null; },
        artifacts: {
          async putArtifact(_g, _k, bytes) {
            return { sha256: "d".repeat(64), bytes: bytes.byteLength, duplicate: false };
          },
          async getArtifact() { return new Uint8Array(0); },
        },
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        scope: { register() {} },
      };

      const res1 = await exec.execute(cmd, ctx);
      expect(res1.kind).toBe("retry");

      failOutputAppend = false;
      {
        const mDir = baseRuntime.metaDirForTask(taskId, outboxId);
        fs.mkdirSync(mDir, { recursive: true });
        const keyHex = "cd".repeat(32);
        registerSupervisorCustodyKey(outboxId, keyHex, dataDir, { persistToDisk: false });
        const sign = (p: string): string => createHmac("sha256", Buffer.from(keyHex, "hex")).update(p).digest("hex");
        const rows = [
          JSON.stringify({ kind: "init", root_pid: 82002, leader_start: "1764200000.000822", hmac: sign(`${outboxId}:init:82002:1764200000.000822`) }),
          JSON.stringify({ kind: "drained", count: 0, seq: 0, root_pid: 82002, hmac: sign(`${outboxId}:drained:0:0:82002`) }),
        ].join("\n") + "\n";
        fs.writeFileSync(path.join(mDir, "descendants.jsonl"), rows, "utf8");
      }
      const prior: PriorTrace = {
        spawn_intent_at: "2026-11-28T00:00:01.000Z",
        spawn_host: "host-a",
        events_for_outbox: committedProgress.map((d) => ({ type: d.type, idem_key: d.idem_key })),
      };
      const res2 = await exec.recover({ ...cmd, attempts: 2 }, prior, ctx);
      expect(res2.kind).toBe("complete");
      if (res2.kind === "complete") {
        expect(res2.drafts.map((d) => d.type)).toEqual(["guard.escalated", "worker.exited"]);
        expect(res2.drafts[0]?.payload["detector"]).toBe("resource_output");
        expect(res2.drafts[1]?.payload["reason"]).toBe("crashed");
      }
      expect(committedProgress.some((d) => d.type === "worker.output" && String(d.payload["text"]).includes("line-mem-handoff"))).toBe(true);
    }
  });

  it("attributes kernel RLIMIT_CPU hard-limit SIGKILL (even when SIGXCPU is ignored and ps reports 0 CPU) to l0Exceeded.cpu and [guard.escalated(resource_cpu), worker.exited] while leaving external low-CPU SIGKILL unattributed", async () => {
    const root = makeTempDir("cimedic-r8-03-cpurlimit-");
    const dataDir = path.join(root, "data");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    // Fake ps binary that ALWAYS reports 0:00 CPU so periodic ps group sampling can NEVER detect CPU exhaustion!
    const zeroCpuPs = path.join(root, "zero-cpu-ps.sh");
    fs.writeFileSync(zeroCpuPs, "#!/bin/sh\necho '  PID  PGID     TIME    RSS'\nexit 0\n", { mode: 0o755 });

    // Part A: CPU-spinning child with kernel SIG_IGN on SIGXCPU -> MUST hit SIGKILL + l0Exceeded.resource === "cpu"
    //         and emit full [guard.escalated(resource_cpu), worker.exited(killed)] through StartWorkerExecutor!
    {
      const goalId = "g_r8_03_cpu";
      const taskId = "t_r8_03_cpu";
      const outboxId = "o_r8_03_cpu";
      let observedExit: Awaited<ReturnType<LauncherSession["wait"]>> | "TIMEOUT" | null = null;
      const realCpuRunner: WorkerRunner = {
        async start(req) {
          const runMetaDir = req.metaDir ?? path.join(dataDir, "meta-cpu");
          const runTempDir = path.join(path.dirname(req.workspaceDir), "tmp");
          fs.mkdirSync(runMetaDir, { recursive: true });
          fs.mkdirSync(runTempDir, { recursive: true });
          const s = await startLauncher({
            dataDir,
            metaDir: runMetaDir,
            treeDir: req.workspaceDir,
            tempDir: runTempDir,
            goalId: req.goalId,
            taskId: req.taskId,
            outboxId: req.outboxId,
            role: "worker",
            command: process.execPath,
            args: ["-e", 'process.on("SIGXCPU", () => {}); let i = 0; while (true) { i = (i + 1) | 0; }'],
            l0Config: { cpuSeconds: 1 },
            workerTimeoutMs: 0,
            psBinary: zeroCpuPs,
            useSeatbelt: false,
            ...(req.onOutput ? { onOutput: req.onOutput } : {}),
          });
          sessionsToClean.push(s);
          let pgid = 0;
          let leaderStart = "unavailable";
          return {
            handle: {
              get pgid() { return pgid; },
              launcherPid: s.launcherPid,
              get leaderStart() { return leaderStart; },
              async release() {
                const st = await s.release();
                pgid = st.pgid;
                leaderStart = st.leaderStart;
                pgidsToKill.push(st.pgid);
              },
              async stop(graceMs) { return s.stop(graceMs); },
              async shortenGrace(graceMs) { return s.shortenGrace(graceMs); },
              async wait() {
                const res = await Promise.race([
                  s.wait(),
                  new Promise<"TIMEOUT">((r) => setTimeout(() => r("TIMEOUT"), 15000)),
                ]);
                observedExit = res;
                if (res === "TIMEOUT") {
                  await s.stop(0);
                  const after = await s.wait();
                  return {
                    exitCode: after.exitCode,
                    signal: after.signal,
                    groupEmptyConfirmed: after.groupEmptyConfirmed,
                    launcherExitedAbnormally: after.launcherExitedAbnormally,
                  };
                }
                return {
                  exitCode: res.exitCode,
                  signal: res.signal,
                  groupEmptyConfirmed: res.groupEmptyConfirmed,
                  launcherExitedAbnormally: res.launcherExitedAbnormally,
                  ...(res.l0Exceeded ? { l0Exceeded: res.l0Exceeded } : {}),
                };
              },
            },
            async dispose() {
              await s.stop(0);
            },
          };
        },
      };

      const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
      const exec = createStartWorkerExecutor({
        sandbox: makeSandbox(dataDir),
        vcs: dummyVcs,
        runner: realCpuRunner,
        processControl: emptyPc,
        runtime,
        verifyTrust: async () => ({ ok: true }),
      });
      const ctx: ExecContext = {
        holder: "disp-cpu",
        host_id: "host-a",
        signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
        async assertLive() { return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }; },
        async beginSpawn() { return { ok: true }; },
        async appendProgress() {},
        onWake() { return () => {}; },
        async pause() {},
        async nowMs() { return Date.now(); },
        async getGoalSnapshot() { return makeGoal(goalId); },
        async getTaskContext() { return null; },
        artifacts: {
          async putArtifact(_g, _k, bytes) { return { sha256: "e".repeat(64), bytes: bytes.byteLength, duplicate: false }; },
          async getArtifact() { return new Uint8Array(0); },
        },
        logger: { debug() {}, info() {}, warn() {}, error() {} },
        scope: { register() {} },
      };

      const res = await exec.execute(
        { ...makeStartCmd(goalId, taskId, outboxId), claimed_at: new Date().toISOString() },
        ctx,
      );
      expect(observedExit).not.toBe("TIMEOUT");
      expect(observedExit).not.toBeNull();
      if (observedExit && observedExit !== "TIMEOUT") {
        expect(observedExit.signal).toBe("SIGKILL");
        expect(observedExit.l0Exceeded?.resource).toBe("cpu");
      }
      expect(res.kind).toBe("complete");
      if (res.kind === "complete") {
        expect(res.drafts.map((d) => d.type)).toEqual(["guard.escalated", "worker.exited"]);
        expect(res.drafts[0]?.payload["detector"]).toBe("resource_cpu");
        expect(res.drafts[1]?.payload["reason"]).toBe("crashed");
      }
    }

    // Part B: Low-CPU sleeping child killed by EXTERNAL SIGKILL -> MUST NOT be attributed to l0Exceeded.cpu!
    {
      const metaDir = path.join(dataDir, "meta-extkill");
      fs.mkdirSync(metaDir, { recursive: true });
      const readyFile = path.join(root, "sleep-ready.txt");
      const s = await startLauncher({
        dataDir,
        metaDir,
        treeDir,
        tempDir,
        goalId: "g_r8_03_ext",
        taskId: "t_r8_03_ext",
        outboxId: "o_r8_03_ext",
        role: "worker",
        command: process.execPath,
        args: [
          "-e",
          `const fs = require("node:fs"); fs.writeFileSync(${JSON.stringify(`${readyFile}.tmp`)}, "OK"); fs.renameSync(${JSON.stringify(`${readyFile}.tmp`)}, ${JSON.stringify(readyFile)}); setInterval(() => {}, 1000);`,
        ],
        l0Config: { cpuSeconds: 1 },
        workerTimeoutMs: 0,
        psBinary: zeroCpuPs,
        useSeatbelt: false,
      });
      sessionsToClean.push(s);
      const started = await s.release();
      pgidsToKill.push(started.pgid);

      const dl = Date.now() + 3000;
      while (!fs.existsSync(readyFile) && Date.now() < dl) {
        await new Promise((r) => setTimeout(r, 15));
      }
      expect(fs.existsSync(readyFile)).toBe(true);
      process.kill(-started.pgid, "SIGKILL");

      const exit = await s.wait();
      expect(exit.signal).toBe("SIGKILL");
      expect(exit.l0Exceeded).toBeUndefined();
    }
  }, 25000);
});
