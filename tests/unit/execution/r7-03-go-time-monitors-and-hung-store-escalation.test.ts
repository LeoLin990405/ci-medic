// R7-03 (A1 #3 / A2 C3 / C6-TR-10 / C6-TR-07 / R47):
// 1. launcher.js starts wall-clock deadline and L0 monitoring immediately when `go` is written
//    (BEFORE post-go status pipe confirmation completes), so delayed/lost FD 4 confirmation never extends
//    the wall-clock budget or blinds L0 monitoring.
// 2. start-worker-executor.ts triggers independent OS escalation (confirmPriorGone) directly inside the
//    deadline/self-stop escalation timer AND races pending appendProgress/control awaits against escalation,
//    so hung appendProgress(worker.started) + unresponsive launcher + dead stop channel still terminates
//    group B immediately within bounded time.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";
import { createFsExecutionRuntime } from "../../../src/execution/adapters/runtime/fs-runtime.js";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import type {
  ClaimedCommand,
  ExecContext,
  GoalSnapshot,
} from "../../../src/execution/ports/executor-context.js";
import type { ProcessControl, ProcessSignal } from "../../../src/execution/ports/process-control.js";
import type { Sandbox } from "../../../src/execution/ports/sandbox.js";
import type { Vcs } from "../../../src/execution/ports/vcs.js";
import type { WorkerRunner } from "../../../src/execution/ports/worker-runner.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];
const pgidsToKill: number[] = [];

// R31-03 (A2 I1): measure the go-time wallclock invariant on the MONOTONIC clock (immune to Date.now()
// jumps / scheduler wall-clock drift under parallel CPU load), never raw Date.now() deltas.
function monoNow(): number {
  return Number(process.hrtime.bigint() / 1_000_000n);
}

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function isGroupAlive(pgid: number): boolean {
  if (!Number.isInteger(pgid) || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as { code?: string }).code === "EPERM";
  }
}

afterEach(async () => {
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

describe("R7-03: Go-time wallclock/L0 monitors & direct OS escalation when appendProgress hangs", () => {
  it("starts wall-clock timeout immediately at go write even when post-go FD 4 confirmation is lost/stalled, killing group B to kernel ESRCH well under the 3s post-go wait", async () => {
    const root = makeTempDir("cimedic-r7-03-go-wc-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    // Custom test shim: announces 'R' on FD 4, reads 'go' on FD 3, then deliberately holds FD 4 open
    // without sending 'X'/EOF (simulating a stalled post-go confirmation) while staying alive!
    const stalledShim = path.join(root, "stalled-post-go-shim.js");
    fs.writeFileSync(
      stalledShim,
      `
const fs = require("node:fs");
fs.writeSync(4, Buffer.from("R"));
const gate = fs.createReadStream(null, { fd: 3 });
gate.on("data", () => {
  // Hold FD 4 open indefinitely after receiving go!
});
setInterval(() => {}, 1000);
`,
      "utf8",
    );

    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_r7_03_wc",
      taskId: "t_r7_03_wc",
      outboxId: "o_r7_03_wc",
      role: "worker",
      command: process.execPath,
      args: ["-e", "setInterval(() => {}, 1000)"],
      workerTimeoutMs: 250,
      testExecShimScriptPath: stalledShim,
      useSeatbelt: false,
    });
    sessionsToClean.push(session);

    const t0 = monoNow();
    // release() will reject once wallclock kills the stalled shim before 'started' is sent;
    // the critical invariant is that wallclock fires from `go` (~250ms), NOT after 3000ms post-go timeout!
    // R31-03 (A2 I1): the TOO_SLOW cap stays strictly BELOW the 3000ms post-go wait so a stalled post-go
    // confirmation (the bug this guards) still fails; the margin above the ~250ms nominal absorbs parallel
    // CPU scheduling drift without weakening the "well under 3s" safety invariant.
    const releasePromise = session.release().catch((err: unknown) => err);
    const exitInfo = await Promise.race([
      session.wait(),
      new Promise<"TOO_SLOW">((r) => setTimeout(() => r("TOO_SLOW"), 2500)),
    ]);
    await releasePromise;
    const elapsed = monoNow() - t0;

    expect(exitInfo).not.toBe("TOO_SLOW");
    if (exitInfo !== "TOO_SLOW") {
      expect(exitInfo.wallclockTimedOut).toBe(true);
      expect(exitInfo.groupEmptyConfirmed).toBe(true);
    }
    const pgidB = session.pgidB();
    if (pgidB) {
      pgidsToKill.push(pgidB);
      expect(isGroupAlive(pgidB)).toBe(false);
    }
    // R31-03 (A2 I1): monotonic elapsed must stay well under the 3000ms post-go wait (a 3s stalled
    // post-go confirmation trips the 2500ms TOO_SLOW cap above). 2000ms tolerates parallel load drift.
    expect(elapsed).toBeLessThan(2000);
  }, 10000);

  it("triggers independent OS group-B SIGKILL directly from deadline escalation even when appendProgress(worker.started) hangs, launcher is unresponsive, and stop channel is dead", async () => {
    const dataDir = makeTempDir("cimedic-r7-03-hung-store-");
    const vcs: Vcs = {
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
    const runtime = createFsExecutionRuntime(dataDir, vcs);
    const outboxId = "o_01ARZ3NDEKTSV4RRFFQ69G5FB1";
    const taskId = "t_01ARZ3NDEKTSV4RRFFQ69G5FB1";
    const goalId = "g_01ARZ3NDEKTSV4RRFFQ69G5FB1";
    const pgidB = 89100;
    const leaderStart = "1764200000.000901";

    let groupBAlive = true;
    const signalsSent: Array<{ pgid: number; sig: ProcessSignal }> = [];
    const pc: ProcessControl = {
      async scanGroup(pgid) {
        if (pgid === pgidB && groupBAlive) {
          return [{
            pid: pgidB,
            pgid: pgidB,
            startTime: leaderStart,
            cpuSeconds: 0,
            rssMib: 10,
            command: "node mock-worker",
            hasEnvMarker: true,
            envReadable: true,
          }];
        }
        return [];
      },
      async scanByOutbox() { return []; },
      async readGroupStats() { return { memberCount: groupBAlive ? 1 : 0, totalCpuSeconds: 0, totalRssMib: 10 }; },
      async isGroupEmpty(pgid) {
        return pgid === pgidB ? !groupBAlive : true;
      },
      async signalGroup(pgid, sig) {
        signalsSent.push({ pgid, sig });
        if (pgid === pgidB && sig === "SIGKILL") {
          groupBAlive = false;
        }
      },
    };

    const sandbox: Sandbox = {
      async prepare(spec) {
        const wsBase = path.join(dataDir, "workspaces", spec.taskId);
        const treeDir = path.join(wsBase, "tree");
        const metaDir = path.join(wsBase, ".cimedic", spec.outboxId);
        const tempDir = path.join(wsBase, "tmp");
        fs.mkdirSync(treeDir, { recursive: true });
        fs.mkdirSync(metaDir, { recursive: true });
        fs.mkdirSync(tempDir, { recursive: true });
        // Write canonical worker.pid so confirmPriorGone can verify and SIGKILL pgidB independently!
        fs.writeFileSync(
          path.join(metaDir, "worker.pid"),
          JSON.stringify({ pgid_B: pgidB, leader_pid: pgidB, leader_start: leaderStart, outbox_id: spec.outboxId }),
          "utf8",
        );
        return {
          workspace: { treeDir, metaDir, tempDir, writeConfinement: "none" },
          async dispose() {},
        };
      },
    };

    // Unresponsive launcher + dead stop channel (stop returns false, wait() NEVER resolves!)
    const runner: WorkerRunner = {
      async start() {
        return {
          handle: {
            pgid: pgidB,
            launcherPid: 89099,
            leaderStart,
            async release() {},
            async stop() { return false; }, // dead stop channel!
            async shortenGrace() { return false; },
            wait: () => new Promise(() => {}), // launcher completely unresponsive!
          },
          async dispose() {},
        };
      },
    };

    const executor = createStartWorkerExecutor({
      sandbox,
      vcs,
      runner,
      processControl: pc,
      runtime,
      verifyTrust: async () => ({ ok: true }),
      wakePollMs: 25,
    });

    const abortListeners: Array<() => void> = [];
    let aborted = false;
    let startedAppendEntered!: () => void;
    const startedAppendPromise = new Promise<void>((r) => { startedAppendEntered = r; });

    const goal: GoalSnapshot = {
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
    const cmd: ClaimedCommand = {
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
      claim_token: "tok_hung",
      claimed_at: "2026-11-28T00:00:00.000Z",
      enqueued_event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FB0",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };

    const ctx: ExecContext = {
      holder: "disp",
      host_id: "host-a",
      signal: {
        get aborted() { return aborted; },
        addEventListener(_e, fn) { abortListeners.push(fn); },
        removeEventListener(_e, fn) {
          const i = abortListeners.indexOf(fn);
          if (i >= 0) abortListeners.splice(i, 1);
        },
      },
      async assertLive() {
        return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
      },
      async beginSpawn() { return { ok: true }; },
      async appendProgress(drafts) {
        if (drafts.some((d) => d.type === "worker.started")) {
          startedAppendEntered();
          // Hang store write FOREVER!
          await new Promise<void>(() => {});
        }
      },
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.parse("2026-11-28T00:00:05.000Z"); },
      async getGoalSnapshot() { return goal; },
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

    const execPromise = executor.execute(cmd, ctx);
    await startedAppendPromise;

    // Trigger hard-deadline abort while appendProgress(worker.started) is hung forever!
    const t0 = Date.now();
    aborted = true;
    for (const fn of [...abortListeners]) fn();

    const result = await Promise.race([
      execPromise,
      new Promise<"HUNG">((r) => setTimeout(() => r("HUNG"), 1500)),
    ]);
    const elapsed = Date.now() - t0;

    expect(result).not.toBe("HUNG");
    expect(groupBAlive).toBe(false);
    expect(signalsSent.some((s) => s.pgid === pgidB && s.sig === "SIGKILL")).toBe(true);
    expect(elapsed).toBeLessThan(1500);
    if (result !== "HUNG") {
      expect(result.kind).not.toBe("dead");
    }
  }, 10000);
});
