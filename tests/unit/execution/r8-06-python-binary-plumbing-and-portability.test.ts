// R8-06 (Auditor 1 Imp #1, #3 / Auditor 2 Imp #1, #2):
// 1. Plumbs preflightSandbox() verified python_binary end-to-end through buildDefaultWorkerRunnerConfig,
//    createMockWorkerRunner (normal launch + watchdog + dispose recovery), createProcessControl /
//    createDefaultSystemOps, createExecutionExecutors, and createReviewExecutors (stage run + meta recovery).
// 2. Guards Darwin-only libSystem block in r7-02 behind process.platform === "darwin" and enforces EOF <= 1000 ms.
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildDefaultWorkerRunnerConfig,
  createExecutionExecutors,
  createMockWorkerRunner,
  createProcessControl,
  preflightSandbox,
  type ClaimedCommand,
  type ExecContext,
  type GoalSnapshot,
  type StartWorkerPayload,
} from "../../../src/execution/index.js";
import { createFsReviewMetaPort } from "../../../src/review/index.js";

const tmpDirs: string[] = [];
const pgidsToKill: number[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const pgid of pgidsToKill.splice(0)) {
    try {
      process.kill(-pgid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  for (const dir of tmpDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup races
    }
  }
});

function createRecordingPythonWrapper(dir: string, logPath: string): string {
  const realPython = fs.existsSync("/usr/bin/python3") ? "/usr/bin/python3" : "/usr/local/bin/python3";
  const wrapper = path.join(dir, "custom-python3-wrapper.sh");
  fs.writeFileSync(
    wrapper,
    `#!/bin/sh
echo "PY_CALL $$ $1" >> ${JSON.stringify(logPath)}
exec ${realPython} "$@"
`,
    { mode: 0o755 },
  );
  return wrapper;
}

describe("R8-06: End-to-end python_binary plumbing from preflightSandbox through execution & review", () => {
  it("plumbs preflightSandbox python_binary through buildDefaultWorkerRunnerConfig, createMockWorkerRunner, createProcessControl, createExecutionExecutors, and createFsReviewMetaPort", async () => {
    const root = makeTempDir("cimedic-r8-06-");
    const dataDir = path.join(root, "data");
    const workDir = path.join(root, "workspace");
    const logPath = path.join(root, "python-calls.log");
    fs.mkdirSync(dataDir, { recursive: true });
    fs.mkdirSync(workDir, { recursive: true });

    const customPython = createRecordingPythonWrapper(root, logPath);

    // 1. Preflight verifies and returns customPython
    const pre = preflightSandbox("worktree", { dataDir, pythonBinary: customPython, requireSeatbelt: false } as Parameters<typeof preflightSandbox>[1]);
    expect(pre.ok).toBe(true);
    if (!pre.ok) return;
    expect(pre.python_binary).toBe(customPython);
    const preCalls = fs.existsSync(logPath) ? fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean) : [];
    expect(preCalls.length).toBeGreaterThan(0);

    // 2. buildDefaultWorkerRunnerConfig must carry pythonBinary
    const defaultCfg = buildDefaultWorkerRunnerConfig({
      dataDir,
      useSeatbelt: false,
      pythonBinary: pre.python_binary,
    } as Parameters<typeof buildDefaultWorkerRunnerConfig>[0]) as { pythonBinary?: string };
    expect(defaultCfg.pythonBinary).toBe(customPython);

    // 3. createMockWorkerRunner must pass pythonBinary to launcher (startup + watchdog)
    fs.writeFileSync(logPath, "", "utf8");
    const runner = createMockWorkerRunner({
      dataDir,
      useSeatbelt: false,
      pythonBinary: pre.python_binary,
    } as Parameters<typeof createMockWorkerRunner>[0]);
    const started = await runner.start({
      goalId: "g_r8_06_runner",
      taskId: "t_r8_06_runner",
      outboxId: "o_r8_06_runner",
      workspaceDir: workDir,
      mode: "hang_ignore_term",
    });
    try {
      await started.handle.release();
      pgidsToKill.push(started.handle.pgid);
      await started.handle.stop(120);
      await started.handle.wait();
    } finally {
      await started.dispose();
    }
    const runnerCalls = fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean);
    expect(runnerCalls.length).toBeGreaterThan(0);

    // 4. createProcessControl({ pythonBinary }) must use customPython for Darwin kernel inspection / recovery
    fs.writeFileSync(logPath, "", "utf8");
    const outboxScan = "o_r8_06_scan";
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
      detached: true,
      stdio: "ignore",
      env: { ...process.env, CIMEDIC_OUTBOX_ID: outboxScan },
    });
    const childPgid = child.pid!;
    pgidsToKill.push(childPgid);
    await new Promise((r) => setTimeout(r, 80));

    const pc = (createProcessControl as unknown as (opts?: { pythonBinary?: string }) => ReturnType<typeof createProcessControl>)({
      pythonBinary: pre.python_binary,
    });
    const scanned = await pc.scanGroup(childPgid, outboxScan);
    expect(scanned.some((p) => p.pid === childPgid && p.hasEnvMarker)).toBe(true);
    if (process.platform === "darwin") {
      const pcCalls = fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean);
      expect(pcCalls.length).toBeGreaterThan(0);
    }

    // 5. createFsReviewMetaPort({ dataDir, pythonBinary }) must propagate customPython into recovery stopReviewGroupB
    fs.writeFileSync(logPath, "", "utf8");
    const reviewMetaDir = path.join(dataDir, "reviews", "t_r8_06_rev", ".cimedic", outboxScan);
    fs.mkdirSync(reviewMetaDir, { recursive: true });
    const startToken = scanned.find((p) => p.pid === childPgid)?.startTime ?? "";
    fs.writeFileSync(
      path.join(reviewMetaDir, "review.pid"),
      JSON.stringify({ pgid_B: childPgid, leader_pid: childPgid, leader_start: startToken, outbox_id: outboxScan }),
      "utf8",
    );
    const revMeta = (createFsReviewMetaPort as unknown as (cfg: { dataDir: string; pythonBinary?: string }) => ReturnType<typeof createFsReviewMetaPort>)({
      dataDir,
      pythonBinary: pre.python_binary,
    });
    const stopRes = await revMeta.stopReviewGroupB({
      metaDir: reviewMetaDir,
      outboxId: outboxScan,
      isKill: true,
    });
    expect(stopRes.confirmedGone).toBe(true);
    if (process.platform === "darwin") {
      const metaCalls = fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean);
      expect(metaCalls.length).toBeGreaterThan(0);
    }

    // 6. createExecutionExecutors({ dataDir, pythonBinary, ... }) must wire customPython through start_worker + stop_worker
    fs.writeFileSync(logPath, "", "utf8");
    const bundle = createExecutionExecutors({
      dataDir,
      useSeatbelt: false,
      pythonBinary: pre.python_binary,
      sandbox: {
        async prepare() {
          return {
            workspace: {
              dir: workDir,
              metaDir: path.join(dataDir, "workspaces", "t_r8_06_exec", ".cimedic", "o_r8_06_exec"),
              dispose: async () => {},
            },
            write_confinement: "none",
          };
        },
        async dispose() {},
      },
      vcs: {
        async initIntegrationRepo() {},
        async exportTree() {},
        async computeTreeHash() { return "b".repeat(40); },
        async listTree() { return []; },
        async hashFileNoWrite() { return "b".repeat(40); },
        async commitSnapshot() { return { resultCommit: "a".repeat(40), diffText: "", files: [] }; },
        async diffNames() { return []; },
        async diffText() { return ""; },
        async countObjects() { return 0; },
      },
      verifyTrust: async () => ({ ok: true }),
      resolveMockMode: async () => "noop",
    } as unknown as Parameters<typeof createExecutionExecutors>[0]);

    const goal: GoalSnapshot = {
      goal_id: "g_r8_06_exec",
      target: {
        kind: "local-fixture",
        origin: "fixture",
        fixture: "shop",
        scenario: "s1",
        base_commit: "a".repeat(40),
        allowed_scope: ["src/**"],
        manifest_sha256: "c".repeat(64),
      },
      acceptance: { command_id: "test", argv_sha256: "d".repeat(64) },
      limits_snapshot: { worker_timeout_ms: 10_000, review_timeout_ms: 10_000, guard_output_bytes_max: 4194304 },
      flags_snapshot: { "worker.real": false, "sandbox.container": false },
      sandbox_kind: "worktree",
      worker_kind: "mock",
    };
    const cmd: ClaimedCommand<StartWorkerPayload> = {
      outbox_id: "o_r8_06_exec",
      goal_id: "g_r8_06_exec",
      task_id: "t_r8_06_exec",
      kind: "start_worker",
      payload: {
        task_id: "t_r8_06_exec",
        base: { kind: "fixture", commit: "a".repeat(40) },
        scope_globs: ["src/**"],
        prompt: "noop",
        mock_mode: "noop",
      },
      attempts: 1,
      claim_token: "tok_r8_06",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_r8_06",
      goal_kill_requested: false,
      goal_terminal: false,
    };
    const ctx: ExecContext = {
      holder: "disp-r8-06",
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
      async getTaskContext() {
        return {
          task_id: "t_r8_06_exec",
          role: "worker",
          scope_globs: ["src/**"],
          has_worker_started: false,
          has_worker_exited: false,
          start_command: null,
        };
      },
      artifacts: {
        async putArtifact(_g, _k, bytes) {
          return { sha256: "a".repeat(64), bytes: bytes.byteLength, duplicate: false };
        },
        async getArtifact() { return new Uint8Array(0); },
      },
      logger: { debug() {}, info() {}, warn() {}, error() {} },
      scope: { register() {} },
    };

    const execRes = await bundle.start_worker.execute(cmd, ctx);
    expect(execRes.kind).toBe("complete");
    const execCalls = fs.readFileSync(logPath, "utf8").trim().split("\n").filter(Boolean);
    expect(execCalls.length).toBeGreaterThan(0);
  }, 20000);
});
