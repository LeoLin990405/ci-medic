// R11-04 (Auditor 2 #3 / C6-OUT-01, C6-TR-10, R41, R52):
// 1. reservePendingOutput MUST propagate failures (NEVER swallow ENOSPC/EACCES), and start_worker.execute()
//    MUST abort BEFORE beginSpawn (zero spawns, zero releases) if reservation fails.
// 2. savePendingOutput MUST NOT ignore pending-dirty.json write-intent failures.
// 3. Before writeReleaseAuth/release(), start_worker verifies reserved checkpoint slots are intact on disk.
// 4. After restart, a brand-new executor calling recover() on a released run (release_authorized present)
//    whose reserved checkpoint slots are missing MUST return { kind: "retry" } instead of fabricating
//    ordinary worker.exited{crashed} and silently dropping output / L0 evidence!
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registerSupervisorCustodyKey } from "../../../src/execution/adapters/process/custody-key-registry.js";
import {
  createFsExecutionRuntime,
  createStartWorkerExecutor,
  type ClaimedCommand,
  type ExecContext,
  type GoalSnapshot,
  type PriorTrace,
  type ProcessControl,
  type Sandbox,
  type StartWorkerPayload,
  type Vcs,
  type WorkerRunner,
} from "../../../src/execution/index.js";

const tmpDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

function seedFakeRunnerCustodyLedger(dataDir: string, metaDir: string, outboxId: string, rootPid = 85000): void {
  fs.mkdirSync(metaDir, { recursive: true });
  const keyHex = "cd".repeat(32);
  registerSupervisorCustodyKey(outboxId, keyHex, dataDir, { persistToDisk: false });
  const sign = (p: string): string => createHmac("sha256", Buffer.from(keyHex, "hex")).update(p).digest("hex");
  const leaderStart = "1764200000.000850";
  const rows = [
    JSON.stringify({ kind: "init", root_pid: rootPid, leader_start: leaderStart, hmac: sign(`${outboxId}:init:${rootPid}:${leaderStart}`) }),
    JSON.stringify({ kind: "drained", count: 0, seq: 0, root_pid: rootPid, hmac: sign(`${outboxId}:drained:0:0:${rootPid}`) }),
  ].join("\n") + "\n";
  fs.writeFileSync(path.join(metaDir, "descendants.jsonl"), rows, "utf8");
}

afterEach(() => {
  vi.restoreAllMocks();
  for (const dir of tmpDirs.splice(0)) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup races
    }
  }
});

const dummyVcs: Vcs = {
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

const emptyPc: ProcessControl = {
  async scanByOutbox() { return []; },
  async scanGroup() { return []; },
  async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
  async isGroupEmpty() { return true; },
  async signalGroup() {},
};

function makeSandbox(dataDir: string): Sandbox {
  return {
    async prepare(spec) {
      const rootDir = path.join(dataDir, "workspaces", spec.taskId);
      const treeDir = path.join(rootDir, "tree");
      const metaDir = path.join(rootDir, ".cimedic", spec.outboxId);
      const tempDir = path.join(rootDir, "tmp");
      fs.mkdirSync(treeDir, { recursive: true });
      fs.mkdirSync(metaDir, { recursive: true });
      fs.mkdirSync(tempDir, { recursive: true });
      return {
        workspace: { rootDir, treeDir, metaDir, writeConfinement: "none" },
        async dispose() {},
      };
    },
  };
}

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
    limits_snapshot: { worker_timeout_ms: 30_000, guard_output_bytes_max: 64 * 1024 },
    flags_snapshot: { "worker.real": false, "sandbox.container": false },
    sandbox_kind: "worktree",
    worker_kind: "mock",
  };
}

function makeStartCmd(goalId: string, taskId: string, outboxId: string, attempts = 1): ClaimedCommand<StartWorkerPayload> {
  return {
    outbox_id: outboxId,
    goal_id: goalId,
    task_id: taskId,
    kind: "start_worker",
    attempts,
    claim_token: `tok_${attempts}`,
    claimed_at: "2026-11-28T00:00:00.000Z",
    enqueued_event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    goal_kill_requested: false,
    goal_terminal: false,
    spawn_intent_at: attempts > 1 ? "2026-11-28T00:00:01.000Z" : null,
    spawn_host: attempts > 1 ? "host-a" : null,
    payload: {
      mode: "noop",
      base: { kind: "fixture", commit: "a".repeat(40) },
      scope_globs: ["src/**"],
      mock_output: null,
    },
  };
}

function makeCtx(goalId: string, hooks?: { onBeginSpawn?: () => void; onPause?: (pt: string) => void }): ExecContext {
  return {
    holder: "disp-r11-04",
    host_id: "host-a",
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() {
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() {
      hooks?.onBeginSpawn?.();
      return { ok: true };
    },
    async appendProgress() {},
    onWake() { return () => {}; },
    async pause(pt) { hooks?.onPause?.(pt); },
    async nowMs() { return Date.parse("2026-11-28T00:00:05.000Z"); },
    async getGoalSnapshot() { return makeGoal(goalId); },
    async getTaskContext() { return null; },
    artifacts: {
      async putArtifact(_g, _k, bytes) {
        return { sha256: "e".repeat(64), bytes: bytes.byteLength, duplicate: false };
      },
      async getArtifact() { return new Uint8Array(0); },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
}

describe("R11-04: Fail-closed pre-release checkpoint reservation, write-intent error propagation, and post-release missing-slot recovery", () => {
  it("propagates reservePendingOutput ENOSPC failures and aborts start_worker BEFORE beginSpawn with zero spawns (A2 #3)", async () => {
    const dataDir = makeTempDir("cimedic-r11-04-resfail-");
    const goalId = "g_r11_04_resfail";
    const taskId = "t_r11_04_resfail";
    const outboxId = "o_r11_04_resfail";
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
    const metaDir = runtime.metaDirForTask(taskId, outboxId);
    fs.mkdirSync(metaDir, { recursive: true });

    const origOpen = fs.openSync;
    vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      const p = String(args[0]);
      if (p.includes(".tmp-")) {
        const err = new Error("ENOSPC: no space left during reservation") as Error & { code?: string };
        err.code = "ENOSPC";
        throw err;
      }
      return origOpen(...args);
    });

    // 1. reservePendingOutput itself MUST throw instead of swallowing ENOSPC!
    expect(() => runtime.reservePendingOutput?.(metaDir, { maxOutputBytes: 64 * 1024 })).toThrow(/ENOSPC/);

    // 2. start_worker.execute() MUST abort with retry BEFORE beginSpawn and BEFORE starting runner!
    let beginSpawnCalls = 0;
    let runnerStartCalls = 0;
    const runner: WorkerRunner = {
      async start() {
        runnerStartCalls += 1;
        throw new Error("runner.start MUST NOT be called when reservation fails");
      },
    };
    const exec = createStartWorkerExecutor({
      sandbox: makeSandbox(dataDir),
      vcs: dummyVcs,
      runner,
      processControl: emptyPc,
      runtime,
      verifyTrust: async () => ({ ok: true }),
    });

    const res = await exec.execute(
      makeStartCmd(goalId, taskId, outboxId),
      makeCtx(goalId, { onBeginSpawn: () => { beginSpawnCalls += 1; } }),
    );
    expect(res.kind).toBe("retry");
    if (res.kind === "retry") {
      expect(res.error).toMatch(/reservation|ENOSPC/i);
    }
    expect(beginSpawnCalls).toBe(0);
    expect(runnerStartCalls).toBe(0);
  });

  it("propagates pending-dirty.json write-intent failures and refuses to fabricate worker.exited(crashed) on restart when release_authorized exists without checkpoint slots (A2 #3)", async () => {
    const dataDir = makeTempDir("cimedic-r11-04-postrel-");
    const goalId = "g_r11_04_postrel";
    const taskId = "t_r11_04_postrel";
    const outboxId = "o_r11_04_postrel";
    const runtime1 = createFsExecutionRuntime(dataDir, dummyVcs);
    const metaDir = runtime1.metaDirForTask(taskId, outboxId);
    fs.mkdirSync(metaDir, { recursive: true });

    // Simulate release_authorized present on disk WITHOUT pre-allocated checkpoint slots, followed by
    // ALL checkpoint writes (pending-dirty.json, pending-stream.bin, pending-batches.json, pending-terminal.json) failing under ENOSPC!
    runtime1.writeReleaseAuth(metaDir, "worker", "2026-11-28T00:00:02.000Z");

    const origOpen = fs.openSync;
    vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      const p = String(args[0]);
      if (p.includes("pending-") || p.includes(".tmp-")) {
        const err = new Error("ENOSPC: all pending checkpoint writes failed") as Error & { code?: string };
        err.code = "ENOSPC";
        throw err;
      }
      return origOpen(...args);
    });

    expect(() =>
      runtime1.savePendingOutput?.(metaDir, {
        batches: [],
        streamBytesBase64: Buffer.from("lost-output\n", "utf8").toString("base64"),
        artifactStored: false,
        artifactExpected: true,
        l0Violation: { resource: "memory", observed: 2048, threshold: 1024 },
        exitReason: "crashed",
        exitCode: null,
        signal: "SIGKILL",
        exitDetail: "l0_memory",
      }),
    ).toThrow(/ENOSPC/);

    vi.restoreAllMocks();

    // Brand-new executor after host restart (ZERO in-memory handoff state):
    // release_authorized IS on disk, yet NO reserved/committed checkpoint slots exist -> MUST return retry,
    // NEVER fabricate ordinary worker.exited{crashed}!
    const runtime2 = createFsExecutionRuntime(dataDir, dummyVcs);
    seedFakeRunnerCustodyLedger(dataDir, metaDir, outboxId, 85001);
    const exec2 = createStartWorkerExecutor({
      sandbox: makeSandbox(dataDir),
      vcs: dummyVcs,
      runner: { async start() { throw new Error("unused"); } },
      processControl: emptyPc,
      runtime: runtime2,
      verifyTrust: async () => ({ ok: true }),
    });
    const prior: PriorTrace = {
      spawn_intent_at: "2026-11-28T00:00:01.000Z",
      spawn_host: "host-a",
      events_for_outbox: [{ type: "worker.started", payload: {} }],
    };

    const recRes = await exec2.recover(makeStartCmd(goalId, taskId, outboxId, 2), prior, makeCtx(goalId));
    expect(recRes.kind).toBe("retry");
    if (recRes.kind === "retry") {
      expect(recRes.error).toMatch(/checkpoint|reserved|missing/i);
    }

    // Positive control (C6-TR-03a Row d): when reservation slots ARE present at gen=0 (clean mid-run crash
    // before any exit/L0 checkpoint write), recover() lawfully completes worker.exited{crashed}!
    const outboxClean = "o_r11_04_clean_midrun";
    const metaClean = runtime2.metaDirForTask(taskId, outboxClean);
    fs.mkdirSync(metaClean, { recursive: true });
    runtime2.reservePendingOutput?.(metaClean, { maxOutputBytes: 64 * 1024 });
    runtime2.writeReleaseAuth(metaClean, "worker", "2026-11-28T00:00:02.000Z");
    seedFakeRunnerCustodyLedger(dataDir, metaClean, outboxClean, 85002);

    const cleanRes = await exec2.recover(makeStartCmd(goalId, taskId, outboxClean, 2), prior, makeCtx(goalId));
    expect(cleanRes.kind).toBe("complete");
    if (cleanRes.kind === "complete") {
      expect(cleanRes.drafts.map((d) => d.type)).toEqual(["worker.exited"]);
      expect(cleanRes.drafts[0]?.payload["reason"]).toBe("crashed");
    }
  });

  it("propagates isolated pending-dirty.json write-intent errors and verifies reservation slots immediately before writeReleaseAuth (A2 #3)", async () => {
    const dataDir = makeTempDir("cimedic-r11-04-dirtyerr-");
    const goalId = "g_r11_04_dirtyerr";
    const taskId = "t_r11_04_dirtyerr";
    const outboxId = "o_r11_04_dirtyerr";
    const runtime = createFsExecutionRuntime(dataDir, dummyVcs);
    const metaDir = runtime.metaDirForTask(taskId, outboxId);
    fs.mkdirSync(metaDir, { recursive: true });

    // 1. Even if pending-terminal.json succeeds, an ENOSPC/EIO failure writing pending-dirty.json MUST NOT be ignored!
    const origOpen = fs.openSync;
    const origRename = fs.renameSync;
    vi.spyOn(fs, "openSync").mockImplementation((...args: Parameters<typeof fs.openSync>) => {
      const p = String(args[0]);
      if (p.includes("pending-dirty.json")) {
        const err = new Error("EIO: pending-dirty write failed") as Error & { code?: string };
        err.code = "EIO";
        throw err;
      }
      return origOpen(...args);
    });
    vi.spyOn(fs, "renameSync").mockImplementation((oldP, newP) => {
      if (String(newP).includes("pending-dirty.json")) {
        const err = new Error("EIO: pending-dirty rename failed") as Error & { code?: string };
        err.code = "EIO";
        throw err;
      }
      return origRename(oldP, newP);
    });
    expect(() =>
      runtime.savePendingOutput?.(metaDir, {
        batches: [],
        artifactStored: true,
        exitCode: 0,
        signal: null,
      }),
    ).toThrow(/EIO/);
    vi.restoreAllMocks();

    // 2. If reserved checkpoint slots disappear between beginSpawn and release(), start_worker MUST refuse release!
    const outboxWiped = "o_r11_04_wiped_prerelease";
    let releasedCount = 0;
    const runner: WorkerRunner = {
      async start() {
        return {
          handle: {
            pgid: 94001,
            launcherPid: 94000,
            leaderStart: "1764200000.000941",
            async release() {
              releasedCount += 1;
            },
            async stop() { return true; },
            async shortenGrace() { return true; },
            async wait() { return { exitCode: null, signal: "SIGKILL", groupEmptyConfirmed: true }; },
          },
          async dispose() {},
        };
      },
    };
    const exec = createStartWorkerExecutor({
      sandbox: makeSandbox(dataDir),
      vcs: dummyVcs,
      runner,
      processControl: emptyPc,
      runtime,
      verifyTrust: async () => ({ ok: true }),
    });
    const resWiped = await exec.execute(
      makeStartCmd(goalId, taskId, outboxWiped),
      makeCtx(goalId, {
        onPause(pt) {
          if (pt === "disp.between_recheck_and_release") {
            const mDir = runtime.metaDirForTask(taskId, outboxWiped);
            for (const f of ["pending-dirty.json", "pending-terminal.json", "pending-batches.json", "pending-stream.bin"]) {
              try {
                fs.unlinkSync(path.join(mDir, f));
              } catch {
                // ignore
              }
            }
          }
        },
      }),
    );
    expect(releasedCount).toBe(0);
    expect(resWiped.kind).toBe("retry");
    expect(runtime.hasReleaseAuth(runtime.metaDirForTask(taskId, outboxWiped))).toBe(false);
  });
});
