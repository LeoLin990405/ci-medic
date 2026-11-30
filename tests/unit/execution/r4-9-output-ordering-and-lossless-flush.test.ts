// R4-9 (A2-C9 / C6-TR-01a / C6-OUT-01):
// 1. worker.started MUST ALWAYS be appended strictly BEFORE any worker.output (even on coalesced frames or slow DB commit).
// 2. Transient non-StaleClaim appendProgress failures MUST retain and retry the exact unconfirmed worker.output batch
//    (preserving line_no & idem_key) and return { kind: "retry" } if unpersisted output remains at exit.
import { describe, expect, it } from "vitest";
import { createOutputTranslator } from "../../../src/execution/adapters/worker/output-translator.js";
import { createStartWorkerExecutor } from "../../../src/execution/application/start-worker-executor.js";
import type { ClaimedCommand, EventDraft, ExecContext, GoalSnapshot } from "../../../src/execution/ports/executor-context.js";
import type { ProcessControl } from "../../../src/execution/ports/process-control.js";
import type { ExecutionRuntimePort } from "../../../src/execution/ports/runtime.js";
import type { Sandbox } from "../../../src/execution/ports/sandbox.js";
import type { Vcs } from "../../../src/execution/ports/vcs.js";
import type { WorkerExitInfo, WorkerRunner } from "../../../src/execution/ports/worker-runner.js";

function makeGoal(): GoalSnapshot {
  return {
    goal_id: "g_r4_9",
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
}

function makeCmd(outboxId: string): ClaimedCommand {
  return {
    outbox_id: outboxId,
    goal_id: "g_r4_9",
    task_id: "t_r4_9",
    kind: "start_worker",
    payload: {
      mode: "noop",
      base: { kind: "fixture", commit: "a".repeat(40) },
      scope_globs: ["src/**"],
      mock_output: null,
    },
    attempts: 1,
    claim_token: "tok_r4_9",
    claimed_at: "2026-11-28T00:00:00.000Z",
    enqueued_event_id: "e_r4_9",
    goal_kill_requested: false,
    goal_terminal: false,
    spawn_intent_at: null,
    spawn_host: null,
  };
}

function makeBaseDeps() {
  const sandbox: Sandbox = {
    async prepare(spec) {
      return {
        workspace: {
          treeDir: `/tmp/r4-9-${spec.outboxId}/tree`,
          metaDir: `/tmp/r4-9-${spec.outboxId}/meta`,
          tempDir: `/tmp/r4-9-${spec.outboxId}/tmp`,
          writeConfinement: "none",
        },
        async dispose() {},
      };
    },
  };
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
  const processControl: ProcessControl = {
    async scanByOutbox() { return []; },
    async scanGroup() { return []; },
    async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
    async isGroupEmpty() { return true; },
    async signalGroup() {},
  };
  const runtime: ExecutionRuntimePort = {
    createTranslator(opts) {
      return createOutputTranslator(opts);
    },
    async evaluateSnapshot() { return { scopeOk: true, outOfScope: [], entries: [] }; },
    writeReleaseAuth() {},
    writeReadOnlyMockOutput() { return "/tmp/mock.out"; },
    readWorkerPid() { return null; },
    hasLauncherRecord() { return false; },
    metaDirForTask(t, o) { return `/tmp/m/${t}/${o}`; },
    integrationRepoDirForGoal(g) { return `/tmp/r/${g}.git`; },
  };
  return { sandbox, vcs, processControl, runtime };
}

function makeCtx(appendProgressImpl: (drafts: readonly EventDraft[]) => Promise<void>): ExecContext {
  return {
    holder: "disp",
    host_id: "host-a",
    signal: { aborted: false, addEventListener() {}, removeEventListener() {} },
    async assertLive() {
      return { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };
    },
    async beginSpawn() { return { ok: true }; },
    appendProgress: appendProgressImpl,
    onWake() { return () => {}; },
    async pause() {},
    async nowMs() { return Date.parse("2026-11-28T00:00:05.000Z"); },
    async getGoalSnapshot() { return makeGoal(); },
    async getTaskContext() { return null; },
    artifacts: {
      async putArtifact() { return { sha256: "d".repeat(64), bytes: 0, duplicate: false }; },
      async getArtifact() { return new Uint8Array(0); },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };
}

describe("R4-9: Strict worker.started -> worker.output ordering & lossless output batch retry (A2-C9)", () => {
  it("buffers worker.output emitted synchronously during release() AND during slow worker.started append so worker.started is strictly first", async () => {
    const committed: EventDraft[] = [];
    let emitDuringStartedAppend: (() => void) | null = null;

    const runner: WorkerRunner = {
      async start(req) {
        let resolveWait!: (info: WorkerExitInfo) => void;
        const waitPromise = new Promise<WorkerExitInfo>((r) => { resolveWait = r; });
        return {
          handle: {
            pgid: 71000,
            launcherPid: 70999,
            leaderStart: "1764200000.000001",
            async release() {
              // Simulate coalesced 'started' + 'output' frame arriving before release() caller resumes!
              req.onOutput?.({ stream: "stdout", chunk: Buffer.from("line one\n", "utf8") });
              emitDuringStartedAppend = () => {
                req.onOutput?.({ stream: "stdout", chunk: Buffer.from("line two\n", "utf8") });
              };
              setTimeout(() => {
                req.onOutput?.({ stream: "stdout", chunk: Buffer.from("line three\n", "utf8") });
                resolveWait({
                  exitCode: 0,
                  signal: null,
                  groupEmptyConfirmed: true,
                  launcherExitedAbnormally: false,
                });
              }, 80);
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
      ...makeBaseDeps(),
      runner,
      verifyTrust: async () => ({ ok: true }),
    });

    const ctx = makeCtx(async (drafts) => {
      if (drafts.some((d) => d.type === "worker.started")) {
        // Emit another output chunk WHILE worker.started DB write is in-flight!
        emitDuringStartedAppend?.();
        await new Promise((r) => setTimeout(r, 40));
      }
      committed.push(...drafts);
    });

    const res = await executor.execute(makeCmd("o_r4_9_order"), ctx);
    expect(res.kind).toBe("complete");

    expect(committed.length).toBe(4);
    expect(committed[0]?.type).toBe("worker.started");
    const outputEvents = committed.slice(1);
    expect(outputEvents.every((e) => e.type === "worker.output")).toBe(true);
    expect(outputEvents.map((e) => e.payload["line_no"])).toEqual([1, 2, 3]);
    expect(outputEvents.map((e) => e.payload["text"])).toEqual(["line one", "line two", "line three"]);
  });

  it("retains and retries an unconfirmed worker.output batch with original idem_key/line_no on transient store error", async () => {
    const committed: EventDraft[] = [];
    const seenOutputIdemKeys: string[] = [];
    let outputFailuresRemaining = 1;

    const runner: WorkerRunner = {
      async start(req) {
        let resolveWait!: (info: WorkerExitInfo) => void;
        const waitPromise = new Promise<WorkerExitInfo>((r) => { resolveWait = r; });
        return {
          handle: {
            pgid: 72000,
            launcherPid: 71999,
            leaderStart: "1764200000.000002",
            async release() {
              setTimeout(() => {
                req.onOutput?.({ stream: "stdout", chunk: Buffer.from("first line\n", "utf8") });
              }, 10);
              setTimeout(() => {
                req.onOutput?.({ stream: "stdout", chunk: Buffer.from("second line\n", "utf8") });
                resolveWait({
                  exitCode: 0,
                  signal: null,
                  groupEmptyConfirmed: true,
                  launcherExitedAbnormally: false,
                });
              }, 50);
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
      ...makeBaseDeps(),
      runner,
      verifyTrust: async () => ({ ok: true }),
      wakePollMs: 25,
    });

    const ctx = makeCtx(async (drafts) => {
      if (drafts.some((d) => d.type === "worker.output")) {
        for (const d of drafts) seenOutputIdemKeys.push(d.idem_key);
        if (outputFailuresRemaining > 0) {
          outputFailuresRemaining -= 1;
          throw new Error("transient store connection reset");
        }
      }
      committed.push(...drafts);
    });

    const res = await executor.execute(makeCmd("o_r4_9_retry_ok"), ctx);
    expect(res.kind).toBe("complete");

    const outputs = committed.filter((e) => e.type === "worker.output");
    expect(outputs.map((e) => e.payload["line_no"])).toEqual([1, 2]);
    expect(outputs.map((e) => e.payload["text"])).toEqual(["first line", "second line"]);
    // Line 1 idem_key was attempted twice (failed once, then retried verbatim!)
    const line1Key = outputs[0]?.idem_key ?? "";
    expect(seenOutputIdemKeys.filter((k) => k === line1Key).length).toBeGreaterThanOrEqual(2);
  });

  it("returns { kind: 'retry' } instead of silently completing when worker.output batches remain unpersisted at exit", async () => {
    const runner: WorkerRunner = {
      async start(req) {
        let resolveWait!: (info: WorkerExitInfo) => void;
        const waitPromise = new Promise<WorkerExitInfo>((r) => { resolveWait = r; });
        return {
          handle: {
            pgid: 73000,
            launcherPid: 72999,
            leaderStart: "1764200000.000003",
            async release() {
              req.onOutput?.({ stream: "stdout", chunk: Buffer.from("important output\n", "utf8") });
              setTimeout(() => {
                resolveWait({
                  exitCode: 0,
                  signal: null,
                  groupEmptyConfirmed: true,
                  launcherExitedAbnormally: false,
                });
              }, 20);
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
      ...makeBaseDeps(),
      runner,
      verifyTrust: async () => ({ ok: true }),
      wakePollMs: 25,
    });

    const ctx = makeCtx(async (drafts) => {
      if (drafts.some((d) => d.type === "worker.output")) {
        throw new Error("persistent store outage");
      }
    });

    const res = await executor.execute(makeCmd("o_r4_9_retry_fail"), ctx);
    expect(res.kind).toBe("retry");
  });
});
