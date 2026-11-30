// D5 unit tests: start_worker executor (C6-TR-01..07, 09, 10, 11, C6-SBX-01..03, design D-1/D-7/D-9/D-11).
// Uses hexagonal fakes/stubs so every interleaving, crash point, StaleClaim, deadline, L0 atomic batch,
// and R45 recovery ownership branch is tested deterministically.
import { describe, expect, it } from "vitest";
import { importOrFail } from "../../helpers/importOrFail.js";

const START_EXEC_MOD = "src/execution/application/start-worker-executor.ts";

interface EventDraft {
  readonly type: string;
  readonly v: 1;
  readonly actor: string;
  readonly task_id: string | null;
  readonly causation_id: string;
  readonly idem_key: string;
  readonly payload: Record<string, unknown>;
}

interface Completion {
  readonly kind: "complete" | "retry" | "dead" | "abandoned";
  readonly drafts?: EventDraft[];
  readonly error?: string;
  readonly error_code?: string;
}

interface StartWorkerExecutorLike {
  readonly kind: "start_worker";
  readonly hard_deadline_ms: number;
  execute(cmd: Record<string, unknown>, ctx: Record<string, unknown>): Promise<Completion>;
  recover(cmd: Record<string, unknown>, prior: Record<string, unknown>, ctx: Record<string, unknown>): Promise<Completion>;
  cleanup(cmd: Record<string, unknown>, ctx: Record<string, unknown>): Promise<{ confirmed_gone: boolean }>;
}

function makeBaseCommand(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    outbox_id: "cmd_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    task_id: "t_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    kind: "start_worker",
    payload: {
      mode: "noop",
      base: { kind: "fixture", commit: "a".repeat(40) },
      scope_globs: ["src/**"],
      mock_output: null,
    },
    attempts: 1,
    claim_token: "tok_1",
    claimed_at: "2026-11-28T00:00:00.000Z",
    enqueued_event_id: "e_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    goal_kill_requested: false,
    goal_terminal: false,
    spawn_intent_at: null,
    spawn_host: null,
    ...overrides,
  };
}

function makeGoalSnapshot(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    goal_id: "g_01ARZ3NDEKTSV4RRFFQ69G5FAV",
    target: {
      kind: "local-fixture",
      origin: "fixture",
      fixture: "shop",
      scenario: "off-by-one",
      base_commit: "a".repeat(40),
      allowed_scope: ["src/**"],
      manifest_sha256: "b".repeat(64),
    },
    acceptance: {
      command_id: "test",
      argv_sha256: "c".repeat(64),
    },
    limits_snapshot: {
      worker_timeout_ms: 600_000,
    },
    flags_snapshot: {
      "worker.real": false,
      "sandbox.container": false,
    },
    sandbox_kind: "worktree",
    worker_kind: "mock",
    ...overrides,
  };
}

function makeFakeContext(opts: {
  goalSnapshot?: Record<string, unknown>;
  beginSpawnResult?: Record<string, unknown>;
  livenessQueue?: Array<Record<string, unknown>>;
  failProgressError?: Error;
  nowMs?: () => number;
} = {}) {
  const progressEvents: EventDraft[] = [];
  const artifactsPut: Array<{ goalId: string; kind: string; bytes: Uint8Array }> = [];
  const artifactsStore = new Map<string, Uint8Array>();
  const pausedPoints: string[] = [];
  const wakeCallbacks: Array<() => void> = [];
  const abortListeners: Array<() => void> = [];
  let aborted = false;
  let beginSpawnCalls = 0;
  let livenessIdx = 0;
  const defaultLive = { live: true, kill_requested: false, goal_terminal: false, stop_requested: false };

  const ctx = {
    holder: "disp-1",
    host_id: "host-a",
    signal: {
      get aborted() { return aborted; },
      addEventListener(_type: "abort", fn: () => void) { abortListeners.push(fn); },
      removeEventListener(_type: "abort", fn: () => void) {
        const i = abortListeners.indexOf(fn);
        if (i !== -1) abortListeners.splice(i, 1);
      },
    },
    async assertLive() {
      if (opts.livenessQueue && opts.livenessQueue.length > 0) {
        const item = opts.livenessQueue[Math.min(livenessIdx, opts.livenessQueue.length - 1)] ?? defaultLive;
        livenessIdx += 1;
        return item;
      }
      return defaultLive;
    },
    async beginSpawn() {
      beginSpawnCalls += 1;
      return opts.beginSpawnResult ?? { ok: true };
    },
    async appendProgress(drafts: readonly EventDraft[]) {
      if (opts.failProgressError) throw opts.failProgressError;
      progressEvents.push(...drafts);
    },
    onWake(cb: () => void) {
      wakeCallbacks.push(cb);
      return () => {
        const i = wakeCallbacks.indexOf(cb);
        if (i !== -1) wakeCallbacks.splice(i, 1);
      };
    },
    async pause(point: string) {
      pausedPoints.push(point);
    },
    async nowMs() {
      return opts.nowMs ? opts.nowMs() : Date.parse("2026-11-28T00:00:01.000Z");
    },
    async getGoalSnapshot() {
      return opts.goalSnapshot ?? makeGoalSnapshot();
    },
    async getTaskContext() {
      return {
        task_id: "t_01ARZ3NDEKTSV4RRFFQ69G5FAV",
        role: "worker",
        scope_globs: ["src/**"],
        start_command: null,
        has_worker_started: false,
        has_worker_exited: false,
      };
    },
    artifacts: {
      async putArtifact(goalId: string, kind: string, bytes: Uint8Array) {
        artifactsPut.push({ goalId, kind, bytes });
        const sha = `${kind}${"0".repeat(64)}`.slice(0, 64);
        artifactsStore.set(sha, bytes);
        return { sha256: sha, bytes: bytes.byteLength, duplicate: false };
      },
      async getArtifact(_goalId: string, sha256: string) {
        const found = artifactsStore.get(sha256);
        if (!found) throw new Error(`missing artifact ${sha256}`);
        return found;
      },
    },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    scope: { register() {} },
  };

  return {
    ctx,
    progressEvents,
    artifactsPut,
    pausedPoints,
    getBeginSpawnCalls: () => beginSpawnCalls,
    triggerWake: () => { for (const fn of [...wakeCallbacks]) fn(); },
    triggerAbort: () => { aborted = true; for (const fn of [...abortListeners]) fn(); },
  };
}

function makeDefaultDeps(overrides: Record<string, unknown> = {}) {
  let releasedCount = 0;
  let stopGraces: number[] = [];
  let shortenedGraces: number[] = [];
  let releaseAuthWritten = false;
  const pidRecords = new Map<string, { pgid_B: number; leader_pid: number; leader_start: string; outbox_id: string }>();
  const treeHashSeq = ["1".repeat(40)];
  let hashIdx = 0;

  let exitResolver: ((info: Record<string, unknown>) => void) | null = null;
  let emitChunk: ((c: { stream: "stdout" | "stderr"; chunk: Uint8Array }) => void) | null = null;

  const deps = {
    sandbox: {
      async prepare(spec: { taskId: string; outboxId: string }) {
        return {
          workspace: {
            rootDir: `/virtual/${spec.taskId}`,
            treeDir: `/virtual/${spec.taskId}/tree`,
            metaDir: `/virtual/${spec.taskId}/.cimedic/${spec.outboxId}`,
            writeConfinement: "none" as const,
          },
          async dispose() {},
        };
      },
    },
    runner: {
      async start(req: { onOutput?: (c: { stream: "stdout" | "stderr"; chunk: Uint8Array }) => void }) {
        emitChunk = req.onOutput ?? null;
        return {
          handle: {
            pgid: 4242,
            launcherPid: 4200,
            leaderStart: "2026-11-28T00:00:01.000Z",
            async release() {
              releasedCount += 1;
            },
            async stop(graceMs: number) {
              stopGraces.push(graceMs);
              if (exitResolver) exitResolver({ exitCode: null, signal: "SIGKILL", groupEmptyConfirmed: true });
            },
            async shortenGrace(graceMs: number) {
              shortenedGraces.push(graceMs);
              if (exitResolver) exitResolver({ exitCode: null, signal: "SIGKILL", groupEmptyConfirmed: true });
            },
            wait() {
              return new Promise<Record<string, unknown>>((resolve) => {
                exitResolver = resolve;
                if (overrides["autoExit"]) {
                  const auto = overrides["autoExit"] as { output?: string; info: Record<string, unknown> };
                  setTimeout(() => {
                    if (auto.output && emitChunk) {
                      emitChunk({ stream: "stdout", chunk: Buffer.from(auto.output, "utf8") });
                    }
                    resolve({ groupEmptyConfirmed: true, ...auto.info });
                  }, 10);
                }
              });
            },
          },
          async dispose() {},
        };
      },
    },
    vcs: {
      async initIntegrationRepo() {},
      async exportTree() {},
      async computeTreeHash() {
        const val = treeHashSeq[Math.min(hashIdx, treeHashSeq.length - 1)] ?? "1".repeat(40);
        hashIdx += 1;
        return val;
      },
      async listTree() { return []; },
      async hashFileNoWrite() { return "0".repeat(40); },
      async commitSnapshot() {
        return {
          resultCommit: "d".repeat(40),
          diffText: "diff --git a/src/cart.ts b/src/cart.ts\n",
          files: [{ path: "src/cart.ts", added: 1, removed: 1 }],
        };
      },
      async diffNames() { return ["src/cart.ts"]; },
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
      writeReleaseAuth() { releaseAuthWritten = true; },
      hasReleaseAuth() { return releaseAuthWritten; },
      readWorkerPid(metaDir: string) { return pidRecords.get(metaDir) ?? null; },
      hasLauncherRecord() { return false; },
      writeReadOnlyMockOutput() { return "/virtual/mock_output.txt"; },
      createTranslator() {
        let lineNo = 0;
        const chunks: Uint8Array[] = [];
        return {
          push(stream: "stdout" | "stderr", chunk: Uint8Array) {
            chunks.push(chunk);
            const lines = Buffer.from(chunk)
              .toString("utf8")
              .split("\n")
              .filter(Boolean)
              .map((text) => ({ lineNo: ++lineNo, stream, text, truncated: false, toolSignature: null }));
            return { lines, limitExceeded: false };
          },
          finish() {
            return { lines: [], streamBytes: Buffer.concat(chunks), totalLines: lineNo, limitExceeded: false };
          },
        };
      },
      async evaluateSnapshot() {
        return { scopeOk: true, outOfScope: [], entries: [] };
      },
      integrationRepoDirForGoal(goalId: string) { return `/virtual/repos/${goalId}.git`; },
      metaDirForTask(taskId: string, outboxId: string) { return `/virtual/${taskId}/.cimedic/${outboxId}`; },
    },
    verifyTrust: async () => ({ ok: true as const }),
    wakePollMs: 25,
    progressIntervalMs: 60_000,
    prepBudgetMs: 60_000,
    ...overrides,
  };

  return {
    deps,
    getReleasedCount: () => releasedCount,
    getStopGraces: () => stopGraces,
    getShortenedGraces: () => shortenedGraces,
    wasReleaseAuthWritten: () => releaseAuthWritten,
    setPidRecord: (metaDir: string, rec: { pgid_B: number; leader_pid: number; leader_start: string; outbox_id: string }) => {
      pidRecords.set(metaDir, rec);
    },
    setTreeHashSeq: (hashes: string[]) => {
      treeHashSeq.splice(0, treeHashSeq.length, ...hashes);
      hashIdx = 0;
    },
    finishWorker: (info: Record<string, unknown>) => {
      if (exitResolver) exitResolver({ groupEmptyConfirmed: true, ...info });
    },
  };
}

describe("start_worker executor (D5)", () => {
  it("C6-TR-01a: normal execute emits worker.started, worker.output, worker.exited(exited), task.evidence and stores worker_output", async () => {
    const createStartWorkerExecutor = await importOrFail<(deps: Record<string, unknown>) => StartWorkerExecutorLike>(
      START_EXEC_MOD,
      "createStartWorkerExecutor",
    );
    const harness = makeDefaultDeps({
      autoExit: { output: "applied fix\n", info: { exitCode: 0, signal: null } },
    });
    const fakeCtx = makeFakeContext();
    const exec = createStartWorkerExecutor(harness.deps);

    const completion = await exec.execute(makeBaseCommand(), fakeCtx.ctx);
    expect(harness.getReleasedCount()).toBe(1);
    expect(harness.wasReleaseAuthWritten()).toBe(true);
    expect(fakeCtx.progressEvents.map((e) => e.type)).toEqual(["worker.started", "worker.output"]);
    expect(completion.kind).toBe("complete");
    expect(completion.drafts?.map((d) => d.type)).toEqual(["worker.exited", "task.evidence"]);
    expect(completion.drafts?.[0]?.payload["reason"]).toBe("exited");
    expect(completion.drafts?.[1]?.payload["scope_ok"]).toBe(true);
    expect(completion.drafts?.[1]?.payload["result_commit"]).toBe("d".repeat(40));
    expect(fakeCtx.artifactsPut.some((a) => a.kind === "worker_output")).toBe(true);
  });

  it("C6-TR-02a [a-f]: pre-release refusals yield zero worker releases and worker.exited(cancelled)", async () => {
    const createStartWorkerExecutor = await importOrFail<(deps: Record<string, unknown>) => StartWorkerExecutorLike>(
      START_EXEC_MOD,
      "createStartWorkerExecutor",
    );

    // Row a: kill already requested on claim
    {
      const h = makeDefaultDeps();
      const c = makeFakeContext();
      const res = await createStartWorkerExecutor(h.deps).execute(
        makeBaseCommand({ goal_kill_requested: true }),
        c.ctx,
      );
      expect(h.getReleasedCount()).toBe(0);
      expect(c.getBeginSpawnCalls()).toBe(0);
      expect(res.kind).toBe("complete");
      expect(res.drafts?.[0]?.payload["reason"]).toBe("cancelled");
    }

    // Row b/c/d/f: beginSpawn refuses (kill_requested, stop_requested, goal_terminal, budget_exhausted)
    for (const reason of ["kill_requested", "stop_requested", "goal_terminal", "budget_exhausted"] as const) {
      const h = makeDefaultDeps();
      const c = makeFakeContext({ beginSpawnResult: { ok: false, reason } });
      const res = await createStartWorkerExecutor(h.deps).execute(makeBaseCommand(), c.ctx);
      expect(h.getReleasedCount()).toBe(0);
      expect(res.kind).toBe("complete");
      expect(res.drafts?.[0]?.payload["reason"]).toBe("cancelled");
    }

    // Row e: recheck immediately before release observes kill_requested
    {
      const h = makeDefaultDeps();
      const c = makeFakeContext({
        livenessQueue: [{ live: true, kill_requested: true, goal_terminal: false, stop_requested: false }],
      });
      const res = await createStartWorkerExecutor(h.deps).execute(makeBaseCommand(), c.ctx);
      expect(h.getReleasedCount()).toBe(0);
      expect(h.wasReleaseAuthWritten()).toBe(false);
      expect(res.kind).toBe("complete");
      expect(res.drafts?.[0]?.payload["reason"]).toBe("cancelled");
    }
  });

  it("C6-TR-02b: lost claim at recheck aborts launcher and returns abandoned with zero events", async () => {
    const createStartWorkerExecutor = await importOrFail<(deps: Record<string, unknown>) => StartWorkerExecutorLike>(
      START_EXEC_MOD,
      "createStartWorkerExecutor",
    );
    const h = makeDefaultDeps();
    const c = makeFakeContext({
      livenessQueue: [{ live: false, kill_requested: false, goal_terminal: false, stop_requested: false }],
    });
    const res = await createStartWorkerExecutor(h.deps).execute(makeBaseCommand(), c.ctx);
    expect(h.getReleasedCount()).toBe(0);
    expect(res.kind).toBe("abandoned");
    expect(c.progressEvents).toHaveLength(0);
  });

  it("C6-TR-07b [a]: StaleClaimError during appendProgress stops worker with 2s grace and abandons", async () => {
    const createStartWorkerExecutor = await importOrFail<(deps: Record<string, unknown>) => StartWorkerExecutorLike>(
      START_EXEC_MOD,
      "createStartWorkerExecutor",
    );
    const { StaleClaimError } = await import("../../../src/execution/ports/executor-context.js");
    const h = makeDefaultDeps();
    const c = makeFakeContext({ failProgressError: new StaleClaimError() });
    const res = await createStartWorkerExecutor(h.deps).execute(makeBaseCommand(), c.ctx);
    expect(res.kind).toBe("abandoned");
    expect(h.getStopGraces()).toContain(2000);
  });

  it("C6-TR-07b [d]: preparation exceeding prepBudgetMs returns retry without calling beginSpawn", async () => {
    const createStartWorkerExecutor = await importOrFail<(deps: Record<string, unknown>) => StartWorkerExecutorLike>(
      START_EXEC_MOD,
      "createStartWorkerExecutor",
    );
    let tick = 0;
    const h = makeDefaultDeps({ prepBudgetMs: 60_000 });
    const c = makeFakeContext({
      nowMs: () => {
        tick += 1;
        // First call: prep start (0s); second call after sandbox prepare: +70s
        return Date.parse("2026-11-28T00:00:00.000Z") + (tick === 1 ? 0 : 70_000);
      },
    });
    const res = await createStartWorkerExecutor(h.deps).execute(makeBaseCommand(), c.ctx);
    expect(res.kind).toBe("retry");
    expect(c.getBeginSpawnCalls()).toBe(0);
    expect(h.getReleasedCount()).toBe(0);
  });

  it("C6-TR-07a & D-9: local deadline yields timeout; ctx.signal abort yields timeout with executor hard deadline detail", async () => {
    const createStartWorkerExecutor = await importOrFail<(deps: Record<string, unknown>) => StartWorkerExecutorLike>(
      START_EXEC_MOD,
      "createStartWorkerExecutor",
    );

    // 1. Local deadline reached (claimed_at + hard_deadline_ms - 30_000)
    {
      let calls = 0;
      const h = makeDefaultDeps({ wakePollMs: 15 });
      const c = makeFakeContext({
        nowMs: () => {
          calls += 1;
          // After release, advance clock past 660s local deadline
          return Date.parse("2026-11-28T00:00:00.000Z") + (calls <= 2 ? 1000 : 665_000);
        },
      });
      const res = await createStartWorkerExecutor(h.deps).execute(makeBaseCommand(), c.ctx);
      expect(res.kind).toBe("complete");
      expect(res.drafts?.map((d) => d.type)).toEqual(["worker.exited"]);
      expect(res.drafts?.[0]?.payload["reason"]).toBe("timeout");
    }

    // 2. C4 hard deadline abort signal
    {
      const h = makeDefaultDeps({ wakePollMs: 25 });
      const c = makeFakeContext();
      setTimeout(() => c.triggerAbort(), 30);
      const res = await createStartWorkerExecutor(h.deps).execute(makeBaseCommand(), c.ctx);
      expect(res.kind).toBe("complete");
      expect(res.drafts?.[0]?.payload["reason"]).toBe("timeout");
      expect(res.drafts?.[0]?.payload["detail"]).toBe("executor hard deadline");
    }
  });

  it("C6-TR-04a/b & C6-TR-07b [c]: kill observed on wake stops worker with 2s grace and classifies reason=killed", async () => {
    const createStartWorkerExecutor = await importOrFail<(deps: Record<string, unknown>) => StartWorkerExecutorLike>(
      START_EXEC_MOD,
      "createStartWorkerExecutor",
    );
    const h = makeDefaultDeps({ wakePollMs: 20 });
    const c = makeFakeContext({
      livenessQueue: [
        { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }, // pre-release
        { live: true, kill_requested: false, goal_terminal: false, stop_requested: false }, // immediate post-started
        { live: true, kill_requested: true, goal_terminal: false, stop_requested: false },  // wake sees kill!
      ],
    });
    setTimeout(() => c.triggerWake(), 20);
    const res = await createStartWorkerExecutor(h.deps).execute(makeBaseCommand(), c.ctx);
    expect(res.kind).toBe("complete");
    expect(res.drafts?.map((d) => d.type)).toEqual(["worker.exited"]);
    expect(res.drafts?.[0]?.payload["reason"]).toBe("killed");
    expect(h.getStopGraces().includes(2000) || h.getShortenedGraces().includes(2000)).toBe(true);
  });

  it("C6-TR-10b & R41: L0 violation commits [guard.escalated(terminate), worker.exited(crashed)] atomically in one batch", async () => {
    const createStartWorkerExecutor = await importOrFail<(deps: Record<string, unknown>) => StartWorkerExecutorLike>(
      START_EXEC_MOD,
      "createStartWorkerExecutor",
    );
    const h = makeDefaultDeps({
      autoExit: {
        info: {
          exitCode: null,
          signal: "SIGKILL",
          l0Exceeded: { resource: "pids", observed: 9, threshold: 8 },
        },
      },
    });
    const c = makeFakeContext();
    const res = await createStartWorkerExecutor(h.deps).execute(makeBaseCommand(), c.ctx);
    expect(res.kind).toBe("complete");
    expect(res.drafts?.map((d) => d.type)).toEqual(["guard.escalated", "worker.exited"]);
    expect(res.drafts?.[0]?.payload["level"]).toBe("terminate");
    expect(res.drafts?.[0]?.payload["detector"]).toBe("resource_pids");
    expect(res.drafts?.[0]?.payload["observed"]).toBe(9);
    expect(res.drafts?.[0]?.payload["threshold"]).toBe(8);
    expect(res.drafts?.[1]?.payload["reason"]).toBe("crashed");
    expect(res.drafts?.[1]?.payload["detail"]).toBe("l0_pids");
  });

  it("C6-TR-11d [a-b-a, unchanged]: progress samples emit sample_seq 1,2,3 on A->B->A and skip unchanged", async () => {
    const createStartWorkerExecutor = await importOrFail<(deps: Record<string, unknown>) => StartWorkerExecutorLike>(
      START_EXEC_MOD,
      "createStartWorkerExecutor",
    );
    const h = makeDefaultDeps({ progressIntervalMs: 15, wakePollMs: 100 });
    const hashA = "a".repeat(40);
    const hashB = "b".repeat(40);
    // Sequence: A (initial -> seq 1), A (unchanged -> skip), B (change -> seq 2), A (change -> seq 3), A (unchanged -> skip)
    h.setTreeHashSeq([hashA, hashA, hashB, hashA, hashA]);
    const c = makeFakeContext();

    // R9-09 (A2 Imp #1): Finish worker deterministically AFTER all 5 tree samples (including trailing unchanged
    // sample) have been evaluated and sample_seq 3 has been appended, eliminating fixed-timer concurrency flakes!
    const origCompute = (h.deps.vcs as { computeTreeHash: () => Promise<string> }).computeTreeHash;
    let sampleCount = 0;
    let finished = false;
    const maybeFinish = () => {
      if (finished) return;
      const progressCount = c.progressEvents.filter((e) => e.type === "worker.progress").length;
      if (sampleCount >= 5 && progressCount >= 3) {
        finished = true;
        queueMicrotask(() => h.finishWorker({ exitCode: 0, signal: null }));
      }
    };
    (h.deps.vcs as { computeTreeHash: () => Promise<string> }).computeTreeHash = async () => {
      const hash = await origCompute();
      sampleCount += 1;
      maybeFinish();
      return hash;
    };
    const origAppend = c.ctx.appendProgress as (drafts: readonly Record<string, unknown>[]) => Promise<void>;
    (c.ctx as Record<string, unknown>)["appendProgress"] = async (drafts: readonly Record<string, unknown>[]) => {
      await origAppend(drafts);
      maybeFinish();
    };
    const safetyTimer = setTimeout(() => {
      if (!finished) {
        finished = true;
        h.finishWorker({ exitCode: 0, signal: null });
      }
    }, 5000);

    try {
      await createStartWorkerExecutor(h.deps).execute(makeBaseCommand(), c.ctx);
    } finally {
      clearTimeout(safetyTimer);
    }
    const progress = c.progressEvents.filter((e) => e.type === "worker.progress");
    expect(progress.map((e) => e.payload["sample_seq"])).toEqual([1, 2, 3]);
    expect(progress.map((e) => e.payload["tree_hash"])).toEqual([hashA, hashB, hashA]);
    expect(progress[0]?.idem_key).toBe("worker.progress:cmd_01ARZ3NDEKTSV4RRFFQ69G5FAV:1");
    expect(progress[2]?.idem_key).toBe("worker.progress:cmd_01ARZ3NDEKTSV4RRFFQ69G5FAV:3");
  });

  it("C6-SBX-01a / C6-SBX-03a / C6-MOCK-01c: untrusted/container ends dead(sandbox_unavailable); unknown mock mode ends dead(executor_failed)", async () => {
    const createStartWorkerExecutor = await importOrFail<(deps: Record<string, unknown>) => StartWorkerExecutorLike>(
      START_EXEC_MOD,
      "createStartWorkerExecutor",
    );

    // 1. goal.sandbox_kind === "container" -> dead(sandbox_unavailable)
    {
      const h = makeDefaultDeps();
      const c = makeFakeContext({ goalSnapshot: makeGoalSnapshot({ sandbox_kind: "container" }) });
      const res = await createStartWorkerExecutor(h.deps).execute(makeBaseCommand(), c.ctx);
      expect(res.kind).toBe("dead");
      expect(res.error_code).toBe("sandbox_unavailable");
      expect(c.getBeginSpawnCalls()).toBe(0);
    }

    // 2. Trust check fails -> dead(sandbox_unavailable)
    {
      const h = makeDefaultDeps({ verifyTrust: async () => ({ ok: false, reason: "manifest_mismatch" }) });
      const c = makeFakeContext();
      const res = await createStartWorkerExecutor(h.deps).execute(makeBaseCommand(), c.ctx);
      expect(res.kind).toBe("dead");
      expect(res.error_code).toBe("sandbox_unavailable");
      expect(c.getBeginSpawnCalls()).toBe(0);
    }

    // 3. Unknown mock mode -> dead(executor_failed)
    {
      const h = makeDefaultDeps();
      const c = makeFakeContext();
      const res = await createStartWorkerExecutor(h.deps).execute(
        makeBaseCommand({
          payload: { mode: "explode", base: { kind: "fixture", commit: "a".repeat(40) }, scope_globs: ["src/**"], mock_output: null },
        }),
        c.ctx,
      );
      expect(res.kind).toBe("dead");
      expect(res.error_code).toBe("executor_failed");
      expect(res.error).toContain("unknown mock mode");
      expect(c.getBeginSpawnCalls()).toBe(0);
    }
  });

  it("C6-TR-03a [a, b, f]: recover executes on null intent, completes crashed on existing intent, and skips duplicate worker.exited", async () => {
    const createStartWorkerExecutor = await importOrFail<(deps: Record<string, unknown>) => StartWorkerExecutorLike>(
      START_EXEC_MOD,
      "createStartWorkerExecutor",
    );

    // Row a: spawn_intent_at is null -> executes once
    {
      const h = makeDefaultDeps({ autoExit: { info: { exitCode: 0, signal: null } } });
      const c = makeFakeContext();
      const res = await createStartWorkerExecutor(h.deps).recover(
        makeBaseCommand(),
        { spawn_intent_at: null, spawn_host: null, events_for_outbox: [] },
        c.ctx,
      );
      expect(h.getReleasedCount()).toBe(1);
      expect(res.kind).toBe("complete");
      expect(res.drafts?.[0]?.payload["reason"]).toBe("exited");
    }

    // Row b: spawn_intent_at exists -> NEVER spawns, completes crashed
    {
      const h = makeDefaultDeps();
      const c = makeFakeContext();
      const res = await createStartWorkerExecutor(h.deps).recover(
        makeBaseCommand({ spawn_intent_at: "2026-11-28T00:00:00.000Z", spawn_host: "host-a" }),
        { spawn_intent_at: "2026-11-28T00:00:00.000Z", spawn_host: "host-a", events_for_outbox: [] },
        c.ctx,
      );
      expect(h.getReleasedCount()).toBe(0);
      expect(res.kind).toBe("complete");
      expect(res.drafts?.map((d) => d.type)).toEqual(["worker.exited"]);
      expect(res.drafts?.[0]?.payload["reason"]).toBe("crashed");
    }

    // Row f: worker.exited already present -> empty complete, zero new events
    {
      const h = makeDefaultDeps();
      const c = makeFakeContext();
      const res = await createStartWorkerExecutor(h.deps).recover(
        makeBaseCommand({ spawn_intent_at: "2026-11-28T00:00:00.000Z", spawn_host: "host-a" }),
        {
          spawn_intent_at: "2026-11-28T00:00:00.000Z",
          spawn_host: "host-a",
          events_for_outbox: [{ type: "worker.exited", payload: { reason: "exited" } }],
        },
        c.ctx,
      );
      expect(res.kind).toBe("complete");
      expect(res.drafts).toEqual([]);
    }
  });

  it("C6-TR-03b [b, c, d, f, g]: recover skips trust checks, stops proven group B, and fails closed on foreign host / ps error / unproven reuse", async () => {
    const createStartWorkerExecutor = await importOrFail<(deps: Record<string, unknown>) => StartWorkerExecutorLike>(
      START_EXEC_MOD,
      "createStartWorkerExecutor",
    );
    const cmd = makeBaseCommand({ spawn_intent_at: "2026-11-28T00:00:00.000Z", spawn_host: "host-a" });
    const metaDir = "/virtual/t_01ARZ3NDEKTSV4RRFFQ69G5FAV/.cimedic/cmd_01ARZ3NDEKTSV4RRFFQ69G5FAV";

    // 1. Foreign host -> retry + cleanup confirmed_gone: false
    {
      const h = makeDefaultDeps();
      const c = makeFakeContext();
      const exec = createStartWorkerExecutor(h.deps);
      const res = await exec.recover(
        makeBaseCommand({ spawn_intent_at: "2026-11-28T00:00:00.000Z", spawn_host: "host-other" }),
        { spawn_intent_at: "2026-11-28T00:00:00.000Z", spawn_host: "host-other", events_for_outbox: [] },
        c.ctx,
      );
      expect(res.kind).toBe("retry");
      const cl = await exec.cleanup(
        makeBaseCommand({ spawn_intent_at: "2026-11-28T00:00:00.000Z", spawn_host: "host-other" }),
        c.ctx,
      );
      expect(cl.confirmed_gone).toBe(false);
    }

    // 2. Proven group B alive (R4-C1: trust check intentionally failing must NOT block recovery!)
    {
      let signalled: Array<{ pgid: number; sig: string }> = [];
      let killed = false;
      const h = makeDefaultDeps({
        verifyTrust: async () => { throw new Error("trust check must NEVER run in recover!"); },
        processControl: {
          async scanByOutbox() { return []; },
          async scanGroup(pgid: number) {
            if (killed) return [];
            return [{ pid: 8801, pgid, startTime: "t", cpuSeconds: 0, rssMib: 1, command: "mock", hasEnvMarker: true, envReadable: true }];
          },
          async readGroupStats() { return { memberCount: 0, totalCpuSeconds: 0, totalRssMib: 0 }; },
          async isGroupEmpty() { return killed; },
          async signalGroup(pgid: number, sig: string) {
            signalled.push({ pgid, sig });
            if (sig === "SIGTERM" || sig === "SIGKILL") killed = true;
          },
        },
      });
      h.setPidRecord(metaDir, { pgid_B: 8800, leader_pid: 8800, leader_start: "t", outbox_id: "cmd_01ARZ3NDEKTSV4RRFFQ69G5FAV" });
      const c = makeFakeContext();
      const res = await createStartWorkerExecutor(h.deps).recover(
        cmd,
        { spawn_intent_at: "2026-11-28T00:00:00.000Z", spawn_host: "host-a", events_for_outbox: [] },
        c.ctx,
      );
      expect(signalled.some((s) => s.pgid === 8800)).toBe(true);
      expect(res.kind).toBe("complete");
      expect(res.drafts?.[0]?.payload["reason"]).toBe("crashed");
    }

    // 3. Same-tick pgid reuse without env marker -> NEVER signal, return retry + cleanup false
    {
      let signalledCount = 0;
      const h = makeDefaultDeps({
        processControl: {
          async scanByOutbox() { return []; },
          async scanGroup(pgid: number) {
            return [{ pid: 9901, pgid, startTime: "t", cpuSeconds: 0, rssMib: 1, command: "sentinel", hasEnvMarker: false, envReadable: true }];
          },
          async readGroupStats() { return { memberCount: 1, totalCpuSeconds: 0, totalRssMib: 1 }; },
          async isGroupEmpty() { return false; },
          async signalGroup() { signalledCount += 1; },
        },
      });
      h.setPidRecord(metaDir, { pgid_B: 9900, leader_pid: 9900, leader_start: "t", outbox_id: "cmd_01ARZ3NDEKTSV4RRFFQ69G5FAV" });
      const c = makeFakeContext();
      const exec = createStartWorkerExecutor(h.deps);
      const res = await exec.recover(
        cmd,
        { spawn_intent_at: "2026-11-28T00:00:00.000Z", spawn_host: "host-a", events_for_outbox: [] },
        c.ctx,
      );
      expect(signalledCount).toBe(0);
      expect(res.kind).toBe("retry");
      expect((await exec.cleanup(cmd, c.ctx)).confirmed_gone).toBe(false);
    }

    // 4. ps error -> retry + cleanup false
    {
      const h = makeDefaultDeps({
        processControl: {
          async scanByOutbox() { throw new Error("ps EPERM"); },
          async scanGroup() { throw new Error("ps EPERM"); },
          async readGroupStats() { throw new Error("ps EPERM"); },
          async isGroupEmpty() { throw new Error("ps EPERM"); },
          async signalGroup() {},
        },
      });
      h.setPidRecord(metaDir, { pgid_B: 7700, leader_pid: 7700, leader_start: "t", outbox_id: "cmd_01ARZ3NDEKTSV4RRFFQ69G5FAV" });
      const c = makeFakeContext();
      const exec = createStartWorkerExecutor(h.deps);
      const res = await exec.recover(
        cmd,
        { spawn_intent_at: "2026-11-28T00:00:00.000Z", spawn_host: "host-a", events_for_outbox: [] },
        c.ctx,
      );
      expect(res.kind).toBe("retry");
      expect((await exec.cleanup(cmd, c.ctx)).confirmed_gone).toBe(false);
    }
  });
});
