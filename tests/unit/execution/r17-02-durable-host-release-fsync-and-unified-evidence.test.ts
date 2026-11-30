// R17-02 (Auditor 1 C2, Auditor 2 C1 / D-1, C6-TR-03b, C6-TR-08, C6-SBX-02a[j], R44b①, R47):
// 1. atomicSafeWriteFile MUST propagate real parent-directory fsyncSync failures (NEVER silently swallow EIO!).
// 2. launcher-client release() MUST require durable fsync'd updateHostRunState(..., { released: true }) === true
//    STRICTLY BEFORE sending a single `release` byte to launcher stdin. Missing host record, corrupt host record,
//    or injected directory fsync failure MUST abort pre-release with ZERO `release` bytes sent!
// 3. start_worker recovery/cleanup, stop_worker, review recovery, and snapshot admission MUST share ONE unified
//    release-evidence rule so missing/corrupt host state or lifecycle/release_authorized evidence NEVER downgrades
//    a potentially-released run to "never released" / confirmed-empty pass!
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { atomicSafeWriteFile } from "../../../src/execution/adapters/fs/safe-fs.js";
import { startLauncher, type LauncherSession } from "../../../src/execution/adapters/process/launcher-client.js";
import { checkGoalHasNoActiveProcesses } from "../../../src/execution/adapters/trusted-command-held.js";
import {
  appendLifecycleEvent,
  createFsExecutionRuntime,
  createStartWorkerExecutor,
  createStopWorkerExecutor,
  type ClaimedCommand,
  type ExecContext,
  type StartWorkerPayload,
  type StopWorkerPayload,
} from "../../../src/execution/index.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import type { Vcs } from "../../../src/execution/ports/vcs.js";
import { createFsReviewMetaPort } from "../../../src/review/index.js";

const tmpDirs: string[] = [];
const sessionsToClean: LauncherSession[] = [];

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

function makeNoopVcs(): Vcs {
  return {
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
}

function writeRecordingStubLauncher(stubPath: string, cmdLogPath: string): void {
  fs.writeFileSync(
    stubPath,
    `import fs from "node:fs";
let buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  while (true) {
    const nl = buf.indexOf("\\n");
    if (nl === -1) break;
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    fs.appendFileSync(${JSON.stringify(cmdLogPath)}, line + "\\n");
    const msg = JSON.parse(line);
    if (msg.type === "init") {
      process.stdout.write(JSON.stringify({
        type: "ready",
        launcher_pid: process.pid,
        launcher_start: "1764331000.123456",
        pgid_A: process.pid,
      }) + "\\n");
    } else if (msg.type === "release") {
      process.stdout.write(JSON.stringify({
        type: "started",
        pgid: process.pid,
        leader_pid: process.pid,
        leader_start: "1764331000.123456",
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        type: "exited",
        exitCode: 0,
        signal: null,
        groupEmptyConfirmed: true,
      }) + "\\n");
      process.exit(0);
    } else if (msg.type === "abort") {
      process.exit(0);
    }
  }
});
`,
    "utf8",
  );
}

afterEach(async () => {
  vi.restoreAllMocks();
  for (const s of sessionsToClean.splice(0)) {
    try { await s.abort(); } catch { /* ignore */ }
    try { s.killLauncherHard(); } catch { /* ignore */ }
    try { await Promise.race([s.wait(), new Promise<void>((r) => setTimeout(r, 250))]); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

describe("R17-02: Mandatory durable fsync'd host release persistence BEFORE sending release & unified release-evidence check", () => {
  it("propagates real parent-directory fsyncSync EIO failures in atomicSafeWriteFile instead of swallowing them (A1 C2, A2 C1)", () => {
    const root = makeTempDir("cimedic-r17-02-dirfsync-");
    const target = path.join(root, "sub", "record.json");
    const origFsync = fs.fsyncSync.bind(fs);
    const spy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd: number) => {
      let isDir = false;
      try {
        isDir = fs.fstatSync(fd).isDirectory();
      } catch {
        isDir = false;
      }
      if (isDir) {
        const err = new Error("EIO: i/o error, fsync directory") as NodeJS.ErrnoException;
        err.code = "EIO";
        throw err;
      }
      return origFsync(fd);
    });

    try {
      expect(() => atomicSafeWriteFile(root, target, '{"ok":true}\n', 0o600)).toThrow(/EIO/i);
    } finally {
      spy.mockRestore();
    }
  });

  it("sends ZERO `release` bytes to launcher when .host-run-state is missing, corrupt, or directory fsync fails (A1 C2, A2 C1)", async () => {
    const cases = ["missing", "corrupt", "dir_fsync_eio"] as const;
    for (const fault of cases) {
      const root = makeTempDir(`cimedic-r17-02-${fault}-`);
      const dataDir = path.join(root, "data");
      const goalId = `g_r17_02_${fault}`;
      const taskId = `t_r17_02_${fault}`;
      const outboxId = `o_r17_02_${fault}`;
      const metaDir = path.join(dataDir, "workspaces", taskId, ".cimedic", outboxId);
      const treeDir = path.join(dataDir, "workspaces", taskId, "tree");
      const tempDir = path.join(dataDir, "workspaces", taskId, "tmp");
      fs.mkdirSync(metaDir, { recursive: true });
      fs.mkdirSync(treeDir, { recursive: true });
      fs.mkdirSync(tempDir, { recursive: true });

      const stubPath = path.join(root, "stub-launcher.mjs");
      const cmdLogPath = path.join(root, "received-cmds.jsonl");
      writeRecordingStubLauncher(stubPath, cmdLogPath);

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
        args: ["-e", "process.exit(0)"],
        launcherScriptPath: stubPath,
        useSeatbelt: false,
      });
      sessionsToClean.push(session);

      const hostStatePath = path.join(dataDir, ".host-run-state", `${outboxId}.json`);
      expect(fs.existsSync(hostStatePath)).toBe(true);

      let fsyncSpy: ReturnType<typeof vi.spyOn> | null = null;
      if (fault === "missing") {
        fs.rmSync(hostStatePath, { force: true });
      } else if (fault === "corrupt") {
        fs.writeFileSync(hostStatePath, "{corrupt-host-json", "utf8");
      } else if (fault === "dir_fsync_eio") {
        const origFsync = fs.fsyncSync.bind(fs);
        fsyncSpy = vi.spyOn(fs, "fsyncSync").mockImplementation((fd: number) => {
          let isDir = false;
          try {
            isDir = fs.fstatSync(fd).isDirectory();
          } catch {
            isDir = false;
          }
          if (isDir) {
            const err = new Error("EIO: parent dir fsync failed") as NodeJS.ErrnoException;
            err.code = "EIO";
            throw err;
          }
          return origFsync(fd);
        });
      }

      try {
        await expect(session.release()).rejects.toThrow();
      } finally {
        fsyncSpy?.mockRestore();
      }

      await Promise.race([
        session.waitLauncherExit(),
        new Promise<void>((r) => setTimeout(r, 300)),
      ]);

      const rawLines = fs.existsSync(cmdLogPath)
        ? fs.readFileSync(cmdLogPath, "utf8").trim().split("\n").filter(Boolean)
        : [];
      const types = rawLines.map((l) => (JSON.parse(l) as { type: string }).type);
      expect(types, `fault=${fault} must send ZERO release frames`).not.toContain("release");
    }
  }, 15_000);

  it("unified release-evidence check makes start_worker recover/cleanup, stop_worker, review recovery, and snapshot admission ALL fail closed when .host-run-state & .cimedic pid vanish after lifecycle notified (A1 C2)", async () => {
    const root = makeTempDir("cimedic-r17-02-unified-");
    const dataDir = path.join(root, "data");
    const goalId = "g_r17_02_unified";
    const workerTaskId = "t_r17_02_worker";
    const workerOutbox = "o_r17_02_worker";
    const reviewTaskId = "t_r17_02_review";
    const reviewOutbox = "o_r17_02_review";
    const runtime = createFsExecutionRuntime(dataDir, makeNoopVcs());

    // Record lifecycle "notified" for BOTH worker and review outboxes, while BOTH .host-run-state AND .cimedic/<outbox> are MISSING!
    appendLifecycleEvent(dataDir, {
      kind: "notified",
      role: "worker",
      goal_id: goalId,
      task_id: workerTaskId,
      outbox_id: workerOutbox,
      pgid: 55111,
      argv: ["node", "-e", "x"],
      source: "supervisor",
    });
    appendLifecycleEvent(dataDir, {
      kind: "notified",
      role: "review",
      goal_id: goalId,
      task_id: reviewTaskId,
      outbox_id: reviewOutbox,
      pgid: 55222,
      argv: ["node", "-e", "y"],
      source: "supervisor",
    });

    const pc = makeEmptyPc();

    // 1. start_worker.cleanup() AND start_worker.recover() MUST fail closed (NOT confirm gone from empty scan!)
    const startExec = createStartWorkerExecutor({
      vcs: makeNoopVcs(),
      sandbox: { async prepare() { throw new Error("unused"); } },
      workerRunner: { async start() { throw new Error("unused"); } },
      processControl: pc,
      runtime,
    });
    const startCmd: ClaimedCommand<StartWorkerPayload> = {
      outbox_id: workerOutbox,
      goal_id: goalId,
      task_id: workerTaskId,
      kind: "start_worker",
      payload: {
        task_id: workerTaskId,
        base_commit: "a".repeat(40),
        scope_globs: ["src/**"],
        instructions: "unified evidence",
      },
      attempts: 2,
      claim_token: "tok_r17_02_sw",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY82",
      goal_kill_requested: false,
      goal_terminal: false,
      spawn_intent_at: new Date(Date.now() - 1000).toISOString(),
      spawn_host: "host-a",
    };
    const ctx: ExecContext = {
      holder: "disp-r17-02",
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
      async getGoalSnapshot() { throw new Error("unused"); },
      async getTaskContext() {
        return {
          task_id: workerTaskId,
          role: "worker",
          scope_globs: ["src/**"],
          has_worker_started: false,
          has_worker_exited: false,
          start_command: {
            outbox_id: workerOutbox,
            state: "dead",
            error_code: "claims_exhausted",
            spawn_intent_at: new Date(Date.now() - 1000).toISOString(),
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

    const cleanupRes = await startExec.cleanup(startCmd, ctx);
    expect(cleanupRes.confirmed_gone).toBe(false);

    const recoverRes = await startExec.recover(
      startCmd,
      {
        spawn_intent_at: startCmd.spawn_intent_at,
        spawn_host: "host-a",
        events_for_outbox: [],
      },
      ctx,
    );
    expect(recoverRes.kind).toBe("retry");

    // 2. stop_worker MUST also fail closed
    const stopExec = createStopWorkerExecutor({ processControl: pc, runtime });
    const stopCmd: ClaimedCommand<StopWorkerPayload> = {
      outbox_id: "o_r17_02_stop",
      goal_id: goalId,
      task_id: workerTaskId,
      kind: "stop_worker",
      payload: { reason: "kill", grace_ms: 0 },
      attempts: 1,
      claim_token: "tok_r17_02_stop",
      claimed_at: new Date().toISOString(),
      enqueued_event_id: "e_01JABCDEFGHJKMNPQRSTVWXY83",
      goal_kill_requested: true,
      goal_terminal: false,
      spawn_intent_at: null,
      spawn_host: null,
    };
    const stopRes = await stopExec.execute(stopCmd, ctx);
    expect(stopRes.kind).toBe("dead");

    // 3. Review recovery (stopReviewGroupB) MUST also fail closed
    const revMeta = createFsReviewMetaPort({
      dataDir,
      processControl: pc,
      authoritativeTaskStarts: async () => ({ status: "ok" as const, starts: [] }),
    });
    const revStopRes = await revMeta.stopReviewGroupB({
      metaDir: runtime.metaDirForReview!(reviewTaskId, reviewOutbox),
      outboxId: reviewOutbox,
      isKill: true,
      goalId,
      taskId: reviewTaskId,
    });
    expect(revStopRes.confirmedGone).toBe(false);

    // 4. Snapshot admission (checkGoalHasNoActiveProcesses) MUST also fail closed
    const noActive = await checkGoalHasNoActiveProcesses({
      dataDir,
      goalId,
      excludeOutboxId: "o_r17_02_other",
      taskIds: [workerTaskId, reviewTaskId],
      outboxIds: [workerOutbox, reviewOutbox],
      processControl: pc,
    });
    expect(noActive).toBe(false);
  }, 15_000);
});
