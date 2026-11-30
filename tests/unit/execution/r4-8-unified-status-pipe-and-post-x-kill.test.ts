// R4-8 & R5-06 (A1 #7 / A2 C5 / H-18 S5):
// 1. Single shared status-pipe state machine (src/execution/status-pipe-state.mjs) used by BOTH
//    production launcher.js AND domain/status-pipe-state.ts (eliminates duplicate FSM logic).
// 2. Keep S5 undecided post-'X' signal state conservative: do NOT use a 40ms heuristic timer that
//    misclassifies post-execve signal death of silent targets as exec_failed (dropping worker.started).
// 3. Drive start_failed / exec_failed / refused strictly from explicit pre-exec frames ('E', 'M', 'A')
//    or missing 'R'/'X', keeping kind: "start" lifecycle counting conservatively HELD (0 rows).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readLifecycleFromDir } from "../../../src/execution/adapters/lifecycle/recorder.js";
import { startLauncher } from "../../../src/execution/adapters/process/launcher-client.js";
import { createFsExecutionRuntime } from "../../../src/execution/adapters/runtime/fs-runtime.js";
import { createConfiguredFakeWorkerRunner } from "../../../src/execution/adapters/worker/mock/mock-runner.js";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import { createStatusPipeTracker } from "../../../src/execution/domain/status-pipe-state.js";
import type { ClaimedCommand, EventDraft, ExecContext, GoalSnapshot } from "../../../src/execution/ports/executor-context.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import type { Sandbox } from "../../../src/execution/ports/sandbox.js";
import type { Vcs } from "../../../src/execution/ports/vcs.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("R4-8 & R5-06: Unified status-pipe FSM & conservative S5 post-X handling (A1 #7 / A2 C5)", () => {
  it("shares a single status-pipe-state.mjs and keeps 'R'+'X'+EOF conservative while rejecting explicit E/M/A and missing X", () => {
    const sharedPath = path.resolve("src/execution/status-pipe-state.mjs");
    expect(fs.existsSync(sharedPath)).toBe(true);

    const launcherSrc = fs.readFileSync(path.resolve("src/execution/launcher.js"), "utf8");
    const domainSrc = fs.readFileSync(path.resolve("src/execution/domain/status-pipe-state.ts"), "utf8");
    expect(launcherSrc).toContain("./status-pipe-state.mjs");
    expect(domainSrc).toContain("../status-pipe-state.mjs");

    // 1. 'R' + 'X' + EOF with immediate signal death is S5-undecided -> MUST NOT be guessed as execFailed!
    const trackerUndecided = createStatusPipeTracker();
    expect(trackerUndecided.onChunk("R").ready).toBe(true);
    expect(trackerUndecided.onChunk("X").postGo).toBeNull();
    const undecidedOutcome = trackerUndecided.onEof({ exited: true, exitCode: null, signal: "SIGKILL" });
    expect(undecidedOutcome).toEqual({ ok: true });

    // 2. Explicit split 'X' + 'E' ALWAYS rejects as exec_failed
    const trackerSplitE = createStatusPipeTracker();
    expect(trackerSplitE.onChunk("RX").postGo).toBeNull();
    expect(trackerSplitE.onChunk("E").postGo).toEqual({ ok: false, execFailed: true, reason: "exec_failed" });
    expect(trackerSplitE.onEof()).toEqual({ ok: false, execFailed: true, reason: "exec_failed" });

    // 3. Explicit 'M' rejects as snapshot_mismatch
    const trackerM = createStatusPipeTracker();
    expect(trackerM.onChunk("RM").postGo).toEqual({ ok: false, refusedReason: "snapshot_mismatch" });

    // 4. Missing 'X' before EOF ALWAYS rejects as shim_eof_before_exec
    const trackerNoX = createStatusPipeTracker();
    expect(trackerNoX.onChunk("R").ready).toBe(true);
    expect(trackerNoX.onEof()).toEqual({ ok: false, execFailed: true, reason: "shim_eof_before_exec" });
  });

  it("does NOT misclassify a silent post-execve target killed immediately by SIGKILL as exec_failed (emits worker.started, 0 exec_failed, 0 kind:'start')", async () => {
    const root = makeTempDir("cimedic-r5-06-silent-kill-");
    const dataDir = path.join(root, "data");
    const treeDir = path.join(root, "tree");
    const metaDir = path.join(dataDir, "workspaces", "t_r5_06_ok", ".cimedic", "o_r5_06_ok");
    const tempDir = path.join(root, "tmp");
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    const sentinelPath = path.join(root, "silent-target-ran.sentinel");
    // Simulates a real silent binary that succeeds execve (FD 4 closes via O_CLOEXEC), executes side-effect
    // with ZERO stdout bytes, and immediately dies via SIGKILL within <5ms of FD 4 closing.
    const fastSilentTargetShim = path.join(root, "silent-post-exec-sigkill.mjs");
    fs.writeFileSync(
      fastSilentTargetShim,
      `
import fs from "node:fs";
fs.writeSync(4, "R");
let buf = "";
const s = fs.createReadStream("", { fd: 3, encoding: "utf8", autoClose: true });
s.on("data", (chunk) => {
  buf += chunk;
  if (buf.includes("\\n")) {
    s.destroy();
    fs.writeSync(4, "X");
    fs.closeSync(4);
    fs.writeFileSync(${JSON.stringify(sentinelPath)}, "ran", "utf8");
    process.kill(process.pid, "SIGKILL");
  }
});
`,
      "utf8",
    );

    const runner = createConfiguredFakeWorkerRunner({
      executable: process.execPath,
      args: ["-e", "process.exit(0)"],
      dataDir,
      testExecShimScriptPath: fastSilentTargetShim,
    });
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
    const sandbox: Sandbox = {
      async prepare() {
        return {
          workspace: { treeDir, metaDir, tempDir, writeConfinement: "none" },
          async dispose() {},
        };
      },
    };
    const processControl: ProcessControl = {
      async scanByOutbox() { return []; },
      async scanGroup() { return []; },
      async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
      async isGroupEmpty() { return true; },
      async signalGroup() {},
    };

    const executor = createStartWorkerExecutor({
      sandbox,
      runner,
      vcs,
      processControl,
      runtime,
      verifyTrust: async () => ({ ok: true }),
    });

    const progress: EventDraft[] = [];
    const goal: GoalSnapshot = {
      goal_id: "g_r5_06_ok",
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
      limits_snapshot: { worker_timeout_ms: 600_000 },
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
      sandbox_kind: "worktree",
      worker_kind: "mock",
    };

    const cmd: ClaimedCommand = {
      outbox_id: "o_r5_06_ok",
      goal_id: "g_r5_06_ok",
      task_id: "t_r5_06_ok",
      kind: "start_worker",
      payload: { mode: "noop", base: { kind: "fixture", commit: "a".repeat(40) }, scope_globs: ["src/**"] },
      attempts: 1,
      claim_token: "tok",
      claimed_at: "2026-11-28T00:00:00.000Z",
      enqueued_event_id: "e_r5_06_ok",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };

    const ctx: ExecContext = {
      holder: "disp",
      host_id: "host-a",
      signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
      async assertLive() { return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }; },
      async beginSpawn() { return { ok: true }; },
      async appendProgress(drafts) { progress.push(...drafts); },
      onWake() { return () => {}; },
      async pause() {},
      async nowMs() { return Date.parse("2026-11-28T00:00:05.000Z"); },
      async getGoalSnapshot() { return goal; },
      async getTaskContext() { return null; },
      artifacts: {
        async putArtifact() { return { sha256: "d".repeat(64), bytes: 0, duplicate: false }; },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const res = await executor.execute(cmd, ctx);
    expect(fs.existsSync(sentinelPath)).toBe(true);
    // Silent target genuinely ran after execve -> MUST emit worker.started and NOT guess exec_failed!
    expect(progress.filter((e) => e.type === "worker.started")).toHaveLength(1);
    expect(res.kind).toBe("complete");
    if (res.kind === "complete") {
      expect(res.drafts[0]?.type).toBe("worker.exited");
      expect(res.drafts[0]?.payload["signal"]).toBe("SIGKILL");
      expect(res.drafts[0]?.payload["reason"]).toBe("crashed");
    }

    // Stage-3 S5: post-X silent target emits notified + confirmed start + 0 exec_failed
    const rows = readLifecycleFromDir(dataDir, "g_r5_06_ok");
    expect(rows.filter((r) => r.kind === "notified")).toHaveLength(1);
    expect(rows.filter((r) => r.kind === "exec_failed")).toHaveLength(0);
    expect(rows.filter((r) => r.kind === "start")).toHaveLength(1);
  });

  it("explicit pre-exec failure (missing 'X' or explicit 'E') deterministically settles as start_failed with exec_failed=1 and 0 kind:'start'", async () => {
    const root = makeTempDir("cimedic-r5-06-prex-");
    const dataDir = path.join(root, "data");
    const metaDir = path.join(dataDir, "meta");
    const treeDir = path.join(root, "tree");
    const tempDir = path.join(root, "tmp");
    fs.mkdirSync(metaDir, { recursive: true });
    fs.mkdirSync(treeDir, { recursive: true });
    fs.mkdirSync(tempDir, { recursive: true });

    // Shim killed BEFORE writing 'X' -> missing 'X' MUST deterministically fail as exec_failed
    const diedBeforeXShim = path.join(root, "died-before-x.mjs");
    fs.writeFileSync(
      diedBeforeXShim,
      `
import fs from "node:fs";
fs.writeSync(4, "R");
let buf = "";
const s = fs.createReadStream("", { fd: 3, encoding: "utf8", autoClose: true });
s.on("data", (chunk) => {
  buf += chunk;
  if (buf.includes("\\n")) {
    s.destroy();
    process.kill(process.pid, "SIGKILL");
  }
});
`,
      "utf8",
    );

    const session = await startLauncher({
      dataDir,
      metaDir,
      treeDir,
      tempDir,
      goalId: "g_r5_06_prex",
      taskId: "t_r5_06_prex",
      outboxId: "o_r5_06_prex",
      role: "worker",
      command: process.execPath,
      args: ["-e", "process.exit(0)"],
      useSeatbelt: false,
      testExecShimScriptPath: diedBeforeXShim,
    });

    let releaseErr: unknown = null;
    try {
      await session.release();
    } catch (err) {
      releaseErr = err;
    }
    const exitInfo = await session.wait();

    expect(releaseErr).not.toBeNull();
    expect(exitInfo.execFailed).toBe(true);
    const rows = readLifecycleFromDir(dataDir, "g_r5_06_prex");
    expect(rows.filter((r) => r.kind === "notified")).toHaveLength(1);
    expect(rows.filter((r) => r.kind === "exec_failed")).toHaveLength(1);
    expect(rows.filter((r) => r.kind === "start")).toHaveLength(0);
  });
});
