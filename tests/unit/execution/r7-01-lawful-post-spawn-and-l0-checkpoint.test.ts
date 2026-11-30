// R7-01 (A1 #4 / A2 C1 / C2-CMD-05 [dead-after-intent] V2 / R41 / C6-TR-09/10b):
// 1. After beginSpawn succeeds, start_worker MUST NEVER return { kind: "dead" }.
//    - On ENOSPC checkpoint failure when group B is confirmed empty & store output/artifact succeeded,
//      commit the in-memory [guard.escalated, worker.exited] Completion directly ("done").
//    - On ENOSPC checkpoint failure when output flush or group confirmation fails, return lawful { kind: "retry" }
//      for bounded retry / C2-C4 claims_exhausted handling (logging pending_output_checkpoint_failed).
// 2. Persist the L0 checkpoint BEFORE awaiting potentially stalled appendProgress(worker.output) flush so
//    a crash during a stalled output flush recovers exact [guard.escalated, worker.exited].
// 3. Distinguish ENOENT ("missing") from corrupt JSON / EACCES ("corrupt"/"unreadable") in fs-runtime
//    and recover(), refusing to fabricate a generic worker.exited{crashed} on corrupt/unreadable checkpoints.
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
  Completion,
  EventDraft,
  ExecContext,
  GoalSnapshot,
  PriorTrace,
} from "../../../src/execution/ports/executor-context.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import type { Sandbox } from "../../../src/execution/ports/sandbox.js";
import type { Vcs } from "../../../src/execution/ports/vcs.js";
import type { WorkerExitInfo, WorkerRunner } from "../../../src/execution/ports/worker-runner.js";
import { validateEvent } from "../../../src/shared-kernel/index.js";

const tmpDirs: string[] = [];
const chmodRestore: Array<{ readonly target: string; readonly mode: number }> = [];

function mkTmpDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const item of chmodRestore.splice(0).reverse()) {
    try { fs.chmodSync(item.target, item.mode); } catch { /* ignore */ }
  }
  for (const dir of tmpDirs.splice(0)) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

const GOAL_ID = "g_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const TASK_ID = "t_01ARZ3NDEKTSV4RRFFQ69G5FAV";
const ENQ_EVENT_ID = "e_01ARZ3NDEKTSV4RRFFQ69G5FA0";

function makeGoal(): GoalSnapshot {
  return {
    goal_id: GOAL_ID,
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

function makeCmd(outboxId: string, attempts = 1): ClaimedCommand {
  return {
    outbox_id: outboxId,
    goal_id: GOAL_ID,
    task_id: TASK_ID,
    kind: "start_worker",
    payload: {
      mode: "noop",
      base: { kind: "fixture", commit: "a".repeat(40) },
      scope_globs: ["src/**"],
      mock_output: null,
    },
    attempts,
    claim_token: `tok_${attempts}`,
    claimed_at: "2026-11-28T00:00:00.000Z",
    enqueued_event_id: ENQ_EVENT_ID,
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
          pgid: 87000,
          launcherPid: 86999,
          leaderStart: "1764200000.000701",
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

/**
 * C2/C4-conforming dispatcher contract harness:
 * - Enforces C2-CMD-05 [dead-after-intent] (V2): rejects `{ kind: "dead" }` after `beginSpawn`.
 * - Validates every committed EventDraft against formal C1 `validateEvent`.
 */
function createC2DispatcherHarness(opts: {
  appendProgress?: (drafts: readonly EventDraft[]) => Promise<void>;
  onErrorLog?: (msg?: string) => void;
}) {
  let spawnIntentRecorded = false;
  const committedEvents: EventDraft[] = [];
  let seq = 1;
  const zeroHex64 = "0".repeat(64);

  const ctx: ExecContext = {
    holder: "disp",
    host_id: "host-a",
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() {
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() {
      spawnIntentRecorded = true;
      return { ok: true };
    },
    appendProgress: opts.appendProgress ?? (async (drafts) => {
      committedEvents.push(...drafts);
    }),
    onWake() { return () => {}; },
    async pause() {},
    async nowMs() { return Date.parse("2026-11-28T00:00:05.000Z"); },
    async getGoalSnapshot() { return makeGoal(); },
    async getTaskContext() { return null; },
    artifacts: {
      async putArtifact(_g, _k, bytes) {
        return { sha256: "d".repeat(64), bytes: bytes.byteLength, duplicate: false };
      },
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

  function settleCompletion(completion: Completion, hadPriorIntent = false): {
    readonly state: "done" | "retry" | "abandoned";
    readonly committedDrafts: readonly EventDraft[];
  } {
    const hasIntent = spawnIntentRecorded || hadPriorIntent;
    if (completion.kind === "dead") {
      if (hasIntent) {
        throw new Error("dead_after_spawn_intent: C2-CMD-05 V2 violation");
      }
      throw new Error(`unexpected dead completion: ${completion.error_code}`);
    }
    if (completion.kind === "retry") {
      return { state: "retry", committedDrafts: [] };
    }
    if (completion.kind === "abandoned") {
      return { state: "abandoned", committedDrafts: [] };
    }
    for (const draft of completion.drafts) {
      const check = validateEvent({
        tenant_id: "default",
        goal_id: GOAL_ID,
        goal_seq: seq++,
        id: `e_01ARZ3NDEKTSV4RRFFQ69G5F${String(seq).padStart(2, "0")}`,
        ts: "2026-11-28T08:00:00.000Z",
        type: draft.type,
        v: draft.v,
        actor: draft.actor,
        task_id: draft.task_id,
        causation_id: draft.causation_id,
        idem_key: draft.idem_key,
        payload_sha256: zeroHex64,
        prev_hash: zeroHex64,
        hash: zeroHex64,
        payload: draft.payload,
      });
      if (!check.ok) {
        throw new Error(`C1 validateEvent failed for ${draft.type}: ${JSON.stringify(check.errors)}`);
      }
    }
    committedEvents.push(...completion.drafts);
    return { state: "done", committedDrafts: completion.drafts };
  }

  return { ctx, settleCompletion, committedEvents };
}

describe("R7-01: Lawful post-beginSpawn completion, pre-output L0 checkpoint, and missing-vs-corrupt distinction", () => {
  it("never returns dead after beginSpawn on ENOSPC checkpoint write failure: commits in-memory [guard.escalated, worker.exited] directly when group B is confirmed empty, and returns lawful retry when store output flush fails", async () => {
    const dataDir = mkTmpDir("c6-r7-01-enospc-");
    const baseRuntime = createFsExecutionRuntime(dataDir, makeVcs());
    const enospcRuntime = {
      ...baseRuntime,
      savePendingOutput() {
        throw new Error("ENOSPC: no space left on device");
      },
    };

    const errorLogs: string[] = [];
    const executor = createStartWorkerExecutor({
      sandbox: makeSandboxForRuntime(dataDir),
      vcs: makeVcs(),
      runner: makeL0Runner("memory-spike-enospc"),
      processControl: makeProcessControl(),
      runtime: enospcRuntime,
      verifyTrust: async () => ({ ok: true }),
      wakePollMs: 25,
    });

    // Case A: Group B confirmed empty & output/artifact store commits succeed, ONLY local checkpoint hits ENOSPC
    // -> MUST NOT return dead; MUST commit exact in-memory [guard.escalated, worker.exited] directly ("done")!
    const harnessA = createC2DispatcherHarness({
      onErrorLog(msg) { if (msg) errorLogs.push(msg); },
    });
    const resA = await executor.execute(makeCmd("o_01ARZ3NDEKTSV4RRFFQ69G5FA1"), harnessA.ctx);
    const settledA = harnessA.settleCompletion(resA);
    expect(settledA.state).toBe("done");
    expect(settledA.committedDrafts.map((d) => d.type)).toEqual(["guard.escalated", "worker.exited"]);
    expect(settledA.committedDrafts[0]?.payload["detector"]).toBe("resource_memory");
    expect(errorLogs).toContain("pending_output_checkpoint_failed");

    // Case B: Store appendProgress(worker.output) fails AND local checkpoint hits ENOSPC
    // -> MUST NOT return dead (C2-CMD-05); MUST return lawful retry for bounded retry / C2-C4 claims_exhausted!
    const harnessB = createC2DispatcherHarness({
      async appendProgress(drafts) {
        if (drafts.some((d) => d.type === "worker.output")) {
          throw new Error("transient store outage");
        }
      },
      onErrorLog(msg) { if (msg) errorLogs.push(msg); },
    });
    const resB = await executor.execute(makeCmd("o_01ARZ3NDEKTSV4RRFFQ69G5FA2"), harnessB.ctx);
    const settledB = harnessB.settleCompletion(resB);
    expect(settledB.state).toBe("retry");
  });

  it("writes L0 checkpoint BEFORE awaiting stalled appendProgress(worker.output) flush so crash during stalled flush recovers exact [guard.escalated, worker.exited]", async () => {
    const dataDir = mkTmpDir("c6-r7-01-pre-flush-");
    const runtime = createFsExecutionRuntime(dataDir, makeVcs());
    const outboxId = "o_01ARZ3NDEKTSV4RRFFQ69G5FA3";
    const metaDir = runtime.metaDirForTask(TASK_ID, outboxId);

    let checkpointPresentDuringPostExitFlush = false;
    let l0InCheckpointDuringFlush: string | undefined;

    const executor = createStartWorkerExecutor({
      sandbox: makeSandboxForRuntime(dataDir),
      vcs: makeVcs(),
      runner: makeL0Runner("line-before-stalled-flush"),
      processControl: makeProcessControl(),
      runtime,
      verifyTrust: async () => ({ ok: true }),
      wakePollMs: 25,
    });

    const harness = createC2DispatcherHarness({
      async appendProgress(drafts) {
        if (drafts.some((d) => d.type === "worker.output")) {
          // Stall output flush for 200ms and inspect disk checkpoint while the flush is in flight after exit
          await new Promise<void>((r) => setTimeout(r, 200));
          const rec = runtime.readPendingOutput?.(metaDir) ?? null;
          if (rec?.l0Violation) {
            checkpointPresentDuringPostExitFlush = true;
            l0InCheckpointDuringFlush = rec.l0Violation.resource;
          }
          throw new Error("simulated stall/disconnect during flush");
        }
      },
    });

    const res1 = await executor.execute(makeCmd(outboxId, 1), harness.ctx);
    const settled1 = harness.settleCompletion(res1);
    expect(settled1.state).toBe("retry");
    expect(checkpointPresentDuringPostExitFlush).toBe(true);
    expect(l0InCheckpointDuringFlush).toBe("memory");

    // Claim 2 takeover recovers exact [guard.escalated, worker.exited]
    {
      const keyHex = "cd".repeat(32);
      registerSupervisorCustodyKey(outboxId, keyHex, dataDir, { persistToDisk: false });
      const sign = (p: string): string => createHmac("sha256", Buffer.from(keyHex, "hex")).update(p).digest("hex");
      const rows = [
        JSON.stringify({ kind: "init", root_pid: 81000, leader_start: "1764200000.000101", hmac: sign(`${outboxId}:init:81000:1764200000.000101`) }),
        JSON.stringify({ kind: "drained", count: 0, seq: 0, root_pid: 81000, hmac: sign(`${outboxId}:drained:0:0:81000`) }),
      ].join("\n") + "\n";
      fs.writeFileSync(path.join(metaDir, "descendants.jsonl"), rows, "utf8");
    }
    const harness2 = createC2DispatcherHarness({});
    const prior: PriorTrace = {
      spawn_intent_at: "2026-11-28T00:00:01.000Z",
      spawn_host: "host-a",
      events_for_outbox: [{ type: "worker.started", payload: {} }],
    };
    const res2 = await executor.recover(
      { ...makeCmd(outboxId, 2), spawn_intent_at: prior.spawn_intent_at, spawn_host: "host-a" },
      prior,
      harness2.ctx,
    );
    const settled2 = harness2.settleCompletion(res2, true);
    expect(settled2.state).toBe("done");
    expect(settled2.committedDrafts.map((d) => d.type)).toEqual(["guard.escalated", "worker.exited"]);
  });

  it("distinguishes missing (ENOENT) from corrupt (invalid JSON) and unreadable (chmod 0o000) pending-output.json in fs-runtime and recover(), refusing to fabricate crashed", async () => {
    const dataDir = mkTmpDir("c6-r7-01-corrupt-");
    const runtime = createFsExecutionRuntime(dataDir, makeVcs());
    const executor = createStartWorkerExecutor({
      sandbox: makeSandboxForRuntime(dataDir),
      vcs: makeVcs(),
      runner: makeL0Runner("noop"),
      processControl: makeProcessControl(),
      runtime,
      verifyTrust: async () => ({ ok: true }),
      wakePollMs: 25,
    });

    const prior: PriorTrace = {
      spawn_intent_at: "2026-11-28T00:00:01.000Z",
      spawn_host: "host-a",
      events_for_outbox: [{ type: "worker.started", payload: {} }],
    };

    // 1. Corrupt JSON pending-output.json -> MUST refuse to synthesize worker.exited{crashed} and return retry!
    const outboxCorrupt = "o_01ARZ3NDEKTSV4RRFFQ69G5FA4";
    const metaCorrupt = runtime.metaDirForTask(TASK_ID, outboxCorrupt);
    fs.mkdirSync(metaCorrupt, { recursive: true });
    fs.writeFileSync(path.join(metaCorrupt, "pending-output.json"), "{corrupt-truncated-json", "utf8");

    expect(runtime.readPendingOutputState?.(metaCorrupt).status).toBe("corrupt");

    const harnessCorrupt = createC2DispatcherHarness({});
    const resCorrupt = await executor.recover(
      { ...makeCmd(outboxCorrupt, 2), spawn_intent_at: prior.spawn_intent_at, spawn_host: "host-a" },
      prior,
      harnessCorrupt.ctx,
    );
    const settledCorrupt = harnessCorrupt.settleCompletion(resCorrupt, true);
    expect(settledCorrupt.state).toBe("retry");
    expect(settledCorrupt.committedDrafts).toEqual([]);

    // 2. Unreadable (chmod 0o000) pending-output.json -> MUST refuse to synthesize crashed and return retry!
    const outboxUnreadable = "o_01ARZ3NDEKTSV4RRFFQ69G5FA5";
    const metaUnreadable = runtime.metaDirForTask(TASK_ID, outboxUnreadable);
    fs.mkdirSync(metaUnreadable, { recursive: true });
    const unreadableFile = path.join(metaUnreadable, "pending-output.json");
    fs.writeFileSync(unreadableFile, JSON.stringify({ batches: [], artifactStored: true, exitCode: null, signal: null }), "utf8");
    fs.chmodSync(unreadableFile, 0o000);
    chmodRestore.push({ target: unreadableFile, mode: 0o600 });

    expect(runtime.readPendingOutputState?.(metaUnreadable).status).toBe("unreadable");

    const harnessUnreadable = createC2DispatcherHarness({});
    const resUnreadable = await executor.recover(
      { ...makeCmd(outboxUnreadable, 2), spawn_intent_at: prior.spawn_intent_at, spawn_host: "host-a" },
      prior,
      harnessUnreadable.ctx,
    );
    const settledUnreadable = harnessUnreadable.settleCompletion(resUnreadable, true);
    expect(settledUnreadable.state).toBe("retry");
    expect(settledUnreadable.committedDrafts).toEqual([]);

    // 3. Genuinely missing (ENOENT) pending-output.json -> lawful recovery synthesizes worker.exited{crashed}
    const outboxMissing = "o_01ARZ3NDEKTSV4RRFFQ69G5FA6";
    const metaMissing = runtime.metaDirForTask(TASK_ID, outboxMissing);
    fs.mkdirSync(metaMissing, { recursive: true });
    {
      const keyHex = "cd".repeat(32);
      registerSupervisorCustodyKey(outboxMissing, keyHex, dataDir, { persistToDisk: false });
      const sign = (p: string): string => createHmac("sha256", Buffer.from(keyHex, "hex")).update(p).digest("hex");
      const rows = [
        JSON.stringify({ kind: "init", root_pid: 81001, leader_start: "1764200000.000102", hmac: sign(`${outboxMissing}:init:81001:1764200000.000102`) }),
        JSON.stringify({ kind: "drained", count: 0, seq: 0, root_pid: 81001, hmac: sign(`${outboxMissing}:drained:0:0:81001`) }),
      ].join("\n") + "\n";
      fs.writeFileSync(path.join(metaMissing, "descendants.jsonl"), rows, "utf8");
    }
    expect(runtime.readPendingOutputState?.(metaMissing).status).toBe("missing");

    const harnessMissing = createC2DispatcherHarness({});
    const resMissing = await executor.recover(
      { ...makeCmd(outboxMissing, 2), spawn_intent_at: prior.spawn_intent_at, spawn_host: "host-a" },
      prior,
      harnessMissing.ctx,
    );
    const settledMissing = harnessMissing.settleCompletion(resMissing, true);
    expect(settledMissing.state).toBe("done");
    expect(settledMissing.committedDrafts.map((d) => d.type)).toEqual(["worker.exited"]);
  });
});
