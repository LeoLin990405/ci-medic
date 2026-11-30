// R2-1 (Auditor1 #1 / Auditor2 C1, C7):
// - exec-shim.js writes directly to inherited FD 4 (never reopens /dev/fd/4 which fails EPERM in Seatbelt sandboxes)
// - H-18 S5 exact 'start' count stays HELD (conservative 'notified' with redacted argv + explicit 'exec_failed', 0 unverified 'start')
// - Shim init failure / execFailed NEVER sends 'started' and NEVER classifies as normal 'exited' / task.evidence
// - preflightSandbox('worktree') probes the real launch path and fails when launcher/shim cannot start
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { readLifecycleFromDir } from "../../../src/execution/adapters/lifecycle/recorder.js";
import { preflightSandbox } from "../../../src/execution/adapters/preflight.js";
import { startLauncher } from "../../../src/execution/adapters/process/launcher-client.js";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import type { ClaimedCommand, ExecContext, GoalSnapshot } from "../../../src/execution/ports/executor-context.js";

const tmpDirs: string[] = [];
function makeTmpWorkspace(): { base: string; dataDir: string; treeDir: string; metaDir: string; tempDir: string } {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "cimedic-r2-1-")));
  tmpDirs.push(base);
  const dataDir = path.join(base, "data");
  const rootDir = path.join(dataDir, "workspaces", "t_r2_1");
  const treeDir = path.join(rootDir, "tree");
  const metaDir = path.join(rootDir, ".cimedic", "o_r2_1");
  const tempDir = path.join(rootDir, "tmp");
  fs.mkdirSync(treeDir, { recursive: true });
  fs.mkdirSync(metaDir, { recursive: true });
  fs.mkdirSync(tempDir, { recursive: true });
  return { base, dataDir, treeDir, metaDir, tempDir };
}

afterEach(() => {
  for (const dir of tmpDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe("R2-1: exec-shim direct FD 4, S5 held start boundary, execFailed classification, and preflight launch probe", () => {
  it("exec-shim.js does NOT reopen /dev/fd/4 by path and runs target preserving PID/PGID while keeping S5 exact 'start' held", async () => {
    const shimSrc = fs.readFileSync(path.resolve("src/execution/exec-shim.js"), "utf8");
    expect(shimSrc).not.toContain("/dev/fd/4");

    const ws = makeTmpWorkspace();
    const outChunks: Buffer[] = [];
    const session = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_r2_1_ok",
      taskId: "t_r2_1",
      outboxId: "o_r2_1_ok",
      role: "worker",
      command: process.execPath,
      args: ["-e", "process.stdout.write(String(process.pid))"],
      onOutput: (c) => {
        if (c.stream === "stdout") outChunks.push(Buffer.from(c.chunk));
      },
    });
    const started = await session.release();
    const exit = await session.wait();
    expect(exit.exitCode).toBe(0);
    expect(Number(Buffer.concat(outChunks).toString("utf8").trim())).toBe(started.pgid);

    // Stage-3 S5: confirmed 'start' emitted strictly after post-go execve succeeds (0 starts on exec_failed)
    const rows = readLifecycleFromDir(ws.dataDir, "g_r2_1_ok", { task_id: "t_r2_1" });
    expect(rows.map((r) => `${r.kind}:${r.source}`)).toEqual([
      "notified:supervisor",
      "start:undefined",
      "exit:process",
      "exit:supervisor",
    ]);
    expect(rows.filter((r) => r.kind === "start")).toHaveLength(1);
  });

  it("nonexistent executable does NOT return started from release(), records exec_failed, and emits ZERO start rows", async () => {
    const ws = makeTmpWorkspace();
    const session = await startLauncher({
      dataDir: ws.dataDir,
      metaDir: ws.metaDir,
      treeDir: ws.treeDir,
      tempDir: ws.tempDir,
      goalId: "g_r2_1_enoent",
      taskId: "t_r2_1",
      outboxId: "o_r2_1_enoent",
      role: "worker",
      command: "/nonexistent/cimedic-r2-missing-bin",
      args: ["--version"],
    });

    // release() MUST reject rather than returning 'started' when exec fails immediately!
    await expect(session.release()).rejects.toThrow(/exec|start|failed/i);
    const exit = await session.wait();
    expect(exit.execFailed).toBe(true);

    const rows = readLifecycleFromDir(ws.dataDir, "g_r2_1_enoent", { task_id: "t_r2_1" });
    const kinds = rows.map((r) => r.kind);
    expect(kinds).toContain("notified");
    expect(kinds).toContain("exec_failed");
    expect(kinds).not.toContain("start");
  });

  it("start_worker NEVER classifies execFailed as normal 'exited' or produces task.evidence even when stderr output was captured", async () => {
    let snapshotCalled = false;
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
      limits_snapshot: { worker_timeout_ms: 600_000 },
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
          return {
            handle: {
              pgid: 4101,
              launcherPid: 4100,
              leaderStart: "Fri Nov 28 09:00:00 2026",
              async release() {
                req.onOutput?.({ stream: "stderr", chunk: Buffer.from("exec-shim: execve failed\n") });
              },
              async stop() {},
              async shortenGrace() {},
              async wait() {
                // Simulate execFailed with non-zero (or even 0) code + captured stderr output
                return {
                  exitCode: 0,
                  signal: null,
                  groupEmptyConfirmed: true,
                  execFailed: true,
                };
              },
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
        async commitSnapshot() { throw new Error("must not commit on execFailed"); },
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
        hasReleaseAuth() { return true; },
        readWorkerPid() { return null; },
        hasLauncherRecord() { return false; },
        writeReadOnlyMockOutput() { return ""; },
        createTranslator() {
          return {
            push(_s, c) {
              return {
                lines: [{ lineNo: 1, stream: "stderr" as const, text: Buffer.from(c).toString("utf8"), truncated: false, toolSignature: null }],
                limitExceeded: false,
              };
            },
            finish() { return { lines: [], streamBytes: new Uint8Array(0), totalLines: 1, limitExceeded: false }; },
          };
        },
        async evaluateSnapshot() {
          snapshotCalled = true;
          return { scopeOk: true, outOfScope: [], entries: [] };
        },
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
    expect(snapshotCalled).toBe(false);
    expect(res.kind).toBe("complete");
    if (res.kind === "complete") {
      expect(res.drafts.some((d) => d.type === "task.evidence")).toBe(false);
      const exited = res.drafts.find((d) => d.type === "worker.exited");
      expect(exited?.payload["reason"]).toBe("crashed");
    }
  });

  it("preflightSandbox('worktree') exercises the real launch path and fails when launcher/shim cannot start", () => {
    const ws = makeTmpWorkspace();
    const brokenLauncher = path.join(ws.base, "broken-launcher.mjs");
    fs.writeFileSync(brokenLauncher, "process.exit(124);\n", "utf8");

    const bad = preflightSandbox("worktree", {
      dataDir: ws.dataDir,
      launcherScriptPath: brokenLauncher,
    });
    expect(bad.ok).toBe(false);

    const good = preflightSandbox("worktree", {
      dataDir: ws.dataDir,
      requireSeatbelt: false,
    } as Parameters<typeof preflightSandbox>[1]);
    expect(good.ok).toBe(true);
  });
});
