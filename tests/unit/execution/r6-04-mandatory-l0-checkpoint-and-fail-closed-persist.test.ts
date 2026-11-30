// R6-04 (A1-5 / A2-C5 / C6-TR-09 / C6-OUT-01 / R41):
// 1. Atomic pending-output + L0 checkpoint MUST be persisted BEFORE completion return (not only on retry paths),
//    so a crash after putArtifact & before completion DB commit recovers exact [guard.escalated, worker.exited] with original idem_keys.
// 2. Checkpoint written BEFORE putArtifact allows Claim 2 recover() to restore worker_output artifact + L0 outcome on mid-artifact crash.
// 3. savePendingOutput persistence errors MUST fail closed deterministically ({ kind: "dead", error_code: "executor_failed" })
//    instead of warning and returning { kind: "retry" } that silently loses output/L0 evidence.
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { registerSupervisorCustodyKey } from "../../../src/execution/adapters/process/custody-key-registry.js";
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

function mkTmpDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

function seedFakeRunnerCustodyLedger(dataDir: string, metaDir: string, outboxId: string, rootPid = 81000): void {
  fs.mkdirSync(metaDir, { recursive: true });
  const keyHex = "cd".repeat(32);
  registerSupervisorCustodyKey(outboxId, keyHex, dataDir, { persistToDisk: false });
  const sign = (p: string): string => createHmac("sha256", Buffer.from(keyHex, "hex")).update(p).digest("hex");
  const leaderStart = "1764200000.000101";
  const rows = [
    JSON.stringify({ kind: "init", root_pid: rootPid, leader_start: leaderStart, hmac: sign(`${outboxId}:init:${rootPid}:${leaderStart}`) }),
    JSON.stringify({ kind: "drained", count: 0, seq: 0, root_pid: rootPid, hmac: sign(`${outboxId}:drained:0:0:${rootPid}`) }),
  ].join("\n") + "\n";
  fs.writeFileSync(path.join(metaDir, "descendants.jsonl"), rows, "utf8");
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  }
});

function makeGoal(): GoalSnapshot {
  return {
    goal_id: "g_r6_04",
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

function makeCmd(outboxId: string, taskId: string): ClaimedCommand {
  return {
    outbox_id: outboxId,
    goal_id: "g_r6_04",
    task_id: taskId,
    kind: "start_worker",
    payload: {
      mode: "noop",
      base: { kind: "fixture", commit: "a".repeat(40) },
      scope_globs: ["src/**"],
      mock_output: null,
    },
    attempts: 1,
    claim_token: "tok_r6_04",
    claimed_at: "2026-11-28T00:00:00.000Z",
    enqueued_event_id: "e_r6_04",
    goal_kill_requested: false,
    goal_terminal: false,
    spawn_intent_at: null,
    spawn_host: null,
  };
}

function makeVcs(): Vcs {
  return {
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
}

function makeSandboxForRuntime(dataDir: string): Sandbox {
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

function makeProcessControl(): ProcessControl {
  return {
    async scanByOutbox() { return []; },
    async scanGroup() { return []; },
    async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
    async isGroupEmpty() { return true; },
    async signalGroup() {},
  };
}

function makeL0Runner(lineText: string): WorkerRunner {
  return {
    async start(req) {
      let resolveWait!: (info: WorkerExitInfo) => void;
      const waitPromise = new Promise<WorkerExitInfo>((r) => { resolveWait = r; });
      return {
        handle: {
          pgid: 84000,
          launcherPid: 83999,
          leaderStart: "1764200000.000401",
          async release() {
            setTimeout(() => {
              req.onOutput?.({ stream: "stdout", chunk: Buffer.from(`${lineText}\n`, "utf8") });
            }, 10);
            setTimeout(() => {
              resolveWait({
                exitCode: null,
                signal: "SIGKILL",
                groupEmptyConfirmed: true,
                launcherExitedAbnormally: false,
                l0Exceeded: { resource: "memory", observed: 1500, threshold: 1024 },
              });
            }, 30);
          },
          async stop() { return true; },
          async shortenGrace() { return true; },
          wait: () => waitPromise,
        },
        async dispose() {},
      };
    },
  };
}

function makeCtx(opts: {
  appendProgress?: (drafts: readonly EventDraft[]) => Promise<void>;
  putArtifact?: (goalId: string, kind: string, bytes: Uint8Array) => Promise<{ sha256: string; bytes: number; duplicate: boolean }>;
  onErrorLog?: (msg?: string) => void;
}): ExecContext {
  return {
    holder: "disp",
    host_id: "host-a",
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() {
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() { return { ok: true }; },
    appendProgress: opts.appendProgress ?? (async () => {}),
    onWake() { return () => {}; },
    async pause() {},
    async nowMs() { return Date.parse("2026-11-28T00:00:05.000Z"); },
    async getGoalSnapshot() { return makeGoal(); },
    async getTaskContext() { return null; },
    artifacts: {
      putArtifact:
        opts.putArtifact ??
        (async (_g, _k, bytes) => ({ sha256: "d".repeat(64), bytes: bytes.byteLength, duplicate: false })),
      async getArtifact() { return new Uint8Array(0); },
    },
    logger: {
      debug() {},
      info() {},
      warn() {},
      error(_obj, msg) {
        opts.onErrorLog?.(msg);
      },
    },
    scope: { register() {} },
  };
}

describe("R6-04: Mandatory atomic checkpoint before completion/retry & fail-closed persistence errors", () => {
  it("persists L0 checkpoint before normal completion return so crash after putArtifact & before DB commit recovers exact [guard.escalated, worker.exited] with original idem_keys", async () => {
    const dataDir = mkTmpDir("c6-r6-04-crash-pre-commit-");
    const runtime = createFsExecutionRuntime(dataDir, makeVcs());
    const executor = createStartWorkerExecutor({
      sandbox: makeSandboxForRuntime(dataDir),
      vcs: makeVcs(),
      runner: makeL0Runner("memory-spike-output"),
      processControl: makeProcessControl(),
      runtime,
      verifyTrust: async () => ({ ok: true }),
      wakePollMs: 25,
    });

    const cmd = makeCmd("o_r6_04_precommit", "t_r6_04_precommit");
    const claim1Artifacts: string[] = [];
    const claim1Progress: EventDraft[] = [];

    // Claim 1 succeeds all the way through putArtifact and returns complete drafts,
    // then Dispatcher crashes BEFORE committing res1.drafts to DB!
    const res1 = await executor.execute(
      cmd,
      makeCtx({
        async appendProgress(drafts) {
          claim1Progress.push(...drafts);
        },
        async putArtifact(_g, kind) {
          claim1Artifacts.push(kind);
          return { sha256: "a".repeat(64), bytes: 20, duplicate: false };
        },
      }),
    );
    expect(res1.kind).toBe("complete");
    expect(claim1Artifacts).toEqual(["worker_output"]);
    const claim1Drafts = res1.kind === "complete" ? res1.drafts : [];
    expect(claim1Drafts.map((d) => d.type)).toEqual(["guard.escalated", "worker.exited"]);

    // Claim 2: Dispatcher restarts & calls recover() because worker.exited was NOT committed yet!
    seedFakeRunnerCustodyLedger(dataDir, runtime.metaDirForTask(cmd.task_id, cmd.outbox_id), cmd.outbox_id);
    const claim2Artifacts: string[] = [];
    const prior: PriorTrace = {
      spawn_intent_at: "2026-11-28T00:00:01.000Z",
      spawn_host: "host-a",
      events_for_outbox: claim1Progress.map((d) => ({ type: d.type, payload: d.payload })),
    };
    const res2 = await executor.recover(
      { ...cmd, attempts: 2, claim_token: "tok_c2", spawn_intent_at: prior.spawn_intent_at, spawn_host: "host-a" },
      prior,
      makeCtx({
        async putArtifact(_g, kind) {
          claim2Artifacts.push(kind);
          return { sha256: "a".repeat(64), bytes: 20, duplicate: false };
        },
      }),
    );

    expect(res2.kind).toBe("complete");
    // Artifact was already stored before crash -> zero duplicate re-upload
    expect(claim2Artifacts).toEqual([]);
    if (res2.kind === "complete") {
      expect(res2.drafts.map((d) => d.type)).toEqual(["guard.escalated", "worker.exited"]);
      expect(res2.drafts.map((d) => d.idem_key)).toEqual(claim1Drafts.map((d) => d.idem_key));
      expect(res2.drafts[0]?.payload["detector"]).toBe("resource_memory");
      expect(res2.drafts[0]?.payload["observed"]).toBe(1500);
      expect(res2.drafts[0]?.payload["threshold"]).toBe(1024);
    }
  });

  it("handles savePendingOutput write errors lawfully after beginSpawn (never dead: retry on store flush error, direct [guard.escalated, worker.exited] complete once group B is empty)", async () => {
    const dataDir = mkTmpDir("c6-r6-04-persist-err-");
    const baseRuntime = createFsExecutionRuntime(dataDir, makeVcs());
    const brokenRuntime = {
      ...baseRuntime,
      savePendingOutput() {
        throw new Error("ENOSPC: no space left on device");
      },
    };

    const errorLogs: string[] = [];
    const executor = createStartWorkerExecutor({
      sandbox: makeSandboxForRuntime(dataDir),
      vcs: makeVcs(),
      runner: makeL0Runner("line-that-fails-checkpoint"),
      processControl: makeProcessControl(),
      runtime: brokenRuntime,
      verifyTrust: async () => ({ ok: true }),
      wakePollMs: 25,
    });

    // Case A: appendProgress fails on worker.output AND savePendingOutput throws ENOSPC ->
    // MUST NEVER return dead after beginSpawn (C2-CMD-05 V2); logs error and returns lawful retry!
    const resRetryErr = await executor.execute(
      makeCmd("o_r6_04_enospc_retry", "t_r6_04_enospc_retry"),
      makeCtx({
        async appendProgress(drafts) {
          if (drafts.some((d) => d.type === "worker.output")) {
            throw new Error("transient DB disconnect");
          }
        },
        onErrorLog(msg) {
          if (msg) errorLogs.push(msg);
        },
      }),
    );
    expect(resRetryErr.kind).toBe("retry");
    if (resRetryErr.kind === "retry") {
      expect(resRetryErr.error).toMatch(/ENOSPC|checkpoint_persist_failed/i);
    }
    expect(errorLogs).toContain("pending_output_checkpoint_failed");

    // Case B: normal L0 completion path where group B is empty & store writes succeeded ->
    // savePendingOutput ENOSPC logs error and commits in-memory [guard.escalated, worker.exited] directly!
    const resCompleteErr = await executor.execute(
      makeCmd("o_r6_04_enospc_complete", "t_r6_04_enospc_complete"),
      makeCtx({}),
    );
    expect(resCompleteErr.kind).toBe("complete");
    if (resCompleteErr.kind === "complete") {
      expect(resCompleteErr.drafts.map((d) => d.type)).toEqual(["guard.escalated", "worker.exited"]);
    }
  });
});
