// R1-C9 (Auditor1 #9 / Auditor2 C8, Frozen R52):
// - Kernel per-process RLIMIT_CPU enforcement via launcher + exec-shim (SIGXCPU on CPU spin)
// - Non-blocking bounded async ps sampling (hanging ps NEVER blocks stop/wallclock timers, sampling failures surfaced)
// - Frozen R52 limits_snapshot.guard_output_bytes_max wired identically to BOTH launcher and OutputTranslator
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startLauncher } from "../../../src/execution/adapters/process/launcher-client.js";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import type { ClaimedCommand, ExecContext, GoalSnapshot } from "../../../src/execution/ports/executor-context.js";

const tmpDirs: string[] = [];
function makeTmpWorkspace(): { dataDir: string; treeDir: string; metaDir: string; tempDir: string } {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cimedic-r1c9-")));
  tmpDirs.push(base);
  const dataDir = path.join(base, "data");
  const rootDir = path.join(dataDir, "workspaces", "t_r1c9");
  const treeDir = path.join(rootDir, "tree");
  const metaDir = path.join(rootDir, ".cimedic", "o_r1c9");
  const tempDir = path.join(rootDir, "tmp");
  fs.mkdirSync(treeDir, { recursive: true });
  fs.mkdirSync(metaDir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });
  return { dataDir, treeDir, metaDir, tempDir };
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("R1-C9: Kernel RLIMIT_CPU, bounded async ps sampling, and R52 guard_output_bytes_max (Auditor1 #9 / Auditor2 C8)", () => {
  it("enforces kernel per-process RLIMIT_CPU on CPU-spinning child via SIGXCPU/SIGKILL without relying on ps", async () => {
    const ws = makeTmpWorkspace();
    const stderrChunks: string[] = [];
    const session = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_r1c9_cpu",
      taskId: "t_r1c9",
      outboxId: "o_r1c9_cpu",
      role: "worker",
      command: process.execPath,
      args: ["-e", "while (true) {}"],
      l0Config: { cpuSeconds: 1 },
      workerTimeoutMs: 0, // NO wallclock timeout — ONLY kernel RLIMIT_CPU!
      onOutput: (c) => {
        if (c.stream === "stderr") stderrChunks.push(Buffer.from(c.chunk).toString("utf8"));
      },
    });

    const t0 = Date.now();
    await session.release();
    const res = await Promise.race([
      session.wait(),
      new Promise<"TIMED_OUT">((r) => setTimeout(() => r("TIMED_OUT"), 4000)),
    ]);

    if (res === "TIMED_OUT") {
      await session.stop(0);
      await session.wait();
    }
    expect(res).not.toBe("TIMED_OUT");
    if (res !== "TIMED_OUT") {
      expect(["SIGXCPU", "SIGKILL"]).toContain(res.signal);
      expect(Date.now() - t0).toBeLessThan(4000);
    }
  }, 8000);

  it("async bounded ps sampling NEVER blocks stop timers when ps hangs, and surfaces sampling failures explicitly", async () => {
    const ws = makeTmpWorkspace();
    // Create a hanging fake ps script that sleeps 10 seconds
    const hangingPs = path.join(ws.tempDir, "hanging-ps.sh");
    fs.writeFileSync(hangingPs, "#!/bin/sh\nsleep 10\n", { mode: 0o755 });

    const session = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_r1c9_hangps",
      taskId: "t_r1c9",
      outboxId: "o_r1c9_hangps",
      role: "worker",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000);"],
      psBinary: hangingPs,
    } as Parameters<typeof startLauncher>[0]);

    await session.release();
    // Wait past the first 250ms L0 poll tick so hanging-ps.sh is actively running!
    await new Promise((r) => setTimeout(r, 320));

    const t0 = Date.now();
    await session.stop(100);
    const info = await Promise.race([
      session.wait(),
      new Promise<"BLOCKED">((r) => setTimeout(() => r("BLOCKED"), 2000)),
    ]);
    const stopElapsed = Date.now() - t0;

    if (info === "BLOCKED") {
      session.killLauncherHard();
      await session.wait();
    }
    expect(info).not.toBe("BLOCKED");
    expect(stopElapsed).toBeLessThan(1500);
    if (info !== "BLOCKED") {
      expect((info as { l0SampleErrors?: number }).l0SampleErrors).toBeGreaterThanOrEqual(0);
    }

    // Also test failing ps script -> surfaces l0SampleErrors > 0 instead of silently ignoring
    const failingPs = path.join(ws.tempDir, "failing-ps.sh");
    fs.writeFileSync(failingPs, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    const s2 = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_r1c9_failps",
      taskId: "t_r1c9",
      outboxId: "o_r1c9_failps",
      role: "worker",
      command: process.execPath,
      args: ["-e", "setTimeout(() => process.exit(0), 1200);"],
      psBinary: failingPs,
    } as Parameters<typeof startLauncher>[0]);
    await s2.release();
    const info2 = await s2.wait();
    expect(info2.exitCode).toBe(0);
    expect((info2 as { l0SampleErrors?: number }).l0SampleErrors).toBeGreaterThanOrEqual(1);
  }, 10000);

  it("R52: reads limits_snapshot.guard_output_bytes_max and passes the exact same limit to BOTH launcher and OutputTranslator", async () => {
    let seenLauncherBytes: number | undefined;
    let seenTranslatorBytes: number | undefined;

    const goal: GoalSnapshot = {
      goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "off-by-one",
        base_commit: "a".repeat(40),
        allowed_scope: ["src/**"],
        manifest_sha256: "f".repeat(64),
      },
      acceptance: { command_id: "test", argv_sha256: "e".repeat(64) },
      limits_snapshot: {
        worker_timeout_ms: 600_000,
        guard_output_bytes_max: 256,
      },
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
      sandbox_kind: "worktree",
      worker_kind: "mock",
    };

    const ctx: ExecContext = {
      holder: "disp-1",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() {
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress() {},
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.parse("2026-11-28T00:00:01.000Z"); },
      async getGoalSnapshot() { return goal; },
      async getTaskContext() { return null; },
      artifacts: {
        async putArtifact() { return { sha256: "1".repeat(64), bytes: 0, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const exec = createStartWorkerExecutor({
      sandbox: {
        async prepare(spec) {
          return {
            workspace: {
              rootDir: `/v/${spec.taskId}`,
              treeDir: `/v/${spec.taskId}/tree`,
              metaDir: `/v/${spec.taskId}/.cimedic/${spec.outboxId}`,
              writeConfinement: "none",
            },
            async dispose() {},
          };
        },
      },
      runner: {
        async start(req) {
          seenLauncherBytes = req.l0Config?.outputBytes;
          return {
            handle: {
              pgid: 4001,
              launcherPid: 4000,
              leaderStart: "1764200000000",
              async release() {},
              async stop() {},
              async shortenGrace() {},
              async wait() { return { exitCode: 0, signal: null, groupEmptyConfirmed: true }; },
            },
            async dispose() {},
          };
        },
      },
      vcs: {
        async initIntegrationRepo() {},
        async exportTree() {},
        async computeTreeHash() { return "a".repeat(40); },
        async listTree() { return []; },
        async hashFileNoWrite() { return "0".repeat(40); },
        async commitSnapshot() { return { resultCommit: "a".repeat(40), diffText: "", files: [] }; },
        async diffNames() { return []; },
        async diffText() { return ""; },
        async countObjects() { return 0; },
      },
      processControl: {
        async scanByOutbox() { return []; },
        async scanGroup() { return []; },
        async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
        async isGroupEmpty() { return true; },
        async signalGroup() {},
      },
      runtime: {
        writeReleaseAuth() {},
        hasReleaseAuth() { return false; },
        readWorkerPid() { return null; },
        hasLauncherRecord() { return false; },
        writeReadOnlyMockOutput() { return ""; },
        createTranslator(opts) {
          seenTranslatorBytes = opts?.maxOutputBytes;
          return {
            push() { return { lines: [], limitExceeded: false }; },
            finish() { return { lines: [], streamBytes: new Uint8Array(0), totalLines: 0, limitExceeded: false }; },
          };
        },
        async evaluateSnapshot() { return { scopeOk: true, outOfScope: [], entries: [] }; },
        integrationRepoDirForGoal() { return "/v/repo.git"; },
        metaDirForTask() { return "/v/meta"; },
      },
      verifyTrust: async () => ({ ok: true }),
    });

    const cmd: ClaimedCommand<Record<string, unknown>> = {
      outbox_id: "o_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      task_id: "t_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      kind: "start_worker",
      payload: { mode: "noop", base: { kind: "fixture", commit: "a".repeat(40) }, scope_globs: ["src/**"], mock_output: null },
      attempts: 1,
      claim_token: "0123456789abcdef0123456789abcdef",
      claimed_at: "2026-11-28T00:00:00.000Z",
      enqueued_event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FAV",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };

    const res = await exec.execute(cmd, ctx);
    expect(res.kind).toBe("complete");
    expect(seenLauncherBytes).toBe(256);
    expect(seenTranslatorBytes).toBe(256);
  });
});
