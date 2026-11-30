// R5-03 (A1 #4 / A2 C4 + A2 Imp-redaction):
// 1. Durable cross-claim pending output + worker_output artifact + L0 outcome persistence across Claim 1 retry -> Claim 2 recover.
// 2. Multi-claim partial failure recovery retains remaining unconfirmed batches without losing or duplicating lines.
// 3. Hung appendProgress NEVER blocks independent Group B process recovery (confirmPriorGone runs first with bounded flush wait).
// 4. Combined stdout+stderr artifact bytes are re-redacted across stream boundaries so secrets split across stdout/stderr never leak.
import { createHmac } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { registerSupervisorCustodyKey } from "../../../src/execution/adapters/process/custody-key-registry.js";
import { createFsExecutionRuntime } from "../../../src/execution/adapters/runtime/fs-runtime.js";
import { createOutputTranslator } from "../../../src/execution/adapters/worker/output-translator.js";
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
    if (dir) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeGoal(goalId = "g_r5_03"): GoalSnapshot {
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

function makeCmd(outboxId: string, taskId = "t_r5_03", goalId = "g_r5_03"): ClaimedCommand {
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
    claim_token: "tok_r5_03",
    claimed_at: "2026-11-28T00:00:00.000Z",
    enqueued_event_id: "e_r5_03",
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

function makeProcessControl(hooks?: {
  onScanGroup?: () => void;
  onScanByOutbox?: () => void;
}): ProcessControl {
  return {
    async scanByOutbox() {
      hooks?.onScanByOutbox?.();
      return [];
    },
    async scanGroup() {
      hooks?.onScanGroup?.();
      return [];
    },
    async readGroupStats() {
      return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 };
    },
    async isGroupEmpty() {
      return true;
    },
    async signalGroup() {},
  };
}

function makeCtx(opts: {
  appendProgress: (drafts: readonly EventDraft[]) => Promise<void>;
  putArtifact?: (goalId: string, kind: string, bytes: Uint8Array) => Promise<{ sha256: string; bytes: number; duplicate: boolean }>;
}): ExecContext {
  return {
    holder: "disp",
    host_id: "host-a",
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() {
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() { return { ok: true }; },
    appendProgress: opts.appendProgress,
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
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
}

describe("R5-03: Durable cross-claim pending output/L0 recovery & cross-stream redaction (A1 #4 / A2 C4)", () => {
  it("persists unconfirmed worker.output batches, worker_output artifact, and L0 violation across Claim 1 retry -> Claim 2 recover", async () => {
    const dataDir = mkTmpDir("c6-r5-03-two-claim-");
    const runtime = createFsExecutionRuntime(dataDir, makeVcs());
    const sandbox = makeSandboxForRuntime(dataDir);
    const outboxId = "o_r5_03_handoff";
    const taskId = "t_r5_03_handoff";
    const cmd = makeCmd(outboxId, taskId);

    const claim1AttemptedOutputs: EventDraft[] = [];
    const claim2CommittedOutputs: EventDraft[] = [];
    const storedArtifacts: Array<{ kind: string; text: string }> = [];

    const runner: WorkerRunner = {
      async start(req) {
        let resolveWait!: (info: WorkerExitInfo) => void;
        const waitPromise = new Promise<WorkerExitInfo>((r) => { resolveWait = r; });
        return {
          handle: {
            pgid: 81000,
            launcherPid: 80999,
            leaderStart: "1764200000.000101",
            async release() {
              setTimeout(() => {
                req.onOutput?.({ stream: "stdout", chunk: Buffer.from("first durable line\n", "utf8") });
              }, 10);
              setTimeout(() => {
                req.onOutput?.({ stream: "stderr", chunk: Buffer.from("second durable line\n", "utf8") });
                resolveWait({
                  exitCode: null,
                  signal: "SIGKILL",
                  groupEmptyConfirmed: true,
                  launcherExitedAbnormally: false,
                  l0Exceeded: { resource: "output", observed: 5000, threshold: 4096 },
                });
              }, 35);
            },
            async stop() { return true; },
            async shortenGrace() { return true; },
            wait: () => waitPromise,
          },
          async dispose() {},
        };
      },
    };

    const executor = createStartWorkerExecutor({
      sandbox,
      vcs: makeVcs(),
      runner,
      processControl: makeProcessControl(),
      runtime,
      verifyTrust: async () => ({ ok: true }),
      wakePollMs: 25,
    });

    // Claim 1: worker.started commits, all worker.output appendProgress calls fail transiently
    const ctx1 = makeCtx({
      async appendProgress(drafts) {
        if (drafts.some((d) => d.type === "worker.output")) {
          for (const d of drafts) {
            if (!claim1AttemptedOutputs.some((x) => x.idem_key === d.idem_key)) {
              claim1AttemptedOutputs.push(d);
            }
          }
          throw new Error("transient DB outage on claim 1");
        }
      },
      async putArtifact(_goalId, kind, bytes) {
        storedArtifacts.push({ kind, text: Buffer.from(bytes).toString("utf8") });
        return { sha256: "e".repeat(64), bytes: bytes.byteLength, duplicate: false };
      },
    });

    const res1 = await executor.execute(cmd, ctx1);
    expect(res1.kind).toBe("retry");
    expect(claim1AttemptedOutputs.length).toBeGreaterThanOrEqual(1);
    seedFakeRunnerCustodyLedger(dataDir, runtime.metaDirForTask(taskId, outboxId), outboxId, 81000);

    // Claim 2: dispatcher re-claims the outbox entry and calls recover()
    const prior: PriorTrace = {
      spawn_intent_at: "2026-11-28T00:00:01.000Z",
      spawn_host: "host-a",
      events_for_outbox: [{ event_id: "e_started", type: "worker.started", seq: 10 }],
    };
    const ctx2 = makeCtx({
      async appendProgress(drafts) {
        claim2CommittedOutputs.push(...drafts);
      },
      async putArtifact(_goalId, kind, bytes) {
        storedArtifacts.push({ kind, text: Buffer.from(bytes).toString("utf8") });
        return { sha256: "f".repeat(64), bytes: bytes.byteLength, duplicate: false };
      },
    });

    const res2 = await executor.recover(
      { ...cmd, attempts: 2, claim_token: "tok_r5_03_c2", spawn_intent_at: prior.spawn_intent_at, spawn_host: "host-a" },
      prior,
      ctx2,
    );

    expect(res2.kind).toBe("complete");
    // Exact original output lines & idem_keys flushed in FIFO order
    expect(claim2CommittedOutputs.map((d) => d.type)).toEqual(["worker.output", "worker.output"]);
    expect(claim2CommittedOutputs.map((d) => d.payload["line_no"])).toEqual([1, 2]);
    expect(claim2CommittedOutputs.map((d) => d.payload["text"])).toEqual([
      "first durable line",
      "second durable line",
    ]);
    expect(claim2CommittedOutputs[0]?.idem_key).toBe(claim1AttemptedOutputs[0]?.idem_key);

    // worker_output artifact persisted during Claim 2 recover
    const workerOutArt = storedArtifacts.find((a) => a.kind === "worker_output");
    expect(workerOutArt).toBeDefined();
    expect(workerOutArt?.text).toContain("first durable line");
    expect(workerOutArt?.text).toContain("second durable line");

    // Atomic L0 guard.escalated + worker.exited preserved across Claim 1 -> Claim 2
    if (res2.kind === "complete") {
      expect(res2.drafts.map((d) => d.type)).toEqual(["guard.escalated", "worker.exited"]);
      expect(res2.drafts[0]?.payload["detector"]).toBe("resource_output");
      expect(res2.drafts[0]?.payload["observed"]).toBe(5000);
      expect(res2.drafts[0]?.payload["threshold"]).toBe(4096);
    }
  });

  it("retains remaining unconfirmed batches across Claim 2 partial failure -> Claim 3 complete without losing or duplicating lines", async () => {
    const dataDir = mkTmpDir("c6-r5-03-three-claim-");
    const runtime = createFsExecutionRuntime(dataDir, makeVcs());
    const sandbox = makeSandboxForRuntime(dataDir);
    const outboxId = "o_r5_03_partial";
    const taskId = "t_r5_03_partial";
    const cmd = makeCmd(outboxId, taskId);

    const committedLines: EventDraft[] = [];
    const storedArtifacts: Array<{ kind: string; text: string }> = [];

    const runner: WorkerRunner = {
      async start(req) {
        let resolveWait!: (info: WorkerExitInfo) => void;
        const waitPromise = new Promise<WorkerExitInfo>((r) => { resolveWait = r; });
        return {
          handle: {
            pgid: 82000,
            launcherPid: 81999,
            leaderStart: "1764200000.000102",
            async release() {
              setTimeout(() => {
                req.onOutput?.({ stream: "stdout", chunk: Buffer.from("batch-1-line\n", "utf8") });
              }, 10);
              setTimeout(() => {
                req.onOutput?.({ stream: "stdout", chunk: Buffer.from("batch-2-line\n", "utf8") });
                resolveWait({
                  exitCode: 0,
                  signal: null,
                  groupEmptyConfirmed: true,
                  launcherExitedAbnormally: false,
                });
              }, 35);
            },
            async stop() { return true; },
            async shortenGrace() { return true; },
            wait: () => waitPromise,
          },
          async dispose() {},
        };
      },
    };

    const executor = createStartWorkerExecutor({
      sandbox,
      vcs: makeVcs(),
      runner,
      processControl: makeProcessControl(),
      runtime,
      verifyTrust: async () => ({ ok: true }),
      wakePollMs: 25,
    });

    // Claim 1: fail all worker.output writes
    const res1 = await executor.execute(
      cmd,
      makeCtx({
        async appendProgress(drafts) {
          if (drafts.some((d) => d.type === "worker.output")) {
            throw new Error("claim 1 store failure");
          }
        },
      }),
    );
    expect(res1.kind).toBe("retry");
    seedFakeRunnerCustodyLedger(dataDir, runtime.metaDirForTask(taskId, outboxId), outboxId, 82000);

    const prior: PriorTrace = {
      spawn_intent_at: "2026-11-28T00:00:01.000Z",
      spawn_host: "host-a",
      events_for_outbox: [{ event_id: "e_started", type: "worker.started", seq: 10 }],
    };

    // Claim 2: first batch succeeds, second batch fails transiently -> must return retry with only batch 2 left
    let claim2Calls = 0;
    const res2 = await executor.recover(
      { ...cmd, attempts: 2, claim_token: "tok_c2", spawn_intent_at: prior.spawn_intent_at, spawn_host: "host-a" },
      prior,
      makeCtx({
        async appendProgress(drafts) {
          claim2Calls += 1;
          if (claim2Calls === 1) {
            committedLines.push(...drafts);
            return;
          }
          throw new Error("claim 2 transient disconnect on batch 2");
        },
      }),
    );
    expect(res2.kind).toBe("retry");
    expect(committedLines.map((d) => d.payload["line_no"])).toEqual([1]);

    // Claim 3: remaining batch 2 succeeds + artifact stored -> completes without re-sending batch 1
    const res3 = await executor.recover(
      { ...cmd, attempts: 3, claim_token: "tok_c3", spawn_intent_at: prior.spawn_intent_at, spawn_host: "host-a" },
      prior,
      makeCtx({
        async appendProgress(drafts) {
          committedLines.push(...drafts);
        },
        async putArtifact(_goalId, kind, bytes) {
          storedArtifacts.push({ kind, text: Buffer.from(bytes).toString("utf8") });
          return { sha256: "9".repeat(64), bytes: bytes.byteLength, duplicate: false };
        },
      }),
    );
    expect(res3.kind).toBe("complete");
    expect(committedLines.map((d) => d.payload["line_no"])).toEqual([1, 2]);
    expect(committedLines.map((d) => d.payload["text"])).toEqual(["batch-1-line", "batch-2-line"]);
    expect(storedArtifacts.filter((a) => a.kind === "worker_output")).toHaveLength(1);
  });

  it("runs independent Group B process recovery BEFORE/WITHOUT blocking on a hung appendProgress call", async () => {
    const dataDir = mkTmpDir("c6-r5-03-hung-flush-");
    const runtime = createFsExecutionRuntime(dataDir, makeVcs());
    const sandbox = makeSandboxForRuntime(dataDir);
    const outboxId = "o_r5_03_hung";
    const taskId = "t_r5_03_hung";
    const cmd = makeCmd(outboxId, taskId);

    const timeline: string[] = [];

    const runner: WorkerRunner = {
      async start(req) {
        let resolveWait!: (info: WorkerExitInfo) => void;
        const waitPromise = new Promise<WorkerExitInfo>((r) => { resolveWait = r; });
        return {
          handle: {
            pgid: 83000,
            launcherPid: 82999,
            leaderStart: "1764200000.000103",
            async release() {
              setTimeout(() => {
                req.onOutput?.({ stream: "stdout", chunk: Buffer.from("line before hung store\n", "utf8") });
              }, 10);
              setTimeout(() => {
                // Launcher exits abnormally -> requires independent Group B confirmation!
                resolveWait({
                  exitCode: null,
                  signal: "SIGKILL",
                  groupEmptyConfirmed: false,
                  launcherExitedAbnormally: true,
                });
              }, 35);
            },
            async stop() { return true; },
            async shortenGrace() { return true; },
            wait: () => waitPromise,
          },
          async dispose() {},
        };
      },
    };

    const executor = createStartWorkerExecutor({
      sandbox,
      vcs: makeVcs(),
      runner,
      processControl: makeProcessControl({
        onScanByOutbox() {
          timeline.push("confirmPriorGone:scanByOutbox");
        },
      }),
      runtime,
      verifyTrust: async () => ({ ok: true }),
      wakePollMs: 25,
    });

    // appendProgress commits worker.started, then HANGS FOREVER on worker.output!
    const ctxHung = makeCtx({
      async appendProgress(drafts) {
        if (drafts.some((d) => d.type === "worker.output")) {
          timeline.push("appendProgress:hung_started");
          await new Promise<void>(() => {
            // intentionally never resolves
          });
        }
      },
    });

    const outcome = await Promise.race([
      executor.execute(cmd, ctxHung),
      new Promise<{ kind: "timed_out" }>((r) => setTimeout(() => r({ kind: "timed_out" }), 1800)),
    ]);

    expect(outcome.kind).toBe("retry");
    expect(timeline).toContain("confirmPriorGone:scanByOutbox");
    seedFakeRunnerCustodyLedger(dataDir, runtime.metaDirForTask(taskId, outboxId), outboxId, 83000);

    // Claim 2 recovers the line that was hung in Claim 1!
    const flushedOnClaim2: EventDraft[] = [];
    const prior: PriorTrace = {
      spawn_intent_at: "2026-11-28T00:00:01.000Z",
      spawn_host: "host-a",
      events_for_outbox: [{ event_id: "e_started", type: "worker.started", seq: 10 }],
    };
    const res2 = await executor.recover(
      { ...cmd, attempts: 2, claim_token: "tok_hung_c2", spawn_intent_at: prior.spawn_intent_at, spawn_host: "host-a" },
      prior,
      makeCtx({
        async appendProgress(drafts) {
          flushedOnClaim2.push(...drafts);
        },
      }),
    );
    expect(res2.kind).toBe("complete");
    expect(flushedOnClaim2.map((d) => d.payload["text"])).toEqual(["line before hung store"]);
  });

  it("redacts secrets reconstructed across stdout and stderr in the combined streamBytes artifact (A2 Imp-redaction)", () => {
    const knownSecret = "SYNTH_SPLIT_SECRET_9999";
    const auxKnownSecret = "SECRET_9999_AUX";
    const partA = "sk-111111111111"; // 12 token chars after sk- (< 20): undecided prefix on stdout
    const partB = "sk-222222222222"; // 12 token chars after sk- (< 20): undecided prefix on stderr
    const translator = createOutputTranslator({
      knownSecrets: [knownSecret, auxKnownSecret],
      maxOutputBytes: 4096,
    });

    // Both halves are held by their separate per-stream redactors until finish(), where stdout.end()
    // followed by stderr.end() concatenates them back-to-back into a full sk- key in streamBytes!
    translator.push("stdout", Buffer.from(partA, "utf8"));
    translator.push("stderr", Buffer.from(partB, "utf8"));
    const finishedPattern = translator.finish();
    const combinedPatternText = Buffer.from(finishedPattern.streamBytes).toString("utf8");
    expect(combinedPatternText).not.toContain(partA + partB);
    expect(combinedPatternText).toContain("REDACTED");

    const translatorKnown = createOutputTranslator({
      knownSecrets: [knownSecret, auxKnownSecret],
      maxOutputBytes: 4096,
    });
    translatorKnown.push("stdout", Buffer.from("SYNTH_SPLIT_", "utf8"));
    translatorKnown.push("stderr", Buffer.from("SECRET_9999", "utf8"));
    const finishedKnown = translatorKnown.finish();
    const combinedKnownText = Buffer.from(finishedKnown.streamBytes).toString("utf8");
    expect(combinedKnownText).not.toContain(knownSecret);
    expect(combinedKnownText).toContain("REDACTED");
  });
});
